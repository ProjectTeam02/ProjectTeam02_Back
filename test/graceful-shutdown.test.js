const assert = require('node:assert/strict');
const test = require('node:test');
const createShutdown = require('../src/common/utils/graceful-shutdown');

test('graceful shutdown stops background work and waits for HTTP before closing the DB once', async () => {
  const events = [];
  let drained;
  const server = {
    close(callback) { events.push('close'); drained = callback; },
    closeAllConnections() { assert.fail('A normal drain must not force connections closed'); },
  };
  const database = { isInitialized: true, async destroy() { events.push('db'); } };
  const shutdown = createShutdown(server, database, {
    stopBackgroundWork: () => events.push('scheduler'),
    exit: code => events.push(code),
  });

  const signal = shutdown();
  assert.equal(shutdown(), signal);
  assert.deepEqual(events, ['scheduler', 'close']);
  drained();
  await signal;
  assert.deepEqual(events, ['scheduler', 'close', 'db', 0]);
});

test('graceful shutdown closes stalled HTTP connections then destroys the pool', async () => {
  const events = [];
  let drained;
  const server = {
    close(callback) { events.push('close'); drained = callback; },
    closeAllConnections() { events.push('force'); drained(); },
  };
  const database = { isInitialized: true, async destroy() { events.push('db'); } };
  const shutdown = createShutdown(server, database, { drainMs: 10, deadlineMs: 1000, exit: code => events.push(code) });

  await shutdown();
  assert.deepEqual(events, ['close', 'force', 'db', 1]);
});

test('the shutdown deadline also bounds a stalled database pool', async () => {
  const server = { close: callback => callback(), closeAllConnections: () => assert.fail('HTTP already drained') };
  const database = { isInitialized: true, destroy: () => new Promise(() => {}) };
  const code = await new Promise(exit => createShutdown(server, database, { drainMs: 10, deadlineMs: 30, exit })());
  assert.equal(code, 1);
});
