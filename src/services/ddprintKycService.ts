import dns from "dns";

// Prefer IPv4 to avoid IPv6 timeouts on Linux VPS
try {
  dns.setDefaultResultOrder("ipv4first");
} catch {}

export interface AadhaarGenerateOtpResult {
  reference_id: string;
  type: string;
  id_number: string;
  id_number_masked: string;
  status: string;
  charge_amount?: number;
  refunded?: boolean;
  wallet_balance?: number;
}

export interface AadhaarSubmitOtpResult {
  reference_id: string;
  type: string;
  id_number: string;
  id_number_masked: string;
  status: string;
  full_name: string;
  dob?: string;
  gender?: string;
  details?: {
    address?: {
      house?: string;
      street?: string;
      dist?: string;
      state?: string;
      country?: string;
    };
    zip?: string;
    care_of?: string | null;
  };
  charge_amount?: number;
  wallet_balance?: number;
}

export interface PanVerifyResult {
  reference_id: string;
  type: string;
  id_number: string;
  id_number_masked: string;
  status: string;
  full_name: string;
  dob?: string;
  gender?: string;
  details?: {
    category?: string;
    address?: {
      dist?: string;
      state?: string;
      pincode?: string;
    };
  };
  charge_amount?: number;
  wallet_balance?: number;
}

export interface KycApiResponse<T = any> {
  success: boolean;
  code: number;
  message: string;
  data: T;
}

export function normalizeKycBaseUrl(rawUrl: string): string {
  let url = (rawUrl || "").trim().replace(/\/+$/, "");
  if (!url) return "";
  // Ensure upstream base URL has /api/v1 if pointing to DBDK, DDPrint, or RechargeKit
  if (
    (url.includes("partner.dbdktechnology.com") || url.includes("ddprint.info") || url.includes("rechargekit.in")) &&
    !url.includes("/api/v1")
  ) {
    if (url.endsWith("/api")) {
      url = `${url}/v1`;
    } else {
      url = `${url}/api/v1`;
    }
  }
  return url;
}

export function getKycUpstreamCandidateUrls(): string[] {
  const custom = normalizeKycBaseUrl(process.env.KYC_UPSTREAM_URL || "");
  const dbdk = normalizeKycBaseUrl(process.env.DBDK_BASE_URL || process.env.DBDK_API_URL || process.env.QR_UPSTREAM_URL || "");
  const ddprint = normalizeKycBaseUrl(process.env.DDPRINT_BASE_URL || "");

  const candidates: string[] = [];
  // Primary live endpoint for DBDK KYC
  const primaryDbdk = "https://partner.dbdktechnology.com/api/v1";
  const fallbackDdprint = "https://ddprint.info/api/v1";

  if (custom) candidates.push(custom);
  if (!candidates.includes(primaryDbdk)) candidates.push(primaryDbdk);
  if (dbdk && !candidates.includes(dbdk)) candidates.push(dbdk);
  if (ddprint && !candidates.includes(ddprint)) candidates.push(ddprint);
  if (!candidates.includes(fallbackDdprint)) candidates.push(fallbackDdprint);

  return candidates;
}

export function getKycUpstreamBaseUrl(): string {
  const candidates = getKycUpstreamCandidateUrls();
  return candidates[0] || "https://partner.dbdktechnology.com/api/v1";
}

export function getKycUpstreamHeaders(): Record<string, string> {
  const apiKey = (
    process.env.KYC_API_KEY ||
    process.env.DBDK_API_KEY ||
    process.env.DBDK_KEY ||
    process.env.QR_UPSTREAM_API_KEY ||
    process.env.QR_API_KEY ||
    process.env.CCBILL_API_KEY ||
    process.env.DDPRINT_API_KEY ||
    process.env.PENNYDROP_API_KEY ||
    ""
  ).trim();

  const apiSecret = (
    process.env.KYC_API_SECRET ||
    process.env.DBDK_API_SECRET ||
    process.env.DBDK_SECRET ||
    process.env.QR_UPSTREAM_API_SECRET ||
    process.env.QR_API_SECRET ||
    process.env.CCBILL_API_SECRET ||
    process.env.DDPRINT_API_SECRET ||
    process.env.PENNYDROP_API_SECRET ||
    ""
  ).trim();

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  };
  if (apiKey) headers["X-Api-Key"] = apiKey;
  if (apiSecret) headers["X-Api-Secret"] = apiSecret;

  return headers;
}

class DdprintKycService {
  private async dispatchKyc<T>(
    endpointPath: string,
    options: { method: "GET" | "POST"; body?: any; label: string }
  ): Promise<KycApiResponse<T>> {
    const candidates = getKycUpstreamCandidateUrls();
    const headers = getKycUpstreamHeaders();

    if (!headers["X-Api-Key"]) {
      console.warn(`[KYC Dispatch] Missing API key in .env (DBDK_API_KEY / KYC_API_KEY). Check upstream configuration.`);
    }

    let lastError: any = null;
    let lastStatus: number = 0;

    for (const baseUrl of candidates) {
      const cleanPath = endpointPath.startsWith("/") ? endpointPath : `/${endpointPath}`;
      const url = `${baseUrl}${cleanPath}`;
      console.log(`[KYC Dispatch] Attempting ${options.label} via: ${url}`);

      try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 15000);

        const res = await fetch(url, {
          method: options.method,
          headers,
          body: options.body ? JSON.stringify(options.body) : undefined,
          signal: controller.signal,
        });
        clearTimeout(timeoutId);

        const text = await res.text();
        let json: any = null;
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }

        console.log(`[KYC Dispatch] Upstream response from ${url} [Status: ${res.status}]:`, json || text);

        if (res.ok && json?.success) {
          return {
            success: true,
            code: json.code || res.status,
            message: json.message || "Operation successful.",
            data: json.data,
          };
        }

        // 404 means the route doesn't exist on this candidate host -> failover to next host
        if (res.status === 404) {
          console.warn(`[KYC Dispatch 404] Host ${baseUrl} returned 404 Endpoint not found. Failing over to next host...`);
          lastError = new Error(json?.message || json?.error || "Endpoint not found on provider");
          lastStatus = 404;
          continue;
        }

        // Business/Validation error returned by provider (e.g., Invalid Aadhaar, Insufficient upstream balance)
        const errorMsg = json?.message || json?.error || `Verification failed (Status ${res.status})`;
        throw new Error(errorMsg);
      } catch (err: any) {
        if (err.name === "AbortError") {
          console.warn(`[KYC Dispatch Timeout] Request timed out on ${url}. Failing over to next host...`);
          lastError = new Error("Upstream KYC request timed out. Please try again.");
          continue;
        }

        if (lastStatus !== 404 && !err.message.includes("fetch failed") && !err.message.includes("ECONNREFUSED")) {
          throw err;
        }
        lastError = err;
      }
    }

    throw lastError || new Error("Failed to communicate with KYC verification provider.");
  }

  /**
   * 1. POST /kyc/aadhaar/generate-otp
   * Sends OTP to the mobile linked with Aadhaar.
   */
  async generateAadhaarOtp(aadhaarNumber: string): Promise<KycApiResponse<AadhaarGenerateOtpResult>> {
    const cleanAadhaar = String(aadhaarNumber || "").replace(/\D/g, "");
    if (cleanAadhaar.length !== 12) {
      throw new Error("Invalid Aadhaar number. Must be exactly 12 digits.");
    }

    return this.dispatchKyc<AadhaarGenerateOtpResult>("/kyc/aadhaar/generate-otp", {
      method: "POST",
      body: { aadhaar_number: cleanAadhaar },
      label: `generateAadhaarOtp (XXXXXXXX${cleanAadhaar.slice(-4)})`,
    });
  }

  /**
   * 2. POST /kyc/aadhaar/submit-otp
   * Verifies OTP using reference_id.
   */
  async submitAadhaarOtp(referenceId: string, otp: string): Promise<KycApiResponse<AadhaarSubmitOtpResult>> {
    const cleanRef = String(referenceId || "").trim();
    const cleanOtp = String(otp || "").trim();

    if (!cleanRef || !cleanOtp) {
      throw new Error("Both reference_id and otp are required.");
    }

    return this.dispatchKyc<AadhaarSubmitOtpResult>("/kyc/aadhaar/submit-otp", {
      method: "POST",
      body: { reference_id: cleanRef, otp: cleanOtp },
      label: `submitAadhaarOtp (${cleanRef})`,
    });
  }

  /**
   * 3. POST /kyc/pan
   * Verifies PAN number (PAN Advance).
   */
  async verifyPan(panNumber: string): Promise<KycApiResponse<PanVerifyResult>> {
    const cleanPan = String(panNumber || "").trim().toUpperCase();
    const panRegex = /^[A-Z]{5}[0-9]{4}[A-Z]{1}$/;

    if (!panRegex.test(cleanPan)) {
      throw new Error("Invalid PAN format. Must be 10 characters (e.g. ABCDE1234F).");
    }

    return this.dispatchKyc<PanVerifyResult>("/kyc/pan", {
      method: "POST",
      body: { pan_number: cleanPan },
      label: `verifyPan (XXXXXX${cleanPan.slice(-4)})`,
    });
  }

  /**
   * 4. GET /kyc/:reference
   */
  async getVerification(reference: string): Promise<KycApiResponse<any>> {
    const cleanRef = String(reference || "").trim();
    return this.dispatchKyc<any>(`/kyc/${encodeURIComponent(cleanRef)}`, {
      method: "GET",
      label: `getVerification (${cleanRef})`,
    });
  }

  /**
   * 5. GET /kyc
   */
  async listVerifications(params: {
    type?: string;
    status?: string;
    from?: string;
    to?: string;
    per_page?: number;
  }): Promise<KycApiResponse<any>> {
    const q = new URLSearchParams();
    if (params.type) q.append("type", params.type);
    if (params.status) q.append("status", params.status);
    if (params.from) q.append("from", params.from);
    if (params.to) q.append("to", params.to);
    if (params.per_page) q.append("per_page", String(params.per_page));

    const endpoint = `/kyc?${q.toString()}`;
    return this.dispatchKyc<any>(endpoint, {
      method: "GET",
      label: "listVerifications",
    });
  }
}

export const ddprintKycService = new DdprintKycService();
