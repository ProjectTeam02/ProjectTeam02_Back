/** 전용 로컬 테스트 DB에서 채점과 일정 갱신을 함께 확인한 뒤 모든 변경을 롤백합니다. */
const assert = require('node:assert/strict');
const { randomBytes, randomInt } = require('node:crypto');
const test = require('node:test');
const { DataSource } = require('typeorm');
const E = require('@leren/database');
const { seoulDate, nextDate } = require('../../src/modules/calendar/calendar-date');
const { completeLearningPlans, completeReviewPlans } = require('../../src/modules/calendar/plan-completion.repository');
const listenTestServer = require('../helpers/listen-test-server');

const config = process.env.LEREN_EXTENDED_API_PG_TEST_CONFIG;

test('학습·복습 채점으로 해당 날짜와 대상의 일정만 완료한다', { skip: !config }, async t => {
  const options = JSON.parse(config);
  const db = new DataSource({ ...E.AppDataSource.options, host: '127.0.0.1', port: options.port,
    database: options.database || 'leren_it', username: options.username || 'app_user',
    password: options.password || 'app_local', ssl: false, synchronize: false, migrationsRun: false });
  await db.initialize();
  const runner = db.createQueryRunner();
  const env = require('../../src/config/env');
  const secret = env.jwtAccessSecret;
  let server;
  t.after(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    env.jwtAccessSecret = secret;
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    await runner.release();
    await db.destroy();
  });
  await runner.startTransaction();
  const manager = runner.manager;
  // 인증과 채점 요청도 바깥 트랜잭션을 공유하고 실제 PostgreSQL에서 실행합니다.
  t.mock.method(E.AppDataSource, 'transaction', manager.transaction.bind(manager));
  t.mock.method(E.AppDataSource, 'getRepository', manager.getRepository.bind(manager));
  const save = (entity, row) => manager.getRepository(entity).save(row);
  const suffix = randomBytes(4).toString('hex');
  const owner = await save(E.User, { nickname: '일정' + suffix });
  const { userId } = owner;
  const other = await save(E.User, { nickname: '타인' + suffix });
  const { topicId } = await save(E.Topic, { topicCode: 'CAL' + suffix, topicNo: randomInt(21000, 30000), title: '일정' });
  const stage = stageNo => save(E.Stage, { topicId, stageCode: suffix + stageNo, stageNo, stageType: 'NORMAL',
    title: '학습', maxQuestionCount: 3, requiredCorrectCount: 2, initialMonsterHp: 2 });
  const { stageId } = await stage(1);
  const otherStage = (await stage(2)).stageId;
  const concept = n => save(E.Concept, { conceptCode: suffix + n, topicId, title: '개념' + n, version: 1, status: 'PUBLISHED' });
  const { conceptId, conceptCode } = await concept(1);
  const otherConcept = (await concept(2)).conceptId;
  await save(E.StageConcept, [{ stageId, conceptId }, { stageId: otherStage, conceptId },
    { stageId: otherStage, conceptId: otherConcept }]);
  const today = seoulDate(new Date());
  const plan = (planType, data) => save(E.StudyPlan, { userId, scheduledDate: today, planType, title: '학습 일정', ...data });
  const check = async (rows, completedAt = null) => {
    for (const row of rows) {
      const saved = await manager.findOneByOrFail(E.StudyPlan, { planId: row.planId });
      assert.equal(saved.status, completedAt ? 'DONE' : 'PLANNED', JSON.stringify(row));
      assert.deepEqual(saved.completedAt, completedAt);
    }
  };
  const learning = [await plan('NEW_LEARNING', { stageId }), await plan('NEW_LEARNING', { conceptId }),
    await plan('NEW_LEARNING', { stageId, conceptId })];
  const review = [await plan('REVIEW', { stageId }), await plan('REVIEW', { conceptId }),
    await plan('REVIEW', { stageId, conceptId })];
  const untouched = [];
  for (const type of ['NEW_LEARNING', 'REVIEW']) {
    untouched.push(await plan(type, { stageId, userId: other.userId }), await plan(type, { stageId, deletedAt: new Date() }),
      await plan(type, { stageId, scheduledDate: nextDate(today) }), await plan(type, { stageId: otherStage, conceptId }),
      await plan(type, { conceptId: otherConcept }));
  }
  const questions = [];
  for (const n of [1, 2, 3]) {
    const q = await save(E.Question, { questionCode: suffix + n, conceptId, questionText: '문항' + n,
      explanation: '해설', generatedBy: 'MANUAL', status: 'PUBLISHED' });
    const choices = await save(E.QuestionChoice, [1, 2, 3, 4].map(baseOrder => ({
      questionId: q.questionId, baseOrder, choiceText: '선택지' + baseOrder, isCorrect: baseOrder === 1,
    })));
    await save(E.StageQuestion, { stageId, questionId: q.questionId, questionOrder: n });
    questions.push({ ...q, choices });
  }
  await save(E.UserStageProgress, { userId, stageId, progressStatus: 'PASSED', firstPassedAt: new Date() });
  const attempt = await save(E.LearningAttempt, { userId, stageId, attemptNo: 1, attemptType: 'RELEARN',
    mode: 'RETRY', maxQuestionCount: 3, requiredCorrectCount: 2, initialHp: 2 });
  const quiz = require('../../src/modules/quizzes/normal-stage.service')(manager);
  const submit = n => quiz.submit(userId, questions[n].questionId, {
    choiceId: questions[n].choices[0].choiceId, attemptId: attempt.attemptId, idempotencyKey: '학습-' + n,
  });
  await t.test('재학습도 실제 통과 시점에 마감하며 같은 요청을 재전송해도 새 일정은 유지한다', async () => {
    assert.equal((await submit(0)).status, 'IN_PROGRESS');
    await check([...learning, ...review]);
    assert.equal((await submit(1)).status, 'PASSED');
    const passed = await manager.findOneByOrFail(E.LearningAttempt, { attemptId: attempt.attemptId });
    await check(learning, passed.endedAt);
    untouched.push(await plan('NEW_LEARNING', { stageId }));
    assert.equal((await submit(1)).duplicate, true);
    await check([...review, ...untouched]);
  });

  await t.test('복습의 마지막 답안이 저장되어야 마감하고 채점 재전송은 무시한다', async () => {
    const session = await save(E.UserSession, { userId, refreshTokenHash: randomBytes(32).toString('hex'),
      loginMethod: 'EMAIL', expiresAt: new Date(Date.now() + 60000) });
    env.jwtAccessSecret = randomBytes(32).toString('hex');
    const token = require('../../src/common/utils/token.util').issueAccessToken(owner, session.sessionId);
    server = await listenTestServer(require('../../src/app'));
    const { reviewAttemptId } = await save(E.ReviewAttempt, { userId, reviewType: 'RECOMMENDED',
      entryPoint: 'REVIEW_NOTE', questionCount: 2 });
    const answers = [];
    for (const q of questions.slice(0, 2)) {
      const { reviewItemId } = await save(E.ReviewItem, { userId, questionCode: q.questionCode, latestQuestionId: q.questionId,
        conceptCode, sourceStageId: stageId, firstReason: 'WRONG', wrongCount: 1 });
      const { submissionId } = await save(E.ReviewSubmission, { reviewAttemptId, reviewItemId, questionId: q.questionId,
        sequenceNo: answers.length + 1, displayedChoiceOrder: q.choices.map(c => c.choiceId) });
      answers.push({ submissionId, questionId: q.questionId, choiceId: q.choices[1].choiceId });
    }
    const send = async n => {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/review-attempts/${reviewAttemptId}/answers`, {
        method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(answers[n]),
      });
      const body = await res.json();
      assert.equal(res.status, 200, JSON.stringify(body));
      return body.data;
    };
    assert.equal((await send(0)).status, 'IN_PROGRESS');
    await check(review);
    const result = await send(1);
    assert.equal(result.status, 'COMPLETED');
    await check(review, new Date(result.completedAt));
    untouched.push(await plan('REVIEW', { stageId }));
    assert.equal((await send(1)).result.duplicate, true);
    await check(untouched);
  });

  await t.test('한국 자정과 소유자, 예비 문항의 단일·복수 단계 연결을 구분한다', async () => {
    const midnight = new Date('2026-11-01T15:00:00Z');
    const before = await plan('NEW_LEARNING', { stageId, scheduledDate: '2026-11-01' });
    const after = await plan('NEW_LEARNING', { stageId, scheduledDate: '2026-11-02' });
    const prior = await save(E.LearningAttempt, { userId, stageId, attemptNo: 2, maxQuestionCount: 3,
      requiredCorrectCount: 2, initialHp: 2, status: 'FAILED', endedAt: midnight });
    await completeLearningPlans(manager, userId, prior.attemptId);
    await check([before, after]);
    await manager.update(E.LearningAttempt, prior.attemptId, { status: 'PASSED' });
    await completeLearningPlans(manager, other.userId, prior.attemptId);
    await check([after]);
    await completeLearningPlans(manager, userId, prior.attemptId);
    await check([before]);
    await check([after], midnight);
    const reserve = await plan('REVIEW', { stageId: otherStage, scheduledDate: '2026-11-02' });
    const ambiguous = await plan('REVIEW', { stageId, scheduledDate: '2026-11-02' });
    for (const id of [conceptId, otherConcept]) {
      const { reviewAttemptId } = await save(E.ReviewAttempt, { userId, reviewType: 'RESERVE', entryPoint: 'REVIEW_NOTE',
        questionCount: 1, submittedCount: 1, status: 'COMPLETED', completedAt: midnight });
      const q = await save(E.Question, { questionCode: randomBytes(8).toString('hex'), conceptId: id,
        questionText: '예비', isReviewReserve: true, explanation: '해설', generatedBy: 'MANUAL', status: 'APPROVED' });
      const { choiceId } = await save(E.QuestionChoice, { questionId: q.questionId, baseOrder: 1, choiceText: '답', isCorrect: true });
      await save(E.ReviewSubmission, { reviewAttemptId, questionId: q.questionId, sequenceNo: 1,
        displayedChoiceOrder: [choiceId], submittedAt: midnight, choiceId, isCorrect: true });
      await completeReviewPlans(manager, userId, reviewAttemptId);
      await check([ambiguous]);
      await check([reserve], id === otherConcept ? midnight : null);
    }
  });
});
