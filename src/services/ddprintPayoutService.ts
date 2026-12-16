import dns from "dns";

// Prefer IPv4 to avoid IPv6 timeouts / mismatch on Linux VPS
try {
  dns.setDefaultResultOrder("ipv4first");
} catch {}

/**
 * DBDK / DDPrint Payout Switch Service (Payout QR)
 * Base URL: https://ddprint.info/api/v1 (or DBDK_BASE_URL)
 * Supported: Initiate Payout, Get States, Check Live Status, List Payouts
 */

export interface DdprintPayoutInitiatePayload {
  txnid: string; // 16 to 25 letters or digits
  amount: number;
  beneficiary_name: string;
  account_number: string;
  ifsc_code: string;
  bank_name?: string;
  mobile: string;
  mode?: "IMPS" | "NEFT" | "RTGS" | "UPI";
  remarks?: string;
  beneficiary_state_code?: string; // 2-letter, e.g. DL, MH (defaults to DL)
}

export interface DdprintPayoutInitiateResponse {
  success: boolean;
  code: number;
  message: string;
  data: {
    txnid: string;
    reference_id: string;
    gateway_txn_id?: string;
    utr_number?: string | null;
    status: "success" | "pending" | "failed" | "processing";
    amount: number;
    charge_amount?: number;
    total_deducted?: number;
    beneficiary?: {
      name: string;
      account_number: string;
      ifsc_code: string;
      bank_name?: string;
      mobile: string;
    };
    mode?: string;
    remarks?: string;
    wallet_balance?: number;
    initiated_at?: string;
  };
}

export interface DdprintPayoutStatusResponse {
  success: boolean;
  code: number;
  message: string;
  data: {
    reference_id: string;
    gateway_txn_id?: string;
    utr_number?: string | null;
    amount: number;
    charge_amount?: number;
    total_deducted?: number;
    beneficiary_name?: string;
    account_number?: string;
    ifsc_code?: string;
    bank_name?: string;
    mode?: string;
    status: "success" | "pending" | "failed" | "reversed";
    remarks?: string;
    initiated_at?: string;
    updated_at?: string;
  };
}

export function getDdprintPayoutBaseUrl(): string {
  let url = (
    process.env.PAYOUT_QR_BASE_URL ||
    process.env.PAYOUT_QR_URL ||
    process.env.DBDK_BASE_URL ||
    process.env.DBDK_API_URL ||
    process.env.QR_UPSTREAM_URL ||
    process.env.DDPRINT_PAYOUT_URL ||
    process.env.DDPRINT_BASE_URL ||
    "https://partner.dbdktechnology.com/api/v1"
  ).trim();

  return url.replace(/\/+$/, "");
}

export function getDdprintPayoutHeaders(): Record<string, string> {
  const apiKey = (
    process.env.PAYOUT_QR_API_KEY ||
    process.env.DBDK_API_KEY ||
    process.env.DBDK_KEY ||
    process.env.QR_UPSTREAM_API_KEY ||
    process.env.DDPRINT_API_KEY ||
    "pk_EbUZfyvlTUVa4u0uLQneETfpA9Pmvxrz"
  ).trim();

  const apiSecret = (
    process.env.PAYOUT_QR_API_SECRET ||
    process.env.DBDK_API_SECRET ||
    process.env.DBDK_SECRET ||
    process.env.QR_UPSTREAM_API_SECRET ||
    process.env.DDPRINT_API_SECRET ||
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

export function isDdprintPayoutConfigured(): boolean {
  const headers = getDdprintPayoutHeaders();
  return Boolean(headers["X-Api-Key"] && headers["X-Api-Secret"]);
}

/**
 * 1. Initiate Payout
 * POST https://ddprint.info/api/v1/payout
 */
export async function initiateDdprintPayout(
  payload: DdprintPayoutInitiatePayload
): Promise<DdprintPayoutInitiateResponse> {
  const baseUrl = getDdprintPayoutBaseUrl();
  const headers = getDdprintPayoutHeaders();

  console.log(`[Payout QR Upstream Initiate] POST ${baseUrl}/payout`, {
    txnid: payload.txnid,
    amount: payload.amount,
    account: payload.account_number,
    ifsc: payload.ifsc_code,
  });

  const bodyData = {
    txnid: payload.txnid,
    amount: payload.amount,
    beneficiary_name: payload.beneficiary_name,
    account_number: payload.account_number,
    ifsc_code: payload.ifsc_code,
    bank_name: payload.bank_name || undefined,
    mobile: payload.mobile,
    mode: payload.mode || "IMPS",
    remarks: payload.remarks || "Payout Transfer",
    beneficiary_state_code: payload.beneficiary_state_code || "DL",
  };

  try {
    const res = await fetch(`${baseUrl}/payout`, {
      method: "POST",
      headers,
      body: JSON.stringify(bodyData),
    });

    const json: any = await res.json().catch(() => null);
    console.log(`[Payout QR Upstream Response ${res.status}]:`, json);

    if (json && typeof json === "object") {
      if (res.status >= 400 || json.success === false) {
        throw new Error(json.message || `Upstream gateway error HTTP ${res.status}`);
      }
      return json as DdprintPayoutInitiateResponse;
    }

    throw new Error(`Upstream gateway returned HTTP ${res.status}: ${res.statusText || "Invalid response"}`);
  } catch (err: any) {
    console.error("[Payout QR Dispatch Error]:", err);
    throw err;
  }
}

/**
 * 2. Check Live Payout Status
 * POST https://ddprint.info/api/v1/payout/{reference_id}/check-status
 */
export async function checkLiveDdprintPayoutStatus(
  referenceId: string
): Promise<DdprintPayoutStatusResponse> {
  const baseUrl = getDdprintPayoutBaseUrl();
  const headers = getDdprintPayoutHeaders();

  console.log(`[Payout QR Upstream Check-Status] POST ${baseUrl}/payout/${encodeURIComponent(referenceId)}/check-status`);

  try {
    const res = await fetch(`${baseUrl}/payout/${encodeURIComponent(referenceId)}/check-status`, {
      method: "POST",
      headers,
    });

    const json: any = await res.json().catch(() => null);
    console.log(`[Payout QR Check-Status Response ${res.status}]:`, json);

    if (json && typeof json === "object") {
      return json as DdprintPayoutStatusResponse;
    }

    throw new Error(`Upstream status query returned HTTP ${res.status}`);
  } catch (err: any) {
    console.error("[Payout QR Check-Status Error]:", err);
    throw err;
  }
}

/**
 * 3. List States
 * GET https://ddprint.info/api/v1/payout/states
 */
export async function getDdprintPayoutStates(): Promise<Array<{ code: string; name: string }>> {
  const baseUrl = getDdprintPayoutBaseUrl();
  const headers = getDdprintPayoutHeaders();

  try {
    const res = await fetch(`${baseUrl}/payout/states`, {
      method: "GET",
      headers,
    });
    const json: any = await res.json().catch(() => null);
    if (json?.data?.states && Array.isArray(json.data.states)) {
      return json.data.states;
    }
  } catch (err) {
    console.warn("[Payout QR States warning]:", err);
  }

  return [
    { code: "DL", name: "Delhi" },
    { code: "MH", name: "Maharashtra" },
    { code: "KA", name: "Karnataka" },
    { code: "TN", name: "Tamil Nadu" },
    { code: "UP", name: "Uttar Pradesh" },
    { code: "GJ", name: "Gujarat" },
    { code: "WB", name: "West Bengal" },
    { code: "RJ", name: "Rajasthan" },
  ];
}
