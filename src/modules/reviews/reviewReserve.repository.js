const { Question, QuestionChoice } = require('@leren/database');
const learnerJobs = require('../questions/learner-generation-job.repository');
const { currentSources, verifiedQuestionSources } = require('../questions/learner-generation-content');
const { ASSIGNMENT_JOIN, hasAssignment } = require('../questions/reserve-sharing');

function isApprovedReserve(question) {
  return question?.isReviewReserve && question.status === 'APPROVED'
    && question.concept?.status === 'PUBLISHED' && question.concept.topic?.status === 'PUBLISHED';
}

async function findPool(manager, userId, original) {
  const rows = await manager.query(`
    WITH prepared AS (
      SELECT DISTINCT ON (q.question_code)
        q.question_id, q.question_code, q.question_category, q.difficulty,
        q.generation_request_id, q.reviewed_by, q.reviewed_at, q.source_document_ids,
        grant_row.request_id AS assignment_request_id
      FROM content.questions q
      JOIN content.concepts c ON c.concept_id = q.concept_id
      JOIN content.topics t ON t.topic_id = c.topic_id
      LEFT JOIN tutor.ai_requests j ON j.request_id = q.generation_request_id
      ${ASSIGNMENT_JOIN}
      WHERE q.concept_id = $2 AND q.question_code <> $3
        AND q.is_review_reserve AND q.status = 'APPROVED'
        AND (NOT COALESCE(j.knowledge_scope ? 'learnerReview', false) OR
          (j.user_id = $1 AND j.status = 'SUCCEEDED' AND q.reviewed_by IS NOT NULL AND q.reviewed_at IS NOT NULL)
          OR grant_row.request_id IS NOT NULL)
        AND c.status = 'PUBLISHED' AND t.status = 'PUBLISHED'
        AND EXISTS (
          SELECT 1 FROM content.question_choices ch
          WHERE ch.question_id = q.question_id
          HAVING count(*) = 4 AND count(*) FILTER (WHERE ch.is_correct) = 1
        )
      ORDER BY q.question_code, q.version DESC, q.question_id
    ), versions AS (
      SELECT q.question_id, q.question_code FROM content.questions q
      JOIN prepared p ON p.question_code = q.question_code
      WHERE q.concept_id = $2
    ), completed AS (
      SELECT v.question_code
      FROM versions v
      JOIN learning.question_submissions s ON s.question_id = v.question_id AND s.submitted_at IS NOT NULL
      JOIN learning.learning_attempts a ON a.attempt_id = s.attempt_id AND a.user_id = $1
      UNION
      SELECT v.question_code
      FROM versions v
      JOIN review.review_submissions s ON s.question_id = v.question_id AND s.submitted_at IS NOT NULL
      JOIN review.review_attempts a ON a.review_attempt_id = s.review_attempt_id AND a.user_id = $1
    )
    SELECT p.question_id AS "questionId", completed.question_code IS NOT NULL AS completed,
      p.assignment_request_id AS "assignmentRequestId",
      p.generation_request_id AS "generationRequestId", p.source_document_ids AS "sourceDocumentIds"
    FROM prepared p LEFT JOIN completed ON completed.question_code = p.question_code
    ORDER BY (p.question_category = $4) DESC NULLS LAST,
      (p.difficulty = $5) DESC NULLS LAST, p.question_code, p.question_id
  `, [userId, original.conceptId, original.questionCode, original.questionCategory, original.difficulty]);
  const privateJobs = await learnerJobs.findPrivateJobs(manager, [...new Set(rows.map(row => row.generationRequestId).filter(Boolean))]);
  if (!privateJobs.size) return rows;
  const sources = await currentSources(manager, original.conceptId);
  return rows.filter(question => {
    const job = privateJobs.get(question.generationRequestId);
    return !job || ((job.userId === userId || question.assignmentRequestId) && job.status === 'SUCCEEDED'
      && learnerJobs.scope(job).conceptId === original.conceptId && verifiedQuestionSources(question, job, sources));
  });
}

async function canUseReserve(manager, userId, question) {
  if (!isApprovedReserve(question)) return false;
  if (!question.generationRequestId) return true;
  const jobs = await learnerJobs.findPrivateJobs(manager, [question.generationRequestId]);
  const job = jobs.get(question.generationRequestId);
  if (!job) return true;
  if (job.status !== 'SUCCEEDED' || !question.reviewedBy || !question.reviewedAt
    || learnerJobs.scope(job).conceptId !== question.conceptId) return false;
  if (job.userId !== userId && !(await hasAssignment(manager, userId, question.questionId))) return false;
  return verifiedQuestionSources(question, job, await currentSources(manager, question.conceptId));
}

async function findQuestion(manager, questionId, userId) {
  const question = await manager.getRepository(Question).findOne({
    where: { questionId }, relations: { concept: { topic: true } },
  });
  if (!(await canUseReserve(manager, userId, question))) return null;
  const choices = await manager.getRepository(QuestionChoice).find({
    where: { questionId }, order: { baseOrder: 'ASC' },
  });
  return { question, choices };
}

async function hasUnavailableReserve(manager, original, userId) {
  const [{ exists }] = await manager.query(`
    SELECT EXISTS (
      SELECT 1 FROM content.questions q LEFT JOIN tutor.ai_requests j ON j.request_id = q.generation_request_id
      ${ASSIGNMENT_JOIN}
      WHERE q.concept_id = $2 AND q.question_code <> $3 AND q.is_review_reserve
        AND q.status IN ('APPROVED', 'RETIRED')
        AND (NOT COALESCE(j.knowledge_scope ? 'learnerReview', false) OR j.user_id = $1 OR grant_row.request_id IS NOT NULL)
    )
  `, [userId, original.conceptId, original.questionCode]);
  return exists;
}

module.exports = { canUseReserve, findPool, findQuestion, hasUnavailableReserve };
