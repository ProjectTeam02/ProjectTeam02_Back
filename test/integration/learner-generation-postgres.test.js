const assert = require('node:assert/strict');
const test = require('node:test');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { writeFile } = require('node:fs/promises');
const { setTimeout: delay } = require('node:timers/promises');
const express = require('express');
const { DataSource } = require('typeorm');
const listen = require('../helpers/listen-test-server');

const config = process.env.LEREN_LEARNER_GENERATION_PG_CONFIG;

test('learner generation through Express, two services and PostgreSQL', { skip: !config, timeout: 120000 }, async t => {
  const E = require('@leren/database');
  const env = require('../../src/config/env');
  const { issueAccessToken } = require('../../src/common/utils/token.util');
  const makeService = require('../../src/modules/questions/learner-generation.service');
  const makeRoutes = require('../../src/modules/questions/learner-generation.routes');
  const review = require('../../src/modules/questions/learner-generation-review.service');
  const { listReviews, getReview, decideReview } = require('../../src/modules/questions/learner-admin-review.service');
  const readyService = require('../../src/modules/notifications/review-ready.service');
  const app = require('../../src/app');
  const oldSecret = env.jwtAccessSecret;
  const db = E.AppDataSource;
  const originalOptions = { ...db.options };
  const pg = JSON.parse(config);
  const shared = { host: '127.0.0.1', port: pg.port, database: pg.database, username: pg.username,
    password: pg.password, ssl: false, synchronize: false, migrationsRun: false };
  db.setOptions(shared);
  const replica = new DataSource({ ...db.options });
  const operator = new DataSource({ ...db.options, username: 'leren_admin', password: pg.adminPassword });
  const servers = [];
  t.after(async () => {
    for (const server of servers) await new Promise(resolve => server.close(resolve));
    for (const connection of [replica, operator, db]) if (connection.isInitialized) await connection.destroy();
    db.setOptions(originalOptions);
    env.jwtAccessSecret = oldSecret;
  });
  await Promise.all([db.initialize(), replica.initialize(), operator.initialize()]);
  env.jwtAccessSecret = randomBytes(32).toString('hex');
  const suffix = randomBytes(4).toString('hex');
  const save = (entity, value) => db.getRepository(entity).save(value);
  const observations = {};
  const started = [];
  const behavior = new Map();
  const policy = { enabled: true, questionCount: 2, timeoutMs: 15000 };
  function responseFor(input) {
    return { requestId: input.requestId, conceptId: input.concept.conceptId, questions: [1, 2].map(index => ({
      questionText: `새로운 예비 문항 ${input.requestId} ${index === 1 ? '사례 고르기' : '풀이 원리 설명'}`,
      explanation: '개념과 선택지에 대한 공통 해설',
      questionCategory: input.requested.questionCategory, difficulty: input.requested.difficulty,
      learningObjective: input.learningObjectives[0],
      sources: input.sources,
      choices: [1, 2, 3, 4].map(position => ({
        text: `생성 보기 ${position}`, isCorrect: position === 1, ...(position !== 1 ? { feedbackText: '각 오답의 피드백' } : {}),
      })),
    })) };
  }
  const generator = {
    async generate(input, { signal }) {
      const entry = { input, signal };
      started.push(entry);
      const override = behavior.get(input.concept.conceptId);
      return override ? override(input) : responseFor(input);
    },
  };
  const primaryService = makeService(db, { generator, policy });
  const secondaryService = makeService(replica, { generator, policy });

  async function serverFor(service) {
    const actual = !service ? app : express()
      .use(express.json()).use('/api/v1', makeRoutes(service))
      .use(require('../../src/common/middleware/error.middleware')).use(app);
    const server = await listen(actual);
    servers.push(server);
    return `http://127.0.0.1:${server.address().port}/api/v1`;
  }
  const [api, second, disabled] = await Promise.all([
    serverFor(primaryService), serverFor(secondaryService), serverFor(),
  ]);
  async function http(base, actor, method, path, { key, body } = {}) {
    const response = await fetch(base + path, {
      method, headers: {
        ...(actor && { authorization: `Bearer ${actor.token}` }),
        ...(key && { 'Idempotency-Key': key }),
        ...(body && { 'content-type': 'application/json' }),
      }, body: body && JSON.stringify(body),
    });
    const json = await response.json();
    return { status: response.status, body: json };
  }
  function data(response, status = 200) {
    assert.equal(response.status, status, JSON.stringify(response.body));
    return response.body.data;
  }
  async function eventually(run, predicate) {
    for (let index = 0; index < 150; index += 1) {
      const value = await run();
      if (predicate(value)) return value;
      await delay(30);
    }
    assert.fail('Expected state was not reached');
  }
  const operatorAccount = await save(E.User, { nickname: `LG-op-${suffix}` });
  async function actor(label) {
    const user = await save(E.User, { nickname: `LG-${label}-${suffix}` });
    const session = await save(E.UserSession, {
      userId: user.userId, loginMethod: 'EMAIL', refreshTokenHash: randomBytes(32).toString('hex'),
      expiresAt: new Date(Date.now() + 600000),
    });
    return { userId: user.userId, token: issueAccessToken(user, session.sessionId) };
  }
  let serial = 0;
  async function fixtures(withReserve = true) {
    serial += 1;
    const tag = `LG-${suffix}-${serial}`;
    const [{ topicNo }] = await db.query(`
      SELECT candidate AS "topicNo" FROM generate_series(20000, 23999) AS candidate
      WHERE NOT EXISTS (SELECT 1 FROM content.topics WHERE topic_no = candidate)
      ORDER BY candidate LIMIT 1
    `);
    const topic = await save(E.Topic, { topicCode: tag, topicNo, title: '생성 테스트 지역', status: 'PUBLISHED' });
    const documentId = `document-${tag}`;
    await operator.query(`
      INSERT INTO ai.rag_documents
        (document_id, source_id, title, source, version, review_status, license_review_status, content_hash)
      VALUES ($1, $1, '승인 문서', 'fixture', 'v1', 'approved', 'APPROVED', $2)
    `, [documentId, randomBytes(32).toString('hex')]);
    const concept = await save(E.Concept, {
      conceptCode: tag, topicId: topic.topicId, title: '경제 학습 개념', status: 'PUBLISHED',
      reviewedBy: operatorAccount.userId, reviewedAt: new Date(), sourceDocumentIds: [documentId],
    });
    const stage = await save(E.Stage, {
      stageCode: tag, topicId: topic.topicId, stageNo: 1, stageType: 'NORMAL', status: 'PUBLISHED',
      title: '복습 원문 Stage', maxQuestionCount: 3, initialMonsterHp: 2, requiredCorrectCount: 2,
      rewardTotalExp: 10, rewardEconomyExp: 5, rewardCoin: 3,
    });
    async function question(kind, reserve) {
      const question = await save(E.Question, {
        questionCode: `${tag}-${kind}`, conceptId: concept.conceptId,
        questionText: `기존 ${kind} 문항`, explanation: '원문 공통 해설', isReviewReserve: reserve,
        status: reserve ? 'APPROVED' : 'PUBLISHED', generatedBy: 'MANUAL',
        learningObjective: '예시에서 원리를 설명한다', difficulty: 'BEGINNER', questionCategory: 'SCENARIO',
      });
      const choices = await save(E.QuestionChoice, [1, 2, 3, 4].map(baseOrder => ({
        questionId: question.questionId, baseOrder, choiceText: `기존 보기 ${baseOrder}`,
        isCorrect: baseOrder === 1, feedbackText: baseOrder === 2 ? '원문에서 선택한 오답의 근거' : null,
      })));
      return { ...question, choices };
    }
    const original = await question('original', false);
    const reserve = withReserve ? await question('reserve', true) : null;
    const root = `/reviews/items/${original.questionId}/reserve`;
    const gen = `${root}/generation`;
    async function addWrong(learner) {
      const attempt = await save(E.LearningAttempt, {
        userId: learner.userId, stageId: stage.stageId, attemptNo: 1, attemptType: 'PLAY', mode: 'START',
        status: 'ABANDONED', endReason: 'ABANDONED', maxQuestionCount: 3, requiredCorrectCount: 2,
        initialHp: 2, finalHp: 1, submittedCount: 1, correctCount: 0, endedAt: new Date(),
      });
      await save(E.QuestionSubmission, {
        submissionId: randomUUID(), attemptId: attempt.attemptId, questionId: original.questionId, sequenceNo: 1,
        choiceId: original.choices[1].choiceId, displayedChoiceOrder: original.choices.map(choice => choice.choiceId),
        selectedPosition: 2, isCorrect: false, hpBefore: 2, hpAfter: 1,
      });
    }
    return { root, gen, concept, topic, stage, original, reserve, documentId, addWrong };
  }
  const start = (base, who, entry, key) => http(base, who, 'POST', entry.gen, { key });
  const statusData = async (base, who, entry) => data(await http(base, who, 'GET', entry.gen));
  const state = async (base, who, entry) => {
    const { job, retryableJob } = await statusData(base, who, entry);
    return retryableJob ?? job;
  };
  const waitFor = (who, entry, status) => eventually(() => state(second, who, entry), job => job?.status === status);
  const linked = requestId => db.getRepository(E.Question).findBy({ generationRequestId: requestId });
  async function answer(who, attempt) {
    const slot = attempt.answers[0];
    return http(api, who, 'POST', `/review-attempts/${attempt.reviewAttemptId}/answers`, { body: {
      submissionId: slot.submissionId, questionId: slot.questionId, choiceId: slot.question.choices[0].choiceId,
    } });
  }
  const submit = async (who, attempt) => data(await answer(who, attempt));
  async function exhaust(who, entry) {
    const attempt = data(await http(api, who, 'POST', `${entry.root}/attempts`), 201);
    assert.equal(attempt.answers[0].questionId, entry.reserve.questionId);
    assert.equal((await submit(who, attempt)).status, 'COMPLETED');
    assert.equal(data(await http(api, who, 'GET', entry.root)).state, 'EXHAUSTED');
  }
  function decide(requestId, decision = 'APPROVE', connection = operator) {
    return review(connection, { requestId, reviewerId: operatorAccount.userId, decision, comment: '격리 검수 기록' });
  }

  await t.test('blocks empty and eligible pools, unauthorized access and unconfigured production', async () => {
    const learner = await actor('owner');
    const stranger = await actor('stranger');
    const empty = await fixtures(false);
    await empty.addWrong(learner);
    assert.equal(data(await http(api, learner, 'GET', empty.gen)).job, null);
    observations.empty = await start(api, learner, empty, 'empty');
    assert.equal(observations.empty.status, 409);
    assert.equal(observations.empty.body.details.state, 'EMPTY');
    const ready = await fixtures();
    await ready.addWrong(learner);
    assert.equal((await start(api, null, ready, 'no-auth')).status, 401);
    assert.equal((await start(api, stranger, ready, 'somebody-else')).status, 404);
    assert.equal((await http(api, stranger, 'GET', ready.gen)).status, 404);
    observations.notExhausted = await start(api, learner, ready, 'has-reserve');
    assert.equal(observations.notExhausted.status, 409);
    assert.equal(observations.notExhausted.body.details.state, 'AVAILABLE');
    await exhaust(learner, ready);
    observations.unconfigured = await start(disabled, learner, ready, 'disabled');
    assert.equal(observations.unconfigured.status, 503);
    assert.equal(observations.unconfigured.body.code, 'REVIEW_GENERATOR_NOT_CONFIGURED');
    assert.equal((await start(api, learner, ready)).status, 422);
    assert.equal((await http(api, learner, 'POST', ready.gen, { key: 'forgery', body: { conceptId: randomUUID() } })).status, 422);
    assert.equal((await http(api, learner, 'GET', `${ready.gen}?requestId=${randomUUID()}`)).status, 422);
    await operator.query("UPDATE ai.rag_documents SET license_review_status = 'PENDING' WHERE document_id = $1", [ready.documentId]);
    assert.equal((await start(api, learner, ready, 'source-before-reserve')).body.code, 'REVIEW_SOURCES_UNAVAILABLE');
    assert.equal(await state(api, learner, ready), null);
    assert.equal(started.length, 0);
  });

  await t.test('deduplicates requests across instances and releases only approved, owner-specific questions', async () => {
    const owner = await actor('happy');
    const other = await actor('other');
    const entry = await fixtures();
    await entry.addWrong(owner);
    await entry.addWrong(other);
    await exhaust(owner, entry);
    await exhaust(other, entry);
    let finish;
    behavior.set(entry.concept.conceptId, input => new Promise(resolve => {
      finish = () => resolve(responseFor(input));
    }));
    const initialCalls = started.length;
    const requests = await Promise.all([
      start(api, owner, entry, 'original-key'), start(second, owner, entry, 'different-key'), start(api, owner, entry, 'original-key'),
    ]);
    assert.deepEqual(requests.map(response => response.status).sort(), [200, 200, 202]);
    observations.accepted = requests.find(response => response.status === 202);
    observations.reused = requests.find(response => response.status === 200);
    const accepted = data(observations.accepted, 202).job;
    assert.equal(accepted.status, 'ACCEPTED');
    assert.ok(requests.every(response => response.body.data.job.requestId === accepted.requestId));
    await eventually(() => finish, Boolean);
    assert.equal(started.length, initialCalls + 1);
    const { input } = started.at(-1);
    assert.equal(input.original.questionId, entry.original.questionId);
    assert.equal(input.original.selectedWrongChoice.feedbackText, '원문에서 선택한 오답의 근거');
    assert.equal(input.original.explanation, '원문 공통 해설');
    assert.deepEqual(input.sources, [{ documentId: entry.documentId, documentVersion: 'v1' }]);
    assert.ok(input.existingQuestions.some(question => question.questionCode === entry.reserve.questionCode));
    assert.equal(input.userId, undefined);
    observations.generating = await http(second, owner, 'GET', entry.gen);
    assert.equal(data(observations.generating).job.status, 'GENERATING');
    assert.equal(await state(second, other, entry), null);
    finish();
    await waitFor(owner, entry, 'PENDING_REVIEW');
    observations.pending = await http(second, owner, 'GET', entry.gen);
    const pending = await linked(accepted.requestId);
    assert.equal(pending.length, 2);
    assert.ok(pending.every(question => question.status === 'REVIEW_PENDING' && question.isReviewReserve));
    assert.equal(data(await start(second, owner, entry, 'while-pending')).job.requestId, accepted.requestId);
    assert.equal(started.length, initialCalls + 1);
    assert.equal(data(await http(api, owner, 'GET', entry.root)).nextQuestion, null);
    assert.equal((await http(api, owner, 'POST', `${entry.root}/attempts`)).status, 409);
    await assert.rejects(() => decide(accepted.requestId, 'APPROVE', db), { statusCode: 403 });
    await operator.query("UPDATE ai.rag_documents SET version = 'v2' WHERE document_id = $1", [entry.documentId]);
    await assert.rejects(() => decide(accepted.requestId), { statusCode: 409 });
    await operator.query("UPDATE ai.rag_documents SET version = 'v1' WHERE document_id = $1", [entry.documentId]);
    // 두 서버가 동시에 실행돼도 신청한 계정의 활성 기기에만 승인 요청당 한 번 발송해요.
    const sent = [];
    const pushClient = { send: async messages => {
      sent.push(...messages);
      return messages.map(m => m.to.startsWith('invalid')
        ? { status: 'error', details: { error: 'DeviceNotRegistered' } } : { status: 'ok' });
    } };
    const first = readyService({ dataSource: db, pushClient });
    const secondServer = readyService({ dataSource: replica, pushClient });
    for (const user of [owner, other]) {
      const path = '/users/me/notification-settings';
      assert.equal(data(await http(api, user, 'GET', path)).reviewReadyEnabled, false);
      const body = { reviewReadyEnabled: true };
      assert.equal(data(await http(api, user, 'PATCH', path, { body })).reviewReadyEnabled, true);
      await save(E.UserDevice, { deviceUuid: randomUUID(), userId: user.userId, platform: 'ANDROID',
        notificationPermission: true, pushToken: 'active-' + user.userId });
    }
    const invalid = await save(E.UserDevice, { deviceUuid: randomUUID(), userId: owner.userId, platform: 'ANDROID',
      notificationPermission: true, pushToken: 'invalid-' + owner.userId });
    await save(E.UserDevice, { deviceUuid: randomUUID(), userId: owner.userId, platform: 'ANDROID',
      notificationPermission: false, pushToken: 'blocked-' + owner.userId });
    assert.equal((await first.runOnce()).reserved, 0);
    assert.equal((await decide(accepted.requestId)).status, 'APPROVED');
    const counts = await Promise.all([first.runOnce(), secondServer.runOnce()]);
    assert.equal(counts[0].sent + counts[1].sent, 1);
    assert.equal(counts[0].deactivated + counts[1].deactivated, 1);
    assert.equal((await first.runOnce()).reserved, 0);
    assert.deepEqual(sent.map(message => message.to).sort(), ['active-' + owner.userId, invalid.pushToken]);
    assert.deepEqual(sent[0].data, { type: 'REVIEW_READY', originalQuestionId: entry.original.questionId });
    assert.equal((await db.getRepository(E.UserDevice).findOneByOrFail({ deviceId: invalid.deviceId })).isActive, false);
    observations.ready = await http(second, owner, 'GET', entry.gen);
    assert.equal(data(observations.ready).job.status, 'READY');
    assert.ok((await linked(accepted.requestId)).every(question => question.reviewedBy === operatorAccount.userId && question.reviewedAt));
    observations.approvedPool = await http(api, owner, 'GET', entry.root);
    const view = data(observations.approvedPool);
    assert.equal(view.preparedCount, 3);
    assert.equal(view.completedCount, 1);
    assert.ok(pending.some(question => question.questionId === view.nextQuestion.questionId));
    assert.ok(view.nextQuestion.choices.every(choice => !choice.isCorrect && !choice.feedbackText));
    assert.equal(data(await http(second, other, 'GET', entry.root)).preparedCount, 1);
    assert.equal((await http(second, other, 'POST', `${entry.root}/attempts`)).status, 409);
    const opened = data(await http(api, owner, 'POST', `${entry.root}/attempts`), 201);
    assert.equal((await http(second, other, 'GET', `/review-attempts/${opened.reviewAttemptId}`)).status, 404);
    assert.equal(started.length, initialCalls + 1);
    await operator.query("UPDATE ai.rag_documents SET license_review_status = 'REJECTED' WHERE document_id = $1", [entry.documentId]);
    assert.equal((await http(api, owner, 'GET', `/review-attempts/${opened.reviewAttemptId}`)).status, 404);
    assert.equal(data(await http(api, owner, 'GET', entry.root)).preparedCount, 1);
    await operator.query("UPDATE ai.rag_documents SET license_review_status = 'APPROVED' WHERE document_id = $1", [entry.documentId]);
    const graded = await submit(owner, opened);
    assert.equal(graded.status, 'COMPLETED');
    assert.equal(data(await http(api, owner, 'GET', entry.root)).completedCount, 2);
    await submit(owner, data(await http(api, owner, 'POST', `${entry.root}/attempts`), 201));
    assert.equal(data(await http(api, owner, 'GET', entry.root)).state, 'EXHAUSTED');
    assert.equal(data(await start(api, owner, entry, 'different-key')).job.requestId, accepted.requestId);
    assert.equal(data(await start(api, owner, entry, 'while-pending')).job.requestId, accepted.requestId);
    assert.equal(started.length, initialCalls + 1);

    const boss = require('../../src/modules/quizzes/boss-question.repository');
    const [{ eligible }] = await db.query(`
      SELECT count(*)::int AS eligible FROM content.questions WHERE concept_id = $1 AND NOT is_review_reserve
    `, [entry.concept.conceptId]);
    await db.getRepository(E.Question).update(pending.map(question => question.questionId), { status: 'PUBLISHED' });
    try {
      assert.equal((await boss.eligibleCounts(db.manager)).find(row => row.topic_id === entry.topic.topicId).eligible, eligible);
      assert.equal(data(await http(api, owner, 'GET', `/quizzes/generate?conceptId=${entry.concept.conceptId}`)).id, entry.original.questionId);
    } finally {
      await db.getRepository(E.Question).update(pending.map(question => question.questionId), { status: 'APPROVED' });
    }
    behavior.delete(entry.concept.conceptId);
    const renewed = data(await start(api, owner, entry, 'after-exhaustion'), 202).job;
    await waitFor(owner, entry, 'PENDING_REVIEW');
    assert.notEqual(renewed.requestId, accepted.requestId);
    await decide(renewed.requestId, 'REJECT');
    const rejected = await statusData(api, owner, entry);
    assert.equal(rejected.job.failureCode, 'REVIEW_REJECTED');
    assert.equal(rejected.job.canRetry, false);
    assert.equal(data(await start(second, owner, entry, 'after-rejection')).job.requestId, renewed.requestId);
    assert.equal((await first.runOnce()).reserved, 0);
  });

  // 같은 원문에서 같은 오답을 고르고 기본 예비 문항을 소진한 두 학습자를 준비한다.
  async function approvedPair({ privateOnly = false } = {}) {
    const entry = await fixtures();
    const owner = await actor(`A-${serial}`);
    const recipient = await actor(`B-${serial}`);
    for (const user of [owner, recipient]) {
      await entry.addWrong(user);
      await exhaust(user, entry);
    }
    // 숫자만 바뀐 변형을 공유 후보로 쓰지 않도록 본문의 풀이 상황을 구분한다.
    behavior.set(entry.concept.conceptId, input => {
      const output = responseFor(input);
      output.questions[0].questionText = '아르바이트 대신 축구를 선택하면 포기하는 가치는 무엇인가요?';
      output.questions[1].questionText = '한정된 예산으로 도서관을 지을 때 차선의 대안을 비교하는 이유를 고르세요.';
      return output;
    });
    const source = data(await start(api, owner, entry, 'source'), 202).job;
    await waitFor(owner, entry, 'PENDING_REVIEW');
    behavior.delete(entry.concept.conceptId);
    if (privateOnly) await decide(source.requestId);
    else await review(operator, { requestId: source.requestId, reviewerId: operatorAccount.userId,
      decision: 'APPROVE', reusable: true, comment: '개인 정보 없는 공용 학습 문항으로 검수' });
    const ids = (await linked(source.requestId)).map(row => row.questionId).sort();
    assert.equal(ids.length, 2);
    return { entry, owner, recipient, source, ids };
  }
  const overview = async (user, entry) => data(await http(second, user, 'GET', entry.root));
  const openReserve = async (user, entry) => data(await http(api, user, 'POST', `${entry.root}/attempts`), 201);
  async function assignedIds(user, job) {
    const rows = await operator.query(`
      SELECT question_id FROM review.reserve_assignments WHERE user_id = $1 AND request_id = $2
    `, [user.userId, job.requestId]);
    return rows.map(row => row.question_id).sort();
  }

  await t.test('공유 승인 문항은 요청한 사람에게만 한 번 배정하고, 생성 호출과 풀이 이력을 분리한다', async () => {
    const { entry, owner, recipient, source, ids } = await approvedPair();
    const other = await actor('unassigned');
    await entry.addWrong(other);
    await exhaust(other, entry);
    assert.equal((await overview(recipient, entry)).state, 'EXHAUSTED');
    const before = started.length;
    const responses = await Promise.all([
      start(api, recipient, entry, 'reuse'), start(second, recipient, entry, 'reuse'),
      start(second, recipient, entry, 'reuse-retry'),
    ]);
    const jobs = responses.map(response => data(response, 200).job);
    const job = jobs[0];
    assert.notEqual(job.requestId, source.requestId);
    assert.ok(jobs.every(item => item.requestId === job.requestId && item.status === 'READY' && item.questionCount === 2));
    assert.deepEqual(await assignedIds(recipient, job), ids);
    assert.deepEqual(await linked(job.requestId), []);
    const record = await db.getRepository(E.AiRequest).findOneByOrFail({ requestId: job.requestId });
    assert.equal(record.inputTokens, 0);
    assert.equal(record.outputTokens, 0);
    assert.equal(Number(record.estimatedCost), 0);
    assert.equal((await state(second, owner, entry)).requestId, source.requestId);
    assert.equal((await state(api, recipient, entry)).requestId, job.requestId);
    assert.equal(await state(api, other, entry), null);
    assert.equal((await overview(other, entry)).preparedCount, 1);
    assert.equal((await http(second, other, 'POST', `${entry.root}/attempts`)).status, 409);
    const visible = await overview(recipient, entry);
    assert.equal(visible.preparedCount, 3);
    assert.equal(visible.completedCount, 1);
    assert.ok(visible.nextQuestion.choices.every(choice => !choice.isCorrect && !choice.feedbackText));
    const solved = [];
    while (solved.length < ids.length) {
      const attempt = await openReserve(recipient, entry);
      const path = `/review-attempts/${attempt.reviewAttemptId}`;
      solved.push(attempt.answers[0].questionId);
      assert.equal((await http(second, other, 'GET', path)).status, 404);
      assert.equal((await answer(other, attempt)).status, 404);
      assert.equal((await submit(recipient, attempt)).status, 'COMPLETED');
      assert.equal(data(await http(second, recipient, 'GET', path)).status, 'COMPLETED');
    }
    assert.deepEqual(solved.sort(), ids);
    assert.equal((await overview(recipient, entry)).state, 'EXHAUSTED');
    assert.equal((await overview(owner, entry)).completedCount, 1);
    assert.equal(data(await start(api, recipient, entry, 'reuse-retry')).job.requestId, job.requestId);
    assert.equal(started.length, before);
    // 새 키로 다시 요청해도 이미 풀었던 두 문항을 돌려주지 않는다.
    const next = data(await start(second, recipient, entry, 'more'), 202).job;
    await waitFor(recipient, entry, 'PENDING_REVIEW');
    assert.notEqual(next.requestId, job.requestId);
    assert.deepEqual(await assignedIds(recipient, next), []);
    assert.equal(started.length, before + 1);
    assert.equal(started.at(-1).input.requested.questionCount, 2);
  });

  await t.test('3문항 중 공유 2개를 즉시 제공하고 부족한 1개만 생성한 뒤 승인 대기와 합계를 반영한다', async () => {
    const { entry, owner, recipient, ids } = await approvedPair();
    const three = await serverFor(makeService(replica, { generator, policy: { ...policy, questionCount: 3 } }));
    const before = started.length;
    behavior.set(entry.concept.conceptId, input => {
      const output = responseFor(input);
      output.questions = output.questions.slice(0, input.requested.questionCount);
      output.questions[0].questionText = '무료 행사에 참여할 때에도 기회비용이 생기는 사례는 어느 것인가요?';
      return output;
    });
    const job = data(await start(three, recipient, entry, 'mixed'), 202).job;
    assert.deepEqual(await assignedIds(recipient, job), ids);
    const [fresh] = await eventually(() => linked(job.requestId),
      rows => rows.length === 1 && rows[0].status === 'REVIEW_PENDING');
    assert.equal(started.length, before + 1);
    assert.equal(started.at(-1).input.requested.questionCount, 1);
    const partial = await state(second, recipient, entry);
    assert.equal(partial.status, 'READY');
    assert.equal(partial.questionCount, 2);
    assert.equal(partial.generationRequestId, job.requestId);
    assert.equal((await state(api, recipient, entry)).requestId, partial.requestId);
    assert.equal((await overview(recipient, entry)).preparedCount, 3);
    const solved = [];
    for (let step = 0; step < 2; step++) {
      const attempt = await openReserve(recipient, entry);
      solved.push(attempt.answers[0].questionId);
      await submit(recipient, attempt);
    }
    assert.deepEqual(solved.sort(), ids);
    assert.equal((await state(api, recipient, entry)).status, 'PENDING_REVIEW');
    assert.equal((await overview(recipient, entry)).state, 'EXHAUSTED');
    assert.equal(data(await start(three, recipient, entry, 'mixed-wait')).job.requestId, job.requestId);
    assert.equal(started.length, before + 1);
    await decide(job.requestId);
    const ready = await state(api, recipient, entry);
    assert.equal(ready.status, 'READY');
    assert.notEqual(ready.requestId, partial.requestId);
    assert.equal(ready.requestId, job.requestId);
    assert.equal(ready.questionCount, 3);
    const view = await overview(recipient, entry);
    assert.equal(view.preparedCount, 4);
    assert.equal(view.completedCount, 3);
    assert.equal(view.nextQuestion.questionId, fresh.questionId);
    assert.equal((await overview(owner, entry)).preparedCount, 3);
  });

  await t.test('공유 문항 배정 후 출처 버전이 바뀌면 목록과 진행 중인 응시 조회·제출을 차단한다', async () => {
    const { entry, recipient } = await approvedPair();
    assert.equal(data(await start(api, recipient, entry, 'valid')).job.status, 'READY');
    const attempt = await openReserve(recipient, entry);
    await operator.query("UPDATE ai.rag_documents SET version = 'v2' WHERE document_id = $1", [entry.documentId]);
    assert.equal((await overview(recipient, entry)).preparedCount, 1);
    assert.equal((await http(second, recipient, 'GET', `/review-attempts/${attempt.reviewAttemptId}`)).status, 404);
    assert.equal((await answer(recipient, attempt)).status, 404);
  });

  await t.test('재사용을 철회하면 배정 권한만 사라지고 원래 요청자의 풀이 권한은 유지된다', async () => {
    const { entry, owner, recipient, source } = await approvedPair();
    await start(api, recipient, entry, 'before-revoke');
    const attempt = await openReserve(recipient, entry);
    await operator.query(`
      UPDATE tutor.ai_requests SET knowledge_scope =
        jsonb_set(knowledge_scope, '{learnerReview,reviewDecision,reusable}', 'false'::jsonb)
      WHERE request_id = $1`, [source.requestId]);
    assert.equal((await overview(recipient, entry)).preparedCount, 1);
    assert.equal((await answer(recipient, attempt)).status, 404);
    assert.equal((await overview(owner, entry)).preparedCount, 3);
    assert.equal((await state(api, recipient, entry)).questionCount, 0);
    assert.equal((await start(api, recipient, entry, 'after-revoke')).status, 202);
    await waitFor(recipient, entry, 'PENDING_REVIEW');
  });

  await t.test('개인 승인, 출처 변경, 학습 조건 불일치 및 이미 푼 코드의 개정판은 재사용하지 않는다', async () => {
    const cases = [
      ['private'], ['changed-source'], ['solved-code'],
      ['difficulty', { difficulty: 'ADVANCED' }],
      ['category', { questionCategory: 'COMPARISON' }],
      ['objective', { learningObjective: '그래프에서 균형 가격을 찾는다' }],
    ];
    for (const [reason, change] of cases) {
      const { entry, recipient, ids } = await approvedPair({ privateOnly: reason === 'private' });
      if (reason === 'changed-source') {
        await operator.query("UPDATE ai.rag_documents SET version = 'v2' WHERE document_id = $1", [entry.documentId]);
      } else if (reason === 'solved-code') {
        // 문항 ID가 달라도 이미 학습·복습에서 제출한 코드라면 새 콘텐츠로 세지 않는다.
        for (const [index, solved] of [entry.reserve, entry.original].entries()) {
          await operator.getRepository(E.Question).update(ids[index], { questionCode: solved.questionCode, version: 2 });
        }
      } else if (change) {
        await operator.getRepository(E.Question).update(ids, change);
      }
      const before = started.length;
      const next = data(await start(api, recipient, entry, reason), 202).job;
      await waitFor(recipient, entry, 'PENDING_REVIEW');
      assert.equal(started.length, before + 1, reason);
      assert.equal(started.at(-1).input.requested.questionCount, 2, reason);
      assert.deepEqual(await assignedIds(recipient, next), [], reason);
      assert.equal((await overview(recipient, entry)).preparedCount, 1, reason);
    }
  });

  await t.test('동의 철회·자료 회수·풀이 완료·오래된 승인에는 알림을 보내지 않는다', async () => {
    let calls = 0;
    const ready = readyService({ dataSource: db, pushClient: { send: async () => { calls++; return []; } } });
    for (const reason of ['disabled', 'opt-out', 'withdrawn', 'completed', 'expired']) {
      const owner = await actor(reason);
      const entry = await fixtures();
      await entry.addWrong(owner);
      await exhaust(owner, entry);
      const path = '/users/me/notification-settings';
      const setEnabled = reviewReadyEnabled => http(api, owner, 'PATCH', path, { body: { reviewReadyEnabled } }).then(data);
      await setEnabled(reason !== 'disabled');
      await save(E.UserDevice, { deviceUuid: randomUUID(), userId: owner.userId, platform: 'ANDROID',
        notificationPermission: true, pushToken: 'active-' + owner.userId });
      const request = data(await start(api, owner, entry, reason), 202).job;
      await waitFor(owner, entry, 'PENDING_REVIEW');
      await decide(request.requestId);
      if (reason === 'disabled') await setEnabled(true);
      if (reason === 'opt-out') await setEnabled(false);
      if (reason === 'withdrawn') {
        await operator.query("UPDATE ai.rag_documents SET license_review_status = 'REJECTED' WHERE document_id = $1", [entry.documentId]);
      }
      if (reason === 'completed') {
        for (let index = 0; index < policy.questionCount; index++) {
          await submit(owner, data(await http(api, owner, 'POST', `${entry.root}/attempts`), 201));
        }
        assert.equal(data(await http(api, owner, 'GET', entry.root)).state, 'EXHAUSTED');
      }
      const counts = await ready.runOnce(new Date(Date.now() + (reason === 'expired' ? 90000000 : 0)));
      assert.equal(counts.reserved, reason === 'disabled' ? 0 : 1, reason);
      assert.equal(counts.skipped, counts.reserved, reason);
      assert.equal(calls, 0, reason);
    }
  });

  await t.test('첫 승인분 소진 후 두 번째 생성 실패 시 새 키로 한 번만 재요청하고 구버전 GET으로도 복구한다', async () => {
    const owner = await actor('retry');
    const entry = await fixtures();
    await entry.addWrong(owner);
    await exhaust(owner, entry);
    const initial = data(await start(api, owner, entry, 'first'), 202).job;
    await waitFor(owner, entry, 'PENDING_REVIEW');
    await decide(initial.requestId);
    for (let n = 0; n < policy.questionCount; n++) await submit(owner, await openReserve(owner, entry));
    assert.equal((await overview(owner, entry)).state, 'EXHAUSTED');

    behavior.set(entry.concept.conceptId, input => ({
      status: 'FAILED', requestId: input.requestId, conceptId: input.concept.conceptId,
    }));
    const rejected = data(await start(second, owner, entry, 'second'), 202).job;
    const failed = await waitFor(owner, entry, 'FAILED');
    assert.equal(failed.failureCode, 'GENERATOR_REPORTED_FAILURE');
    assert.equal(failed.canRetry, true);
    assert.equal(failed.requestId, rejected.requestId);
    const before = started.length;
    // 기존 앱은 job만 보고 새 요청 버튼을 표시한다. 조회와 이전 키의 재전송은 생성하지 않는다.
    assert.deepEqual(await statusData(api, owner, entry), { job: null, retryableJob: failed });
    assert.deepEqual(await statusData(second, owner, entry), { job: null, retryableJob: failed });
    assert.deepEqual(data(await start(api, owner, entry, 'second')), { job: failed });
    assert.equal((await statusData(disabled, owner, entry)).job.canRetry, false);
    assert.equal(started.length, before);

    behavior.delete(entry.concept.conceptId);
    const retries = await Promise.all([
      start(api, owner, entry, 'retry'), start(second, owner, entry, 'retry'), start(second, owner, entry, 'other-key'),
    ]);
    assert.deepEqual(retries.map(response => response.status).sort(), [200, 200, 202]);
    const next = await waitFor(owner, entry, 'PENDING_REVIEW');
    assert.ok(retries.every(response => response.body.data.job.requestId === next.requestId));
    assert.notEqual(next.requestId, failed.requestId);
    assert.equal(next.canRetry, false);
    assert.deepEqual(data(await start(api, owner, entry, 'second')).job, { ...failed, canRetry: false });
    assert.equal(started.length, before + 1);
    assert.equal((await linked(failed.requestId)).length, 0);
    await decide(next.requestId);
    assert.equal((await state(api, owner, entry)).status, 'READY');
    assert.equal((await overview(owner, entry)).state, 'AVAILABLE');
  });

  await t.test('혼합 배정에서 생성이 실패해도 기존 배정분을 모두 풀어야 다시 요청할 수 있다', async () => {
    const { entry, recipient } = await approvedPair();
    const three = await serverFor(makeService(replica, { generator, policy: { ...policy, questionCount: 3 } }));
    behavior.set(entry.concept.conceptId, input => ({
      status: 'FAILED', requestId: input.requestId, conceptId: input.concept.conceptId,
    }));
    const job = data(await start(three, recipient, entry, 'mixed-failure'), 202).job;
    await eventually(() => db.getRepository(E.AiRequest).findOneByOrFail({ requestId: job.requestId }),
      row => row.status === 'FAILED');
    const before = started.length;
    const partial = await statusData(three, recipient, entry);
    assert.equal(partial.job.status, 'READY');
    assert.equal(partial.job.canRetry, false);
    assert.equal(data(await start(three, recipient, entry, 'too-early')).job.requestId, job.requestId);
    for (let n = 0; n < 2; n++) await submit(recipient, await openReserve(recipient, entry));
    const exhausted = await statusData(three, recipient, entry);
    assert.equal(exhausted.job, null);
    assert.equal(exhausted.retryableJob.requestId, job.requestId);
    assert.equal(data(await start(three, recipient, entry, 'too-early')).job.requestId, job.requestId);
    assert.equal(started.length, before);
  });

  await t.test('실패로 남은 작업에 실제 문항이 연결되어 있으면 재요청을 막는다', async () => {
    const owner = await actor('linked');
    const entry = await fixtures();
    await entry.addWrong(owner);
    await exhaust(owner, entry);
    const job = data(await start(api, owner, entry, 'linked'), 202).job;
    await waitFor(owner, entry, 'PENDING_REVIEW');
    await operator.getRepository(E.AiRequest).update(job.requestId, {
      status: 'FAILED', errorCode: 'GENERATOR_REPORTED_FAILURE',
    });
    assert.equal((await statusData(second, owner, entry)).job.canRetry, false);
    assert.equal(data(await start(api, owner, entry, 'different')).job.requestId, job.requestId);
  });

  await t.test('only confirmed failures can start fresh jobs after validation, save and transport errors', async () => {
    const scenarios = [
      ['concept', input => ({ ...responseFor(input), conceptId: randomUUID() }), 'INVALID_GENERATOR_OUTPUT'],
      ['source', input => {
        const result = responseFor(input);
        result.questions[0].sources = [{ documentId: 'other-document', documentVersion: 'unknown' }];
        return result;
      }, 'INVALID_GENERATOR_OUTPUT'],
      ['duplicate', input => {
        const output = responseFor(input);
        output.questions[0].questionText = '  기존  reserve 문항 ';
        return output;
      }, 'DUPLICATE_GENERATED_QUESTION'],
      ['numbers-only', input => {
        const output = responseFor(input);
        output.questions[0].questionText = '가격이 1,000원 오르면 수요량이 어떻게 변하나요?';
        output.questions[1].questionText = '가격이 2000원 오르면 수요량이 어떻게 변하나요 ?';
        return output;
      }, 'DUPLICATE_GENERATED_QUESTION'],
      ['network', () => { throw new Error('fixture transport failure'); }, 'GENERATOR_OUTCOME_UNKNOWN'],
      ['reported', input => ({ requestId: input.requestId, conceptId: input.concept.conceptId, status: 'FAILED' }),
        'GENERATOR_REPORTED_FAILURE'],
      ['rollback', input => {
        const result = responseFor(input);
        result.questions[1].choices[1].text = 'BLOCK_ROLLBACK_FIXTURE';
        return result;
      }, 'GENERATED_QUESTIONS_SAVE_FAILED'],
    ];
    await operator.query(`
      ALTER TABLE content.question_choices ADD CONSTRAINT learner_generation_fixture_write_failure
      CHECK (choice_text <> 'BLOCK_ROLLBACK_FIXTURE')
    `);
    try {
      for (const [label, mock, code] of scenarios) {
        const owner = await actor(label);
        const entry = await fixtures();
        await entry.addWrong(owner);
        await exhaust(owner, entry);
        behavior.set(entry.concept.conceptId, mock);
        const before = started.length;
        const created = data(await start(api, owner, entry, label), 202).job;
        const failed = await waitFor(owner, entry, 'FAILED');
        assert.equal(failed.failureCode, code);
        assert.equal((await linked(created.requestId)).length, 0);
        assert.equal(data(await start(second, owner, entry, label)).job.requestId, created.requestId);
        assert.equal(started.length, before + 1);
        if (code === 'GENERATOR_REPORTED_FAILURE' || code === 'DUPLICATE_GENERATED_QUESTION') {
          assert.equal(failed.canRetry, true);
          behavior.delete(entry.concept.conceptId);
          assert.notEqual(data(await start(second, owner, entry, 'new-key'), 202).job.requestId, created.requestId);
          await waitFor(owner, entry, 'PENDING_REVIEW');
          assert.equal(started.length, before + 2);
        } else {
          assert.equal(failed.canRetry, false);
          assert.deepEqual(data(await start(second, owner, entry, 'new-key')), { job: failed });
          assert.equal(started.length, before + 1);
        }
        if (label === 'network') observations.failed = await http(second, owner, 'GET', entry.gen);
      }
    } finally {
      await operator.query('ALTER TABLE content.question_choices DROP CONSTRAINT learner_generation_fixture_write_failure');
    }
  });

  await t.test('expires lost reservations, fences late results and times out an unresponsive generator', async () => {
    const owner = await actor('stale');
    const entry = await fixtures();
    await entry.addWrong(owner);
    await exhaust(owner, entry);
    const before = started.length;
    const reservation = await primaryService.request(owner.userId, entry.original.questionId, 'undispatched');
    async function expire(requestId) {
      await operator.query(`
        UPDATE tutor.ai_requests SET knowledge_scope = jsonb_set(knowledge_scope, '{learnerReview,expiresAt}',
          to_jsonb(clock_timestamp() - interval '1 second')) WHERE request_id = $1
      `, [requestId]);
    }
    await expire(reservation.status.requestId);
    const expired = await statusData(second, owner, entry);
    assert.equal(expired.job, null);
    assert.equal(expired.retryableJob.failureCode, 'DISPATCH_EXPIRED');
    assert.equal(expired.retryableJob.canRetry, true);
    await primaryService.dispatch(reservation.dispatch);
    assert.equal(started.length, before);

    const late = await fixtures();
    await late.addWrong(owner);
    await exhaust(owner, late);
    let deliver;
    behavior.set(late.concept.conceptId, input => new Promise(resolve => {
      deliver = () => resolve(responseFor(input));
    }));
    const lateReservation = await primaryService.request(owner.userId, late.original.questionId, 'late');
    const lateJob = lateReservation.status;
    const lateWorker = primaryService.dispatch(lateReservation.dispatch);
    await eventually(() => deliver, Boolean);
    await expire(lateJob.requestId);
    const restarted = await serverFor(makeService(replica, { generator, policy }));
    assert.equal((await state(restarted, owner, late)).failureCode, 'GENERATOR_OUTCOME_UNKNOWN');
    deliver();
    await lateWorker;
    assert.equal(data(await start(restarted, owner, late, 'late-again')).job.status, 'FAILED');
    assert.equal((await linked(lateJob.requestId)).length, 0);

    const timeout = await fixtures();
    await timeout.addWrong(owner);
    await exhaust(owner, timeout);
    behavior.set(timeout.concept.conceptId, () => new Promise(() => {}));
    const short = await serverFor(makeService(replica, { generator, policy: { ...policy, timeoutMs: 1000 } }));
    const timed = data(await start(short, owner, timeout, 'timeout'), 202).job;
    const result = await waitFor(owner, timeout, 'FAILED');
    assert.equal(result.failureCode, 'GENERATOR_OUTCOME_UNKNOWN');
    assert.equal((await linked(timed.requestId)).length, 0);
    assert.equal(started.length, before + 2);
  });
  await t.test('web review verifies the actor and the exact batch, then releases it once using app_user', async () => {
    const hash = text => createHash('sha256').update(text).digest('hex');
    const email = `admin-${suffix}@example.com`;
    const admin = await save(E.User, { email, nickname: `LG-admin-${suffix}` });
    const reviewer = { email, identityHash: hash(email), userIdHash: hash(admin.userId) };
    const wrongPin = { ...reviewer, userIdHash: hash(randomUUID()) };
    const owner = await actor('web');
    const entry = await fixtures();
    await entry.addWrong(owner);
    await exhaust(owner, entry);
    const { requestId } = data(await start(api, owner, entry, 'web-review'), 202).job;
    await waitFor(owner, entry, 'PENDING_REVIEW');
    await assert.rejects(() => listReviews(db, wrongPin), { statusCode: 403 });
    await assert.rejects(() => getReview(db, null, requestId), { statusCode: 403 });
    await assert.rejects(() => getReview(db, reviewer, randomUUID()), { statusCode: 404 });
    const list = await listReviews(db, reviewer, { status: 'REVIEW_PENDING', limit: 1, offset: 0 });
    assert.equal(list.items[0].requestId, requestId);
    assert.equal(list.items[0].questionCount, 2);
    assert.equal(list.total, list.counts.REVIEW_PENDING);
    assert.equal(list.items[0].userId, undefined);
    assert.deepEqual((await listReviews(db, reviewer, { status: 'REVIEW_PENDING', offset: list.total })).items, []);
    const initial = await getReview(db, reviewer, requestId);
    assert.equal(initial.originalQuestion, entry.original.questionText);
    assert.match(initial.version, /^[0-9a-f]{64}$/);
    assert.ok(initial.questions.every(q => q.shapeOk && q.sourcesCurrent && q.choices.length === 4));
    assert.equal(initial.questions[0].sources[0].generatedVersion, 'v1');
    const input = { requestId, decision: 'APPROVE', comment: '웹 검수 완료', reusable: true, version: initial.version };
    await assert.rejects(() => decideReview(db, wrongPin, input), { statusCode: 403 });
    await assert.rejects(() => decideReview(db, reviewer, { ...input, version: '' }), { statusCode: 422 });
    await operator.query("UPDATE ai.rag_documents SET version = 'v2' WHERE document_id = $1", [entry.documentId]);
    const changedSource = await getReview(db, reviewer, requestId);
    assert.equal(changedSource.questions[0].sourcesCurrent, false);
    assert.equal(changedSource.questions[0].sources[0].currentVersion, 'v2');
    await assert.rejects(() => decideReview(db, reviewer, { ...input, version: changedSource.version }), { statusCode: 409 });
    await operator.query("UPDATE ai.rag_documents SET version = 'v1' WHERE document_id = $1", [entry.documentId]);
    await db.getRepository(E.QuestionChoice).update({ questionId: initial.questions[0].questionId, baseOrder: 2 },
      { feedbackText: '정정된 피드백' });
    await assert.rejects(() => decideReview(db, reviewer, input), { statusCode: 409 });
    const updated = await getReview(db, reviewer, requestId);
    assert.notEqual(updated.version, initial.version);
    const settled = await Promise.allSettled([db, replica].map(connection =>
      decideReview(connection, reviewer, { ...input, version: updated.version, reviewerId: owner.userId })));
    assert.equal(settled.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(settled.find(result => result.status === 'rejected').reason.statusCode, 409);
    const approved = await getReview(db, reviewer, requestId);
    assert.equal(approved.status, 'APPROVED');
    assert.equal(approved.reviewComment, input.comment);
    assert.equal(approved.reusable, true);
    assert.ok(approved.reviewedAt);
    const job = await db.getRepository(E.AiRequest).findOneByOrFail({ requestId });
    assert.deepEqual(job.knowledgeScope.learnerReview.reviewDecision.audit,
      { identityHash: reviewer.identityHash, mapping: 'MEMBER', version: updated.version });
    assert.ok((await linked(requestId)).every(q => q.reviewedBy === admin.userId));
    assert.equal((await state(second, owner, entry)).status, 'READY');
    const pool = data(await http(api, owner, 'GET', entry.root));
    assert.equal(pool.preparedCount, 3);
    assert.ok(approved.questions.some(q => q.questionId === pool.nextQuestion.questionId));

    // 앱 계정 없는 팀 검수자는 명시적인 감사 FK만 사용하며 실제 검수자 식별 기록을 남긴다.
    const teamEmail = `team-${suffix}@example.com`;
    const team = { email: teamEmail, identityHash: hash(teamEmail), auditUserHash: reviewer.userIdHash };
    const other = await fixtures();
    await other.addWrong(owner);
    await exhaust(owner, other);
    const rejectedId = data(await start(api, owner, other, 'web-reject'), 202).job.requestId;
    await waitFor(owner, other, 'PENDING_REVIEW');
    const pending = await getReview(db, team, rejectedId);
    const reject = { requestId: rejectedId, decision: 'REJECT', comment: '근거 보완 필요', version: pending.version };
    await assert.rejects(() => decideReview(db, team, { ...reject, reusable: true }), { statusCode: 422 });
    assert.equal((await decideReview(db, team, reject)).status, 'REJECTED');
    assert.equal((await state(second, owner, other)).failureCode, 'REVIEW_REJECTED');
    const rejected = await db.getRepository(E.AiRequest).findOneByOrFail({ requestId: rejectedId });
    assert.deepEqual(rejected.knowledgeScope.learnerReview.reviewDecision.audit,
      { identityHash: team.identityHash, mapping: 'AUDIT_FK', version: pending.version });
    await db.getRepository(E.User).update({ userId: admin.userId }, { accountStatus: 'SUSPENDED' });
    await assert.rejects(() => listReviews(db, reviewer), { statusCode: 403 });
    await assert.rejects(() => listReviews(db, team), { statusCode: 403 });
  });
  if (process.env.LEREN_GENERATION_EVIDENCE_PATH) {
    await writeFile(process.env.LEREN_GENERATION_EVIDENCE_PATH, JSON.stringify(observations, null, 2) + '\n');
  }
});
