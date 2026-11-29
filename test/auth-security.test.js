const assert = require('node:assert/strict');
const test = require('node:test');
const express = require('express');
const { scryptSync } = require('node:crypto');
const { setImmediate: immediate } = require('node:timers/promises');
const { hashPassword, verifyPassword } = require('../src/common/utils/password.util');
const { createRateLimit, trustedProxyList } = require('../src/common/middleware/rateLimit.middleware');
const requestId = require('../src/common/middleware/requestId.middleware');
const errors = require('../src/common/middleware/error.middleware');
const AppError = require('../src/common/errors/AppError');
const listen = require('./helpers/listen-test-server');

async function origin(t, app) {
  const server = await listen(app);
  t.after(() => new Promise(resolve => server.close(resolve)));
  return 'http://127.0.0.1:' + server.address().port;
}

test('asynchronous scrypt yields to the event loop and keeps the legacy encoding', async () => {
  const password = 'test-password';
  let finished = false;
  const task = hashPassword(password).then(result => { finished = true; return result; });
  await immediate();
  assert.equal(finished, false);
  const [method, salt, digest] = (await task).split('$');
  assert.equal(method, 'scrypt');
  assert.match(salt, /^[0-9a-f]{32}$/);
  assert.equal(digest, scryptSync(password, salt, 64).toString('hex'));
  assert.equal(await verifyPassword(password, [method, salt, digest].join('$')), true);
  assert.equal(await verifyPassword('wrong', [method, salt, digest].join('$')), false);
});

test('only the immediate allowed proxy may supply the last IP and the account limit spans client IPs', async t => {
  let now = 10_000;
  const app = express();
  const direct = createRateLimit({ ipLimit: 1, windowMs: 3000, now: () => now });
  const proxied = createRateLimit({ ipLimit: 2, accountLimit: 2, account: req => req.get('X-Test-Account'),
    proxies: trustedProxyList('127.0.0.0/8'), windowMs: 3000, now: () => now });
  app.get('/direct', direct, (_req, res) => res.json({ ok: true }));
  app.get('/proxied', proxied, (_req, res) => res.json({ ok: true }));
  app.use(errors);
  const base = await origin(t, app);
  const call = (path, xff, account) => fetch(base + path, { headers: {
    'X-Forwarded-For': xff, ...(account ? { 'X-Test-Account': account } : {}),
  } });
  assert.equal((await call('/direct', '192.0.2.10')).status, 200);
  const forbidden = await call('/direct', '192.0.2.11');
  assert.equal(forbidden.status, 429);
  assert.equal(forbidden.headers.get('Retry-After'), '3');
  assert.equal((await forbidden.json()).code, 'RATE_LIMITED');
  assert.equal((await call('/proxied', '192.0.2.11, 198.51.100.3', 'same')).status, 200);
  assert.equal((await call('/proxied', '198.51.100.4', 'same')).status, 200);
  assert.equal((await call('/proxied', '198.51.100.5', 'same')).status, 429);
  assert.equal((await call('/proxied', '192.0.2.15, 198.51.100.3', 'other')).status, 200);
  assert.equal((await call('/proxied', '192.0.2.16, 198.51.100.3', 'other')).status, 429);
  assert.equal((await call('/proxied', '192.0.2.16, 198.51.100.7', 'other')).status, 200);
  now += 3000;
  assert.equal((await call('/direct', '192.0.2.11')).status, 200);
  assert.equal((await call('/proxied', '198.51.100.5', 'same')).status, 200);
});

test('enabled authentication routes limit invalid requests and describe Retry-After', async t => {
  const previous = process.env.AUTH_RATE_LIMIT_ENABLED;
  process.env.AUTH_RATE_LIMIT_ENABLED = 'true';
  const actions = ['SIGNUP', 'LOGIN', 'RESET_REQUEST', 'RESET_CONFIRM'];
  for (const action of actions) process.env['AUTH_RATE_LIMIT_' + action + '_IP'] = '1';
  t.after(() => {
    if (previous === undefined) delete process.env.AUTH_RATE_LIMIT_ENABLED;
    else process.env.AUTH_RATE_LIMIT_ENABLED = previous;
    for (const action of actions) delete process.env['AUTH_RATE_LIMIT_' + action + '_IP'];
  });
  const base = await origin(t, require('../src/app'));
  const spec = await (await fetch(base + '/api-docs.json')).json();
  for (const route of ['signup', 'login', 'password-reset/request', 'password-reset/confirm']) {
    const path = '/api/v1/auth/' + route;
    const post = () => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal((await post()).status, 422, route);
    const limited = await post();
    assert.equal(limited.status, 429, route);
    assert.ok(Number(limited.headers.get('Retry-After')) > 0);
    assert.equal(spec.paths[path].post.responses[429].headers['Retry-After'].schema.type, 'integer');
  }
});

test('unexpected failures and parser errors hide internal data while public AppErrors remain unchanged', async t => {
  const secret = 'secret-token-example';
  const log = t.mock.method(console, 'error', () => {});
  const app = express();
  app.use(requestId, express.json());
  app.post('/private', () => {
    const error = new TypeError(secret + '\n    at /src/injected-secret-file.js:2:3');
    error.code = secret;
    error.details = { token: secret };
    throw error;
  });
  app.get('/public', () => { throw AppError.unavailable('public service message'); });
  app.use(errors);
  const base = await origin(t, app);
  const hidden = await fetch(base + '/private', { method: 'POST', headers: { authorization: 'Bearer ' + secret } });
  const id = hidden.headers.get('X-Request-Id');
  assert.equal(hidden.status, 500);
  assert.deepEqual(await hidden.json(), { success: false, message: 'Internal server error', code: 'INTERNAL_ERROR' });
  assert.equal(log.mock.calls[0].arguments[0].requestId, id);
  assert.equal(log.mock.calls[0].arguments[0].type, 'TypeError');
  assert.doesNotMatch(JSON.stringify(log.mock.calls[0].arguments), /secret-token-example|injected-secret-file/);
  const bad = await fetch(base + '/private', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"' + secret });
  assert.equal(bad.status, 400);
  assert.ok(!(await bad.text()).includes(secret));
  const publicError = await fetch(base + '/public');
  assert.equal(publicError.status, 503);
  assert.equal((await publicError.json()).message, 'public service message');
});
