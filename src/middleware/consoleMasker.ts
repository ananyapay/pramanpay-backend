/**
 * Universal Server-Side Console Masking & Sanitization Engine
 * Automatically intercepts console.log, console.warn, console.error, console.info
 * and masks passwords, tokens, JWTs, bank accounts, mobile numbers, PAN, Aadhaar, and DB URIs.
 */

const SENSITIVE_KEYS = new Set([
  "password",
  "passwordhash",
  "token",
  "access_token",
  "authorization",
  "tpin",
  "tpinhash",
  "secret",
  "apikey",
  "api_key",
  "clientpassword",
  "client_password",
  "encryptionkey",
  "encryption_key",
  "database_url",
  "backend_jwt_secret",
  "bootstrap_secret",
  "otp",
  "_demo_otp",
]);

/**
 * Mask string content using regex patterns
 */
export function maskString(input: string): string {
  if (typeof input !== "string") return input;

  let masked = input;

  // 1. Database Connection Strings (e.g. postgresql://user:pass@host/db)
  masked = masked.replace(
    /(postgres(?:ql)?:\/\/[^:]+:)[^@]+(@[^\s"'`]+)/gi,
    "$1********$2"
  );

  // 2. Bearer & JWT tokens
  masked = masked.replace(
    /Bearer\s+[A-Za-z0-9-_=.]+/gi,
    "Bearer [TOKEN_MASKED]"
  );
  masked = masked.replace(
    /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    "[JWT_MASKED]"
  );

  // 3. GitHub / API tokens
  masked = masked.replace(/\bghp_[A-Za-z0-9]{20,}\b/g, "[GITHUB_TOKEN_MASKED]");

  // 4. Passwords / Secrets in key=val or json format
  masked = masked.replace(
    /("(?:password|passwordHash|tpin|tpinHash|secret|apiKey|encryptionKey|clientPassword)":\s*")([^"]+)(")/gi,
    '$1***MASKED***$3'
  );
  masked = masked.replace(
    /(\b(?:password|secret|tpin|apiKey)=)([^\s&,;{}]+)/gi,
    "$1***MASKED***"
  );

  // 5. Bank Account Numbers (9 to 18 digits) — preserve last 4 digits
  masked = masked.replace(
    /(accountNumber["':\s=]+)(\d{5,14})(\d{4})/gi,
    "$1******$3"
  );

  // 6. Indian Mobile numbers (10 digits starting with 6-9) — preserve last 4 digits
  masked = masked.replace(
    /(mobile["':\s=]+)([6-9]\d{2})\d{4}(\d{4})/gi,
    "$1******$3"
  );

  // 7. PAN Card (5 letters, 4 digits, 1 letter) — e.g. ABCDE****F
  masked = masked.replace(
    /\b([A-Z]{5})\d{4}([A-Z])\b/g,
    "$1****$2"
  );

  // 8. Aadhaar Numbers (12 digits) — e.g. ********1234
  masked = masked.replace(
    /(aadhaar["':\s=]+)\d{8}(\d{4})/gi,
    "$1********$2"
  );

  return masked;
}

/**
 * Deeply masks object properties
 */
export function maskData(item: any, depth = 0): any {
  if (depth > 6) return "[Max Depth]";
  if (item === null || item === undefined) return item;

  if (typeof item === "string") {
    return maskString(item);
  }

  if (typeof item === "number" || typeof item === "boolean") {
    return item;
  }

  if (Array.isArray(item)) {
    return item.map((sub) => maskData(sub, depth + 1));
  }

  if (item instanceof Error) {
    const errCopy = new Error(maskString(item.message));
    errCopy.name = item.name;
    if (item.stack) {
      errCopy.stack = maskString(item.stack);
    }
    return errCopy;
  }

  if (typeof item === "object") {
    const sanitized: Record<string, any> = {};
    for (const [key, value] of Object.entries(item)) {
      const lowerKey = key.toLowerCase().replace(/[-_]/g, "");
      if (SENSITIVE_KEYS.has(lowerKey)) {
        sanitized[key] = "***MASKED***";
      } else if (lowerKey === "accountnumber" || lowerKey === "accountno") {
        const valStr = String(value || "");
        sanitized[key] = valStr.length > 4 ? `******${valStr.slice(-4)}` : "******";
      } else if (lowerKey === "mobile" || lowerKey === "phonenumber") {
        const valStr = String(value || "");
        sanitized[key] = valStr.length > 4 ? `******${valStr.slice(-4)}` : "******";
      } else {
        sanitized[key] = maskData(value, depth + 1);
      }
    }
    return sanitized;
  }

  return item;
}

/**
 * Intercepts global console output so nothing sensitive is ever logged to stdout or stderr
 */
export function initConsoleMasker() {
  const originalLog = console.log;
  const originalInfo = console.info;
  const originalWarn = console.warn;
  const originalError = console.error;

  console.log = (...args: any[]) => {
    originalLog.apply(console, args.map((a) => maskData(a)));
  };

  console.info = (...args: any[]) => {
    originalInfo.apply(console, args.map((a) => maskData(a)));
  };

  console.warn = (...args: any[]) => {
    originalWarn.apply(console, args.map((a) => maskData(a)));
  };

  console.error = (...args: any[]) => {
    originalError.apply(console, args.map((a) => maskData(a)));
  };
}
