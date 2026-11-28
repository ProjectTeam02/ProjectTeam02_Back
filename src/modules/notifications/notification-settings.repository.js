const { UserSetting } = require('@leren/database');

async function saveNotificationSettings(manager, userId, patch) {
  const repo = manager.getRepository(UserSetting);
  await repo.upsert({ ...patch, userId }, ['userId']);
  return repo.findOneByOrFail({ userId });
}

module.exports = saveNotificationSettings;
