const assert = require('node:assert/strict');
const test = require('node:test');
const { randomBytes, randomUUID } = require('node:crypto');
const path = require('node:path');

// E-2 학습 알림 대상 선정·중복 방지를 실제 PostgreSQL로 확인 (시간대 계산·UNIQUE·스키마 이름 SQL)
const config = process.env.LEREN_EXTENDED_API_PG_TEST_CONFIG;

test('학습 알림은 사용자 시간대의 설정 시각에 하루 한 번만 발송된다', { skip: !config, timeout: 120000 }, async t => {
  const options = JSON.parse(config);
  const { AppDataSource: db, User, UserSetting, UserDevice, NotificationLog } = require('@leren/database');
  const reminderService = require('../../src/modules/notifications/reminder.service');
  const previous = { ...db.options };
  t.after(async () => {
    if (db.isInitialized) await db.destroy();
    db.setOptions(previous);
  });
  db.setOptions({ host: options.host || '127.0.0.1', port: options.port, username: options.username || 'app_user',
    password: options.password || 'app_local', database: options.database || 'leren_it', ssl: false,
    synchronize: false, migrationsRun: false, logging: false, migrations: [path.resolve(__dirname, '../../database/dist/migrations/*.js')],
    extra: { options: '-c search_path=app,account,character,content,learning,reward,review,tutor,public' } });
  await db.initialize();

  // 다른 테스트·이전 실행과 겹치지 않게 임의의 먼 날짜를 쓴다 (발송 기록은 날짜 단위 UNIQUE)
  const suffix = randomBytes(4).toString('hex');
  const day = new Date(Date.UTC(2031 + Math.floor(Math.random() * 50), Math.floor(Math.random() * 11), 1 + Math.floor(Math.random() * 27)));
  const ymd = date => date.toISOString().slice(0, 10);
  // 그 날짜의 KST 20:00 = UTC 11:00
  const now = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), 11, 0, 30));

  const users = db.getRepository(User);
  const settings = db.getRepository(UserSetting);
  const devices = db.getRepository(UserDevice);
  async function make(name, setting, device = { notificationPermission: true }, user = {}) {
    const row = await users.save({ email: `push-${name}-${suffix}@example.com`, nickname: `${name}${suffix}`, ...user });
    await settings.save({ userId: row.userId, ...setting });
    if (device) await devices.save({ userId: row.userId, deviceUuid: `${name}-${suffix}`, platform: 'ANDROID', isActive: true,
      pushToken: `ExponentPushToken[${name}_${suffix}]`, ...device });
    return row;
  }
  // 서울 20:00 → 대상
  const seoul = await make('seoul', { reminderEnabled: true, reminderTime: '20:00:00', timezone: 'Asia/Seoul' });
  // 다른 시간대(뉴욕): 같은 순간의 뉴욕 시각으로 설정한 사용자 → 대상 (서머타임 포함 계산은 DB가 함)
  const newYorkTime = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(now);
  const utc = await make('utc', { reminderEnabled: true, reminderTime: `${newYorkTime}:00`, timezone: 'America/New_York' });
  // 대상 아님
  const off = await make('off', { reminderEnabled: false, reminderTime: '20:00:00', timezone: 'Asia/Seoul' });
  const noTime = await make('notime', { reminderEnabled: true, reminderTime: null, timezone: 'Asia/Seoul' });
  const otherMinute = await make('minute', { reminderEnabled: true, reminderTime: '20:01:00', timezone: 'Asia/Seoul' });
  const noPermission = await make('perm', { reminderEnabled: true, reminderTime: '20:00:00', timezone: 'Asia/Seoul' }, { notificationPermission: false });
  const noDevice = await make('nodevice', { reminderEnabled: true, reminderTime: '20:00:00', timezone: 'Asia/Seoul' }, null);
  const suspended = await make('suspended', { reminderEnabled: true, reminderTime: '20:00:00', timezone: 'Asia/Seoul' }, undefined, { accountStatus: 'SUSPENDED' });
  const mine = [seoul, utc, off, noTime, otherMinute, noPermission, noDevice, suspended].map(user => user.userId);

  const sent = [];
  // utc 사용자 기기는 앱이 삭제된 것으로 응답
  const pushClient = { send: async messages => { sent.push(...messages); return messages.map(item => item.to.includes('utc_')
    ? { status: 'error', details: { error: 'DeviceNotRegistered' } } : { status: 'ok' }); } };
  const service = reminderService({ dataSource: db, pushClient });

  await service.runOnce(now);
  const myTokens = sent.map(item => item.to).filter(to => to.includes(suffix)).sort();
  assert.deepEqual(myTokens, [`ExponentPushToken[seoul_${suffix}]`, `ExponentPushToken[utc_${suffix}]`].sort());
  assert.ok(sent.every(item => item.title === 'Leren'));

  const logs = await db.getRepository(NotificationLog).find({ where: mine.map(userId => ({ userId })) });
  const logOf = userId => logs.filter(row => row.userId === userId);
  assert.equal(logs.length, 2);
  assert.deepEqual(logOf(seoul.userId).map(row => [row.targetDate, row.status, row.deviceCount, row.successCount]), [[ymd(day), 'SENT', 1, 1]]);
  assert.deepEqual(logOf(utc.userId).map(row => [row.status, row.errorCode]), [['FAILED', 'DeviceNotRegistered']]);
  const utcDevice = await devices.findOneBy({ userId: utc.userId });
  assert.equal(utcDevice.isActive, false);
  assert.equal(utcDevice.pushToken, null);

  // 같은 분에 다시 실행해도 보내지 않음 (UNIQUE)
  sent.length = 0;
  await service.runOnce(new Date(now.getTime() + 10000));
  assert.equal(sent.filter(item => item.to.includes(suffix)).length, 0);

  // 다음 날 같은 시각에는 다시 발송
  const tomorrow = new Date(now.getTime() + 24 * 3600 * 1000);
  await service.runOnce(tomorrow);
  assert.deepEqual(sent.map(item => item.to).filter(to => to.includes(suffix)), [`ExponentPushToken[seoul_${suffix}]`]);
  const seoulLogs = await db.getRepository(NotificationLog).find({ where: { userId: seoul.userId }, order: { targetDate: 'ASC' } });
  assert.deepEqual(seoulLogs.map(row => row.targetDate), [ymd(day), ymd(tomorrow)]);
});

// 달력·학습 이력은 실제 PostgreSQL에서 읽고, 전송만 가짜 기기에서 수신합니다.
test('남은 일정과 완료 기록에 따라 학습 시작·오전 일정 알림을 구분한다', { skip: !config, timeout: 120000 }, async t => {
  const { DataSource, In } = require('typeorm');
  const E = require('@leren/database');
  const { supportsScheduleReminder } = require('../../src/modules/notifications/notification-settings.repository');
  const reminderService = require('../../src/modules/notifications/reminder.service');
  const options = JSON.parse(config);
  const db = new DataSource({ ...E.AppDataSource.options, host: '127.0.0.1', port: options.port,
    database: options.database || 'leren_it', username: options.username || 'app_user',
    password: options.password || 'app_local', ssl: false, synchronize: false, migrationsRun: false });
  await db.initialize();
  const runner = db.createQueryRunner();
  t.after(async () => {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    await runner.release();
    await db.destroy();
  });
  await runner.startTransaction();
  const manager = runner.manager;
  const supported = supportsScheduleReminder(manager);
  const save = (entity, data) => manager.getRepository(entity).save(data);
  const suffix = randomBytes(4).toString('hex');
  const day = '2088-12-10';
  const kst = time => new Date(`${day}T${time}:24+09:00`);
  const { topicId } = await save(E.Topic, { topicCode: 'PUSH' + suffix, topicNo: 30000 + parseInt(suffix, 16) % 2500,
    title: '알림 테스트', status: 'PUBLISHED' });
  const { stageId } = await save(E.Stage, { topicId, stageCode: 'PUSH' + suffix, stageNo: 1, stageType: 'NORMAL',
    title: '기회비용', status: 'PUBLISHED', maxQuestionCount: 3, requiredCorrectCount: 2, initialMonsterHp: 2 });
  const { conceptId } = await save(E.Concept, { topicId, conceptCode: 'PUSH' + suffix, title: '수요와 공급',
    version: 1, status: 'PUBLISHED' });
  const byToken = new Map();
  const users = new Map();
  const learning = 'LEARNING_REMINDER';
  const schedule = 'SCHEDULE_REMINDER';
  const make = async (name, time = '20:37', enabled = false, timezone = 'Asia/Seoul') => {
    const { userId } = await save(E.User, { nickname: name + suffix });
    const pushToken = `ExponentPushToken[${name}_${suffix}]`;
    await save(E.UserSetting, { userId, reminderEnabled: !!time, reminderTime: time, timezone,
      ...(supported && { scheduleReminderEnabled: enabled }) });
    await save(E.UserDevice, { userId, deviceUuid: name + suffix, platform: 'ANDROID', isActive: true,
      notificationPermission: true, pushToken });
    users.set(userId, name);
    byToken.set(pushToken, name);
    return userId;
  };
  const plan = (userId, fields = {}) => save(E.StudyPlan, { userId, stageId, scheduledDate: day,
    title: '비공개 개인 목표', planType: 'NEW_LEARNING', ...fields });
  const done = { status: 'DONE', completedAt: kst('00:15') };
  const passed = (userId, endedAt = kst('00:15')) => save(E.LearningAttempt, { userId, stageId, attemptNo: 1,
    status: 'PASSED', maxQuestionCount: 3, initialHp: 2, requiredCorrectCount: 2, endedAt });
  const sent = [];
  const expectedLogs = [];
  let overlap;
  const pushClient = { send: async messages => {
    sent.push(...messages.filter(m => byToken.has(m.to)));
    // 첫 발송이 끝나기 전, 같은 트랜잭션에서 다시 실행해 PENDING 선점까지 검증합니다.
    if (overlap) {
      const current = overlap;
      overlap = null;
      current.result = await service.runOnce(current.now);
    }
    return messages.map(() => ({ status: 'ok' }));
  } };
  const service = reminderService({ dataSource: manager, pushClient });
  const run = async (time, starts, schedules = [], concurrently = false) => {
    sent.length = 0;
    const now = kst(time);
    const second = { now };
    if (concurrently) overlap = second;
    await service.runOnce(now);
    if (concurrently) assert.equal(second.result?.reserved, 0, '선점한 알림은 전송 중에도 중복되지 않는다');
    const targets = [...starts.map(name => [name, learning]), ...schedules.map(name => [name, schedule])];
    assert.deepEqual(sent.map(m => [byToken.get(m.to), m.data.type]).sort(), targets.sort(), time);
    for (const message of sent) {
      assert.deepEqual(message.data, message.data.type === schedule ? { type: schedule, scheduledDate: day } : { type: learning });
      assert.doesNotMatch(message.body, /비공개 개인 목표/);
    }
    expectedLogs.push(...targets);
    return Object.fromEntries(sent.map(m => [byToken.get(m.to), m.body]));
  };

  await t.test('할 일을 마친 날은 건너뛰되 미완료 일정이 있으면 학습 시각에 보낸다', async () => {
    await plan(await make('allDone'), done);
    await passed(await make('studied'));
    await save(E.ReviewAttempt, { userId: await make('reviewed'), status: 'COMPLETED', reviewType: 'SINGLE',
      entryPoint: 'REVIEW_NOTE', questionCount: 1, submittedCount: 1, completedAt: kst('00:01') });
    const partial = await make('partial');
    await plan(partial, done);
    await passed(partial);
    await plan(partial, { stageId: null, conceptId, planType: 'REVIEW' });
    const deleted = await make('deleted');
    await passed(deleted);
    await plan(deleted, { deletedAt: kst('02:00') });
    await passed(await make('yesterday'), new Date('2088-12-09T23:59:59+09:00'));
    await make('empty');
    await run('20:37', ['partial', 'yesterday', 'empty'], [], true);
    await run('20:37', []);
  });

  await t.test('한국 오전 9시에는 미완료 일정만 모아 보내고 시작 시각이 7~11시면 한 번만 보낸다',
    { skip: !supported }, async () => {
      const multiple = await make('multiple', null, true);
      await plan(multiple);
      await plan(multiple);
      await plan(multiple, done);
      await plan(multiple, { deletedAt: kst('02:00') });
      await plan(multiple, { scheduledDate: '2088-12-11' });
      await plan(await make('onlyReview', null, true, 'America/New_York'), { stageId: null, conceptId, planType: 'REVIEW' });
      await plan(await make('finished', null, true), done);
      await plan(await make('removed', null, true), { deletedAt: kst('02:00') });
      await plan(await make('bothOff', null, false));
      await make('noPlans', null, true);
      await plan(await make('startOnly', '16:00', false));
      const changedLater = await make('changedLater', '18:00', true);
      const changedEarly = await make('changedEarly', '08:00', false);
      await plan(changedLater);
      await plan(changedEarly);
      for (const [name, time] of [['early', '06:59'], ['first', '07:00'], ['same', '09:00'], ['last', '11:00'], ['late', '11:01']]) {
        await plan(await make(name, time, true));
      }
      await run('06:59', ['early']);
      assert.match((await run('07:00', ['first'])).first, /기회비용/);
      await run('08:00', ['changedEarly']);
      await manager.update(E.UserSetting, { userId: changedEarly }, { reminderEnabled: false, scheduleReminderEnabled: true });
      await run('08:59', []);
      const bodies = await run('09:00', ['same'], ['multiple', 'onlyReview', 'early', 'late', 'changedLater'], true);
      assert.match(bodies.multiple, /기회비용.*외 1개/);
      assert.match(bodies.onlyReview, /수요와 공급.*복습/);
      assert.doesNotMatch(bodies.onlyReview, /기회비용/);
      assert.match(bodies.same, /기회비용/);
      await run('09:00', []);
      await run('09:01', []);
      await manager.update(E.UserSetting, { userId: changedLater }, { reminderTime: '10:00' });
      await run('10:00', []);
      assert.match((await run('11:00', ['last'])).last, /기회비용/);
      await run('11:01', ['late']);
      await run('16:00', ['startOnly']);
    });

  await t.test('테스트 푸시는 예약 설정과 발송 이력을 바꾸지 않고 같은 날 학습 알림도 받을 수 있다', async () => {
    // 같은 트랜잭션에서 실제 기기 조회와 예약 발송을 실행하고 Expo 전송만 대체한다.
    const devices = require('../../src/modules/devices/device.service')(manager, { pushClient });
    const userId = await make('manual', null);
    const input = { deviceUuid: 'manual' + suffix, testId: randomUUID() };
    const before = await manager.findOneByOrFail(E.UserSetting, { userId });
    sent.length = 0;
    assert.deepEqual(await devices.sendTestPush(userId, input), { accepted: true, testId: input.testId });
    assert.deepEqual(sent.map(m => [byToken.get(m.to), m.data]), [['manual', { type: 'TEST_PUSH', testId: input.testId }]]);
    assert.deepEqual(await manager.findOneByOrFail(E.UserSetting, { userId }), before);
    assert.equal(await manager.countBy(E.NotificationLog, { userId }), 0);
    await manager.update(E.UserSetting, { userId }, { reminderEnabled: true, reminderTime: '22:21' });
    await run('22:21', ['manual']);
    await run('22:21', []);
  });

  const logs = await manager.findBy(E.NotificationLog, { userId: In([...users.keys()]) });
  assert.deepEqual(logs.map(row => [users.get(row.userId), row.notificationType]).sort(), expectedLogs.sort());
  for (const row of logs) {
    assert.deepEqual([row.targetDate, row.status, row.deviceCount, row.successCount], [day, 'SENT', 1, 1]);
  }
});
