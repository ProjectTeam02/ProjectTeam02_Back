/**
 * 달력 비즈니스 로직 파일
 * 백엔드 작업: 유스케이스 흐름과 정책을 조합
 * 주의: DB 접근은 Repository, 외부 통신은 Client 사용
 */
const { createHash } = require('node:crypto');
const { Topic, Stage, Concept, StageConcept } = require('@leren/database');
const { AppDataSource } = require('../../config/database');
const AppError = require('../../common/errors/AppError');
const request = require('./dto/scheduleRequest.dto');
const response = require('./dto/scheduleResponse.dto');
const repository = require('./schedule.repository');

async function resolveTopic(manager, values) {
  // study_plans에는 topic_id가 없으므로 Stage 또는 Concept가 있어야 주제를 보존할 수 있다.
  if (!values.stageId && !values.conceptId) {
    throw AppError.validation('Stage 또는 Concept 중 하나 이상을 선택해야 합니다. 주제만으로는 일정을 저장할 수 없습니다.', {
      reason: 'TOPIC_ONLY_NOT_SUPPORTED',
    });
  }
  const find = (entity, where) => manager.getRepository(entity).findOne({ where, lock: { mode: 'pessimistic_read' } });
  const stage = values.stageId ? await find(Stage, { stageId: values.stageId }) : null;
  const concept = values.conceptId ? await find(Concept, { conceptId: values.conceptId }) : null;
  if (values.stageId && !stage) throw AppError.validation('존재하지 않는 Stage입니다.');
  if (values.conceptId && !concept) throw AppError.validation('존재하지 않는 Concept입니다.');
  const topicId = values.topicId || stage?.topicId || concept?.topicId;
  const topic = topicId ? await find(Topic, { topicId }) : null;
  if (!topic) throw AppError.validation('존재하지 않는 학습 주제입니다.');
  if ((stage && stage.topicId !== topic.topicId) || (concept && concept.topicId !== topic.topicId)) {
    throw AppError.validation('선택한 Stage·Concept과 학습 주제가 일치하지 않습니다.');
  }
  if (stage && concept && !await find(StageConcept, { stageId: stage.stageId, conceptId: concept.conceptId })) {
    throw AppError.validation('선택한 Concept이 Stage에 연결되어 있지 않습니다.');
  }
  return topic;
}

module.exports = function service(dataSource = AppDataSource) {
  return {
    ...require('./calendar-read.service')(dataSource),
    async create(userId, input, idempotencyKey) {
      const values = request.parse(input);
      const createKey = request.creationKey(idempotencyKey);
      // 키 순서·기본 유형·목표 앞뒤 공백·생략된 선택 대상을 정규화한 뒤 최초 요청을 기록한다.
      const fingerprint = createKey && createHash('sha256').update(JSON.stringify([
        values.scheduledDate, values.topicId ?? null, values.stageId ?? null, values.conceptId ?? null,
        values.planType, values.goal,
      ])).digest('hex');
      return dataSource.transaction(async manager => {
        const schedules = repository(manager);
        if (createKey) {
          const previous = await schedules.lockAndFindCreation(userId, createKey);
          if (previous) {
            if (previous.deletedAt) throw AppError.conflict('이미 삭제한 일정입니다. 새 일정으로 등록해 주세요.');
            if (previous.createHash !== fingerprint) throw AppError.conflict('Idempotency-Key가 다른 일정 등록에 사용되었습니다.');
            // 재전송이 그 사이 이뤄진 수정과 완료 처리를 덮어쓰지 않도록 현재 상태를 돌려준다.
            return response(previous, await resolveTopic(manager, previous));
          }
        }
        const topic = await resolveTopic(manager, values);
        const plan = await schedules.create({
          createKey, createHash: fingerprint,
          userId, scheduledDate: values.scheduledDate, title: values.goal, planType: values.planType,
          stageId: values.stageId ?? null, conceptId: values.conceptId ?? null,
          status: 'PLANNED', completedAt: null, deletedAt: null,
        });
        return response(plan, topic);
      });
    },
    async update(userId, planId, input) {
      request.uuid(planId, 'planId');
      const values = request.parse(input, true);
      return dataSource.transaction(async manager => {
        const schedules = repository(manager);
        const plan = await schedules.findActive(userId, planId, true);
        if (!plan) throw AppError.notFound('일정을 찾을 수 없습니다.');
        // 다른 화면에서 이미 채점된 일정을 옮기면 새 날짜의 알림까지 완료 처리된다.
        const targetKeys = ['scheduledDate', 'planType', 'stageId', 'conceptId'];
        if (plan.status === 'DONE' && targetKeys.some(key => key in values && values[key] !== plan[key])) {
          throw AppError.conflict('이미 완료한 일정입니다. 다른 날짜나 학습 대상으로 새 일정을 등록해 주세요.');
        }
        const merged = {
          stageId: plan.stageId, conceptId: plan.conceptId, ...values,
        };
        const topic = await resolveTopic(manager, merged);
        const updates = {};
        for (const key of targetKeys) {
          if (Object.prototype.hasOwnProperty.call(values, key)) updates[key] = values[key];
        }
        if (Object.prototype.hasOwnProperty.call(values, 'goal')) updates.title = values.goal;
        // topicId asserts the selected target's topic; it is not silently written to a nonexistent column.
        if (Object.keys(updates).length) await schedules.updateActive(userId, planId, updates);
        const updated = await schedules.findActive(userId, planId);
        return response(updated, topic);
      });
    },
    async remove(userId, planId) {
      request.uuid(planId, 'planId');
      return dataSource.transaction(async manager => {
        const schedules = repository(manager);
        const plan = await schedules.findActive(userId, planId, true);
        if (!plan) throw AppError.notFound('일정을 찾을 수 없습니다.');
        const deletedAt = new Date();
        await schedules.updateActive(userId, planId, { deletedAt });
        return { planId: plan.planId, deleted: true, deletedAt };
      });
    },
  };
};
