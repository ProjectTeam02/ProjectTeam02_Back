const { createRateLimit, trustedProxyList } = require('../../common/middleware/rateLimit.middleware');
const { LIMITS } = require('./dto/authFields');

function setting(name, fallback, max) {
  const actual = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(actual) || actual < 1 || actual > max) throw new Error(name + ' is out of range');
  return actual;
}

const enabled = process.env.AUTH_RATE_LIMIT_ENABLED === 'true';
const proxies = enabled && trustedProxyList(process.env.AUTH_RATE_LIMIT_TRUSTED_PROXIES);

module.exports = function authRateLimit(action, byEmail = false) {
  if (!enabled) return (_req, _res, next) => next();
  return createRateLimit({
    proxies,
    windowMs: setting('AUTH_RATE_LIMIT_WINDOW_SECONDS', 300, 3600) * 1000,
    ipLimit: setting('AUTH_RATE_LIMIT_' + action + '_IP', 60, 10_000),
    accountLimit: byEmail ? setting('AUTH_RATE_LIMIT_' + action + '_ACCOUNT', 12, 10_000) : undefined,
    account: byEmail ? req => {
      const email = req.body?.email;
      return typeof email === 'string' && email.length <= LIMITS.email ? email.trim().toLowerCase() : null;
    } : undefined,
  });
};
