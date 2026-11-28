const { BlockList, SocketAddress, isIP } = require('node:net');
const { createHmac, randomBytes } = require('node:crypto');
const AppError = require('../errors/AppError');

function trustedProxyList(value = '') {
  const allowed = new BlockList();
  for (const entry of value.split(',').map(part => part.trim()).filter(Boolean)) {
    const [address, prefix, extra] = entry.split('/');
    const version = isIP(address);
    if (!version || extra !== undefined || (prefix !== undefined && !/^\d{1,3}$/.test(prefix))) {
      throw new Error('AUTH_RATE_LIMIT_TRUSTED_PROXIES must contain IP addresses or CIDRs');
    }
    const family = version === 4 ? 'ipv4' : 'ipv6';
    if (prefix === undefined) allowed.addAddress(address, family);
    else if (Number(prefix) > 0 && Number(prefix) <= (version === 4 ? 32 : 128)) {
      allowed.addSubnet(address, Number(prefix), family);
    } else throw new Error('AUTH_RATE_LIMIT_TRUSTED_PROXIES has an invalid or unrestricted CIDR');
  }
  return allowed;
}

function clientIp(req, proxies) {
  const peer = req.socket.remoteAddress;
  const version = isIP(peer);
  if (!version) return 'unknown';
  const forwarded = req.get('X-Forwarded-For')?.split(',').at(-1)?.trim();
  const address = proxies.check(peer, version === 4 ? 'ipv4' : 'ipv6') && isIP(forwarded) ? forwarded : peer;
  if (isIP(address) === 4) return address;
  return new SocketAddress({ address, family: 'ipv6' }).address.replace(/^::ffff:(?=\d+\.)/, '');
}

function createRateLimit({
  ipLimit, accountLimit, account, windowMs, maxEntries = 10_000, proxies = trustedProxyList(), now = Date.now,
}) {
  const secret = randomBytes(32);
  const counters = new Map();
  let windowEnd = 0;

  function charge(key, limit) {
    const count = counters.get(key);
    if (count === undefined && counters.size >= maxEntries) return false;
    if (count >= limit) return false;
    counters.set(key, (count ?? 0) + 1);
    return true;
  }

  return function rateLimit(req, res, next) {
    const time = now();
    if (time >= windowEnd) {
      counters.clear();
      windowEnd = time + windowMs;
    }
    if (charge('ip:' + clientIp(req, proxies), ipLimit)) {
      const accountValue = account?.(req);
      if (!accountValue || charge('account:' + createHmac('sha256', secret).update(accountValue).digest('hex'), accountLimit)) {
        return next();
      }
    }
    res.set('Retry-After', String(Math.max(1, Math.ceil((windowEnd - time) / 1000))));
    return next(AppError.rateLimited('인증 요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.'));
  };
}

module.exports = { createRateLimit, trustedProxyList };
