/** 사용자·종류·날짜별로 선점한 알림만 해당 사용자의 활성 기기에 보낸다. */
const { AppDataSource } = require('../../config/database');
const { reserveReminders } = require('./reminder.repository');
const { reminderMessage } = require('./reminder.message');

const TARGET_DEVICES = `
SELECT device_id AS "deviceId", user_id AS "userId", push_token AS "pushToken"
FROM account.user_devices
WHERE user_id = ANY($1::uuid[]) AND is_active AND notification_permission AND push_token IS NOT NULL
ORDER BY user_id, device_id`;

const DEACTIVATE_DEVICES = `
UPDATE account.user_devices SET is_active = false, push_token = NULL, push_token_updated_at = now(), updated_at = now()
WHERE device_id = ANY($1::uuid[])`;

const FINISH_LOG = `
UPDATE account.notification_logs
SET status = $2::account.notification_status, device_count = $3, success_count = $4, error_code = $5, sent_at = now()
WHERE notification_log_id = $1`;

function buildMessage(device, reminder) {
  return { to: device.pushToken, ...reminderMessage(reminder) };
}

module.exports = function reminderService({ dataSource = AppDataSource, pushClient } = {}) {
  if (!pushClient) throw new Error('pushClient가 필요합니다.');
  const query = (sql, params) => dataSource.query(sql, params);

  return {
    /** now 기준으로 한 번 실행. 결과 요약을 돌려준다 (토큰은 포함하지 않음) */
    async runOnce(now = new Date()) {
      const reserved = await reserveReminders(dataSource, now);
      if (!reserved.length) return { reserved: 0, sent: 0, failed: 0, deactivated: 0 };

      const devices = await query(TARGET_DEVICES, [reserved.map(row => row.userId)]);
      const byUser = new Map(reserved.map(row => [row.userId, { reminder: row, logId: row.logId, deviceCount: 0, successCount: 0, errorCode: null }]));
      for (const device of devices) byUser.get(device.userId).deviceCount += 1;

      let tickets = [];
      let sendError = null;
      if (devices.length) {
        try {
          tickets = await pushClient.send(devices.map(device => buildMessage(device, byUser.get(device.userId).reminder)));
        } catch (error) {
          sendError = String(error?.code || 'SEND_ERROR').slice(0, 50);
        }
      }

      const unregistered = [];
      devices.forEach((device, index) => {
        const result = byUser.get(device.userId);
        const ticket = tickets[index];
        if (sendError) { result.errorCode = sendError; return; }
        if (ticket?.status === 'ok') { result.successCount += 1; return; }
        const code = String(ticket?.details?.error || 'EXPO_ERROR').slice(0, 50);
        result.errorCode ??= code;
        if (code === 'DeviceNotRegistered') unregistered.push(device.deviceId);
      });
      if (unregistered.length) await query(DEACTIVATE_DEVICES, [unregistered]);

      let sent = 0;
      let failed = 0;
      for (const result of byUser.values()) {
        const ok = result.successCount > 0;
        if (ok) sent += 1; else failed += 1;
        // 기기가 사이에 모두 해제된 경우도 FAILED로 남긴다 (같은 날 다시 보내지 않음)
        const errorCode = ok ? null : (result.errorCode || (result.deviceCount ? 'EXPO_ERROR' : 'NO_DEVICE'));
        await query(FINISH_LOG, [result.logId, ok ? 'SENT' : 'FAILED', result.deviceCount, result.successCount, errorCode]);
      }
      return { reserved: reserved.length, sent, failed, deactivated: unregistered.length };
    },
  };
};

module.exports.buildMessage = buildMessage;
