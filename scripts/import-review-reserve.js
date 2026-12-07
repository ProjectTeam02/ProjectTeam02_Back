/** 검수자가 승인한 예비문항 묶음을 실제 개념·출처 버전과 대조해 등록합니다. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { Question, QuestionChoice, User } = require('@leren/database');
const database = require('@leren/database/dist/migration-data-source').default;
const fields = require('../src/common/dto/fields');
const { generatedDraft } = require('../src/modules/questions/question.schema');
const { currentSources, sourcesMatch } = require('../src/modules/questions/learner-generation-content');

const difficulty = { EASY: 'BEGINNER', MEDIUM: 'INTERMEDIATE', HARD: 'ADVANCED' };
const normalize = value => value.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');

async function stageConcept(manager, question) {
  const topicNo = question.topicNo;
  const stageNo = Number(question.stageKey.split('-')[1]);
  const conceptCode = question.assessmentConceptRef.replace(/:core:/g, '-CORE');
  const [concept] = await manager.query(`
    SELECT c.concept_id AS "conceptId"
    FROM content.concepts c
    JOIN content.topics t ON t.topic_id = c.topic_id
    JOIN content.stage_concepts sc ON sc.concept_id = c.concept_id
    JOIN content.stages s ON s.stage_id = sc.stage_id AND s.topic_id = t.topic_id
    WHERE t.topic_no = $1 AND s.stage_no = $2 AND s.stage_type = 'NORMAL'
      AND c.concept_code = $3 AND c.status = 'PUBLISHED' AND s.status = 'PUBLISHED'
    ORDER BY c.version DESC LIMIT 1
  `, [topicNo, stageNo, conceptCode]);
  assert(concept, `공개 스테이지에서 개념을 찾을 수 없습니다 (${topicNo}-${stageNo}, ${conceptCode}).`);
  return concept.conceptId;
}

async function loadBank(manager, input, reviewerId, comment, apply) {
  const [{ allowed }] = await manager.query(`
    SELECT pg_has_role(current_user, relowner, 'USAGE') AS allowed
    FROM pg_class WHERE oid = 'content.questions'::regclass
  `);
  assert(allowed, '문항 등록 권한이 있는 DB 계정이 필요합니다.');
  assert(await manager.getRepository(User).existsBy({ userId: reviewerId }), '검수자 계정을 찾을 수 없습니다.');
  const questionRepo = manager.getRepository(Question);
  const choiceRepo = manager.getRepository(QuestionChoice);
  const plan = { mode: apply ? 'apply' : 'preview', insert: 0, unchanged: 0 };
  const conceptCache = new Map();
  const seen = new Set();

  const ordered = [...input].sort((a, b) => a.assessmentConceptRef.localeCompare(b.assessmentConceptRef)
    || a.authoringQuestionId.localeCompare(b.authoringQuestionId));
  for (const question of ordered) {
    const { authoringQuestionId: questionCode, authoringVersion: version } = question;
    assert(question.target === 'REVIEW_RESERVE' && question.isReviewReserve === true, questionCode);
    assert(typeof questionCode === 'string' && /^[A-Za-z0-9:-]{1,30}$/.test(questionCode)
      && Number.isInteger(version) && version > 0 && !seen.has(questionCode), questionCode);
    seen.add(questionCode);
    const ref = `${question.stageKey}/${question.assessmentConceptRef}`;
    if (!conceptCache.has(ref)) {
      const conceptId = await stageConcept(manager, question);
      await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`review-generated-content:${conceptId}`]);
      const sources = await currentSources(manager, conceptId);
      const known = await questionRepo.find({ where: { conceptId }, select: { questionId: true, questionText: true } });
      conceptCache.set(ref, { conceptId, sources, texts: new Map(known.map(row => [normalize(row.questionText), row.questionId])) });
    }
    const { conceptId, sources, texts } = conceptCache.get(ref);
    const sourceVersions = question.sourceDocumentIds.map(documentId => ({ documentId,
      documentVersion: question.sourceDocumentVersions?.[documentId] }));
    assert(sourcesMatch(sourceVersions, sources), `${questionCode}: 개념 검수 또는 근거 문서 버전 확인이 필요합니다.`);
    const { choices, ...draft } = generatedDraft({ body: { ...question, conceptId, difficulty: difficulty[question.difficulty] } }).body;
    assert(draft.difficulty && draft.questionCategory && draft.learningObjective
      && choices.every(choice => choice.isCorrect || choice.feedbackText), `${questionCode}: 출제 목표 또는 보기 피드백이 빠졌습니다.`);
    const key = normalize(draft.questionText);
    const previous = await questionRepo.findOneBy({ questionCode, version });
    if (previous) {
      const previousChoices = await choiceRepo.find({ where: { questionId: previous.questionId }, order: { baseOrder: 'ASC' } });
      assert(previous.status === 'APPROVED' && previous.isReviewReserve && !previous.generationRequestId
        && previous.reviewedBy && previous.reviewedAt
        && ['conceptId', 'questionText', 'explanation', 'difficulty', 'questionCategory', 'learningObjective'].every(property => previous[property] === draft[property])
        && JSON.stringify(previous.sourceDocumentIds) === JSON.stringify(draft.sourceDocumentIds)
        && JSON.stringify(previousChoices.map(({ baseOrder, choiceText, isCorrect, feedbackText }) =>
          ({ baseOrder, choiceText, isCorrect, feedbackText }))) === JSON.stringify(choices), `${questionCode}: 기존 문항이 이 등록본과 다릅니다.`);
      plan.unchanged += 1;
      continue;
    }
    assert(!texts.has(key), `${questionCode}: 같은 개념에 같은 문제 본문이 있습니다.`);
    texts.set(key, questionCode);
    if (apply) {
      const entity = await questionRepo.save({ ...draft, questionCode, version, questionType: 'MULTIPLE_CHOICE',
        generatedBy: question.localReview === 'MANUAL_SCENARIO_AND_KEY' ? 'MANUAL' : 'AI',
        status: 'APPROVED', reviewedBy: reviewerId, reviewedAt: new Date(), reviewComment: comment });
      await choiceRepo.save(choices.map(choice => ({ ...choice, questionId: entity.questionId })));
    }
    plan.insert += 1;
  }
  return plan;
}

async function main() {
  const [file, id, note, flag, extra] = process.argv.slice(2);
  assert(file && id && note && (flag === undefined || flag === '--apply') && extra === undefined,
    '사용법: node scripts/import-review-reserve.js <묶음.json> <검수자 UUID> "<검수 의견>" [--apply]');
  const reviewerId = fields.uuid(id, 'reviewerId');
  const comment = fields.string(note, 'comment', 1000);
  const { questions } = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert(Array.isArray(questions) && questions.length > 0, '예비문항 목록이 비어 있습니다.');
  await database.initialize();
  try {
    const result = await database.transaction('REPEATABLE READ', manager => loadBank(manager, questions, reviewerId, comment, flag === '--apply'));
    console.log(JSON.stringify(result));
  } finally {
    await database.destroy();
  }
}

main().catch(error => {
  console.error(error.code && error.name !== 'AppError' && error.name !== 'AssertionError' ? `등록 실패 (${error.code})` : error.message);
  process.exitCode = 1;
});
