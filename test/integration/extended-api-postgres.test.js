
const assert = require('node:assert/strict');
const test = require('node:test');
const { randomBytes, randomUUID } = require('node:crypto');
const path = require('node:path');
const listenTestServer = require('../helpers/listen-test-server');
const { In } = require('typeorm');

const config = process.env.LEREN_EXTENDED_API_PG_TEST_CONFIG;

test('P0~P2 확장 API는 실제 Express·PostgreSQL 성공 경로를 사용한다', { skip: !config, timeout: 120000 }, async t => {
  const options = JSON.parse(config);
  const { AppDataSource: db, User, UserSession, AccountToken, Topic, Stage, Concept, Question,
    QuestionChoice, StageQuestion, TopicPrerequisite, StageConcept, ConceptSection, LearningAttempt, QuestionSubmission,
    UserStageProgress, ReviewItem, ReviewMission,
    Costume, UserCostume, UserEquippedCostume, UserWallet, UserGrowth, CharacterClass, UserCharacter, CoinLedger, ExpLedger,
    UserSetting, AiConversation } = require('@leren/database');
  const env = require('../../src/config/env');
  const previous = { ...db.options };
  const secrets = { jwtAccessSecret: env.jwtAccessSecret, jwtRefreshSecret: env.jwtRefreshSecret };
  const { issueAccessToken, hashToken } = require('../../src/common/utils/token.util');
  const { hashPassword } = require('../../src/common/utils/password.util');
  let server;

  t.after(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    if (db.isInitialized) await db.destroy();
    db.setOptions(previous);
    Object.assign(env, secrets);
  });

  db.setOptions({ host: '127.0.0.1', port: options.port, username: options.username || 'app_user',
    password: options.password || 'app_local', database: options.database || 'leren_it', ssl: false,
    synchronize: false, migrationsRun: false, logging: false, migrations: [path.resolve(__dirname, '../../database/dist/migrations/*.js')],
    extra: { options: '-c search_path=app,account,character,content,learning,reward,review,tutor,public' } });
  await db.initialize();
  env.jwtAccessSecret = randomBytes(32).toString('hex');
  env.jwtRefreshSecret = randomBytes(32).toString('hex');

  const suffix = randomBytes(4).toString('hex');
  const users = db.getRepository(User);
  const user = await users.save({ email: `extended-${suffix}@example.com`, passwordHash: await hashPassword('old-password-123'), nickname: `확장${suffix}` });
  const session = await db.getRepository(UserSession).save({ userId: user.userId, refreshTokenHash: randomBytes(32).toString('hex'),
    loginMethod: 'EMAIL', expiresAt: new Date(Date.now() + 3600000) });
  let token = issueAccessToken(user, session.sessionId);
  const otherUser = await users.save({ nickname: `타사용자${suffix}` });
  const otherSession = await db.getRepository(UserSession).save({ userId: otherUser.userId, refreshTokenHash: randomBytes(32).toString('hex'),
    loginMethod: 'EMAIL', expiresAt: new Date(Date.now() + 3600000) });
  const otherToken = issueAccessToken(otherUser, otherSession.sessionId);

  const topic = await db.getRepository(Topic).save({ topicCode: `EXT-${suffix}`, topicNo: 100 + (parseInt(suffix, 16) % 10000), title: '확장 테스트 주제', status: 'PUBLISHED' });
  const concept = await db.getRepository(Concept).save({ conceptCode: `EXT-C-${suffix}`, topicId: topic.topicId, version: 1,
    title: '확장 테스트 개념', status: 'PUBLISHED' });
  const questionRepo = db.getRepository(Question);
  const choiceRepo = db.getRepository(QuestionChoice);
  const stageQuestionRepo = db.getRepository(StageQuestion);
  const questions = [];
  for (let index = 1; index <= 10; index += 1) {
    const question = await questionRepo.save({ questionCode: `EXT-Q-${suffix}-${index}`, conceptId: concept.conceptId,
      questionText: `테스트 문항 ${index}`, explanation: '테스트 해설', generatedBy: 'MANUAL', status: 'PUBLISHED' });
    const choices = await choiceRepo.save([1, 2, 3, 4].map(baseOrder => ({ questionId: question.questionId, baseOrder,
      choiceText: `선택지 ${baseOrder}`, isCorrect: baseOrder === 1 })));
    questions.push({ question, choices });
  }
  const normal = await db.getRepository(Stage).save({ topicId: topic.topicId, stageCode: `EXT-N-${suffix}`, stageNo: 1,
    stageType: 'NORMAL', title: '일반 테스트', maxQuestionCount: 3, requiredCorrectCount: 2, initialMonsterHp: 2,
    rewardTotalExp: 10, rewardEconomyExp: 5, rewardCoin: 5, status: 'PUBLISHED' });
  const boss = await db.getRepository(Stage).save({ topicId: topic.topicId, stageCode: `EXT-B-${suffix}`, stageNo: 2,
    stageType: 'BOSS', title: '보스 테스트', maxQuestionCount: 5, requiredCorrectCount: 4, initialMonsterHp: 4, status: 'PUBLISHED' });
  for (let index = 0; index < 3; index += 1) {
    await stageQuestionRepo.save({ stageId: normal.stageId, questionId: questions[index].question.questionId, questionOrder: index + 1 });
  }
  await db.getRepository(UserStageProgress).save({ userId: user.userId, stageId: normal.stageId, progressStatus: 'PASSED', firstPassedAt: new Date() });
  const prior = await db.getRepository(LearningAttempt).save({ userId: user.userId, stageId: normal.stageId, attemptNo: 1,
    attemptType: 'PLAY', mode: 'START', status: 'FAILED', endReason: 'QUESTIONS_EXHAUSTED', maxQuestionCount: 3,
    requiredCorrectCount: 2, initialHp: 2, finalHp: 2, submittedCount: 3, correctCount: 0, endedAt: new Date() });
  await db.getRepository(QuestionSubmission).save(questions.slice(0, 3).map(({ question, choices }, index) => ({
    submissionId: randomUUID(), attemptId: prior.attemptId, questionId: question.questionId, sequenceNo: index + 1,
    displayedChoiceOrder: choices.map(choice => choice.choiceId), choiceId: choices[1].choiceId,
    selectedPosition: 2, isCorrect: false, hpBefore: 2, hpAfter: 2,
  })));
  const reviewItem = await db.getRepository(ReviewItem).save({ userId: user.userId, questionCode: questions[0].question.questionCode,
    latestQuestionId: questions[0].question.questionId, conceptCode: concept.conceptCode, sourceStageId: normal.stageId,
    firstReason: 'WRONG', wrongCount: 1, isBookmarked: true });
  const mission = await db.getRepository(ReviewMission).save({ userId: user.userId, conceptCode: concept.conceptCode,
    firstRegisteredAt: new Date(), dueDate: new Date().toISOString().slice(0, 10), status: 'AVAILABLE', targetQuestionCount: 1 });
  for (const [classCode, name, sortOrder] of [['WARRIOR', '전사', 1], ['MAGE', '마법사', 2], ['ARCHER', '궁수', 3]]) {
    const found = await db.getRepository(CharacterClass).findOneBy({ classCode });
    const defaultItemId = (await db.getRepository(Costume).findOneByOrFail({ costumeCode: `${classCode}_DEFAULT_OUTFIT` })).itemId;
    if (!found) await db.getRepository(CharacterClass).save({ classCode, name, isActive: true, sortOrder, defaultItemId });
    else if (!found.isActive) await db.getRepository(CharacterClass).update({ classId: found.classId }, { isActive: true });
  }
  const ownedCostume = await db.getRepository(Costume).save({ costumeCode: `EXT-OWN-${suffix}`, name: '보유 코스튬', category: 'OUTFIT', isOnSale: false });
  const saleCostume = await db.getRepository(Costume).save({ costumeCode: `EXT-SALE-${suffix}`, name: '판매 코스튬', category: 'OUTFIT', priceCoin: 10, isOnSale: true });
  await db.getRepository(UserCostume).save({ userId: user.userId, itemId: ownedCostume.itemId, acquireType: 'DEFAULT' });
  await db.getRepository(UserWallet).save({ userId: user.userId, coinBalance: 100, version: 0 });

  server = await listenTestServer(require('../../src/app'));
  const base = `http://127.0.0.1:${server.address().port}`;
  async function request(route, { method = 'GET', body, auth = true, query = '', requestToken = token } = {}) {
    const requestHeaders = auth ? { authorization: `Bearer ${requestToken}` } : {};
    const headers = body === undefined ? requestHeaders : { 'content-type': 'application/json', ...requestHeaders };
    const response = await fetch(base + route + query, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  }
  function ok(result, status = 200) { assert.equal(result.status, status, JSON.stringify(result.body)); assert.equal(result.body.success, true); return result.body.data; }

  const invalidStart = await request(`/api/v1/bosses/${boss.stageId}/attempts`, { method: 'POST', body: { mode: 'INVALID' } });
  assert.equal(invalidStart.status, 422);
  const invalidFilter = await request('/api/v1/reviews/items?source=ALL');
  assert.equal(invalidFilter.status, 422);
  const invalidReset = await request('/api/v1/auth/password-reset/request', { method: 'POST', body: { email: user.email, extra: true }, auth: false });
  assert.equal(invalidReset.status, 422);
  const otherMission = await request(`/api/v1/reviews/missions/${mission.missionId}`, { requestToken: otherToken });
  assert.equal(otherMission.status, 404);

  ok(await request(`/api/v1/bosses/${boss.stageId}`));
  ok(await request(`/api/v1/bosses/${boss.stageId}/attempts`, { method: 'POST', body: { mode: 'START' } }), 201);
  ok(await request('/api/v1/reviews/items'));
  ok(await request(`/api/v1/questions/${questions[0].question.questionId}/bookmark`, { method: 'PUT' }));
  ok(await request(`/api/v1/questions/${questions[0].question.questionId}/bookmark`, { method: 'DELETE' }));
  ok(await request('/api/v1/users/me/reward-ledger'));
  ok(await request('/api/v1/topics/tree'));
  ok(await request(`/api/v1/topics/${topic.topicId}`));

  t.mock.method(require('../../src/modules/auth/password-reset.delivery'), 'create', () => null);
  assert.equal((await request('/api/v1/auth/password-reset/request', { method: 'POST', body: { email: user.email }, auth: false })).status, 503);
  const resetToken = `reset-${suffix}`;
  await db.getRepository(AccountToken).save({ userId: user.userId, tokenType: 'PASSWORD_RESET', tokenHash: hashToken(resetToken),
    targetEmail: user.email, expiresAt: new Date(Date.now() + 1800000) });
  ok(await request('/api/v1/auth/password-reset/confirm', { method: 'POST', body: { resetToken, newPassword: 'new-password-123' }, auth: false }));
  const reusedReset = await request('/api/v1/auth/password-reset/confirm', { method: 'POST', body: { resetToken, newPassword: 'new-password-123' }, auth: false });
  assert.equal(reusedReset.status, 401);
  assert.equal((await request('/api/v1/users/me')).status, 401);
  token = ok(await request('/api/v1/auth/login', { method: 'POST', body: { email: user.email, password: 'new-password-123' }, auth: false })).accessToken;
  ok(await request('/api/v1/home/summary'));
  ok(await request('/api/v1/mypage/summary'));
  ok(await request('/api/v1/learning/progress/active'));
  ok(await request(`/api/v1/learning/progress/${normal.stageId}`, { method: 'PUT', body: { contentPosition: 1 } }));
  const normalAttempt = ok(await request(`/api/v1/stages/${normal.stageId}/attempts`, {
    method: 'POST', body: { mode: 'RETRY' },
  }), 201);
  assert.match(normalAttempt.attemptId, /^[0-9a-f-]{36}$/i);
  assert.equal(normalAttempt.stageId, normal.stageId);
  assert.equal(normalAttempt.status, 'IN_PROGRESS');
  assert.equal(normalAttempt.mode, 'RETRY');
  assert.equal(normalAttempt.attemptNo, 2);
  assert.equal(normalAttempt.maxQuestionCount, 3);
  assert.equal(normalAttempt.submittedCount, 0);
  assert.equal(normalAttempt.correctCount, 0);
  assert.equal(normalAttempt.hp, 2);
  assert.equal(normalAttempt.resumed, false);
  assert.equal(normalAttempt.currentQuestion.choices.length, 4);
  assert.equal(typeof normalAttempt.currentQuestion.id, 'string');
  assert.equal(typeof normalAttempt.currentQuestion.title, 'string');
  assert.equal('explanation' in normalAttempt.currentQuestion, false);
  assert.equal(normalAttempt.currentQuestion.choices.some(choice => 'isCorrect' in choice), false);
  const resumedRelearn = ok(await request(`/api/v1/stages/${normal.stageId}/relearn`, { method: 'POST' }), 200);
  assert.equal(resumedRelearn.attemptId, normalAttempt.attemptId);
  assert.equal(resumedRelearn.resumed, true);
  const currentQuestion = ok(await request(`/api/v1/attempts/${normalAttempt.attemptId}/current-question`));
  assert.equal(currentQuestion.attemptId, normalAttempt.attemptId);
  assert.equal(currentQuestion.status, 'IN_PROGRESS');
  assert.equal(currentQuestion.hp, 2);
  assert.equal(currentQuestion.submittedCount, 0);
  assert.equal(currentQuestion.correctCount, 0);
  assert.equal(currentQuestion.currentQuestion.id, normalAttempt.currentQuestion.id);
  assert.equal(currentQuestion.currentQuestion.explanation, undefined);
  assert.equal(currentQuestion.currentQuestion.choices.every(choice => typeof choice.id === 'string'
    && typeof choice.label === 'string' && typeof choice.content === 'string'), true);
  const firstAnswer = ok(await request(`/api/v1/attempts/${normalAttempt.attemptId}/answers`, { method: 'POST', body: {
    questionId: currentQuestion.currentQuestion.id, choiceId: questions[0].choices[0].choiceId, submissionId: randomUUID(),
  } }), 201);
  assert.equal(firstAnswer.attemptId, normalAttempt.attemptId);
  assert.equal(firstAnswer.quizId, currentQuestion.currentQuestion.id);
  assert.equal(typeof firstAnswer.choiceId, 'string');
  assert.equal(typeof firstAnswer.isCorrect, 'boolean');
  assert.equal(typeof firstAnswer.score, 'number');
  assert.equal(firstAnswer.hpBefore, 2);
  assert.equal(firstAnswer.hpAfter, 1);
  assert.equal(firstAnswer.submittedCount, 1);
  assert.equal(firstAnswer.correctCount, 1);
  assert.equal(firstAnswer.status, 'IN_PROGRESS');
  assert.equal(firstAnswer.explanation, '테스트 해설');
  const secondQuestion = firstAnswer.nextQuestion;
  assert.equal(secondQuestion.id, questions[1].question.questionId);
  assert.equal('explanation' in secondQuestion, false);
  const secondAnswer = ok(await request(`/api/v1/attempts/${normalAttempt.attemptId}/answers`, { method: 'POST', body: {
    questionId: secondQuestion.id, choiceId: questions[1].choices[0].choiceId, submissionId: randomUUID(),
  } }), 201);
  assert.equal(secondAnswer.attemptId, normalAttempt.attemptId);
  assert.equal(secondAnswer.quizId, secondQuestion.id);
  assert.equal(typeof secondAnswer.isCorrect, 'boolean');
  assert.equal(secondAnswer.score, 100);
  assert.equal(secondAnswer.hpBefore, 1);
  assert.equal(secondAnswer.hpAfter, 0);
  assert.equal(secondAnswer.submittedCount, 2);
  assert.equal(secondAnswer.correctCount, 2);
  assert.equal(secondAnswer.status, 'PASSED');
  const normalDetails = ok(await request(`/api/v1/attempts/${normalAttempt.attemptId}`));
  assert.equal(normalDetails.attemptId, normalAttempt.attemptId);
  assert.equal(normalDetails.stageId, normal.stageId);
  assert.equal(normalDetails.status, 'PASSED');
  assert.equal(normalDetails.passed, true);
  assert.equal(Array.isArray(normalDetails.answers), true);
  assert.equal(normalDetails.answers.length, 2);
  assert.equal(Array.isArray(normalDetails.wrongQuestionIds), true);
  assert.equal(typeof normalDetails.passHistory, 'object');
  assert.equal(typeof normalDetails.reward.granted, 'boolean');
  const otherUserAttempt = await request(`/api/v1/attempts/${normalAttempt.attemptId}`, { requestToken: otherToken });
  assert.equal(otherUserAttempt.status, 404);
  ok(await request('/api/v1/growth/me'));
  ok(await request('/api/v1/statistics/overall'));
  ok(await request('/api/v1/statistics/concepts'));
  ok(await request('/api/v1/reviews/due', { query: `?date=${new Date().toISOString().slice(0, 10)}` }));
  ok(await request(`/api/v1/reviews/missions/${mission.missionId}`));
  const reviewAttempt = ok(await request(`/api/v1/reviews/missions/${mission.missionId}/attempts`, { method: 'POST' }), 201);
  const reviewAnswer = reviewAttempt.answers[0];
  const reviewAnswerResult = ok(await request(`/api/v1/review-attempts/${reviewAttempt.reviewAttemptId}/answers`, { method: 'POST', body: {
    questionId: reviewAnswer.questionId, choiceId: questions[0].choices[0].choiceId, submissionId: reviewAnswer.submissionId,
  } }));
  const duplicateReviewAnswer = ok(await request(`/api/v1/review-attempts/${reviewAttempt.reviewAttemptId}/answers`, { method: 'POST', body: {
    questionId: reviewAnswer.questionId, choiceId: questions[0].choices[0].choiceId, submissionId: reviewAnswer.submissionId,
  } }));
  assert.equal(duplicateReviewAnswer.result.duplicate, true);
  assert.equal(duplicateReviewAnswer.submittedCount, reviewAnswerResult.submittedCount);
  ok(await request(`/api/v1/review-attempts/${reviewAttempt.reviewAttemptId}`));

  ok(await request('/api/v1/users/me', { method: 'PATCH', body: { nickname: `변경${suffix}` } }));
  ok(await request('/api/v1/users/me/notification-settings'));
  // 직업 변경은 최초 선택 이후에만 가능 (classCode 기준)
  assert.equal((await request('/api/v1/users/me/character/class', { method: 'PATCH', body: { classCode: 'WARRIOR' } })).status, 409);
  ok(await request('/api/v1/users/me/character-class', { method: 'PATCH', body: { classCode: 'MAGE' } }));
  const changedClass = ok(await request('/api/v1/users/me/character/class', { method: 'PATCH', body: { classCode: 'WARRIOR' } }));
  assert.equal(changedClass.classCode, 'WARRIOR');
  ok(await request('/api/v1/inventory'));
  ok(await request(`/api/v1/inventory/${ownedCostume.itemId}/equip`, { method: 'PUT' }));
  ok(await request('/api/v1/shop/costumes'));
  ok(await request(`/api/v1/shop/costumes/${saleCostume.itemId}`));
  const purchase = ok(await request('/api/v1/shop/purchases', { method: 'POST', body: { itemId: saleCostume.itemId, requestId: `purchase-${suffix}` } }), 201);
  const duplicatePurchase = ok(await request('/api/v1/shop/purchases', { method: 'POST', body: { itemId: saleCostume.itemId, requestId: `purchase-${suffix}` } }), 201);
  assert.equal(duplicatePurchase.duplicate, true);
  assert.equal(duplicatePurchase.coinBalance, purchase.coinBalance);
  // 같은 문항 북마크 동시 요청은 모두 200, review_items는 1행
  const bookmarkTarget = questions[2].question;
  const concurrentBookmarks = await Promise.all([1, 2, 3, 4, 5].map(() => request(`/api/v1/questions/${bookmarkTarget.questionId}/bookmark`, { method: 'PUT' })));
  assert.deepEqual(concurrentBookmarks.map(result => result.status), [200, 200, 200, 200, 200]);
  assert.equal(await db.getRepository(ReviewItem).countBy({ userId: user.userId, questionCode: bookmarkTarget.questionCode }), 1);

  // 다른 사용자가 이미 사용된 requestId로 구매하면 503이 아니라 409
  await db.getRepository(UserWallet).save({ userId: otherUser.userId, coinBalance: 100, version: 0 });
  const otherUserSameRequestId = await request('/api/v1/shop/purchases', { method: 'POST', requestToken: otherToken,
    body: { itemId: saleCostume.itemId, requestId: `purchase-${suffix}` } });
  assert.equal(otherUserSameRequestId.status, 409, JSON.stringify(otherUserSameRequestId.body));

  await t.test('job changes are scoped to the signed-in account and preserve outfit, rewards and history', async () => {
    const path = '/api/v1/users/me/character/class';
    const change = (body, options = {}) => request(path, { method: 'PATCH', body, ...options });
    // 보유 코스튬은 직업 변경 시 기본 한벌옷이 추가되므로(#147) 따로 비교한다
    const snapshot = () => Promise.all([UserGrowth, UserWallet, CoinLedger, UserEquippedCostume, LearningAttempt, UserStageProgress]
      .map(entity => db.getRepository(entity).findBy({ userId: user.userId })));
    const ownedCostumes = async () => (await db.getRepository(UserCostume).findBy({ userId: user.userId }))
      .sort((a, b) => a.itemId.localeCompare(b.itemId));
    const before = await snapshot();
    const costumesBefore = await ownedCostumes();
    assert.equal((await change({ classCode: 'MAGE' }, { auth: false })).status, 401);

    for (const payload of [
      {},
      { classCode: 'INVALID' },
      { classId: user.userId },
      { userId: otherUser.userId, classCode: 'MAGE' }
    ]) {
      assert.equal((await change(payload)).status, 422);
    }

    for (const classCode of ['MAGE', 'ARCHER', 'WARRIOR']) {
      assert.equal(ok(await change({ classCode })).classCode, classCode);
      assert.equal(ok(await request('/api/v1/users/me')).characterClass.classCode, classCode);
    }

    const selected = await db.getRepository(UserCharacter).findOneByOrFail({ userId: user.userId });
    assert.equal(ok(await change({ classCode: 'WARRIOR' })).classId, selected.classId);

    assert.deepEqual(
      await db.getRepository(UserCharacter).findOneByOrFail({ userId: user.userId }),
      selected
    );

    assert.equal(
      ok(await request('/api/v1/users/me', { requestToken: otherToken })).characterClass,
      null
    );

    token = ok(await request('/api/v1/auth/login', {
      method: 'POST',
      body: {
        email: user.email,
        password: 'new-password-123'
      },
      auth: false
    })).accessToken;

    assert.equal(ok(await request('/api/v1/users/me')).characterClass.classCode, 'WARRIOR');

    // 기본 코스튬 지급은 허용하되 보상과 학습 기록은 그대로 유지
    assert.deepEqual(await snapshot(), before);

    // 기존 보유 코스튬은 그대로, 새로 생긴 것은 거쳐 간 직업의 기본 한벌옷(DEFAULT, 코인 사용 없음)만
    const defaultItemIds = new Set((await db.getRepository(CharacterClass).findBy({ classCode: In(['MAGE', 'ARCHER', 'WARRIOR']) }))
      .map(row => row.defaultItemId));
    const beforeItemIds = new Set(costumesBefore.map(row => row.itemId));
    const costumesAfter = await ownedCostumes();
    assert.deepEqual(costumesAfter.filter(row => beforeItemIds.has(row.itemId)), costumesBefore);
    const added = costumesAfter.filter(row => !beforeItemIds.has(row.itemId));
    assert.ok(added.length > 0, '직업 변경으로 지급된 기본 한벌옷이 있어야 합니다.');
    for (const row of added) {
      assert.ok(defaultItemIds.has(row.itemId), `직업 기본 한벌옷이 아닌 코스튬이 지급됨: ${row.itemId}`);
      assert.equal(row.acquireType, 'DEFAULT');
      assert.equal(row.coinLedgerId, null);
    }
    for (const itemId of defaultItemIds) assert.ok(costumesAfter.some(row => row.itemId === itemId), `기본 한벌옷 미보유: ${itemId}`);
  });

  await t.test('Seoul statistics use inclusive days and match learning history', async () => {
    await db.getRepository(LearningAttempt).save([
      '2026-10-01T14:59:59.999Z', '2026-10-01T15:00:00.000Z',
      '2026-10-02T14:59:59.999Z', '2026-10-02T15:00:00.000Z',
    ].map((startedAt, index) => ({
      userId: otherUser.userId, stageId: normal.stageId, attemptNo: index + 1, attemptType: 'PLAY', mode: 'START',
      status: 'FAILED', endReason: 'QUESTIONS_EXHAUSTED', maxQuestionCount: 3, requiredCorrectCount: 2,
      initialHp: 2, finalHp: 2, submittedCount: 3, correctCount: 0,
      startedAt: new Date(startedAt), endedAt: new Date(startedAt),
    })));
    const stats = query => request('/api/v1/statistics/overall', { requestToken: otherToken, query });
    assert.equal(ok(await stats('')).attempts, 4);
    assert.equal(ok(await stats('?from=2026-10-02')).attempts, 3);
    assert.equal(ok(await stats('?to=2026-10-02')).attempts, 3);
    const oneDay = ok(await stats('?from=2026-10-02&to=2026-10-02'));
    assert.deepEqual(oneDay, { attempts: 2, passedAttempts: 0, failedAttempts: 2, completedStages: 0 });
    const history = ok(await request('/api/v1/learning/history', {
      requestToken: otherToken, query: '?dateFrom=2026-10-02&dateTo=2026-10-02',
    }));
    assert.equal(history.total, oneDay.attempts);
    for (const query of ['?from=2026-02-30', '?to=other', '?from=2026-10-03&to=2026-10-02']) {
      assert.equal((await stats(query)).status, 422);
    }
  });

  await t.test('first progress and notification writes tolerate contention without losing fields', async () => {
    const changeProgress = contentPosition => request('/api/v1/learning/progress/' + normal.stageId, {
      method: 'PUT', requestToken: otherToken, body: { contentPosition },
    });
    assert.equal((await changeProgress(32768)).status, 422);
    const starts = await Promise.all([changeProgress(1), changeProgress(2), changeProgress(3)]);
    assert.deepEqual(starts.map(result => ok(result).contentPosition), [1, 2, 3]);
    const progresses = await db.getRepository(UserStageProgress).findBy({ userId: otherUser.userId, stageId: normal.stageId });
    assert.equal(progresses.length, 1);
    assert.equal(progresses[0].progressStatus, 'IN_PROGRESS');
    assert.ok([1, 2, 3].includes(progresses[0].contentPosition));
    await db.getRepository(UserStageProgress).update({ userId: otherUser.userId, stageId: normal.stageId }, { progressStatus: 'PASSED' });
    await changeProgress(4);
    assert.equal((await db.getRepository(UserStageProgress).findOneByOrFail({
      userId: otherUser.userId, stageId: normal.stageId,
    })).progressStatus, 'PASSED');

    const patch = (route, body) => request('/api/v1/users/me/' + route, { method: 'PATCH', requestToken: otherToken, body });
    const results = await Promise.all([
      patch('notifications', { learningOn: true }),
      patch('notification-settings', { reminderTime: '08:30' }),
      patch('notification-settings', { timezone: 'UTC' }),
    ]);
    for (const result of results) ok(result);
    const settings = await db.getRepository(UserSetting).findBy({ userId: otherUser.userId });
    assert.equal(settings.length, 1);
    assert.equal(settings[0].reminderEnabled, true);
    assert.equal(settings[0].reminderTime, '08:30:00');
    assert.equal(settings[0].timezone, 'UTC');
  });

  await t.test('missing tutor context references are 422 with a public field, without extra conversations', async () => {
    const conversations = db.getRepository(AiConversation);
    const before = await conversations.countBy({ userId: otherUser.userId });
    for (const field of ['contextTopicId', 'contextStageId', 'contextConceptId']) {
      const result = await request('/api/v1/tutor/conversations', {
        method: 'POST', requestToken: otherToken, body: { [field]: randomUUID() },
      });
      assert.equal(result.status, 422, JSON.stringify(result.body));
      assert.equal(result.body.code, 'VALIDATION_ERROR');
      assert.ok(result.body.message.includes(field));
      assert.ok(!result.body.message.includes('_fkey'));
    }
    assert.equal(await conversations.countBy({ userId: otherUser.userId }), before);
  });

  await t.test('canonical topic, Stage and concept handlers retain access control and response fields', async () => {
    const paths = ['/api/v1/topics', '/api/v1/stages/' + normal.stageId, '/api/v1/concepts/' + concept.conceptId];
    for (const route of paths) assert.equal((await request(route, { auth: false })).status, 401);
    const [topics, stage, detail] = await Promise.all(paths.map(async route => ok(await request(route))));
    assert.ok(topics.items.some(row => row.topicId === topic.topicId));
    assert.equal(stage.stageId, normal.stageId);
    assert.equal(typeof stage.isUnlocked, 'boolean');
    assert.ok(Array.isArray(stage.concepts));
    assert.equal(detail.conceptId, concept.conceptId);
    assert.ok(Array.isArray(detail.cards));
  });

  await t.test('an internal unique violation is 500 and a terminated PostgreSQL connection is 503', async () => {
    const post = () => request('/api/v1/tutor/conversations', { method: 'POST', requestToken: otherToken, body: {} });
    const conversations = db.getRepository(AiConversation);
    const before = await conversations.countBy({ userId: otherUser.userId });
    const subscriber = {
      listenTo: () => AiConversation,
      afterInsert: event => event.manager.getRepository(UserSetting).insert({ userId: otherUser.userId }),
    };
    db.subscribers.push(subscriber);
    try {
      const integrity = await post();
      assert.equal(integrity.status, 500);
      assert.equal(integrity.body.code, 'INTERNAL_ERROR');
      assert.ok(!JSON.stringify(integrity.body).includes('user_settings'));
      // A test query terminates only its own connection to the isolated database.
      subscriber.afterInsert = event => event.manager.query('SELECT pg_terminate_backend(pg_backend_pid())');
      const connection = await post();
      assert.equal(connection.status, 503);
      assert.equal(connection.body.code, 'SERVICE_UNAVAILABLE');
    } finally {
      db.subscribers.splice(db.subscribers.indexOf(subscriber), 1);
    }
    assert.equal(await conversations.countBy({ userId: otherUser.userId }), before);
  });

  await t.test('curriculum publication and archival keep exact version, unlock and history boundaries', async () => {
    const topicRepo = db.getRepository(Topic);
    const stageRepo = db.getRepository(Stage);
    const conceptRepo = db.getRepository(Concept);
    const next = await topicRepo.save({ topicCode: `EXT2-${suffix}`, topicNo: 14000 + (parseInt(suffix, 16) % 10000),
      title: '신규 지역', status: 'DRAFT' });
    const versionTwo = await conceptRepo.save({ topicId: next.topicId, conceptCode: concept.conceptCode, version: 2,
      supersedesConceptId: concept.conceptId, title: '신규 카드 전용 개념', status: 'REVIEW_PENDING' });
    const stages = await stageRepo.save([1, 2, 3, 4, 5].map(stageNo => {
      const isBoss = stageNo === 5;
      return { topicId: next.topicId, stageCode: `EXT2-${suffix}-${stageNo}`, stageNo, stageType: isBoss ? 'BOSS' : 'NORMAL',
        title: `신규 Stage ${stageNo}`, status: 'PUBLISHED', maxQuestionCount: isBoss ? 7 : 3,
        requiredCorrectCount: isBoss ? 6 : 2, initialMonsterHp: isBoss ? 6 : 2,
        rewardTotalExp: isBoss ? 100 : 30, rewardEconomyExp: isBoss ? 50 : 20, rewardCoin: isBoss ? 150 : 50 };
    }));
    const [first, second, , , nextBoss] = stages;
    await db.getRepository(TopicPrerequisite).save({ topicId: next.topicId, prerequisiteTopicId: topic.topicId });
    await db.getRepository(StageConcept).save({ stageId: first.stageId, conceptId: versionTwo.conceptId, displayOrder: 1, isPrimary: true });
    await db.getRepository(ConceptSection).save({ conceptId: versionTwo.conceptId, pageNo: 1, sortOrder: 1,
      sectionType: 'DEFINITION', body: '신규 커리큘럼 카드' });
    const api = (route, options) => request('/api/v1' + route, options);
    const map = () => api(`/topics/${next.topicId}/stages`);
    const detail = id => api(`/stages/${id}`);
    const start = id => api(`/stages/${id}/attempts`, { method: 'POST', body: { mode: 'START' } });
    const newConceptRoute = `/concepts/${versionTwo.conceptId}`;
    assert.equal(ok(await api(`/concepts/${concept.conceptId}`)).version, 1);
    assert.equal(ok(await api('/topics')).items.some(row => row.topicId === next.topicId), false);
    assert.equal(ok(await api('/topics/tree')).items.some(row => row.topicId === next.topicId), false);
    for (const get of [map(), detail(first.stageId), api(`/bosses/${nextBoss.stageId}`), api(newConceptRoute), start(first.stageId)]) {
      assert.equal((await get).status, 404);
    }
    assert.equal((await api(`/learning/progress/${first.stageId}`, { method: 'PUT', body: { contentPosition: 1 } })).status, 404);
    assert.equal((await api('/tutor/conversations', { method: 'POST', body: { contextStageId: first.stageId } })).status, 422);
    const { assertKnownConcepts } = require('../../src/modules/tutor/conceptScope');
    await assert.rejects(assertKnownConcepts(db.manager, { context: { stageId: first.stageId } }), { code: 'VALIDATION_ERROR' });

    await topicRepo.update(next.topicId, { status: 'PUBLISHED' });
    const region = ok(await map()).items;
    assert.deepEqual(region.map(row => [row.stageNo, row.stageType, row.isUnlocked]),
      [[1, 'NORMAL', false], [2, 'NORMAL', false], [3, 'NORMAL', false], [4, 'NORMAL', false], [5, 'BOSS', false]]);
    assert.equal((await start(first.stageId)).status, 403);
    assert.deepEqual(ok(await detail(first.stageId)).concepts, []);
    assert.equal((await api(newConceptRoute)).status, 404);
    await conceptRepo.update(versionTwo.conceptId, { status: 'PUBLISHED' });
    assert.equal(ok(await api(newConceptRoute)).cards[0].body, '신규 커리큘럼 카드');
    assert.equal(ok(await detail(first.stageId)).concepts[0].conceptId, versionTwo.conceptId);
    await db.getRepository(UserStageProgress).save({ userId: user.userId, stageId: boss.stageId, progressStatus: 'PASSED', firstPassedAt: new Date() });
    assert.equal(ok(await detail(first.stageId)).isUnlocked, true);
    assert.equal(ok(await detail(second.stageId)).isUnlocked, false);
    const firstDetail = ok(await detail(first.stageId));
    assert.deepEqual([firstDetail.monsterName, firstDetail.monsterImageKey], [null, null]);
    assert.deepEqual([firstDetail.maxQuestionCount, firstDetail.requiredCorrectCount, firstDetail.initialMonsterHp,
      firstDetail.rewardTotalExp, firstDetail.rewardEconomyExp, firstDetail.rewardCoin], [3, 2, 2, 30, 20, 50]);
    const finalDetail = ok(await detail(nextBoss.stageId));
    assert.deepEqual([finalDetail.maxQuestionCount, finalDetail.requiredCorrectCount, finalDetail.initialMonsterHp,
      finalDetail.rewardTotalExp, finalDetail.rewardEconomyExp, finalDetail.rewardCoin], [7, 6, 6, 100, 50, 150]);
    const bossContract = ok(await api(`/bosses/${nextBoss.stageId}`));
    assert.deepEqual([bossContract.maxQuestionCount, bossContract.requiredCorrectCount, bossContract.initialMonsterHp], [7, 5, 6]);
    assert.equal(firstDetail.quizReady, false);
    assert.equal((await start(first.stageId)).status, 503);
    assert.equal(firstDetail.progressStatus, 'NOT_STARTED');
    const newChoices = new Map();
    for (let index = 1; index <= 3; index += 1) {
      const q = await questionRepo.save({ questionCode: `EXT2Q-${suffix}-${index}`, conceptId: versionTwo.conceptId,
        questionText: `신규 문항 ${index}`, explanation: '신규 해설', generatedBy: 'MANUAL', status: 'PUBLISHED' });
      const answers = await choiceRepo.save([1, 2, 3, 4].map(baseOrder => ({ questionId: q.questionId, baseOrder,
        choiceText: `신규 보기 ${baseOrder}`, isCorrect: baseOrder === 1 })));
      newChoices.set(q.questionId, answers[0].choiceId);
      await stageQuestionRepo.save({ stageId: first.stageId, questionId: q.questionId, questionOrder: index });
    }
    const entered = ok(await start(first.stageId), 201);
    async function clear(attempt) {
      let current = attempt.currentQuestion;
      for (let index = 0; index < 2; index += 1) {
        const path = `/attempts/${attempt.attemptId}/answers`;
        const body = { questionId: current.id, choiceId: newChoices.get(current.id), submissionId: randomUUID() };
        const answered = ok(await api(path, { method: 'POST', body }), 201);
        assert.equal(answered.status, index === 0 ? 'IN_PROGRESS' : 'PASSED');
        const replay = ok(await api(path, { method: 'POST', body }), 201);
        assert.equal(replay.submittedCount, answered.submittedCount);
        assert.equal(replay.duplicate, true);
        current = answered.nextQuestion;
      }
    }
    await clear(entered);
    assert.equal(ok(await detail(second.stageId)).isUnlocked, true);
    await clear(ok(await api(`/stages/${first.stageId}/attempts`, { method: 'POST', body: { mode: 'RETRY' } }), 201));
    const expEntries = await db.getRepository(ExpLedger).findBy({ userId: user.userId, sourceStageId: first.stageId });
    const coinEntries = await db.getRepository(CoinLedger).findBy({ userId: user.userId, refId: first.stageId });
    assert.deepEqual(expEntries.map(row => [row.totalExpAmount, row.economyExpAmount]), [[30, 20]]);
    assert.deepEqual(coinEntries.map(row => row.amount), [50]);

    const oldHistoryPath = `/learning/history/LEARNING/${normalAttempt.attemptId}`;
    const recorded = ok(await api(oldHistoryPath));
    const { seoulDatePlusDays } = require('../../src/modules/reviews/autoReview.repository');
    const calendarPath = `/calendar/days/${seoulDatePlusDays(new Date(), 0)}`;
    const calendar = ok(await api(calendarPath));
    const ledger = ok(await api('/users/me/reward-ledger'));
    const growth = ok(await api('/growth/me'));
    const missionPath = `/reviews/missions/${mission.missionId}`;
    const completedMission = ok(await api(missionPath));
    await topicRepo.update(topic.topicId, { status: 'ARCHIVED' });
    await stageRepo.update({ topicId: topic.topicId }, { status: 'ARCHIVED' });
    await conceptRepo.update(concept.conceptId, { status: 'ARCHIVED' });
    assert.equal((await detail(normal.stageId)).status, 404);
    assert.equal((await api(`/concepts/${concept.conceptId}`)).status, 404);
    assert.equal(ok(await detail(first.stageId)).isUnlocked, true);
    assert.equal(ok(await detail(first.stageId)).progressStatus, 'PASSED');
    assert.deepEqual(ok(await api(oldHistoryPath)), recorded);
    assert.deepEqual(ok(await api(calendarPath)), calendar);
    assert.deepEqual(ok(await api('/users/me/reward-ledger')), ledger);
    assert.deepEqual(ok(await api('/growth/me')), growth);
    assert.deepEqual(ok(await api(missionPath)), completedMission);
    assert.equal((await api(`/questions/${questions[0].question.questionId}/bookmark`, { method: 'PUT' })).status, 200);
    assert.equal(ok(await api('/reviews/items')).items.some(row => row.questionId === questions[0].question.questionId), true);
    const direct = ok(await api('/reviews/attempts', { method: 'POST' }), 201);
    assert.ok(direct.answers.some(row => row.questionId === questions[0].question.questionId));
  });
});
