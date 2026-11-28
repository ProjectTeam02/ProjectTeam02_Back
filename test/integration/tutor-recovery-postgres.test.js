const assert = require('node:assert/strict');
const { randomUUID, createHash } = require('node:crypto');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { createServer } = require('node:http');
const test = require('node:test');
const listen = require('../helpers/listen-test-server');
const { Client } = require('pg');
const { aiAnswer } = require('../helpers/tutor-fakes');

const config = process.env.LEREN_EXTENDED_API_PG_TEST_CONFIG;
const staleAge = 120_000;

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

test('Tutor recovery with PostgreSQL', { skip: !config, timeout: 90000 }, async t => {
  const E = require('@leren/database');
  const db = E.AppDataSource;
  const env = require('../../src/config/env');
  const tutor = require('../../src/modules/tutor/tutor.service');
  const FastApiClient = require('../../src/clients/fastapi.client');
  const oldDb = { ...db.options };
  const oldEnv = { ...env };
  const options = JSON.parse(config);
  db.setOptions({
    host: '127.0.0.1', port: options.port, database: options.database || 'leren_it',
    username: options.username || 'app_user', password: options.password || 'app_local',
    ssl: false, synchronize: false, migrationsRun: false, logging: false,
  });
  Object.assign(env, { aiDailyLimit: 20, fastapiTimeoutMs: 5000 });
  t.after(async () => {
    if (db.isInitialized) await db.destroy();
    db.setOptions(oldDb);
    Object.assign(env, oldEnv);
  });
  await db.initialize();
  const users = db.getRepository(E.User);
  const requests = db.getRepository(E.AiRequest);
  const messages = db.getRepository(E.AiMessage);
  const sources = db.getRepository(E.AiMessageSource);
  const makeService = (answer = input => aiAnswer(input.requestId, { sources: [] })) =>
    tutor(db, { answer }, { personalizationEnabled: false, metadataEnabled: false });

  async function fixture(service = makeService()) {
    const user = await users.save({ nickname: 'REC-' + randomUUID().slice(0, 12) });
    const { userId } = user;
    const { conversationId } = await service.createConversation(userId, {});
    return {
      userId, conversationId, service,
      send: (clientMessageId, withService = service) =>
        withService.sendMessage(userId, { conversationId, clientMessageId, question: clientMessageId, modelTier: 'BASIC' }),
    };
  }

  async function leavePending({ userId, conversationId }, age = staleAge, key = 'abandoned') {
    const { requestId } = await requests.save({
      userId, conversationId, requestType: 'TUTOR', status: 'RESERVED', modelTier: 'BASIC',
      idempotencyKey: tutor.tutorKey(conversationId, key), reservedAt: new Date(Date.now() - age),
    });
    const parent = await messages.save({ conversationId, requestId, sequenceNo: 1, role: 'USER', status: 'PENDING', clientMessageId: key, content: key });
    await messages.save({ conversationId, requestId, sequenceNo: 2, role: 'ASSISTANT', status: 'PENDING', parentMessageId: parent.messageId, content: '' });
    return requestId;
  }

  async function assertFailed(requestId, errorCode) {
    const failed = await requests.findOneByOrFail({ requestId });
    assert.equal(failed.status, 'FAILED');
    assert.ok(failed.completedAt);
    if (errorCode) assert.equal(failed.errorCode, errorCode);
    assert.deepEqual((await messages.findBy({ requestId })).map(row => row.status), ['FAILED', 'FAILED']);
    assert.equal(failed.inputTokens, null);
    assert.equal(failed.outputTokens, null);
  }

  await t.test('recovers a committed stale reservation and accepts a new message', async () => {
    const room = await fixture();
    const abandonedId = await leavePending(room);
    assert.equal((await room.service.usage(room.userId)).used, 1);
    const next = await room.send('new');
    await assertFailed(abandonedId, 'TUTOR_REQUEST_STALE');
    assert.equal(next.assistantMessage.status, 'COMPLETED');
    assert.equal((await room.service.usage(room.userId)).used, 1);
    assert.equal(await messages.countBy({ conversationId: room.conversationId }), 4);
    const replay = await room.send('new');
    assert.equal(replay.duplicate, true);
    assert.equal(replay.userMessage.status, 'COMPLETED');
    assert.equal(replay.assistantMessage.status, 'COMPLETED');
    assert.equal(await requests.countBy({ conversationId: room.conversationId }), 2);
  });

  await t.test('a force-killed worker leaves recoverable rows and no duplicate charge', async () => {
    const room = await fixture();
    const worker = spawn(process.execPath, ['-e', `
      const { AppDataSource } = require('@leren/database');
      const createTutor = require('./src/modules/tutor/tutor.service');
      process.once('message', async ({ database, userId, conversationId }) => {
        AppDataSource.setOptions(database);
        await AppDataSource.initialize();
        const tutor = createTutor(AppDataSource, {
          answer: input => {
            process.send(input.requestId);
            return new Promise(() => {});
          },
        }, { personalizationEnabled: false, metadataEnabled: false });
        await tutor.sendMessage(userId, { conversationId, clientMessageId: 'interrupted',
          question: 'interrupted', modelTier: 'BASIC' });
      });
    `], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    const exited = once(worker, 'exit');
    try {
      worker.send({ database: { host: '127.0.0.1', port: options.port, database: db.options.database,
        username: db.options.username, password: db.options.password, ssl: false, synchronize: false },
      userId: room.userId, conversationId: room.conversationId });
      const requestId = await Promise.race([
        once(worker, 'message').then(([message]) => message),
        exited.then(([code]) => assert.fail(`Worker exited before calling the mock AI (code ${code})`)),
      ]);
      assert.equal((await requests.findOneByOrFail({ requestId })).status, 'RESERVED');
      assert.deepEqual((await messages.findBy({ requestId })).map(row => row.status), ['PENDING', 'PENDING']);
      worker.kill('SIGKILL');
      await exited;
      await requests.update({ requestId }, { reservedAt: new Date(Date.now() - staleAge) });
      assert.equal((await room.send('after-worker-exit')).assistantMessage.status, 'COMPLETED');
      await assertFailed(requestId, 'TUTOR_REQUEST_STALE');
      assert.equal((await room.service.usage(room.userId)).used, 1);
    } finally {
      if (worker.exitCode === null && worker.signalCode === null) worker.kill('SIGKILL');
      await exited;
    }
  });

  await t.test('recovery persists when retrying the failed key and when a new reservation hits the daily limit', async () => {
    const retryRoom = await fixture();
    const retryId = await leavePending(retryRoom);
    await assert.rejects(retryRoom.send('abandoned'), { statusCode: 409, message: /이전 요청이 실패했습니다/ });
    await assertFailed(retryId, 'TUTOR_REQUEST_STALE');
    assert.equal(await messages.countBy({ requestId: retryId }), 2);
    assert.equal((await retryRoom.send('retry-with-new-key')).assistantMessage.status, 'COMPLETED');

    const limitedRoom = await fixture();
    const limitedId = await leavePending(limitedRoom);
    const previousLimit = env.aiDailyLimit;
    env.aiDailyLimit = 1;
    try {
      // A successful request in a different conversation uses this learner's single slot.
      const otherRoom = await limitedRoom.service.createConversation(limitedRoom.userId, {});
      await requests.save({ userId: limitedRoom.userId, conversationId: otherRoom.conversationId,
        requestType: 'TUTOR', status: 'SUCCEEDED', modelTier: 'BASIC' });
      await assert.rejects(limitedRoom.send('limited'), { statusCode: 429 });
    } finally { env.aiDailyLimit = previousLimit; }
    await assertFailed(limitedId, 'TUTOR_REQUEST_STALE');
    assert.equal(await messages.countBy({ conversationId: limitedRoom.conversationId }), 2);
  });

  for (const timeoutMs of [5000, 50000]) {
    await t.test(`protects active requests after ${timeoutMs / 1000}s timeout configuration`, async () => {
      const previousTimeout = env.fastapiTimeoutMs;
      env.fastapiTimeoutMs = timeoutMs;
      try {
        const room = await fixture();
        const requestId = await leavePending(room, 55_000);
        await assert.rejects(room.send('concurrent'), { statusCode: 409 });
        assert.equal((await requests.findOneByOrFail({ requestId })).status, 'RESERVED');
        assert.deepEqual((await messages.findBy({ requestId })).map(row => row.status), ['PENDING', 'PENDING']);
        assert.equal((await room.service.usage(room.userId)).used, 1);
        await requests.update({ requestId }, { reservedAt: new Date(Date.now() - staleAge) });
        assert.equal((await room.send('after-expiry')).assistantMessage.status, 'COMPLETED');
        await assertFailed(requestId, 'TUTOR_REQUEST_STALE');
        assert.equal((await room.service.usage(room.userId)).used, 1);
      } finally { env.fastapiTimeoutMs = previousTimeout; }
    });
  }

  await t.test('two recovery contenders reserve once and a late successful worker cannot finalize a failed request', async () => {
    const entered = deferred();
    const winnerEntered = deferred();
    const late = deferred();
    const releaseWinner = deferred();
    const oldService = makeService(async input => {
      entered.resolve(input.requestId);
      await late.promise;
      return aiAnswer(input.requestId, { sources: [] });
    });
    const room = await fixture(oldService);
    const oldResult = room.send('late').then(result => ({ result }), error => ({ error }));
    let contenders = [];
    try {
      const requestId = await entered.promise;
      await requests.update({ requestId }, { reservedAt: new Date(Date.now() - staleAge) });
      const newService = makeService(async input => {
        winnerEntered.resolve(input.requestId);
        await releaseWinner.promise;
        return aiAnswer(input.requestId, { sources: [] });
      });
      contenders = ['recovery-a', 'recovery-b'].map(key =>
        room.send(key, newService).then(result => ({ result }), error => ({ error })));
      const winnerId = await Promise.race([winnerEntered.promise, Promise.all(contenders).then(() => null)]);
      assert.ok(winnerId, 'No recovery contender obtained a reservation');
      const singleConflict = await Promise.race(contenders);
      assert.equal(singleConflict.error?.statusCode, 409);
      await assertFailed(requestId, 'TUTOR_REQUEST_STALE');
      late.resolve();
      const obsolete = await oldResult;
      assert.equal(obsolete.error?.statusCode, 503);
      assert.equal((await requests.findOneByOrFail({ requestId: winnerId })).status, 'RESERVED');
      await assertFailed(requestId, 'TUTOR_REQUEST_STALE');
      releaseWinner.resolve();
      const results = await Promise.all(contenders);
      assert.equal(results.filter(item => item.result).length, 1);
      assert.equal((await room.service.usage(room.userId)).used, 1);
      assert.equal(await requests.countBy({ conversationId: room.conversationId }), 2);
      assert.equal(await messages.countBy({ conversationId: room.conversationId }), 4);
    } finally {
      releaseWinner.resolve();
      late.resolve();
      await Promise.all([oldResult, ...contenders]);
    }
  });

  await t.test('deduplicates approved document and chunk pairs before hitting the database unique index', async () => {
    const [approved, blocked] = [randomUUID(), randomUUID()];
    const admin = new Client({ host: '127.0.0.1', port: options.port, database: db.options.database,
      user: options.sourceAdmin.username, password: options.sourceAdmin.password, ssl: false });
    await admin.connect();
    try {
      await admin.query(`INSERT INTO ai.rag_documents (document_id, source_id, title, source, review_status, content_hash)
        VALUES ($1, 'recovery-test', 'approved fixture', 'fixture', 'approved', $2),
               ($3, 'recovery-test', 'blocked fixture', 'fixture', 'pending', $4)`,
      [approved, createHash('sha256').update(approved).digest('hex'), blocked, createHash('sha256').update(blocked).digest('hex')]);
    } finally { await admin.end(); }
    const source = (documentId, rank, chunkId = 'shared') => ({ documentId, chunkId, documentVersion: 'v1', rank });
    const service = makeService(input => aiAnswer(input.requestId, {
      sources: [source(approved, 3), source(approved, 1), source(approved, 2, 'distinct')],
    }));
    const room = await fixture(service);
    const sent = await room.send('approved-duplicate');
    const stored = await sources.find({ where: { messageId: sent.assistantMessage.messageId }, order: { rank: 'ASC' } });
    assert.deepEqual(stored.map(row => [row.documentId, row.chunkId, row.rank]), [[approved, 'shared', 1], [approved, 'distinct', 2]]);
    const replay = await room.send('approved-duplicate');
    assert.deepEqual(replay.assistantMessage.sources, sent.assistantMessage.sources);
    const withBlocked = makeService(input => aiAnswer(input.requestId, {
      sources: [source(approved, 1), source(blocked, 2), source(blocked, 3)],
    }));
    await assert.rejects(room.send('blocked-duplicate', withBlocked), { statusCode: 503 });
    const failed = await requests.findOneByOrFail({ conversationId: room.conversationId, status: 'FAILED' });
    await assertFailed(failed.requestId);
    const failedMessage = await messages.findOneByOrFail({ requestId: failed.requestId, role: 'ASSISTANT' });
    assert.equal(await sources.countBy({ messageId: failedMessage.messageId }), 0);
    assert.equal((await room.service.usage(room.userId)).used, 1);
  });

  await t.test('the actual FastAPI client timeout fails the reservation without charging quota', async () => {
    const connected = deferred();
    const mock = createServer((req, res) => {
      connected.resolve();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{'); // Leave the body incomplete until the client aborts.
    });
    await listen(mock);
    try {
      const baseUrl = `http://127.0.0.1:${mock.address().port}`;
      const client = new FastApiClient({ baseUrl, timeoutMs: 150 });
      const service = tutor(db, client, { personalizationEnabled: false, metadataEnabled: false });
      const room = await fixture(service);
      await assert.rejects(room.send('timeout'), { statusCode: 503, reason: 'AI_TIMEOUT' });
      await connected.promise;
      const row = await requests.findOneByOrFail({ conversationId: room.conversationId });
      await assertFailed(row.requestId);
      assert.equal((await room.service.usage(room.userId)).used, 0);
    } finally {
      mock.closeAllConnections();
      await new Promise(resolve => mock.close(resolve));
    }
  });
});
