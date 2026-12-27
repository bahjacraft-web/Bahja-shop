const WINDOW_SECONDS = 15 * 60;
const MAX_ORDERS = 5;
const localBuckets = new Map();
const redisScript = `
  local count = redis.call("INCR", KEYS[1])
  if count == 1 then
    redis.call("EXPIRE", KEYS[1], ARGV[1])
  end
  return count
`;

function incrementLocal(key, now) {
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

function createOrderRateLimit(redis) {
  return async function orderRateLimit(req, res, next) {
    const key = `order-limit:${req.ip}`;
    let count;
    let resetAt;

    if (redis) {
      try {
        count = await redis.eval(redisScript, 1, key, WINDOW_SECONDS);
        resetAt = Date.now() + Math.max(await redis.ttl(key), 0) * 1000;
      } catch (error) {
        if (process.env.NODE_ENV === "production") {
          console.error(JSON.stringify({
            timestamp: new Date().toISOString(),
            level: "error",
            event: "order_rate_limit_unavailable",
          }));
          return res.status(503).json({ message: "La prise de commande est temporairement indisponible." });
        }
      }
    } else if (process.env.NODE_ENV === "production") {
      return res.status(503).json({ message: "Le service de limitation des commandes n'est pas configuré." });
    }

    if (count === undefined) {
      const bucket = incrementLocal(key, Date.now());
      count = bucket.count;
      resetAt = bucket.resetAt;
    }
    if (count > MAX_ORDERS) {
      res.set("Retry-After", String(Math.max(1, Math.ceil((resetAt - Date.now()) / 1000))));
      return res.status(429).json({ message: "Trop de commandes. Réessayez plus tard." });
    }
    return next();
  };
}

module.exports = { createOrderRateLimit };
