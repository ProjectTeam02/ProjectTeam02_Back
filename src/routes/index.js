/**
 * API 통합 라우터
 * 백엔드 작업: 실제 구현된 기능별 라우터를 `/api/v1` 아래에 연결
 * 주의: 중복 등록과 기존 API 경로 변경을 방지한다.
 */
const express = require('express');
const authRoutes = require('../modules/auth/auth.routes');
const userRoutes = require('../modules/users/user.routes');
const tutorRoutes = require('../modules/tutor/tutor.routes');
const quizRoutes = require('../modules/quizzes/quiz.routes');
const normalStageRoutes = require('../modules/quizzes/normal-stage.routes');
const questionRoutes = require('../modules/questions/question.routes');
const healthRoutes = require('../health/health.routes');
const calendarRoutes = require('../modules/calendar/calendar.routes');
const learningRoutes = require('../modules/learning/learning.routes');
const topicRoutes = require('../modules/topics/topic.routes');
const stageRoutes = require('../modules/stages/stage.routes');
const conceptRoutes = require('../modules/concepts/concept.routes');
const characterRoutes = require('../modules/characters/character.routes');
const extendedApiRoutes = require('../modules/extended-api/extended-api.routes');
const deviceRoutes = require('../modules/devices/device.routes');
const learnerGenerationRoutes = require('../modules/questions/learner-generation.routes');
const adminReviewRoutes = require('../modules/questions/learner-admin-review.routes');

const router = express.Router();

router.use('/admin/reviews', adminReviewRoutes());
router.use(normalStageRoutes);
router.use('/auth', authRoutes);
router.use('/users/me/devices', deviceRoutes);
router.use('/users', userRoutes);
router.use('/tutor', tutorRoutes);
router.use('/quizzes', quizRoutes);
router.use('/internal/questions', questionRoutes);
router.use('/health', healthRoutes);
router.use('/calendar', calendarRoutes);
router.use('/learning', learningRoutes);
router.use('/topics', topicRoutes);
router.use('/stages', stageRoutes);
router.use('/concepts', conceptRoutes);
router.use('/character-classes', characterRoutes);
router.use(learnerGenerationRoutes());
// 확장 API 경로와 기존 경로의 호환 alias
router.use(extendedApiRoutes);

module.exports = router;
