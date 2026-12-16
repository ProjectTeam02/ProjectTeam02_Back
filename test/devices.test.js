const assert = require('node:assert/strict');
const test = require('node:test');
const crypto = require('node:crypto');
const { User, UserSession, UserDevice } = require('@leren/database');
const app = require('../src/app');
const env = require('../src/config/env');
const { AppDataSource } = require('../src/config/database');
const { issueAccessToken } = require('../src/common/utils/token.util');
const request = require('../src/modules/devices/dto/deviceRequest.dto');
const listenTestServer = require('./helpers/listen-test-server');

// 기기 등록·해제, 로그아웃 시 비활성화와 로그인한 계정의 테스트 푸시를 검증한다.
let ids;
const TOKEN = 'ExponentPushToken[abcDEF123_-xyz]';
const originalSecret = env.jwtAccessSecret;
let server;
let base;
let tables;

function matches(row, where) {
  return Object.entries(where).every(([key, value]) => {
    if (value?._type === 'not') return row[key] !== value._value;
    if (value?.type === 'isNull') return row[key] == null;
    if (value?.type === 'moreThan') return row[key] > value.value;
    return row[key] === value;
  });
}

function repository(entity) {
  const rows = () => tables.get(entity);
  return {
    findOne: async ({ where }) => structuredClone(rows().find(row => matches(row, where)) ?? null),
    find: async ({ where }) => rows().filter(row => matches(row, where)).map(row => structuredClone(row)),
    create: data => ({ deviceId: crypto.randomUUID(), isActive: true, notificationPermission: false, pushToken: null, ...data }),
    save: async row => {
      const saved = { ...row, updatedAt: new Date('2026-11-15T00:00:00Z') };
      // DB UNIQUE(push_token)를 흉내 낸다
      if (saved.pushToken && rows().some(item => item.deviceId !== saved.deviceId && item.pushToken === saved.pushToken)) {
        throw Object.assign(new Error('duplicate push_token'), { code: '23505' });
      }
      const index = rows().findIndex(item => item.deviceId === saved.deviceId);
      if (index >= 0) rows()[index] = structuredClone(saved); else rows().push(structuredClone(saved));
      return saved;
    },
    update: async (where, values) => {
      let affected = 0;
      for (const row of rows()) if (matches(row, where)) { Object.assign(row, values); affected += 1; }
      return { affected };
    },
  };
}

test.beforeEach(async () => {
  env.jwtAccessSecret = 'devices-test-secret';
  // 발송 간격을 계정별로 제한하므로 각 시나리오마다 새 세션과 계정을 쓴다.
  ids = Object.fromEntries(['user', 'other', 'session', 'otherSession'].map(name => [name, crypto.randomUUID()]));
  tables = new Map([
    [User, [{ userId: ids.user }, { userId: ids.other }]],
    [UserSession, [ids.user, ids.other].map((userId, index) => ({ userId, sessionId: index ? ids.otherSession : ids.session, revokedAt: null, expiresAt: new Date(Date.now() + 60000) }))],
    [UserDevice, []],
  ]);
  const getRepository = entity => {
    assert.ok(tables.has(entity), 'device and logout APIs use the device, user, and session fixtures');
    return repository(entity);
  };
  test.mock.method(AppDataSource.manager, 'getRepository', getRepository);
  test.mock.method(AppDataSource, 'getRepository', getRepository);
  test.mock.method(AppDataSource, 'transaction', async callback => {
    const before = new Map([...tables].map(([key, rows]) => [key, structuredClone(rows)]));
    try { return await callback({ getRepository }); } catch (error) { tables = before; throw error; }
  });
  server = await listenTestServer(app);
  base = `http://127.0.0.1:${server.address().port}`;
});
test.afterEach(async () => {
  await new Promise(resolve => server.close(resolve));
  test.mock.restoreAll();
  env.jwtAccessSecret = originalSecret;
});

async function call(method, path, body, userId = ids.user) {
  const token = issueAccessToken({ userId }, userId === ids.user ? ids.session : ids.otherSession);
  const response = await fetch(`${base}/api/v1${path}`, {
    method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, body: await response.json(), retryAfter: response.headers.get('Retry-After') };
}
const register = (body, userId) => call('PUT', '/users/me/devices', body, userId);
const valid = { deviceUuid: 'install-1', platform: 'ANDROID', notificationPermission: true, pushToken: TOKEN, appVersion: '1.0.0' };
const devices = () => tables.get(UserDevice);

test('요청 DTO: 필수값·형식·길이·추가 필드 검사', () => {
  const ok = request.parseRegister({ body: valid, query: {} }).body;
  assert.deepEqual(ok, { deviceUuid: 'install-1', platform: 'ANDROID', notificationPermission: true, pushToken: TOKEN, appVersion: '1.0.0' });
  assert.deepEqual(request.parseRegister({ body: { ...valid, pushToken: null }, query: {} }).body.pushToken, null);
  assert.equal('pushToken' in request.parseRegister({ body: { deviceUuid: 'a', platform: 'IOS', notificationPermission: false }, query: {} }).body, false);
  for (const body of [
    { ...valid, deviceUuid: undefined }, { ...valid, deviceUuid: 'has space' }, { ...valid, deviceUuid: 'x'.repeat(101) },
    { ...valid, platform: 'android' }, { ...valid, platform: 'WEB' }, { ...valid, notificationPermission: 'true' },
    { ...valid, pushToken: 'fcm-raw-token' }, { ...valid, pushToken: `ExponentPushToken[${'a'.repeat(520)}]` },
    { ...valid, osVersion: 'x'.repeat(31) }, { ...valid, deviceModel: 'x'.repeat(101) }, { ...valid, userId: ids.other },
  ]) assert.throws(() => request.parseRegister({ body, query: {} }), { statusCode: 422 }, JSON.stringify(body));
  assert.throws(() => request.parseRegister({ body: valid, query: { a: '1' } }), { statusCode: 422 });
  assert.throws(() => request.parseRemove({ params: { deviceUuid: 'bad uuid' }, query: {}, body: {} }), { statusCode: 422 });
});

test('등록: 새 기기 추가, 같은 deviceUuid는 갱신하고 응답에 토큰 원문이 없다', async () => {
  const created = await register(valid);
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.deepEqual(Object.keys(created.body.data).sort(), ['deviceId', 'deviceUuid', 'isActive', 'notificationPermission', 'platform', 'pushTokenRegistered', 'updatedAt']);
  assert.equal(created.body.data.pushTokenRegistered, true);
  assert.equal(JSON.stringify(created.body).includes(TOKEN), false);
  const updated = await register({ deviceUuid: 'install-1', platform: 'ANDROID', notificationPermission: false, osVersion: '15' });
  assert.equal(updated.body.data.deviceId, created.body.data.deviceId);
  assert.equal(devices().length, 1);
  assert.equal(devices()[0].pushToken, TOKEN, '생략한 pushToken은 유지');
  assert.equal(devices()[0].appVersion, '1.0.0', '생략한 선택 필드는 유지');
  assert.equal(devices()[0].osVersion, '15');
  assert.equal(devices()[0].notificationPermission, false);
  assert.ok(devices()[0].lastSeenAt && devices()[0].permissionCheckedAt);
});

test('다른 계정에 같은 토큰이 있으면 그쪽 토큰을 비우고 이 계정에 등록한다', async () => {
  await register(valid, ids.other);
  const result = await register({ ...valid, deviceUuid: 'install-1' });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const otherRow = devices().find(row => row.userId === ids.other);
  const mine = devices().find(row => row.userId === ids.user);
  assert.equal(otherRow.pushToken, null);
  assert.equal(mine.pushToken, TOKEN);
});

test('해제: 비활성화하고 토큰을 비우며, 없는 기기도 200이고 다른 사용자 기기는 그대로다', async () => {
  await register(valid);
  await register({ ...valid, pushToken: 'ExponentPushToken[other]' }, ids.other);
  const removed = await call('DELETE', '/users/me/devices/install-1');
  assert.equal(removed.status, 200);
  assert.deepEqual(removed.body.data, { deviceUuid: 'install-1', isActive: false });
  const mine = devices().find(row => row.userId === ids.user);
  assert.equal(mine.isActive, false);
  assert.equal(mine.pushToken, null);
  assert.equal(devices().find(row => row.userId === ids.other).isActive, true);
  assert.equal((await call('DELETE', '/users/me/devices/unknown-device')).status, 200);
  assert.equal((await call('DELETE', '/users/me/devices/install-1?x=1')).status, 422);
});

test('로그아웃하면 그 사용자의 기기가 모두 비활성화된다', async () => {
  await register(valid);
  await register({ ...valid, deviceUuid: 'install-2', pushToken: 'ExponentPushToken[second]' });
  await register({ ...valid, pushToken: 'ExponentPushToken[other]' }, ids.other);
  const logout = await call('POST', '/auth/logout');
  assert.equal(logout.status, 200, JSON.stringify(logout.body));
  for (const row of devices().filter(item => item.userId === ids.user)) {
    assert.equal(row.isActive, false);
    assert.equal(row.pushToken, null);
  }
  assert.equal(devices().find(row => row.userId === ids.other).isActive, true);
  assert.ok(tables.get(UserSession).find(row => row.userId === ids.user).revokedAt);
});

test('인증 필수, Swagger에 두 경로가 있다', async () => {
  assert.equal((await fetch(`${base}/api/v1/users/me/devices`, { method: 'PUT' })).status, 401);
  const spec = await (await fetch(`${base}/api-docs.json`)).json();
  assert.ok(spec.paths['/api/v1/users/me/devices'].put);
  assert.ok(spec.paths['/api/v1/users/me/devices/{deviceUuid}'].delete);
  assert.deepEqual(spec.components.schemas.DeviceRegisterRequest.required, ['deviceUuid', 'platform', 'notificationPermission']);
});

test.describe('이 기기에 테스트 알림 보내기', () => {
  const path = '/users/me/devices/test-push';
  const payload = () => ({ deviceUuid: valid.deviceUuid, testId: crypto.randomUUID() });
  const send = (body = payload(), userId) => call('POST', path, body, userId);
  let sent;
  let expo;

  test.beforeEach(() => {
    // 로컬 Express 요청만 통과시키고 Expo를 포함한 모든 외부 발송은 가짜 응답으로 대체한다.
    const localFetch = globalThis.fetch;
    sent = [];
    expo = () => Response.json({ data: [{ status: 'ok', id: 'ticket' }] });
    test.mock.method(globalThis, 'fetch', async (url, options) => {
      if (url.startsWith(base + '/')) return localFetch(url, options);
      sent.push(JSON.parse(options.body));
      return expo();
    });
  });

  test('인증과 UUID v4가 필요하고 다른 수신자·문구·추가 필드·쿼리를 허용하지 않는다', async () => {
    const spec = await (await fetch(base + '/api-docs.json')).json();
    assert.ok(spec.paths['/api/v1' + path].post);
    assert.deepEqual(spec.components.schemas.DeviceTestPushRequest.required, ['deviceUuid', 'testId']);
    assert.equal((await fetch(base + '/api/v1' + path, { method: 'POST' })).status, 401);
    await register(valid);
    for (const extra of [
      { deviceUuid: undefined }, { deviceUuid: 'has space' }, { deviceUuid: 'x'.repeat(101) },
      { testId: undefined }, { testId: 'bad' }, { testId: '09876543-2100-1000-a000-0123456789ab' },
      { testId: ' ' + crypto.randomUUID() }, { pushToken: TOKEN }, { userId: ids.other },
      { title: '외부 제목' }, { body: '외부 문구' }, { to: TOKEN }, { data: { type: 'LEARNING_REMINDER' } },
    ]) {
      const result = await send({ ...payload(), ...extra });
      assert.equal(result.status, 422);
      assert.equal(result.body.code, 'VALIDATION_ERROR');
    }
    assert.equal((await call('POST', path + '?other=1', payload())).status, 422);
    assert.equal(sent.length, 0);
    assert.equal((await send()).status, 200, '검증 실패로 정상 요청의 기회를 소비하지 않는다');
  });

  test('현재 계정의 지정한 한 기기로만 고정 문구를 보내고 접수 결과만 반환한다', async () => {
    const otherToken = 'ExpoPushToken[other]';
    await register({ ...valid, pushToken: otherToken }, ids.other);
    await register({ ...valid, deviceUuid: 'install-2', pushToken: 'ExpoPushToken[second]' });
    await register(valid);
    const input = payload();
    const result = await send(input);
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, { success: true, data: { accepted: true, testId: input.testId } });
    assert.deepEqual(sent, [[{
      to: TOKEN, title: '테스트 알림이 도착했어요!', body: '이 알림을 눌러 수신을 확인해 주세요.',
      channelId: 'default', sound: 'default', ttl: 60, data: { type: 'TEST_PUSH', testId: input.testId },
    }]]);
    const blocked = await send({ ...payload(), deviceUuid: 'install-2' });
    assert.equal(blocked.status, 429);
    assert.equal(blocked.body.code, 'RATE_LIMITED');
    assert.ok(Number(blocked.retryAfter) > 0 && Number(blocked.retryAfter) <= 15);
    assert.equal(sent.length, 1);
    assert.equal((await send(payload(), ids.other)).status, 200, '다른 계정의 요청은 별도로 제한한다');
    assert.deepEqual(sent[1].map(message => message.to), [otherToken]);
  });

  for (const [reason, changes] of [
    ['다른 계정 소유', null], ['비활성화', { isActive: false }],
    ['권한 거부', { notificationPermission: false }], ['토큰 미등록', { pushToken: null }],
    ['잘못된 토큰이 저장된', { pushToken: 'bad' }],
  ]) {
    test(reason + ' 기기는 발송하지 않고 동일한 오류를 반환한다', async () => {
      await register(valid, changes ? ids.user : ids.other);
      if (changes) Object.assign(devices()[0], changes);
      const result = await send();
      assert.equal(result.status, 409);
      assert.equal(result.body.code, 'PUSH_DEVICE_NOT_READY');
      assert.equal(sent.length, 0);
    });
  }

  for (const [reason, reply] of [
    ['시간 초과', () => { throw new DOMException(TOKEN, 'TimeoutError'); }],
    ['응답 누락', () => Response.json({ data: [] })],
    ['발송 거절', () => Response.json({ data: [{ status: 'error', message: TOKEN, details: { error: 'InvalidCredentials' } }] })],
  ]) {
    test('Expo ' + reason + ' 시 접수로 처리하지 않고 토큰을 유지한다', async () => {
      await register(valid);
      expo = reply;
      const result = await send();
      assert.equal(result.status, 503);
      assert.equal(result.body.code, 'PUSH_SEND_FAILED');
      assert.equal(JSON.stringify(result.body).includes(TOKEN), false);
      assert.equal(sent.length, 1);
      assert.equal(devices()[0].pushToken, TOKEN);
      assert.equal(devices()[0].isActive, true);
    });
  }

  test('기기 조회 중 DB 연결 오류를 발송 오류와 구분한다', async () => {
    test.mock.method(AppDataSource, 'getRepository', entity => {
      if (entity === UserDevice) throw Object.assign(new Error(), { code: 'ECONNREFUSED' });
      return repository(entity);
    });
    const result = await send();
    assert.equal(result.status, 503);
    assert.equal(result.body.code, 'SERVICE_UNAVAILABLE');
    assert.equal(sent.length, 0);
  });

  for (const renewed of [false, true]) {
    test('DeviceNotRegistered 응답 시 ' + (renewed ? '갱신된 토큰을 보호한다' : '해당 토큰만 비활성화한다'), async () => {
      await register(valid);
      const nextToken = 'ExpoPushToken[renewed]';
      expo = () => {
        // 발송과 Expo 응답 사이에 기기 토큰이 바뀌어도 새 토큰은 유효하다.
        if (renewed) devices()[0].pushToken = nextToken;
        return Response.json({ data: [{ status: 'error', details: { error: 'DeviceNotRegistered' } }] });
      };
      const result = await send();
      assert.equal(result.status, 409);
      assert.equal(result.body.code, 'PUSH_DEVICE_NOT_READY');
      assert.equal(sent[0][0].to, TOKEN);
      assert.equal(devices()[0].pushToken, renewed ? nextToken : null);
      assert.equal(devices()[0].isActive, renewed);
    });
  }
});
