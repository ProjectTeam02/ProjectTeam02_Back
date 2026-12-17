const base = '/api/v1/admin/reviews';
const common = {
  tags: ['Admin Review'],
  security: [{ reviewAccess: [] }],
  description: '관리자 사이트의 Cloudflare Access 앱 토큰과 검수 권한이 필요합니다. 일반 학습자 토큰은 허용하지 않습니다.',
};
const header = { in: 'header', name: 'X-Leren-Review', required: true, schema: { type: 'string', enum: ['1'] } };
const id = { in: 'path', name: 'requestId', required: true, schema: { type: 'string', format: 'uuid' } };
const errors = {
  401: { description: 'Access 재인증 필요' }, 403: { description: '검수 권한 없음' },
  422: { description: '유효하지 않은 요청' }, 503: { description: '인증 또는 DB 일시 오류' },
};
const missing = { description: '검수 요청 없음' };
module.exports = {
  [base]: { get: {
    ...common, summary: '검수 요청 목록과 상태별 건수',
    parameters: [
      header,
      { in: 'query', name: 'status', schema: { type: 'string', enum: ['ALL', 'REVIEW_PENDING', 'APPROVED', 'REJECTED'], default: 'ALL' } },
      { in: 'query', name: 'limit', schema: { type: 'integer', minimum: 1, maximum: 100, default: 30 } },
      { in: 'query', name: 'offset', schema: { type: 'integer', minimum: 0, default: 0 } },
    ],
    responses: { 200: { description: '요청 요약 목록, 전체 및 상태별 건수' }, ...errors },
  } },
  [base + '/{requestId}']: { get: {
    ...common, summary: '검수 묶음의 원문, 생성 문항, 보기, 해설, 출처 및 검수 이력',
    parameters: [header, id], responses: { 200: { description: '검수 요청 상세와 version' }, 404: missing, ...errors },
  } },
  [base + '/{requestId}/decision']: { post: {
    ...common, summary: '확인한 버전의 묶음 전체 승인 또는 반려', parameters: [header, id],
    requestBody: { required: true, content: { 'application/json': { schema: {
      type: 'object', additionalProperties: false, required: ['version', 'comment', 'decision'],
      properties: {
        version: { type: 'string', pattern: '^[0-9a-f]{64}$' },
        comment: { type: 'string', minLength: 1, maxLength: 1000 },
        decision: { type: 'string', enum: ['APPROVE', 'REJECT'] },
        reusable: { type: 'boolean', default: false, description: '승인 시에만 다른 요청에 재사용 허용' },
      },
    } } } },
    responses: { 200: { description: '처리한 요청 ID와 상태, 문항 수' }, 404: missing, 409: { description: '내용 변경, 검수 완료 또는 승인 조건 불충족' }, ...errors },
  } },
};
