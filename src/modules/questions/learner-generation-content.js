const { Question } = require('@leren/database');
const AppError = require('../../common/errors/AppError');
const { verifiedContext } = require('../tutor/verified-context.repository');
const { generatedDraft } = require('./question.schema');
const { scope } = require('./learner-generation-job.repository');

const textKey = text => text.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');

// 금액·수량이나 띄어쓰기만 바꾼 문제는 같은 풀이 틀로 취급한다.
const patternKey = text => textKey(text).replace(/\d+(?:[.,]\d+)*/g, '#').replace(/[\s?!.,·'“”‘’"~]+/g, '');

async function currentSources(manager, conceptId) {
  const context = await verifiedContext(manager, { conceptId });
  if (context.verificationStatus !== 'VERIFIED' || context.sources.some(source => !source.documentVersion?.trim())) {
    return [];
  }
  return context.sources.map(({ documentId, documentVersion }) => ({ documentId, documentVersion }));
}

function sourcesMatch(expected, current) {
  return Array.isArray(expected) && expected.length > 0 && expected.every(source =>
    current.some(item => item.documentId === source.documentId && item.documentVersion === source.documentVersion));
}

function verifiedQuestionSources(question, job, current) {
  return verifiedSourceVersions(question, scope(job)?.questionSources?.[question.questionId], current);
}

function verifiedSourceVersions(question, sources, current) {
  return sourcesMatch(sources, current)
    && question.sourceDocumentIds?.length === sources.length
    && question.sourceDocumentIds.every(id => sources.some(source => source.documentId === id));
}

async function inputFor(manager, userId, original, questionCount, { sources, choice, assignedIds }) {
  if (!sources.length) {
    throw new AppError('버전 및 이용 조건이 승인된 개념 근거가 필요합니다.', 409, 'REVIEW_SOURCES_UNAVAILABLE');
  }
  const inventory = await manager.query(`
    SELECT q.question_code AS "questionCode", q.version, q.question_text AS "questionText",
           q.learning_objective AS "learningObjective", q.difficulty, q.question_category AS "questionCategory"
    FROM content.questions q
    LEFT JOIN tutor.ai_requests j ON j.request_id = q.generation_request_id
    WHERE q.concept_id = $1 AND q.status IN ('PUBLISHED', 'APPROVED')
      AND (q.is_review_reserve OR q.learning_objective IS NOT NULL)
      AND (NOT COALESCE(j.knowledge_scope ? 'learnerReview', false) OR j.user_id = $2 OR q.question_id = ANY($3::uuid[]))
    ORDER BY q.question_code, q.version DESC
  `, [original.conceptId, userId, assignedIds]);
  const learningObjectives = [...new Set([original.learningObjective, ...inventory.map(row => row.learningObjective)]
    .filter(value => value?.trim()).map(value => value.trim()))];
  if (!learningObjectives.length) {
    throw new AppError('문항은행에 이 개념의 학습 목표가 필요합니다.', 409, 'REVIEW_OBJECTIVES_UNAVAILABLE');
  }
  return {
    concept: { conceptId: original.conceptId, conceptCode: original.concept.conceptCode,
      conceptVersion: original.concept.version, title: original.concept.title },
    learningObjectives, sources,
    original: { questionId: original.questionId, questionCode: original.questionCode, version: original.version,
      questionText: original.questionText, explanation: original.explanation, selectedWrongChoice: choice },
    existingQuestions: inventory.map(({ learningObjective, ...question }) => question),
    requested: { questionCount, questionCategory: original.questionCategory, difficulty: original.difficulty },
  };
}

function invalidOutput() {
  return new AppError('생성기 응답이 추가 문항 규격 또는 승인 근거와 일치하지 않습니다.', 503, 'INVALID_GENERATOR_OUTPUT');
}

function validatedOutput(output, input, requestId) {
  if (output?.requestId !== requestId || output.conceptId !== input.concept.conceptId
    || !Array.isArray(output.questions) || output.questions.length !== input.requested.questionCount) throw invalidOutput();
  // 재사용분과 함께 제공할 신규 문항도 기존 풀이 또는 같은 배치의 단순 숫자 변형이면 저장하지 않는다.
  const patterns = new Set(input.existingQuestions.map(row => patternKey(row.questionText)));
  return output.questions.map(question => {
    if (!question?.questionCategory || !question.difficulty || !Array.isArray(question.choices)
      || !question.choices.every(choice => choice?.isCorrect === true || (typeof choice?.feedbackText === 'string' && choice.feedbackText.trim()))
      || !input.learningObjectives.includes(question.learningObjective)
      || (input.requested.questionCategory && question.questionCategory !== input.requested.questionCategory)
      || (input.requested.difficulty && question.difficulty !== input.requested.difficulty)
      || !Array.isArray(question.sources) || !sourcesMatch(question.sources, input.sources)) throw invalidOutput();
    try {
      const sources = question.sources.map(({ documentId, documentVersion }) => ({ documentId, documentVersion }));
      const draft = generatedDraft({ body: {
        conceptId: input.concept.conceptId, isReviewReserve: true,
        questionText: question.questionText, explanation: question.explanation, choices: question.choices,
        learningObjective: question.learningObjective, questionCategory: question.questionCategory,
        difficulty: question.difficulty, sourceDocumentIds: sources.map(source => source.documentId),
      } }).body;
      const pattern = patternKey(draft.questionText);
      if (patterns.has(pattern)) throw new AppError('풀이 형태가 중복된 문항입니다.', 409, 'DUPLICATE_GENERATED_QUESTION');
      patterns.add(pattern);
      return { draft, sources };
    } catch (error) {
      if (error.code !== 'VALIDATION_ERROR') throw error;
      throw invalidOutput();
    }
  });
}

async function lockAndRejectDuplicates(manager, conceptId, questions, { reusable = false } = {}) {
  await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`review-generated-content:${conceptId}`]);
  const rows = await manager.getRepository(Question).find({
    where: { conceptId }, select: { questionId: true, questionText: true },
  });
  const batchIds = new Set(questions.map(question => question.questionId));
  const keyOf = reusable ? patternKey : textKey;
  const texts = new Set(rows.filter(row => !batchIds.has(row.questionId)).map(row => keyOf(row.questionText)));
  for (const question of questions) {
    const normalized = keyOf(question.questionText);
    if (texts.has(normalized)) throw new AppError('같은 개념에 중복 문항이 있습니다.', 409, 'DUPLICATE_GENERATED_QUESTION');
    texts.add(normalized);
  }
}

module.exports = { currentSources, sourcesMatch, verifiedQuestionSources, verifiedSourceVersions, patternKey,
  inputFor, validatedOutput, lockAndRejectDuplicates };
