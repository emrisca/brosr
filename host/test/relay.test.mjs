import assert from 'node:assert/strict';
import net from 'node:net';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { DEFAULT_RELAY_URL, dedicatedRelay, relayOrigin, relaySocket } from '../relay.mjs';

test('a dedicated probe upgrades the Compaq room path over WSS', async (t) => {
  let requested;
  class Socket extends EventTarget {
    constructor(url) {
      super();
      requested = new URL(url);
      queueMicrotask(() => this.dispatchEvent(new Event('open')));
    }
    close() {}
  }
  t.mock.method(globalThis, 'WebSocket', function (url) {
    return new Socket(url);
  });
  const remote = await dedicatedRelay(DEFAULT_RELAY_URL, 'room-probe');
  assert.equal(relayOrigin(remote).origin, DEFAULT_RELAY_URL);
  assert.equal(requested.protocol, 'wss:');
  assert.equal(requested.pathname, '/room');
  assert.equal(requested.searchParams.get('room'), 'room-probe');
  assert.equal(requested.searchParams.get('role'), 'cursor');
  assert.equal(relaySocket(relayOrigin(remote), { role: 'panel' }), `wss://${requested.host}/room?role=panel`);
});

test('a stalled TLS handshake stops waiting for the dedicated relay', async (t) => {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    return new Promise((resolve) => server.close(resolve));
  });
  const began = performance.now();
  assert.equal(await dedicatedRelay(`https://127.0.0.1:${server.address().port}`, 'probe'), null);
  assert.ok(performance.now() - began < 1500);
});

test('local mode skips the probe and invalid external origins are rejected', async () => {
  assert.equal(await dedicatedRelay('local', 'room'), null);
  await assert.rejects(dedicatedRelay('https://example.com', 'room'), /local network or tailnet/);
});
