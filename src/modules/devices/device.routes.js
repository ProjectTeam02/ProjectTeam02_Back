/**
 * 기기(푸시 토큰) 등록·해제 및 수신 테스트 라우터 — /api/v1/users/me/devices
 * 앱 시작·로그인 때 등록(PUT), 로그아웃·알림 거부 때 해제(DELETE)
 */
const express = require('express');
const auth = require('../../common/middleware/auth.middleware');
const validate = require('../../common/middleware/validate.middleware');
const AppError = require('../../common/errors/AppError');
const asyncHandler = require('../../common/utils/asyncHandler');
const { AppDataSource } = require('../../config/database');
const request = require('./dto/deviceRequest.dto');
const service = require('./device.service')(AppDataSource);

const router = express.Router();
const COOLDOWN_MS = 15_000;
const nextTestAt = new Map();

// 시연장 공용 IP는 공유하므로 계정별로만 마지막 요청에서 15초를 센다.
function limitTestPush(req, res, next) {
  const now = performance.now();
  // 단조 시계로 삽입한 순서가 만료 순서다. 만료된 항목만 제거하고 프로세스당 메모리를 제한한다.
  for (const [user, deadline] of nextTestAt) {
    if (deadline > now) break;
    nextTestAt.delete(user);
  }
  const userId = req.user.sub;
  const until = nextTestAt.get(userId);
  if (until || nextTestAt.size >= 10_000) {
    const remaining = until ? until - now : COOLDOWN_MS;
    res.set('Retry-After', String(Math.ceil(remaining / 1000)));
    return next(AppError.rateLimited('테스트 알림 요청이 많아요. 잠시 후 다시 시도해 주세요.'));
  }
  nextTestAt.set(userId, now + COOLDOWN_MS);
  return next();
}

router.use(auth);
router.put('/', validate(request.parseRegister), asyncHandler(async (req, res) => res.json({ success: true, data: await service.register(req.user.sub, req.body) })));
router.post('/test-push', validate(request.parseTestPush), limitTestPush, asyncHandler(async (req, res) => {
  const data = await service.sendTestPush(req.user.sub, req.body);
  res.json({ success: true, data });
}));
router.delete('/:deviceUuid', validate(request.parseRemove), asyncHandler(async (req, res) => res.json({ success: true, data: await service.deactivate(req.user.sub, req.params.deviceUuid) })));

module.exports = router;
