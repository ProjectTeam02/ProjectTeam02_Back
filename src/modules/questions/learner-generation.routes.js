const express = require('express');
const auth = require('../../common/middleware/auth.middleware');
const validate = require('../../common/middleware/validate.middleware');
const asyncHandler = require('../../common/utils/asyncHandler');
const { AppDataSource } = require('../../config/database');
const { question } = require('../extended-api/dto/extendedRequest.dto');
const learnerGeneration = require('./learner-generation.service');
const integration = require('./learner-question-generator');

module.exports = function routes(service = learnerGeneration(AppDataSource, integration)) {
  const router = express.Router();
  const path = '/reviews/items/:questionId/reserve/generation';
  router.get(path, auth, validate(question), asyncHandler(async (req, res) => {
    const job = await service.get(req.user.sub, req.params.questionId);
    // 구버전 앱은 job이 null일 때 새 요청 버튼을 표시한다. 실패 이력은 별도 필드에 유지한다.
    const data = job?.canRetry ? { job: null, retryableJob: job } : { job };
    res.json({ success: true, data });
  }));
  router.post(path, auth, validate(question), asyncHandler(async (req, res) => {
    const { status, dispatch } = await service.request(req.user.sub, req.params.questionId, req.get('Idempotency-Key'));
    res.status(dispatch ? 202 : 200).json({ success: true, data: { job: status } });
    if (dispatch) {
      void service.dispatch(dispatch).catch(error => {
        // Status reconciliation expires the reservation if persistence is temporarily unavailable.
        console.error({ event: 'learner_generation_dispatch_failed', requestId: dispatch.requestId, type: error.name });
      });
    }
  }));
  return router;
};
