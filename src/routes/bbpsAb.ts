import { Router, Request, Response } from "express";
import fs from "fs";
import path from "path";
import bcrypt from "bcryptjs";
import { prisma } from "../index";
import { requireAuth, AuthRequest } from "../middleware/auth";
import { transactionRateLimiter } from "../middleware/rateLimit";
import { logSystemActivity } from "./systemLogs";
import { resolveServiceChargeDetails, ChargeSlabItem } from "../services/rateResolver";
import { createSlabHierarchyManager } from "../services/slabHierarchyHelper";
import { distributeHierarchyMargin } from "../services/hierarchyCommissionEngine";
import { isNightCutoffActiveForService } from "../services/nightCutoffService";
import abheePayBbpsService from "../services/abheepayBbpsService";
import { getSecuritySettings } from "../services/securitySettingsService";
import { executeAtomicTransactionRefund } from "../services/refundService";

const router = Router();

const DATA_DIR = path.resolve(process.cwd(), "data");
const BBPS_AB_RANGES_FILE = path.join(DATA_DIR, "bbps_ab_charge_ranges.json");
const BBPS_AB_HIERARCHY_FILE = path.join(DATA_DIR, "bbps_ab_hierarchy_ranges.json");

export interface BbpsAbChargeRangeItem {
  id: string | number;
  minAmount: number;
  maxAmount: number;
  rateType: "FLAT_FEE" | "PERCENT";
  rateValue: number;
  newRate?: number | null;
  sortOrder: number;
  status: "Active" | "Inactive";
}

let BBPS_AB_CHARGE_RANGES: BbpsAbChargeRangeItem[] = [
  { id: "bbps_ab_1", minAmount: 100, maxAmount: 50000, rateType: "FLAT_FEE", rateValue: 30, newRate: null, sortOrder: 0, status: "Active" },
  { id: "bbps_ab_2", minAmount: 50001, maxAmount: 100000, rateType: "FLAT_FEE", rateValue: 40, newRate: null, sortOrder: 1, status: "Active" },
  { id: "bbps_ab_3", minAmount: 100001, maxAmount: 150000, rateType: "FLAT_FEE", rateValue: 50, newRate: null, sortOrder: 2, status: "Active" },
  { id: "bbps_ab_4", minAmount: 150001, maxAmount: 200000, rateType: "FLAT_FEE", rateValue: 60, newRate: null, sortOrder: 3, status: "Active" },
];

try {
  if (fs.existsSync(BBPS_AB_RANGES_FILE)) {
    const raw = fs.readFileSync(BBPS_AB_RANGES_FILE, "utf-8");
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length > 0) {
      BBPS_AB_CHARGE_RANGES = parsed;
    }
  }
} catch (e) {
  console.warn("Failed to load BBPS AB charge ranges:", e);
}

export function persistBbpsAbRanges() {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(BBPS_AB_RANGES_FILE, JSON.stringify(BBPS_AB_CHARGE_RANGES, null, 2), "utf-8");
  } catch (e) {
    console.warn("Failed to persist BBPS AB charge ranges:", e);
  }
}

export const bbpsAbHierarchy = createSlabHierarchyManager({
  hierarchyFile: BBPS_AB_HIERARCHY_FILE,
  getBaseSlabs: () => BBPS_AB_CHARGE_RANGES as any,
  serviceLabel: "BBPS AB",
});

export async function calculateBbpsAbCharge(
  amount: number,
  userId?: string
): Promise<{ chargeAmount: number; rateType: "FLAT_FEE" | "PERCENT"; rateValue: number }> {
  // 1. Hierarchy Slab Check
  if (userId) {
    try {
      const userRole = await prisma.userRole.findFirst({ where: { userId } });
      const role = userRole?.role || "retailer";
      if (role !== "admin") {
        const slabs = bbpsAbHierarchy.getRoleHierarchySlabs(role);
        let match = slabs.find((s) => s.status === "Active" && amount >= s.minAmount && amount <= s.maxAmount);
        if (!match && slabs.length > 0) {
          if (amount < slabs[0].minAmount) match = slabs[0];
          else if (amount > slabs[slabs.length - 1].maxAmount) match = slabs[slabs.length - 1];
        }
        if (match) {
          const effectiveFee = match.myCharge;
          const isPct = match.rateType === "PERCENT";
          return {
            chargeAmount: isPct ? Math.round(((amount * effectiveFee) / 100) * 100) / 100 : effectiveFee,
            rateType: match.rateType,
            rateValue: effectiveFee,
          };
        }
      }
    } catch (e) {
      console.warn("Failed resolving hierarchy rate for BBPS AB:", e);
    }
  }

  // 2. Base / Admin Slabs fallback
  let match = BBPS_AB_CHARGE_RANGES.find(
    (r) => r.status === "Active" && amount >= r.minAmount && amount <= r.maxAmount
  );
  if (!match && BBPS_AB_CHARGE_RANGES.length > 0) {
    if (amount < BBPS_AB_CHARGE_RANGES[0].minAmount) {
      match = BBPS_AB_CHARGE_RANGES[0];
    } else {
      match = BBPS_AB_CHARGE_RANGES[BBPS_AB_CHARGE_RANGES.length - 1];
    }
  }

  if (!match) {
    return {
      chargeAmount: 30,
      rateType: "FLAT_FEE",
      rateValue: 30,
    };
  }

  const rateToUse = match.newRate != null && !isNaN(match.newRate) ? match.newRate : match.rateValue;
  const isPct = match.rateType === "PERCENT";
  const chargeAmount = isPct ? Math.round(((amount * rateToUse) / 100) * 100) / 100 : rateToUse;
  return {
    chargeAmount,
    rateType: match.rateType,
    rateValue: rateToUse,
  };
}

// ─── 1. GET /api/bbps-ab/billers (Supported Credit Card Billers) ─────────────
router.get("/billers", async (_req: Request, res: Response) => {
  try {
    const result = await abheePayBbpsService.getBillers();
    return res.json(result);
  } catch (err: any) {
    console.error("[BBPS AB getBillers error]:", err);
    return res.status(500).json({ success: false, message: err.message || "Failed to load billers" });
  }
});

const USED_ENQUIRY_IDS = new Set<string>();

// Alias for parity with frontend operators dropdown
router.get("/operators", async (_req: Request, res: Response) => {
  try {
    const result = await abheePayBbpsService.getBillers();
    const mapped = result.data.map((b) => ({
      biller_id: b.billerId,
      biller_name: b.billerName,
      bank_name: b.bankName,
      category_name: b.categoryName || "Credit Card",
      min_amount: b.minAmount || 100,
      max_amount: b.maxAmount || 200000,
      input_params: b.inputParams?.map((p) => ({
        param_name: p.paramName,
        key: p.key,
        min_length: p.minLength,
        max_length: p.maxLength,
        optional: p.optional,
      })) || [],
    }));
    return res.json({ success: true, count: mapped.length, data: mapped });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// ─── 2. POST /api/bbps-ab/fetch-bill (Card Verification & Bill Fetch) ────────
router.post("/fetch-bill", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const { billerId, biller_id, last4Digits, last_4_digits, mobileNumber, customer_mobile, amount } = req.body || {};
    const bId = String(billerId || biller_id || "").trim();
    const l4 = String(last4Digits || last_4_digits || "").trim();
    const mob = String(mobileNumber || customer_mobile || "").trim();

    if (!bId) {
      return res.status(400).json({ success: false, message: "billerId is required" });
    }
    if (!l4 || l4.length !== 4 || !/^\d{4}$/.test(l4)) {
      return res.status(400).json({ success: false, message: "Last 4 digits must be exactly 4 numeric digits" });
    }
    if (!mob || mob.length < 10) {
      return res.status(400).json({ success: false, message: "Valid 10-digit mobile number is required" });
    }

    const result = await abheePayBbpsService.fetchBill({
      billerId: bId,
      last4Digits: l4,
      mobileNumber: mob,
      amount: amount ? Number(amount) : undefined,
    });

    return res.json(result);
  } catch (err: any) {
    console.error("[BBPS AB fetchBill error]:", err);
    return res.status(400).json({ success: false, message: err.message || "Failed to fetch card bill" });
  }
});

// Alias for parity
router.post("/fetch", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const { biller_id, billerId, last4Digits, mobileNumber, amount } = req.body || {};
    const result = await abheePayBbpsService.fetchBill({
      billerId: String(billerId || biller_id || "").trim(),
      last4Digits: String(last4Digits || "").trim(),
      mobileNumber: String(mobileNumber || "").trim(),
      amount: amount ? Number(amount) : undefined,
    });
    return res.json(result);
  } catch (err: any) {
    return res.status(400).json({ success: false, message: err.message });
  }
});

// ─── 3. GET /api/bbps-ab/charge-quote (Estimate Platform Fee) ────────────────
router.get("/charge-quote", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const amount = Number(req.query.amount);
    if (!amount || isNaN(amount) || amount <= 0) {
      return res.status(400).json({ success: false, message: "Valid positive amount query parameter is required" });
    }

    const userId = req.userId!;
    const feeInfo = await calculateBbpsAbCharge(amount, userId);
    const chargeAmount = feeInfo.chargeAmount;
    const grossDebitAmount = Math.round((amount + chargeAmount) * 100) / 100;

    return res.json({
      success: true,
      amount,
      chargeAmount,
      grossDebitAmount,
      rateType: feeInfo.rateType,
      rateValue: feeInfo.rateValue,
      mode: "DYNAMIC",
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// Alias for quote
router.get("/quote", requireAuth, async (req: AuthRequest, res: Response) => {
  const amount = Number(req.query.amount);
  if (!amount || isNaN(amount) || amount <= 0) return res.status(400).json({ success: false, message: "amount is required" });
  const feeInfo = await calculateBbpsAbCharge(amount, req.userId);
  const chargeAmount = feeInfo.chargeAmount;
  return res.json({
    success: true,
    amount,
    chargeAmount,
    grossDebitAmount: Math.round((amount + chargeAmount) * 100) / 100,
    rateType: feeInfo.rateType,
    rateValue: feeInfo.rateValue,
  });
});

// ─── 4. POST /api/bbps-ab/pay (Execute Credit Card Bill Payment) ─────────────
router.post("/pay", requireAuth, transactionRateLimiter, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId!;
    const {
      clientRef,
      client_ref_id,
      billerId,
      biller_id,
      billerName,
      biller_name,
      last4Digits,
      last_4_digits,
      mobileNumber,
      customer_mobile,
      amount,
      customerName,
      enquiryReferenceId,
      tpin,
    } = req.body || {};

    const numAmount = Number(amount);
    if (!numAmount || isNaN(numAmount) || numAmount <= 0) {
      return res.status(400).json({ success: false, message: "Valid positive amount is required" });
    }

    if (numAmount > 50000) {
      return res.status(400).json({
        success: false,
        message: "Maximum single BBPS AB payment limit is ₹50,000. For higher bills, please pay in multiple slots up to ₹50,000 each.",
      });
    }

    const bId = String(billerId || biller_id || "").trim();
    if (!bId) {
      return res.status(400).json({ success: false, message: "billerId is required" });
    }

    const l4 = String(last4Digits || last_4_digits || "").trim();
    if (!l4 || l4.length !== 4) {
      return res.status(400).json({ success: false, message: "Last 4 digits must be exactly 4 numeric characters" });
    }

    const mob = String(mobileNumber || customer_mobile || "").trim();
    if (!mob || mob.length < 10) {
      return res.status(400).json({ success: false, message: "Valid 10-digit mobile number is required" });
    }

    // 0a. PAN Card Check for transactions > ₹50,000 (RBI / PMLA mandatory)
    const pan = String(req.body.customer_pan || req.body.pan || "").toUpperCase().trim();
    if (numAmount > 50000) {
      if (!pan || !/^[A-Z]{5}[0-9]{4}[A-Z]{1}$/.test(pan)) {
        return res.status(400).json({
          success: false,
          message: "Customer PAN Card Number is mandatory for transactions exceeding ₹50,000 as per RBI / PMLA compliance.",
        });
      }
    }

    // 0b. 2-Minute Velocity Lock on Same Card / Account (Allows immediate retry if prior attempt failed)
    const twoMinutesAgo = new Date(Date.now() - 2 * 60 * 1000);
    const recentDuplicate = await prisma.transaction.findFirst({
      where: {
        userId,
        serviceType: { in: ["bbps_ab", "bbpsab"] },
        createdAt: { gte: twoMinutesAgo },
        status: { notIn: ["failed", "rejected", "declined"] },
        OR: [
          { beneficiary: { contains: l4 } },
          { consumer: { contains: l4 } },
          { consumer: { contains: mob } },
        ],
      },
      orderBy: { createdAt: "desc" },
    });
    if (recentDuplicate) {
      const elapsedSeconds = Math.floor((Date.now() - new Date(recentDuplicate.createdAt).getTime()) / 1000);
      const waitSeconds = Math.max(1, 120 - elapsedSeconds);
      return res.status(429).json({
        success: false,
        message: `Security Lock: You cannot initiate another transaction to the same card (ending in ${l4}) within 2 minutes. Please wait ${waitSeconds} seconds before trying again.`,
      });
    }

    // 1. TPIN Verification (Controlled by Global Admin Security Settings)
    const secSettings = getSecuritySettings();
    const isB2BApi = Boolean(req.headers["x-api-key"] || req.headers["x-client-id"]);
    const profile = await prisma.profile.findUnique({
      where: { userId },
      select: { id: true, tpinHash: true, fullName: true, phone: true },
    });

    if (secSettings.tpinSystem) {
      if (tpin) {
        if (profile?.tpinHash) {
          const isTpinValid = await bcrypt.compare(String(tpin), profile.tpinHash);
          if (!isTpinValid) {
            return res.status(400).json({ success: false, message: "Incorrect TPIN. Authorization failed." });
          }
        }
      } else if (!isB2BApi) {
        if (!profile?.tpinHash) {
          return res.status(400).json({
            success: false,
            message: "TPIN not set. Please create your 4-digit TPIN in Settings before making payments.",
          });
        }
        return res.status(400).json({ success: false, message: "TPIN is required to authorize payment" });
      }
    }

    // 2. Night Cutoff Check
    const cutoffCheck = await isNightCutoffActiveForService("bbps_ab", userId);
    if (cutoffCheck.blocked) {
      return res.status(403).json({
        success: false,
        code: "NIGHT_CUTOFF_ACTIVE",
        message: cutoffCheck.message,
      });
    }

    // 3. User Service Access Check (Specific to BBPS AB)
    const serviceOverride = await prisma.userServiceOverride.findFirst({
      where: {
        userId,
        serviceKey: "bbps_ab",
        isEnabled: false,
      },
    });
    if (serviceOverride) {
      return res.status(403).json({ success: false, message: "BBPS AB service is currently disabled for your account." });
    }

    // 4. Rate & Fee Calculation using BBPS AB Slabs & Hierarchy
    const feeInfo = await calculateBbpsAbCharge(numAmount, userId);
    const chargeAmount = feeInfo.chargeAmount;
    const totalDeducted = Math.round((numAmount + chargeAmount) * 100) / 100;

    // 5. Wallet Balance Verification
    const wallet = await prisma.wallet.findUnique({ where: { userId } });
    if (!wallet || Number(wallet.balance) < totalDeducted) {
      return res.status(400).json({
        success: false,
        code: "INSUFFICIENT_FUNDS",
        message: `Insufficient wallet balance. Total required: ₹${totalDeducted.toFixed(2)} (Bill: ₹${numAmount} + Fee: ₹${chargeAmount.toFixed(2)}), Available: ₹${Number(wallet?.balance || 0).toFixed(2)}`,
      });
    }

    // 6. Idempotency Check
    const clientRefId = String(
      clientRef ||
      client_ref_id ||
      `BBPSAB_${Date.now()}_${Math.floor(Math.random() * 9000 + 1000)}`
    ).trim();

    const existingRefTxn = await prisma.transaction.findFirst({
      where: { OR: [{ clientRefId }, { refId: clientRefId }] },
    });
    if (existingRefTxn) {
      return res.status(409).json({
        success: false,
        code: 409,
        message: `Duplicate payment request: Reference '${clientRefId}' already exists with status '${existingRefTxn.status}'.`,
        data: { reference_id: clientRefId, status: existingRefTxn.status },
      });
    }

    const newBalance = Math.round((Number(wallet.balance) - totalDeducted) * 100) / 100;
    const bName = String(billerName || biller_name || bId);
    const maskedCard = `•••• •••• •••• ${l4}`;
    const panDesc = pan ? ` | PAN: ${pan}` : "";

    // 7. Atomic Wallet Debit & Transaction Initialization
    const [, , localTxn] = await prisma.$transaction([
      prisma.wallet.update({
        where: { userId },
        data: { balance: newBalance },
      }),
      prisma.walletTransaction.create({
        data: {
          toUserId: userId,
          amount: -totalDeducted,
          type: "bbps_ab_payment",
          description: `BBPS AB CC Bill Payment: ${bName} (${maskedCard}${panDesc}) - Bill: ₹${numAmount}, Fee: ₹${chargeAmount}`,
          toBalanceAfter: newBalance,
          createdBy: userId,
          reference: clientRefId,
        },
      }),
      prisma.transaction.create({
        data: {
          userId,
          serviceType: "bbps_ab",
          type: "bill_payment",
          sender: profile?.fullName || "Merchant",
          beneficiary: bName,
          bank: bName,
          consumer: `${maskedCard}${panDesc}`,
          category: "Credit Card Bill Pay",
          provider: "abheepay",
          amount: numAmount,
          status: "pending",
          refId: clientRefId,
          clientRefId,
        },
      }),
    ]);

    // 8. Ensure a fresh, one-time-use enquiryReferenceId from Fetch Bill API before calling Pay Bill
    let effectiveEnquiryRefId = String(enquiryReferenceId || "").trim();
    if (!effectiveEnquiryRefId || USED_ENQUIRY_IDS.has(effectiveEnquiryRefId) || effectiveEnquiryRefId.startsWith("ENQ_")) {
      try {
        const freshFetch = await abheePayBbpsService.fetchBill({
          billerId: bId,
          last4Digits: l4,
          mobileNumber: mob,
          amount: numAmount,
        });
        if (freshFetch?.data?.enquiryReferenceId) {
          effectiveEnquiryRefId = String(freshFetch.data.enquiryReferenceId).trim();
        }
      } catch (fetchErr: any) {
        console.warn("[BBPS AB] Auto-fetch fresh Request ID before payBill failed:", fetchErr?.message);
      }
    }
    if (effectiveEnquiryRefId) {
      if (USED_ENQUIRY_IDS.size > 5000) USED_ENQUIRY_IDS.clear();
      USED_ENQUIRY_IDS.add(effectiveEnquiryRefId);
    }

    // 9. Call AbheePay Downstream Switch
    let upstreamResult;
    try {
      upstreamResult = await abheePayBbpsService.payBill({
        clientRef: clientRefId,
        billerId: bId,
        last4Digits: l4,
        mobileNumber: mob,
        amount: numAmount,
        customerName: customerName || profile?.fullName,
        enquiryReferenceId: effectiveEnquiryRefId || undefined,
        customerPan: pan || undefined,
      });
    } catch (upstreamErr: any) {
      console.error("[AbheePay downstream exception]:", upstreamErr);
      // Auto-refund immediately if downstream explicitly rejects before processing
      const refundedBalance = Math.round((newBalance + totalDeducted) * 100) / 100;
      await prisma.$transaction([
        prisma.wallet.update({
          where: { userId },
          data: { balance: refundedBalance },
        }),
        prisma.walletTransaction.create({
          data: {
            toUserId: userId,
            amount: totalDeducted,
            type: "bbps_refund",
            description: `Auto-Refund for failed BBPS AB payment (${clientRefId}): ${upstreamErr.message}`,
            toBalanceAfter: refundedBalance,
            createdBy: userId,
            reference: `REFUND_${clientRefId}`,
          },
        }),
        prisma.transaction.update({
          where: { id: localTxn.id },
          data: {
            status: "failed",
          },
        }),
      ]);

      const errorDetails = {
        timestamp: new Date().toISOString(),
        service: "BBPS_AB",
        clientRef: clientRefId,
        billerId: bId,
        billerName: bName,
        cardLast4: l4,
        mobileNumber: mob,
        amount: numAmount,
        endpoint: upstreamErr.endpoint || "/api/client/cc-bill/pay",
        statusCode: upstreamErr.upstreamStatus || 500,
        errorMessage: upstreamErr.message,
        rawResponse: upstreamErr.rawResponse || null,
      };

      await logSystemActivity({
        userId,
        action: "BBPS_AB_PAYMENT_FAILED",
        module: "BBPS_AB",
        severity: "error",
        details: errorDetails,
      });

      return res.status(400).json({
        success: false,
        message: upstreamErr.message || "Upstream payment provider declined the transaction. Amount refunded.",
        errorDetails,
      });
    }

    const isSuccess = upstreamResult.success && upstreamResult.data?.status === "SUCCESS";
    const finalStatus = isSuccess ? "completed" : "pending";
    const providerRef = upstreamResult.data?.providerRefId || upstreamResult.data?.operatorRef || clientRefId;

    await prisma.transaction.update({
      where: { id: localTxn.id },
      data: {
        status: finalStatus,
        refId: providerRef,
        provider: "abheepay",
      },
    });

    if (isSuccess) {
      await prisma.notification.create({
        data: {
          userId,
          title: "BBPS AB Bill Paid Successfully 🎉",
          message: `Your credit card bill payment of ₹${numAmount} for ${bName} (${maskedCard}) was successfully processed! Ref: ${providerRef}`,
          type: "transaction",
        },
      });

      // Distribute hierarchy commissions to uplines
      try {
        await distributeHierarchyMargin({
          serviceKey: "bbps",
          amount: numAmount,
          retailerUserId: userId,
          referenceId: clientRefId,
        });
      } catch (commErr: any) {
        console.warn("[BBPS AB commission distribution warning]:", commErr.message);
      }
    }

    await logSystemActivity({
      userId,
      action: "BBPS_AB_BILL_PAYMENT",
      module: "BBPS_AB",
      severity: "info",
      details: {
        clientRef: clientRefId,
        billerId: bId,
        billerName: bName,
        amount: numAmount,
        chargeAmount,
        totalDeducted,
        status: finalStatus,
        providerRef,
      },
    });

    return res.json({
      success: true,
      message: upstreamResult.message || "Credit card bill payment initiated successfully via BBPS AB",
      data: {
        clientRef: clientRefId,
        transactionId: localTxn.id,
        billerId: bId,
        billerName: bName,
        last4Digits: l4,
        amount: numAmount,
        chargeAmount,
        grossDebitAmount: totalDeducted,
        status: finalStatus.toUpperCase(),
        providerRefId: providerRef,
        operatorRef: upstreamResult.data?.operatorRef || providerRef,
        createdAt: new Date().toISOString(),
      },
    });
  } catch (err: any) {
    console.error("[BBPS AB pay error]:", err);
    return res.status(500).json({ success: false, message: err.message || "Failed to process bill payment" });
  }
});

// ─── 5. GET /api/bbps-ab/status/:clientRef (Status Query) ───────────────────
router.get("/status/:clientRef", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const { clientRef } = req.params;
    const txn = await prisma.transaction.findFirst({
      where: { OR: [{ clientRefId: clientRef }, { refId: clientRef }] },
    });

    if (!txn) {
      return res.status(404).json({ success: false, message: `Transaction with reference '${clientRef}' not found` });
    }

    const upstreamStatus = await abheePayBbpsService.checkStatus(clientRef).catch(() => null);
    if (upstreamStatus?.data && upstreamStatus.data.status !== txn.status.toUpperCase()) {
      const newStatus = upstreamStatus.data.status === "SUCCESS" ? "completed" : upstreamStatus.data.status === "FAILED" ? "failed" : "pending";
      await prisma.transaction.update({
        where: { id: txn.id },
        data: { status: newStatus },
      });
    }

    return res.json({
      success: true,
      message: "Transaction status fetched successfully",
      data: {
        clientRef: txn.clientRefId || txn.refId,
        transactionId: txn.id,
        status: (txn.status === "completed" ? "SUCCESS" : txn.status).toUpperCase(),
        billerName: txn.beneficiary,
        last4Digits: txn.consumer?.slice(-4) || "—",
        amount: Number(txn.amount),
        chargeAmount: 0,
        providerRefId: txn.refId,
        createdAt: txn.createdAt,
      },
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

const isUuid = (val: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(val || "").trim());

router.post("/:reference/check-status", requireAuth, async (req: AuthRequest, res: Response) => {
  const { reference } = req.params;
  try {
    const txn = await prisma.transaction.findFirst({
      where: {
        OR: [
          { clientRefId: reference },
          { refId: reference },
          ...(isUuid(reference) ? [{ id: reference }] : []),
        ],
      },
    });
    if (!txn) {
      return res.status(404).json({ success: false, message: "Transaction not found" });
    }

    const targetRef = txn.clientRefId || txn.refId || reference;
    let upstreamStatus: string | null = null;
    let operatorRef: string | null = null;
    let upstreamMsg: string | null = null;

    try {
      const statusRes = await abheePayBbpsService.checkStatus(targetRef);
      if (statusRes && statusRes.data) {
        upstreamStatus = String(statusRes.data.status || "").toUpperCase();
        operatorRef = statusRes.data.operatorRef || statusRes.data.transactionId || null;
        upstreamMsg = statusRes.message || null;
      }
    } catch (e: any) {
      console.warn(`[BBPS AB check-status upstream inquiry note for ${targetRef}]:`, e.message);
      // If upstream explicitly throws error indicating rejected/failed
      if (/failed|rejected|declined|not found/i.test(e.message)) {
        upstreamStatus = "FAILED";
        upstreamMsg = e.message;
      }
    }

    let finalStatus = (txn.status === "completed" ? "SUCCESS" : txn.status.toUpperCase());

    if (upstreamStatus === "SUCCESS" && txn.status !== "completed") {
      finalStatus = "SUCCESS";
      await prisma.transaction.update({
        where: { id: txn.id },
        data: {
          status: "completed",
          ...(operatorRef ? { refId: operatorRef } : {}),
        },
      });
    } else if (upstreamStatus === "FAILED" && txn.status !== "failed" && txn.status !== "refunded") {
      finalStatus = "FAILED";
      // Perform atomic idempotent refund with full amount (principal + deducted fee)
      try {
        await executeAtomicTransactionRefund({
          transactionId: txn.id,
          reason: upstreamMsg || "Rejected by upstream biller",
          actorUserId: req.userId || txn.userId,
          actorRole: "system",
          isAutomatic: true,
        });
      } catch (refErr: any) {
        console.error(`[BBPS AB auto-refund error for ${targetRef}]:`, refErr);
        await prisma.transaction.update({
          where: { id: txn.id },
          data: { status: "failed" },
        });
      }
    }

    const updatedTxn = await prisma.transaction.findUnique({ where: { id: txn.id } });

    return res.json({
      success: true,
      status: finalStatus,
      message: `Transaction is currently ${finalStatus}${upstreamMsg ? ` (${upstreamMsg})` : ""}`,
      data: updatedTxn || txn,
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// ─── 6. GET /api/bbps-ab/transactions (Retailer Transaction History) ─────────
router.get("/transactions", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId!;
    const txns = await prisma.transaction.findMany({
      where: {
        userId,
        serviceType: { in: ["bbps_ab", "bbpsab"] },
      },
      orderBy: { createdAt: "desc" },
      take: 100,
    });

    return res.json(txns);
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// ─── 7. POST /api/bbps-ab/webhook (AbheePay CC Bill Callback Webhook) ───────
async function handleAbheePayWebhook(req: Request, res: Response) {
  try {
    const { event, clientRef, status, operatorRef, reason } = req.body || {};
    console.log("[AbheePay CC Bill Webhook Received]:", req.body);

    if (!clientRef) {
      return res.status(400).json({ success: false, message: "clientRef is required" });
    }

    const txn = await prisma.transaction.findFirst({
      where: { OR: [{ clientRefId: clientRef }, { refId: clientRef }] },
    });

    if (!txn) {
      console.warn(`[AbheePay Webhook]: Transaction with ref ${clientRef} not found.`);
      return res.json({ success: true, message: "Processed" });
    }

    const isSuccess = String(status).toUpperCase() === "SUCCESS";
    const isFailed = String(status).toUpperCase() === "FAILED";

    if (isSuccess && txn.status !== "completed") {
      await prisma.transaction.update({
        where: { id: txn.id },
        data: {
          status: "completed",
          refId: operatorRef || txn.refId,
        },
      });

      await prisma.notification.create({
        data: {
          userId: txn.userId,
          title: "BBPS AB Bill Paid Successfully 🎉",
          message: `Your credit card bill payment of ₹${txn.amount} for ${txn.beneficiary} was confirmed by the bank! Ref: ${operatorRef || txn.refId}`,
          type: "transaction",
        },
      });
    } else if (isFailed && txn.status !== "failed") {
      // Refund wallet
      const totalRefund = Number(txn.amount);
      const userWallet = await prisma.wallet.findUnique({ where: { userId: txn.userId } });
      const refundBal = Math.round((Number(userWallet?.balance || 0) + totalRefund) * 100) / 100;

      await prisma.$transaction([
        prisma.wallet.update({
          where: { userId: txn.userId },
          data: { balance: refundBal },
        }),
        prisma.walletTransaction.create({
          data: {
            toUserId: txn.userId,
            amount: totalRefund,
            type: "bbps_refund",
            description: `Auto-Refund for failed BBPS AB payment (${clientRef}): ${reason || "Biller rejected"}`,
            toBalanceAfter: refundBal,
            createdBy: txn.userId,
            reference: `REFUND_${clientRef}`,
          },
        }),
        prisma.transaction.update({
          where: { id: txn.id },
          data: {
            status: "failed",
          },
        }),
      ]);
    }

    return res.json({ success: true, message: "Webhook processed successfully" });
  } catch (err: any) {
    console.error("[AbheePay Webhook error]:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
}

router.post("/webhook", handleAbheePayWebhook);
router.post("/callback", handleAbheePayWebhook);

// ─── 8. GET & POST /api/bbps-ab/charge-ranges ────────────────────────────────
router.get("/charge-ranges", (_req: Request, res: Response) => {
  return res.json({
    success: true,
    ranges: BBPS_AB_CHARGE_RANGES,
    data: BBPS_AB_CHARGE_RANGES,
  });
});

router.post("/charge-ranges", async (req: Request, res: Response) => {
  try {
    const { ranges } = req.body;
    if (Array.isArray(ranges)) {
      BBPS_AB_CHARGE_RANGES = ranges.map((r: any, idx: number) => ({
        id: String(r.id || `bbps_ab_slab_${idx + 1}`),
        minAmount: Number(r.minAmount || 0),
        maxAmount: Number(r.maxAmount || 0),
        rateType: r.rateType === "PERCENT" ? "PERCENT" : "FLAT_FEE",
        rateValue: Number(r.rateValue || 0),
        newRate: r.newRate != null && !isNaN(Number(r.newRate)) ? Number(r.newRate) : null,
        sortOrder: Number(r.sortOrder ?? idx),
        status: (r.status === "Inactive" ? "Inactive" : "Active") as "Active" | "Inactive",
      }));
      persistBbpsAbRanges();
      return res.json({
        success: true,
        message: "BBPS AB charge ranges updated successfully",
        ranges: BBPS_AB_CHARGE_RANGES,
        data: BBPS_AB_CHARGE_RANGES,
      });
    }
    return res.status(400).json({ success: false, message: "Invalid ranges array" });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message || "Failed to update BBPS AB charge ranges" });
  }
});

bbpsAbHierarchy.registerRoutes(router);

export default router;
