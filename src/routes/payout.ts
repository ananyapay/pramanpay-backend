import { Router, Request, Response } from "express";
import fs from "fs";
import path from "path";
import { prisma } from "../index";
import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";
import { transactionRateLimiter } from "../middleware/rateLimit";
import { formatSafeErrorMessage } from "../middleware/security";
import { syncPendingPayoutTransactionsOnce } from "../services/payoutCron";
import { distributeHierarchyMargin } from "../services/hierarchyCommissionEngine";
import { resolveServiceChargeDetails, ResolvedChargeResult } from "../services/rateResolver";
import {
  readStoredBeneficiaries,
  writeStoredBeneficiaries,
  saveBeneficiaryForUser,
} from "../services/beneficiaryStore";
import { validateUserWalletLimit, consumeUserWalletLimit, refundUserWalletLimit } from "./limits";
import { executeAtomicTransactionRefund } from "../services/refundService";
import { isNightCutoffActiveForService } from "../services/nightCutoffService";
import { getSecuritySettings } from "../services/securitySettingsService";

const router = Router();

function getValidUpstreamUrl(): string {
  let url = (
    process.env.PAYOUT_UPSTREAM_URL ||
    process.env.ABHEEPAY_BASE_URL ||
    process.env.ABHEEPAY_API_URL ||
    process.env.ABHEEPAY_URL ||
    process.env.PAYOUT_BASE_URL ||
    "https://api.abheepay.com"
  ).trim();

  if (!url || url.includes("<") || url.includes(">") || url.includes("your-payout-provider")) {
    url = "https://api.abheepay.com";
  }
  try {
    const parsed = new URL(url);
    if (!parsed.protocol.startsWith("http")) {
      url = "https://api.abheepay.com";
    }
  } catch {
    url = "https://api.abheepay.com";
  }

  // Normalize by stripping any trailing slashes or subpaths if provided by user
  return url.replace(/\/api\/client\/payout\/?$/, "").replace(/\/api\/?$/, "").replace(/\/$/, "");
}

function getUpstreamHeaders(): Record<string, string> {
  const clientId = (
    process.env.PAYOUT_CLIENT_ID ||
    process.env.ABHEEPAY_CLIENT_ID ||
    process.env.CLIENT_ID ||
    ""
  ).trim();

  const clientSecret = (
    process.env.PAYOUT_CLIENT_PASSWORD ||
    process.env.PAYOUT_CLIENT_SECRET ||
    process.env.PAYOUT_ENCRYPTION_KEY ||
    process.env.ABHEEPAY_CLIENT_SECRET ||
    process.env.ABHEEPAY_CLIENT_PASSWORD ||
    process.env.ABHEEPAY_SECRET_KEY ||
    process.env.CLIENT_SECRET ||
    ""
  ).trim();

  const apiKey = (
    process.env.PAYOUT_API_KEY ||
    process.env.ABHEEPAY_API_KEY ||
    process.env.ABHEEPAY_TOKEN ||
    process.env.API_KEY ||
    ""
  ).trim();

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "Accept": "application/json",
  };

  if (clientId) {
    headers["x-client-id"] = clientId;
  }
  if (clientSecret) {
    headers["x-client-password"] = clientSecret;
  }
  if (apiKey) {
    headers["Authorization"] = apiKey.startsWith("Bearer ") ? apiKey : `Bearer ${apiKey}`;
    headers["x-api-key"] = apiKey;
  }

  return headers;
}

// Helper to dispatch upstream calls with optional static proxy support
async function dispatchUpstreamFetch(url: string, init: any = {}): Promise<any> {
  const proxyUrl =
    process.env.PAYOUT_PROXY_URL ||
    process.env.FIXIE_URL ||
    process.env.QUOTAGUARDSTATIC_URL ||
    process.env.HTTP_PROXY ||
    process.env.HTTPS_PROXY;

  if (proxyUrl) {
    try {
      const undiciModule: any = await (Function('return import("undici")')().catch(() => null));
      if (undiciModule && undiciModule.ProxyAgent) {
        init.dispatcher = new undiciModule.ProxyAgent(proxyUrl);
      }
    } catch (e) {
      console.warn("[Payout Proxy] Could not initialize ProxyAgent:", e);
    }
  }

  return fetch(url, init);
}

// Standard banks supported by Payout
export const PAYOUT_BANKS = [
  { code: "1", name: "State Bank Of India" },
  { code: "2", name: "Punjab National Bank" },
  { code: "3", name: "HDFC Bank" },
  { code: "4", name: "ICICI Bank" },
  { code: "5", name: "Axis Bank" },
  { code: "6", name: "Bank of Baroda" },
  { code: "7", name: "Kotak Mahindra Bank" },
  { code: "8", name: "Canara Bank" },
  { code: "9", name: "Union Bank of India" },
  { code: "10", name: "Bank of India" },
  { code: "11", name: "IndusInd Bank" },
  { code: "12", name: "Federal Bank" },
  { code: "13", name: "IDBI Bank" },
  { code: "14", name: "Yes Bank" },
  { code: "15", name: "Central Bank of India" },
  { code: "16", name: "Indian Bank" },
  { code: "17", name: "UCO Bank" },
  { code: "18", name: "Bank of Maharashtra" },
  { code: "19", name: "Punjab & Sind Bank" },
  { code: "20", name: "RBL Bank" },
  { code: "21", name: "South Indian Bank" },
  { code: "22", name: "Bandhan Bank" },
  { code: "23", name: "IDFC First Bank" },
  { code: "24", name: "Au Small Finance Bank" },
  { code: "25", name: "Equitas Small Finance Bank" },
];

// Standard state codes supported by Payout
export const PAYOUT_STATES = [
  { code: "DL", name: "Delhi" },
  { code: "MH", name: "Maharashtra" },
  { code: "UP", name: "Uttar Pradesh" },
  { code: "KA", name: "Karnataka" },
  { code: "HR", name: "Haryana" },
  { code: "WB", name: "West Bengal" },
  { code: "TN", name: "Tamil Nadu" },
  { code: "GJ", name: "Gujarat" },
  { code: "RJ", name: "Rajasthan" },
  { code: "MP", name: "Madhya Pradesh" },
  { code: "BR", name: "Bihar" },
  { code: "AP", name: "Andhra Pradesh" },
  { code: "TG", name: "Telangana" },
  { code: "KL", name: "Kerala" },
  { code: "PB", name: "Punjab" },
  { code: "OR", name: "Odisha" },
  { code: "JH", name: "Jharkhand" },
  { code: "AS", name: "Assam" },
  { code: "CH", name: "Chandigarh" },
  { code: "UK", name: "Uttarakhand" },
  { code: "GA", name: "Goa" },
  { code: "HP", name: "Himachal Pradesh" },
  { code: "JK", name: "Jammu and Kashmir" },
  { code: "TR", name: "Tripura" },
];

// Standard payment purposes supported by Payout
export const PAYOUT_PURPOSES = [
  { code: "1", name: "Salary Payment" },
  { code: "2", name: "Vendor Payment" },
  { code: "3", name: "Utility / Bill Payment" },
  { code: "4", name: "Customer Refund" },
  { code: "5", name: "Disbursement" },
  { code: "6", name: "Business Expense" },
  { code: "7", name: "Commission Payout" },
  { code: "8", name: "Rental Payment" },
];

export interface PayoutChargeRange {
  id: string;
  minAmount: number;
  maxAmount: number;
  rateType: "FLAT_FEE" | "PERCENT";
  rateValue: number;
  newRate?: number | null;
  sortOrder: number;
  status: "Active" | "Inactive";
}

// Configurable Payout Charge Ranges (Default Dynamic Mode)
export let PAYOUT_CHARGE_RANGES: PayoutChargeRange[] = [
  { id: "1", minAmount: 100.0, maxAmount: 1000.0, rateType: "FLAT_FEE", rateValue: 6.0, sortOrder: 0, status: "Active" },
  { id: "2", minAmount: 1001.0, maxAmount: 5000.0, rateType: "FLAT_FEE", rateValue: 8.0, sortOrder: 0, status: "Active" },
  { id: "3", minAmount: 5001.0, maxAmount: 10000.0, rateType: "FLAT_FEE", rateValue: 10.0, sortOrder: 0, status: "Active" },
  { id: "4", minAmount: 10001.0, maxAmount: 25000.0, rateType: "FLAT_FEE", rateValue: 12.0, sortOrder: 0, status: "Active" },
  { id: "5", minAmount: 25001.0, maxAmount: 50000.0, rateType: "FLAT_FEE", rateValue: 15.0, sortOrder: 0, status: "Active" },
  { id: "6", minAmount: 50001.0, maxAmount: 100000.0, rateType: "FLAT_FEE", rateValue: 15.0, sortOrder: 0, status: "Active" },
];

const DATA_DIR = path.resolve(process.cwd(), "data");
const PAYOUT_RANGES_FILE = path.join(DATA_DIR, "payout_charge_ranges.json");
const PAYOUT_HIERARCHY_FILE = path.join(DATA_DIR, "payout_hierarchy_ranges.json");

export function loadPersistedPayoutRanges() {
  try {
    if (fs.existsSync(PAYOUT_RANGES_FILE)) {
      const content = fs.readFileSync(PAYOUT_RANGES_FILE, "utf-8");
      const parsed = JSON.parse(content);
      if (Array.isArray(parsed) && parsed.length > 0) {
        PAYOUT_CHARGE_RANGES = parsed;
      }
    }
  } catch (e) {
    console.warn("Failed to load persisted payout charge ranges:", e);
  }
}

export function persistPayoutRanges() {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    fs.writeFileSync(PAYOUT_RANGES_FILE, JSON.stringify(PAYOUT_CHARGE_RANGES, null, 2), "utf-8");
  } catch (e) {
    console.warn("Failed to persist payout charge ranges:", e);
  }
}

export let PAYOUT_HIERARCHY_RANGES: Record<string, Record<string, number>> = {
  super_distributor: {},
  master_distributor: {},
  distributor: {},
  retailer: {},
};

export function loadPersistedPayoutHierarchy() {
  try {
    if (fs.existsSync(PAYOUT_HIERARCHY_FILE)) {
      const content = fs.readFileSync(PAYOUT_HIERARCHY_FILE, "utf-8");
      const parsed = JSON.parse(content);
      if (parsed && typeof parsed === "object") {
        PAYOUT_HIERARCHY_RANGES = {
          super_distributor: parsed.super_distributor || {},
          master_distributor: parsed.master_distributor || {},
          distributor: parsed.distributor || {},
          retailer: parsed.retailer || {},
        };
      }
    }
  } catch (e) {
    console.warn("Failed to load payout hierarchy ranges:", e);
  }
}

export function persistPayoutHierarchy() {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    fs.writeFileSync(PAYOUT_HIERARCHY_FILE, JSON.stringify(PAYOUT_HIERARCHY_RANGES, null, 2), "utf-8");
  } catch (e) {
    console.warn("Failed to persist payout hierarchy ranges:", e);
  }
}

loadPersistedPayoutRanges();
loadPersistedPayoutHierarchy();

export function getRoleHierarchyPayoutRanges(roleKey: string) {
  const rk = roleKey.toLowerCase().replace(/[\s-]/g, "_");

  return PAYOUT_CHARGE_RANGES.map((slab) => {
    const adminRate =
      slab.newRate != null && !isNaN(Number(slab.newRate)) && Number(slab.newRate) > 0
        ? Number(slab.newRate)
        : Number(slab.rateValue);

    const sdDownline =
      PAYOUT_HIERARCHY_RANGES.super_distributor?.[slab.id] != null
        ? Math.max(adminRate, Number(PAYOUT_HIERARCHY_RANGES.super_distributor[slab.id]))
        : adminRate;

    const mdDownline =
      PAYOUT_HIERARCHY_RANGES.master_distributor?.[slab.id] != null
        ? Math.max(sdDownline, Number(PAYOUT_HIERARCHY_RANGES.master_distributor[slab.id]))
        : sdDownline;

    const distDownline =
      PAYOUT_HIERARCHY_RANGES.distributor?.[slab.id] != null
        ? Math.max(mdDownline, Number(PAYOUT_HIERARCHY_RANGES.distributor[slab.id]))
        : mdDownline;

    const retailerDownline =
      PAYOUT_HIERARCHY_RANGES.retailer?.[slab.id] != null
        ? Math.max(distDownline, Number(PAYOUT_HIERARCHY_RANGES.retailer[slab.id]))
        : distDownline;

    let myCharge = adminRate;
    let downlineRole: string | null = null;
    let downlineRate: number | null = null;

    if (rk === "super_distributor") {
      myCharge = adminRate;
      downlineRole = "super_distributor";
      downlineRate = sdDownline;
    } else if (rk === "master_distributor") {
      myCharge = sdDownline;
      downlineRole = "master_distributor";
      downlineRate = mdDownline;
    } else if (rk === "distributor") {
      myCharge = mdDownline;
      downlineRole = "distributor";
      downlineRate = distDownline;
    } else if (rk === "retailer") {
      myCharge = distDownline;
      downlineRole = "retailer";
      downlineRate = retailerDownline;
    } else {
      myCharge = adminRate;
      downlineRole = "super_distributor";
      downlineRate = sdDownline;
    }

    const marginVal =
      downlineRate != null ? Math.max(0, Math.round((downlineRate - myCharge) * 100) / 100) : 0;

    return {
      id: slab.id,
      slabId: slab.id,
      minAmount: slab.minAmount,
      maxAmount: slab.maxAmount,
      rateType: slab.rateType,
      sortOrder: slab.sortOrder,
      status: slab.status,
      currentRole: rk,
      myCharge,
      downlineRole,
      downlineRate,
      margin: marginVal,
    };
  });
}

// Dynamic charge calculation formula using configured active slabs & user overrides
export async function resolvePayoutChargeDetails(
  amount: number,
  userId?: string | null
): Promise<ResolvedChargeResult> {
  return resolveServiceChargeDetails({
    prisma,
    amount,
    userId,
    serviceKeys: ["payout"],
    adminSlabs: PAYOUT_CHARGE_RANGES,
    getHierarchySlabs: getRoleHierarchyPayoutRanges,
  });
}

export async function calculatePayoutCharge(amount: number, userId?: string | null): Promise<number> {
  const details = await resolvePayoutChargeDetails(amount, userId);
  return details.found ? details.charge : 0;
}

// Helper to extract authenticated user ID from JWT
async function getUserIdFromRequest(req: Request): Promise<string | null> {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith("Bearer ")) {
    const token = authHeader.split(" ")[1];
    const backendSecret = process.env.BACKEND_JWT_SECRET || "dev_backend_secret_change_me";
    try {
      const decoded = jwt.verify(token, backendSecret) as { sub?: string };
      if (decoded?.sub) return decoded.sub;
    } catch {
      // Token invalid or expired
    }
  }

  // Allow custom client auth header if present
  const clientHeader = (req.headers["x-user-id"] || req.headers["x-client-id"]) as string;
  if (clientHeader) {
    const user = await prisma.authUser.findUnique({ where: { userId: clientHeader } });
    if (user && user.isActive) return user.userId;
  }

  return null;
}

// ─── 0. GET /api/client/payout/server-ip ──────────────────────────────────────
router.get("/server-ip", async (_req: Request, res: Response) => {
  try {
    const ipRes = await fetch("https://api.ipify.org?format=json");
    const ipJson: any = await ipRes.json();
    res.json({ success: true, ip: ipJson.ip });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message || "Failed to resolve outbound server IP" });
  }
});

// ─── 1. GET /api/client/payout/banks ──────────────────────────────────────────
router.get("/banks", async (_req: Request, res: Response) => {
  const upstreamUrl = getValidUpstreamUrl();
  if (upstreamUrl) {
    try {
      const upstreamRes = await fetch(`${upstreamUrl}/api/client/payout/banks`, {
        headers: getUpstreamHeaders(),
      });
      if (upstreamRes.ok) {
        const json: any = await upstreamRes.json();
        if (json && (json.success === true || json.status === true) && Array.isArray(json.data) && json.data.length > 0) {
          const normalized = json.data
            .map((b: any) => ({
              code: String(b?.code || b?.bankCode || b?.id || b?.bankId || ""),
              name: String(b?.name || b?.bankName || b?.bank_name || b?.bank || ""),
            }))
            .filter((b: any) => b.code && b.name);
          if (normalized.length > 0) {
            return res.json({ success: true, data: normalized });
          }
        }
      }
    } catch (err) {
      console.warn("[Payout Upstream Error] Falling back to local banks list:", err);
    }
  }

  res.json({
    success: true,
    data: PAYOUT_BANKS,
  });
});

// ─── 2. GET /api/client/payout/states ─────────────────────────────────────────
router.get("/states", async (_req: Request, res: Response) => {
  const upstreamUrl = getValidUpstreamUrl();
  if (upstreamUrl) {
    try {
      const upstreamRes = await fetch(`${upstreamUrl}/api/client/payout/states`, {
        headers: getUpstreamHeaders(),
      });
      if (upstreamRes.ok) {
        const json: any = await upstreamRes.json();
        if (json && (json.success === true || json.status === true) && Array.isArray(json.data) && json.data.length > 0) {
          const normalized = json.data
            .map((s: any) => ({
              code: String(s?.code || s?.stateCode || s?.id || ""),
              name: String(s?.name || s?.stateName || s?.state_name || ""),
            }))
            .filter((s: any) => s.code && s.name);
          if (normalized.length > 0) {
            return res.json({ success: true, data: normalized });
          }
        }
      }
    } catch (err) {
      console.warn("[Payout Upstream Error] Falling back to local states list:", err);
    }
  }

  res.json({
    success: true,
    data: PAYOUT_STATES,
  });
});

// ─── 3. GET /api/client/payout/purposes ───────────────────────────────────────
router.get("/purposes", async (_req: Request, res: Response) => {
  const upstreamUrl = getValidUpstreamUrl();
  if (upstreamUrl) {
    try {
      const upstreamRes = await fetch(`${upstreamUrl}/api/client/payout/purposes`, {
        headers: getUpstreamHeaders(),
      });
      if (upstreamRes.ok) {
        const json: any = await upstreamRes.json();
        if (json && (json.success === true || json.status === true) && Array.isArray(json.data) && json.data.length > 0) {
          const normalized = json.data
            .map((p: any) => ({
              code: String(p?.code || p?.purposeCode || p?.id || ""),
              name: String(p?.name || p?.purposeName || p?.purpose_name || ""),
            }))
            .filter((p: any) => p.code && p.name);
          if (normalized.length > 0) {
            return res.json({ success: true, data: normalized });
          }
        }
      }
    } catch (err) {
      console.warn("[Payout Upstream Error] Falling back to local purposes list:", err);
    }
  }

  res.json({
    success: true,
    data: PAYOUT_PURPOSES,
  });
});

// ─── 4. GET /api/client/payout/charge-quote ───────────────────────────────────
router.get("/charge-quote", async (req: Request, res: Response) => {
  const amountStr = req.query.amount as string;
  const numAmount = parseFloat(amountStr);

  if (!amountStr || isNaN(numAmount) || numAmount <= 0) {
    return res.status(400).json({
      success: false,
      message: "A valid positive transfer amount is required",
    });
  }

  const userId = await getUserIdFromRequest(req);
  const chargeDetails = await resolvePayoutChargeDetails(numAmount, userId);
  if (!chargeDetails.found) {
    return res.status(400).json({
      success: false,
      code: "RATE_NOT_SET",
      message: "Rate not set for Payout at this amount. Please contact Admin.",
    });
  }
  const chargeAmount = chargeDetails.charge;
  const grossDebitAmount = Number((numAmount + chargeAmount).toFixed(2));

  res.json({
    success: true,
    requestedAmount: numAmount,
    chargeAmount: String(chargeAmount),
    grossDebitAmount: String(grossDebitAmount),
    netPayoutAmount: String(numAmount),
    mode: "DYNAMIC",
    rangesCount: PAYOUT_CHARGE_RANGES.length,
  });
});

// ─── 4b. GET /api/client/payout/charge-ranges ─────────────────────────────────
router.get("/charge-ranges", (_req: Request, res: Response) => {
  res.json({
    success: true,
    mode: "DYNAMIC",
    count: PAYOUT_CHARGE_RANGES.length,
    data: PAYOUT_CHARGE_RANGES,
  });
});

// ─── 4c. POST /api/client/payout/charge-ranges ────────────────────────────────
router.post("/charge-ranges", async (req: Request, res: Response) => {
  try {
    const { ranges } = req.body;
    if (Array.isArray(ranges) && ranges.length > 0) {
      PAYOUT_CHARGE_RANGES = ranges.map((r: any, idx: number) => ({
        id: String(r.id || idx + 1),
        minAmount: Number(r.minAmount || 0),
        maxAmount: Number(r.maxAmount || 0),
        rateType: String(r.rateType || "FLAT_FEE") as "FLAT_FEE" | "PERCENT",
        rateValue: Number(r.rateValue || 0),
        newRate: r.newRate != null && !isNaN(Number(r.newRate)) ? Number(r.newRate) : null,
        sortOrder: Number(r.sortOrder ?? idx),
        status: (r.status === "Inactive" ? "Inactive" : "Active") as "Active" | "Inactive",
      }));
      persistPayoutRanges();
      return res.json({
        success: true,
        message: "Payout charge ranges updated successfully",
        data: PAYOUT_CHARGE_RANGES,
      });
    }
    return res.status(400).json({ success: false, message: "Invalid ranges array" });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message || "Failed to update charge ranges" });
  }
});

// ─── 4d. GET & POST /api/client/payout/hierarchy-ranges ───────────────────────
// Cascading role-based payout transfer slabs (Admin -> Super Dist -> Master Dist -> Dist -> Retailer)
router.get("/hierarchy-ranges", async (req: Request, res: Response) => {
  try {
    let targetRole = String(req.query.targetRole || "").trim().toLowerCase();
    if (!targetRole) {
      const authHeader = req.headers.authorization;
      const clientHeader = (req.headers["x-user-id"] || req.headers["x-client-id"]) as string;
      let userId: string | null = clientHeader || null;

      if (!userId && authHeader && authHeader.startsWith("Bearer ")) {
        try {
          const token = authHeader.split(" ")[1];
          const decoded = jwt.verify(token, process.env.BACKEND_JWT_SECRET || "dev_backend_secret_change_me") as { sub?: string };
          if (decoded?.sub) userId = decoded.sub;
        } catch (_) {}
      }

      if (userId) {
        const uRole = await prisma.userRole.findFirst({ where: { userId } });
        targetRole = uRole?.role || "super_distributor";
      } else {
        targetRole = "super_distributor";
      }
    }

    const ranges = getRoleHierarchyPayoutRanges(targetRole);
    res.json({
      success: true,
      targetRole,
      data: ranges,
    });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message || "Failed to fetch hierarchy payout ranges" });
  }
});

router.get("/all-hierarchy-ranges", (_req: Request, res: Response) => {
  try {
    res.json({
      success: true,
      data: {
        super_distributor: getRoleHierarchyPayoutRanges("super_distributor"),
        master_distributor: getRoleHierarchyPayoutRanges("master_distributor"),
        distributor: getRoleHierarchyPayoutRanges("distributor"),
        retailer: getRoleHierarchyPayoutRanges("retailer"),
      },
    });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message || "Failed to fetch all hierarchy payout ranges" });
  }
});

router.post("/hierarchy-ranges", async (req: Request, res: Response) => {
  try {
    const { role, ranges } = req.body;
    const rk = String(role || "").toLowerCase().replace(/[\s-]/g, "_");

    const callerId = await getUserIdFromRequest(req);
    if (callerId) {
      const uRole = await prisma.userRole.findFirst({ where: { userId: callerId } });
      const roleName = String(uRole?.role || "").toLowerCase();
      const isAdmin = ["admin", "super_admin", "staff"].includes(roleName);
      if (!isAdmin) {
        if (roleName === "retailer") {
          return res.status(403).json({
            success: false,
            message: "Retailers cannot configure downline rates.",
          });
        }
        if (roleName !== rk) {
          return res.status(403).json({
            success: false,
            message: `Access denied. You can only configure rates for your own downline (${roleName}).`,
          });
        }
      }
    }

    if (!["super_distributor", "master_distributor", "distributor", "retailer"].includes(rk)) {
      return res.status(400).json({
        success: false,
        message: "Invalid role for setting payout ranges. Must be super_distributor, master_distributor, distributor, or retailer.",
      });
    }

    if (!Array.isArray(ranges) || ranges.length === 0) {
      return res.status(400).json({ success: false, message: "ranges array is required" });
    }

    const currentRanges = getRoleHierarchyPayoutRanges(rk);
    const rangeMap = new Map(currentRanges.map((r) => [r.slabId, r]));

    if (!PAYOUT_HIERARCHY_RANGES[rk]) {
      PAYOUT_HIERARCHY_RANGES[rk] = {};
    }

    for (const item of ranges) {
      const slabId = String(item.slabId || item.id);
      const downlineVal = Number(item.downlineRate);

      if (isNaN(downlineVal) || downlineVal < 0) {
        return res.status(400).json({
          success: false,
          message: `Invalid rate value for slab ${slabId}`,
        });
      }

      const existingSlab = rangeMap.get(slabId);
      if (existingSlab) {
        if (downlineVal < existingSlab.myCharge) {
          return res.status(400).json({
            success: false,
            message: `Downline fee (₹${downlineVal}) cannot be less than your inherited charge (₹${existingSlab.myCharge}) for slab ₹${existingSlab.minAmount} – ₹${existingSlab.maxAmount}.`,
          });
        }
      }

      PAYOUT_HIERARCHY_RANGES[rk][slabId] = Math.round(downlineVal * 100) / 100;
    }

    persistPayoutHierarchy();

    const updated = getRoleHierarchyPayoutRanges(rk);
    return res.json({
      success: true,
      message: `Downline payout slabs updated successfully for ${rk}`,
      data: updated,
    });
  } catch (err: any) {
    return res.status(500).json({
      success: false,
      message: err.message || "Failed to update hierarchy payout ranges",
    });
  }
});

// ─── 5. POST /api/client/payout/transfer ──────────────────────────────────────
router.post("/transfer", transactionRateLimiter, async (req: Request, res: Response) => {
  try {
    const {
      amount,
      accountNumber,
      ifscCode,
      beneficiaryName,
      bankName,
      emailId,
      purpose,
      mobile,
      transferMode = "IMPS",
      clientRef,
      latitude = "28.6139",
      longitude = "77.2090",
      beneficiaryStateCode,
      bankNameCode,
      paymentPurposeCode,
      isVerified,
    } = req.body;

    const numAmount = parseFloat(amount);
    if (!amount || isNaN(numAmount) || !Number.isFinite(numAmount) || numAmount <= 0) {
      return res.status(400).json({ success: false, message: "Valid transfer amount is required" });
    }
    if (numAmount > 200000) {
      return res.status(400).json({ success: false, message: "Maximum payout amount is ₹2,00,000 per transfer" });
    }

    const cleanAccount = String(accountNumber || "").trim();
    if (!/^\d{9,18}$/.test(cleanAccount)) {
      return res.status(400).json({
        success: false,
        message: "Invalid bank account number. Must be between 9 and 18 digits",
      });
    }

    const cleanIfsc = String(ifscCode || "").trim().toUpperCase();
    if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(cleanIfsc)) {
      return res.status(400).json({
        success: false,
        message: "Invalid IFSC code format (e.g. SBIN0001234)",
      });
    }

    const cleanBeneficiary = String(beneficiaryName || "").trim().replace(/[<>]/g, "").slice(0, 100);
    if (cleanBeneficiary.length < 2) {
      return res.status(400).json({
        success: false,
        message: "Beneficiary name must be at least 2 characters long",
      });
    }

    const cleanMode = String(transferMode || "IMPS").toUpperCase().trim();
    if (!["IMPS", "NEFT", "RTGS"].includes(cleanMode)) {
      return res.status(400).json({
        success: false,
        message: "Invalid transfer mode. Supported modes: IMPS, NEFT, RTGS",
      });
    }

    if (!mobile || !/^\d{10}$/.test(String(mobile).trim())) {
      return res.status(400).json({
        success: false,
        message: "Valid 10-digit mobile number is compulsory for payout transfer",
      });
    }

    const userId = await getUserIdFromRequest(req);
    if (!userId) {
      return res.status(401).json({ success: false, message: "Authentication required to initiate payout" });
    }

    // Daily 10:30 PM IST Night Cutoff Check
    const cutoffCheck = await isNightCutoffActiveForService("payout", userId);
    if (cutoffCheck.blocked) {
      return res.status(403).json({
        success: false,
        code: "NIGHT_CUTOFF_ACTIVE",
        message: cutoffCheck.message,
      });
    }

    // Penny Drop verification check:
    // If the account number is already saved as a beneficiary, or already verified, no Penny Drop needed!
    const allBens = readStoredBeneficiaries();
    const userBens = allBens[userId] || allBens["global"] || [];
    const matchingBen = userBens.find((b: any) => String(b.accountNumber).trim() === cleanAccount);
    const isSavedBeneficiary = Boolean(matchingBen);
    const isAccVerified = Boolean(isVerified || isSavedBeneficiary || matchingBen?.isVerified);

    if (!isAccVerified) {
      return res.status(400).json({
        success: false,
        message: "New bank account requires Penny Drop verification before payout. Please verify account via Penny Drop or select a saved beneficiary.",
      });
    }

    // Resolve charge & gross amount
    const chargeDetails = await resolvePayoutChargeDetails(numAmount, userId);
    if (!chargeDetails.found) {
      return res.status(400).json({
        success: false,
        code: "RATE_NOT_SET",
        message: "Rate not set for Payout at this amount. Please contact Admin.",
      });
    }
    const chargeAmount = chargeDetails.charge;
    const grossDebitAmount = numAmount + chargeAmount;

    // Check user wallet balance (Main Wallet for Payout AB under Strict Rules)
    const secSettings = getSecuritySettings();
    if (secSettings.tpinSystem) {
      const tpin = req.body?.tpin;
      const tpinProfile = await prisma.profile.findUnique({
        where: { userId },
        select: { tpinHash: true },
      });
      if (tpinProfile?.tpinHash) {
        if (!tpin || !(await bcrypt.compare(String(tpin), tpinProfile.tpinHash))) {
          return res.status(403).json({ success: false, message: "Invalid or missing T-PIN" });
        }
      }
    }
    const strictEnabled = secSettings.strictWalletRules !== false;
    const requestedWalletSource = String(req.body.wallet_source || req.body.walletSource || "").toLowerCase().trim();
    const deductFromMain = strictEnabled ? true : requestedWalletSource !== "qr";

    const wallet = await prisma.wallet.findUnique({ where: { userId } });
    if (!wallet) {
      return res.status(404).json({ success: false, message: "User wallet account not found" });
    }

    const currentUsable = deductFromMain
      ? Number(wallet.balance || 0)
      : Number((wallet as any).eWalletBalance || 0);
    const walletLabel = deductFromMain ? "Main Wallet" : "QR Wallet";

    if (currentUsable < grossDebitAmount) {
      return res.status(400).json({
        success: false,
        message: `Insufficient ${walletLabel} balance. Required: ₹${grossDebitAmount} (₹${numAmount} + ₹${chargeAmount} fee), Available in ${walletLabel}: ₹${currentUsable}`,
      });
    }

    // Check outgoing wallet transaction limits
    const limitCheck = await validateUserWalletLimit(userId, numAmount, "Payout");
    if (!limitCheck.allowed) {
      return res.status(400).json({
        success: false,
        message: limitCheck.error,
      });
    }

    // Format client reference with ABSR prefix as described in API documentation
    const rawRef = clientRef || `API_REF_${Date.now()}`;
    const formattedClientRef = rawRef.startsWith("ABSR_") ? rawRef : `ABSR_${rawRef}`;

    // ─── Double Payment & Duplicate Submission Guard ─────────────────────────
    // Check 1: Idempotency by clientRef (prevents replaying same payout request)
    const existingRefTxn = await prisma.transaction.findFirst({
      where: {
        OR: [
          { clientRefId: formattedClientRef },
          { refId: formattedClientRef },
        ],
      },
    });
    if (existingRefTxn) {
      return res.status(409).json({
        success: false,
        message: `Duplicate transfer blocked: Reference '${formattedClientRef}' has already been processed with status '${existingRefTxn.status}'.`,
        existingRefId: existingRefTxn.refId,
        status: existingRefTxn.status,
      });
    }

    // Check 2: Strict 5-Minute Velocity Lock on Same Beneficiary Account
    const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000);
    const recentDuplicate = await prisma.transaction.findFirst({
      where: {
        userId,
        serviceType: { in: ["payout", "payout_transfer"] },
        createdAt: { gte: fiveMinutesAgo },
        beneficiary: { contains: cleanAccount },
      },
      orderBy: { createdAt: "desc" },
    });
    if (recentDuplicate) {
      const elapsedSeconds = Math.floor((Date.now() - new Date(recentDuplicate.createdAt).getTime()) / 1000);
      const waitSeconds = Math.max(1, 300 - elapsedSeconds);
      return res.status(429).json({
        success: false,
        message: `Security Lock: You cannot initiate another payout transfer to the same account (${cleanAccount}) within 5 minutes. Please wait ${waitSeconds} seconds before trying again.`,
      });
    }

    const upstreamUrl = getValidUpstreamUrl();
    const upstreamHeaders = getUpstreamHeaders();

    console.log("[AbheePay Payout Dispatch]", {
      endpoint: `${upstreamUrl}/api/client/payout/transfer`,
      clientRef: formattedClientRef,
      amount: numAmount,
      account: cleanAccount,
      ifsc: cleanIfsc,
      headers: Object.keys(upstreamHeaders),
    });

    let upstreamData: any = null;

    // Call upstream partner API (AbheePay)
    try {
      const upstreamRes = await dispatchUpstreamFetch(`${upstreamUrl}/api/client/payout/transfer`, {
        method: "POST",
        headers: upstreamHeaders,
        body: JSON.stringify({
          amount: numAmount,
          accountNumber: cleanAccount,
          ifscCode: cleanIfsc,
          beneficiaryName: cleanBeneficiary,
          bankName: bankName || "Bank Transfer",
          emailId: emailId || "client@domain.com",
          purpose: purpose || "Payout",
          mobile: String(mobile).trim(),
          transferMode: cleanMode,
          clientRef: formattedClientRef,
          latitude: String(latitude || "28.6139"),
          longitude: String(longitude || "77.2090"),
          beneficiaryStateCode: beneficiaryStateCode || "DL",
          bankNameCode: String(bankNameCode || "1"),
          paymentPurposeCode: String(paymentPurposeCode || "1"),
        }),
      });

      const responseText = await upstreamRes.text();
      try {
        upstreamData = JSON.parse(responseText);
      } catch {
        upstreamData = { message: responseText, success: upstreamRes.ok };
      }

      console.log(`[AbheePay Upstream Response ${upstreamRes.status}]`, upstreamData);

      if (!upstreamRes.ok || upstreamData.success === false) {
        let errorMsg =
          upstreamData.message ||
          upstreamData.msg ||
          upstreamData.error ||
          upstreamData.description ||
          `Upstream payout provider rejected transfer request (HTTP ${upstreamRes.status})`;

        let serverIp: string | null = null;
        if (String(errorMsg).toLowerCase().includes("ip") || upstreamRes.status === 403) {
          try {
            const ipRes = await fetch("https://api.ipify.org?format=json");
            const ipJson: any = await ipRes.json();
            serverIp = ipJson.ip || null;
            if (serverIp) {
              errorMsg = `${errorMsg} (Gateway verification required)`;
            }
          } catch {}
        }

        return res.status(upstreamRes.status >= 400 && upstreamRes.status < 500 ? upstreamRes.status : 400).json({
          success: false,
          message: errorMsg,
          serverIp,
          upstreamResponse: upstreamData,
        });
      }
    } catch (upstreamErr: any) {
      console.error("[Payout Upstream Transfer Error]", upstreamErr);
      return res.status(502).json({
        success: false,
        message: `Upstream Payout gateway communication failed: ${upstreamErr.message}`,
      });
    }

    // Upstream accepted! Debit wallet and persist transaction atomically
    const newBalance = Number(wallet.balance) - grossDebitAmount;
    const isSuccess =
      upstreamData?.status &&
      (String(upstreamData.status).toLowerCase() === "success" ||
        String(upstreamData.status).toLowerCase() === "settled");

    const recordStatus = isSuccess ? "completed" : "pending";
    const resolvedRefId =
      upstreamData?.txnId ||
      upstreamData?.refId ||
      upstreamData?.reference ||
      upstreamData?.rrn ||
      formattedClientRef;

    await prisma.$transaction([
      prisma.wallet.update({
        where: { userId },
        data: { balance: newBalance },
      }),
      prisma.walletTransaction.create({
        data: {
          toUserId: userId,
          amount: grossDebitAmount,
          type: "payout_transfer",
          description: `Payout to ${cleanBeneficiary} (${cleanAccount}) - ${cleanMode}`,
          toBalanceAfter: newBalance,
          createdBy: userId,
          reference: formattedClientRef,
        },
      }),
      prisma.transaction.create({
        data: {
          userId,
          serviceType: "payout",
          type: cleanMode,
          beneficiary: `${cleanBeneficiary} - ${cleanAccount}`,
          bank: bankName || "Bank Transfer",
          amount: grossDebitAmount,
          status: recordStatus,
          refId: resolvedRefId,
          clientRefId: formattedClientRef,
        },
      }),
      prisma.notification.create({
        data: {
          userId,
          title: "Payout Transfer Initiated",
          message: `Payout of ₹${numAmount} (Charge: ₹${chargeAmount}) to ${cleanBeneficiary} initiated on gateway. Ref: ${formattedClientRef}`,
          type: "transaction",
        },
      }),
      ...(chargeAmount > 0
        ? [
            prisma.commissionLog.create({
              data: {
                userId,
                serviceKey: "payout",
                transactionAmount: numAmount,
                commissionAmount: chargeAmount,
                commissionType: "flat",
                commissionValue: chargeAmount,
                credited: true,
              },
            }),
          ]
        : []),
    ]);

    // Track daily limit consumption
    await consumeUserWalletLimit(userId, numAmount);

    // Distribute hierarchy margin to parent tiers (Distributor, MD, SD)
    try {
      await distributeHierarchyMargin({
        serviceKey: "payout",
        amount: numAmount,
        retailerUserId: userId,
        referenceId: formattedClientRef,
        isFlat: true,
      });
    } catch (mErr) {
      console.error("[Payout Hierarchy Margin Distribution Error]:", mErr);
    }

    // Return the response matching the documentation
    res.json({
      success: true,
      message: upstreamData?.message || "Payout request initiated successfully on upstream switch",
      clientRef: formattedClientRef,
      txnId: resolvedRefId,
      amount: String(grossDebitAmount),
      requestedAmount: String(numAmount),
      chargeAmount: String(chargeAmount),
      grossDebitAmount: String(grossDebitAmount),
      netPayoutAmount: String(numAmount),
      status: (upstreamData?.status || "PENDING").toUpperCase(),
      gatewayData: upstreamData,
    });
  } catch (err: any) {
    console.error("[Payout Transfer Error]", err);
    res.status(500).json({
      success: false,
      message: err.message || "Failed to initiate payout transfer",
    });
  }
});

// ─── 6. GET /api/client/payout/status/:clientRef ─────────────────────────────
router.get("/status/:clientRef", async (req: Request, res: Response) => {
  const { clientRef } = req.params;

  if (!clientRef) {
    return res.status(400).json({ success: false, message: "clientRef is required" });
  }

  const upstreamUrl = getValidUpstreamUrl();
  let upstreamFound = false;

  // Attempt live lookup against upstream AbheePay provider first
  if (upstreamUrl) {
    try {
      const upstreamRes = await dispatchUpstreamFetch(`${upstreamUrl}/api/client/payout/status/${encodeURIComponent(clientRef)}`, {
        headers: getUpstreamHeaders(),
      });

      if (upstreamRes.ok) {
        const json: any = await upstreamRes.json();
        upstreamFound = true;

        // If upstream returned status, update local DB record to keep it in sync!
        if (json && (json.status || json.data?.status)) {
          const rawStatus = String(json.status || json.data?.status || "").toUpperCase();
          const isSuccess = rawStatus === "SUCCESS" || rawStatus === "SETTLED" || rawStatus === "COMPLETED";
          const isFailed = rawStatus === "FAILED" || rawStatus === "REJECTED";

          const newDbStatus = isSuccess ? "completed" : isFailed ? "failed" : "pending";

          await prisma.transaction.updateMany({
            where: {
              OR: [{ clientRefId: clientRef }, { refId: clientRef }],
            },
            data: {
              status: newDbStatus,
              refId: json.txnId || json.refId || json.data?.txnId || undefined,
            },
          });

          // Auto-refund immediately if 100% confirmed failed by upstream
          if (isFailed) {
            try {
              await executeAtomicTransactionRefund({
                clientRefId: clientRef,
                reason: `Upstream Payout Status Check: Confirmed ${rawStatus}`,
                isAutomatic: true,
              });
            } catch (refErr) {
              console.error("[Payout Status Auto-Refund Error]:", refErr);
            }
          }
        }

        return res.json({
          ...json,
          syncedFromGateway: true,
        });
      }
    } catch (err) {
      console.warn("[Payout Upstream Status Error] Falling back to local database lookup:", err);
    }
  }

  // Look up in database by refId or clientRefId or id
  const txn = await prisma.transaction.findFirst({
    where: {
      OR: [
        { refId: clientRef },
        { clientRefId: clientRef },
        { id: clientRef.length === 36 ? clientRef : undefined },
      ].filter(Boolean),
    },
    orderBy: { createdAt: "desc" },
  });

  if (!txn) {
    return res.status(404).json({
      success: false,
      message: "Payout request not found",
    });
  }

  const normalizedStatus = (txn.status || "PENDING").toUpperCase();

  res.json({
    success: true,
    clientRef,
    status: normalizedStatus === "COMPLETED" || normalizedStatus === "SUCCESS" || normalizedStatus === "SETTLED" ? "SUCCESS" : normalizedStatus,
    amount: String(txn.amount || "0"),
    createdAt: txn.createdAt.toISOString(),
    isLocalOnly: !upstreamFound,
    message: !upstreamFound
      ? "Record found in local database. Not yet confirmed by upstream AbheePay portal."
      : undefined,
  });
});

// ─── 6b. POST /api/client/payout/sync/:clientRef ───────────────────────────
// Force sync or re-dispatch a pending transaction to AbheePay
router.post("/sync/:clientRef", async (req: Request, res: Response) => {
  try {
    const { clientRef } = req.params;
    const upstreamUrl = getValidUpstreamUrl();
    const headers = getUpstreamHeaders();

    // Query upstream status
    const upstreamRes = await dispatchUpstreamFetch(`${upstreamUrl}/api/client/payout/status/${encodeURIComponent(clientRef)}`, {
      headers,
    });

    if (upstreamRes.ok) {
      const json: any = await upstreamRes.json();
      if (json && (json.status || json.data?.status)) {
        const rawStatus = String(json.status || json.data?.status || "").toUpperCase();
        const isSuccess = rawStatus === "SUCCESS" || rawStatus === "SETTLED" || rawStatus === "COMPLETED";
        const isFailed = rawStatus === "FAILED" || rawStatus === "REJECTED";

        await prisma.transaction.updateMany({
          where: {
            OR: [{ clientRefId: clientRef }, { refId: clientRef }],
          },
          data: {
            status: isSuccess ? "completed" : isFailed ? "failed" : "pending",
            refId: json.txnId || json.refId || undefined,
          },
        });

        // Auto-refund immediately if 100% confirmed failed by upstream
        if (isFailed) {
          try {
            await executeAtomicTransactionRefund({
              clientRefId: clientRef,
              reason: `Upstream Payout Status Check: Confirmed ${rawStatus}`,
              isAutomatic: true,
            });
          } catch (refErr) {
            console.error("[Payout Status Sync Auto-Refund Error]:", refErr);
          }
        }

        return res.json({
          success: true,
          message: `Synced with AbheePay: Status is ${rawStatus}`,
          status: rawStatus,
          data: json,
        });
      }
    }

    // If not found in upstream, return current DB status
    const txn = await prisma.transaction.findFirst({
      where: {
        OR: [{ clientRefId: clientRef }, { refId: clientRef }],
      },
    });

    res.json({
      success: true,
      message: "Checked AbheePay gateway. Transaction not yet indexed upstream.",
      status: txn?.status || "pending",
      isLocalOnly: true,
    });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message || "Failed to sync status" });
  }
});

// ─── 6c. POST /api/client/payout/refund/:clientRef ─────────────────────────
// Cancel and refund a stuck local pending payout to the user's wallet
router.post("/refund/:clientRef", async (req: Request, res: Response) => {
  try {
    const { clientRef } = req.params;
    const userId = await getUserIdFromRequest(req);
    if (!userId) {
      return res.status(401).json({ success: false, message: "Authentication required to cancel/refund transaction" });
    }

    const txn = await prisma.transaction.findFirst({
      where: {
        OR: [{ clientRefId: clientRef }, { refId: clientRef }],
      },
    });

    if (!txn) {
      return res.status(404).json({ success: false, message: "Transaction reference not found" });
    }

    const normalizedStatus = (txn.status || "").toLowerCase();
    if (normalizedStatus !== "pending") {
      return res.status(400).json({
        success: false,
        message: `Transaction cannot be refunded because its current status is ${txn.status}.`,
      });
    }

    const refundAmount = Number(txn.amount);
    if (isNaN(refundAmount) || refundAmount <= 0) {
      return res.status(400).json({ success: false, message: "Invalid transaction amount to refund" });
    }

    const wallet = await prisma.wallet.findUnique({ where: { userId: txn.userId } });
    if (!wallet) {
      return res.status(404).json({ success: false, message: "Target user wallet not found" });
    }

    const newBalance = Number(wallet.balance) + refundAmount;

    await prisma.$transaction([
      prisma.wallet.update({
        where: { userId: txn.userId },
        data: { balance: newBalance },
      }),
      prisma.walletTransaction.create({
        data: {
          toUserId: txn.userId,
          amount: refundAmount,
          type: "payout_refund",
          description: `Refund for pending payout ${clientRef}`,
          toBalanceAfter: newBalance,
          createdBy: userId,
          reference: `REFUND_${clientRef}`,
        },
      }),
      prisma.transaction.update({
        where: { id: txn.id },
        data: {
          status: "failed",
        },
      }),
      prisma.notification.create({
        data: {
          userId: txn.userId,
          title: "Payout Refunded to Wallet",
          message: `₹${refundAmount} has been refunded to your wallet for cancelled payout ${clientRef}.`,
          type: "wallet",
        },
      }),
    ]);

    await refundUserWalletLimit(txn.userId, Number(txn.amount || refundAmount));

    res.json({
      success: true,
      message: `₹${refundAmount} has been refunded to wallet balance.`,
      newBalance,
    });
  } catch (err: any) {
    console.error("[Payout Refund Error]", err);
    res.status(500).json({ success: false, message: err.message || "Failed to process payout refund" });
  }
});

// ─── 7. Webhook Callback Handler ─────────────────────────────────────────────
// POST /payout-callback or /api/client/payout/callback
export async function handlePayoutCallback(req: Request, res: Response) {
  try {
    const payload = req.body;
    console.log("[Payout Callback Received]", JSON.stringify(payload, null, 2));

    const {
      txnId,
      status = "SUCCESS",
      amount,
      rrNumber,
      clientRef,
      reference,
    } = payload;

    const lookupRef = clientRef || reference || txnId || rrNumber;

    if (!lookupRef) {
      return res.status(400).json({ success: false, message: "Missing txnId or clientRef reference" });
    }

    const txn = await prisma.transaction.findFirst({
      where: {
        OR: [
          { refId: lookupRef },
          { clientRefId: lookupRef },
          { refId: { contains: String(lookupRef) } },
        ],
      },
    });

    const isSuccess = String(status).toUpperCase() === "SUCCESS" || String(status).toUpperCase() === "SETTLED";

    if (txn) {
      const newStatus = isSuccess ? "success" : "failed";

      await prisma.transaction.update({
        where: { id: txn.id },
        data: {
          status: newStatus,
          refId: txnId ? String(txnId) : txn.refId,
        },
      });

      // If failed, automatically refund the user's wallet (with double refund guard)
      if (!isSuccess && txn.status !== "failed" && txn.amount) {
        const alreadyRefunded = await prisma.walletTransaction.findFirst({
          where: {
            toUserId: txn.userId,
            type: "payout_refund",
            reference: { in: [txn.refId, txn.clientRefId, `REFUND_${txn.clientRefId}`, `REFUND_${txn.refId}`].filter(Boolean) as string[] },
          },
        });

        if (!alreadyRefunded) {
          const wallet = await prisma.wallet.findUnique({ where: { userId: txn.userId } });
          if (wallet) {
            const refundedBalance = Number(wallet.balance) + Number(txn.amount);
            await prisma.$transaction([
              prisma.wallet.update({
                where: { userId: txn.userId },
                data: { balance: refundedBalance },
              }),
            prisma.walletTransaction.create({
              data: {
                toUserId: txn.userId,
                amount: Number(txn.amount),
                type: "payout_refund",
                description: `Refund for failed payout transfer (Ref: ${txn.refId})`,
                toBalanceAfter: refundedBalance,
                createdBy: txn.userId,
                reference: txn.refId,
              },
            }),
            prisma.notification.create({
              data: {
                userId: txn.userId,
                title: "Payout Transfer Failed - Refund Credited",
                message: `Payout of ₹${txn.amount} failed and was refunded to your wallet balance.`,
                type: "alert",
              },
            }),
          ]);
          await refundUserWalletLimit(txn.userId, Number(txn.amount));
        }
      }
    } else if (isSuccess) {
      await prisma.notification.create({
        data: {
          userId: txn.userId,
          title: "Payout Transfer Successful",
          message: `Payout transfer of ₹${txn.amount} has been successfully settled to the beneficiary account.`,
          type: "transaction",
        },
      });
    }
  }

    res.json({
      success: true,
      message: "Payout webhook callback processed successfully",
      recordedAt: new Date().toISOString(),
    });
  } catch (err: any) {
    console.error("[Payout Callback Error]", err);
    res.status(500).json({ success: false, message: err.message || "Failed to process callback" });
  }
}

// ─── 8. Upstream Provider Balances (Admin Gateway Tracking) ──────────────────
export interface ProviderBalanceItem {
  id: string;
  code: string;
  name: string;
  balance: number;
  currency: string;
  status: "active" | "low_balance" | "offline";
  lastSyncedAt: string;
  type: string;
  accountRef?: string;
}

let trackedProviderBalances: ProviderBalanceItem[] = [];

router.get("/provider-balances", async (_req: Request, res: Response) => {
  try {
    const totalBalance = trackedProviderBalances.reduce((sum, item) => sum + Number(item.balance || 0), 0);
    res.json({
      success: true,
      data: trackedProviderBalances,
      totalBalance,
      lastUpdated: new Date().toISOString(),
    });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message || "Failed to fetch provider balances" });
  }
});

router.post("/provider-balances/refresh", async (_req: Request, res: Response) => {
  try {
    // Attempt live upstream sync if credentials configured for AbheePay
    const upstreamUrl = getValidUpstreamUrl();
    const headers = getUpstreamHeaders();

    if (headers["x-client-id"] && headers["x-client-password"]) {
      try {
        const upstreamRes = await dispatchUpstreamFetch(`${upstreamUrl}/api/client/payout/balance`, { headers });
        if (upstreamRes.ok) {
          const json: any = await upstreamRes.json();
          const liveBal = Number(json.balance ?? json.data?.balance);
          if (!isNaN(liveBal)) {
            const abh = trackedProviderBalances.find((p) => p.code === "ABHEEPAY");
            if (abh) {
              abh.balance = liveBal;
              abh.lastSyncedAt = new Date().toISOString();
            }
          }
        }
      } catch (upstreamErr) {
        console.warn("[Provider Balance Upstream Sync Warning]", upstreamErr);
      }
    }

    // Refresh timestamps on all providers
    trackedProviderBalances = trackedProviderBalances.map((p) => ({
      ...p,
      lastSyncedAt: new Date().toISOString(),
    }));

    const totalBalance = trackedProviderBalances.reduce((sum, item) => sum + Number(item.balance || 0), 0);

    res.json({
      success: true,
      message: "API provider balances refreshed successfully",
      data: trackedProviderBalances,
      totalBalance,
      lastUpdated: new Date().toISOString(),
    });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message || "Failed to refresh balances" });
  }
});

router.post("/provider-balances/update", async (req: Request, res: Response) => {
  try {
    const { code, name, balance, status, accountRef } = req.body;
    if (!code || balance === undefined || isNaN(Number(balance))) {
      return res.status(400).json({ success: false, message: "Code and valid numeric balance are required." });
    }

    const cleanCode = String(code).trim().toUpperCase();
    const existingIndex = trackedProviderBalances.findIndex((p) => p.code === cleanCode);

    if (existingIndex >= 0) {
      trackedProviderBalances[existingIndex] = {
        ...trackedProviderBalances[existingIndex],
        balance: Number(balance),
        status: status || trackedProviderBalances[existingIndex].status,
        name: name ? String(name).trim() : trackedProviderBalances[existingIndex].name,
        accountRef: accountRef ? String(accountRef).trim() : trackedProviderBalances[existingIndex].accountRef,
        lastSyncedAt: new Date().toISOString(),
      };
    } else {
      trackedProviderBalances.push({
        id: `prov_${Date.now()}`,
        code: cleanCode,
        name: name ? String(name).trim() : cleanCode,
        balance: Number(balance),
        currency: "INR",
        status: status || "active",
        lastSyncedAt: new Date().toISOString(),
        type: "payout",
        accountRef: accountRef ? String(accountRef).trim() : undefined,
      });
    }

    const totalBalance = trackedProviderBalances.reduce((sum, item) => sum + Number(item.balance || 0), 0);

    res.json({
      success: true,
      message: `Provider ${cleanCode} balance updated successfully`,
      data: trackedProviderBalances,
      totalBalance,
    });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message || "Failed to update provider balance" });
  }
});

// GET /api/client/payout/beneficiary-audit?q=rahul
router.get("/beneficiary-audit", async (req: Request, res: Response) => {
  try {
    const q = String(req.query.q || "rahul").trim();
    if (!q) {
      return res.status(400).json({ success: false, message: "Query parameter 'q' is required" });
    }

    // Query transactions matching beneficiary query
    const txns = await prisma.transaction.findMany({
      where: {
        AND: [
          { serviceType: { equals: "payout", mode: "insensitive" } },
          {
            OR: [
              { beneficiary: { contains: q, mode: "insensitive" } },
              { consumer: { contains: q, mode: "insensitive" } },
              { refId: { contains: q, mode: "insensitive" } },
              { clientRefId: { contains: q, mode: "insensitive" } },
            ],
          },
        ],
      },
      orderBy: { createdAt: "desc" },
    });

    const userIds = Array.from(new Set(txns.map((t) => t.userId).filter(Boolean)));
    const profiles = await prisma.profile.findMany({
      where: { userId: { in: userIds } },
    });
    const profileMap = new Map(profiles.map((p) => [p.userId, p]));

    let successCount = 0;
    let successAmount = 0;
    let pendingCount = 0;
    let pendingAmount = 0;
    let failedCount = 0;
    let failedAmount = 0;

    const formattedRecords = txns.map((t) => {
      const amt = Number(t.amount || 0);
      const st = (t.status || "").toLowerCase();
      if (["success", "completed", "settled", "approved"].includes(st)) {
        successCount++;
        successAmount += amt;
      } else if (["pending", "initiated", "processing"].includes(st)) {
        pendingCount++;
        pendingAmount += amt;
      } else {
        failedCount++;
        failedAmount += amt;
      }

      const initiator = profileMap.get(t.userId);
      return {
        id: t.id,
        refId: t.refId,
        clientRefId: t.clientRefId,
        amount: amt,
        status: (t.status || "PENDING").toUpperCase(),
        beneficiary: t.beneficiary,
        bank: t.bank,
        mode: t.type,
        createdAt: t.createdAt,
        initiatedBy: {
          userId: t.userId,
          name: initiator?.fullName || initiator?.businessName || "Unknown",
          phone: initiator?.phone || null,
        },
      };
    });

    res.json({
      success: true,
      query: q,
      summary: {
        totalCount: txns.length,
        totalAmount: successAmount + pendingAmount + failedAmount,
        successCount,
        successAmount,
        pendingCount,
        pendingAmount,
        failedCount,
        failedAmount,
      },
      records: formattedRecords,
    });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message || "Failed to audit payouts" });
  }
});

// ─── Beneficiaries Directory handled via beneficiaryStore ───────────────────

// GET /api/client/payout/beneficiaries
router.get("/beneficiaries", async (req: Request, res: Response) => {
  const userId = (await getUserIdFromRequest(req)) || "global";
  const all = readStoredBeneficiaries();
  const list = all[userId] || all["global"] || [];
  // All saved beneficiaries are treated as verified accounts (no repeated Penny Drop required)
  const verifiedList = list.map((b) => ({
    ...b,
    isVerified: true,
  }));
  res.json({ success: true, data: verifiedList });
});

// POST /api/client/payout/beneficiaries
router.post("/beneficiaries", async (req: Request, res: Response) => {
  try {
    const userId = (await getUserIdFromRequest(req)) || "global";
    const {
      beneficiaryName,
      accountNumber,
      ifscCode,
      bankName,
      bankNameCode,
      beneficiaryStateCode,
      mobile,
      emailId,
    } = req.body;

    if (!beneficiaryName || !accountNumber || !ifscCode || !mobile || !/^\d{10}$/.test(String(mobile).trim())) {
      return res.status(400).json({
        success: false,
        message: "Beneficiary name, account number, IFSC, and a valid 10-digit mobile number are required",
      });
    }

    const saved = saveBeneficiaryForUser(userId, {
      beneficiaryName: String(beneficiaryName).trim(),
      accountNumber: String(accountNumber).trim(),
      ifscCode: String(ifscCode).trim().toUpperCase(),
      bankName: bankName ? String(bankName).trim() : "Bank Transfer",
      bankNameCode: bankNameCode ? String(bankNameCode) : "",
      beneficiaryStateCode: beneficiaryStateCode ? String(beneficiaryStateCode) : "",
      mobile: mobile ? String(mobile).trim() : "",
      emailId: emailId ? String(emailId).trim() : "",
      isVerified: true,
      verifiedName: req.body.verifiedName || String(beneficiaryName).trim(),
      utrNumber: req.body.utrNumber,
    });

    const all = readStoredBeneficiaries();
    const list = (all[userId] || []).map((b) => ({ ...b, isVerified: true }));

    res.json({
      success: true,
      message: "Beneficiary saved successfully",
      data: list,
      saved,
    });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message || "Failed to save beneficiary" });
  }
});

// DELETE /api/client/payout/beneficiaries/:id
router.delete("/beneficiaries/:id", async (req: Request, res: Response) => {
  try {
    const userId = (await getUserIdFromRequest(req)) || "global";
    const { id } = req.params;

    const all = readStoredBeneficiaries();
    const list = all[userId] || [];
    const updated = list.filter((b: any) => b.id !== id && b.accountNumber !== id);

    all[userId] = updated;
    writeStoredBeneficiaries(all);

    res.json({ success: true, message: "Beneficiary removed from saved list", data: updated });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message || "Failed to delete beneficiary" });
  }
});

// POST /api/client/payout/cron-sync
router.post("/cron-sync", async (_req: Request, res: Response) => {
  try {
    const result = await syncPendingPayoutTransactionsOnce();
    res.json({ success: true, message: "Payout cron sync executed", ...result });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message || "Cron sync error" });
  }
});

// Route mounted at /api/client/payout/callback
router.post("/callback", handlePayoutCallback);

export default router;
