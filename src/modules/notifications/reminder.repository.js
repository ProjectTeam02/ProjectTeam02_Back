/**
 * 오늘의 미완료 일정과 학습 이력으로 수신자를 고르고 발송 기록을 선점한다.
 * 달력 날짜와 오전 9시는 한국 기준, 학습 시작 시각과 해당 발송일은 기존 사용자 시간대 기준이다.
 */
const { supportsScheduleReminder } = require('./notification-settings.repository');

async function reserveReminders(source, now) {
  // 컬럼 추가 전 배포본은 해당 컬럼을 참조하지 않는다. 두 표현식 모두 서버 상수다.
  const schedule = supportsScheduleReminder(source) ? 's.schedule_reminder_enabled' : 'FALSE';
  return source.query(`
WITH clock AS (
  SELECT $1::timestamptz AS instant, ($1::timestamptz AT TIME ZONE 'Asia/Seoul')::date AS today
), settings AS (
  SELECT s.user_id, c.today, c.instant,
         c.instant AT TIME ZONE tz.name AS local_now,
         (c.today + TIME '09:00') AT TIME ZONE 'Asia/Seoul' AS morning,
         ${schedule} AS schedule_on,
         CASE WHEN s.reminder_enabled THEN date_trunc('minute', s.reminder_time::interval)::time END AS start_at,
         tz.name AS zone
  FROM account.user_settings s
  JOIN account.users u ON u.user_id = s.user_id AND u.account_status = 'ACTIVE'
  JOIN pg_timezone_names tz ON tz.name = s.timezone
  CROSS JOIN clock c
  WHERE (s.reminder_enabled AND s.reminder_time IS NOT NULL) OR ${schedule}
), due AS (
  SELECT s.*, COALESCE(s.start_at = date_trunc('minute', s.local_now)::time, false) AS start_due,
    -- 오전 9시를 사용자 시계로 바꿔 양쪽 120분(자정을 넘는 경우 포함)을 비교한다.
    abs(extract(epoch FROM (s.start_at - (s.morning AT TIME ZONE s.zone)::time))) AS gap
  FROM settings s
  WHERE (s.start_at = date_trunc('minute', s.local_now)::time
       OR (s.schedule_on AND date_trunc('minute', s.instant) = s.morning))
    AND EXISTS (
      SELECT 1 FROM account.user_devices d
      WHERE d.user_id = s.user_id AND d.is_active AND d.notification_permission AND d.push_token IS NOT NULL
    )
    -- 안내 직후 시작 시각을 바꾸거나 시작 직후 일정 안내를 켜도 2시간 안에 다시 보내지 않는다.
    AND NOT EXISTS (
      SELECT 1 FROM account.notification_logs l
      WHERE l.user_id = s.user_id AND l.status IN ('PENDING', 'SENT')
        AND l.notification_type::text IN ('LEARNING_REMINDER', 'SCHEDULE_REMINDER')
        AND l.created_at >= date_trunc('minute', s.instant) - interval '2 hours'
        AND l.created_at < date_trunc('minute', s.instant) + interval '1 minute'
    )
), targets AS (
  SELECT d.user_id, d.today,
         CASE WHEN d.start_due THEN d.local_now::date ELSE d.today END AS target_date,
         CASE WHEN d.start_due THEN 'LEARNING_REMINDER' ELSE 'SCHEDULE_REMINDER' END AS kind,
         p.plan_type, p.remaining, p.stage_id, p.concept_id,
         d.schedule_on AND least(d.gap, 86400 - d.gap) <= 7200 AS combined
  FROM due d
  LEFT JOIN LATERAL (
    SELECT plan_type, stage_id, concept_id, count(*) OVER ()::int AS remaining
    FROM review.study_plans
    WHERE user_id = d.user_id AND scheduled_date = d.today AND status = 'PLANNED' AND deleted_at IS NULL
    ORDER BY created_at, plan_id LIMIT 1
  ) p ON true
  WHERE CASE WHEN d.start_due THEN
    -- 일정이 있으면 남은 목표만 기준으로, 일정이 없으면 오늘 학습·복습을 마쳤는지로 판단한다.
    p.remaining IS NOT NULL OR (
      NOT EXISTS (SELECT 1 FROM review.study_plans WHERE user_id = d.user_id
                  AND scheduled_date = d.today AND status = 'DONE' AND deleted_at IS NULL)
      AND NOT EXISTS (SELECT 1 FROM learning.learning_attempts WHERE user_id = d.user_id AND status = 'PASSED'
                      AND ended_at >= (d.today::timestamp AT TIME ZONE 'Asia/Seoul')
                      AND ended_at < ((d.today + 1)::timestamp AT TIME ZONE 'Asia/Seoul'))
      AND NOT EXISTS (SELECT 1 FROM review.review_attempts WHERE user_id = d.user_id AND status = 'COMPLETED'
                      AND completed_at >= (d.today::timestamp AT TIME ZONE 'Asia/Seoul')
                      AND completed_at < ((d.today + 1)::timestamp AT TIME ZONE 'Asia/Seoul'))
    )
  ELSE p.remaining IS NOT NULL AND (d.gap IS NULL OR least(d.gap, 86400 - d.gap) > 7200)
  END
), reserved AS (
  INSERT INTO account.notification_logs (user_id, notification_type, target_date, created_at)
  SELECT user_id, kind::account.notification_type, target_date, $1::timestamptz FROM targets
  ON CONFLICT ON CONSTRAINT uq_notification_logs_user_type_date DO NOTHING
  RETURNING notification_log_id, user_id, notification_type
)
SELECT r.notification_log_id AS "logId", r.user_id AS "userId", r.notification_type AS "type",
       to_char(t.today, 'YYYY-MM-DD') AS "scheduledDate", t.combined, t.remaining, t.plan_type AS "planType",
       st.title AS "stageTitle", co.title AS "conceptTitle"
FROM reserved r JOIN targets t ON t.user_id = r.user_id
LEFT JOIN content.stages st ON st.stage_id = t.stage_id AND st.status = 'PUBLISHED'
LEFT JOIN content.concepts co ON co.concept_id = t.concept_id AND co.status = 'PUBLISHED'`, [now.toISOString()]);
}

module.exports = { reserveReminders };
