/**
 * 채점 트랜잭션 안에서 실제 완료한 대상의 한국 날짜 일정을 마감합니다.
 * 일정의 단계와 개념이 모두 지정돼 있으면 둘 다 일치해야 합니다.
 */

/** 일반·보스 단계의 최초 통과와 재학습 모두 이번 응시의 종료 시각을 사용합니다. */
async function completeLearningPlans(manager, userId, attemptId) {
  await manager.query(`
    UPDATE review.study_plans p
    SET status = 'DONE', completed_at = a.ended_at, updated_at = statement_timestamp()
    FROM learning.learning_attempts a
    WHERE a.attempt_id = $2 AND a.user_id = $1 AND a.status = 'PASSED'
      AND p.user_id = a.user_id AND p.scheduled_date = (a.ended_at AT TIME ZONE 'Asia/Seoul')::date
      AND p.plan_type = 'NEW_LEARNING' AND p.status = 'PLANNED' AND p.deleted_at IS NULL
      AND (p.stage_id IS NOT NULL OR p.concept_id IS NOT NULL)
      AND (p.stage_id IS NULL OR p.stage_id = a.stage_id)
      AND (p.concept_id IS NULL OR EXISTS (
        SELECT 1 FROM content.stage_concepts sc
        WHERE sc.stage_id = a.stage_id AND sc.concept_id = p.concept_id
      ))
  `, [userId, attemptId]);
}

/**
 * 여러 문항의 단계와 개념이 서로 섞이지 않도록 제출 한 건 안에서 대조합니다.
 * 예비 문항처럼 출처 단계가 없으면 연결된 단계가 하나인 개념만 단계까지 판정합니다.
 */
async function completeReviewPlans(manager, userId, reviewAttemptId) {
  await manager.query(`
    UPDATE review.study_plans p
    SET status = 'DONE', completed_at = a.completed_at, updated_at = statement_timestamp()
    FROM review.review_attempts a
    WHERE a.review_attempt_id = $2 AND a.user_id = $1 AND a.status = 'COMPLETED'
      AND p.user_id = a.user_id AND p.scheduled_date = (a.completed_at AT TIME ZONE 'Asia/Seoul')::date
      AND p.plan_type = 'REVIEW' AND p.status = 'PLANNED' AND p.deleted_at IS NULL
      AND (p.stage_id IS NOT NULL OR p.concept_id IS NOT NULL)
      AND EXISTS (
        SELECT 1
        FROM review.review_submissions s
        JOIN content.questions q ON q.question_id = s.question_id
        LEFT JOIN review.review_items i ON i.review_item_id = s.review_item_id AND i.user_id = a.user_id
        WHERE s.review_attempt_id = a.review_attempt_id AND s.submitted_at IS NOT NULL
          AND (s.review_item_id IS NULL OR i.review_item_id IS NOT NULL)
          AND (p.concept_id IS NULL OR p.concept_id = q.concept_id)
          AND (p.stage_id IS NULL OR p.stage_id = COALESCE(i.source_stage_id, (
            SELECT (array_agg(sc.stage_id))[1] FROM content.stage_concepts sc
            WHERE sc.concept_id = q.concept_id HAVING count(*) = 1
          )))
      )
  `, [userId, reviewAttemptId]);
}

module.exports = { completeLearningPlans, completeReviewPlans };
