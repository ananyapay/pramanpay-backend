import crypto from "crypto";
import dns from "dns";

// Ensure IPv4 first to prevent datacenter IPv6 proxy blocks on Ubuntu
try {
  dns.setDefaultResultOrder("ipv4first");
} catch {}

export interface PennyDropPayload {
  account_number: string;
  ifsc_code: string;
  beneficiary_name?: string;
}

export interface UpstreamPennyDropData {
  reference_id: string;
  gateway_txn_id?: string;
  utr_number?: string;
  account_exists: boolean;
  full_name: string;
  status: "success" | "failed" | "pending" | string;
  charge_amount?: number;
  total_deducted?: number;
  account_number?: string;
  ifsc_code?: string;
  wallet_balance?: number;
}

export interface UpstreamPennyDropResponse<T = any> {
  success: boolean;
  code: number;
  message: string;
  data: T;
}

export function getPennyDropUpstreamBaseUrl(): string {
  let url = (
    process.env.PENNYDROP_UPSTREAM_URL ||
    process.env.DBDK_BASE_URL ||
    process.env.DBDK_API_URL ||
    process.env.QR_UPSTREAM_URL ||
    process.env.CCBILL_UPSTREAM_URL ||
    process.env.BBPS_UPSTREAM_URL ||
    "https://partner.dbdktechnology.com/api/v1"
  ).trim();

  // Guard: ddprint.info and rechargekit.in do not host /pennydrop (returns 404 Endpoint not found).
  // DBDK is the actual live upstream provider for pennydrop.
  if (url.includes("ddprint.info") || url.includes("rechargekit.in")) {
    url = process.env.QR_UPSTREAM_URL || process.env.DBDK_BASE_URL || "https://partner.dbdktechnology.com/api/v1";
  }

  return url.replace(/\/+$/, "");
}

export function getPennyDropUpstreamHeaders(): Record<string, string> {
  const apiKey = (
    process.env.PENNYDROP_API_KEY ||
    process.env.PENNY_DROP_API_KEY ||
    process.env.PENNYDROP_KEY ||
    process.env.QR_UPSTREAM_API_KEY ||
    process.env.QR_API_KEY ||
    process.env.DBDK_API_KEY ||
    process.env.DBDK_KEY ||
    process.env.CCBILL_API_KEY ||
    process.env.CC_BILL_API_KEY ||
    process.env.DDPRINT_API_KEY ||
    process.env.RECHARGEKIT_API_KEY ||
    process.env.PAYNEXUS_API_KEY ||
    "pk_EbUZfyvlTUVa4u0uLQneETfpA9Pmvxrz"
  ).trim();

  const apiSecret = (
    process.env.PENNYDROP_API_SECRET ||
    process.env.PENNY_DROP_API_SECRET ||
    process.env.PENNYDROP_SECRET ||
    process.env.QR_UPSTREAM_API_SECRET ||
    process.env.QR_API_SECRET ||
    process.env.DBDK_API_SECRET ||
    process.env.DBDK_SECRET ||
    process.env.CCBILL_API_SECRET ||
    process.env.CC_BILL_API_SECRET ||
    process.env.DDPRINT_API_SECRET ||
    process.env.RECHARGEKIT_API_SECRET ||
    process.env.PAYNEXUS_API_SECRET ||
    "sk_uzTKJmHSKCHF56fRvAnYbNZx2g6qhCaqwI2zlN6gZc4aRkfQ"
  ).trim();

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
    "User-Agent": "PramanPay/1.0 (Digital Payments Gateway)",
  };
  if (apiKey) headers["X-Api-Key"] = apiKey;
  if (apiSecret) headers["X-Api-Secret"] = apiSecret;

  return headers;
}

export function isPennyDropConfigured(): boolean {
  const headers = getPennyDropUpstreamHeaders();
  return Boolean(headers["X-Api-Key"] && headers["X-Api-Secret"]);
}

/**
 * 1. Submit Penny Drop Account Verification
 * POST https://ddprint.info/api/v1/pennydrop
 * Real bank verification: deposits ₹1 penny to verify active bank account holder name & UTR.
 */
export async function submitPennyDropVerification(
  payload: PennyDropPayload,
  clientRef: string
): Promise<UpstreamPennyDropResponse<UpstreamPennyDropData>> {
  const baseUrl = getPennyDropUpstreamBaseUrl();
  const headers = getPennyDropUpstreamHeaders();

  const cleanAcc = payload.account_number.trim();
  const cleanIfsc = payload.ifsc_code.trim().toUpperCase();
  const maskedAcc =
    cleanAcc.length >= 8
      ? `${cleanAcc.slice(0, 2)}******${cleanAcc.slice(-4)}`
      : cleanAcc;

  if (!isPennyDropConfigured()) {
    console.warn("[PennyDrop] ⚠️ API credentials missing in .env! (Checked PENNYDROP_API_KEY, DDPRINT_API_KEY, CCBILL_API_KEY)");
    return {
      success: false,
      code: 503,
      message: "Penny Drop API credentials are not configured in server .env. Please set PENNYDROP_API_KEY and PENNYDROP_API_SECRET (or DDPRINT_API_KEY and DDPRINT_API_SECRET) to verify bank accounts.",
      data: {
        reference_id: clientRef,
        status: "failed",
        account_exists: false,
        full_name: payload.beneficiary_name || "",
        account_number: maskedAcc,
        ifsc_code: cleanIfsc,
      },
    };
  }

  try {
    console.log(`[PennyDrop LIVE] Sending verification to ${baseUrl}/pennydrop for Account: ${maskedAcc}, IFSC: ${cleanIfsc}`);
    const reqBody = {
      account_number: cleanAcc,
      ifsc_code: cleanIfsc,
      beneficiary_name: payload.beneficiary_name?.trim() || undefined,
    };

    const resp = await fetch(`${baseUrl}/pennydrop`, {
      method: "POST",
      headers,
      body: JSON.stringify(reqBody),
    });

    console.log(`[PennyDrop LIVE] Upstream returned HTTP status ${resp.status}`);
    const rawText = await resp.text();
    let json: any = null;
    try {
      json = JSON.parse(rawText);
    } catch {
      console.error("[PennyDrop LIVE] Could not parse JSON response:", rawText);
    }

    if (json && typeof json === "object") {
      console.log(`[PennyDrop LIVE] Response parsed:`, JSON.stringify(json));
      return json as UpstreamPennyDropResponse<UpstreamPennyDropData>;
    }

    return {
      success: false,
      code: resp.status,
      message: `Upstream gateway returned HTTP ${resp.status} with invalid response format.`,
      data: {
        reference_id: clientRef,
        status: "failed",
        account_exists: false,
        full_name: payload.beneficiary_name || "",
        account_number: maskedAcc,
        ifsc_code: cleanIfsc,
      },
    };
  } catch (err: any) {
    console.error("[PennyDrop LIVE Error]:", err);
    return {
      success: false,
      code: 500,
      message: err.message || "Failed to reach live Penny Drop bank switch",
      data: {
        reference_id: clientRef,
        status: "failed",
        account_exists: false,
        full_name: payload.beneficiary_name || "",
        account_number: maskedAcc,
        ifsc_code: cleanIfsc,
      },
    };
  }
}

/**
 * 2. Fetch Penny Drop Status by reference
 * GET https://ddprint.info/api/v1/pennydrop/{reference}
 */
export async function fetchPennyDropStatus(
  reference: string
): Promise<UpstreamPennyDropResponse<UpstreamPennyDropData>> {
  const baseUrl = getPennyDropUpstreamBaseUrl();
  const headers = getPennyDropUpstreamHeaders();

  if (isPennyDropConfigured()) {
    try {
      const resp = await fetch(`${baseUrl}/pennydrop/${encodeURIComponent(reference)}`, {
        method: "GET",
        headers,
      });

      if (resp.ok) {
        const json = (await resp.json()) as UpstreamPennyDropResponse<UpstreamPennyDropData>;
        if (json && typeof json === "object") {
          return json;
        }
      }
    } catch (err: any) {
      console.error("[PennyDrop Status Fetch Error]:", err);
    }
  }

  return {
    success: false,
    code: 404,
    message: "Penny drop transaction record not found",
    data: {
      reference_id: reference,
      status: "not_found",
      account_exists: false,
      full_name: "",
    },
  };
}

/**
 * 3. List Penny Drop Transactions
 * GET https://ddprint.info/api/v1/pennydrop?per_page=15
 */
export async function listPennyDropHistory(params: {
  status?: string;
  from?: string;
  to?: string;
  per_page?: number;
  page?: number;
}): Promise<UpstreamPennyDropResponse<{ transactions: any[]; pagination: any }>> {
  const baseUrl = getPennyDropUpstreamBaseUrl();
  const headers = getPennyDropUpstreamHeaders();

  if (isPennyDropConfigured()) {
    try {
      const q = new URLSearchParams();
      if (params.status) q.append("status", params.status);
      if (params.from) q.append("from", params.from);
      if (params.to) q.append("to", params.to);
      if (params.per_page) q.append("per_page", String(params.per_page));
      if (params.page) q.append("page", String(params.page));

      const resp = await fetch(`${baseUrl}/pennydrop?${q.toString()}`, {
        method: "GET",
        headers,
      });

      if (resp.ok) {
        const json = (await resp.json()) as any;
        if (json && typeof json === "object") {
          return json;
        }
      }
    } catch (err: any) {
      console.error("[PennyDrop History Error]:", err);
    }
  }

  return {
    success: true,
    code: 200,
    message: "Penny drop list.",
    data: {
      transactions: [],
      pagination: { total: 0, per_page: params.per_page || 15, current_page: 1, last_page: 1 },
    },
  };
}

export const fetchPennyDropHistory = listPennyDropHistory;
