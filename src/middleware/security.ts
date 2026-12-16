import { Request, Response, NextFunction } from "express";

const IS_PROD = process.env.NODE_ENV === "production";

/**
 * Enterprise Production Security Headers Middleware
 * Enforces HSTS (HTTPS), Clickjacking protection, anti-MIME sniffing, and strict referrer rules.
 */
export function securityHeadersMiddleware(_req: Request, res: Response, next: NextFunction) {
  // Force HTTPS with HSTS (1 year + subdomains + preload)
  res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains; preload");
  // Anti-Clickjacking: Disallow embedding in iframes completely
  res.setHeader("X-Frame-Options", "DENY");
  // Prevent MIME-sniffing
  res.setHeader("X-Content-Type-Options", "nosniff");
  // Legacy XSS filter protection
  res.setHeader("X-XSS-Protection", "1; mode=block");
  // Strict Referrer Policy
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  // Hardware and browser sensor permissions lockdown
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  // Cross-Origin security policies
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  next();
}

/**
 * Safe Error Formatter
 * Sanitizes error messages so internal SQL queries, file paths, DB schemas, or Prisma internals are NEVER leaked to clients.
 */
export function formatSafeErrorMessage(err: any, fallbackMessage = "An internal processing error occurred"): string {
  if (!err) return fallbackMessage;

  const rawMessage = typeof err === "string" ? err : err.message || String(err);

  // If in production, sanitize dangerous Prisma / SQL patterns
  if (IS_PROD) {
    if (
      rawMessage.includes("prisma") ||
      rawMessage.includes("SELECT") ||
      rawMessage.includes("INSERT") ||
      rawMessage.includes("UPDATE") ||
      rawMessage.includes("DELETE") ||
      rawMessage.includes("Unique constraint") ||
      rawMessage.includes("Foreign key") ||
      rawMessage.includes("connector")
    ) {
      return "Unable to complete request. Please verify details or try again.";
    }
  }

  return rawMessage;
}

/**
 * Global Express Error Handler Middleware
 */
export function globalErrorHandler(err: any, _req: Request, res: Response, _next: NextFunction) {
  if (!IS_PROD) {
    console.error("[Unhandled Exception]", err);
  } else {
    console.error("[Unhandled Exception]", err?.message || "Unknown error");
  }

  const statusCode = typeof err.statusCode === "number" ? err.statusCode : 500;
  const message = formatSafeErrorMessage(err);

  res.status(statusCode).json({
    success: false,
    error: message,
    ...(IS_PROD ? {} : { stack: err.stack }),
  });
}
