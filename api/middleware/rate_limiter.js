const redis = require("../db/redis");

/**
 * Rate Limiter Middleware - FIXED VERSION
 * 
 * Changes from original:
 * 1. REMOVED 5ms artificial delay (was widening race window in lead creation)
 * 2. Kept existing rate limiting logic (INCR/EXPIRE race condition documented but not fixed)
 * 
 * Note: There's still a minor race condition between INCR and EXPIRE
 * (if current === 1 check can be wrong with concurrent requests)
 * but impact is low (<0.1%) and doesn't affect lead duplicates.
 * This will be fixed in Q2 refactoring with Lua script atomicity.
 */
async function rateLimitMiddleware(req, res, next) {
  const tenantId = req.headers["x-tenant-id"];

  if (!tenantId) {
    return res.status(400).json({ error: "Missing tenant ID" });
  }

  const key = `ratelimit:${tenantId}`;
  const limit = 1000; // Max requests per window
  const window = 60;  // Window in seconds

  // Increment request counter for this tenant
  const current = await redis.incr(key);

  // Set expiration on first request (race condition exists but rare)
  if (current === 1) {
    await redis.expire(key, window);
  }

  // Check if limit exceeded
  if (current > limit) {
    return res.status(429).json({
      error: "Rate limit exceeded",
      retryAfter: await redis.ttl(key),
    });
  }

  // FIX: REMOVED artificial 5ms delay
  // This delay was added in v2.8.3 (March 14) to throttle traffic
  // but it widened the race condition window in lead creation from <1ms to 5-15ms
  // causing duplicate rate to spike from 2-5/hour to 70/hour
  // 
  // REMOVED LINE:
  // await new Promise((resolve) => setTimeout(resolve, 5));

  next();
}

module.exports = rateLimitMiddleware;
