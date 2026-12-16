/** 검수자가 재사용을 허용한 문항만 기존 생성 작업에 연결된 채로 배정한다. */
const { createHash } = require('node:crypto');
const { ReserveAssignment } = require('@leren/database');
const { verifiedSourceVersions, patternKey } = require('./learner-generation-content');

// 원 요청자의 계정이나 선택지를 새 사용자에게 전달하지 않고 같은 원문 오답을 우선한다.
function wrongKey(original, choice) {
  return createHash('sha256').update(JSON.stringify([original.questionId, choice.text])).digest('hex');
}

// q는 후보 문항, j는 원래 생성 요청이다. 승인만 받은 문항과 과거 문항은 기본 비공개다.
const REUSABLE = `
  j.request_type = 'QUESTION_GEN' AND j.status = 'SUCCEEDED'
  AND j.knowledge_scope #>> '{learnerReview,conceptId}' = q.concept_id::text
  AND j.knowledge_scope #> '{learnerReview,reviewDecision}' @> '{"decision":"APPROVE","reusable":true}'::jsonb
  AND j.knowledge_scope #>> '{learnerReview,reviewDecision,reviewerId}' = q.reviewed_by::text
  AND q.reviewed_at IS NOT NULL AND q.is_review_reserve AND q.status = 'APPROVED'`;

// 배정 기록과 수신자가 보낸 요청을 대조한다. 검수 취소나 회수 시 이전 배정도 효력을 잃는다.
const ASSIGNMENT_JOIN = `
  LEFT JOIN LATERAL (
    SELECT a.request_id FROM review.reserve_assignments a
    JOIN tutor.ai_requests r ON r.request_id = a.request_id AND r.user_id = a.user_id
    WHERE a.user_id = $1 AND a.question_id = q.question_id
      AND r.request_type = 'QUESTION_GEN'
      AND r.knowledge_scope #>> '{learnerReview,conceptId}' = q.concept_id::text
      AND ${REUSABLE}
  ) grant_row ON true`;

async function hasAssignment(manager, userId, questionId) {
  const [row] = await manager.query(`
    SELECT grant_row.request_id FROM content.questions q
    JOIN tutor.ai_requests j ON j.request_id = q.generation_request_id
    ${ASSIGNMENT_JOIN} WHERE q.question_id = $2
  `, [userId, questionId]);
  return Boolean(row?.request_id);
}

async function selectReusable(manager, userId, original, limit, sources, wrongChoiceKey) {
  const objective = original.learningObjective?.trim();
  if (!objective || !sources.length) return [];
  // 사용자가 실제로 접한 문항은 다른 버전이나 숫자만 바꾼 문항도 제외한다.
  const candidates = await manager.query(`
    SELECT q.question_id AS "questionId", q.question_code AS "questionCode",
      q.question_text AS "questionText", q.source_document_ids AS "sourceDocumentIds",
      j.knowledge_scope #> ARRAY['learnerReview', 'questionSources', q.question_id::text] AS sources
    FROM content.questions q
    JOIN tutor.ai_requests j ON j.request_id = q.generation_request_id
    JOIN content.concepts c ON c.concept_id = q.concept_id AND c.status = 'PUBLISHED'
    JOIN content.topics t ON t.topic_id = c.topic_id AND t.status = 'PUBLISHED'
    WHERE q.concept_id = $2 AND j.user_id <> $1 AND ${REUSABLE}
      AND q.question_code <> $3 AND btrim(q.learning_objective) = $4
      AND q.question_category IS NOT DISTINCT FROM $5 AND q.difficulty IS NOT DISTINCT FROM $6
      AND EXISTS (SELECT 1 FROM content.question_choices ch WHERE ch.question_id = q.question_id
        HAVING count(*) = 4 AND count(*) FILTER (WHERE ch.is_correct) = 1)
    ORDER BY (j.knowledge_scope #>> '{learnerReview,wrongChoiceKey}' = $7) DESC NULLS LAST,
      q.reviewed_at DESC, q.version DESC, q.question_id
  `, [userId, original.conceptId, original.questionCode, objective, original.questionCategory, original.difficulty, wrongChoiceKey]);
  if (!candidates.length) return [];
  const known = await manager.query(`
    SELECT q.question_code AS "questionCode", q.question_text AS "questionText"
    FROM content.questions q
    WHERE q.concept_id = $2 AND (
      q.status = 'PUBLISHED'
      OR EXISTS (SELECT 1 FROM review.reserve_assignments a WHERE a.user_id = $1 AND a.question_id = q.question_id)
      OR EXISTS (SELECT 1 FROM tutor.ai_requests j WHERE j.request_id = q.generation_request_id AND j.user_id = $1)
      OR EXISTS (SELECT 1 FROM learning.question_submissions s JOIN learning.learning_attempts l USING (attempt_id)
        WHERE s.question_id = q.question_id AND l.user_id = $1)
      OR EXISTS (SELECT 1 FROM review.review_submissions s JOIN review.review_attempts r USING (review_attempt_id)
        WHERE s.question_id = q.question_id AND r.user_id = $1)
    )
  `, [userId, original.conceptId]);
  const codes = new Set(known.map(q => q.questionCode));
  const shapes = new Set(known.map(q => patternKey(q.questionText)));
  const selected = [];
  for (const q of candidates) {
    const shape = patternKey(q.questionText);
    if (codes.has(q.questionCode) || shapes.has(shape)) continue;
    if (!verifiedSourceVersions(q, q.sources, sources)) continue;
    selected.push(q.questionId);
    codes.add(q.questionCode);
    shapes.add(shape);
    if (selected.length === limit) break;
  }
  return selected;
}

// 호출자가 사용자별 잠금을 보유하고, 요청 예약과 같은 트랜잭션으로 배정한다.
async function assign(manager, userId, requestId, questionIds) {
  if (questionIds.length) {
    await manager.getRepository(ReserveAssignment).insert(questionIds.map(questionId => ({ userId, questionId, requestId })));
  }
}

module.exports = { wrongKey, ASSIGNMENT_JOIN, hasAssignment, selectReusable, assign };
