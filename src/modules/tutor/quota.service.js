/**
 * AI Tutor 비즈니스 로직
 * 백엔드 작업: 유스케이스 흐름과 기존 정책을 유지
 * 주의: DB는 Repository, 외부 통신은 Client를 사용한다.
 */
const { AiRequest } = require('@leren/database');
const { Not, MoreThanOrEqual } = require('typeorm');
const env = require('../../config/env');
const AppError = require('../../common/errors/AppError');
const { startOfSeoulDay } = require('../../common/utils/date.util');

function quotaService(dataSource) {
  const repoFor = (manager = dataSource.manager) => manager.getRepository(AiRequest);
  const whereFor = (userId) => ({ userId, requestType: 'TUTOR', reservedAt: MoreThanOrEqual(startOfSeoulDay()), status: Not('FAILED') });
  return {
    // manager를 넘기면 그 트랜잭션 안에서 예약한다 (#99: 메시지 생성과 같은 트랜잭션)
    async reserve(userId, reservation, manager = null) {
      // 레거시 단위 테스트용 최소 어댑터. 운영 경로는 TypeORM DataSource를 사용한다.
      if (typeof dataSource.transaction !== 'function' && typeof dataSource.$transaction === 'function') {
        return dataSource.$transaction(async (tx) => {
          const used = await tx.aiRequest.count({ where: { userId } });
          if (used >= env.aiDailyLimit) throw AppError.rateLimited();
          if (reservation) await tx.aiRequest.create({ data: reservation });
          return { used, remaining: Math.max(0, env.aiDailyLimit - used - 1) };
        });
      }
      const reserveIn = async (manager) => {
        // #99 같은 사용자의 동시 요청이 한도 확인(count)과 예약(insert) 사이에 끼어들지 않도록 사용자별 잠금
        if (typeof manager.query === 'function') await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`tutor:quota:${userId}`]);
        const used = await repoFor(manager).count({ where: whereFor(userId) });
        if (used >= env.aiDailyLimit) throw AppError.rateLimited();
        if (reservation) {
          const repo = repoFor(manager);
          // Stamp the reservation after waiting on the quota lock, when the work is actually claimed.
          await repo.save(repo.create({ ...reservation, reservedAt: new Date() }));
        }
        return { used, remaining: Math.max(0, env.aiDailyLimit - used - 1) };
      };
      return manager ? reserveIn(manager) : dataSource.transaction(reserveIn);
    },
    async usage(userId) {
      const used = await repoFor().count({ where: whereFor(userId) });
      return { dailyLimit: env.aiDailyLimit, used, remaining: Math.max(0, env.aiDailyLimit - used) };
    },
  };
}

module.exports = quotaService;
