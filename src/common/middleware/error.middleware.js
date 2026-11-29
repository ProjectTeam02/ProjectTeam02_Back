const AppError = require('../errors/AppError');

function sourceLocations(error) {
  const header = error.message ? error.name + ': ' + error.message : error.name;
  const frames = typeof error.stack === 'string' && error.stack.startsWith(header + '\n')
    ? error.stack.slice(header.length + 1).split('\n') : [];
  return frames
    .flatMap(line => line.match(/^\s*at .*?[\\/]((?:src|node_modules)[\\/][\w/\\@.-]+\.(?:[cm]?js|ts):\d+:\d+)\)?\s*$/)?.[1] ?? [])
    .slice(0, 5);
}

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
  const publicError = err instanceof AppError && (statusCode < 500 || statusCode === 503);
  if (statusCode === 500) console.error({
    event: 'internal_request_error', requestId: _req.requestId,
    type: err instanceof TypeError ? 'TypeError' : err instanceof RangeError ? 'RangeError' : 'Error',
    locations: sourceLocations(err),
  });
  res.status(statusCode).json({
    success: false,
    message: databaseFailure ? '데이터베이스를 사용할 수 없습니다.'
      : publicError ? err.message : statusCode === 400 ? '요청 본문이 올바르지 않습니다.' : 'Internal server error',
    code: databaseFailure ? 'SERVICE_UNAVAILABLE' : publicError ? err.code : 'INTERNAL_ERROR',
    ...(!databaseFailure && publicError && err.details ? { details: err.details } : {}),
  });
};
