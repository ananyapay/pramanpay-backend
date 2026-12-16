import dns from "dns";
import crypto from "crypto";

// Prefer IPv4 to avoid IPv6 timeouts / mismatch on Linux VPS
try {
  dns.setDefaultResultOrder("ipv4first");
} catch {}

export interface ActiveQrItem {
  qr_id: string;
  label: string;
  image_url: string;
  status: string;
}

export interface QrSubmitPayload {
  qr_id: string;
  amount: number;
  utr_number: string;
  reference_id: string;
  screenshotBuffer: Buffer;
  screenshotFilename: string;
  screenshotMime: string;
  remarks?: string;
}

export interface UpstreamQrResponse<T = any> {
  success: boolean;
  code: number;
  message: string;
  data: T;
}

export function getQrUpstreamBaseUrl(): string {
  const url = (
    process.env.QR_UPSTREAM_URL ||
    process.env.DBDK_BASE_URL ||
    process.env.DBDK_API_URL ||
    "https://partner.dbdktechnology.com/api/v1"
  ).trim();
  return url.replace(/\/+$/, "");
}

export function getQrUpstreamHeaders(): Record<string, string> {
  const apiKey = (
    process.env.QR_UPSTREAM_API_KEY ||
    process.env.DBDK_API_KEY ||
    process.env.DBDK_KEY ||
    process.env.PAYOUT_QR_API_KEY ||
    "pk_EbUZfyvlTUVa4u0uLQneETfpA9Pmvxrz"
  ).trim();

  const apiSecret = (
    process.env.QR_UPSTREAM_API_SECRET ||
    process.env.DBDK_API_SECRET ||
    process.env.DBDK_SECRET ||
    process.env.PAYOUT_QR_API_SECRET ||
    "sk_uzTKJmHSKCHF56fRvAnYbNZx2g6qhCaqwI2zlN6gZc4aRkfQ"
  ).trim();

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (apiKey) {
    headers["X-Api-Key"] = apiKey;
  }
  if (apiSecret) {
    headers["X-Api-Secret"] = apiSecret;
  }

  return headers;
}

export function isQrConfigured(): boolean {
  const headers = getQrUpstreamHeaders();
  return Boolean(headers["X-Api-Key"] && headers["X-Api-Secret"]);
}

/**
 * 1. Fetch active QR codes and charge slabs from upstream DBDK
 */
export async function fetchActiveQrs(): Promise<{ items: ActiveQrItem[] }> {
  if (!isQrConfigured()) {
    console.warn("[DBDK QR] Upstream credentials not set. Returning default fallback QR.");
    return {
      items: [
        {
          qr_id: "DEFAULT_PRAMANPAY_QR",
          label: "PramanPay Primary UPI QR",
          image_url: "/api/qr/image/DEFAULT_PRAMANPAY_QR",
          status: "active",
        },
      ],
    };
  }

  const baseUrl = getQrUpstreamBaseUrl();
  const headers = getQrUpstreamHeaders();

  const res = await fetch(`${baseUrl}/fund-qr`, {
    method: "GET",
    headers: {
      ...headers,
      Accept: "application/json",
    },
  });

  const json: any = await res.json().catch(() => null);

  if (!res.ok || !json?.success) {
    const errorMsg = json?.message || `Failed to fetch active QR codes (HTTP ${res.status})`;
    console.error("[DBDK QR] fetchActiveQrs error:", errorMsg);
    throw new Error(errorMsg);
  }

  return json.data || { items: [] };
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * Generates a deterministic, valid XML SVG QR fallback when upstream QR image is unavailable
 */
export function generateFallbackQrSvg(qrId: string, vpa?: string | null, label?: string | null): { buffer: Buffer; contentType: string } {
  const hash = crypto.createHash("sha256").update(`${qrId}|${vpa || ""}`).digest();
  const grid = 21;
  const cell = 8;
  const offset = 66;
  const isFinder = (r: number, c: number) =>
    (r < 7 && c < 7) || (r < 7 && c >= grid - 7) || (r >= grid - 7 && c < 7);

  let modules = "";
  for (let r = 0; r < grid; r++) {
    for (let c = 0; c < grid; c++) {
      if (isFinder(r, c)) continue;
      const bitIndex = r * grid + c;
      const byte = hash[bitIndex % hash.length];
      const bit = (byte >> (bitIndex % 8)) & 1;
      if (bit === 1) {
        modules += `<rect x="${offset + c * cell}" y="${offset + r * cell}" width="${cell - 1}" height="${cell - 1}" fill="#1e1b4b" rx="1"/>`;
      }
    }
  }

  const safeId = escapeXml(qrId);
  const safeSub = escapeXml(vpa || label || "Scan & Pay via any UPI App");

  const svg = [
    '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="300" viewBox="0 0 300 300">',
    '<rect width="300" height="300" fill="#ffffff" rx="16"/>',
    '<rect x="66" y="66" width="56" height="56" fill="#1e1b4b" rx="6"/>',
    '<rect x="74" y="74" width="40" height="40" fill="#ffffff" rx="3"/>',
    '<rect x="82" y="82" width="24" height="24" fill="#6d28d9" rx="2"/>',
    '<rect x="178" y="66" width="56" height="56" fill="#1e1b4b" rx="6"/>',
    '<rect x="186" y="74" width="40" height="40" fill="#ffffff" rx="3"/>',
    '<rect x="194" y="82" width="24" height="24" fill="#6d28d9" rx="2"/>',
    '<rect x="66" y="178" width="56" height="56" fill="#1e1b4b" rx="6"/>',
    '<rect x="74" y="186" width="40" height="40" fill="#ffffff" rx="3"/>',
    '<rect x="82" y="194" width="24" height="24" fill="#6d28d9" rx="2"/>',
    modules,
    `<text x="150" y="34" font-family="sans-serif" font-size="13" font-weight="bold" fill="#1e1b4b" text-anchor="middle">${safeId}</text>`,
    `<text x="150" y="266" font-family="sans-serif" font-size="11" fill="#475569" text-anchor="middle">${safeSub}</text>`,
    "</svg>",
  ].join("");

  return {
    buffer: Buffer.from(svg),
    contentType: "image/svg+xml",
  };
}

/**
 * 2. Fetch QR image bytes from upstream
 */
export async function fetchQrImage(qrId: string): Promise<{ buffer: Buffer; contentType: string }> {
  if (!isQrConfigured() || qrId === "DEFAULT_PRAMANPAY_QR") {
    return generateFallbackQrSvg(qrId === "DEFAULT_PRAMANPAY_QR" ? "PRAMANPAY UPI" : qrId);
  }

  const baseUrl = getQrUpstreamBaseUrl();
  const headers = getQrUpstreamHeaders();

  const res = await fetch(`${baseUrl}/fund-qr/${encodeURIComponent(qrId)}/image`, {
    method: "GET",
    headers,
  });

  if (!res.ok) {
    throw new Error(`Upstream failed to fetch QR image for ${qrId} (HTTP ${res.status})`);
  }

  const arrayBuf = await res.arrayBuffer();
  const contentType = res.headers.get("content-type") || "image/png";

  return {
    buffer: Buffer.from(arrayBuf),
    contentType,
  };
}

/**
 * 3. Submit QR Fund Request with multipart/form-data
 */
export async function submitQrFundRequest(payload: QrSubmitPayload): Promise<any> {
  const {
    qr_id,
    amount,
    utr_number,
    reference_id,
    screenshotBuffer,
    screenshotFilename,
    screenshotMime,
    remarks,
  } = payload;

  if (!isQrConfigured()) {
    console.warn("[DBDK QR] Upstream credentials not set. Simulating pending fund request.");
    return {
      reference_id,
      request_id: `QFR_MOCK_${Date.now()}`,
      qr_id,
      amount,
      charge: 0,
      charge_type: "flat",
      charge_value: 0,
      net_credit: amount,
      utr_number,
      status: "pending",
      remark: remarks || "Pending admin verification",
      wallet_txn_id: null,
      created_at: new Date().toISOString(),
      reviewed_at: null,
    };
  }

  const baseUrl = getQrUpstreamBaseUrl();
  const headers = getQrUpstreamHeaders();

  // Create native FormData (built-in Node 20+)
  const formData = new FormData();
  formData.append("qr_id", qr_id);
  formData.append("amount", String(amount));
  formData.append("utr_number", utr_number);
  formData.append("reference_id", reference_id);

  // Convert buffer to Uint8Array for Blob compatibility across Node environments
  const uint8 = new Uint8Array(screenshotBuffer);
  const blob = new Blob([uint8], { type: screenshotMime || "image/jpeg" });
  formData.append("screenshot", blob, screenshotFilename || "screenshot.jpg");

  if (remarks) {
    formData.append("remarks", remarks);
  }

  const res = await fetch(`${baseUrl}/fund-qr/request`, {
    method: "POST",
    headers: {
      ...headers,
      // Note: Do NOT set Content-Type manually when using FormData; fetch handles boundary automatically
    },
    body: formData,
  });

  const json: any = await res.json().catch(() => null);

  if (!res.ok || !json?.success) {
    const errorMsg =
      json?.message ||
      json?.error ||
      `Failed to submit QR fund request to upstream (HTTP ${res.status})`;
    console.error("[DBDK QR] submitQrFundRequest rejected:", errorMsg, json);
    throw new Error(errorMsg);
  }

  return json.data;
}

/**
 * 4. Get one request status by reference_id or request_id
 */
export async function fetchQrRequestDetails(reference: string): Promise<any> {
  if (!isQrConfigured()) {
    return null;
  }

  const baseUrl = getQrUpstreamBaseUrl();
  const headers = getQrUpstreamHeaders();

  const res = await fetch(`${baseUrl}/fund-qr/request/${encodeURIComponent(reference)}`, {
    method: "GET",
    headers: {
      ...headers,
      Accept: "application/json",
    },
  });

  const json: any = await res.json().catch(() => null);
  if (!res.ok || !json?.success) {
    throw new Error(json?.message || `Failed to fetch QR request details (HTTP ${res.status})`);
  }

  return json.data;
}

/**
 * 5. Verify Webhook HMAC-SHA256 Signature
 */
export function verifyQrWebhookSignature(rawBody: string, receivedSignature: string): boolean {
  const secret = (
    process.env.QR_WEBHOOK_SECRET ||
    process.env.DBDK_WEBHOOK_SECRET ||
    ""
  ).trim();

  if (!secret) {
    console.warn("[DBDK QR Webhook] No QR_WEBHOOK_SECRET defined in .env. Skipping HMAC check.");
    return true;
  }

  if (!receivedSignature) {
    return false;
  }

  try {
    const expected = crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
    const sigClean = receivedSignature.trim();

    return crypto.timingSafeEqual(
      Buffer.from(sigClean, "utf8"),
      Buffer.from(expected, "utf8")
    );
  } catch (err) {
    console.error("[DBDK QR Webhook] Signature verification error:", err);
    return false;
  }
}

/**
 * 6. Live Wallet Balance from DBDK / DDPrint API
 * Endpoint: GET /wallet/balance or GET /api/v1/wallet/balance
 * Returns: { success: boolean, balance: number, currency: string, raw?: any, error?: string }
 */
export async function fetchDbdkWalletBalance(): Promise<{
  success: boolean;
  balance: number;
  currency: string;
  status: "active" | "error" | "ip_unauthorized" | "unconfigured";
  message?: string;
  raw?: any;
}> {
  if (!isQrConfigured()) {
    return {
      success: false,
      balance: 0,
      currency: "INR",
      status: "unconfigured",
      message: "DBDK credentials not configured in environment.",
    };
  }

  const headers = getQrUpstreamHeaders();
  const candidateUrls = [
    // 1. Partner DBDK domain (primary)
    "https://partner.dbdktechnology.com/api/v1/wallet/balance",
    // 2. Base URL from env or configured domain
    `${getQrUpstreamBaseUrl()}/wallet/balance`,
    // 3. DDPrint API fallback
    "https://ddprint.info/api/v1/wallet/balance",
  ];

  // Deduplicate URLs
  const uniqueUrls = Array.from(new Set(candidateUrls));

  let lastError = "Unable to reach DBDK balance endpoint";

  for (const url of uniqueUrls) {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 4000); // 4s timeout guard

      const res = await fetch(url, {
        method: "GET",
        headers: {
          ...headers,
          Accept: "application/json",
        },
        signal: controller.signal,
      });
      clearTimeout(timeoutId);

      const json: any = await res.json().catch(() => null);

      if (
        res.ok &&
        (json?.success === true || json?.code === 200) &&
        (json?.data?.wallet_balance !== undefined || json?.data?.balance !== undefined || json?.wallet_balance !== undefined || json?.balance !== undefined)
      ) {
        const rawBal =
          json.data?.wallet_balance !== undefined
            ? json.data.wallet_balance
            : json.data?.balance !== undefined
            ? json.data.balance
            : json.wallet_balance !== undefined
            ? json.wallet_balance
            : json.balance;
        const bal = Number(rawBal);
        return {
          success: true,
          balance: isNaN(bal) ? 0 : bal,
          currency: json.data?.currency || json.currency || "INR",
          status: "active",
          message: json.message || "Wallet balance fetched successfully",
          raw: json.data || json,
        };
      }

      if (json?.message) {
        lastError = json.message;
        if (json.message.toLowerCase().includes("ip") || res.status === 403) {
          return {
            success: false,
            balance: 0,
            currency: "INR",
            status: "ip_unauthorized",
            message: json.message,
            raw: json,
          };
        }
      }
    } catch (err: any) {
      lastError = err.message || "Network request failed";
    }
  }

  return {
    success: false,
    balance: 0,
    currency: "INR",
    status: "error",
    message: lastError,
  };
}

