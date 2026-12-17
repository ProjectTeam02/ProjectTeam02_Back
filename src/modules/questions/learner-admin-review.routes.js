const express = require('express');
const asyncHandler = require('../../common/utils/asyncHandler');
const fields = require('../../common/dto/fields');
const AppError = require('../../common/errors/AppError');
const { AppDataSource } = require('../../config/database');
const { createReviewVerifier } = require('./review-access');
const reviews = require('./learner-admin-review.service');

function pageNumber(value, key, min, max) {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) throw AppError.validation('잘못된 페이지 요청입니다.');
  return fields.integer(Number(value), key, { min, max });
}

module.exports = function routes({ verify = createReviewVerifier(), service = reviews, db = AppDataSource } = {}) {
  const router = express.Router();
  router.use(asyncHandler(async (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    if (req.get('X-Leren-Review') !== '1') throw AppError.unauthorized('관리자 사이트에서 접속해 주세요.');
    res.locals.reviewer = await verify(req.get('Authorization'));
    next();
  }));

  router.get('/', asyncHandler(async (req, res) => {
    fields.onlyKeys(req.query, ['limit', 'offset', 'status'], 'query');
    const { limit = '30', offset = '0', status = 'ALL' } = req.query;
    const data = await service.listReviews(db, res.locals.reviewer, {
      limit: pageNumber(limit, 'limit', 1, 100),
      offset: pageNumber(offset, 'offset', 0, 2147483647),
      status: fields.oneOf(status, ['ALL', 'REVIEW_PENDING', 'APPROVED', 'REJECTED'], 'status'),
    });
    res.json({ success: true, data });
  }));

  router.get('/:requestId', asyncHandler(async (req, res) => {
    const requestId = fields.uuid(req.params.requestId, 'requestId');
    const data = await service.getReview(db, res.locals.reviewer, requestId);
    res.json({ success: true, data });
  }));

  router.post('/:requestId/decision', asyncHandler(async (req, res) => {
    const requestId = fields.uuid(req.params.requestId, 'requestId');
    if (!req.is('application/json')) throw AppError.validation('JSON 형식으로 요청해 주세요.');
    const body = fields.onlyKeys(fields.object(req.body, 'body'), ['version', 'comment', 'decision', 'reusable'], 'body');
    const { version, reusable = false } = body;
    const comment = fields.string(body.comment, 'comment', 1000);
    const decision = fields.oneOf(body.decision, ['APPROVE', 'REJECT'], 'decision');
    if (typeof reusable !== 'boolean' || (reusable && decision !== 'APPROVE')) {
      throw AppError.validation('승인한 문항만 재사용할 수 있습니다.');
    }
    if (typeof version !== 'string' || !/^[a-f0-9]{64}$/.test(version)) {
      throw AppError.validation('검수할 문항의 버전을 확인해 주세요.');
    }
    const data = await service.decideReview(db, res.locals.reviewer, { requestId, version, comment, decision, reusable });
    res.json({ success: true, data });
  }));
  return router;
};
