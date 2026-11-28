/**
 * 인증 API 라우터
 * 백엔드 작업: API 경로·검증·인증 미들웨어·Controller를 연결
 * 주의: 기존 HTTP Method와 경로를 변경하지 않는다.
 */
const express = require('express');
const authSchema = require('./auth.schema');
const authService = require('./auth.service');
const authController = require('./auth.controller');
const validate = require('../../common/middleware/validate.middleware');
const authMiddleware = require('../../common/middleware/auth.middleware');
const { AppDataSource } = require('../../config/database');
const KakaoClient = require('../../clients/kakao.client');
const mobileService = require('./kakao-mobile.service');
const mobileController = require('./kakao-mobile.controller');
const env = require('../../config/env');
const { webLoginCors } = require('./kakao-web-return');
const { PostgresOAuthStore } = require('./kakao-postgres-oauth.store');
const asyncHandler = require('../../common/utils/asyncHandler');
const limit = require('./auth-rate-limit');

const router = express.Router();
const service = authService(AppDataSource, new KakaoClient());
const controller = authController(service);
const mobile = mobileController(mobileService(service, { postgresStore: new PostgresOAuthStore(AppDataSource) }));
function privateResponse(_req, res, next) {
  res.set('Cache-Control', 'no-store').set('Pragma', 'no-cache').set('Referrer-Policy', 'no-referrer');
  next();
}
router.use(['/kakao/start', '/kakao/exchange'], webLoginCors(env));
router.post('/kakao/start', privateResponse, limit('KAKAO_START'), mobile.start);
router.get('/kakao/callback', privateResponse, limit('KAKAO_CALLBACK'), mobile.callback);
router.post('/kakao/exchange', privateResponse, limit('KAKAO_EXCHANGE'), mobile.exchange);
router.post('/signup', limit('SIGNUP', true), validate(authSchema.signup), controller.signup);
router.post('/login', limit('LOGIN', true), validate(authSchema.login), controller.login);
router.post('/refresh', limit('REFRESH'), validate(authSchema.refresh), controller.refresh);
// 요청 제한 후 기존 확장 라우터에서 재설정을 처리한다.
router.post('/password-reset/request', limit('RESET_REQUEST', true));
router.post('/password-reset/confirm', limit('RESET_CONFIRM'));
router.post('/logout', asyncHandler(async (req, res, next) => {
  const token = String(req.headers.cookie || '').split(';').map(value => value.trim().split('='))
    .find(([name]) => name === 'refreshToken')?.[1];
  if (!token) return next();
  const result = await service.logoutByRefreshToken(token);
  res.clearCookie('refreshToken', { httpOnly: true, sameSite: 'lax' });
  return res.json({ success: true, data: result });
}));
router.post('/logout', authMiddleware, controller.logout);
router.post('/kakao', privateResponse, limit('KAKAO_LEGACY'), validate(authSchema.kakao), controller.kakao);
module.exports = router;
