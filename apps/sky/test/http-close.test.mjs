import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { closeHttpServer, trackHttpSockets } from '../dist/http-close.js';
import { createRuntimeController } from '../dist/runtime/controller.js';

test('closeHttpServer resolves promptly when server.close stops listening without firing callback', async () => {
  const socket = Object.assign(new EventEmitter(), {
    destroyed: false,
    destroy() {
      this.destroyed = true;
      this.emit('close');
    },
  });
  let closeAllCalled = 0;
  let unrefCalled = 0;
  const fakeServer = Object.assign(new EventEmitter(), {
    listening: true,
    close() {
      this.listening = false;
      return this;
    },
    closeAllConnections() {
      closeAllCalled += 1;
    },
    unref() {
      unrefCalled += 1;
      return this;
    },
  });

  const tracker = trackHttpSockets(fakeServer);
  fakeServer.emit('connection', socket);
  assert.equal(tracker.sockets.size, 1);

  const startedAt = Date.now();
  await closeHttpServer(fakeServer, tracker.sockets, {
    destroyDelayMs: 40,
    hardTimeoutMs: 500,
  });
  const elapsedMs = Date.now() - startedAt;

  assert.ok(elapsedMs < 400, `expected prompt fallback close, took ${elapsedMs}ms`);
  assert.equal(socket.destroyed, true);
  assert.equal(tracker.sockets.size, 0);
  assert.ok(closeAllCalled >= 2);
  assert.ok(unrefCalled >= 1);
});

test('closeHttpServer closes a real HTTP server with tracked connections', async () => {
  const server = http.createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/plain' });
    response.end('ok');
  });
  const tracker = trackHttpSockets(server);

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');

  const response = await fetch(`http://127.0.0.1:${address.port}/`);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'ok');

  await closeHttpServer(server, tracker.sockets, {
    destroyDelayMs: 50,
    hardTimeoutMs: 500,
  });
  assert.equal(server.listening, false);
});

test('requestStop tightens an active restart drain deadline', async () => {
  const controller = createRuntimeController({
    supervisionMode: 'launchd',
    restartTimeoutMs: 10_000,
    stopTimeoutMs: 60,
  });

  const lease = controller.lease('agent_turn');
  assert.ok(lease);

  const restartResult = controller.requestRestart();
  assert.equal(restartResult.ok, true);

  const drainPromise = controller.drain();
  const startedAt = Date.now();
  setTimeout(() => controller.requestStop(), 20);

  const drainResult = await drainPromise;
  const elapsedMs = Date.now() - startedAt;
  lease.release();

  assert.equal(drainResult.timedOut, true);
  assert.ok(elapsedMs < 1_000, `expected stop timeout to preempt restart timeout, took ${elapsedMs}ms`);
});
