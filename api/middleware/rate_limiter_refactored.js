const redis = require("../db/redis");

/**
 * Rate Limiter Middleware - REFACTORED VERSION (Q2 2024)
 * 
 * This version uses Lua script for atomic INCR + EXPIRE operations
 * eliminating the race condition completely.
 * 
 * Benefits:
 * - Zero race condition (Lua script executes atomically)
 * - Better performance (1 Redis roundtrip vs 2-3)
 * - Returns TTL directly from script
 */

// Lua script for atomic rate limiting
// Executes INCR and EXPIRE as a single atomic operation
const RATE_LIMIT_SCRIPT = `
  local key = KEYS[1]
  local limit = tonumber(ARGV[1])
  local window = tonumber(ARGV[2])
  
  -- Atomically increment counter
  local current = redis.call('INCR', key)
  
  -- Set expiration on first request (guaranteed to execute if current == 1)
  if current == 1 then
    redis.call('EXPIRE', key, window)
  end
  
  -- Return current count and TTL
  if current > limit then
    local ttl = redis.call('TTL', key)
    return { current, ttl }
  else
    return { current, -1 }
  end
`;

async function rateLimitMiddleware(req, res, next) {
  const tenantId = req.headers["x-tenant-id"];

  if (!tenantId) {
    return res.status(400).json({ error: "Missing tenant ID" });
  }

  const key = `ratelimit:${tenantId}`;
  const limit = 1000;
  const window = 60;

  // Execute Lua script atomically
  // Returns [current_count, ttl]
  const [current, ttl] = await redis.eval(
    RATE_LIMIT_SCRIPT,
    1,      // Number of keys
    key,    // KEYS[1]
    limit,  // ARGV[1]
    window  // ARGV[2]
  );

  if (current > limit) {
    return res.status(429).json({
      error: "Rate limit exceeded",
      retryAfter: ttl,
    });
  }

  next();
}

module.exports = rateLimitMiddleware;
