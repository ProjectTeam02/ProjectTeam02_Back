const { UserEquippedCostume } = require('@leren/database');

function findEquippedCostume(manager, userId, withCostume = false) {
  return manager.getRepository(UserEquippedCostume).findOne({
    where: { userId },
    relations: { costume: withCostume },
  });
}

// 호출자가 사용자 행을 잠근 트랜잭션에서 슬롯을 갱신한다.
async function equipCostume(manager, userId, category, itemId) {
  const equipment = manager.getRepository(UserEquippedCostume);
  const current = await equipment.findOneBy({ userId, category });
  if (current?.itemId !== itemId) {
    await equipment.upsert({ userId, category, itemId, equippedAt: new Date() }, ['userId', 'category']);
  }
}

module.exports = { findEquippedCostume, equipCostume };
