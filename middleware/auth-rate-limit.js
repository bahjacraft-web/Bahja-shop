const WINDOW_SECONDS = 15 * 60;
const MAX_ATTEMPTS = 8;
const localBuckets = new Map();
const redisScript = `
  local count = redis.call("INCR", KEYS[1])
  if count == 1 then
    redis.call("EXPIRE", KEYS[1], ARGV[1])
  end
  return count
`;

function incrementLocalBucket(key, now) {
  if (localBuckets.size >= 10000) {
    for (const [bucketKey, bucket] of localBuckets) {
      if (bucket.resetAt <= now) localBuckets.delete(bucketKey);
    }
  }

  let bucket = localBuckets.get(key);
  if (!bucket || bucket.resetAt <= now) {
    bucket = { count: 0, resetAt: now + WINDOW_SECONDS * 1000 };
    localBuckets.set(key, bucket);
  }
  bucket.count += 1;
  return bucket;
}

function createAuthRateLimit(redis) {
  return async function authRateLimit(req, res, next) {
    const key = `auth-limit:${req.path}:${req.ip}`;
    let attempts;
    let resetAt;

    if (redis) {
      try {
        attempts = await redis.eval(redisScript, 1, key, WINDOW_SECONDS);
        const ttl = await redis.ttl(key);
        resetAt = Date.now() + Math.max(ttl, 0) * 1000;
      } catch (error) {
        if (process.env.NODE_ENV === "production") {
          console.error(JSON.stringify({
            timestamp: new Date().toISOString(),
            level: "error",
            event: "auth_rate_limit_unavailable",
          }));
          return res.status(503).json({ message: "Authentification temporairement indisponible." });
        }
        console.error(JSON.stringify({
          timestamp: new Date().toISOString(),
          level: "warn",
          event: "auth_rate_limit_using_local_fallback",
        }));
      }
    } else if (process.env.NODE_ENV === "production") {
      return res.status(503).json({ message: "Le service de limitation des tentatives n'est pas configuré." });
    }

    if (attempts === undefined) {
      const bucket = incrementLocalBucket(key, Date.now());
      attempts = bucket.count;
      resetAt = bucket.resetAt;
    }

    if (attempts > MAX_ATTEMPTS) {
      res.set("Retry-After", String(Math.max(1, Math.ceil((resetAt - Date.now()) / 1000))));
      return res.status(429).json({ message: "Trop de tentatives. Réessayez dans quelques minutes." });
    }

    return next();
  };
}

module.exports = { createAuthRateLimit };
