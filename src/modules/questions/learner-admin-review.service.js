const { createHash } = require('node:crypto');
const { AiRequest, Question, QuestionChoice } = require('@leren/database');
const { In } = require('typeorm');
const AppError = require('../../common/errors/AppError');
const fields = require('../../common/dto/fields');
const { scope } = require('./learner-generation-job.repository');
const content = require('./learner-generation-content');
const { resolveWebReviewer, reviewAsWeb, shapeOk } = require('./learner-generation-review.service');

const statuses = ['REVIEW_PENDING', 'APPROVED', 'REJECTED'];
const missing = () => AppError.notFound('검수할 학습자 추가 문항을 찾을 수 없습니다.');

async function listReviews(dataSource, reviewer, { limit = 25, offset = 0, status = 'ALL' } = {}) {
  fields.integer(limit, 'limit', { min: 1, max: 100 });
  fields.integer(offset, 'offset', { min: 0, max: 2147483647 });
  fields.oneOf(status, ['ALL', ...statuses], 'status');
  return dataSource.transaction('REPEATABLE READ', async manager => {
    await resolveWebReviewer(manager, reviewer);
    // 재사용만 한 요청이나 상태가 섞인 묶음은 검수 대상이 아니다. 요청자 및 AI 내부 기록은 반환하지 않는다.
    const [row] = await manager.query(`
      WITH batches AS (
        SELECT j.request_id AS "requestId", c.title AS concept, j.reserved_at AS "requestedAt",
          count(*)::integer AS "questionCount", min(q.status::text) AS status,
          (array_agg(left(q.question_text, 120) ORDER BY q.question_id))[1] AS preview
        FROM tutor.ai_requests j
        JOIN content.questions q ON q.generation_request_id = j.request_id
        JOIN content.concepts c ON c.concept_id::text = j.knowledge_scope #>> '{learnerReview,conceptId}'
        WHERE j.request_type = 'QUESTION_GEN' AND j.status = 'SUCCEEDED'
          AND j.knowledge_scope ? 'learnerReview'
        GROUP BY j.request_id, c.concept_id
        HAVING bool_and(q.concept_id = c.concept_id AND q.is_review_reserve AND q.generated_by = 'AI'
          AND q.status::text = ANY($1::text[])) AND count(DISTINCT q.status) = 1
      ), filtered AS (
        SELECT * FROM batches WHERE $2::text = 'ALL' OR status = $2
      ), page AS (
        SELECT * FROM filtered ORDER BY "requestedAt" DESC, "requestId" DESC LIMIT $3 OFFSET $4
      )
      SELECT (SELECT count(*)::integer FROM filtered) AS total,
        COALESCE((SELECT json_agg(p ORDER BY p."requestedAt" DESC, p."requestId" DESC) FROM page p), '[]') AS items,
        json_build_object(
          'REVIEW_PENDING', count(*) FILTER (WHERE status = 'REVIEW_PENDING'),
          'APPROVED', count(*) FILTER (WHERE status = 'APPROVED'),
          'REJECTED', count(*) FILTER (WHERE status = 'REJECTED')
        ) AS counts FROM batches
    `, [statuses, status, limit, offset]);
    return row;
  });
}

// 상세 조회와 잠금 후의 결정에 같은 투영을 쓴다. 알림 발송·재시도 기록은 버전에 영향이 없다.
async function snapshot(manager, { job, questions, choices }) {
  const info = scope(job);
  const first = questions[0];
  if (!info || !first || !statuses.includes(first.status) || questions.some(q =>
    !q.isReviewReserve || q.generatedBy !== 'AI' || q.conceptId !== info.conceptId || q.status !== first.status)) {
    throw missing();
  }
  const [header] = await manager.query(`
    SELECT c.title AS concept, q.question_text AS "originalQuestion"
    FROM content.concepts c LEFT JOIN content.questions q
      ON q.concept_id = c.concept_id AND q.question_id::text = $2
    WHERE c.concept_id = $1
  `, [info.conceptId, info.originalQuestionId]);
  if (!header) throw missing();
  const current = await content.currentSources(manager, info.conceptId);
  const documents = await manager.query(`
    SELECT document_id, title, version FROM ai.rag_documents WHERE document_id = ANY($1::varchar[])
  `, [questions.flatMap(q => q.sourceDocumentIds || [])]);
  const detail = {
    requestId: job.requestId, concept: header.concept, requestedAt: job.reservedAt,
    questionCount: questions.length, status: first.status, originalQuestion: header.originalQuestion,
    reviewedAt: first.reviewedAt, reviewComment: first.reviewComment,
    reusable: info.reviewDecision?.reusable === true,
    questions: questions.map(question => {
      const { questionId, questionText, learningObjective, explanation } = question;
      const options = choices.filter(choice => choice.questionId === questionId);
      const generated = info.questionSources?.[questionId];
      return {
        questionId, questionText, learningObjective, explanation,
        choices: options.map(({ baseOrder, choiceText, isCorrect, feedbackText }) =>
          ({ baseOrder, choiceText, isCorrect, feedbackText })),
        sources: (question.sourceDocumentIds || []).map(documentId => {
          const document = documents.find(d => d.document_id === documentId);
          const source = Array.isArray(generated) && generated.find(s => s.documentId === documentId);
          return { documentId, title: document?.title ?? null, generatedVersion: source?.documentVersion ?? null,
            currentVersion: document?.version ?? null };
        }),
        sourcesCurrent: content.verifiedQuestionSources(question, job, current),
        shapeOk: shapeOk(question, options),
      };
    }),
  };
  const version = createHash('sha256').update(JSON.stringify([
    detail, info.conceptId, info.originalQuestionId, info.questionSources,
    questions.map(q => [q.questionCode, q.version, q.difficulty, q.questionCategory, q.keyPoint]),
    choices.map(c => c.choiceId),
  ])).digest('hex');
  return { ...detail, version };
}

async function getReview(dataSource, reviewer, requestId) {
  requestId = fields.uuid(requestId, 'requestId');
  return dataSource.transaction('REPEATABLE READ', async manager => {
    await resolveWebReviewer(manager, reviewer);
    const job = await manager.getRepository(AiRequest).findOneBy({
      requestId, requestType: 'QUESTION_GEN', status: 'SUCCEEDED',
    });
    if (!scope(job)) throw missing();
    const questions = await manager.getRepository(Question).find({
      where: { generationRequestId: requestId }, order: { questionId: 'ASC' },
    });
    if (!questions.length) throw missing();
    const choices = await manager.getRepository(QuestionChoice).find({
      where: { questionId: In(questions.map(q => q.questionId)) },
      order: { questionId: 'ASC', baseOrder: 'ASC' },
    });
    return snapshot(manager, { job, questions, choices });
  });
}

function decideReview(dataSource, reviewer, input) {
  return reviewAsWeb(dataSource, reviewer, input, snapshot);
}

module.exports = { listReviews, getReview, decideReview };
