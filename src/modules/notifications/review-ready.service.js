/** 검수 요청 단위로 선점합니다. 매일 정해진 시간에 보내는 두 알림과 중복 기준이 다릅니다. */
const { AppDataSource } = require('../../config/database');
const { requireWrongOriginal } = require('../reviews/reviewItem.repository');
const { findPool } = require('../reviews/reviewReserve.repository');
const { reviewReadyMessage } = require('./reminder.message');

// 한 번에 한 건만 선점합니다. 다른 인스턴스나 이전 실행에서 이미 발송을 시작한 요청은 제외합니다.
const CLAIM = `
WITH candidate AS (
  SELECT request_id FROM tutor.ai_requests
  WHERE knowledge_scope #>> '{learnerReview,notificationStatus}' = 'PENDING'
    AND knowledge_scope #>> '{learnerReview,reviewDecision,decision}' = 'APPROVE'
    AND status = 'SUCCEEDED' AND request_type = 'QUESTION_GEN'
  ORDER BY request_id LIMIT 1 FOR UPDATE SKIP LOCKED
), claimed AS (
  UPDATE tutor.ai_requests j SET knowledge_scope =
    jsonb_set(j.knowledge_scope, '{learnerReview,notificationStatus}', '"CLAIMED"'::jsonb)
  FROM candidate c WHERE j.request_id = c.request_id
  RETURNING j.request_id AS "requestId", j.user_id AS "userId",
    j.knowledge_scope #>> '{learnerReview,conceptId}' AS "conceptId",
    j.knowledge_scope #>> '{learnerReview,originalQuestionId}' AS "originalQuestionId",
    j.knowledge_scope #>> '{learnerReview,reviewDecision,reviewedAt}' AS "reviewedAt"
)
SELECT * FROM claimed`;

const DEVICES = `
SELECT d.device_id AS "deviceId", d.push_token AS "pushToken", c.title
FROM account.user_devices d
JOIN account.users u ON u.user_id = d.user_id AND u.account_status = 'ACTIVE'
JOIN account.user_settings s ON s.user_id = d.user_id AND s.review_ready_enabled
JOIN content.concepts c ON c.concept_id = $2 AND c.status = 'PUBLISHED'
WHERE d.user_id = $1 AND d.is_active AND d.notification_permission AND d.push_token IS NOT NULL`;

const FINISH = `
UPDATE tutor.ai_requests SET knowledge_scope =
  jsonb_set(knowledge_scope, '{learnerReview,notificationStatus}', to_jsonb($2::text))
WHERE request_id = $1 AND knowledge_scope #>> '{learnerReview,notificationStatus}' = 'CLAIMED'`;

const DISABLE = `
UPDATE account.user_devices
SET is_active = false, push_token = NULL, push_token_updated_at = now(), updated_at = now()
WHERE device_id = $1 AND push_token = $2 AND user_id = $3 RETURNING device_id`;

module.exports = function reviewReadyService({ dataSource = AppDataSource, pushClient } = {}) {
  if (!pushClient) throw new Error('pushClient가 필요합니다.');
  async function send(job, now, counts) {
    // 서버 중단 후 오래된 알림이 쏟아지지 않도록 하루가 지난 건은 건너뜁니다.
    const reviewed = Date.parse(job.reviewedAt);
    if (!job.userId || !Number.isFinite(reviewed) || now.getTime() - reviewed > 86400000) return 'SKIPPED';
    let original;
    try {
      original = await requireWrongOriginal(dataSource.manager, job.userId, job.originalQuestionId);
    } catch (error) {
      if (error.statusCode === 404) return 'SKIPPED';
      throw error;
    }
    if (original.conceptId !== job.conceptId) return 'SKIPPED';
    // 앱과 같은 조건으로 공개 상태, 자료 버전, 소유자, 풀이 여부를 재검증합니다.
    const pool = await findPool(dataSource.manager, job.userId, original);
    if (!pool.some(row => row.generationRequestId === job.requestId && !row.completed)) return 'SKIPPED';
    const devices = await dataSource.query(DEVICES, [job.userId, job.conceptId]);
    if (!devices.length) return 'SKIPPED';
    const message = reviewReadyMessage(devices[0].title, job.originalQuestionId);
    const tickets = await pushClient.send(devices.map(device => ({ ...message, to: device.pushToken })));
    for (const [index, ticket] of tickets.entries()) {
      if (ticket?.details?.error !== 'DeviceNotRegistered') continue;
      const device = devices[index];
      const [, affected] = await dataSource.query(DISABLE, [device.deviceId, device.pushToken, job.userId]);
      counts.deactivated += affected;
    }
    // 접수 여부만 기록합니다. 기기 표시까지 보장하지 않습니다.
    return tickets.some(ticket => ticket?.status === 'ok') ? 'SENT' : 'FAILED';
  }

  return {
    async runOnce(now = new Date()) {
      const counts = { reserved: 0, sent: 0, skipped: 0, failed: 0, deactivated: 0 };
      while (counts.reserved < 20) {
        const [job] = await dataSource.query(CLAIM);
        if (!job) break;
        counts.reserved++;
        let status;
        try {
          status = await send(job, now, counts);
        } catch {
          // 푸시 요청의 도달 여부가 불확실한 경우 자동으로 재발송하지 않습니다.
          status = 'FAILED';
        }
        await dataSource.query(FINISH, [job.requestId, status]);
        counts[status.toLowerCase()]++;
      }
      return counts;
    },
  };
};
