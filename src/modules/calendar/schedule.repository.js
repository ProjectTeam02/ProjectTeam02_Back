/**
 * 달력 PostgreSQL 접근 계층 파일
 * 백엔드 작업: 조회·저장 로직과 쿼리를 관리
 * 같은 사용자·생성 키가 동시에 도착하면 선행 트랜잭션이 끝난 후 결과를 조회한다.
 */
const { StudyPlan } = require('@leren/database');
const { IsNull } = require('typeorm');

module.exports = function repository(manager) {
  const repo = manager.getRepository(StudyPlan);
  const activeWhere = (userId, planId) => ({ userId, planId, deletedAt: IsNull() });
  return {
    async lockAndFindCreation(userId, createKey) {
      // 아직 일정 행이 없는 첫 요청도 직렬화한다. 해시는 잠금에만 쓰고 실제 두 값으로 결과를 찾는다.
      await manager.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `calendar:create:${userId.toLowerCase()}:${createKey}`,
      ]);
      // 소프트 삭제된 일정을 과거 요청으로 되살리지 않도록 deletedAt 조건을 걸지 않는다.
      return repo.findOne({ where: { userId, createKey }, lock: { mode: 'pessimistic_read' } });
    },
    findActive: (userId, planId, lock = false) => repo.findOne({
      where: activeWhere(userId, planId), ...(lock ? { lock: { mode: 'pessimistic_write' } } : {}),
    }),
    create: data => repo.save(repo.create(data)),
    updateActive: (userId, planId, values) => repo.update(activeWhere(userId, planId), values),
  };
};
