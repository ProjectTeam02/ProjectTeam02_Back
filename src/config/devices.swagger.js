// 기기(푸시 토큰) 등록·해제와 테스트 알림의 요청·응답 계약
const auth = [{ bearerAuth: [] }];
const error = description => ({ description, content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } });
const success = (description, name) => ({ description, content: { 'application/json': { schema: {
  type: 'object', required: ['success', 'data'], properties: { success: { type: 'boolean', example: true }, data: { $ref: `#/components/schemas/${name}` } },
} } } });
const deviceUuid = { type: 'string', minLength: 1, maxLength: 100, pattern: '^[A-Za-z0-9._:-]{1,100}$', description: '앱 설치마다 한 번 만들어 저장하는 식별자 (UUID 권장)' };
const testId = { type: 'string', format: 'uuid', description: '앱에서 요청마다 새로 만든 UUID v4. 알림을 탭하면 이번 요청과 대조한다.' };

module.exports = {
  schemas: {
    DeviceRegisterRequest: {
      type: 'object', additionalProperties: false, required: ['deviceUuid', 'platform', 'notificationPermission'],
      properties: {
        deviceUuid,
        platform: { type: 'string', enum: ['IOS', 'ANDROID'] },
        notificationPermission: { type: 'boolean', description: 'OS 알림 권한 허용 여부' },
        pushToken: { type: 'string', nullable: true, maxLength: 512, example: 'ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]', description: 'Expo 푸시 토큰. null이면 토큰 해제, 생략하면 기존 값 유지' },
        osVersion: { type: 'string', nullable: true, maxLength: 30 },
        appVersion: { type: 'string', nullable: true, maxLength: 30 },
        deviceModel: { type: 'string', nullable: true, maxLength: 100 },
      },
    },
    Device: {
      type: 'object', required: ['deviceId', 'deviceUuid', 'platform', 'notificationPermission', 'isActive', 'pushTokenRegistered', 'updatedAt'],
      properties: {
        deviceId: { type: 'string', format: 'uuid' }, deviceUuid: { type: 'string' },
        platform: { type: 'string', enum: ['IOS', 'ANDROID'] },
        notificationPermission: { type: 'boolean' }, isActive: { type: 'boolean' },
        pushTokenRegistered: { type: 'boolean', description: '푸시 토큰 등록 여부 (토큰 원문은 응답하지 않음)' },
        updatedAt: { type: 'string', format: 'date-time', nullable: true },
      },
    },
    DeviceTestPushRequest: {
      type: 'object', additionalProperties: false, required: ['deviceUuid', 'testId'],
      properties: { deviceUuid, testId },
    },
    DeviceTestPushResult: {
      type: 'object', required: ['accepted', 'testId'],
      properties: { accepted: { type: 'boolean', enum: [true], description: 'Expo가 발송 요청을 접수함. 실제 수신은 기기에서 확인한다.' }, testId },
    },
    DeviceRemoved: { type: 'object', required: ['deviceUuid', 'isActive'], properties: { deviceUuid: { type: 'string' }, isActive: { type: 'boolean', example: false } } },
  },
  paths: {
    '/api/v1/users/me/devices': { put: {
      tags: ['Notifications'], security: auth, summary: '기기·푸시 토큰 등록 또는 갱신',
      description: '앱 시작·로그인 때 호출합니다. 같은 deviceUuid가 있으면 갱신, 없으면 추가합니다. 다른 계정에 같은 푸시 토큰이 있으면 그쪽 토큰을 비우고 이 계정에 등록합니다. 학습 알림은 활성·알림 권한 허용·토큰 있는 기기로만 발송됩니다.',
      requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/DeviceRegisterRequest' } } } },
      responses: { 200: success('등록된 기기', 'Device'), 401: error('인증 필요'), 409: error('같은 기기 등록이 동시에 처리됨 (다시 시도)'), 422: error('요청 검증 실패'), 503: error('DB 연결 실패') },
    } },
    '/api/v1/users/me/devices/test-push': { post: {
      tags: ['Notifications'], security: auth, summary: '이 기기에 테스트 알림 보내기',
      description: '로그인한 계정에 등록된 활성 기기 한 대에 고정된 테스트 문구를 보냅니다. 알림 권한과 유효한 푸시 토큰이 필요합니다. 예약 알림 설정과 발송 이력에는 영향을 주지 않습니다.',
      requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/DeviceTestPushRequest' } } } },
      responses: {
        200: success('Expo 접수 확인', 'DeviceTestPushResult'), 401: error('인증 필요'),
        409: error('PUSH_DEVICE_NOT_READY 기기 등록·권한 재확인 필요'), 422: error('요청 검증 실패'),
        429: {
          ...error('RATE_LIMITED 테스트 요청 횟수 초과'),
          headers: { 'Retry-After': { schema: { type: 'integer', minimum: 1, maximum: 15 }, description: '다시 요청하기까지 남은 초' } },
        },
        503: error('PUSH_SEND_FAILED Expo 접수 실패 또는 SERVICE_UNAVAILABLE DB 연결 실패'),
      },
    } },
    '/api/v1/users/me/devices/{deviceUuid}': { delete: {
      tags: ['Notifications'], security: auth, summary: '기기 해제 (알림 받지 않음)',
      description: '로그아웃·알림 거부 때 호출합니다. 행을 지우지 않고 비활성화하며 푸시 토큰을 비웁니다. 없는 기기여도 200입니다. 로그아웃(POST /auth/logout)은 서버에서 모든 기기를 비활성화합니다.',
      parameters: [{ name: 'deviceUuid', in: 'path', required: true, schema: deviceUuid }],
      responses: { 200: success('해제 결과', 'DeviceRemoved'), 401: error('인증 필요'), 422: error('요청 검증 실패'), 503: error('DB 연결 실패') },
    } },
  },
};
