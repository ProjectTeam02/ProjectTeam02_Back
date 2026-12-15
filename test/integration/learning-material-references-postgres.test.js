/**
 * 채점 후에만 검수된 학습 자료가 공개되는지 Express와 격리 PostgreSQL에서 확인한다.
 * ai_user는 합성 문서를 넣을 때만 사용하고 API 요청은 실제 app_user 권한으로 처리한다.
 * 튜터의 외부 모델 응답만 로컬 HTTP 서버로 대체한다.
 */
const assert = require('node:assert/strict');
const { randomBytes, randomInt, randomUUID } = require('node:crypto');
const test = require('node:test');
const listen = require('../helpers/listen-test-server');

const config = process.env.LEREN_EXTENDED_API_PG_TEST_CONFIG;

test('학습 자료 공개 범위와 재조회 일관성', { skip: !config, timeout: 120000 }, async t => {
  const options = JSON.parse(config);
  const E = require('@leren/database');
  const { Client } = require('pg');
  const express = require('express');
  const env = require('../../src/config/env');
  const { issueAccessToken } = require('../../src/common/utils/token.util');
  const db = E.AppDataSource;
  const previous = { db: { ...db.options }, env: { ...env } };
  const connection = { host: '127.0.0.1', port: options.port, database: options.database || 'leren_it', ssl: false };
  const ai = new Client({ ...connection, user: options.aiUsername || 'ai_user', password: options.aiPassword || 'ai_local' });
  const servers = [];
  t.after(async () => {
    for (const server of servers.reverse()) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    await ai.end();
    if (db.isInitialized) await db.destroy();
    db.setOptions(previous.db);
    Object.assign(env, previous.env);
  });
  db.setOptions({ ...connection, username: options.username || 'app_user', password: options.password || 'app_local',
    synchronize: false, migrationsRun: false });
  await db.initialize();
  await ai.connect();

  const tag = randomBytes(4).toString('hex');
  const save = (entity, fields) => db.getRepository(entity).save(fields);
  const optionsByQuestion = new Map();
  const tutorDoc = `T-${tag}`;
  const docs = [`A-${tag}`, `B-${tag}`, `검수전-${tag}`, `승인전-${tag}`, `버전없음-${tag}`];
  for (const [i, id] of [...docs, tutorDoc].entries()) {
    await ai.query(`INSERT INTO ai.rag_documents
      (document_id, source_id, title, source, version, review_status, license_review_status, content_hash)
      VALUES ($1, $1, $2, 'fixture', $3, $4, $5, $6)`, [
      id, `자료 ${id}`, i === 4 ? null : '2026-12-07.1', i === 2 ? 'pending' : 'approved',
      i === 3 ? 'PENDING' : 'APPROVED', randomBytes(32).toString('hex'),
    ]);
  }
  const mock = express();
  mock.use(express.json());
  mock.post('/internal/v1/tutor/answer', (req, res) => res.json({
    requestId: req.body.requestId, answer: '학습 자료로 확인한 설명입니다.', groundingStatus: 'GROUNDED',
    sources: [{ documentId: tutorDoc, documentVersion: '2026-12-07.1', chunkId: 'private-chunk', rank: 1,
      titleSnapshot: `자료 ${tutorDoc}`, relevanceScore: 0.9, paragraphIds: ['p3', 'p4', 'p3'] }],
    usage: { latencyMs: 1, cacheHit: false, retrievalStrategy: 'fixture' },
  }));
  const model = await listen(mock);
  servers.push(model);
  Object.assign(env, { fastapiBaseUrl: `http://127.0.0.1:${model.address().port}`, fastapiInternalToken: null,
    jwtAccessSecret: randomBytes(32).toString('hex'), aiDailyLimit: 2, tutorPersonalizationEnabled: false });
  const server = await listen(require('../../src/app'));
  servers.push(server);
  const user = await save(E.User, { nickname: `출처${tag}` });
  const session = await save(E.UserSession, { userId: user.userId, loginMethod: 'EMAIL',
    expiresAt: new Date(Date.now() + 600000), refreshTokenHash: randomBytes(32).toString('hex') });
  const headers = { authorization: `Bearer ${issueAccessToken(user, session.sessionId)}`, 'content-type': 'application/json' };
  async function api(path, body, extra) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/v1${path}`, {
      method: body ? 'POST' : 'GET', headers: { ...headers, ...extra }, body: JSON.stringify(body),
    });
    const payload = await response.json();
    assert.ok(response.ok && payload.success, path + ' ' + JSON.stringify(payload));
    return payload.data;
  }
  function checkSources(item, expected) {
    assert.ok(Array.isArray(item.sources), '제출 후에는 자료 목록을 반환한다.');
    assert.deepEqual(item.sources.map(s => s.documentId).sort(), [...expected].sort());
    if (item.quizId || item.questionId) {
      const index = [...optionsByQuestion.keys()].indexOf(item.quizId ?? item.questionId);
      assert.equal(item.questionCode, `REF-${tag}-${index + 1}`);
      assert.equal(item.questionVersion, 1);
    }
    for (const source of item.sources) {
      assert.equal(source.documentVersion, '2026-12-07.1');
      assert.equal(source.title, `자료 ${source.documentId}`);
      for (const key of ['chunkId', 'relevanceScore', 'sourceUrl', 'content']) assert.ok(!(key in source));
    }
  }

  await t.test('튜터의 전송·재전송·이전 대화 조회에서 같은 버전을 보여 준다', async () => {
    const { conversationId } = await api('/tutor/conversations', { entryPoint: 'QUIZ' });
    const request = { conversationId, question: '기회비용이란 무엇인가요?', clientMessageId: randomUUID() };
    const sent = await api('/tutor/messages', request);
    const again = await api('/tutor/messages', request);
    const history = await api(`/tutor/conversations/${conversationId}/messages`);
    assert.equal(again.duplicate, true);
    for (const message of [sent.assistantMessage, again.assistantMessage, history.items.find(row => row.role === 'ASSISTANT')]) {
      checkSources(message, [tutorDoc]);
      assert.deepEqual(message.sources[0].paragraphIds, ['p3', 'p4']);
    }
    // 검수 상태가 바뀌면 저장된 위치도 노출하지 않고, 승인 복원 시 원래 위치를 읽는다.
    await ai.query("UPDATE ai.rag_documents SET license_review_status = 'PENDING' WHERE document_id = $1", [tutorDoc]);
    const held = await api(`/tutor/conversations/${conversationId}/messages`);
    assert.equal(held.items.find(row => row.role === 'ASSISTANT').sources[0].paragraphIds, undefined);
    await ai.query("UPDATE ai.rag_documents SET license_review_status = 'APPROVED' WHERE document_id = $1", [tutorDoc]);
    const restored = await api(`/tutor/conversations/${conversationId}/messages`);
    assert.deepEqual(restored.items.find(row => row.role === 'ASSISTANT').sources[0].paragraphIds, ['p3', 'p4']);
    // 예전 답변의 문서 버전이 바뀌면, 새 본문을 근거로 열어 주지 않는다.
    await ai.query("UPDATE ai.rag_documents SET version = 'new' WHERE document_id = $1", [tutorDoc]);
    const changed = await api(`/tutor/conversations/${conversationId}/messages`);
    const citation = changed.items.find(row => row.role === 'ASSISTANT').sources[0];
    assert.equal(citation.documentId, tutorDoc);
    assert.equal(citation.documentVersion, undefined);
    assert.equal(citation.paragraphIds, undefined);
  });

  // 3개 일반 문항과 별도의 보스 후보 7개를 한 지역에 만든다.
  const topic = await save(E.Topic, { topicNo: randomInt(26000, 29000), topicCode: `REF-${tag}`,
    status: 'PUBLISHED', title: '참고 자료 테스트' });
  const concept = await save(E.Concept, { topicId: topic.topicId, conceptCode: `REF-${tag}`,
    status: 'PUBLISHED', title: '최선의 대안' });
  const base = { topicId: topic.topicId, status: 'PUBLISHED', rewardTotalExp: 0, rewardEconomyExp: 0, rewardCoin: 0 };
  const normal = await save(E.Stage, { ...base, stageNo: 1, stageCode: `REF-N-${tag}`, stageType: 'NORMAL',
    title: '일반 단계', maxQuestionCount: 3, requiredCorrectCount: 2, initialMonsterHp: 2 });
  const boss = await save(E.Stage, { ...base, stageNo: 2, stageCode: `REF-B-${tag}`, stageType: 'BOSS',
    title: '보스 단계', maxQuestionCount: 5, requiredCorrectCount: 4, initialMonsterHp: 4 });
  await db.createQueryBuilder().insert().into(E.LevelThreshold).values([
    { scope: 'ACCOUNT', level: 1, requiredExp: 0 }, { scope: 'ECONOMY', level: 1, requiredExp: 0 },
  ]).orIgnore().execute();
  for (let n = 1; n <= 10; n++) {
    const { questionId } = await save(E.Question, { conceptId: concept.conceptId, questionCode: `REF-${tag}-${n}`,
      generatedBy: 'MANUAL', status: 'PUBLISHED', questionText: `질문 ${n}`, explanation: '해설',
      sourceDocumentIds: n === 1 ? [...docs, docs[0], 'missing-' + tag] : [docs[1]] });
    const choices = await save(E.QuestionChoice, [1, 2, 3, 4].map(i => ({
      questionId, baseOrder: i, choiceText: `보기 ${i}`, isCorrect: i === 1,
    })));
    optionsByQuestion.set(questionId, choices);
    if (n <= 3) await save(E.StageQuestion, { stageId: normal.stageId, questionId, questionOrder: n });
  }

  await t.test('일반 채점과 이력에 제출 문항별로 승인된 출처만 연결한다', async () => {
    const { currentQuestion, attemptId } = await api(`/stages/${normal.stageId}/attempts`, { mode: 'START' });
    assert.equal(currentQuestion.sources?.length ?? 0, 0);
    let questionId = currentQuestion.id;
    // 첫 문항은 복습을 위해 오답, 나머지 둘은 보스 진입을 위해 정답을 고른다.
    for (let n = 1; n <= 3; n++) {
      const path = `/quizzes/${questionId}/submit`;
      const body = { attemptId, choiceId: optionsByQuestion.get(questionId)[n === 1 ? 1 : 0].choiceId };
      const key = { 'Idempotency-Key': randomUUID() };
      const answer = await api(path, body, key);
      assert.equal(answer.nextQuestion?.sources?.length ?? 0, 0);
      checkSources(answer, n === 1 ? docs.slice(0, 2) : [docs[1]]);
      assert.deepEqual((await api(path, body, key)).sources, answer.sources);
      questionId = answer.nextQuestion?.id;
    }
    const { submissions } = await api(`/learning/history/LEARNING/${attemptId}`);
    assert.equal(submissions.length, 3);
    checkSources(submissions[0], docs.slice(0, 2));
    checkSources(submissions[1], [docs[1]]);
  });

  await t.test('복습 미제출 시에는 숨기고 재전송과 재조회 시 같은 출처를 유지한다', async () => {
    const attempt = await api('/reviews/attempts', {});
    const path = `/review-attempts/${attempt.reviewAttemptId}`;
    const { questionId, submissionId, question, sources } = attempt.answers[0];
    assert.equal(sources?.length ?? 0, 0);
    assert.equal(question.sources?.length ?? 0, 0);
    const body = { questionId, submissionId, choiceId: optionsByQuestion.get(questionId)[0].choiceId };
    for (const record of [await api(path + '/answers', body), await api(path + '/answers', body), await api(path)]) {
      checkSources(record.answers[0], docs.slice(0, 2));
      if (record.result) assert.deepEqual(record.result.sources, record.answers[0].sources);
    }
  });

  await t.test('보스 문항도 현재 제출한 문항만 공개한다', async () => {
    const { currentQuestion, attemptId } = await api(`/bosses/${boss.stageId}/attempts`, { mode: 'START' });
    assert.equal(currentQuestion.sources?.length ?? 0, 0);
    const questionId = currentQuestion.id;
    const body = { questionId, submissionId: randomUUID(), choiceId: optionsByQuestion.get(questionId)[0].choiceId };
    const answer = await api(`/boss-attempts/${attemptId}/answers`, body);
    checkSources(answer, [docs[1]]);
    assert.equal(answer.nextQuestion.sources?.length ?? 0, 0);
  });
});
