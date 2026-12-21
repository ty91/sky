import type http from 'node:http';
import type { Duplex } from 'node:stream';

const DEFAULT_SOCKET_DESTROY_DELAY_MS = 250;
const DEFAULT_HARD_CLOSE_TIMEOUT_MS = 2_000;

export type HttpSocketTracker = {
  readonly sockets: ReadonlySet<Duplex>;
  track(socket: Duplex): void;
};

export function trackHttpSockets(server: http.Server): HttpSocketTracker {
  const sockets = new Set<Duplex>();
  const track = (socket: Duplex) => {
    if (socket.destroyed) return;
    sockets.add(socket);
    socket.once('close', () => {
      sockets.delete(socket);
    });
  };
  server.on('connection', track);
  return { sockets, track };
}

export function closeHttpServer(
  server: http.Server,
  sockets?: ReadonlySet<Duplex>,
  options: {
    destroyDelayMs?: number;
    hardTimeoutMs?: number;
  } = {},
): Promise<void> {
  const destroyDelayMs = options.destroyDelayMs ?? DEFAULT_SOCKET_DESTROY_DELAY_MS;
  const hardTimeoutMs = options.hardTimeoutMs ?? DEFAULT_HARD_CLOSE_TIMEOUT_MS;

  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let destroyTimer: NodeJS.Timeout | undefined;
    let hardTimer: NodeJS.Timeout | undefined;

    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      if (destroyTimer) clearTimeout(destroyTimer);
      if (hardTimer) clearTimeout(hardTimer);
      if (error) reject(error);
      else resolve();
    };

    const forceCloseSockets = () => {
      server.closeAllConnections?.();
      if (sockets) {
        for (const socket of Array.from(sockets)) {
          socket.destroy();
        }
      }
      server.unref?.();
    };

    server.close((error) => {
      finish(error ?? undefined);
    });
    server.closeAllConnections?.();

    destroyTimer = setTimeout(() => {
      forceCloseSockets();
      if (!server.listening) {
        finish();
      }
    }, destroyDelayMs);

    hardTimer = setTimeout(() => {
      forceCloseSockets();
      finish();
    }, hardTimeoutMs);
  });
}
