const { createHash } = require('node:crypto');
const { createRemoteJWKSet, jwtVerify, errors } = require('jose');
const AppError = require('../../common/errors/AppError');

// This is the public issuer + application audience for the review site only.
// Never select a JWKS server, reviewer, or policy from an unverified request.
const issuer = 'https://leren-admin-pages.cloudflareaccess.com';
const audience = 'fec0c3fa24fea7bbc3cfd20aa27d2625cc2b112cdcdc3ec167b611a7cfaf3fdd';
const keys = createRemoteJWKSet(new URL('/cdn-cgi/access/certs', issuer), {
  timeoutDuration: 4500, cooldownDuration: 30000, cacheMaxAge: 300000,
});

// Email hashes are identifiers, not credentials. Access must sign each identity.
// Pin the demonstration account to its existing UUID, even if the address is reused.
const demoId = '0d782cb462649d613f906077a12652635f0c0b0809f6476dc752b09a6adbd6c8';
const reviewers = new Map([
  ['2fd16bfdbd04f84ef2d55cef273fa0c253407af810f9287584fe5ac4d90cc1d8', { userIdHash: demoId }],
  ['3c79d961714b52eaf48ecc5954913f5456574f26874883528a1b475cbc4ae3ec', { auditUserHash: demoId }],
]);

function createReviewVerifier(keySet = keys, policy = reviewers) {
  return async function verifyReviewAccess(authorization) {
    const token = /^Bearer ([\w-]+\.[\w-]+\.[\w-]+)$/i.exec(authorization || '')?.[1];
    const invalid = () => AppError.unauthorized('관리자 사이트에서 이메일 인증 후 다시 접속해 주세요.');
    if (!token || token.length > 12000) throw invalid();
    let payload;
    try {
      ({ payload } = await jwtVerify(token, keySet, {
        issuer, audience, algorithms: ['RS256'], requiredClaims: ['exp', 'iat', 'email', 'sub'],
      }));
    } catch (error) {
      if (error instanceof errors.JOSEError && !(error instanceof errors.JWKSTimeout)
        && !(error instanceof errors.JWKSInvalid) && error.code !== 'ERR_JOSE_GENERIC') throw invalid();
      throw AppError.unavailable('관리자 인증 서버에 연결할 수 없습니다. 잠시 후 다시 시도해 주세요.');
    }
    if (payload.type !== 'app' || typeof payload.sub !== 'string' || !payload.sub
      || typeof payload.email !== 'string' || payload.iat > Date.now() / 1000 + 30) throw invalid();
    const email = payload.email.trim().toLowerCase();
    const identityHash = createHash('sha256').update(email).digest('hex');
    const grant = policy.get(identityHash);
    if (!grant) throw AppError.forbidden('문항 검수 권한이 없는 계정입니다.');
    return { email, identityHash, ...grant };
  };
}

module.exports = { createReviewVerifier };
