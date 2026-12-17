const assert = require('node:assert/strict');
const test = require('node:test');
const { createHash, generateKeyPairSync, randomUUID } = require('node:crypto');
const { SignJWT } = require('jose');
const express = require('express');
const { createReviewVerifier } = require('../src/modules/questions/review-access');
const errorMiddleware = require('../src/common/middleware/error.middleware');
const listen = require('./helpers/listen-test-server');

const issuer = 'https://leren-admin-pages.cloudflareaccess.com';
const audience = 'fec0c3fa24fea7bbc3cfd20aa27d2625cc2b112cdcdc3ec167b611a7cfaf3fdd';
const email = 'reviewer@example.com';
const hash = createHash('sha256').update(email).digest('hex');
const policy = new Map([[hash, { userIdHash: 'f'.repeat(64) }]]);
const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
const verify = createReviewVerifier(keys.publicKey, policy);
const reviewer = { email, identityHash: hash, userIdHash: 'f'.repeat(64) };
const now = Math.floor(Date.now() / 1000);
async function issue(overrides = {}, key = keys.privateKey) {
  const jwt = new SignJWT({
    iss: issuer, aud: [audience], iat: now, exp: now + 1800, sub: 'member',
    email: email.toUpperCase(), type: 'app', ...overrides,
  }).setProtectedHeader({ alg: 'RS256', kid: 'unit-test' });
  return 'Bearer ' + await jwt.sign(key);
}

test('검수 서명과 발급자, 대상, 만료, 인증 종류, 허용된 인증 이메일을 검증한다', async () => {
  assert.deepEqual(await verify(await issue()), reviewer);
  for (const invalid of [{ exp: now - 1 }, { exp: undefined }, { iss: 'other' }, { aud: ['another'] },
    { nbf: now + 300 }, { iat: undefined }, { type: 'org' }, { sub: '' }, { email: undefined }]) {
    await assert.rejects(verify(await issue(invalid)), { statusCode: 401 });
  }
  const otherKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  await assert.rejects(verify(await issue({}, otherKey)), { statusCode: 401 });
  await assert.rejects(verify(await issue({ email: 'student@example.com' })), { statusCode: 403 });
  await assert.rejects(verify('Bearer not-an-access-token'), { statusCode: 401 });
  const offline = createReviewVerifier(async () => { throw new Error('offline'); }, policy);
  await assert.rejects(offline(await issue()), { statusCode: 503 });
});

test('검수 엔드포인트는 일반 학습자와 검수자 위조를 거부하고 확인한 버전만 전달한다', async t => {
  const routes = require('../src/modules/questions/learner-admin-review.routes');
  const calls = [];
  const record = (_db, actor, input) => { calls.push({ actor, input }); return { ok: true }; };
  const app = express();
  app.use(express.json());
  app.use('/api/v1/admin/reviews', routes({ verify, db: null, service: {
    listReviews: record, getReview: record, decideReview: record,
  } }));
  app.use(errorMiddleware);
  const server = await listen(app);
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = 'http://127.0.0.1:' + server.address().port + '/api/v1/admin/reviews';
  const headers = { Authorization: await issue(), 'X-Leren-Review': '1', 'Content-Type': 'application/json' };
  const id = randomUUID();
  const detail = url + '/' + id;
  const decision = detail + '/decision';
  const payload = { decision: 'APPROVE', comment: '근거 확인', version: 'c'.repeat(64) };
  const post = body => fetch(decision, { method: 'POST', headers, body: JSON.stringify(body) });
  for (const h of [{}, { Authorization: headers.Authorization }, { ...headers, Authorization: 'Bearer learner' }]) {
    const res = await fetch(url, { headers: h });
    assert.equal(res.status, 401);
    assert.match(res.headers.get('cache-control'), /no-store/);
  }
  assert.equal((await fetch(url, { headers: { ...headers, Authorization: await issue({ email: 'other@example.com' }) } })).status, 403);
  for (const path of ['?limit=101', '?status=bad', '?offset=-1', '?limit=1&limit=2', '?email=x', '/bad-id']) {
    assert.equal((await fetch(url + path, { headers })).status, 422);
  }
  for (const invalid of [{ reviewerId: id }, { reusable: 1 }, { comment: '  ' }, { version: '' },
    { version: undefined }, { decision: 'REJECT', reusable: true }, { decision: 'PUBLISH' }]) {
    assert.equal((await post({ ...payload, ...invalid })).status, 422);
  }
  assert.deepEqual(calls, []);
  assert.equal((await fetch(url + '?status=REVIEW_PENDING&limit=3&offset=1', { headers })).status, 200);
  assert.equal((await fetch(detail, { headers })).status, 200);
  const result = await post(payload);
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), { success: true, data: { ok: true } });
  assert.deepEqual(calls, [
    { actor: reviewer, input: { status: 'REVIEW_PENDING', limit: 3, offset: 1 } },
    { actor: reviewer, input: id },
    { actor: reviewer, input: { ...payload, reusable: false, requestId: id } },
  ]);
});
