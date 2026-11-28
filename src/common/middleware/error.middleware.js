/**
 * 공통 오류 처리 미들웨어
 * 백엔드 작업: 예외를 일관된 API 오류 응답으로 변환
 * 주의: DB 장애와 기존 상태 코드 처리를 유지한다.
 */
function isIntegrityViolation(error) {
  return error?.name === 'QueryFailedError' && /^23[A-Z0-9]{3}$/.test(error.driverError?.code ?? error.code ?? '');
}

module.exports = function errorMiddleware(err, _req, res, _next) {
  if (isIntegrityViolation(err)) {
    console.error({ event: 'database_integrity_violation', code: err.driverError?.code ?? err.code, requestId: _req.requestId });
    return res.status(500).json({ success: false, message: 'Internal server error', code: 'INTERNAL_ERROR' });
  }
  const databaseFailure = err?.name === 'QueryFailedError'
    || ['ECONNREFUSED', '57P01', '57P02', '57P03', '28P01'].includes(err?.code)
    || /^08[A-Z0-9]{3}$/.test(err?.code ?? '');
  const statusCode = databaseFailure ? 503 : (err.statusCode || 500);
  if (statusCode === 500) console.error({ name: err.name, code: err.code });
  res.status(statusCode).json({
    success: false,
    message: databaseFailure ? '데이터베이스를 사용할 수 없습니다.' : (err.message || 'Internal server error'),
    code: databaseFailure ? 'SERVICE_UNAVAILABLE' : (err.code || 'INTERNAL_ERROR'),
    ...(!databaseFailure && err.details ? { details: err.details } : {}),
  });
};
