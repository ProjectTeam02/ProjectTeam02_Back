/** 공개 가능한 학습 자료만 문항·튜터 응답으로 전달되는지 네트워크 없이 확인한다. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { questionSources, materialCatalog, tutorSources } = require('../src/modules/learning/material-sources');
const { message } = require('../src/modules/tutor/dto/tutorResponse.dto');
const { reviewAttempt } = require('../src/modules/extended-api/dto/extendedResponse.dto');
const schemas = require('../src/config/swagger.config').definition.components.schemas;

const doc = (id, fields = {}) => ({
  document_id: id, version: 'v3', title: '학습 자료', review_status: 'approved',
  license_review_status: 'APPROVED', ...fields,
});

test('한 번에 조회하되 문항별 순서와 출처 경계를 유지하고 미승인 문서는 제외한다', async t => {
  const manager = { query: t.mock.fn(async () => [
    doc('a'), doc('b'), doc('old', { version: null }),
    doc('pending', { review_status: 'pending' }), doc('blocked', { license_review_status: 'REJECTED' }),
  ]) };
  const first = { questionCode: 'Q', version: 2, sourceDocumentIds: ['b', 'old', 'b', 'a', 'pending'] };
  const other = { questionCode: 'R', version: 1, sourceDocumentIds: ['blocked', 'missing', 'a'] };
  const forQuestion = await questionSources(manager, [first, other, null]);
  assert.equal(manager.query.mock.callCount(), 1);
  assert.deepEqual(manager.query.mock.calls[0].arguments[1], [['b', 'old', 'a', 'pending', 'blocked', 'missing']]);
  assert.deepEqual(forQuestion(first), { questionCode: 'Q', questionVersion: 2, sources: [
    { documentId: 'b', documentVersion: 'v3', title: '학습 자료' },
    { documentId: 'a', documentVersion: 'v3', title: '학습 자료' },
  ] });
  assert.deepEqual(forQuestion(other).sources.map(s => s.documentId), ['a']);
  assert.deepEqual(forQuestion(null), { sources: [] });
});

test('출처가 없는 구 문항은 추가 조회 없이 빈 배열로 응답한다', async () => {
  const read = await questionSources({}, [{ sourceDocumentIds: null }, {}]);
  assert.deepEqual(read({}), { sources: [] });
});

test('복습 미제출 슬롯은 출처나 해설을 미리 볼 수 없다', () => {
  const slot = { question: { questionId: 'q', explanation: '답안' }, displayedChoices: [],
    references: { questionVersion: 2, sources: [{ documentId: 'hidden' }] } };
  const [answer] = reviewAttempt({}, [slot]).answers;
  assert.deepEqual(answer.sources, []);
  assert.equal(answer.explanation, null);
  assert.equal(answer.questionVersion, undefined);
});

test('튜터는 현재 승인된 동일 버전만 열 수 있고 내부 검색 정보는 노출하지 않는다', async () => {
  const catalog = await materialCatalog({ query: async () => [doc('a'), doc('b', { license_review_status: 'PENDING' })] }, ['a','b']);
  const citations = [['a', 'v3'], ['a', 'v2'], ['b', 'v3'], ['a', null]].map(([documentId, documentVersion], i) =>
    ({ documentId, documentVersion, rank: i + 1, chunkId: 'private', relevanceScore: .9 }));
  const result = message({ role: 'ASSISTANT', status: 'COMPLETED', groundingStatus: 'GROUNDED' },
    tutorSources(citations, catalog));
  assert.deepEqual(result.sources.map(item => item.documentVersion), ['v3', undefined, undefined, undefined]);
  assert.ok(result.sources.every(item => !('chunkId' in item) && !('relevanceScore' in item)));
  assert.equal(citations[1].documentVersion, 'v2');
});

test('Swagger의 제출 응답·이력·복습은 같은 출처 형식을 사용하고, 튜터에도 버전을 문서화한다', () => {
  for (const name of ['QuizAnswer', 'NormalStageAnswer', 'ReviewAttemptSlot', 'LearningHistorySubmission']) {
    const fields = schemas[name].properties;
    assert.equal(fields.questionVersion.type, 'integer');
    assert.equal(fields.questionCode.type, 'string');
    assert.deepEqual(fields.sources.items.required, ['documentId', 'documentVersion', 'title']);
  }
  assert.equal(schemas.TutorSource.properties.documentVersion.type, 'string');
});
