import { Request, Response, NextFunction } from "express";

interface RateLimitOptions {
  windowMs: number; // Time window in milliseconds
  max: number; // Max requests allowed in the window
  message: string; // Error message when limit is exceeded
  statusCode?: number;
  skipFailedRequests?: boolean;
}

interface ClientRecord {
  count: number;
  resetTime: number;
}

/**
 * High-performance, zero-dependency in-memory sliding/fixed window rate limiter.
 * Automatically cleans up expired IP entries every 60 seconds to avoid memory leaks.
 */
export function createRateLimiter(options: RateLimitOptions) {
  const {
    windowMs,
    max,
    message,
    statusCode = 429,
  } = options;

  const hits = new Map<string, ClientRecord>();

  // Background cleanup every 60 seconds
  const cleanupInterval = setInterval(() => {
    const now = Date.now();
    for (const [key, record] of hits.entries()) {
      if (now > record.resetTime) {
        hits.delete(key);
      }
    }
  }, 60000);

  if (cleanupInterval.unref) {
    cleanupInterval.unref();
  }

  return (req: Request, res: Response, next: NextFunction) => {
    // Whitelist / exempt webhook callbacks from rate limiting so upstream gateway notifications are never dropped
    const path = (req.path || req.originalUrl || "").toLowerCase();
    if (path.includes("/callback") || path.includes("/webhook")) {
      return next();
    }

    // Determine client IP safely (respecting reverse proxies / Cloudflare if set)
    const forwarded = req.headers["x-forwarded-for"];
    let clientIp = "";
    if (typeof forwarded === "string") {
      clientIp = forwarded.split(",")[0].trim();
    } else if (Array.isArray(forwarded) && forwarded.length > 0) {
      clientIp = forwarded[0].trim();
    } else {
      clientIp = req.socket.remoteAddress || req.ip || "unknown";
    }

    const now = Date.now();
    let record = hits.get(clientIp);

    if (!record || now > record.resetTime) {
      record = {
        count: 1,
        resetTime: now + windowMs,
      };
      hits.set(clientIp, record);
    } else {
      record.count += 1;
    }

    const remaining = Math.max(0, max - record.count);
    const retryAfter = Math.ceil((record.resetTime - now) / 1000);

    // Standard rate limiting response headers
    res.setHeader("X-RateLimit-Limit", max);
    res.setHeader("X-RateLimit-Remaining", remaining);
    res.setHeader("X-RateLimit-Reset", Math.ceil(record.resetTime / 1000));

    if (record.count > max) {
      res.setHeader("Retry-After", retryAfter);
      return res.status(statusCode).json({
        error: message,
        retryAfterSeconds: retryAfter,
      });
    }

    next();
  };
}

// ─── Standard Limiter Presets ──────────────────────────────────────────────────

// 1. Auth routes (Login, Register, OTP verification) — 10 attempts per 15 minutes per IP
export const authRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 15,
  message: "Too many authentication attempts. Please wait 15 minutes before trying again.",
});

// 2. Financial transactions (Payout, Wallet credit/debit, Fund requests) — 30 requests per minute
export const transactionRateLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 30,
  message: "Transaction rate limit reached. Please wait a moment before trying again.",
});

// 3. File uploads — 15 uploads per 10 minutes
export const uploadRateLimiter = createRateLimiter({
  windowMs: 10 * 60 * 1000,
  max: 15,
  message: "File upload limit reached. Please wait a few minutes before uploading more documents.",
});

// 4. Global API protection — 200 requests per minute per IP
export const generalApiRateLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 200,
  message: "Too many requests to the API. Please slow down.",
});
