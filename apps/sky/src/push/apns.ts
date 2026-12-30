import { createHash, sign } from 'node:crypto';
import http2 from 'node:http2';
import type { PushCredentials } from './credentials.js';

export type PushEnvironment = 'sandbox' | 'production';

export type PushTarget = {
  deviceId: string;
  token: string;
  environment: PushEnvironment;
};

export type PushNotification = {
  id: string;
  title: string;
  body: string;
  hostId: string;
  conversationId: string;
  conversationKind: 'main' | 'side';
};

export type PushSendResult =
  | { kind: 'delivered' }
  | { kind: 'invalid_token'; reason: string }
  | { kind: 'retryable'; reason: string }
  | { kind: 'rejected'; reason: string };

export type PushSender = {
  send(
    target: PushTarget,
    notification: PushNotification,
    credentials: PushCredentials,
  ): Promise<PushSendResult>;
};

export type ApnsSenderOptions = {
  now?: () => number;
  origin?: (environment: PushEnvironment) => string;
  timeoutMs?: number;
};

const PROVIDER_TOKEN_LIFETIME_MS = 40 * 60 * 1_000;
const NOTIFICATION_LIFETIME_SECONDS = 24 * 60 * 60;
const DEFAULT_TIMEOUT_MS = 15_000;
const INVALID_TOKEN_REASONS = new Set([
  'BadDeviceToken',
  'DeviceTokenNotForTopic',
  'ExpiredToken',
  'Unregistered',
]);

const APNS_ORIGINS: Record<PushEnvironment, string> = {
  sandbox: 'https://api.sandbox.push.apple.com',
  production: 'https://api.push.apple.com',
};

function encodeSegment(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function createProviderToken(credentials: PushCredentials, issuedAtMs: number): string {
  const input = `${encodeSegment({ alg: 'ES256', kid: credentials.keyId })}.${encodeSegment({
    iss: credentials.teamId,
    iat: Math.floor(issuedAtMs / 1_000),
  })}`;
  const signature = sign('sha256', Buffer.from(input), {
    key: credentials.privateKey,
    dsaEncoding: 'ieee-p1363',
  });
  return `${input}.${signature.toString('base64url')}`;
}

function parseReason(body: string, status: number): string {
  try {
    const parsed = JSON.parse(body) as { reason?: unknown };
    if (typeof parsed.reason === 'string' && /^[A-Za-z]+$/.test(parsed.reason)) return parsed.reason;
  } catch {
    return `HTTP ${status}`;
  }
  return `HTTP ${status}`;
}

export function createApnsSender(options: ApnsSenderOptions = {}): PushSender {
  const now = options.now ?? Date.now;
  const origin = options.origin ?? ((environment: PushEnvironment) => APNS_ORIGINS[environment]);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let cached: { identity: string; token: string; issuedAt: number } | undefined;

  const providerToken = (credentials: PushCredentials): string => {
    const identity = createHash('sha256')
      .update(JSON.stringify([credentials.keyId, credentials.teamId, credentials.privateKey]))
      .digest('hex');
    const nowMs = now();
    if (cached?.identity === identity && nowMs - cached.issuedAt < PROVIDER_TOKEN_LIFETIME_MS) {
      return cached.token;
    }
    cached = { identity, token: createProviderToken(credentials, nowMs), issuedAt: nowMs };
    return cached.token;
  };

  const request = (
    environment: PushEnvironment,
    headers: http2.OutgoingHttpHeaders,
    body: string,
  ): Promise<{ status: number; body: string }> =>
    new Promise((resolve, reject) => {
      const session = http2.connect(origin(environment));
      let settled = false;
      const finish = (complete: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        complete();
        session.destroy();
      };
      const timer = setTimeout(
        () => finish(() => reject(new Error('timed out'))),
        timeoutMs,
      );
      session.on('error', (error) => finish(() => reject(error)));
      const stream = session.request(headers);
      let status = 0;
      let responseBody = '';
      stream.setEncoding('utf8');
      stream.on('response', (responseHeaders) => {
        status = Number(responseHeaders[':status'] ?? 0);
      });
      stream.on('data', (chunk: string) => {
        responseBody += chunk;
      });
      stream.on('error', (error) => finish(() => reject(error)));
      stream.on('end', () => finish(() => resolve({ status, body: responseBody })));
      stream.on('close', () => finish(() => reject(new Error('stream closed'))));
      stream.end(body);
    });

  return {
    async send(target, notification, credentials) {
      const payload = JSON.stringify({
        aps: {
          alert: { title: notification.title, body: notification.body },
          sound: 'default',
          'thread-id': notification.conversationId,
        },
        hostId: notification.hostId,
        conversationId: notification.conversationId,
        conversationKind: notification.conversationKind,
      });
      let response: { status: number; body: string };
      try {
        response = await request(
          target.environment,
          {
            ':method': 'POST',
            ':path': `/3/device/${target.token}`,
            authorization: `bearer ${providerToken(credentials)}`,
            'apns-topic': credentials.topic,
            'apns-push-type': 'alert',
            'apns-priority': '10',
            'apns-expiration': String(Math.floor(now() / 1_000) + NOTIFICATION_LIFETIME_SECONDS),
            'apns-collapse-id': notification.id,
          },
          payload,
        );
      } catch (error) {
        const reason =
          error instanceof Error && 'code' in error
            ? String(error.code)
            : error instanceof Error
              ? error.message
              : 'unknown';
        return { kind: 'retryable', reason };
      }

      if (response.status === 200) return { kind: 'delivered' };
      const reason = parseReason(response.body, response.status);
      if (response.status === 410 || INVALID_TOKEN_REASONS.has(reason)) {
        return { kind: 'invalid_token', reason };
      }
      if (reason === 'ExpiredProviderToken') {
        cached = undefined;
        return { kind: 'retryable', reason };
      }
      if (response.status === 0 || response.status === 429 || response.status >= 500) {
        return { kind: 'retryable', reason };
      }
      return { kind: 'rejected', reason };
    },
  };
}
