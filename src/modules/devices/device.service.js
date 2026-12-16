/**
 * 기기(푸시 토큰) 비즈니스 로직 파일
 * 백엔드 작업: 기기 등록·갱신·비활성화 (account.user_devices), 등록된 기기 한 대의 푸시 수신 테스트
 * 주의: 행은 지우지 않고 비활성화한다 (is_active = false, push_token = null)
 *       push_token은 전체 사용자에서 UNIQUE라, 한 휴대폰에서 계정을 바꿔 로그인하면 이전 행의 토큰을 같은 트랜잭션에서 비운다
 */
const { UserDevice } = require('@leren/database');
const { Not } = require('typeorm');
const { AppDataSource } = require('../../config/database');
const AppError = require('../../common/errors/AppError');
const { createPushClient } = require('../notifications/push.client');
const { isExpoPushToken } = require('./dto/deviceRequest.dto');
const response = require('./dto/deviceResponse.dto');

const isUniqueViolation = error => error?.code === '23505' || error?.driverError?.code === '23505';
const OPTIONAL_TEXT = ['osVersion', 'appVersion', 'deviceModel'];

/** 그 사용자의 기기를 모두 비활성화 (로그아웃 등). manager를 넘기면 같은 트랜잭션에서 실행 */
async function deactivateAll(userId, manager) {
  await manager.getRepository(UserDevice).update(
    { userId, isActive: true },
    { isActive: false, pushToken: null, pushTokenUpdatedAt: new Date() },
  );
}

// 타인의 기기 존재 여부나 Expo의 원본 응답이 사용자에게 노출되지 않도록 사유를 묶는다.
const deviceNotReady = () => new AppError('이 기기의 알림 권한과 등록 상태를 다시 확인해 주세요.', 409, 'PUSH_DEVICE_NOT_READY');
const sendFailed = () => new AppError('테스트 알림 접수를 확인할 수 없어요. 잠시 후 다시 시도해 주세요.', 503, 'PUSH_SEND_FAILED');

module.exports = function service(dataSource = AppDataSource, { pushClient = createPushClient() } = {}) {
  return {
    async register(userId, input) {
      try {
        return await dataSource.transaction(async manager => {
          const repo = manager.getRepository(UserDevice);
          const now = new Date();
          let device = await repo.findOne({ where: { userId, deviceUuid: input.deviceUuid }, lock: { mode: 'pessimistic_write' } });
          if (input.pushToken) {
            // 같은 토큰을 가진 다른 행(다른 계정·다른 설치)의 토큰을 먼저 비운다
            const others = await repo.find({ where: { pushToken: input.pushToken, ...(device ? { deviceId: Not(device.deviceId) } : {}) } });
            for (const other of others) {
              await repo.update({ deviceId: other.deviceId }, { pushToken: null, pushTokenUpdatedAt: now });
            }
          }
          if (!device) device = repo.create({ userId, deviceUuid: input.deviceUuid });
          device.platform = input.platform;
          device.notificationPermission = input.notificationPermission;
          device.permissionCheckedAt = now;
          device.isActive = true;
          device.lastSeenAt = now;
          if (input.pushToken !== undefined && input.pushToken !== device.pushToken) {
            device.pushToken = input.pushToken;
            device.pushTokenUpdatedAt = now;
          }
          for (const key of OPTIONAL_TEXT) if (input[key] !== undefined) device[key] = input[key];
          return response.device(await repo.save(device));
        });
      } catch (error) {
        if (isUniqueViolation(error)) throw AppError.conflict('같은 기기 등록이 동시에 처리되었습니다. 다시 시도해 주세요.');
        throw error;
      }
    },
    // 예약 발송의 선점·횟수·기록과 분리한다. 외부 호출 동안 DB 잠금을 잡지 않는다.
    async sendTestPush(userId, { deviceUuid, testId }) {
      if (!userId) throw AppError.unauthorized();
      const repo = dataSource.getRepository(UserDevice);
      const where = { userId, deviceUuid, isActive: true, notificationPermission: true };
      const device = await repo.findOne({ where, select: { pushToken: true } });
      const token = device?.pushToken;
      if (!isExpoPushToken(token)) throw deviceNotReady();

      let ticket;
      try {
        [ticket] = await pushClient.send([{
          to: token,
          title: '테스트 알림이 도착했어요!',
          body: '이 알림을 눌러 수신을 확인해 주세요.',
          data: { type: 'TEST_PUSH', testId },
          sound: 'default', channelId: 'default',
          // 오프라인이었다가 한참 뒤에 연결된 기기에 오래된 테스트를 보내지 않는다.
          ttl: 60,
        }]);
      } catch {
        // 타임아웃도 접수 여부가 불명확하므로 자동으로 다시 보내지 않는다.
        throw sendFailed();
      }
      if (ticket?.status === 'error' && ticket.details?.error === 'DeviceNotRegistered') {
        // 발송 중 토큰이 갱신됐다면 새 등록을 비활성화하지 않는다.
        await repo.update({ ...where, pushToken: token }, {
          isActive: false, pushToken: null, pushTokenUpdatedAt: new Date(),
        });
        throw deviceNotReady();
      }
      if (ticket?.status !== 'ok') throw sendFailed();
      // Expo 접수만 확인됐다. 실제 수신은 앱에서 알림 탭 또는 사용자 확인으로 판정한다.
      return { accepted: true, testId };
    },
    async deactivate(userId, deviceUuid) {
      await dataSource.getRepository(UserDevice).update(
        { userId, deviceUuid },
        { isActive: false, pushToken: null, pushTokenUpdatedAt: new Date() },
      );
      return response.removed(deviceUuid);
    },
  };
};

module.exports.deactivateAll = deactivateAll;
