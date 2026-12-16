import { Router, Request, Response } from "express";
import bcrypt from "bcryptjs";
import fs from "fs";
import path from "path";
import { prisma } from "../index";
import { requireAuth, AuthRequest } from "../middleware/auth";
import { transactionRateLimiter } from "../middleware/rateLimit";
import { formatSafeErrorMessage } from "../middleware/security";
import { distributeHierarchyMargin } from "../services/hierarchyCommissionEngine";
import { resolveServiceChargeDetails } from "../services/rateResolver";
import { createSlabHierarchyManager } from "../services/slabHierarchyHelper";
import {
  fetchCcBillOperators,
  submitCcBillPayment,
  fetchCcBillStatus,
  checkLiveCcBillStatus,
  CcBillPaymentPayload,
} from "../services/ccBillService";
import { validateUserWalletLimit, consumeUserWalletLimit, refundUserWalletLimit } from "./limits";
import { isNightCutoffActiveForService } from "../services/nightCutoffService";
import { getSecuritySettings } from "../services/securitySettingsService";
import { executeAtomicTransactionRefund } from "../services/refundService";

const router = Router();

const DATA_DIR = path.resolve(process.cwd(), "data");
const CCBILL_RANGES_FILE = path.join(DATA_DIR, "ccbill_charge_ranges.json");
const CCBILL_HIERARCHY_FILE = path.join(DATA_DIR, "ccbill_hierarchy_ranges.json");

export interface CcBillChargeRangeItem {
  id: string | number;
  minAmount: number;
  maxAmount: number;
  rateType: "FLAT_FEE" | "PERCENT";
  rateValue: number;
  newRate?: number | null;
  sortOrder: number;
  status: "Active" | "Inactive";
}

let CCBILL_CHARGE_RANGES: CcBillChargeRangeItem[] = [
  { id: "cc_1", minAmount: 1000, maxAmount: 25000, rateType: "FLAT_FEE", rateValue: 12, newRate: null, sortOrder: 0, status: "Active" },
  { id: "cc_2", minAmount: 25001, maxAmount: 49999, rateType: "FLAT_FEE", rateValue: 17, newRate: null, sortOrder: 1, status: "Active" },
];

try {
  if (fs.existsSync(CCBILL_RANGES_FILE)) {
    const raw = fs.readFileSync(CCBILL_RANGES_FILE, "utf-8");
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length > 0) {
      CCBILL_CHARGE_RANGES = parsed;
    }
  }
} catch (e) {
  console.warn("Failed to load CC Bill charge ranges:", e);
}

export function persistCcBillRanges() {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(CCBILL_RANGES_FILE, JSON.stringify(CCBILL_CHARGE_RANGES, null, 2), "utf-8");
  } catch (e) {
    console.warn("Failed to persist CC Bill charge ranges:", e);
  }
}

export const ccBillHierarchy = createSlabHierarchyManager({
  hierarchyFile: CCBILL_HIERARCHY_FILE,
  getBaseSlabs: () => CCBILL_CHARGE_RANGES,
  serviceLabel: "CC Bill Pay",
});

export function calculateCcBillCharge(amount: number): number {
  const match = CCBILL_CHARGE_RANGES.find(
    (r) => r.status === "Active" && amount >= r.minAmount && amount <= r.maxAmount
  );
  if (!match) return 0;
  const rateToUse = match.newRate != null && !isNaN(match.newRate) ? match.newRate : match.rateValue;
  if (match.rateType === "PERCENT") {
    return Math.round(((amount * rateToUse) / 100) * 100) / 100;
  }
  return rateToUse;
}

// Helper to mask credit card number (e.g. 4147********2345)
function maskCard(card: string): string {
  const clean = card.replace(/\s+/g, "");
  if (clean.length < 8) return clean;
  return `${clean.slice(0, 4)}${"*".repeat(clean.length - 8)}${clean.slice(-4)}`;
}

// ─── 1. GET /api/ccbill/operators — List CC Operators ────────────────────────
router.get("/operators", async (_req: Request, res: Response) => {
  try {
    const operators = await fetchCcBillOperators();
    return res.status(200).json({
      success: true,
      code: 200,
      message: "Credit card operators.",
      data: {
        operators,
      },
    });
  } catch (err: any) {
    console.error("[CCBILL Operators Error]:", err);
    return res.status(500).json({
      success: false,
      code: 500,
      message: err.message || "Failed to fetch credit card operators",
    });
  }
});

// ─── 2. POST /api/ccbill — Pay Credit Card Bill ──────────────────────────────
router.post("/", requireAuth, transactionRateLimiter, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId!;
    const {
      operator_code,
      operator_name,
      beneficiary_name,
      account_number,
      ifsc_code,
      bank_name,
      mobile,
      amount,
      mode,
      tpin,
    } = req.body;

    // 1. Validate Required Fields
    const numAmt = parseFloat(amount);
    if (isNaN(numAmt) || numAmt < 1 || numAmt > 200000) {
      return res.status(400).json({
        success: false,
        code: 400,
        message: "Invalid bill amount. Minimum ₹1 and maximum ₹2,00,000 allowed per transaction.",
      });
    }

    if (!operator_code) {
      return res.status(400).json({ success: false, code: 400, message: "operator_code is required." });
    }

    if (!beneficiary_name || beneficiary_name.trim().length < 2) {
      return res.status(400).json({ success: false, code: 400, message: "beneficiary_name is required." });
    }

    const cleanCard = String(account_number || "").replace(/\s+/g, "");
    if (!cleanCard || cleanCard.length < 12 || cleanCard.length > 19 || !/^\d+$/.test(cleanCard)) {
      return res.status(400).json({
        success: false,
        code: 400,
        message: "Invalid credit card number. Must be between 12 and 19 digits.",
      });
    }

    const cleanIfsc = String(ifsc_code || "").trim().toUpperCase();
    if (!cleanIfsc || cleanIfsc.length < 11) {
      return res.status(400).json({ success: false, code: 400, message: "Valid 11-digit bank IFSC code is required." });
    }

    const cleanMobile = String(mobile || "").trim();
    if (!cleanMobile || !/^\d{10}$/.test(cleanMobile)) {
      return res.status(400).json({ success: false, code: 400, message: "Valid 10-digit customer mobile is required." });
    }

    // 1a. PAN Card Check for transactions > ₹50,000 (RBI / PMLA mandatory)
    const pan = String(req.body.customer_pan || req.body.pan || "").toUpperCase().trim();
    if (numAmt > 50000) {
      if (!pan || !/^[A-Z]{5}[0-9]{4}[A-Z]{1}$/.test(pan)) {
        return res.status(400).json({
          success: false,
          code: 400,
          message: "Customer PAN Card Number is mandatory for transactions exceeding ₹50,000 as per RBI / PMLA compliance.",
        });
      }
    }

    // 1b. 2-Minute Velocity Lock on Same Card / Account (Allows immediate retry if prior attempt failed)
    const twoMinutesAgo = new Date(Date.now() - 2 * 60 * 1000);
    const cardTail = cleanCard.slice(-4);
    const recentCc = await prisma.transaction.findFirst({
      where: {
        userId,
        serviceType: { in: ["cc_bill", "ccbill", "cc_bill_pay"] },
        createdAt: { gte: twoMinutesAgo },
        status: { notIn: ["failed", "rejected", "declined"] },
        OR: [
          { beneficiary: { contains: cardTail } },
          { consumer: { contains: cardTail } },
          { consumer: { contains: cleanMobile } },
        ],
      },
      orderBy: { createdAt: "desc" },
    });
    if (recentCc) {
      const elapsedSeconds = Math.floor((Date.now() - new Date(recentCc.createdAt).getTime()) / 1000);
      const waitSeconds = Math.max(1, 120 - elapsedSeconds);
      return res.status(429).json({
        success: false,
        code: 429,
        message: `Security Lock: You cannot initiate another transaction to the same card (ending in ${cardTail}) within 2 minutes. Please wait ${waitSeconds} seconds before trying again.`,
      });
    }

    // 1b. Night Cutoff Check & User Service Override
    const cutoffCheck = await isNightCutoffActiveForService("cc_bill_pay", userId);
    if (cutoffCheck.blocked) {
      return res.status(403).json({
        success: false,
        code: "NIGHT_CUTOFF_ACTIVE",
        message: cutoffCheck.message,
      });
    }

    // Check if user has an explicit active override or is disabled
    const userOverrides = await prisma.userServiceOverride.findMany({
      where: { userId, serviceKey: { in: ["cc_bill_pay", "ccbill", "credit_card"] } },
    });
    const hasExplicitEnable = userOverrides.some((ov) => ov.isEnabled === true);
    const hasDisabledOverride = userOverrides.some((ov) => ov.isEnabled === false);

    if (hasDisabledOverride && !hasExplicitEnable) {
      return res.status(403).json({ success: false, message: "Credit Card Bill Pay is disabled for your account." });
    }

    // 2. Validate TPIN if configured
    if (tpin) {
      const profile = await prisma.profile.findUnique({
        where: { userId },
        select: { tpinHash: true },
      });
      if (profile?.tpinHash) {
        const ok = await bcrypt.compare(String(tpin).trim(), profile.tpinHash);
        if (!ok) {
          return res.status(403).json({ success: false, code: 403, message: "Invalid T-PIN. Transaction rejected." });
        }
      }
    }

    // 3. Resolve Surcharge / Service Fee (Override -> Admin Default -> DB Slab; block if unset)
    const chargeDetails = await resolveServiceChargeDetails({
      prisma,
      amount: numAmt,
      userId,
      serviceKeys: ["cc_bill_pay", "ccbill", "credit_card"],
      adminSlabs: CCBILL_CHARGE_RANGES,
      getHierarchySlabs: ccBillHierarchy.getRoleHierarchySlabs,
      allowZeroNewRate: true,
    });
    if (!chargeDetails.found) {
      return res.status(400).json({
        success: false,
        code: "RATE_NOT_SET",
        message: "Rate not set for Credit Card Bill Pay at this amount. Please contact Admin.",
      });
    }
    const chargeAmount = chargeDetails.charge;

    const totalDeducted = Math.round((numAmt + chargeAmount) * 100) / 100;

    // 4. Check Wallet Balance (QR Wallet under strict rules)
    const secSettings = getSecuritySettings();
    const strictEnabled = secSettings.strictWalletRules !== false;
    const requestedWalletSource = String(req.body.wallet_source || req.body.walletSource || "").toLowerCase().trim();
    const deductFromQr = strictEnabled ? true : requestedWalletSource !== "main";

    const wallet = await prisma.wallet.findUnique({ where: { userId } });
    if (!wallet) return res.status(404).json({ success: false, code: 404, message: "Wallet not found" });

    const currentUsable = deductFromQr
      ? Number((wallet as any).eWalletBalance || 0)
      : Number(wallet.balance || 0);
    const walletLabel = deductFromQr ? "QR Wallet" : "Main Wallet";

    if (currentUsable < totalDeducted) {
      return res.status(400).json({
        success: false,
        code: 400,
        message: `Insufficient ${walletLabel} balance. Total required: ₹${totalDeducted.toFixed(2)} (Bill: ₹${numAmt} + Fee: ₹${chargeAmount.toFixed(2)}), Current ${walletLabel} balance: ₹${currentUsable.toFixed(2)}.`,
      });
    }

    // Check outgoing wallet transaction limits
    const limitCheck = await validateUserWalletLimit(userId, numAmt, "Credit Card Bill Pay");
    if (!limitCheck.allowed) {
      return res.status(400).json({
        success: false,
        code: 400,
        message: limitCheck.error,
      });
    }

    // 5. Generate or Adopt Client Reference ID
    const refDate = new Date().toISOString().replace(/\D/g, "").slice(2, 14);
    const randomHex = Math.floor(1000 + Math.random() * 9000);
    const clientSuppliedRef = req.body.client_ref || req.body.client_ref_id || req.body.reference_id;
    const referenceId = clientSuppliedRef && String(clientSuppliedRef).trim()
      ? String(clientSuppliedRef).trim()
      : `CCB${refDate}${randomHex}`;
    const maskedCardNumber = maskCard(cleanCard);
    const cleanMode = String(mode || "IMPS").toUpperCase();
    const newBalance = Math.round((currentUsable - totalDeducted) * 100) / 100;
    const updateWalletData: any = deductFromQr ? { eWalletBalance: newBalance } : { balance: newBalance };

    // 6. Deduct from wallet atomically before calling upstream
    const [, walletTxn, localTxn] = await prisma.$transaction([
      prisma.wallet.update({
        where: { userId },
        data: updateWalletData,
      }),
      prisma.walletTransaction.create({
        data: {
          toUserId: userId,
          amount: totalDeducted,
          type: deductFromQr ? "cc_bill_qr_payment" : "cc_bill_payment",
          description: `CC Bill Payment: ${bank_name || "Credit Card"} (${maskedCardNumber}) - ${beneficiary_name} [${walletLabel}]`,
          toBalanceAfter: newBalance,
          createdBy: userId,
          reference: referenceId,
        },
      }),
      prisma.transaction.create({
        data: {
          userId,
          serviceType: "cc_bill_pay",
          type: cleanMode,
          sender: cleanMobile,
          beneficiary: `${beneficiary_name} (${maskedCardNumber})`,
          bank: bank_name || "Credit Card",
          provider: operator_name || String(operator_code),
          category: "Credit Card Bill",
          amount: numAmt,
          status: "pending",
          clientRefId: referenceId,
        },
      }),
      prisma.notification.create({
        data: {
          userId,
          title: "CC Bill Initiated",
          message: `Bill of ₹${numAmt} for card ${maskedCardNumber} (${beneficiary_name}) initiated. Ref: ${referenceId}`,
          type: "transaction",
        },
      }),
    ]);

    // Track daily limit consumption
    await consumeUserWalletLimit(userId, numAmt);

    // 7. Call Upstream Provider
    const upstreamPayload: CcBillPaymentPayload = {
      operator_code: Number(operator_code),
      operator_name,
      beneficiary_name: beneficiary_name.trim(),
      account_number: cleanCard,
      ifsc_code: cleanIfsc,
      bank_name: bank_name || "Credit Card",
      mobile: cleanMobile,
      amount: numAmt,
      mode: cleanMode as any,
    };

    const upstreamRes = await submitCcBillPayment(upstreamPayload, referenceId);
    const isSuccess = upstreamRes.success && (upstreamRes.data?.status === "success" || upstreamRes.code === 201 || upstreamRes.code === 200);
    const isPending = upstreamRes.data?.status === "pending" || upstreamRes.code === 202;

    if (isSuccess) {
      const resolvedUtr = upstreamRes.data?.utr_number || upstreamRes.data?.gateway_txn_id || referenceId;
      await prisma.transaction.update({
        where: { id: localTxn.id },
        data: {
          status: "success",
          refId: resolvedUtr,
        },
      });

      // Distribute hierarchy margin to parent tiers (Distributor, MD, SD)
      try {
        await distributeHierarchyMargin({
          serviceKey: "cc_bill_pay",
          amount: numAmt,
          retailerUserId: userId,
          referenceId,
          isFlat: true,
        });
      } catch (hErr) {
        console.error("[CC Bill Margin Distribution Error]:", hErr);
      }

      return res.status(201).json({
        success: true,
        code: 201,
        message: upstreamRes.message || "Credit card bill payment initiated successfully.",
        data: {
          reference_id: referenceId,
          gateway_txn_id: upstreamRes.data?.gateway_txn_id || referenceId,
          utr_number: resolvedUtr,
          status: "success",
          amount: numAmt,
          charge_amount: chargeAmount,
          total_deducted: totalDeducted,
          card_holder: beneficiary_name,
          card_number: maskedCardNumber,
          mode: cleanMode,
          wallet_balance: Math.round(newBalance * 100) / 100,
        },
      });
    }

    if (isPending) {
      return res.status(200).json({
        success: true,
        code: 200,
        message: upstreamRes.message || "Credit card bill payment is pending processing.",
        data: {
          reference_id: referenceId,
          gateway_txn_id: upstreamRes.data?.gateway_txn_id || null,
          utr_number: upstreamRes.data?.utr_number || null,
          status: "pending",
          amount: numAmt,
          charge_amount: chargeAmount,
          total_deducted: totalDeducted,
          card_holder: beneficiary_name,
          card_number: maskedCardNumber,
          mode: cleanMode,
          wallet_balance: Math.round(newBalance * 100) / 100,
        },
      });
    }

    // 8. Auto-Refund on Upstream Failure (Status 3 / Failed)
    const refundBal = Math.round((newBalance + totalDeducted) * 100) / 100;
    const refundUpdateData: any = deductFromQr ? { eWalletBalance: refundBal } : { balance: refundBal };
    await prisma.$transaction([
      prisma.wallet.update({
        where: { userId },
        data: refundUpdateData,
      }),
      prisma.walletTransaction.create({
        data: {
          toUserId: userId,
          amount: totalDeducted,
          type: deductFromQr ? "cc_bill_qr_refund" : "cc_bill_refund",
          description: `Auto-Refund: CC Bill Payment Failed (Ref: ${referenceId}) [${walletLabel}]`,
          toBalanceAfter: refundBal,
          createdBy: userId,
          reference: referenceId,
        },
      }),
      prisma.transaction.update({
        where: { id: localTxn.id },
        data: {
          status: "failed",
          refId: upstreamRes.message || "Upstream payment declined",
        },
      }),
      prisma.notification.create({
        data: {
          userId,
          title: "CC Bill Refunded",
          message: `Payment of ₹${numAmt} failed and ₹${totalDeducted.toFixed(2)} was refunded to your wallet. Reason: ${upstreamRes.message || "Payment switch error"}`,
          type: "transaction",
        },
      }),
    ]);

    await refundUserWalletLimit(userId, numAmt);

    return res.status(400).json({
      success: false,
      code: 400,
      message: upstreamRes.message || "Credit card bill payment failed. Amount has been refunded to your wallet.",
      data: {
        reference_id: referenceId,
        status: "failed",
        amount: numAmt,
        wallet_balance: Math.round(refundBal * 100) / 100,
      },
    });
  } catch (err: any) {
    console.error("[CC Bill Payment Error]:", err);
    return res.status(500).json({
      success: false,
      code: 500,
      message: formatSafeErrorMessage(err, "CC Bill payment execution failed"),
    });
  }
});

// ─── 5. GET & POST /api/ccbill/charge-ranges & hierarchy-ranges (must be before /:reference) ──
router.get("/charge-ranges", (_req: Request, res: Response) => {
  return res.json({
    success: true,
    ranges: CCBILL_CHARGE_RANGES,
    data: CCBILL_CHARGE_RANGES,
  });
});

router.post("/charge-ranges", async (req: Request, res: Response) => {
  try {
    const { ranges } = req.body;
    if (Array.isArray(ranges)) {
      CCBILL_CHARGE_RANGES = ranges.map((r: any, idx: number) => ({
        id: String(r.id || `cc_slab_${idx + 1}`),
        minAmount: Number(r.minAmount || 0),
        maxAmount: Number(r.maxAmount || 0),
        rateType: r.rateType === "PERCENT" ? "PERCENT" : "FLAT_FEE",
        rateValue: Number(r.rateValue || 0),
        newRate: r.newRate != null && !isNaN(Number(r.newRate)) ? Number(r.newRate) : null,
        sortOrder: Number(r.sortOrder ?? idx),
        status: (r.status === "Inactive" ? "Inactive" : "Active") as "Active" | "Inactive",
      }));
      persistCcBillRanges();
      return res.json({
        success: true,
        message: "CC Bill charge ranges updated successfully",
        ranges: CCBILL_CHARGE_RANGES,
        data: CCBILL_CHARGE_RANGES,
      });
    }
    return res.status(400).json({ success: false, message: "Invalid ranges array" });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message || "Failed to update CC Bill charge ranges" });
  }
});

ccBillHierarchy.registerRoutes(router);

// ─── 3. GET /api/ccbill/:reference — Get CC Bill Status ──────────────────────
router.get("/:reference", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const { reference } = req.params;
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(reference);
    const localTxn = await prisma.transaction.findFirst({
      where: {
        serviceType: "cc_bill_pay",
        OR: [{ clientRefId: reference }, ...(isUuid ? [{ id: reference }] : [])],
      },
    });

    if (!localTxn) {
      return res.status(404).json({ success: false, code: 404, message: "Transaction not found." });
    }

    return res.status(200).json({
      success: true,
      code: 200,
      message: "Transaction details.",
      data: {
        reference_id: localTxn.clientRefId || localTxn.id,
        status: localTxn.status,
        amount: Number(localTxn.amount),
        card_holder: localTxn.beneficiary,
        bank: localTxn.bank,
        utr_number: localTxn.refId,
        created_at: localTxn.createdAt,
      },
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, code: 500, message: err.message });
  }
});

// ─── 4. POST /api/ccbill/:reference/check-status — Check Live Status ──────────
router.post("/:reference/check-status", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const { reference } = req.params;
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(reference);
    const localTxn = await prisma.transaction.findFirst({
      where: {
        serviceType: "cc_bill_pay",
        OR: [{ clientRefId: reference }, ...(isUuid ? [{ id: reference }] : [])],
      },
    });

    if (!localTxn) {
      return res.status(404).json({ success: false, code: 404, message: "Transaction not found." });
    }

    const liveRes = await checkLiveCcBillStatus(localTxn.clientRefId || reference);
    const newStatus = String(liveRes.data?.status || liveRes.status || "").toLowerCase();

    if (newStatus === "success" && localTxn.status !== "success") {
      const resolvedUtr = liveRes.data?.utr_number || liveRes.data?.gateway_txn_id || localTxn.refId;
      await prisma.transaction.update({
        where: { id: localTxn.id },
        data: {
          status: "success",
          refId: resolvedUtr,
        },
      });

      // Distribute hierarchy margin
      try {
        await distributeHierarchyMargin({
          serviceKey: "cc_bill_pay",
          amount: Number(localTxn.amount),
          retailerUserId: localTxn.userId,
          referenceId: localTxn.clientRefId || reference,
          isFlat: true,
        });
      } catch (mErr) {
        console.error("[CC Bill Check Status Margin Error]:", mErr);
      }
    } else if ((newStatus === "failed" || newStatus === "reversed") && localTxn.status !== "failed" && localTxn.status !== "refunded") {
      // Auto-refund wallet atomically with fee included and double-credit protection
      try {
        await executeAtomicTransactionRefund({
          transactionId: localTxn.id,
          reason: liveRes.message || "Failed / Reversed upstream",
          actorUserId: req.userId || localTxn.userId,
          actorRole: "system",
          isAutomatic: true,
        });
      } catch (refErr) {
        console.error("[CC Bill Check Status Auto-Refund Error]:", refErr);
        await prisma.transaction.update({
          where: { id: localTxn.id },
          data: { status: "failed" },
        });
      }
    }

    return res.status(200).json({
      success: true,
      code: 200,
      message: "Status checked and updated.",
      data: {
        reference_id: localTxn.clientRefId || reference,
        status: newStatus || localTxn.status,
        gateway_txn_id: liveRes.data?.gateway_txn_id || null,
        utr_number: liveRes.data?.utr_number || localTxn.refId,
      },
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, code: 500, message: err.message });
  }
});

// ─── 5. GET /api/ccbill — List CC Bill Transactions ───────────────────────────
router.get("/", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId!;
    const userRole = await prisma.userRole.findFirst({ where: { userId } });
    const isAdmin = userRole?.role === "admin";

    const { status, from, to, per_page = "15", page = "1", search } = req.query;
    const take = Math.min(100, Math.max(1, parseInt(String(per_page)) || 15));
    const skip = (Math.max(1, parseInt(String(page)) || 1) - 1) * take;

    const where: any = {
      serviceType: "cc_bill_pay",
    };

    if (!isAdmin) {
      where.userId = userId;
    }

    if (status && String(status).trim()) {
      where.status = String(status).trim().toLowerCase();
    }

    if (from || to) {
      where.createdAt = {};
      if (from) where.createdAt.gte = new Date(String(from));
      if (to) {
        const toDate = new Date(String(to));
        toDate.setHours(23, 59, 59, 999);
        where.createdAt.lte = toDate;
      }
    }

    if (search && String(search).trim()) {
      const q = String(search).trim();
      where.OR = [
        { clientRefId: { contains: q, mode: "insensitive" } },
        { refId: { contains: q, mode: "insensitive" } },
        { beneficiary: { contains: q, mode: "insensitive" } },
        { sender: { contains: q, mode: "insensitive" } },
      ];
    }

    const [total, txns] = await Promise.all([
      prisma.transaction.count({ where }),
      prisma.transaction.findMany({
        where,
        orderBy: { createdAt: "desc" },
        take,
        skip,
      }),
    ]);

    const formattedTransactions = txns.map((t) => ({
      id: t.id,
      reference_id: t.clientRefId || t.id,
      utr_number: t.refId,
      card_holder: t.beneficiary,
      bank_name: t.bank,
      operator: t.provider,
      mobile: t.sender,
      amount: Number(t.amount || 0),
      mode: t.type || "IMPS",
      status: t.status,
      created_at: t.createdAt,
    }));

    return res.status(200).json({
      success: true,
      code: 200,
      message: "Credit card bill list.",
      data: {
        transactions: formattedTransactions,
        pagination: {
          total,
          per_page: take,
          current_page: Math.floor(skip / take) + 1,
          last_page: Math.ceil(total / take) || 1,
        },
      },
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, code: 500, message: err.message });
  }
});

// ─── 6. POST /api/ccbill/webhook & /api/ccbill/callback — RechargeKit Webhook Handler ──
export async function processCcBillWebhookPayload(payload: any): Promise<{ success: boolean; message: string; data?: any }> {
  try {
    const data = payload?.data || payload || {};
    const rawRef =
      data.reference_id ||
      data.reference ||
      data.client_ref_id ||
      payload?.reference_id ||
      payload?.reference;

    if (!rawRef) {
      console.warn("[CCBILL Webhook]: No reference ID in webhook payload");
      return { success: true, message: "Ignored: No reference found" };
    }

    const rawStatus = String(data.status || payload?.status || "").toLowerCase();
    const utr = data.utr_number || data.utr || data.rrn || payload?.utr_number || payload?.utr || null;
    const gatewayTxnId = data.gateway_txn_id || data.txn_id || payload?.gateway_txn_id || null;

    // Find local transaction
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(rawRef));
    const localTxn = await prisma.transaction.findFirst({
      where: {
        OR: [
          { clientRefId: String(rawRef) },
          ...(isUuid ? [{ id: String(rawRef) }] : []),
        ],
        serviceType: "cc_bill_pay",
      },
    });

    if (!localTxn) {
      console.warn(`[CCBILL Webhook]: Transaction not found for ref ${rawRef}`);
      return { success: true, message: "Transaction not found locally" };
    }

    // Determine normalized status: 1 = success, 2 = pending, 3 = failed
    let newStatus: "success" | "pending" | "failed" | null = null;
    if (rawStatus === "success" || rawStatus === "1" || rawStatus === "approved") {
      newStatus = "success";
    } else if (rawStatus === "failed" || rawStatus === "3" || rawStatus === "reversed" || rawStatus === "rejected") {
      newStatus = "failed";
    } else if (rawStatus === "pending" || rawStatus === "2" || rawStatus === "processing") {
      newStatus = "pending";
    }

    if (newStatus === "success" && localTxn.status !== "success") {
      const resolvedUtr = utr || gatewayTxnId || localTxn.refId || localTxn.clientRefId;
      await prisma.transaction.update({
        where: { id: localTxn.id },
        data: {
          status: "success",
          refId: resolvedUtr,
        },
      });

      // Distribute hierarchy margin
      try {
        await distributeHierarchyMargin({
          serviceKey: "cc_bill_pay",
          amount: Number(localTxn.amount),
          retailerUserId: localTxn.userId,
          referenceId: localTxn.clientRefId || localTxn.id,
          isFlat: true,
        });
      } catch (hErr) {
        console.error("[CCBILL Webhook Margin Error]:", hErr);
      }

      await prisma.notification.create({
        data: {
          userId: localTxn.userId,
          title: "CC Bill Payment Success",
          message: `Bill payment of ₹${localTxn.amount} for card ${localTxn.beneficiary} is successful. UTR: ${resolvedUtr}`,
          type: "transaction",
        },
      });
    } else if (newStatus === "failed" && localTxn.status === "pending") {
      // Auto-refund wallet
      const wallet = await prisma.wallet.findUnique({ where: { userId: localTxn.userId } });
      if (wallet) {
        const refundAmt = Number(localTxn.amount);
        const newBal = Number(wallet.balance) + refundAmt;

        await prisma.$transaction([
          prisma.wallet.update({
            where: { userId: localTxn.userId },
            data: { balance: newBal },
          }),
          prisma.walletTransaction.create({
            data: {
              toUserId: localTxn.userId,
              amount: refundAmt,
              type: "cc_bill_refund",
              description: `Auto-Refund: CC Bill Payment Failed (Ref: ${localTxn.clientRefId})`,
              toBalanceAfter: newBal,
              createdBy: localTxn.userId,
              reference: localTxn.clientRefId || localTxn.id,
            },
          }),
          prisma.transaction.update({
            where: { id: localTxn.id },
            data: { status: "failed" },
          }),
          prisma.notification.create({
            data: {
              userId: localTxn.userId,
              title: "CC Bill Payment Refunded",
              message: `Payment of ₹${localTxn.amount} failed and has been auto-refunded to your wallet.`,
              type: "transaction",
            },
          }),
        ]);
        await refundUserWalletLimit(localTxn.userId, refundAmt);
      }
    }

    return {
      success: true,
      message: "Webhook processed successfully",
      data: {
        reference_id: localTxn.clientRefId || localTxn.id,
        status: newStatus || localTxn.status,
      },
    };
  } catch (err: any) {
    console.error("[CCBILL Webhook Exception]:", err);
    return { success: false, message: err.message };
  }
}

const handleCcBillWebhook = async (req: Request, res: Response) => {
  const payload = req.body || {};
  console.log("[CCBILL Webhook Received]:", JSON.stringify(payload));
  const result = await processCcBillWebhookPayload(payload);
  return res.status(200).json(result);
};

router.post("/webhook", handleCcBillWebhook);
router.post("/callback", handleCcBillWebhook);

export default router;
