import { Router, Response } from "express";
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
import { getSecuritySettings } from "../services/securitySettingsService";
import {
  initiateDdprintPayout,
  checkLiveDdprintPayoutStatus,
  getDdprintPayoutStates,
  DdprintPayoutInitiatePayload,
} from "../services/ddprintPayoutService";
import { saveBeneficiaryForUser, readStoredBeneficiaries, writeStoredBeneficiaries } from "../services/beneficiaryStore";
import { PAYOUT_CHARGE_RANGES, PAYOUT_BANKS } from "./payout";
import { executeAtomicTransactionRefund } from "../services/refundService";

const router = Router();

const DATA_DIR = path.resolve(process.cwd(), "data");
const PAYOUT_QR_RANGES_FILE = path.join(DATA_DIR, "payout_qr_charge_ranges.json");
const PAYOUT_QR_HIERARCHY_FILE = path.join(DATA_DIR, "payout_qr_hierarchy_ranges.json");

export interface PayoutQrChargeRangeItem {
  id: string | number;
  minAmount: number;
  maxAmount: number;
  rateType: "FLAT_FEE" | "PERCENT";
  rateValue: number;
  newRate?: number | null;
  sortOrder: number;
  status: "Active" | "Inactive";
}

// Base rate initially clones Payout AB ranges
let PAYOUT_QR_CHARGE_RANGES: PayoutQrChargeRangeItem[] = [
  { id: "1", minAmount: 100.0, maxAmount: 1000.0, rateType: "FLAT_FEE", rateValue: 6.0, sortOrder: 0, status: "Active" },
  { id: "2", minAmount: 1001.0, maxAmount: 5000.0, rateType: "FLAT_FEE", rateValue: 8.0, sortOrder: 1, status: "Active" },
  { id: "3", minAmount: 5001.0, maxAmount: 25000.0, rateType: "FLAT_FEE", rateValue: 12.0, sortOrder: 2, status: "Active" },
  { id: "4", minAmount: 25001.0, maxAmount: 200000.0, rateType: "FLAT_FEE", rateValue: 15.0, sortOrder: 3, status: "Active" },
];

try {
  if (fs.existsSync(PAYOUT_QR_RANGES_FILE)) {
    const raw = fs.readFileSync(PAYOUT_QR_RANGES_FILE, "utf-8");
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length > 0) {
      PAYOUT_QR_CHARGE_RANGES = parsed;
    }
  } else if (PAYOUT_CHARGE_RANGES && PAYOUT_CHARGE_RANGES.length > 0) {
    PAYOUT_QR_CHARGE_RANGES = PAYOUT_CHARGE_RANGES.map((r: any) => ({ ...r }));
  }
} catch (e) {
  console.warn("Failed to load Payout QR charge ranges:", e);
}

export function persistPayoutQrRanges() {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(PAYOUT_QR_RANGES_FILE, JSON.stringify(PAYOUT_QR_CHARGE_RANGES, null, 2), "utf-8");
  } catch (e) {
    console.warn("Failed to persist Payout QR charge ranges:", e);
  }
}

export const payoutQrHierarchy = createSlabHierarchyManager({
  hierarchyFile: PAYOUT_QR_HIERARCHY_FILE,
  getBaseSlabs: () => PAYOUT_QR_CHARGE_RANGES as any,
  serviceLabel: "Payout QR",
});

export async function calculatePayoutQrCharge(
  amount: number,
  userId?: string
): Promise<{ chargeAmount: number; rateType: "FLAT_FEE" | "PERCENT"; rateValue: number }> {
  // 1. Check Role Hierarchy Slabs
  if (userId) {
    try {
      const userRole = await prisma.userRole.findFirst({ where: { userId } });
      const role = userRole?.role || "retailer";
      if (role !== "admin") {
        const slabs = payoutQrHierarchy.getRoleHierarchySlabs(role);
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
      console.warn("Failed resolving hierarchy rate for Payout QR:", e);
    }
  }

  // 2. Base Admin Slabs Fallback
  let match = PAYOUT_QR_CHARGE_RANGES.find(
    (r) => r.status === "Active" && amount >= r.minAmount && amount <= r.maxAmount
  );
  if (!match && PAYOUT_QR_CHARGE_RANGES.length > 0) {
    if (amount < PAYOUT_QR_CHARGE_RANGES[0].minAmount) match = PAYOUT_QR_CHARGE_RANGES[0];
    else if (amount > PAYOUT_QR_CHARGE_RANGES[PAYOUT_QR_CHARGE_RANGES.length - 1].maxAmount) {
      match = PAYOUT_QR_CHARGE_RANGES[PAYOUT_QR_CHARGE_RANGES.length - 1];
    }
  }

  if (match) {
    const val = match.newRate != null && !isNaN(Number(match.newRate)) ? Number(match.newRate) : match.rateValue;
    const isPct = match.rateType === "PERCENT";
    return {
      chargeAmount: isPct ? Math.round(((amount * val) / 100) * 100) / 100 : val,
      rateType: match.rateType,
      rateValue: val,
    };
  }

  // Default fallback 0.5% or ₹6
  return {
    chargeAmount: 6,
    rateType: "FLAT_FEE",
    rateValue: 6,
  };
}

// ─── 1. GET /api/payout-qr/charge-quote (Estimate Fee) ──────────────────────
router.get("/charge-quote", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const amount = Number(req.query.amount);
    if (!amount || isNaN(amount) || amount <= 0) {
      return res.status(400).json({ success: false, message: "Valid positive amount is required" });
    }

    const feeInfo = await calculatePayoutQrCharge(amount, req.userId);
    return res.json({
      success: true,
      amount,
      chargeAmount: feeInfo.chargeAmount,
      grossDebitAmount: Math.round((amount + feeInfo.chargeAmount) * 100) / 100,
      rateType: feeInfo.rateType,
      rateValue: feeInfo.rateValue,
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// ─── 2. GET /api/payout-qr/states (Beneficiary State Codes) ─────────────────
router.get("/states", requireAuth, async (_req: AuthRequest, res: Response) => {
  try {
    const states = await getDdprintPayoutStates();
    return res.json({ success: true, code: 200, message: "State list", data: { states } });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// ─── 3. GET /api/payout-qr/banks ────────────────────────────────────────────
router.get("/banks", requireAuth, (_req: AuthRequest, res: Response) => {
  return res.json({ success: true, count: PAYOUT_BANKS.length, data: PAYOUT_BANKS });
});

// ─── 4. POST /api/payout-qr/send (Execute Payout QR Transfer) ────────────────
router.post("/send", requireAuth, transactionRateLimiter, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId!;
    const {
      amount,
      beneficiary_name,
      beneficiaryName,
      account_number,
      accountNumber,
      ifsc_code,
      ifscCode,
      ifsc,
      bank_name,
      bankName,
      mobile,
      phone,
      mode,
      remarks,
      beneficiary_state_code,
      tpin,
      wallet_source,
    } = req.body || {};

    const numAmount = Number(amount);
    if (!numAmount || isNaN(numAmount) || numAmount < 1) {
      return res.status(400).json({ success: false, message: "Valid payout amount (minimum ₹1) is required." });
    }

    const bName = String(beneficiary_name || beneficiaryName || "").trim();
    if (!bName) return res.status(400).json({ success: false, message: "Beneficiary name is required." });

    const accNum = String(account_number || accountNumber || "").trim();
    if (!accNum || accNum.length < 6) {
      return res.status(400).json({ success: false, message: "Valid bank account number is required." });
    }

    const bIfsc = String(ifsc_code || ifscCode || ifsc || "").toUpperCase().trim();
    if (!bIfsc || bIfsc.length !== 11) {
      return res.status(400).json({ success: false, message: "Valid 11-digit IFSC code is required." });
    }

    const bMobile = String(mobile || phone || "").trim();
    if (!bMobile || bMobile.length < 10) {
      return res.status(400).json({ success: false, message: "Valid 10-digit mobile number is required." });
    }

    // 0. Security Controls & TPIN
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
            message: "TPIN not set. Please create your 4-digit TPIN in Settings before making transfers.",
          });
        }
        return res.status(400).json({ success: false, message: "TPIN is required to authorize payment." });
      }
    }

    // 1. Night Cutoff Check
    const cutoffCheck = await isNightCutoffActiveForService("payout_qr", userId);
    if (cutoffCheck.blocked) {
      return res.status(403).json({ success: false, code: "NIGHT_CUTOFF_ACTIVE", message: cutoffCheck.message });
    }

    // 1b. Penny Drop verification check (Mandatory for unverified new accounts):
    // If the account number is already saved as a beneficiary or verified, bypass Penny Drop
    const allBens = readStoredBeneficiaries();
    const userBens = allBens[userId] || allBens["global"] || [];
    const matchingBen = userBens.find((b: any) => String(b.accountNumber).trim() === accNum);
    const isSavedBeneficiary = Boolean(matchingBen);
    const isAccVerified = Boolean(req.body.isVerified || isSavedBeneficiary || matchingBen?.isVerified);

    if (!isAccVerified) {
      return res.status(400).json({
        success: false,
        code: "PENNY_DROP_REQUIRED",
        message: "New bank account requires Penny Drop verification before payout. Please verify account via Penny Drop or select a saved beneficiary.",
      });
    }

    // 2. User Service Access Check
    const userOverrides = await prisma.userServiceOverride.findMany({
      where: { userId, serviceKey: { in: ["payout_qr", "payout", "payoutqr"] } },
    });
    const hasExplicitEnable = userOverrides.some((ov) => ov.isEnabled === true);
    const hasDisabledOverride = userOverrides.some((ov) => ov.isEnabled === false);

    if (hasDisabledOverride && !hasExplicitEnable) {
      return res.status(403).json({ success: false, message: "Payout QR service is currently disabled for your account." });
    }

    // 3. Fee calculation
    const feeInfo = await calculatePayoutQrCharge(numAmount, userId);
    const chargeAmount = feeInfo.chargeAmount;
    const totalDeducted = Math.round((numAmount + chargeAmount) * 100) / 100;

    // 4. Wallet Source Determination (Strict Rule enforcement)
    // If strictWalletRules enabled -> Payout QR MUST deduct from QR Wallet (eWalletBalance)
    // If disabled -> user can select wallet_source ("main" or "qr"), defaults to "qr"
    const strictEnabled = secSettings.strictWalletRules !== false;
    let deductFromQr = true;
    if (!strictEnabled && wallet_source === "main") {
      deductFromQr = false;
    }

    const wallet = await prisma.wallet.findUnique({ where: { userId } });
    if (!wallet) return res.status(404).json({ success: false, message: "Wallet not found." });

    const currentUsable = deductFromQr
      ? Number((wallet as any).eWalletBalance || 0)
      : Number(wallet.balance || 0);

    const walletName = deductFromQr ? "QR Wallet" : "Main Wallet";

    if (currentUsable < totalDeducted) {
      return res.status(400).json({
        success: false,
        code: "INSUFFICIENT_FUNDS",
        message: `Insufficient ${walletName} balance. Required: ₹${totalDeducted.toFixed(2)} (Amount: ₹${numAmount} + Fee: ₹${chargeAmount.toFixed(2)}), Available in ${walletName}: ₹${currentUsable.toFixed(2)}`,
      });
    }

    // Unique client reference ID (16-25 characters strictly alphanumeric for upstream switch)
    const txnid = `PQR${Date.now()}${Math.floor(1000 + Math.random() * 9000)}`;

    const newBalance = Math.round((currentUsable - totalDeducted) * 100) / 100;
    const updateWalletData: any = deductFromQr ? { eWalletBalance: newBalance } : { balance: newBalance };

    // Atomic debit & transaction creation
    const [, , localTxn] = await prisma.$transaction([
      prisma.wallet.update({
        where: { userId },
        data: updateWalletData,
      }),
      prisma.walletTransaction.create({
        data: {
          toUserId: userId,
          amount: -totalDeducted,
          type: deductFromQr ? "payout_qr_transfer" : "payout_transfer",
          description: `Payout QR to ${bName} (${accNum} - ${bIfsc}) [${walletName}]`,
          toBalanceAfter: newBalance,
          createdBy: userId,
          reference: txnid,
        },
      }),
      prisma.transaction.create({
        data: {
          userId,
          serviceType: "payout_qr",
          type: "payout",
          sender: profile?.fullName || "Merchant",
          beneficiary: `${bName} (${accNum})`,
          bank: bank_name || bankName || bIfsc,
          consumer: accNum,
          category: "Payout QR Transfer",
          provider: "ddprint",
          amount: numAmount,
          status: "pending",
          refId: txnid,
          clientRefId: txnid,
        },
      }),
    ]);

    // Save beneficiary in user address book synchronously/safely
    try {
      saveBeneficiaryForUser(userId, {
        beneficiaryName: bName,
        accountNumber: accNum,
        ifscCode: bIfsc,
        bankName: bank_name || bankName || "Bank Account",
        mobile: bMobile,
        isVerified: true,
      });
    } catch (bErr) {
      console.warn("Could not auto-save beneficiary:", bErr);
    }

    // Dispatch to upstream switch
    let upstreamRes: any = null;
    try {
      upstreamRes = await initiateDdprintPayout({
        txnid,
        amount: numAmount,
        beneficiary_name: bName,
        account_number: accNum,
        ifsc_code: bIfsc,
        bank_name: bank_name || bankName,
        mobile: bMobile,
        mode: (mode || "IMPS") as any,
        remarks: remarks || "Payout Transfer",
        beneficiary_state_code: beneficiary_state_code || "DL",
      });
    } catch (upstreamErr: any) {
      console.error("[Payout QR Downstream Exception]:", upstreamErr);

      // Immediate auto-refund to user's wallet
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
            type: "payout_qr_refund",
            description: `Auto-Refund for failed Payout QR (${txnid}): ${upstreamErr.message}`,
            toBalanceAfter: refundBal,
            createdBy: userId,
            reference: `REFUND_${txnid}`,
          },
        }),
        prisma.transaction.update({
          where: { id: localTxn.id },
          data: { status: "failed" },
        }),
      ]);

      const errorDetails = {
        timestamp: new Date().toISOString(),
        service: "PAYOUT_QR",
        txnid,
        beneficiary: bName,
        account: accNum,
        ifsc: bIfsc,
        amount: numAmount,
        errorMessage: upstreamErr.message,
        walletDeducted: walletName,
      };

      await logSystemActivity({
        userId,
        action: "PAYOUT_QR_FAILED",
        module: "PAYOUT_QR",
        severity: "error",
        details: errorDetails,
      });

      return res.status(400).json({
        success: false,
        message: upstreamErr.message || "Payout QR provider declined the transaction. Amount refunded.",
        errorDetails,
      });
    }

    const upStatus = String(upstreamRes.data?.status || "pending").toLowerCase();
    const isSuccess = upStatus === "success";
    const isFailed = upStatus === "failed";
    const finalStatus = isSuccess ? "completed" : isFailed ? "failed" : "pending";
    const utr = upstreamRes.data?.utr_number || upstreamRes.data?.gateway_txn_id || txnid;

    await prisma.transaction.update({
      where: { id: localTxn.id },
      data: {
        status: finalStatus,
        refId: utr,
        provider: "ddprint",
      },
    });

    if (isSuccess) {
      await prisma.notification.create({
        data: {
          userId,
          title: "Payout QR Transfer Successful 🎉",
          message: `Your Payout QR transfer of ₹${numAmount} to ${bName} (${accNum}) was successful. UTR/Ref: ${utr}`,
          type: "transaction",
        },
      });

      // Distribute hierarchy commissions
      distributeHierarchyMargin({
        serviceKey: "payout",
        amount: numAmount,
        retailerUserId: userId,
        referenceId: txnid,
      }).catch((e) => console.warn("[Payout QR commission warning]:", e.message));
    }

    return res.json({
      success: true,
      message: upstreamRes.message || "Payout QR transfer initiated successfully",
      data: {
        txnid,
        reference_id: txnid,
        gateway_txn_id: upstreamRes.data?.gateway_txn_id || txnid,
        utr_number: utr,
        status: finalStatus,
        amount: numAmount,
        charge_amount: chargeAmount,
        total_deducted: totalDeducted,
        wallet_used: walletName,
        beneficiary: {
          name: bName,
          account_number: accNum,
          ifsc_code: bIfsc,
          bank_name: bank_name || bankName,
          mobile: bMobile,
        },
        mode: mode || "IMPS",
      },
    });
  } catch (err: any) {
    console.error("[Payout QR Send Error]:", err);
    return res.status(500).json({ success: false, message: err.message || "Failed to process Payout QR transfer" });
  }
});

// ─── 5. POST /api/payout-qr/:refId/check-status ─────────────────────────────
router.post("/:refId/check-status", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const { refId } = req.params;
    const statusRes = await checkLiveDdprintPayoutStatus(refId);

    if (statusRes && statusRes.success && statusRes.data) {
      const upStatus = String(statusRes.data.status || "").toLowerCase();
      const finalStatus = upStatus === "success" ? "completed" : upStatus === "failed" ? "failed" : "pending";

      const matchedTxn = await prisma.transaction.findFirst({
        where: { OR: [{ refId }, { clientRefId: refId }] },
      });

      if (matchedTxn) {
        if (finalStatus === "failed" && matchedTxn.status !== "failed" && matchedTxn.status !== "refunded") {
          // Perform automatic idempotent full refund (amount + fee) to QR wallet
          try {
            await executeAtomicTransactionRefund({
              transactionId: matchedTxn.id,
              reason: statusRes.data?.remarks || statusRes.message || "Payout QR Rejected/Failed Upstream",
              actorUserId: req.userId || matchedTxn.userId,
              actorRole: "system",
              isAutomatic: true,
            });
          } catch (refErr: any) {
            console.error(`[Payout QR Check-Status Auto Refund Error for ${refId}]:`, refErr);
            await prisma.transaction.update({
              where: { id: matchedTxn.id },
              data: { status: "failed" },
            });
          }
        } else if (finalStatus === "completed" && matchedTxn.status !== "completed") {
          await prisma.transaction.update({
            where: { id: matchedTxn.id },
            data: {
              status: "completed",
              ...(statusRes.data.utr_number ? { refId: statusRes.data.utr_number } : {}),
            },
          });
        }
      }

      return res.json({
        success: true,
        status: finalStatus,
        data: statusRes.data,
      });
    }

    return res.json({ success: false, message: statusRes?.message || "Could not fetch status" });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// ─── 6. GET /api/payout-qr/transactions (Recent history) ─────────────────────
router.get("/transactions", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId!;
    const txns = await prisma.transaction.findMany({
      where: { userId, serviceType: "payout_qr" },
      orderBy: { createdAt: "desc" },
      take: 50,
    });
    return res.json({ success: true, count: txns.length, data: txns });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// ─── 6b. Beneficiary Management for Payout QR ─────────────────────────────────
router.get("/beneficiaries", requireAuth, async (req: AuthRequest, res: Response) => {
  const userId = req.userId || "global";
  const all = readStoredBeneficiaries();
  const list = all[userId] || all["global"] || [];
  const verifiedList = list.map((b) => ({
    ...b,
    isVerified: true,
  }));
  return res.json({ success: true, data: verifiedList });
});

router.post("/beneficiaries", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId || "global";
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

    return res.json({
      success: true,
      message: "Beneficiary saved successfully",
      data: list,
      saved,
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message || "Failed to save beneficiary" });
  }
});

router.delete("/beneficiaries/:id", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId || "global";
    const { id } = req.params;

    const all = readStoredBeneficiaries();
    const list = all[userId] || [];
    const updated = list.filter((b: any) => b.id !== id && b.accountNumber !== id);

    all[userId] = updated;
    writeStoredBeneficiaries(all);

    return res.json({ success: true, message: "Beneficiary removed from saved list", data: updated });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message || "Failed to delete beneficiary" });
  }
});

// ─── 7. Admin Rate Settings APIs for Payout QR ──────────────────────────────
router.get("/ranges", requireAuth, async (_req: AuthRequest, res: Response) => {
  return res.json({
    success: true,
    count: PAYOUT_QR_CHARGE_RANGES.length,
    data: PAYOUT_QR_CHARGE_RANGES,
  });
});

router.post("/ranges", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const userRole = await prisma.userRole.findFirst({ where: { userId: req.userId! } });
    if (userRole?.role !== "admin") {
      return res.status(403).json({ success: false, message: "Only admin can configure rates" });
    }

    const { ranges } = req.body;
    if (Array.isArray(ranges) && ranges.length > 0) {
      PAYOUT_QR_CHARGE_RANGES = ranges.map((r: any, idx: number) => ({
        id: String(r.id || idx + 1),
        minAmount: Number(r.minAmount || 0),
        maxAmount: Number(r.maxAmount || 0),
        rateType: r.rateType === "PERCENT" ? "PERCENT" : "FLAT_FEE",
        rateValue: Number(r.rateValue || 0),
        newRate: r.newRate != null ? Number(r.newRate) : null,
        sortOrder: Number(r.sortOrder || idx),
        status: r.status === "Inactive" ? "Inactive" : "Active",
      }));
      persistPayoutQrRanges();
    }

    return res.json({ success: true, data: PAYOUT_QR_CHARGE_RANGES });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

payoutQrHierarchy.registerRoutes(router);

export default router;
