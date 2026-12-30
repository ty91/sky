import type { HostEvent, HostEventBus } from '../conversation/events.js';
import type { ChatMessageRecord, ConversationKind } from '../conversation/types.js';
import { sleep } from '../runtime/retry.js';
import { PROACTIVE_SILENCE_SENTINELS } from '../scheduler/native-dispatcher.js';
import type { PushNotification, PushSender, PushTarget } from './apns.js';
import type { PushCredentials } from './credentials.js';

const PRESENCE_LIFETIME_MS = 25_000;
const RETRY_DELAYS_MS = [2_000, 10_000, 30_000];
const CLOSE_TIMEOUT_MS = 3_000;
const PREVIEW_LENGTH = 160;
const FAILED_TURN_BODY = '응답을 완료하지 못했습니다.';

export type PushPresence = {
  update(connectionId: string, conversationIds: readonly string[]): void;
  clear(connectionId: string): void;
};

export type PushNotifier = {
  presence: PushPresence;
  close(): Promise<void>;
};

export type PushNotifierOptions = {
  hostId: string;
  eventBus: HostEventBus;
  sender: PushSender;
  readCredentials(): PushCredentials | undefined;
  listTargets(): PushTarget[];
  removeToken(token: string): void;
  getConversation(id: string): { kind: ConversationKind; title?: string } | undefined;
  log(level: 'info' | 'warn' | 'error', message: string): void;
  presenceLifetimeMs?: number;
  retryDelaysMs?: readonly number[];
};

type Hold = {
  notification: PushNotification;
  connectionIds: Set<string>;
};

export function createMessagePreview(content: string): string {
  const plain = content
    .replace(/```[^\n]*\n?/g, ' ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}(?:#{1,6}|>)\s+/gm, '')
    .replace(/\*\*|__|`/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const characters = Array.from(plain);
  return characters.length > PREVIEW_LENGTH
    ? `${characters.slice(0, PREVIEW_LENGTH).join('').trimEnd()}…`
    : plain;
}

function notificationBody(event: HostEvent): { message: ChatMessageRecord; body: string } | undefined {
  if (event.type === 'message_updated') {
    const { message } = event;
    return message.status === 'failed' && message.origin === 'assistant'
      ? { message, body: FAILED_TURN_BODY }
      : undefined;
  }
  if (event.type === 'message_created') {
    const { message } = event;
    if (message.status !== 'completed' || message.origin !== 'proactive') return undefined;
  } else if (event.type !== 'turn_completed') {
    return undefined;
  }
  const { message } = event;
  if (message.role === 'user' || PROACTIVE_SILENCE_SENTINELS.has(message.content.trim())) {
    return undefined;
  }
  const body = createMessagePreview(message.content);
  return body ? { message, body } : undefined;
}

export function createPushNotifier(options: PushNotifierOptions): PushNotifier {
  const presenceLifetimeMs = options.presenceLifetimeMs ?? PRESENCE_LIFETIME_MS;
  const retryDelaysMs = options.retryDelaysMs ?? RETRY_DELAYS_MS;
  const presences = new Map<string, { conversationIds: Set<string>; timer: NodeJS.Timeout }>();
  const holds = new Map<string, Hold>();
  const deliveries = new Set<Promise<void>>();
  const abortController = new AbortController();
  let missingCredentialsReported = false;
  let closed = false;

  const deliverToTarget = async (
    target: PushTarget,
    notification: PushNotification,
    credentials: PushCredentials,
  ): Promise<void> => {
    for (let attempt = 0; ; attempt += 1) {
      const result = await options.sender.send(target, notification, credentials);
      if (result.kind === 'delivered') return;
      if (result.kind === 'invalid_token') {
        options.removeToken(target.token);
        options.log('warn', `Removed an unusable push token for device ${target.deviceId} (${result.reason}).`);
        return;
      }
      const delay = retryDelaysMs[attempt];
      if (result.kind === 'rejected' || delay === undefined) {
        options.log('error', `Push delivery failed for device ${target.deviceId} (${result.reason}).`);
        return;
      }
      await sleep(delay, abortController.signal);
    }
  };

  const deliver = async (notification: PushNotification): Promise<void> => {
    const targets = options.listTargets();
    if (targets.length === 0) return;
    const credentials = options.readCredentials();
    if (!credentials) {
      if (!missingCredentialsReported) {
        missingCredentialsReported = true;
        options.log('warn', 'Push delivery skipped because APNs credentials are not configured.');
      }
      return;
    }
    missingCredentialsReported = false;
    await Promise.all(
      targets.map((target) => deliverToTarget(target, notification, credentials)),
    );
  };

  const dispatch = (notification: PushNotification): void => {
    if (closed) return;
    const viewers = Array.from(presences.entries())
      .filter(([, presence]) => presence.conversationIds.has(notification.conversationId))
      .map(([connectionId]) => connectionId);
    if (viewers.length > 0) {
      holds.set(notification.id, { notification, connectionIds: new Set(viewers) });
      return;
    }
    const delivery = deliver(notification)
      .catch((error: unknown) => {
        if (abortController.signal.aborted) return;
        const reason = error instanceof Error ? error.message : String(error);
        options.log('error', `Push delivery failed (${reason}).`);
      })
      .finally(() => deliveries.delete(delivery));
    deliveries.add(delivery);
  };

  const removePresence = (connectionId: string): boolean => {
    const presence = presences.get(connectionId);
    if (!presence) return false;
    clearTimeout(presence.timer);
    presences.delete(connectionId);
    return true;
  };

  const clear = (connectionId: string): void => {
    if (!removePresence(connectionId)) return;
    for (const [id, hold] of Array.from(holds)) {
      if (!hold.connectionIds.delete(connectionId) || hold.connectionIds.size > 0) continue;
      holds.delete(id);
      dispatch(hold.notification);
    }
  };

  const update = (connectionId: string, conversationIds: readonly string[]): void => {
    if (closed) return;
    for (const [id, hold] of Array.from(holds)) {
      if (hold.connectionIds.has(connectionId)) holds.delete(id);
    }
    removePresence(connectionId);
    if (conversationIds.length === 0) return;
    const timer = setTimeout(() => clear(connectionId), presenceLifetimeMs);
    timer.unref();
    presences.set(connectionId, { conversationIds: new Set(conversationIds), timer });
  };

  const unsubscribe = options.eventBus.subscribe((event) => {
    const content = notificationBody(event);
    if (!content) return;
    const { message, body } = content;
    const conversation = options.getConversation(message.conversationId);
    if (!conversation) return;
    dispatch({
      id: message.id,
      title: (conversation.kind === 'side' && conversation.title?.trim()) || 'Sky',
      body,
      hostId: options.hostId,
      conversationId: message.conversationId,
      conversationKind: conversation.kind,
    });
  });

  return {
    presence: { update, clear },

    async close() {
      if (closed) return;
      closed = true;
      unsubscribe();
      for (const connectionId of Array.from(presences.keys())) removePresence(connectionId);
      holds.clear();
      if (deliveries.size > 0) {
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([
          Promise.allSettled(deliveries),
          new Promise((resolve) => {
            timer = setTimeout(resolve, CLOSE_TIMEOUT_MS);
          }),
        ]);
        clearTimeout(timer);
      }
      abortController.abort();
    },
  };
}
