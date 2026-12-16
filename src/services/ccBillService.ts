import crypto from "crypto";
import dns from "dns";

// Ensure IPv4 first to avoid datacenter IPv6 blocks
try {
  dns.setDefaultResultOrder("ipv4first");
} catch {}

export interface CcBillOperator {
  operator_id: string | number;
  operator_name: string;
  service_name: string;
  operator_ifsc: string;
}

export interface CcBillPaymentPayload {
  operator_code: number;
  operator_name?: string;
  beneficiary_name: string;
  account_number: string;
  ifsc_code: string;
  bank_name: string;
  mobile: string;
  amount: number;
  mode?: "IMPS" | "NEFT" | string;
}

export interface UpstreamCcBillResponse<T = any> {
  success: boolean;
  code: number;
  message: string;
  data: T;
}

export interface CcBillPaymentResultData {
  reference_id: string;
  gateway_txn_id?: string;
  utr_number?: string;
  status: "success" | "pending" | "failed" | string;
  amount: number;
  charge_amount?: number;
  total_deducted?: number;
  card_holder: string;
  card_number: string;
  mode: string;
  wallet_balance?: number;
}

// ─── Upstream Configuration ──────────────────────────────────────────────────
export function getCcBillUpstreamBaseUrl(): string {
  let url = (
    process.env.CCBILL_UPSTREAM_URL ||
    process.env.DBDK_BASE_URL ||
    process.env.DBDK_API_URL ||
    process.env.QR_UPSTREAM_URL ||
    process.env.BBPS_UPSTREAM_URL ||
    "https://partner.dbdktechnology.com/api/v1"
  ).trim();

  if (url.includes("ddprint.info") || url.includes("rechargekit.in")) {
    url = process.env.QR_UPSTREAM_URL || process.env.DBDK_BASE_URL || "https://partner.dbdktechnology.com/api/v1";
  }

  return url.replace(/\/+$/, "");
}

export function getCcBillUpstreamHeaders(): Record<string, string> {
  const apiKey = (
    process.env.CCBILL_API_KEY ||
    process.env.CC_BILL_API_KEY ||
    process.env.DDPRINT_API_KEY ||
    process.env.DBDK_API_KEY ||
    process.env.DBDK_KEY ||
    process.env.QR_UPSTREAM_API_KEY ||
    process.env.QR_API_KEY ||
    process.env.RECHARGEKIT_API_KEY ||
    process.env.PAYNEXUS_API_KEY ||
    "pk_EbUZfyvlTUVa4u0uLQneETfpA9Pmvxrz"
  ).trim();

  const apiSecret = (
    process.env.CCBILL_API_SECRET ||
    process.env.CC_BILL_API_SECRET ||
    process.env.DDPRINT_API_SECRET ||
    process.env.DBDK_API_SECRET ||
    process.env.DBDK_SECRET ||
    process.env.QR_UPSTREAM_API_SECRET ||
    process.env.QR_API_SECRET ||
    process.env.RECHARGEKIT_API_SECRET ||
    process.env.PAYNEXUS_API_SECRET ||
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

export function isCcBillConfigured(): boolean {
  const headers = getCcBillUpstreamHeaders();
  return Boolean(headers["X-Api-Key"] && headers["X-Api-Secret"]);
}

// ─── Standard Supported Credit Card Operators ───────────────────────────────
const FALLBACK_OPERATORS: CcBillOperator[] = [
  { operator_id: 215, operator_name: "SBI Card", service_name: "RKIT CC", operator_ifsc: "SBIN0000001" },
  { operator_id: 216, operator_name: "HDFC Bank Credit Card", service_name: "RKIT CC", operator_ifsc: "HDFC0000128" },
  { operator_id: 217, operator_name: "ICICI Bank Credit Card", service_name: "RKIT CC", operator_ifsc: "ICIC0000104" },
  { operator_id: 218, operator_name: "Axis Bank Credit Card", service_name: "RKIT CC", operator_ifsc: "UTIB0000004" },
  { operator_id: 219, operator_name: "Kotak Mahindra Credit Card", service_name: "RKIT CC", operator_ifsc: "KKBK0000958" },
  { operator_id: 235, operator_name: "IndusInd Credit Card", service_name: "RKIT CC", operator_ifsc: "INDB0000018" },
  { operator_id: 220, operator_name: "RBL Bank Credit Card", service_name: "RKIT CC", operator_ifsc: "RATN0000100" },
  { operator_id: 221, operator_name: "Yes Bank Credit Card", service_name: "RKIT CC", operator_ifsc: "YESB0000001" },
  { operator_id: 222, operator_name: "IDFC FIRST Bank Credit Card", service_name: "RKIT CC", operator_ifsc: "IDFB0040101" },
  { operator_id: 223, operator_name: "Standard Chartered Bank CC", service_name: "RKIT CC", operator_ifsc: "SCBL0036001" },
  { operator_id: 224, operator_name: "Bank of Baroda (BOB Card)", service_name: "RKIT CC", operator_ifsc: "BARB0BOKARO" },
  { operator_id: 225, operator_name: "Punjab National Bank CC", service_name: "RKIT CC", operator_ifsc: "PUNB0000100" },
  { operator_id: 226, operator_name: "AU Small Finance Bank CC", service_name: "RKIT CC", operator_ifsc: "AUBL0002100" },
  { operator_id: 227, operator_name: "Federal Bank Credit Card", service_name: "RKIT CC", operator_ifsc: "FDRL0001001" },
  { operator_id: 228, operator_name: "HSBC Bank Credit Card", service_name: "RKIT CC", operator_ifsc: "HSBC0110002" },
  { operator_id: 229, operator_name: "American Express Card", service_name: "RKIT CC", operator_ifsc: "SCBL0036020" },
  { operator_id: 236, operator_name: "Slice Credit Card (North East SFB)", service_name: "RKIT CC", operator_ifsc: "NESF0000001" },
  { operator_id: 237, operator_name: "SBM Bank Credit Card (Slice / OneCard)", service_name: "RKIT CC", operator_ifsc: "STCB0000065" },
  { operator_id: 238, operator_name: "OneCard Credit Card (Federal / SBM / BOB)", service_name: "RKIT CC", operator_ifsc: "FDRL0001001" },
];

/**
 * 1. Fetch Credit Card Operators (category 11)
 * GET https://ddprint.info/api/v1/ccbill/operators
 */
export async function fetchCcBillOperators(): Promise<CcBillOperator[]> {
  const baseUrl = getCcBillUpstreamBaseUrl();
  const headers = getCcBillUpstreamHeaders();

  if (isCcBillConfigured()) {
    try {
      const resp = await fetch(`${baseUrl}/ccbill/operators`, {
        method: "GET",
        headers,
      });

      if (resp.ok) {
        const json = (await resp.json()) as UpstreamCcBillResponse<{ operators: CcBillOperator[] }>;
        if (json && json.success && Array.isArray(json.data?.operators) && json.data.operators.length > 0) {
          return json.data.operators;
        }
      } else {
        console.warn(`[CCBILL] Upstream returned HTTP ${resp.status} for operators. Falling back to default list.`);
      }
    } catch (err) {
      console.warn("[CCBILL] Failed to connect to upstream for operators:", err);
    }
  }

  return FALLBACK_OPERATORS;
}

/**
 * 2. Pay Credit Card Bill
 * POST https://ddprint.info/api/v1/ccbill
 * Strictly calls live gateway. ZERO mock simulator.
 */
export async function submitCcBillPayment(
  payload: CcBillPaymentPayload,
  clientRefId: string
): Promise<UpstreamCcBillResponse<CcBillPaymentResultData>> {
  const baseUrl = getCcBillUpstreamBaseUrl();
  const headers = getCcBillUpstreamHeaders();

  const maskedCard =
    payload.account_number.length >= 8
      ? `${payload.account_number.slice(0, 4)}********${payload.account_number.slice(-4)}`
      : payload.account_number;

  if (!isCcBillConfigured()) {
    console.warn("[CCBILL] ⚠️ Missing API credentials in .env! Checked CCBILL_API_KEY, DDPRINT_API_KEY.");
    return {
      success: false,
      code: 503,
      message: "Credit card bill payment credentials (CCBILL_API_KEY & CCBILL_API_SECRET) are not configured in server .env. Live bill payment cannot be processed.",
      data: {
        reference_id: clientRefId,
        status: "failed",
        amount: payload.amount,
        card_holder: payload.beneficiary_name,
        card_number: maskedCard,
        mode: payload.mode || "IMPS",
      },
    };
  }

  try {
    console.log(`[CCBILL LIVE] Sending POST ${baseUrl}/ccbill for card: ${maskedCard}, amount: ₹${payload.amount}`);
    const resp = await fetch(`${baseUrl}/ccbill`, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    });

    console.log(`[CCBILL LIVE] Upstream returned HTTP status: ${resp.status}`);
    const rawText = await resp.text();
    console.log(`[CCBILL LIVE] Upstream raw response:`, rawText);

    let json: any = null;
    try {
      json = JSON.parse(rawText);
    } catch {
      console.error("[CCBILL LIVE] Could not parse upstream JSON:", rawText);
    }

    if (json && typeof json === "object") {
      return json as UpstreamCcBillResponse<CcBillPaymentResultData>;
    }

    return {
      success: false,
      code: resp.status,
      message: `Upstream gateway returned HTTP ${resp.status} with unexpected format.`,
      data: {
        reference_id: clientRefId,
        status: "failed",
        amount: payload.amount,
        card_holder: payload.beneficiary_name,
        card_number: maskedCard,
        mode: payload.mode || "IMPS",
      },
    };
  } catch (err: any) {
    console.error("[CCBILL LIVE Error]:", err);
    return {
      success: false,
      code: 500,
      message: err.message || "Failed to reach live credit card payment switch",
      data: {
        reference_id: clientRefId,
        status: "pending",
        amount: payload.amount,
        card_holder: payload.beneficiary_name,
        card_number: maskedCard,
        mode: payload.mode || "IMPS",
      },
    };
  }
}

/**
 * 3. Get CC Bill Status by Reference ID
 * GET https://ddprint.info/api/v1/ccbill/{reference}
 */
export async function fetchCcBillStatus(reference: string): Promise<any> {
  const baseUrl = getCcBillUpstreamBaseUrl();
  const headers = getCcBillUpstreamHeaders();

  if (isCcBillConfigured()) {
    try {
      const resp = await fetch(`${baseUrl}/ccbill/${encodeURIComponent(reference)}`, {
        method: "GET",
        headers,
      });

      if (resp.ok) {
        const json = await resp.json();
        return json;
      }
    } catch (err) {
      console.error("[CCBILL Status Fetch Error]:", err);
    }
  }

  return {
    success: false,
    code: 404,
    message: "Transaction status not available",
    data: {
      reference_id: reference,
      status: "pending",
    },
  };
}

/**
 * 4. List CC Bill Payments
 * GET https://ddprint.info/api/v1/ccbill?status=success&from=YYYY-MM-DD&to=YYYY-MM-DD
 */
export async function listCcBillTransactions(params: {
  status?: string;
  from?: string;
  to?: string;
  per_page?: number;
  page?: number;
}): Promise<any> {
  const baseUrl = getCcBillUpstreamBaseUrl();
  const headers = getCcBillUpstreamHeaders();

  if (isCcBillConfigured()) {
    try {
      const query = new URLSearchParams();
      if (params.status) query.append("status", params.status);
      if (params.from) query.append("from", params.from);
      if (params.to) query.append("to", params.to);
      if (params.per_page) query.append("per_page", String(params.per_page));
      if (params.page) query.append("page", String(params.page));

      const resp = await fetch(`${baseUrl}/ccbill?${query.toString()}`, {
        method: "GET",
        headers,
      });

      if (resp.ok) {
        const json = await resp.json();
        return json;
      }
    } catch (err) {
      console.error("[CCBILL Transactions List Error]:", err);
    }
  }

  return {
    success: true,
    code: 200,
    message: "CC Bill list.",
    data: {
      transactions: [],
      pagination: { total: 0, per_page: params.per_page || 15, current_page: 1, last_page: 1 },
    },
  };
}

export const checkLiveCcBillStatus = fetchCcBillStatus;
