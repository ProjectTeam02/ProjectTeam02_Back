/** 내부 응답과 저장된 이력에 동일한 규칙을 적용한다. 위치가 불분명해도 답변과 자료는 유지한다. */
function paragraphIds(value) {
  if (!Array.isArray(value) || !value.length || value.length > 32
    || !value.every(id => typeof id === 'string' && /^p[1-9][0-9]{0,3}$/.test(id))) return undefined;
  return [...new Set(value)];
}

module.exports = paragraphIds;
