const { UserSetting, NotificationLog } = require('@leren/database');

// DB 패키지에 설정 컬럼과 발송 유형이 함께 반영된 버전부터 일정 알림을 노출한다.
// 구 패키지는 기존 응답을 유지한다. 새 엔티티를 배포하기 전에 DB 마이그레이션이 필요하다.
function supportsScheduleReminder(source) {
  const column = source.getRepository(UserSetting).metadata.findColumnWithPropertyName('scheduleReminderEnabled');
  const types = source.getRepository(NotificationLog).metadata.findColumnWithPropertyName('notificationType').enum;
  return column?.databaseName === 'schedule_reminder_enabled' && types.includes('SCHEDULE_REMINDER');
}

function supportsReviewReady(source) {
  const column = source.getRepository(UserSetting).metadata.findColumnWithPropertyName('reviewReadyEnabled');
  return column?.databaseName === 'review_ready_enabled';
}

async function saveNotificationSettings(manager, userId, patch) {
  const repo = manager.getRepository(UserSetting);
  await repo.upsert({ ...patch, userId }, ['userId']);
  return repo.findOneByOrFail({ userId });
}

module.exports = { saveNotificationSettings, supportsScheduleReminder, supportsReviewReady };
