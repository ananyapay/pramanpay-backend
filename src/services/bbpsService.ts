import crypto from "crypto";
import dns from "dns";

// Ensure IPv4 resolution first to prevent datacenter IPv6 blocks
try {
  dns.setDefaultResultOrder("ipv4first");
} catch {}

export interface BbpsInputParam {
  paramName: string;
  dataType?: string;
  minLength?: string | number;
  maxLength?: string | number;
  optional?: boolean;
}

export interface BbpsOperator {
  biller_id: string;
  biller_name: string;
  biller_category: string;
  biller_adhoc?: boolean;
  fetch_requirement?: string;
  input_params: BbpsInputParam[];
}

export interface BbpsFetchPayload {
  biller_id: string;
  customer_mobile: string;
  biller_adhoc?: boolean;
  input_params: Array<{ paramName: string; paramValue: string }>;
  init_channel?: string;
  customer_email?: string;
}

export interface BbpsFetchResult {
  request_id: string;
  amount: number;
  billAmount?: number;
  isPaid?: boolean;
  amount_paise?: string;
  customer_name?: string;
  biller_name?: string;
  bill_date?: string;
  due_date?: string;
  min_bill_amount?: number;
  max_bill_amount?: number;
  biller_response?: {
    billAmount?: string | number;
    billNumber?: string;
    customerName?: string;
    billDate?: string;
    dueDate?: string;
    billPeriod?: string;
    billerName?: string;
    minBillAmount?: number;
    maxBillAmount?: number;
  };
  additional_info?: Record<string, any>;
}

export interface BbpsPayPayload {
  biller_id: string;
  biller_name?: string;
  customer_mobile: string;
  amount: number;
  input_params: Array<{ paramName: string; paramValue: string }>;
  fetch_request_id?: string;
  biller_response?: Record<string, any>;
  additional_info?: Record<string, any>;
  payment_mode?: string;
  remitter_name?: string;
  customer_pan?: string;
  customer_aadhaar?: string;
  biller_adhoc?: boolean;
}

export interface BbpsPayResult {
  reference_id: string;
  request_id?: string;
  txn_ref_id?: string;
  status: "success" | "pending" | "failed" | string;
  amount: number;
  charge_amount?: number;
  total_deducted?: number;
  wallet_balance?: number;
}

// ─── Upstream Configuration ──────────────────────────────────────────────────
export function getBbpsUpstreamBaseUrl(): string {
  let url = (
    process.env.BBPS_UPSTREAM_URL ||
    process.env.DBDK_BASE_URL ||
    process.env.DBDK_API_URL ||
    process.env.QR_UPSTREAM_URL ||
    process.env.QR_BASE_URL ||
    process.env.BILLAVENUE_BASE_URL ||
    process.env.BILLAVENUE_API_URL ||
    process.env.CCBILL_UPSTREAM_URL ||
    "https://partner.dbdktechnology.com/api/v1"
  ).trim();

  if (url.includes("ddprint.info") || url.includes("rechargekit.in")) {
    url = process.env.QR_UPSTREAM_URL || process.env.DBDK_BASE_URL || "https://partner.dbdktechnology.com/api/v1";
  }

  return url.replace(/\/+$/, "");
}

export function getBbpsUpstreamHeaders(): Record<string, string> {
  const apiKey = (
    process.env.BBPS_API_KEY ||
    process.env.BBPS_KEY ||
    process.env.BILLAVENUE_API_KEY ||
    process.env.BILLAVENUE_KEY ||
    process.env.DDPRINT_API_KEY ||
    process.env.CCBILL_API_KEY ||
    process.env.CC_BILL_API_KEY ||
    process.env.DBDK_API_KEY ||
    process.env.DBDK_KEY ||
    process.env.QR_UPSTREAM_API_KEY ||
    process.env.QR_API_KEY ||
    process.env.RECHARGEKIT_API_KEY ||
    process.env.PAYNEXUS_API_KEY ||
    "pk_EbUZfyvlTUVa4u0uLQneETfpA9Pmvxrz"
  ).trim();

  const apiSecret = (
    process.env.BBPS_API_SECRET ||
    process.env.BBPS_SECRET ||
    process.env.BILLAVENUE_API_SECRET ||
    process.env.BILLAVENUE_SECRET ||
    process.env.DDPRINT_API_SECRET ||
    process.env.CCBILL_API_SECRET ||
    process.env.CC_BILL_API_SECRET ||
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
  if (apiKey) headers["X-Api-Key"] = apiKey;
  if (apiSecret) headers["X-Api-Secret"] = apiSecret;

  return headers;
}

export function isBbpsConfigured(): boolean {
  const headers = getBbpsUpstreamHeaders();
  return Boolean(headers["X-Api-Key"] && headers["X-Api-Secret"]);
}

// ─── Standard Credit Card Billers (Official BBPS Biller IDs) ─────────────────
const FALLBACK_CREDIT_CARD_OPERATORS: BbpsOperator[] = [
  {
    biller_id: "SBIC00000NAT01",
    biller_name: "SBI Card",
    biller_category: "Credit Card",
    biller_adhoc: true,
    fetch_requirement: "MANDATORY",
    input_params: [
      { paramName: "Last 4 Digits of Card", dataType: "NUMERIC", minLength: "4", maxLength: "4" },
      { paramName: "Mobile Number", dataType: "NUMERIC", minLength: "10", maxLength: "10" },
    ],
  },
  {
    biller_id: "HDFC00000NAT01",
    biller_name: "HDFC Bank Credit Card",
    biller_category: "Credit Card",
    biller_adhoc: true,
    fetch_requirement: "MANDATORY",
    input_params: [
      { paramName: "Last 4 Digits of Card", dataType: "NUMERIC", minLength: "4", maxLength: "4" },
      { paramName: "Mobile Number", dataType: "NUMERIC", minLength: "10", maxLength: "10" },
    ],
  },
  {
    biller_id: "ICIC00000NAT01",
    biller_name: "ICICI Bank Credit Card",
    biller_category: "Credit Card",
    biller_adhoc: true,
    fetch_requirement: "MANDATORY",
    input_params: [
      { paramName: "Last 4 Digits of Card", dataType: "NUMERIC", minLength: "4", maxLength: "4" },
      { paramName: "Mobile Number", dataType: "NUMERIC", minLength: "10", maxLength: "10" },
    ],
  },
  {
    biller_id: "UTIB00000NAT01",
    biller_name: "Axis Bank Credit Card",
    biller_category: "Credit Card",
    biller_adhoc: true,
    fetch_requirement: "MANDATORY",
    input_params: [
      { paramName: "Last 4 Digits of Card", dataType: "NUMERIC", minLength: "4", maxLength: "4" },
      { paramName: "Mobile Number", dataType: "NUMERIC", minLength: "10", maxLength: "10" },
    ],
  },
  {
    biller_id: "KOTK00000NAT01",
    biller_name: "Kotak Mahindra Credit Card",
    biller_category: "Credit Card",
    biller_adhoc: true,
    fetch_requirement: "MANDATORY",
    input_params: [
      { paramName: "Last 4 Digits of Card", dataType: "NUMERIC", minLength: "4", maxLength: "4" },
      { paramName: "Mobile Number", dataType: "NUMERIC", minLength: "10", maxLength: "10" },
    ],
  },
  {
    biller_id: "INDB00000NAT01",
    biller_name: "IndusInd Credit Card",
    biller_category: "Credit Card",
    biller_adhoc: true,
    fetch_requirement: "MANDATORY",
    input_params: [
      { paramName: "Last 4 Digits of Card", dataType: "NUMERIC", minLength: "4", maxLength: "4" },
      { paramName: "Mobile Number", dataType: "NUMERIC", minLength: "10", maxLength: "10" },
    ],
  },
  {
    biller_id: "RBL000000NAT01",
    biller_name: "RBL Bank Credit Card",
    biller_category: "Credit Card",
    biller_adhoc: true,
    fetch_requirement: "MANDATORY",
    input_params: [
      { paramName: "Last 4 Digits of Card", dataType: "NUMERIC", minLength: "4", maxLength: "4" },
      { paramName: "Mobile Number", dataType: "NUMERIC", minLength: "10", maxLength: "10" },
    ],
  },
  {
    biller_id: "BARB00000NAT01",
    biller_name: "Bank of Baroda (BOB Card)",
    biller_category: "Credit Card",
    biller_adhoc: true,
    fetch_requirement: "MANDATORY",
    input_params: [
      { paramName: "Last 4 Digits of Card", dataType: "NUMERIC", minLength: "4", maxLength: "4" },
      { paramName: "Mobile Number", dataType: "NUMERIC", minLength: "10", maxLength: "10" },
    ],
  },
  {
    biller_id: "PUNB00000NAT01",
    biller_name: "Punjab National Bank CC",
    biller_category: "Credit Card",
    biller_adhoc: true,
    fetch_requirement: "MANDATORY",
    input_params: [
      { paramName: "Last 4 Digits of Card", dataType: "NUMERIC", minLength: "4", maxLength: "4" },
      { paramName: "Mobile Number", dataType: "NUMERIC", minLength: "10", maxLength: "10" },
    ],
  },
  {
    biller_id: "AUBL00000NAT01",
    biller_name: "AU Small Finance Bank CC",
    biller_category: "Credit Card",
    biller_adhoc: true,
    fetch_requirement: "MANDATORY",
    input_params: [
      { paramName: "Last 4 Digits of Card", dataType: "NUMERIC", minLength: "4", maxLength: "4" },
      { paramName: "Mobile Number", dataType: "NUMERIC", minLength: "10", maxLength: "10" },
    ],
  },
  {
    biller_id: "FDRL00000NAT01",
    biller_name: "Federal Bank Credit Card",
    biller_category: "Credit Card",
    biller_adhoc: true,
    fetch_requirement: "MANDATORY",
    input_params: [
      { paramName: "Last 4 Digits of Card", dataType: "NUMERIC", minLength: "4", maxLength: "4" },
      { paramName: "Mobile Number", dataType: "NUMERIC", minLength: "10", maxLength: "10" },
    ],
  },
  {
    biller_id: "SCBL00000NAT01",
    biller_name: "Standard Chartered Bank CC",
    biller_category: "Credit Card",
    biller_adhoc: true,
    fetch_requirement: "MANDATORY",
    input_params: [
      { paramName: "Last 4 Digits of Card", dataType: "NUMERIC", minLength: "4", maxLength: "4" },
      { paramName: "Mobile Number", dataType: "NUMERIC", minLength: "10", maxLength: "10" },
    ],
  },
  {
    biller_id: "AMEX00000NAT01",
    biller_name: "American Express Card",
    biller_category: "Credit Card",
    biller_adhoc: true,
    fetch_requirement: "MANDATORY",
    input_params: [
      { paramName: "Last 4 Digits of Card", dataType: "NUMERIC", minLength: "4", maxLength: "4" },
      { paramName: "Mobile Number", dataType: "NUMERIC", minLength: "10", maxLength: "10" },
    ],
  },
  {
    biller_id: "YESB00000NAT01",
    biller_name: "Yes Bank Credit Card",
    biller_category: "Credit Card",
    biller_adhoc: true,
    fetch_requirement: "MANDATORY",
    input_params: [
      { paramName: "Last 4 Digits of Card", dataType: "NUMERIC", minLength: "4", maxLength: "4" },
      { paramName: "Mobile Number", dataType: "NUMERIC", minLength: "10", maxLength: "10" },
    ],
  },
  {
    biller_id: "IDFB00000NAT01",
    biller_name: "IDFC FIRST Bank CC",
    biller_category: "Credit Card",
    biller_adhoc: true,
    fetch_requirement: "MANDATORY",
    input_params: [
      { paramName: "Last 4 Digits of Card", dataType: "NUMERIC", minLength: "4", maxLength: "4" },
      { paramName: "Mobile Number", dataType: "NUMERIC", minLength: "10", maxLength: "10" },
    ],
  },
  {
    biller_id: "NESF00000NAT01",
    biller_name: "Slice Credit Card (North East SFB)",
    biller_category: "Credit Card",
    biller_adhoc: true,
    fetch_requirement: "MANDATORY",
    input_params: [
      { paramName: "Last 4 Digits of Card", dataType: "NUMERIC", minLength: "4", maxLength: "4" },
      { paramName: "Mobile Number", dataType: "NUMERIC", minLength: "10", maxLength: "10" },
    ],
  },
  {
    biller_id: "SBMB00000NATX5",
    biller_name: "SBM Bank Credit Card (Slice / OneCard)",
    biller_category: "Credit Card",
    biller_adhoc: true,
    fetch_requirement: "MANDATORY",
    input_params: [
      { paramName: "Last 4 Digits of Card", dataType: "NUMERIC", minLength: "4", maxLength: "4" },
      { paramName: "Mobile Number", dataType: "NUMERIC", minLength: "10", maxLength: "10" },
    ],
  },
];

/**
 * 1. GET /bbps/operators?category=Credit Card
 * Fetches BBPS biller list from Bharat BillPay switch
 */
export async function fetchBbpsOperators(category: string = "Credit Card"): Promise<BbpsOperator[]> {
  const baseUrl = getBbpsUpstreamBaseUrl();
  const headers = getBbpsUpstreamHeaders();

  if (isBbpsConfigured()) {
    try {
      const url = `${baseUrl}/bbps/operators?category=${encodeURIComponent(category)}`;
      const resp = await fetch(url, { method: "GET", headers });
      if (resp.ok) {
        const json: any = await resp.json();
        const list = json?.data?.operators || json?.operators;
        if (Array.isArray(list) && list.length > 0) {
          return list;
        }
      } else {
        console.warn(`[BBPS Operators] Upstream HTTP ${resp.status}`);
      }
    } catch (err) {
      console.warn("[BBPS Operators] Upstream fetch error:", err);
    }
  }

  // Return standard BBPS Credit Card billers
  return FALLBACK_CREDIT_CARD_OPERATORS;
}

/**
 * 2. POST /bbps/fetch
 * Fetch live outstanding bill from Bharat BillPay switch
 */
export async function fetchBbpsBill(payload: BbpsFetchPayload): Promise<{
  success: boolean;
  code: number;
  message: string;
  data: BbpsFetchResult;
}> {
  const baseUrl = getBbpsUpstreamBaseUrl();
  const headers = getBbpsUpstreamHeaders();

  if (!isBbpsConfigured()) {
    console.warn("[BBPS] ⚠️ Missing API credentials in .env! Checked BBPS_API_KEY, BILLAVENUE_API_KEY, DDPRINT_API_KEY.");
    return {
      success: false,
      code: 503,
      message: "BBPS API credentials are not configured in server .env. Please configure BBPS_API_KEY & BBPS_API_SECRET (or BILLAVENUE_API_KEY & BILLAVENUE_API_SECRET) to fetch live bills from the bank.",
      data: {
        request_id: `ERR_${Date.now()}`,
        amount: 0,
        amount_paise: "0",
      },
    };
  }

  try {
    console.log(`[BBPS LIVE Fetch] Dispatching POST ${baseUrl}/bbps/fetch for biller: ${payload.biller_id}, mobile: ${payload.customer_mobile}`);
    const reqBody = {
      biller_id: payload.biller_id,
      customer_mobile: payload.customer_mobile,
      biller_adhoc: Boolean(payload.biller_adhoc),
      input_params: payload.input_params,
      init_channel: payload.init_channel || "AGT",
      customer_email: payload.customer_email || undefined,
    };

    const resp = await fetch(`${baseUrl}/bbps/fetch`, {
      method: "POST",
      headers,
      body: JSON.stringify(reqBody),
    });

    console.log(`[BBPS LIVE Fetch] Upstream returned HTTP status: ${resp.status}`);
    const rawText = await resp.text();
    console.log(`[BBPS LIVE Fetch] Upstream raw response:`, rawText);

    let json: any = null;
    try {
      json = JSON.parse(rawText);
    } catch {
      console.error("[BBPS LIVE Fetch] Upstream response could not be parsed as JSON:", rawText);
    }

    if (resp.ok && json && json.success !== false) {
      const rawData = json?.data || json;
      const bResp = rawData?.biller_response || rawData?.billerResponse || {};

      // Real bank customer name (NEVER mock card number or fake string)
            // Real bank customer name (exhaustive upstream field checks)
      const bankCustomerName =
        rawData.customer_name ||
        rawData.customerName ||
        rawData.CustomerName ||
        rawData.name ||
        rawData.card_holder ||
        rawData.card_holder_name ||
        rawData.account_holder_name ||
        rawData.beneficiary_name ||
        bResp.customerName ||
        bResp.customer_name ||
        bResp.CustomerName ||
        bResp.name ||
        bResp.cardHolder ||
        null;

      const billDate =
        rawData.bill_date ||
        rawData.billDate ||
        rawData.BillDate ||
        bResp.billDate ||
        bResp.bill_date ||
        null;

      const dueDate =
        rawData.due_date ||
        rawData.dueDate ||
        rawData.DueDate ||
        bResp.dueDate ||
        bResp.due_date ||
        null;

      const billerName =
        rawData.biller_name ||
        rawData.billerName ||
        rawData.BillerName ||
        rawData.operator_name ||
        bResp.billerName ||
        bResp.biller_name ||
        FALLBACK_CREDIT_CARD_OPERATORS.find((o) => o.biller_id === payload.biller_id)?.biller_name ||
        payload.biller_id;

      // Extract real statement amount from bank (paise or rupees)
      let finalAmount = 0;
      if (rawData.amount !== undefined && rawData.amount !== null && !isNaN(Number(rawData.amount))) {
        finalAmount = Number(rawData.amount);
      } else if (bResp.amount !== undefined && bResp.amount !== null && !isNaN(Number(bResp.amount))) {
        finalAmount = Number(bResp.amount);
      } else if (rawData.bill_amount !== undefined && rawData.bill_amount !== null && !isNaN(Number(rawData.bill_amount))) {
        const rawBill = Number(rawData.bill_amount);
        finalAmount = rawBill > 0 && Number.isInteger(rawBill) ? rawBill / 100 : rawBill;
      } else if (bResp.billAmount !== undefined && bResp.billAmount !== null && !isNaN(Number(bResp.billAmount))) {
        const rawBill = Number(bResp.billAmount);
        finalAmount = rawBill > 0 && Number.isInteger(rawBill) ? rawBill / 100 : rawBill;
      }

      const minBillAmount =
        Number(
          rawData.min_bill_amount ||
            rawData.minimum_amount_due ||
            rawData.min_amount_due ||
            bResp.minBillAmount ||
            bResp.min_bill_amount ||
            0
        ) || undefined;

      const maxBillAmount =
        Number(
          rawData.max_bill_amount ||
            rawData.maximum_permissible_amount ||
            rawData.max_permissible_amount ||
            bResp.maxBillAmount ||
            bResp.max_bill_amount ||
            0
        ) || undefined;

      const isBillPaid =
        finalAmount === 0 &&
        (Number(minBillAmount || 0) === 0 || /paid|no.*due|zero.*due/i.test(json.message || ""));

      return {
        success: true,
        code: 200,
        message: isBillPaid
          ? "Card verified. No outstanding bill due / Bill already paid."
          : (json.message || "Card verified & live outstanding bill fetched successfully."),
        data: {
          request_id: rawData.request_id || rawData.requestId || `REQ_${Date.now()}`,
          amount: finalAmount,
          billAmount: finalAmount,
          isPaid: isBillPaid,
          amount_paise: rawData.amount_paise || String(Math.round(finalAmount * 100)),
          customer_name: bankCustomerName || undefined,
          biller_name: billerName,
          bill_date: billDate || undefined,
          due_date: dueDate || undefined,
          min_bill_amount: minBillAmount,
          max_bill_amount: maxBillAmount,
          // Preserve 100% untouched raw biller_response from upstream BillAvenue
          biller_response: bResp && Object.keys(bResp).length > 0 ? bResp : {
            customerName: bankCustomerName || undefined,
            billDate: billDate || undefined,
            dueDate: dueDate || undefined,
            billAmount: rawData.amount_paise || String(Math.round(finalAmount * 100)),
          },
          additional_info: rawData.additional_info || {},
        },
      };
    }

    return {
      success: false,
      code: json?.code || resp.status,
      message: json?.message || `Bank switch returned error (HTTP ${resp.status})`,
      data: json?.data || {
        request_id: `ERR_${Date.now()}`,
        amount: 0,
        amount_paise: "0",
      },
    };
  } catch (err: any) {
    console.error("[BBPS LIVE Fetch Error]:", err);
    return {
      success: false,
      code: 500,
      message: err.message || "Failed to connect to BBPS bill fetch gateway",
      data: {
        request_id: `ERR_${Date.now()}`,
        amount: 0,
        amount_paise: "0",
      },
    };
  }
}

/**
 * 3. POST /bbps/pay
 * Calls BillAvenue Bill Payment
 */
export async function payBbpsBill(
  payload: BbpsPayPayload,
  clientRefId: string
): Promise<{
  success: boolean;
  code: number;
  message: string;
  data: BbpsPayResult;
}> {
  const baseUrl = getBbpsUpstreamBaseUrl();
  const headers = getBbpsUpstreamHeaders();

  if (!isBbpsConfigured()) {
    return {
      success: false,
      code: 503,
      message: "BBPS API credentials are not configured in server .env. Live bill payment cannot be processed.",
      data: {
        reference_id: clientRefId,
        status: "failed",
        amount: payload.amount,
      },
    };
  }

  try {
    const mode = payload.payment_mode || "Internet Banking";
    console.log(`[BBPS LIVE Pay] Dispatching POST ${baseUrl}/bbps/pay for ref: ${clientRefId}, amount: ${payload.amount}, mode: ${mode}`);
    const reqBody = {
      reference_id: clientRefId,
      client_ref_id: clientRefId,
      biller_id: payload.biller_id,
      biller_name: payload.biller_name || undefined,
      biller_category: "Credit Card",
      customer_mobile: payload.customer_mobile,
      amount: payload.amount,
      amount_paise: String(Math.round(payload.amount * 100)),
      input_params: payload.input_params,
      fetch_request_id: payload.fetch_request_id,
      biller_response: payload.biller_response,
      additional_info: payload.additional_info,
      payment_mode: mode,
      remitter_name: payload.remitter_name,
      customer_pan: payload.customer_pan,
      customer_aadhaar: payload.customer_aadhaar,
      biller_adhoc: Boolean(payload.biller_adhoc),
    };
    console.log(`[BBPS LIVE Pay Request Body]:`, JSON.stringify(reqBody, null, 2));

    const resp = await fetch(`${baseUrl}/bbps/pay`, {
      method: "POST",
      headers,
      body: JSON.stringify(reqBody),
    });

    const json: any = await resp.json();
    console.log(`[BBPS LIVE Pay] Status: ${resp.status}, Response:`, JSON.stringify(json));

    if (resp.ok && json) {
      return json;
    }
    return {
      success: false,
      code: json?.code || resp.status,
      message:
        json?.message ||
        json?.error ||
        json?.data?.message ||
        json?.description ||
        `Upstream returned status ${resp.status}`,
      data: json?.data || {
        reference_id: clientRefId,
        status: "failed",
        amount: payload.amount,
      },
    };
  } catch (err: any) {
    console.error("[BBPS Pay Error]:", err);
    return {
      success: false,
      code: 500,
      message: err.message || "Failed to reach BBPS payment switch",
      data: {
        reference_id: clientRefId,
        status: "pending",
        amount: payload.amount,
      },
    };
  }
}

/**
 * 4. POST /bbps/{reference}/check-status
 * Live BillAvenue Transaction Status
 */
export async function checkBbpsStatus(referenceId: string): Promise<{
  success: boolean;
  code: number;
  message: string;
  data: { reference_id: string; status: string; txn_ref_id?: string };
}> {
  const baseUrl = getBbpsUpstreamBaseUrl();
  const headers = getBbpsUpstreamHeaders();

  if (isBbpsConfigured()) {
    try {
      const resp = await fetch(`${baseUrl}/bbps/${encodeURIComponent(referenceId)}/status`, {
        method: "GET",
        headers,
      });

      if (resp.ok) {
        const json: any = await resp.json();
        return json;
      }
    } catch (err) {
      console.error("[BBPS Status Check Error]:", err);
    }
  }

  return {
    success: false,
    code: 404,
    message: "BBPS transaction status not available",
    data: {
      reference_id: referenceId,
      status: "pending",
    },
  };
}
