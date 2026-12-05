
const assert = require('node:assert/strict');
const test = require('node:test');
const { randomBytes, randomInt, randomUUID } = require('node:crypto');
const { writeFile } = require('node:fs/promises');
const listenTestServer = require('../helpers/listen-test-server');
const { seoulDatePlusDays } = require('../../src/modules/reviews/autoReview.repository');

const config = process.env.LEREN_EXTENDED_API_PG_TEST_CONFIG;

test('wrong answer collection with Express and isolated PostgreSQL', { skip: !config, timeout: 120000 }, async t => {
  const E = require('@leren/database');
  const { AppDataSource: db } = E;
  const env = require('../../src/config/env');
  const { issueAccessToken } = require('../../src/common/utils/token.util');

  const oldOptions = { ...db.options };
  const oldSecret = env.jwtAccessSecret;
  const oldFastApiUrl = env.fastapiBaseUrl;
  const oldQuestionImportKey = env.questionImportApiKey;
  let server;
  let fakeAi;
  let aiCalls = 0;

  t.after(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    if (fakeAi) await new Promise(resolve => fakeAi.close(resolve));
    if (db.isInitialized) await db.destroy();
    db.setOptions(oldOptions);
    env.jwtAccessSecret = oldSecret;
    env.fastapiBaseUrl = oldFastApiUrl;
    env.questionImportApiKey = oldQuestionImportKey;
  });

  const options = JSON.parse(config);

  db.setOptions({
    host: '127.0.0.1',
    port: options.port,
    database: options.database,
    username: options.username,
    password: options.password,
    ssl: false,
    synchronize: false,
    migrationsRun: false
  });

  await db.initialize();
  env.jwtAccessSecret = randomBytes(32).toString('hex');
  fakeAi = await listenTestServer(require('express')().use((_req, res) => {
    aiCalls += 1;
    res.sendStatus(500);
  }));
  env.fastapiBaseUrl = `http://127.0.0.1:${fakeAi.address().port}`;
  server = await listenTestServer(require('../../src/app'));

  const base = `http://127.0.0.1:${server.address().port}`;
  const suffix = randomBytes(4).toString('hex');

  const combatRules = db.getMetadata(E.LearningAttempt)
    .columns.some(column => column.propertyName === 'bossCombatState');

  const save = (entity, row) => db.getRepository(entity).save(row);

  const items = db.getRepository(E.ReviewItem);
  const attempts = db.getRepository(E.LearningAttempt);
  const submissions = db.getRepository(E.QuestionSubmission);
  const missions = db.getRepository(E.ReviewMission);

  const topic = await save(E.Topic, {
    topicCode: `WR-${suffix}`,
    topicNo: 27000 + randomInt(1000),
    title: '오답 테스트',
    status: 'PUBLISHED'
  });

  const concept = await save(E.Concept, {
    conceptCode: `WR-${suffix}`,
    topicId: topic.topicId,
    title: '개념',
    status: 'PUBLISHED'
  });

  const stage = {
    topicId: topic.topicId,
    status: 'PUBLISHED',
    rewardTotalExp: 10,
    rewardEconomyExp: 5,
    rewardCoin: 3
  };

  const normal = await save(E.Stage, {
    ...stage,
    stageCode: `WR-N-${suffix}`,
    stageNo: 1,
    stageType: 'NORMAL',
    title: '일반',
    maxQuestionCount: 3,
    requiredCorrectCount: 2,
    initialMonsterHp: 2
  });

  const parallel = await save(E.Stage, {
    ...stage,
    stageCode: `WR-P-${suffix}`,
    stageNo: 2,
    stageType: 'NORMAL',
    title: '일반 2',
    maxQuestionCount: 3,
    requiredCorrectCount: 2,
    initialMonsterHp: 2
  });

  const boss = await save(E.Stage, {
    ...stage,
    stageCode: `WR-B-${suffix}`,
    stageNo: 3,
    stageType: 'BOSS',
    title: 'Boss',
    maxQuestionCount: 5,
    requiredCorrectCount: 4,
    initialMonsterHp: 4
  });

  const questions = await save(
    E.Question,
    Array.from({ length: 10 }, (_, index) => ({
      questionCode: `WR-${suffix}-${index}`,
      conceptId: concept.conceptId,
      questionText: '문항',
      explanation: '테스트 해설',
      generatedBy: 'MANUAL',
      status: 'PUBLISHED'
    }))
  );

  await save(
    E.QuestionChoice,
    questions.flatMap(question =>
      [1, 2, 3, 4].map(baseOrder => ({
        questionId: question.questionId,
        baseOrder,
        choiceText: `보기 ${baseOrder}`,
        isCorrect: baseOrder === 1
      }))
    )
  );

  await save(E.StageQuestion, [
    ...[normal, parallel].flatMap(row =>
      questions.slice(0, 3).map((question, index) => ({
        stageId: row.stageId,
        questionId: question.questionId,
        questionOrder: index + 1
      }))
    ),
    ...questions.slice(3, 8).map((question, index) => ({
      stageId: boss.stageId,
      questionId: question.questionId,
      questionOrder: index + 1
    }))
  ]);

  await db.createQueryBuilder()
    .insert()
    .into(E.LevelThreshold)
    .values([
      { scope: 'ACCOUNT', level: 1, requiredExp: 0 },
      { scope: 'ECONOMY', level: 1, requiredExp: 0 }
    ])
    .orIgnore()
    .execute();

  async function user(label, unlock) {
    const account = await save(E.User, {
      nickname: `${label}${suffix}`
    });

    if (unlock) {
      await save(E.UserStageProgress, {
        userId: account.userId,
        stageId: unlock.stageId,
        progressStatus: 'PASSED',
        firstPassedAt: new Date()
      });
    }

    const session = await save(E.UserSession, {
      userId: account.userId,
      loginMethod: 'EMAIL',
      refreshTokenHash: randomBytes(32).toString('hex'),
      expiresAt: new Date(Date.now() + 600000)
    });

    return {
      id: account.userId,
      token: issueAccessToken(account, session.sessionId)
    };
  }

  async function http(method, path, actor, body, extraHeaders = {}) {
    const headers = {
      ...(actor && { authorization: `Bearer ${actor.token}` }),
      ...extraHeaders
    };

    if (body !== undefined) {
      headers['content-type'] = 'application/json';
    }

    const res = await fetch(`${base}/api/v1${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body)
    });

    return {
      status: res.status,
      body: await res.json()
    };
  }

  function data(response, status = 200) {
    assert.equal(response.status, status, JSON.stringify(response.body));
    assert.equal(response.body.success, true);
    return response.body.data;
  }

  const start = async (actor, row, mode = 'START') =>
    data(
      await http(
        'POST',
        row === boss
          ? `/bosses/${row.stageId}/attempts`
          : `/stages/${row.stageId}/attempts`,
        actor,
        { mode }
      ),
      201
    );

  const wrong = actor => http('GET', '/reviews/items?source=WRONG', actor);

  const bookmark = (actor, method, questionId) =>
    http(method, `/questions/${questionId}/bookmark`, actor);

  const historyStage = await save(E.Stage, {
    ...stage, stageCode: `WR-H-${suffix}`, stageNo: 4, stageType: 'NORMAL',
    title: '보존된 과거 Stage', status: 'ARCHIVED', maxQuestionCount: 3, requiredCorrectCount: 2, initialMonsterHp: 2,
  });
  let historyAttemptNo = 0;
  async function priorAnswer(actor, questionId, isCorrect = true) {
    const choices = await db.getRepository(E.QuestionChoice).find({ where: { questionId }, order: { baseOrder: 'ASC' } });
    const selected = choices.find(choice => choice.isCorrect === isCorrect);
    assert.ok(selected);
    const attempt = await save(E.LearningAttempt, {
      userId: actor.id, stageId: historyStage.stageId, attemptNo: ++historyAttemptNo, attemptType: 'PLAY', mode: 'START',
      status: 'ABANDONED', endReason: 'ABANDONED', maxQuestionCount: 3, requiredCorrectCount: 2, initialHp: 2,
      finalHp: 1, submittedCount: 1, correctCount: Number(isCorrect), endedAt: new Date(),
    });
    return save(E.QuestionSubmission, {
      submissionId: randomUUID(), attemptId: attempt.attemptId, questionId, sequenceNo: 1, choiceId: selected.choiceId,
      displayedChoiceOrder: choices.map(choice => choice.choiceId), selectedPosition: selected.baseOrder,
      isCorrect, hpBefore: 2, hpAfter: 1,
    });
  }

  const stored = (actor, questionCode) =>
    items.findOneByOrFail({
      userId: actor.id,
      questionCode
    });

  const counts = (actor, attemptId) => Promise.all([
    attempts.findOneByOrFail({ attemptId }),
    submissions.countBy({ attemptId }),
    items.countBy({ userId: actor.id }),
    missions.countBy({ userId: actor.id })
  ]);

  async function prepare(state, correct) {
    const questionId = (state.currentQuestion || state.nextQuestion).id;

    const choice = await db.getRepository(E.QuestionChoice)
      .findOneByOrFail({
        questionId,
        baseOrder: correct ? 1 : 2
      });

    return {
      questionId,
      choiceId: choice.choiceId,
      submissionId: randomUUID()
    };
  }

  const submit = (actor, row, state, answer) =>
    http(
      'POST',
      row === boss
        ? `/boss-attempts/${state.attemptId}/answers`
        : `/attempts/${state.attemptId}/answers`,
      actor,
      answer
    );

  const grade = async (actor, row, state, correct) =>
    data(
      await submit(actor, row, state, await prepare(state, correct)),
      201
    );

  const legacy = (actor, state, answer) =>
    http(
      'POST',
      `/quizzes/${answer.questionId}/submit`,
      actor,
      {
        attemptId: state.attemptId,
        choiceId: answer.choiceId
      },
      { 'Idempotency-Key': answer.submissionId }
    );

  // --------------------------------------------------
  // Review note without a mission
  // --------------------------------------------------

  await t.test('Issue #215 selects the exact wrong original and restores private reserve progress', async testContext => {
    const learner = await user('reserveOwner');
    const other = await user('reserveOther');
    const opened = await start(learner, normal);
    await grade(learner, normal, opened, false);
    const original = questions[0];
    assert.equal(opened.currentQuestion.id, original.questionId);
    const originalUrl = `/reviews/items/${original.questionId}`;
    const readReserve = actor => http('GET', `${originalUrl}/reserve`, actor);
    const startReserve = actor => http('POST', `${originalUrl}/reserve/attempts`, actor);
    const readAttempt = (actor, id) => http('GET', `/review-attempts/${id}`, actor);
    const submitSlot = (actor, attempt, body) => http('POST', `/review-attempts/${attempt.reviewAttemptId}/answers`, actor, body);
    const evidence = {};
    const observe = (name, response) => {
      evidence[name] = response;
      return response;
    };

    const otherConcept = await save(E.Concept, {
      conceptCode: `RV-${suffix}`, topicId: topic.topicId, title: '다른 개념', status: 'PUBLISHED',
    });
    const reserveRows = [];
    async function fixture(changes = {}) {
      const question = await save(E.Question, {
        questionCode: `RV-${suffix}-${reserveRows.length}`,
        conceptId: concept.conceptId, questionText: '격리 테스트 문항',
        explanation: '확정 제출 뒤 표시하는 격리 테스트 해설',
        generatedBy: 'MANUAL', status: 'APPROVED', isReviewReserve: true,
        difficulty: 'INTERMEDIATE', questionCategory: 'SCENARIO', ...changes,
      });
      await save(E.QuestionChoice, [1, 2, 3, 4].map(baseOrder => ({
        questionId: question.questionId, baseOrder, choiceText: `예비 보기 ${baseOrder}`,
        isCorrect: baseOrder === 1, feedbackText: baseOrder === 1 ? null : '제출 전 숨기는 보기 해설',
      })));
      if (question.isReviewReserve) reserveRows.push(question.questionId);
      return question;
    }
    testContext.after(async () => {
      // Shared topic/fixtures are also used by the pre-existing Boss and Stage regressions.
      if (reserveRows.length) await db.getRepository(E.Question).update(reserveRows, { status: 'RETIRED' });
      await db.getRepository(E.Question).update(original.questionId, { difficulty: null, questionCategory: null });
    });

    const originalStart = data(observe('originalStart', await http('POST', `${originalUrl}/attempts`, learner)), 201);
    assert.equal(originalStart.reviewType, 'SINGLE');
    assert.equal(originalStart.answers[0].questionId, original.questionId);
    assert.equal(originalStart.answers[0].explanation, null);
    assert.equal(data(await http('POST', `${originalUrl}/attempts`, learner)).reviewAttemptId, originalStart.reviewAttemptId);
    assert.equal((await http('POST', `${originalUrl}/attempts`, other)).status, 404);
    assert.equal((await readReserve(other)).status, 404);
    assert.equal((await startReserve(other)).status, 404);
    assert.equal((await http('POST', `/reviews/items/${questions[1].questionId}/attempts`, learner)).status, 404);

    const nextVersion = await fixture({
      questionCode: original.questionCode, version: 2, supersedesQuestionId: original.questionId,
      status: 'PUBLISHED', isReviewReserve: false,
    });
    testContext.after(() => db.getRepository(E.Question).update(nextVersion.questionId, { status: 'RETIRED' }));
    await priorAnswer(learner, nextVersion.questionId);
    assert.equal((await bookmark(learner, 'PUT', nextVersion.questionId)).status, 200);
    const wrongRow = data(await wrong(learner)).items.find(row => row.questionCode === original.questionCode);
    assert.equal(wrongRow.questionId, nextVersion.questionId);
    assert.equal(wrongRow.originalQuestionId, original.questionId);
    assert.equal((await http('POST', `/reviews/items/${nextVersion.questionId}/attempts`, learner)).status, 404);

    assert.deepEqual(data(observe('empty', await readReserve(learner))), {
      conceptId: original.conceptId, preparedCount: 0, completedCount: 0,
      progressPercent: 0, isComplete: false, state: 'EMPTY', reviewAttemptId: null, nextQuestion: null,
    });
    assert.equal(observe('emptyStart', await startReserve(learner)).body.details.state, 'EMPTY');
    env.questionImportApiKey = randomBytes(32).toString('hex');
    const importHeaders = { 'x-question-import-key': env.questionImportApiKey };
    const reserveDraft = { conceptId: concept.conceptId, isReviewReserve: true, questionText: '예비 초안 확인',
      explanation: '격리 초안 해설', sourceDocumentIds: ['fixture-evidence'],
      choices: [1, 2, 3, 4].map(index => ({ text: `초안 보기 ${index}`, isCorrect: index === 1 })) };
    assert.equal((await http('POST', '/internal/questions/drafts', null, {
      ...reserveDraft, isReviewReserve: 'true',
    }, importHeaders)).status, 422);
    const imported = data(await http('POST', '/internal/questions/drafts', null, reserveDraft, importHeaders), 201);
    assert.equal(imported.isReviewReserve, true);
    assert.equal(imported.status, 'GENERATED');
    assert.equal(data(await readReserve(learner)).state, 'EMPTY');
    await db.getRepository(E.Question).update(original.questionId, { difficulty: 'BEGINNER', questionCategory: 'CONCEPT' });
    const slower = await fixture();
    const first = await fixture({ difficulty: 'BEGINNER', questionCategory: 'CONCEPT' });
    const differentConceptVersion = await fixture({
      questionCode: first.questionCode, version: 9, conceptId: otherConcept.conceptId, status: 'RETIRED',
    });
    await priorAnswer(learner, differentConceptVersion.questionId);
    const pending = await fixture({ status: 'REVIEW_PENDING' });
    await fixture({ conceptId: otherConcept.conceptId });
    await fixture({ conceptId: otherConcept.conceptId, status: 'PUBLISHED' });
    assert.equal((await http('GET', `/quizzes/generate?conceptId=${otherConcept.conceptId}`, learner)).status, 404);
    await fixture({ questionCode: original.questionCode, version: 3, supersedesQuestionId: nextVersion.questionId });
    const publishedReserve = await fixture({ status: 'PUBLISHED' });

    const ready = data(observe('available', await readReserve(learner)));
    assert.equal(ready.preparedCount, 2);
    assert.equal(ready.nextQuestion.questionId, first.questionId);
    assert.equal(ready.nextQuestion.explanation, undefined);
    assert.ok(ready.nextQuestion.choices.every(choice => !('isCorrect' in choice) && !('feedbackText' in choice)));
    assert.equal((await http('POST', `/reviews/items/${pending.questionId}/reserve/attempts`, learner)).status, 404);
    const bossRepo = require('../../src/modules/quizzes/boss-question.repository');
    const previousBossBank = await bossRepo.eligibleCounts(db.manager);
    const verifiedBossBank = previousBossBank.find(row => row.topic_id === topic.topicId);
    const [{ eligible }] = await db.query(`
      SELECT count(*)::int AS eligible FROM content.questions q JOIN content.concepts c USING (concept_id)
      WHERE c.topic_id = $1 AND q.status = 'PUBLISHED' AND NOT q.is_review_reserve
        AND NOT EXISTS (SELECT 1 FROM content.stage_questions sq JOIN content.stages s USING (stage_id)
          WHERE sq.question_id = q.question_id AND s.stage_type = 'NORMAL')
        AND (SELECT count(*) FROM content.question_choices ch WHERE ch.question_id = q.question_id) = 4
        AND (SELECT count(*) FROM content.question_choices ch WHERE ch.question_id = q.question_id AND ch.is_correct) = 1
    `, [topic.topicId]);
    assert.equal(verifiedBossBank.eligible, eligible);
    assert.ok(!(await bossRepo.draw(db.manager, topic.topicId)).includes(publishedReserve.questionId));
    await assert.rejects(async () => {
      await db.transaction(async manager => {
        await manager.getRepository(E.StageQuestion).update({ stageId: normal.stageId, questionOrder: 1 },
          { questionId: publishedReserve.questionId });
        const readiness = await require('../../src/modules/quizzes/normal-stage-readiness').describe(manager, normal);
        assert.equal(readiness.quizReady, false);
        throw new Error('rollback readiness fixture');
      });
    }, /rollback readiness fixture/);

    async function concurrentStart(actor) {
      const pair = await Promise.all([startReserve(actor), startReserve(actor)]);
      assert.deepEqual(pair.map(response => response.status).sort(), [200, 201]);
      assert.equal(pair[0].body.data.reviewAttemptId, pair[1].body.data.reviewAttemptId);
      return data(observe('reserveStart', pair.find(response => response.status === 201)), 201);
    }
    const firstAttempt = await concurrentStart(learner);
    assert.equal(firstAttempt.reviewType, 'RESERVE');
    assert.equal(firstAttempt.answers[0].questionId, first.questionId);
    assert.notEqual(firstAttempt.reviewAttemptId, originalStart.reviewAttemptId);
    assert.equal(data(await readReserve(learner)).reviewAttemptId, firstAttempt.reviewAttemptId);
    assert.equal((await readAttempt(other, firstAttempt.reviewAttemptId)).status, 404);
    function payload(attempt, index) {
      const { questionId, submissionId, question } = attempt.answers[0];
      return { questionId, submissionId, choiceId: question.choices[index].choiceId };
    }
    const originalGraded = data(observe('originalGraded', await submitSlot(learner, originalStart, payload(originalStart, 0))));
    assert.equal(originalGraded.status, 'COMPLETED');
    assert.ok(originalGraded.result.explanation);
    const retryOriginal = data(await http('POST', `${originalUrl}/attempts`, learner), 201);
    assert.equal((await submitSlot(learner, firstAttempt, { ...payload(firstAttempt, 0), questionId: pending.questionId })).status, 409);
    const before = await counts(learner, opened.attemptId);
    const pair = await Promise.all([submitSlot(learner, firstAttempt, payload(firstAttempt, 1)),
      submitSlot(learner, firstAttempt, payload(firstAttempt, 1))]);
    const results = pair.map(response => data(response));
    assert.equal(results.filter(value => value.result.duplicate === true).length, 1);
    observe('reserveGraded', pair.find(response => !response.body.data.result.duplicate));
    assert.ok(results.every(value => value.status === 'COMPLETED' && value.submittedCount === 1 && !value.result.isCorrect));
    assert.equal((await submitSlot(learner, firstAttempt, payload(firstAttempt, 0))).status, 409);
    assert.deepEqual(await counts(learner, opened.attemptId), before);
    const halfway = data(observe('halfway', await readReserve(learner)));
    assert.equal(halfway.completedCount, 1);
    assert.equal(halfway.progressPercent, 50);
    assert.equal(halfway.nextQuestion.questionId, slower.questionId);
    assert.equal(data(await readAttempt(learner, firstAttempt.reviewAttemptId)).status, 'COMPLETED');
    const update = await fixture({ questionCode: first.questionCode, version: 2, supersedesQuestionId: first.questionId,
      difficulty: 'BEGINNER', questionCategory: 'CONCEPT' });
    assert.equal(data(await readReserve(learner)).nextQuestion.questionId, slower.questionId);

    await priorAnswer(other, original.questionId, false);
    const otherOverview = data(await readReserve(other));
    assert.equal(otherOverview.completedCount, 0);
    assert.equal(otherOverview.nextQuestion.questionId, update.questionId);
    const secondAttempt = data(await startReserve(learner), 201);
    const replace = await fixture({ questionCode: slower.questionCode, version: 2, supersedesQuestionId: slower.questionId });
    await db.getRepository(E.Question).update(slower.questionId, { status: 'RETIRED' });
    assert.equal((await readAttempt(learner, secondAttempt.reviewAttemptId)).status, 404);
    assert.equal((await submitSlot(learner, secondAttempt, payload(secondAttempt, 0))).status, 404);
    const replaced = data(await startReserve(learner), 201);
    assert.equal(replaced.answers[0].questionId, replace.questionId);
    assert.equal((await db.getRepository(E.ReviewAttempt).findOneByOrFail({
      reviewAttemptId: secondAttempt.reviewAttemptId,
    })).status, 'ABANDONED');
    data(await submitSlot(learner, replaced, payload(replaced, 0)));
    const exhausted = data(observe('exhausted', await readReserve(learner)));
    assert.deepEqual(exhausted, { ...ready, completedCount: 2, progressPercent: 100, isComplete: true,
      state: 'EXHAUSTED', reviewAttemptId: null, nextQuestion: null });
    const exhaustedStart = observe('exhaustedStart', await startReserve(learner));
    assert.equal(exhaustedStart.status, 409);
    assert.equal(exhaustedStart.body.details.state, 'EXHAUSTED');
    assert.equal(data(await readReserve(other)).completedCount, 0);
    await db.getRepository(E.Question).update(reserveRows, { status: 'RETIRED' });
    const unavailable = data(observe('unavailable', await readReserve(learner)));
    assert.equal(unavailable.state, 'UNAVAILABLE');
    assert.equal(unavailable.nextQuestion, null);
    await db.getRepository(E.Question).update(original.questionId, { status: 'RETIRED' });
    try {
      assert.equal((await http('POST', `${originalUrl}/attempts`, learner)).status, 404);
      assert.equal((await db.getRepository(E.ReviewAttempt).findOneByOrFail({
        reviewAttemptId: retryOriginal.reviewAttemptId,
      })).status, 'ABANDONED');
    } finally {
      await db.getRepository(E.Question).update(original.questionId, { status: 'PUBLISHED' });
    }
    assert.equal(aiCalls, 0);
    if (process.env.LEREN_REVIEW_HTTP_EVIDENCE_PATH) {
      await writeFile(process.env.LEREN_REVIEW_HTTP_EVIDENCE_PATH, JSON.stringify(evidence, null, 2) + '\n');
    }
  });

  await t.test('review note reuses one active attempt and can start again after completion', async () => {
    const actor = await user('복습노트');

    const empty = await http('POST', '/reviews/attempts', actor);
    assert.equal(empty.status, 409);

    const question = questions[8];
    await priorAnswer(actor, question.questionId);
    data(await bookmark(actor, 'PUT', question.questionId));

    const startPath = '/reviews/attempts';
    const starts = await Promise.all(Array.from({ length: 3 }, () => http('POST', startPath, actor)));
    assert.deepEqual(starts.map(response => response.status).sort(), [200, 200, 201]);
    const started = data(starts.find(response => response.status === 201), 201);
    for (const response of starts.filter(response => response.status === 200)) {
      assert.deepEqual(data(response), started);
    }
    assert.deepEqual(data(await http('POST', startPath, actor)), started);

    assert.equal(started.missionId, null);
    assert.equal(started.reviewType, 'RECOMMENDED');
    assert.equal(started.entryPoint, 'REVIEW_NOTE');
    assert.equal(started.questionCount, 1);
    assert.equal(started.answers.length, 1);
    assert.equal(started.answers[0].questionId, question.questionId);

    const savedAttempt = await db.getRepository(E.ReviewAttempt)
      .findOneByOrFail({
        reviewAttemptId: started.reviewAttemptId,
        userId: actor.id
      });

    assert.equal(savedAttempt.status, 'IN_PROGRESS');

    const savedCount = await db.getRepository(E.ReviewSubmission)
      .countBy({
        reviewAttemptId: started.reviewAttemptId
      });

    assert.equal(savedCount, 1);
    assert.equal(await missions.countBy({ userId: actor.id }), 0);

    const attemptPath = `/review-attempts/${started.reviewAttemptId}`;
    const slot = started.answers[0];
    assert.equal(slot.question.question, question.questionText);
    assert.equal(slot.isSubmitted, false);
    assert.equal(slot.choiceId, null);
    assert.equal(slot.isCorrect, null);
    assert.equal(slot.explanation, null);
    assert.deepEqual(Object.keys(slot.question.choices[0]).sort(), ['choiceId', 'content', 'label']);

    const choiceOrder = slot.question.choices.map(choice => choice.choiceId).reverse();
    await db.getRepository(E.ReviewSubmission).update(slot.submissionId, { displayedChoiceOrder: choiceOrder });
    const newVersion = await save(E.Question, {
      questionCode: question.questionCode,
      version: question.version + 1,
      conceptId: concept.conceptId,
      questionText: '새 버전의 문항',
      explanation: '새 버전의 해설',
      generatedBy: 'MANUAL',
      status: 'PUBLISHED'
    });
    await save(E.QuestionChoice, [1, 2, 3, 4].map(baseOrder => ({
      questionId: newVersion.questionId, baseOrder, choiceText: `새 보기 ${baseOrder}`, isCorrect: baseOrder === 1
    })));
    await items.update({ userId: actor.id, questionCode: question.questionCode }, { latestQuestionId: newVersion.questionId });
    assert.equal((await bookmark(actor, 'PUT', newVersion.questionId)).status, 403);
    await priorAnswer(actor, newVersion.questionId);

    const resumed = data(await http('GET', attemptPath, actor));
    assert.deepEqual(data(await http('POST', startPath, actor)), resumed);
    assert.equal(resumed.answers[0].submissionId, slot.submissionId);
    assert.equal(resumed.answers[0].sequenceNo, slot.sequenceNo);
    assert.equal(resumed.answers[0].questionId, question.questionId);
    assert.equal(resumed.answers[0].question.question, question.questionText);
    assert.deepEqual(resumed.answers[0].question.choices.map(choice => choice.choiceId), choiceOrder);

    const answer = { submissionId: slot.submissionId, questionId: slot.questionId, choiceId: slot.question.choices[0].choiceId };
    const completed = data(await http('POST', `${attemptPath}/answers`, actor, answer));
    assert.equal(completed.status, 'COMPLETED');
    assert.equal(completed.answers[0].isSubmitted, true);
    assert.equal(completed.result.isCorrect, true);
    assert.equal(completed.result.explanation, question.explanation);
    const duplicate = data(await http('POST', `${attemptPath}/answers`, actor, answer));
    assert.equal(duplicate.result.duplicate, true);
    assert.equal(duplicate.submittedCount, 1);
    assert.equal((await http('POST', `${attemptPath}/answers`, actor, { ...answer, choiceId: choiceOrder[0] })).status, 409);

    await items.update({ userId: actor.id, questionCode: question.questionCode }, { wrongCount: 2 });
    for (const q of questions.slice(0, 6)) {
      await priorAnswer(actor, q.questionId);
      data(await bookmark(actor, 'PUT', q.questionId));
    }
    const fresh = data(await http('POST', startPath, actor), 201);
    assert.notEqual(fresh.reviewAttemptId, started.reviewAttemptId);
    assert.equal(fresh.questionCount, 5);
    assert.ok(fresh.answers.some(answer => answer.questionId === newVersion.questionId));
    assert.equal(await missions.countBy({ userId: actor.id }), 0);
  });

  await t.test('a future list date cannot unlock an automatic mission before Seoul midnight', async testContext => {
    const dueDate = seoulDatePlusDays(new Date(), 1);
    const midnight = Date.parse(`${dueDate}T00:00:00+09:00`);
    testContext.mock.timers.enable({ apis: ['Date'], now: midnight - 1 });
    const actor = await user('서울예정일');
    await priorAnswer(actor, questions[9].questionId);
    data(await bookmark(actor, 'PUT', questions[9].questionId));
    const mission = await save(E.ReviewMission, {
      userId: actor.id, conceptCode: concept.conceptCode, firstRegisteredAt: new Date(),
      dueDate, targetQuestionCount: 1, status: 'SCHEDULED'
    });
    const missionPath = `/reviews/missions/${mission.missionId}`;
    const preview = data(await http('GET', `/reviews/due?date=${dueDate}`, actor));
    assert.equal(preview.items[0].status, 'SCHEDULED');
    assert.equal(data(await http('GET', missionPath, actor)).status, 'SCHEDULED');
    assert.equal((await http('POST', `${missionPath}/attempts`, actor)).status, 409);

    // 이전 구현에서 미리 승격된 행도 예정일을 우회할 수 없다.
    await missions.update(mission.missionId, { status: 'AVAILABLE' });
    assert.equal((await http('POST', `${missionPath}/attempts`, actor)).status, 409);
    assert.equal(await db.getRepository(E.ReviewAttempt).countBy({ userId: actor.id }), 0);
    await missions.update(mission.missionId, { status: 'SCHEDULED' });

    testContext.mock.timers.setTime(midnight);
    const due = data(await http('GET', '/reviews/due', actor));
    assert.equal(due.date, dueDate);
    assert.equal(due.items[0].status, 'AVAILABLE');
    data(await http('POST', `${missionPath}/attempts`, actor), 201);
  });

  await t.test('review rejects malformed questions and choices outside a saved slot', async () => {
    const actor = await user('복습보기');
    const question = await save(E.Question, {
      questionCode: `WR-SLOT-${suffix}`, conceptId: concept.conceptId, questionText: '보기가 변경된 문항',
      explanation: '테스트 해설',
      generatedBy: 'MANUAL', status: 'PUBLISHED'
    });
    await save(E.QuestionChoice, { questionId: question.questionId, baseOrder: 1, choiceText: '보기 1', isCorrect: true });
    await priorAnswer(actor, question.questionId);
    data(await bookmark(actor, 'PUT', question.questionId));
    const attempts = db.getRepository(E.ReviewAttempt);
    const slots = db.getRepository(E.ReviewSubmission);
    const choices = db.getRepository(E.QuestionChoice);
    assert.equal((await http('POST', '/reviews/attempts', actor)).status, 503);
    assert.equal(await attempts.countBy({ userId: actor.id }), 0);

    const [,, replaced] = await choices.save([2, 3, 4].map(baseOrder => ({
      questionId: question.questionId, baseOrder, choiceText: `보기 ${baseOrder}`, isCorrect: baseOrder === 1
    })));
    const attempt = data(await http('POST', '/reviews/attempts', actor), 201);
    const slot = attempt.answers[0];
    await choices.delete(replaced.choiceId);
    const replacement = await choices.save({
      questionId: question.questionId, baseOrder: 4, choiceText: '바뀐 보기', isCorrect: false
    });
    const attemptPath = `/review-attempts/${attempt.reviewAttemptId}`;
    const rejected = await http('POST', `${attemptPath}/answers`, actor, {
      submissionId: slot.submissionId, questionId: slot.questionId, choiceId: replacement.choiceId
    });
    assert.equal(rejected.status, 422);
    assert.equal((await slots.findOneByOrFail({ submissionId: slot.submissionId })).submittedAt, null);
    assert.equal((await attempts.findOneByOrFail({ reviewAttemptId: attempt.reviewAttemptId })).submittedCount, 0);
    assert.equal((await http('GET', attemptPath, actor)).status, 503);
    const recovered = data(await http('POST', '/reviews/attempts', actor), 201);
    assert.notEqual(recovered.reviewAttemptId, attempt.reviewAttemptId);
    assert.equal(recovered.answers[0].question.choices[3].choiceId, replacement.choiceId);
    assert.equal((await attempts.findOneByOrFail({ reviewAttemptId: attempt.reviewAttemptId })).status, 'ABANDONED');
    assert.deepEqual((await slots.findOneByOrFail({ submissionId: slot.submissionId })).displayedChoiceOrder,
      slot.question.choices.map(choice => choice.choiceId));
  });

  const reviewAttempts = db.getRepository(E.ReviewAttempt);
  const reviewSlots = db.getRepository(E.ReviewSubmission);
  const reviewQuestions = db.getRepository(E.Question);
  const directReviewPath = '/reviews/attempts';
  const reviewPath = attempt => `/review-attempts/${attempt.reviewAttemptId}`;
  const reviewAnswer = (slot, choice = 0) => ({
    submissionId: slot.submissionId, questionId: slot.questionId, choiceId: slot.question.choices[choice].choiceId,
  });
  const readReview = attempt => reviewAttempts.findOneByOrFail({ reviewAttemptId: attempt.reviewAttemptId });
  const readReviewSlots = attempt => reviewSlots.find({
    where: { reviewAttemptId: attempt.reviewAttemptId }, order: { sequenceNo: 'ASC' },
  });

  async function reviewFixture(label, count) {
    const actor = await user(label);
    const catalog = await save(E.Question, Array.from({ length: count }, (_, index) => ({
      questionCode: `F03-${suffix}-${label}${index}`, conceptId: concept.conceptId,
      questionText: `F03 ${label} content ${index}`, explanation: `F03 ${label} explanation ${index}`,
      generatedBy: 'MANUAL', status: 'PUBLISHED',
    })));
    await save(E.QuestionChoice, catalog.flatMap(question => [1, 2, 3, 4].map(baseOrder => ({
      questionId: question.questionId, baseOrder, choiceText: `보기 ${baseOrder}`, isCorrect: baseOrder === 1,
    }))));
    for (const question of catalog) {
      await priorAnswer(actor, question.questionId);
      data(await bookmark(actor, 'PUT', question.questionId));
    }
    return { actor, catalog };
  }

  await t.test('bookmark eligibility requires the owner’s committed answer and preserves ineligible legacy rows', async () => {
    const owner = await user('북마크자격');
    const other = await user('다른제출');
    const opened = await start(owner, normal);
    const first = await grade(owner, normal, opened, true);
    const finished = await grade(owner, normal, first, true);
    assert.equal(finished.status, 'PASSED');
    const unplayed = questions[2];
    await priorAnswer(other, unplayed.questionId);
    assert.equal((await bookmark(owner, 'PUT', unplayed.questionId)).status, 403);
    assert.equal(data(await bookmark(owner, 'PUT', questions[0].questionId)).bookmarked, true);
    const legacy = await save(E.ReviewItem, {
      userId: owner.id, questionCode: unplayed.questionCode, latestQuestionId: unplayed.questionId,
      conceptCode: concept.conceptCode, firstReason: 'BOOKMARK', wrongCount: 0, isBookmarked: true,
    });
    const list = data(await http('GET', '/reviews/items?source=BOOKMARK', owner));
    assert.deepEqual(list.items.map(row => row.questionId), [questions[0].questionId]);
    const legacyAttempt = await save(E.ReviewAttempt, {
      userId: owner.id, reviewType: 'RECOMMENDED', entryPoint: 'REVIEW_NOTE', status: 'IN_PROGRESS',
      questionCount: 1, submittedCount: 0, correctCount: 0,
    });
    const choices = await db.getRepository(E.QuestionChoice).find({ where: { questionId: unplayed.questionId } });
    const legacySlot = await save(E.ReviewSubmission, {
      reviewAttemptId: legacyAttempt.reviewAttemptId, reviewItemId: legacy.reviewItemId, questionId: unplayed.questionId,
      sequenceNo: 1, displayedChoiceOrder: choices.map(choice => choice.choiceId),
    });
    assert.equal((await http('GET', reviewPath(legacyAttempt), owner)).status, 404);
    const blocked = await http('POST', `${reviewPath(legacyAttempt)}/answers`, owner, {
      submissionId: legacySlot.submissionId, questionId: unplayed.questionId, choiceId: choices[0].choiceId,
    });
    assert.equal(blocked.status, 404);
    assert.equal((await reviewSlots.findOneByOrFail({ submissionId: legacySlot.submissionId })).submittedAt, null);
    const direct = data(await http('POST', directReviewPath, owner), 201);
    assert.equal((await readReview(legacyAttempt)).status, 'ABANDONED');
    assert.deepEqual(direct.answers.map(row => row.questionId), [questions[0].questionId]);
    assert.equal((await items.findOneByOrFail({ reviewItemId: legacy.reviewItemId })).isBookmarked, true);
    assert.equal(data(await bookmark(owner, 'DELETE', unplayed.questionId)).bookmarked, false);
  });

  await t.test('direct review sorts unreviewed, then oldest reviewed, then wrong count and stable item ID', async () => {
    const { actor, catalog } = await reviewFixture('review-order', 7);
    const saved = await Promise.all(catalog.map(question => stored(actor, question.questionCode)));
    for (const [i, count] of [1, 3, 3, 1, 9, 99, 0].entries()) {
      await items.update(saved[i].reviewItemId, { wrongCount: count });
    }
    const attempt = await save(E.ReviewAttempt, {
      userId: actor.id, reviewType: 'RECOMMENDED', entryPoint: 'REVIEW_NOTE', status: 'COMPLETED',
      questionCount: 3, submittedCount: 3, correctCount: 3, completedAt: new Date(),
    });
    const abandoned = await save(E.ReviewAttempt, {
      userId: actor.id, reviewType: 'RECOMMENDED', entryPoint: 'REVIEW_NOTE', status: 'ABANDONED',
      questionCount: 1, submittedCount: 0, correctCount: 0,
    });
    for (const [position, [index, day]] of [[3, 1], [4, 1], [5, 2], [6, null]].entries()) {
      const questionId = catalog[index].questionId;
      const choices = await db.getRepository(E.QuestionChoice).find({ where: { questionId }, order: { baseOrder: 'ASC' } });
      await save(E.ReviewSubmission, {
        reviewAttemptId: (day ? attempt : abandoned).reviewAttemptId, reviewItemId: saved[index].reviewItemId, questionId,
        sequenceNo: day ? position + 1 : 1, displayedChoiceOrder: choices.map(choice => choice.choiceId),
        choiceId: day ? choices[0].choiceId : null, isCorrect: day ? true : null,
        submittedAt: day ? new Date(Date.UTC(2026, 0, day)) : null,
      });
    }
    const expected = [1, 2].sort((a, b) => saved[a].reviewItemId.localeCompare(saved[b].reviewItemId))
      .concat([0, 6, 4]).map(i => catalog[i].questionId);
    const direct = data(await http('POST', directReviewPath, actor), 201);
    assert.deepEqual(direct.answers.map(row => row.questionId), expected);
    assert.deepEqual(data(await http('POST', directReviewPath, actor)), direct);
  });

  await t.test('F-03 direct restart abandons retired slots, preserves history, and creates once under contention', async () => {
    const { actor } = await reviewFixture('direct', 2);
    const outsider = await user('F03타인');
    const stageAttempt = await start(actor, normal);
    const afterFirstAnswer = await grade(actor, normal, stageAttempt, true);
    await grade(actor, normal, afterFirstAnswer, true);
    const completed = data(await http('POST', directReviewPath, actor), 201);
    for (const slot of completed.answers) data(await http('POST', `${reviewPath(completed)}/answers`, actor, reviewAnswer(slot)));
    const completedBefore = await readReview(completed);
    const completedSlotsBefore = await readReviewSlots(completed);
    const old = data(await http('POST', directReviewPath, actor), 201);
    const [answered, retired] = old.answers;
    data(await http('POST', `${reviewPath(old)}/answers`, actor, reviewAnswer(answered, 1)));
    const oldBefore = await readReview(old);
    const slotsBefore = await readReviewSlots(old);
    const itemBefore = await stored(actor, answered.question.questionCode);
    const ledgers = () => Promise.all([E.ExpLedger, E.CoinLedger].map(entity => db.getRepository(entity).findBy({ userId: actor.id })));
    const ledgerBefore = await ledgers();
    assert.ok(ledgerBefore.every(entries => entries.length > 0));

    await reviewQuestions.update(retired.questionId, { status: 'RETIRED' });
    for (const response of [
      await http('GET', reviewPath(old), actor),
      await http('POST', `${reviewPath(old)}/answers`, actor, reviewAnswer(retired)),
      await http('GET', reviewPath(old), outsider),
      await http('POST', `${reviewPath(old)}/answers`, outsider, reviewAnswer(answered)),
    ]) {
      assert.equal(response.status, 404);
      assert.equal(response.body.data, undefined);
    }
    const starts = await Promise.all(Array.from({ length: 3 }, () => http('POST', directReviewPath, actor)));
    assert.deepEqual(starts.map(response => response.status).sort(), [200, 200, 201]);
    const replacement = data(starts.find(response => response.status === 201), 201);
    assert.notEqual(replacement.reviewAttemptId, old.reviewAttemptId);
    assert.deepEqual(replacement.answers.map(slot => slot.questionId), [answered.questionId]);
    assert.equal(replacement.answers[0].isCorrect, null);
    assert.equal(replacement.answers[0].explanation, null);
    assert.ok(!JSON.stringify(replacement).includes(retired.question.question));
    for (const response of starts.filter(response => response.status === 200)) assert.deepEqual(data(response), replacement);
    assert.deepEqual({ ...await readReview(old) }, { ...oldBefore, status: 'ABANDONED' });
    assert.deepEqual(await readReviewSlots(old), slotsBefore);
    assert.deepEqual(await readReview(completed), completedBefore);
    assert.deepEqual(await readReviewSlots(completed), completedSlotsBefore);
    assert.deepEqual(await stored(actor, answered.question.questionCode), itemBefore);
    assert.deepEqual(await ledgers(), ledgerBefore);
  });

  await t.test('F-03 recovery skips a malformed candidate and uses the next eligible question', async () => {
    const { actor, catalog: [oldQuestion, malformed, eligible] } = await reviewFixture('pool', 3);
    const mission = await save(E.ReviewMission, {
      userId: actor.id, conceptCode: concept.conceptCode, firstRegisteredAt: new Date(),
      dueDate: seoulDatePlusDays(new Date(), 0), targetQuestionCount: 1, status: 'AVAILABLE',
    });
    for (const [index, question] of [oldQuestion, malformed, eligible].entries()) {
      await items.update({ userId: actor.id, questionCode: question.questionCode }, { lastAnsweredAt: new Date(2020, 0, index + 1) });
    }
    const path = `/reviews/missions/${mission.missionId}/attempts`;
    const old = data(await http('POST', path, actor), 201);
    assert.equal(old.answers[0].questionId, oldQuestion.questionId);
    await db.getRepository(E.QuestionChoice).delete({ questionId: malformed.questionId, isCorrect: false });
    await reviewQuestions.update(oldQuestion.questionId, { status: 'RETIRED' });
    const replacement = data(await http('POST', path, actor), 201);
    assert.deepEqual(replacement.answers.map(slot => slot.questionId), [eligible.questionId]);
    assert.equal((await readReview(old)).status, 'ABANDONED');
  });

  await t.test('F-03 mission restart reuses the mission and serializes with completion and duplicate submission', async () => {
    const { actor } = await reviewFixture('mission', 2);
    const mission = await save(E.ReviewMission, {
      userId: actor.id, conceptCode: concept.conceptCode, firstRegisteredAt: new Date(),
      dueDate: seoulDatePlusDays(new Date(), 0), targetQuestionCount: 2, status: 'AVAILABLE',
    });
    const path = `/reviews/missions/${mission.missionId}/attempts`;
    const old = data(await http('POST', path, actor), 201);
    const retired = old.answers[0];
    await reviewQuestions.update(retired.questionId, { status: 'RETIRED' });
    const replacement = data(await http('POST', path, actor), 201);
    assert.notEqual(replacement.reviewAttemptId, old.reviewAttemptId);
    assert.equal(replacement.missionId, mission.missionId);
    assert.equal(replacement.answers[0].questionId, old.answers[1].questionId);
    assert.equal(replacement.questionCount, 1);
    assert.equal((await readReview(old)).status, 'ABANDONED');
    const activeMission = await missions.findOneByOrFail({ missionId: mission.missionId });
    assert.equal(activeMission.dueDate, mission.dueDate);
    assert.equal(activeMission.targetQuestionCount, mission.targetQuestionCount);
    assert.equal(activeMission.status, 'IN_PROGRESS');

    const postAnswer = () => http('POST', `${reviewPath(replacement)}/answers`, actor, reviewAnswer(replacement.answers[0]));
    const [answered, restarted, duplicate] = await Promise.all([postAnswer(), http('POST', path, actor), postAnswer()]);
    const results = [data(answered), data(duplicate)];
    assert.equal(results.filter(result => result.result.duplicate === true).length, 1);
    assert.ok(results.every(result => result.status === 'COMPLETED' && result.submittedCount === 1));
    assert.ok([200, 409].includes(restarted.status), JSON.stringify(restarted.body));
    if (restarted.status === 200) assert.equal(data(restarted).reviewAttemptId, replacement.reviewAttemptId);
    assert.equal((await http('POST', path, actor)).status, 409);
    assert.equal(await reviewAttempts.countBy({ missionId: mission.missionId }), 2);
    assert.ok((await missions.findOneByOrFail({ missionId: mission.missionId })).completedAt);
  });

  await t.test('F-03 no eligible content commits abandonment and later allows a new attempt', async () => {
    const { actor, catalog: [retired] } = await reviewFixture('empty', 1);
    const mission = await save(E.ReviewMission, {
      userId: actor.id, conceptCode: concept.conceptCode, firstRegisteredAt: new Date(),
      dueDate: seoulDatePlusDays(new Date(), 0), targetQuestionCount: 1, status: 'AVAILABLE',
    });
    const path = `/reviews/missions/${mission.missionId}/attempts`;
    const old = data(await http('POST', path, actor), 201);
    await reviewQuestions.update(retired.questionId, { status: 'RETIRED' });
    for (let retry = 0; retry < 2; retry += 1) {
      const response = await http('POST', path, actor);
      assert.equal(response.status, 409);
      assert.equal(response.body.code, 'CONFLICT');
    }
    assert.equal((await readReview(old)).status, 'ABANDONED');
    assert.equal((await missions.findOneByOrFail({ missionId: mission.missionId })).status, 'AVAILABLE');
    assert.equal(await reviewAttempts.countBy({ missionId: mission.missionId }), 1);
    await reviewQuestions.update(retired.questionId, { status: 'PUBLISHED' });
    assert.notEqual(data(await http('POST', path, actor), 201).reviewAttemptId, old.reviewAttemptId);
  });

  await t.test('F-03 replacement write failure rolls back partial writes and retains abandonment', async () => {
    const { actor, catalog: [retired, malformed, eligible] } = await reviewFixture('save', 3);
    const old = data(await http('POST', directReviewPath, actor), 201);
    const slotsBefore = await readReviewSlots(old);
    await reviewQuestions.update(retired.questionId, { status: 'RETIRED' });
    await db.getRepository(E.QuestionChoice).delete({ questionId: malformed.questionId, isCorrect: false });
    let failedWrite = false;
    const subscriber = {
      listenTo: () => E.ReviewSubmission,
      async afterInsert(event) {
        failedWrite = true;
        await event.manager.query('SELECT 1 / 0');
      },
    };
    db.subscribers.push(subscriber);
    try {
      const failed = await http('POST', directReviewPath, actor);
      assert.equal(failed.status, 503, JSON.stringify(failed.body));
      assert.equal(failed.body.code, 'SERVICE_UNAVAILABLE');
      assert.ok(failedWrite);
    } finally {
      db.subscribers.splice(db.subscribers.indexOf(subscriber), 1);
    }
    assert.equal((await readReview(old)).status, 'ABANDONED');
    assert.equal(await reviewAttempts.countBy({ userId: actor.id }), 1);
    assert.deepEqual(await readReviewSlots(old), slotsBefore);
    const replacement = data(await http('POST', directReviewPath, actor), 201);
    assert.notEqual(replacement.reviewAttemptId, old.reviewAttemptId);
    assert.deepEqual(replacement.answers.map(slot => slot.questionId), [eligible.questionId]);
  });

  await t.test('F-03 a temporary PostgreSQL lock timeout does not abandon a healthy attempt', async testContext => {
    const { actor } = await reviewFixture('timeout', 1);
    const old = data(await http('POST', directReviewPath, actor), 201);
    const runner = db.createQueryRunner();
    await runner.startTransaction();
    try {
      await runner.query('LOCK TABLE content.question_choices IN ACCESS EXCLUSIVE MODE');
      const transaction = db.transaction.bind(db);
      const mocked = testContext.mock.method(db, 'transaction', run => transaction(async manager => {
        await manager.query("SET LOCAL lock_timeout = '100ms'");
        return run(manager);
      }));
      try {
        const failed = await http('POST', directReviewPath, actor);
        assert.equal(failed.status, 503, JSON.stringify(failed.body));
        assert.equal(failed.body.code, 'SERVICE_UNAVAILABLE');
      } finally {
        mocked.mock.restore();
      }
    } finally {
      await runner.rollbackTransaction();
      await runner.release();
    }
    assert.equal((await readReview(old)).status, 'IN_PROGRESS');
    assert.equal(await reviewAttempts.countBy({ userId: actor.id }), 1);
    assert.deepEqual(data(await http('POST', directReviewPath, actor)), old);
  });

  // --------------------------------------------------
  // Automatic mission generation from wrong answers
  // --------------------------------------------------

  await t.test('Normal collects wrong answers and creates one review mission', async () => {
    const actor = await user('오답일반');
    const other = await user('다른사용자');
    const opened = await start(actor, normal);

    assert.deepEqual(data(await wrong(actor)).items, []);

    const firstAnswer = await prepare(opened, false);

    const responses = await Promise.all([
      legacy(actor, opened, firstAnswer),
      legacy(actor, opened, firstAnswer)
    ]);

    const graded = responses.map(response => data(response, 201));

    assert.deepEqual(
      graded.map(answer => Boolean(answer.duplicate)).sort(),
      [false, true]
    );

    const [first] = graded;
    const firstItem = await stored(actor, questions[0].questionCode);

    assert.equal(firstItem.wrongCount, 1);
    assert.equal(firstItem.firstReason, 'WRONG');
    assert.equal(firstItem.sourceStageId, normal.stageId);
    assert.equal(firstItem.conceptCode, concept.conceptCode);
    assert.equal(firstItem.lastAnswerResult, 'WRONG');
    assert.equal(firstItem.isBookmarked, false);

    assert.deepEqual(
      (await counts(actor, opened.attemptId)).slice(1),
      [1, 1, 1]
    );

    const autoMission = await missions.findOneByOrFail({
      userId: actor.id,
      conceptCode: concept.conceptCode
    });

    assert.equal(autoMission.status, 'SCHEDULED');
    assert.equal(autoMission.targetQuestionCount, 5);
    assert.equal(
      autoMission.dueDate,
      seoulDatePlusDays(autoMission.firstRegisteredAt, 3)
    );

    const originalMissionId = autoMission.missionId;
    const originalDueDate = autoMission.dueDate;

    assert.deepEqual(data(await wrong(other)).items, []);
    assert.equal((await wrong(null)).status, 401);
    assert.equal(await missions.countBy({ userId: other.id }), 0);

    const correct = await grade(actor, normal, first, true);
    assert.equal(correct.isCorrect, true);

    assert.equal(
      await items.countBy({
        userId: actor.id,
        questionCode: questions[1].questionCode
      }),
      0
    );

    const markedCorrect = data(
      await bookmark(actor, 'PUT', questions[1].questionId)
    );

    assert.equal(markedCorrect.bookmarked, true);
    assert.equal(
      (await stored(actor, questions[1].questionCode)).firstReason,
      'BOOKMARK'
    );
    assert.equal(
      (await stored(actor, questions[1].questionCode)).wrongCount,
      0
    );

    const finished = await grade(actor, normal, correct, false);
    assert.equal(finished.status, 'FAILED');

    const markedWrong = data(
      await bookmark(actor, 'PUT', firstAnswer.questionId)
    );

    assert.equal(markedWrong.reviewItemId, firstItem.reviewItemId);

    const retry = await start(actor, normal, 'RETRY');
    await grade(actor, normal, retry, false);

    const repeated = await stored(actor, questions[0].questionCode);

    assert.equal(repeated.firstReason, 'WRONG');
    assert.equal(repeated.isBookmarked, true);
    assert.equal(repeated.wrongCount, 2);

    assert.equal(
      data(await bookmark(actor, 'DELETE', firstAnswer.questionId)).bookmarked,
      false
    );

    assert.equal(
      (await stored(actor, questions[0].questionCode)).wrongCount,
      2
    );

    assert.deepEqual(
      data(await wrong(actor)).items.map(row => row.questionCode).sort(),
      [questions[0].questionCode, questions[2].questionCode].sort()
    );

    assert.deepEqual(
      data(await http('GET', '/reviews/items?source=BOOKMARK', actor))
        .items.map(row => row.reviewItemId),
      [markedCorrect.reviewItemId]
    );

    // Repeated wrong answers in the same concept
    // must not create another mission.
    assert.equal(await missions.countBy({ userId: actor.id }), 1);

    const sameMission = await missions.findOneByOrFail({
      userId: actor.id,
      conceptCode: concept.conceptCode
    });

    assert.equal(sameMission.missionId, originalMissionId);
    assert.equal(sameMission.dueDate, originalDueDate);
    assert.equal(sameMission.status, 'SCHEDULED');
  });

  // --------------------------------------------------
  // Concurrent wrong answers and bookmarks
  // --------------------------------------------------

  await t.test('concurrent submissions preserve one mission and every review change', async () => {
    const actor = await user('동시오답', normal);

    const first = await start(actor, normal);
    const second = await start(actor, parallel);

    await priorAnswer(actor, first.currentQuestion.id);
    const mark = data(
      await bookmark(actor, 'PUT', first.currentQuestion.id)
    );

    const results = await Promise.all([
      grade(actor, normal, first, false),
      grade(actor, parallel, second, false),
      bookmark(actor, 'PUT', first.currentQuestion.id)
    ]);

    assert.equal(data(results[2]).reviewItemId, mark.reviewItemId);

    const row = await stored(actor, questions[0].questionCode);

    assert.equal(row.reviewItemId, mark.reviewItemId);
    assert.equal(row.firstReason, 'BOOKMARK');
    assert.equal(row.isBookmarked, true);
    assert.equal(row.wrongCount, 2);

    assert.equal(await items.countBy({ userId: actor.id }), 1);

    assert.equal(
      await submissions.countBy({
        attemptId: first.attemptId,
        isCorrect: false
      }),
      1
    );

    assert.equal(
      await submissions.countBy({
        attemptId: second.attemptId,
        isCorrect: false
      }),
      1
    );

    assert.equal(await missions.countBy({ userId: actor.id }), 1);
  });

  // --------------------------------------------------
  // Boss wrong-answer collection
  // --------------------------------------------------

  await t.test('Boss records a wrong answer and creates a review mission', async () => {
    const actor = await user('오답보스', parallel);
    const state = await start(actor, boss);
    const wrongAnswer = await prepare(state, false);

    const first = data(
      await submit(actor, boss, state, wrongAnswer),
      201
    );

    assert.equal(first.isCorrect, false);

    assert.equal(
      data(await submit(actor, boss, state, wrongAnswer), 201).duplicate,
      true
    );

    const rows = data(await wrong(actor)).items;

    assert.deepEqual(
      rows.map(row => row.questionId),
      [wrongAnswer.questionId]
    );

    assert.equal(rows[0].sourceStageId, boss.stageId);
    assert.equal(rows[0].wrongCount, 1);

    assert.deepEqual(
      (await counts(actor, state.attemptId)).slice(1),
      [1, 1, 1]
    );
  });

  // --------------------------------------------------
  // Mission availability and completion
  // --------------------------------------------------

  await t.test('review mission becomes available and preserves completed state', async testContext => {
    const actor = await user('복습공개');
    const outsider = await user('복습타인');
    const opened = await start(actor, normal);

    await grade(actor, normal, opened, false);

    const question = questions[0];

    assert.equal(data(await wrong(actor)).total, 1);

    const mission = await missions.findOneByOrFail({
      userId: actor.id,
      conceptCode: concept.conceptCode
    });

    assert.equal(mission.status, 'SCHEDULED');

    // Simulate reaching the due date.
    const today = seoulDatePlusDays(new Date(), 0);

    await missions.update(
      { missionId: mission.missionId },
      {
        dueDate: today,
        targetQuestionCount: 1
      }
    );

    const due = data(
      await http(
        'GET',
        `/reviews/due?date=${today}`,
        actor
      )
    );

    assert.equal(due.items.length, 1);
    assert.equal(due.items[0].missionId, mission.missionId);

    const available = await missions.findOneByOrFail({
      missionId: mission.missionId
    });

    assert.equal(available.status, 'AVAILABLE');

    const startPath = `/reviews/missions/${mission.missionId}/attempts`;

    assert.equal(
      (await http('POST', startPath, outsider)).status,
      404
    );

    const requests = await Promise.all(Array.from({ length: 3 }, () => http('POST', startPath, actor)));
    assert.deepEqual(requests.map(response => response.status).sort(), [200, 200, 201]);
    const first = data(requests.find(response => response.status === 201), 201);
    for (const response of requests.filter(response => response.status === 200)) {
      assert.deepEqual(data(response), first);
    }
    assert.deepEqual(data(await http('POST', startPath, actor)), first);
    assert.equal(await db.getRepository(E.ReviewAttempt).countBy({ missionId: mission.missionId }), 1);

    // 이전 버전에서 이미 생성된 별도 진행 중 응시를 재현한다.
    const unfinished = await save(E.ReviewAttempt, {
      userId: actor.id, missionId: mission.missionId, conceptCode: concept.conceptCode,
      reviewType: 'AUTO', entryPoint: 'HOME', status: 'IN_PROGRESS', questionCount: 1,
    });
    const originalSlot = await db.getRepository(E.ReviewSubmission).findOneByOrFail({ submissionId: first.answers[0].submissionId });
    const unfinishedSlot = await save(E.ReviewSubmission, {
      reviewAttemptId: unfinished.reviewAttemptId, reviewItemId: originalSlot.reviewItemId,
      questionId: originalSlot.questionId, sequenceNo: originalSlot.sequenceNo,
      displayedChoiceOrder: originalSlot.displayedChoiceOrder,
    });

    const firstPath = `/review-attempts/${first.reviewAttemptId}`;
    const unfinishedPath = `/review-attempts/${unfinished.reviewAttemptId}`;

    const baseAnswer = await prepare(opened, true);

    const correct = {
      ...baseAnswer,
      submissionId: first.answers[0].submissionId
    };

    assert.equal(
      (await http('GET', firstPath, outsider)).status,
      404
    );

    assert.equal(
      (await http('POST', `${firstPath}/answers`, outsider, correct)).status,
      404
    );

    const completed = data(
      await http('POST', `${firstPath}/answers`, actor, correct)
    );

    assert.equal(completed.result.isCorrect, true);

    const completedMission = await missions.findOneByOrFail({
      missionId: mission.missionId
    });

    assert.equal(completedMission.status, 'COMPLETED');
    assert.ok(completedMission.completedAt);

    // Completed missions must never return to AVAILABLE.
    data(await http('GET', `/reviews/due?date=${today}`, actor));

    assert.equal(
      (await missions.findOneByOrFail({
        missionId: mission.missionId
      })).status,
      'COMPLETED'
    );

    assert.equal(
      (await stored(actor, question.questionCode)).wrongCount,
      1
    );

    const questionRepo = db.getRepository(E.Question);

    testContext.after(() =>
      questionRepo.update(
        { questionId: question.questionId },
        { status: 'PUBLISHED' }
      )
    );

    await questionRepo.update(
      { questionId: question.questionId },
      { status: 'RETIRED' }
    );

    const hidden = data(await wrong(actor));

    assert.deepEqual(hidden.items, []);
    assert.equal(hidden.total, 0);

    assert.equal(
      (await bookmark(actor, 'PUT', question.questionId)).status,
      404
    );

    assert.equal(
      data(await bookmark(actor, 'DELETE', question.questionId)).bookmarked,
      false
    );

    for (const response of [
      await http('GET', firstPath, actor),
      await http('POST', `${firstPath}/answers`, actor, correct),
      await http('POST', `${unfinishedPath}/answers`, actor, {
        ...baseAnswer,
        submissionId: unfinishedSlot.submissionId
      })
    ]) {
      assert.equal(response.status, 404);
      assert.equal(response.body.data, undefined);
    }

    assert.equal(
      (await db.getRepository(E.ReviewSubmission)
        .findOneByOrFail({
          submissionId: unfinishedSlot.submissionId
        })).submittedAt,
      null
    );

    assert.equal(
      (await stored(actor, question.questionCode)).wrongCount,
      1
    );

    // This part tests visibility without changing the
    // completed state of the actual mission.
    assert.equal(
      (await http('POST', startPath, actor)).status,
      409
    );

    assert.equal(
      await db.getRepository(E.ReviewAttempt)
        .countBy({ missionId: mission.missionId }),
      2
    );

    await questionRepo.update(question.questionId, { status: 'PUBLISHED' });
    const oldResult = data(await http('POST', `${unfinishedPath}/answers`, actor, {
      ...baseAnswer, submissionId: unfinishedSlot.submissionId
    }));
    assert.equal(oldResult.status, 'COMPLETED');
    assert.equal(oldResult.result.isCorrect, true);
    assert.ok(Date.parse(oldResult.completedAt) > completedMission.completedAt.getTime());
    const stillCompleted = await missions.findOneByOrFail({ missionId: mission.missionId });
    assert.equal(stillCompleted.status, 'COMPLETED');
    assert.equal(stillCompleted.completedAt.toISOString(), completedMission.completedAt.toISOString());
  });

  // --------------------------------------------------
  // Transaction rollback
  // --------------------------------------------------

  await t.test('wrong-count write failure rolls back Normal answer and mission', async () => {
    const actor = await user('오답롤백');
    const opened = await start(actor, normal);
    const answer = await prepare(opened, false);

    await priorAnswer(actor, answer.questionId);
    const mark = data(
      await bookmark(actor, 'PUT', answer.questionId)
    );

    await items.update(
      { reviewItemId: mark.reviewItemId },
      { wrongCount: 2147483647 }
    );

    const before = await counts(actor, opened.attemptId);

    const original = await items.findOneByOrFail({
      reviewItemId: mark.reviewItemId
    });

    const failed = await legacy(actor, opened, answer);

    assert.equal(failed.status, 503, JSON.stringify(failed.body));

    assert.deepEqual(
      await counts(actor, opened.attemptId),
      before
    );

    assert.deepEqual(
      await items.findOneByOrFail({
        reviewItemId: mark.reviewItemId
      }),
      original
    );

    assert.equal(await missions.countBy({ userId: actor.id }), 0);

    await items.update(
      { reviewItemId: mark.reviewItemId },
      { wrongCount: 0 }
    );

    data(await legacy(actor, opened, answer), 201);

    assert.deepEqual(
      (await counts(actor, opened.attemptId)).slice(1),
      [1, 1, 1]
    );

    assert.equal(
      (await items.findOneByOrFail({
        reviewItemId: mark.reviewItemId
      })).wrongCount,
      1
    );
  });

  if (combatRules) {
    await t.test('Boss bonus wrong answers and rollback preserve review mission consistency', async () => {
      const actor = await user('보너스오답', parallel);
      const opened = await start(actor, boss);

      assert.equal(opened.maxQuestionCount, 7);

      let state = opened;

      for (let index = 0; index < 5; index += 1) {
        state = await grade(actor, boss, state, true);
      }

      assert.equal(state.hpAfter, 0);
      assert.equal(state.status, 'IN_PROGRESS');

      assert.equal(
        (await counts(actor, opened.attemptId))[2],
        0
      );

      state = await grade(actor, boss, state, false);

      assert.equal(state.bossCombat.isBonusQuestion, true);

      const final = await prepare(state, false);

      await priorAnswer(actor, final.questionId);
      const mark = data(
        await bookmark(actor, 'PUT', final.questionId)
      );

      await items.update(
        { reviewItemId: mark.reviewItemId },
        { wrongCount: 2147483647 }
      );

      const before = await counts(actor, opened.attemptId);

      assert.equal(
        (await submit(actor, boss, state, final)).status,
        503
      );

      assert.deepEqual(
        await counts(actor, opened.attemptId),
        before
      );

      assert.equal(
        await db.getRepository(E.ExpLedger)
          .countBy({ userId: actor.id }),
        0
      );

      assert.equal(
        await db.getRepository(E.CoinLedger)
          .countBy({ userId: actor.id }),
        0
      );

      await items.update(
        { reviewItemId: mark.reviewItemId },
        { wrongCount: 0 }
      );

      const done = data(
        await submit(actor, boss, state, final),
        201
      );

      assert.equal(done.status, 'PASSED');
      assert.equal(done.bossCombat.isBonusQuestion, true);
      assert.equal(done.rewardGranted, true);

      assert.deepEqual(
        (await counts(actor, opened.attemptId)).slice(1),
        [7, 2, 1]
      );

      assert.equal(
        (await items.findOneByOrFail({
          reviewItemId: mark.reviewItemId
        })).wrongCount,
        1
      );

      assert.equal(
        await db.getRepository(E.ExpLedger)
          .countBy({ userId: actor.id }),
        1
      );

      assert.equal(
        await db.getRepository(E.CoinLedger)
          .countBy({ userId: actor.id }),
        1
      );
    });

    await t.test('abandon retains wrong answers and auto review mission', async () => {
      const actor = await user('포기오답', parallel);
      const opened = await start(actor, boss);

      const state = await grade(actor, boss, opened, false);

      await grade(actor, boss, state, true);

      assert.equal(
        data(
          await http(
            'POST',
            `/attempts/${opened.attemptId}/abandon`,
            actor
          )
        ).status,
        'ABANDONED'
      );

      const [attempt, count] = await counts(
        actor,
        opened.attemptId
      );

      assert.equal(attempt.status, 'ABANDONED');
      assert.equal(count, 2);

      assert.deepEqual(
        data(await wrong(actor)).items.map(row => row.questionId),
        [opened.currentQuestion.id]
      );

      assert.equal(
        (await counts(actor, opened.attemptId))[3],
        1
      );
    });
  }
});
