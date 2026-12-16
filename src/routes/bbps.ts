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
  fetchBbpsOperators,
  fetchBbpsBill,
  payBbpsBill,
  checkBbpsStatus,
  BbpsFetchPayload,
  BbpsPayPayload,
} from "../services/bbpsService";
import { validateUserWalletLimit, consumeUserWalletLimit, refundUserWalletLimit } from "./limits";
import { isNightCutoffActiveForService } from "../services/nightCutoffService";
import { getSecuritySettings } from "../services/securitySettingsService";
import { executeAtomicTransactionRefund } from "../services/refundService";

const router = Router();

const DATA_DIR = path.resolve(process.cwd(), "data");
const BBPS_RANGES_FILE = path.join(DATA_DIR, "bbps_charge_ranges.json");
const BBPS_HIERARCHY_FILE = path.join(DATA_DIR, "bbps_hierarchy_ranges.json");

export interface BbpsChargeRangeItem {
  id: string | number;
  minAmount: number;
  maxAmount: number;
  rateType: "FLAT_FEE" | "PERCENT";
  rateValue: number;
  newRate?: number | null;
  sortOrder: number;
  status: "Active" | "Inactive";
}

let BBPS_CHARGE_RANGES: BbpsChargeRangeItem[] = [
  { id: "bbps_1", minAmount: 1, maxAmount: 25000, rateType: "FLAT_FEE", rateValue: 5, newRate: null, sortOrder: 0, status: "Active" },
  { id: "bbps_2", minAmount: 25001, maxAmount: 50000, rateType: "FLAT_FEE", rateValue: 10, newRate: null, sortOrder: 1, status: "Active" },
  { id: "bbps_3", minAmount: 50001, maxAmount: 100000, rateType: "FLAT_FEE", rateValue: 15, newRate: null, sortOrder: 2, status: "Active" },
  { id: "bbps_4", minAmount: 100001, maxAmount: 200000, rateType: "FLAT_FEE", rateValue: 20, newRate: null, sortOrder: 3, status: "Active" },
];

try {
  if (fs.existsSync(BBPS_RANGES_FILE)) {
    const raw = fs.readFileSync(BBPS_RANGES_FILE, "utf-8");
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length > 0) {
      BBPS_CHARGE_RANGES = parsed;
    }
  }
} catch (e) {
  console.warn("Failed to load BBPS charge ranges:", e);
}

export function persistBbpsRanges() {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(BBPS_RANGES_FILE, JSON.stringify(BBPS_CHARGE_RANGES, null, 2), "utf-8");
  } catch (e) {
    console.warn("Failed to persist BBPS charge ranges:", e);
  }
}

export const bbpsHierarchy = createSlabHierarchyManager({
  hierarchyFile: BBPS_HIERARCHY_FILE,
  getBaseSlabs: () => BBPS_CHARGE_RANGES,
  serviceLabel: "BBPS",
});

export function calculateBbpsCharge(amount: number): number {
  const match = BBPS_CHARGE_RANGES.find(
    (r) => r.status === "Active" && amount >= r.minAmount && amount <= r.maxAmount
  );
  if (!match) return 0;
  const rateToUse = match.newRate != null && !isNaN(match.newRate) ? match.newRate : match.rateValue;
  if (match.rateType === "PERCENT") {
    return Math.round(((amount * rateToUse) / 100) * 100) / 100;
  }
  return rateToUse;
}

// Helper to mask card number if passed in input_params
function getMaskedInputParamValue(paramName: string, paramValue: string): string {
  const norm = paramName.toLowerCase();
  if (norm.includes("card") || norm.includes("account") || norm.includes("number")) {
    const clean = paramValue.replace(/\s+/g, "");
    if (clean.length >= 8) {
      return `${clean.slice(0, 4)}********${clean.slice(-4)}`;
    }
  }
  return paramValue;
}

// ─── 1. GET /api/bbps/operators — List BBPS Credit Card Operators ────────────
router.get("/operators", async (req: Request, res: Response) => {
  try {
    const category = (req.query.category as string) || "Credit Card";
    const operators = await fetchBbpsOperators(category);
    return res.status(200).json({
      success: true,
      code: 200,
      message: "BBPS operators fetched successfully.",
      data: {
        category,
        count: operators.length,
        operators,
      },
    });
  } catch (err: any) {
    console.error("[BBPS Operators Error]:", err);
    return res.status(500).json({
      success: false,
      code: 500,
      message: err.message || "Failed to fetch BBPS operators",
    });
  }
});

// ─── 2. POST /api/bbps/fetch — Fetch Outstanding Bill ────────────────────────
router.post("/fetch", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const { biller_id, customer_mobile, input_params, biller_adhoc, customer_email } = req.body;

    if (!biller_id) {
      return res.status(400).json({ success: false, message: "biller_id is required" });
    }
    if (!customer_mobile || String(customer_mobile).length < 10) {
      return res.status(400).json({ success: false, message: "Valid 10-digit customer_mobile is required" });
    }
    if (!Array.isArray(input_params) || input_params.length === 0) {
      return res.status(400).json({ success: false, message: "input_params array is required" });
    }

    const payload: BbpsFetchPayload = {
      biller_id,
      customer_mobile: String(customer_mobile).trim(),
      biller_adhoc: Boolean(biller_adhoc),
      input_params,
      customer_email,
      init_channel: "AGT",
    };

    const fetchResult = await fetchBbpsBill(payload);
    return res.status(fetchResult.code || (fetchResult.success ? 200 : 400)).json(fetchResult);
  } catch (err: any) {
    console.error("[BBPS Fetch Error]:", err);
    return res.status(500).json({
      success: false,
      code: 500,
      message: formatSafeErrorMessage(err) || "Failed to fetch bill",
    });
  }
});

// ─── 3. POST /api/bbps/pay — Pay Credit Card Bill via BBPS ───────────────────
router.post("/pay", requireAuth, transactionRateLimiter, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId!;
    const {
      biller_id,
      biller_name,
      customer_mobile,
      amount,
      input_params,
      fetch_request_id,
      biller_response,
      additional_info,
      remitter_name,
      customer_pan,
      customer_aadhaar,
      biller_adhoc,
      payment_mode,
      tpin,
      client_ref_id,
      clientRef,
    } = req.body;

    const numAmount = Number(amount);
    if (!numAmount || isNaN(numAmount) || numAmount <= 0) {
      return res.status(400).json({ success: false, message: "Valid positive amount is required" });
    }
    if (numAmount > 50000) {
      return res.status(400).json({
        success: false,
        message: "Maximum single BBPS payment limit is ₹50,000. For higher bills, please pay in multiple slots up to ₹50,000 each.",
      });
    }
    if (!biller_id) {
      return res.status(400).json({ success: false, message: "biller_id is required" });
    }
    if (!customer_mobile) {
      return res.status(400).json({ success: false, message: "customer_mobile is required" });
    }
    if (!Array.isArray(input_params) || input_params.length === 0) {
      return res.status(400).json({ success: false, message: "input_params are required" });
    }

    // 0a. PAN Card Check for transactions > ₹50,000 (RBI / PMLA mandatory)
    const pan = String(customer_pan || req.body.pan || "").toUpperCase().trim();
    if (numAmount > 50000) {
      if (!pan || !/^[A-Z]{5}[0-9]{4}[A-Z]{1}$/.test(pan)) {
        return res.status(400).json({
          success: false,
          message: "Customer PAN Card Number is mandatory for transactions exceeding ₹50,000 as per RBI / PMLA compliance.",
        });
      }
    }

    // 0b. 2-Minute Velocity Lock on Same Card / Account (Allows immediate retry if prior attempt failed)
    const primaryAccount = String(
      input_params.find((p: any) => p.paramName?.toLowerCase().includes("card") || p.paramName?.toLowerCase().includes("account") || p.paramName?.toLowerCase().includes("number"))?.paramValue ||
      customer_mobile ||
      ""
    ).trim();

    const twoMinutesAgo = new Date(Date.now() - 2 * 60 * 1000);
    const recentDuplicate = await prisma.transaction.findFirst({
      where: {
        userId,
        serviceType: "bbps",
        createdAt: { gte: twoMinutesAgo },
        status: { notIn: ["failed", "rejected", "declined"] },
        OR: [
          { consumer: { contains: primaryAccount } },
          { beneficiary: { contains: primaryAccount } },
        ],
      },
      orderBy: { createdAt: "desc" },
    });
    if (recentDuplicate) {
      const elapsedSeconds = Math.floor((Date.now() - new Date(recentDuplicate.createdAt).getTime()) / 1000);
      const waitSeconds = Math.max(1, 120 - elapsedSeconds);
      return res.status(429).json({
        success: false,
        message: `Security Lock: You cannot initiate another transaction to the same card/account within 2 minutes. Please wait ${waitSeconds} seconds before trying again.`,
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

    // 2. Service Access Check
    const cutoffCheck = await isNightCutoffActiveForService("bbps", userId);
    if (cutoffCheck.blocked) {
      return res.status(403).json({
        success: false,
        code: "NIGHT_CUTOFF_ACTIVE",
        message: cutoffCheck.message,
      });
    }

    const serviceOverride = await prisma.userServiceOverride.findFirst({
      where: { userId, serviceKey: "bbps", isEnabled: false },
    });
    if (serviceOverride) {
      return res.status(403).json({ success: false, message: "BBPS service is disabled for your account." });
    }

    // 3. Platform Charge / Commission Calculation (Override -> Admin Default -> DB Slab; block if unset)
    const chargeDetails = await resolveServiceChargeDetails({
      prisma,
      amount: numAmount,
      userId,
      serviceKeys: ["bbps", "credit_card", "cc_bill_pay"],
      adminSlabs: BBPS_CHARGE_RANGES,
      getHierarchySlabs: bbpsHierarchy.getRoleHierarchySlabs,
      allowZeroNewRate: true,
    });
    if (!chargeDetails.found) {
      return res.status(400).json({
        success: false,
        code: "RATE_NOT_SET",
        message: "Rate not set for BBPS at this amount. Please contact Admin.",
      });
    }
    const chargeAmount = chargeDetails.charge;

    const totalDeducted = Math.round((numAmount + chargeAmount) * 100) / 100;

    // 4. Wallet Balance Verification (QR Wallet by default under Strict Rules)
    const strictEnabled = secSettings.strictWalletRules !== false;
    const requestedWalletSource = String(req.body.wallet_source || req.body.walletSource || "").toLowerCase().trim();
    const deductFromQr = strictEnabled ? true : requestedWalletSource !== "main";

    const wallet = await prisma.wallet.findUnique({ where: { userId } });
    if (!wallet) return res.status(404).json({ success: false, message: "Wallet not found" });

    const currentUsable = deductFromQr
      ? Number((wallet as any).eWalletBalance || 0)
      : Number(wallet.balance || 0);
    const walletLabel = deductFromQr ? "QR Wallet" : "Main Wallet";

    if (currentUsable < totalDeducted) {
      return res.status(400).json({
        success: false,
        message: `Insufficient ${walletLabel} balance. Required: ₹${totalDeducted.toFixed(2)} (Bill: ₹${numAmount} + Charge: ₹${chargeAmount.toFixed(2)}), Available in ${walletLabel}: ₹${currentUsable.toFixed(2)}`,
      });
    }

    // Check outgoing wallet transaction limits
    const limitCheck = await validateUserWalletLimit(userId, numAmount, "BBPS");
    if (!limitCheck.allowed) {
      return res.status(400).json({
        success: false,
        message: limitCheck.error,
      });
    }

    // 5. Unique Reference Generation & Idempotency Check
    const clientRefId = String(
      client_ref_id ||
      clientRef ||
      `BBPS_${Date.now()}_${Math.floor(Math.random() * 9000 + 1000)}`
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
    const newBalance = Math.round((currentUsable - totalDeducted) * 100) / 100;
    const updateWalletData: any = deductFromQr ? { eWalletBalance: newBalance } : { balance: newBalance };

    // Mask card param for secure logging & receipt
    const primaryInput = input_params[0];
    const maskedAccount = primaryInput
      ? getMaskedInputParamValue(primaryInput.paramName, primaryInput.paramValue)
      : biller_id;
    const panDesc = pan ? ` | PAN: ${pan}` : "";

    // 6. Atomic Debit & Pending Transaction Creation
    const [, walletTxn, localTxn] = await prisma.$transaction([
      prisma.wallet.update({
        where: { userId },
        data: updateWalletData,
      }),
      prisma.walletTransaction.create({
        data: {
          toUserId: userId,
          amount: -totalDeducted,
          type: deductFromQr ? "bbps_qr_bill_payment" : "bbps_bill_payment",
          description: `BBPS CC Bill Payment for ${biller_name || biller_id} (${maskedAccount}${panDesc}) [${walletLabel}] - Bill: ₹${numAmount}, Fee: ₹${chargeAmount}`,
          toBalanceAfter: newBalance,
          createdBy: userId,
          reference: clientRefId,
        },
      }),
      prisma.transaction.create({
        data: {
          userId,
          serviceType: "bbps",
          type: "bill_payment",
          sender: profile.fullName || "Merchant",
          beneficiary: biller_name || biller_id,
          bank: biller_name || "Credit Card",
          consumer: `${maskedAccount}${panDesc}`,
          category: "Credit Card Bill Pay",
          provider: "bbps_billavenue",
          amount: numAmount,
          status: "pending",
          refId: clientRefId,
          clientRefId,
        },
      }),
    ]);

    // Track daily limit consumption
    await consumeUserWalletLimit(userId, numAmount);

    // 7. Submit Payment to Upstream BillAvenue Switch
    const payPayload: BbpsPayPayload = {
      biller_id,
      biller_name: biller_name || undefined,
      customer_mobile: String(customer_mobile).trim(),
      amount: numAmount,
      input_params,
      fetch_request_id,
      biller_response,
      additional_info,
      payment_mode: (payment_mode && String(payment_mode).trim()) || "Internet Banking",
      remitter_name: remitter_name || profile.fullName,
      customer_pan,
      customer_aadhaar,
      biller_adhoc: Boolean(biller_adhoc),
    };

    const upstreamResult = await payBbpsBill(payPayload, clientRefId);
    const isSuccess = upstreamResult.success && (upstreamResult.data?.status === "success" || upstreamResult.code === 201 || upstreamResult.code === 200);
    const isFailed = !upstreamResult.success || upstreamResult.data?.status === "failed";

    if (isSuccess) {
      const finalStatus = "success";
      const txnRefId = upstreamResult.data?.txn_ref_id || clientRefId;

      await prisma.transaction.update({
        where: { id: localTxn.id },
        data: {
          status: finalStatus,
          refId: txnRefId,
        },
      });

      await prisma.notification.create({
        data: {
          userId,
          title: "BBPS Bill Paid Successfully 🎉",
          message: `Your credit card bill payment of ₹${numAmount} for ${biller_name || biller_id} (${maskedAccount}) was successful! Txn Ref: ${txnRefId}`,
          type: "transaction",
        },
      });

      // Distribute hierarchy commission to uplines
      try {
        await distributeHierarchyMargin({
          serviceKey: "bbps",
          amount: numAmount,
          retailerUserId: userId,
          referenceId: clientRefId,
        });
      } catch (hErr) {
        console.error("[BBPS Hierarchy Margin Error]:", hErr);
      }

      return res.status(200).json({
        success: true,
        code: 200,
        message: "Bill paid successfully",
        data: {
          reference_id: clientRefId,
          txn_ref_id: txnRefId,
          status: "success",
          amount: numAmount,
          charge_amount: chargeAmount,
          total_deducted: totalDeducted,
          biller_name: biller_name || biller_id,
          masked_account: maskedAccount,
          wallet_balance: newBalance,
          date: new Date().toISOString(),
        },
      });
    }

    if (isFailed) {
      // Automatic Atomic Wallet Refund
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
            type: deductFromQr ? "bbps_qr_refund" : "bbps_refund",
            description: `Refund for Failed BBPS CC Bill Payment (${clientRefId}) [${walletLabel}]`,
            toBalanceAfter: refundBal,
            createdBy: userId,
            reference: clientRefId,
          },
        }),
        prisma.transaction.update({
          where: { id: localTxn.id },
          data: { status: "failed" },
        }),
        prisma.notification.create({
          data: {
            userId,
            title: "BBPS Payment Failed - Refunded ↩️",
            message: `Payment of ₹${totalDeducted} for ${biller_name || biller_id} failed. Full amount refunded to your wallet.`,
            type: "transaction",
          },
        }),
      ]);

      await refundUserWalletLimit(userId, numAmount);

      return res.status(400).json({
        success: false,
        code: 400,
        message: upstreamResult.message || "Payment rejected by biller. Amount refunded to wallet.",
        data: {
          reference_id: clientRefId,
          status: "failed",
          amount: numAmount,
          wallet_balance: refundBal,
        },
      });
    }

    // Pending / Processing state
    return res.status(200).json({
      success: true,
      code: 200,
      message: "Payment submitted and currently processing",
      data: {
        reference_id: clientRefId,
        status: "pending",
        amount: numAmount,
        charge_amount: chargeAmount,
        total_deducted: totalDeducted,
        biller_name: biller_name || biller_id,
        masked_account: maskedAccount,
        wallet_balance: newBalance,
        date: new Date().toISOString(),
      },
    });
  } catch (err: any) {
    console.error("[BBPS Pay Error]:", err);
    return res.status(500).json({
      success: false,
      code: 500,
      message: formatSafeErrorMessage(err) || "Failed to process BBPS payment",
    });
  }
});

// ─── 4. POST /api/bbps/:reference/check-status — Check Live Status ───────────
router.post("/:reference/check-status", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const { reference } = req.params;
    if (!reference) {
      return res.status(400).json({ success: false, message: "Transaction reference is required" });
    }

    const localTxn = await prisma.transaction.findFirst({
      where: {
        OR: [{ refId: reference }, { clientRefId: reference }, { id: reference.length === 36 ? reference : undefined }],
        serviceType: "bbps",
      },
    });

    if (!localTxn) {
      return res.status(404).json({ success: false, message: `Transaction not found for reference ${reference}` });
    }

    const upstreamStatus = await checkBbpsStatus(reference);
    const status = upstreamStatus.data?.status?.toLowerCase() || localTxn.status;

    if (status !== localTxn.status) {
      await prisma.transaction.update({
        where: { id: localTxn.id },
        data: {
          status,
          refId: upstreamStatus.data?.txn_ref_id || localTxn.refId,
        },
      });

      // Auto-refund if newly failed
      if (status === "failed" && localTxn.status !== "failed" && localTxn.status !== "refunded") {
        try {
          await executeAtomicTransactionRefund({
            transactionId: localTxn.id,
            reason: "Upstream biller confirmation rejected / failed",
            actorUserId: req.userId || localTxn.userId,
            actorRole: "system",
            isAutomatic: true,
          });
        } catch (refErr: any) {
          console.error(`[BBPS check-status auto-refund error for ${reference}]:`, refErr);
        }
      }
    }

    return res.status(200).json({
      success: true,
      message: "Status checked successfully",
      data: {
        reference_id: reference,
        status,
        txn_ref_id: upstreamStatus.data?.txn_ref_id || localTxn.refId,
      },
    });
  } catch (err: any) {
    console.error("[BBPS Check Status Error]:", err);
    return res.status(500).json({
      success: false,
      message: err.message || "Failed to check status",
    });
  }
});

// Also support GET /api/client/bbps/status/:reference
router.get("/status/:reference", requireAuth, async (req: AuthRequest, res: Response) => {
  const reference = String(req.params.reference || "").trim();
  if (!reference) {
    return res.status(400).json({ success: false, message: "Transaction reference is required" });
  }

  try {
    const localTxn = await prisma.transaction.findFirst({
      where: {
        OR: [{ refId: reference }, { clientRefId: reference }, { id: reference.length === 36 ? reference : undefined }],
        serviceType: "bbps",
      },
    });

    if (!localTxn) {
      return res.status(404).json({ success: false, message: `Transaction not found for reference ${reference}` });
    }

    const upstreamStatus = await checkBbpsStatus(reference);
    const status = upstreamStatus.data?.status?.toLowerCase() || localTxn.status;

    return res.status(200).json({
      success: true,
      message: "Status fetched successfully",
      data: {
        reference_id: reference,
        status,
        txn_ref_id: upstreamStatus.data?.txn_ref_id || localTxn.refId,
        amount: Number(localTxn.amount),
        beneficiary: localTxn.beneficiary,
        date: localTxn.createdAt,
      },
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message || "Failed to get status" });
  }
});

// ─── 5. GET /api/bbps/transactions — List BBPS Transactions ──────────────────
router.get("/transactions", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId!;
    const userRole = await prisma.userRole.findFirst({ where: { userId } });
    const isAdmin = userRole?.role === "admin";

    const where: any = { serviceType: "bbps" };
    if (!isAdmin) {
      where.userId = userId;
    }

    const transactions = await prisma.transaction.findMany({
      where,
      orderBy: { createdAt: "desc" },
      take: 50,
    });

    return res.status(200).json({
      success: true,
      data: {
        transactions: transactions.map((t) => ({
          id: t.id,
          reference_id: t.refId || t.clientRefId,
          biller_name: t.beneficiary,
          consumer: t.consumer,
          amount: Number(t.amount),
          status: t.status,
          created_at: t.createdAt,
        })),
      },
    });
  } catch (err: any) {
    console.error("[BBPS Transactions Error]:", err);
    return res.status(500).json({ success: false, message: err.message || "Failed to fetch transactions" });
  }
});

// ─── 5. GET & POST /api/bbps/charge-ranges ──────────────────────────────────
router.get("/charge-ranges", (_req: Request, res: Response) => {
  return res.json({
    success: true,
    ranges: BBPS_CHARGE_RANGES,
    data: BBPS_CHARGE_RANGES,
  });
});

router.post("/charge-ranges", async (req: Request, res: Response) => {
  try {
    const { ranges } = req.body;
    if (Array.isArray(ranges)) {
      BBPS_CHARGE_RANGES = ranges.map((r: any, idx: number) => ({
        id: String(r.id || `bbps_slab_${idx + 1}`),
        minAmount: Number(r.minAmount || 0),
        maxAmount: Number(r.maxAmount || 0),
        rateType: r.rateType === "PERCENT" ? "PERCENT" : "FLAT_FEE",
        rateValue: Number(r.rateValue || 0),
        newRate: r.newRate != null && !isNaN(Number(r.newRate)) ? Number(r.newRate) : null,
        sortOrder: Number(r.sortOrder ?? idx),
        status: (r.status === "Inactive" ? "Inactive" : "Active") as "Active" | "Inactive",
      }));
      persistBbpsRanges();
      return res.json({
        success: true,
        message: "BBPS charge ranges updated successfully",
        ranges: BBPS_CHARGE_RANGES,
        data: BBPS_CHARGE_RANGES,
      });
    }
    return res.status(400).json({ success: false, message: "Invalid ranges array" });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message || "Failed to update BBPS charge ranges" });
  }
});

bbpsHierarchy.registerRoutes(router);

export default router;

