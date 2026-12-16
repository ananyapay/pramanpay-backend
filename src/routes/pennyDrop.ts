import { Router, Response } from "express";
import { prisma } from "../index";
import { requireAuth, AuthRequest } from "../middleware/auth";
import { transactionRateLimiter } from "../middleware/rateLimit";
import { formatSafeErrorMessage } from "../middleware/security";
import {
  submitPennyDropVerification,
  fetchPennyDropStatus,
  fetchPennyDropHistory,
  PennyDropPayload,
} from "../services/pennyDropService";
import { saveBeneficiaryForUser } from "../services/beneficiaryStore";
import bcrypt from "bcryptjs";

const router = Router();

function maskAccount(acc: string): string {
  const clean = acc.replace(/\s+/g, "");
  if (clean.length < 8) return clean;
  return `${clean.slice(0, 2)}${"*".repeat(clean.length - 6)}${clean.slice(-4)}`;
}

// ─── 1. POST /api/client/pennydrop (or /verify-account) ─────────────────────────
async function handlePennyDropVerification(req: AuthRequest, res: Response) {
  try {
    const userId = req.userId!;
    const {
      account_number,
      ifsc_code,
      beneficiary_name,
      bank_name,
      tpin,
    } = req.body;

    // 1. Validation
    const cleanAccount = String(account_number || "").trim().replace(/\s+/g, "");
    if (!cleanAccount || cleanAccount.length < 8 || cleanAccount.length > 22 || !/^[A-Za-z0-9]+$/.test(cleanAccount)) {
      return res.status(400).json({
        success: false,
        code: 400,
        message: "Invalid bank account number. Must be between 8 and 22 alphanumeric characters.",
      });
    }

    const cleanIfsc = String(ifsc_code || "").trim().toUpperCase();
    if (!cleanIfsc || cleanIfsc.length !== 11 || !/^[A-Z]{4}0[A-Z0-9]{6}$/.test(cleanIfsc)) {
      return res.status(400).json({
        success: false,
        code: 400,
        message: "Invalid IFSC code format (e.g. HDFC0001234, SBIN0000001).",
      });
    }

    const cleanBeneficiaryName = String(beneficiary_name || "").trim();
    if (!cleanBeneficiaryName || cleanBeneficiaryName.length < 2) {
      return res.status(400).json({
        success: false,
        code: 400,
        message: "Beneficiary name is required before performing account verification.",
      });
    }

    const cleanBankName = String(bank_name || "").trim();
    if (!cleanBankName) {
      return res.status(400).json({
        success: false,
        code: 400,
        message: "Beneficiary bank name is required.",
      });
    }

    // 2. Validate TPIN if provided
    if (tpin) {
      const profile = await prisma.profile.findUnique({
        where: { userId },
        select: { tpinHash: true },
      });
      if (profile?.tpinHash) {
        const ok = await bcrypt.compare(String(tpin).trim(), profile.tpinHash);
        if (!ok) {
          return res.status(403).json({
            success: false,
            code: 403,
            message: "Invalid T-PIN. Verification rejected.",
          });
        }
      }
    }

    // 3. Resolve Surcharge / Service Fee (Default ₹5.00 flat)
    let chargeAmount = 5.0;
    try {
      const override = await prisma.userCommissionOverride.findFirst({
        where: {
          targetUserId: userId,
          serviceKey: { in: ["penny_drop", "pennydrop", "bank_verification", "payout"] },
          isActive: true,
        },
      });
      if (override && override.chargeValue !== null && override.chargeValue !== undefined) {
        chargeAmount = Number(override.chargeValue);
      }
    } catch (_) {}

    chargeAmount = Math.max(0, Math.round(chargeAmount * 100) / 100);

    // 4. Check Wallet Balance
    const wallet = await prisma.wallet.findUnique({ where: { userId } });
    if (!wallet || Number(wallet.balance) < chargeAmount) {
      return res.status(400).json({
        success: false,
        code: 400,
        message: `Insufficient wallet balance. Verification charge: ₹${chargeAmount.toFixed(2)}, Current balance: ₹${Number(wallet?.balance || 0).toFixed(2)}.`,
      });
    }

    // 5. Generate Reference ID
    const refDate = new Date().toISOString().replace(/\D/g, "").slice(2, 14);
    const randomHex = Math.floor(1000 + Math.random() * 9000);
    const clientSuppliedRef = req.body.client_ref || req.body.client_ref_id || req.body.reference_id;
    const referenceId = clientSuppliedRef && String(clientSuppliedRef).trim()
      ? String(clientSuppliedRef).trim()
      : `PD${refDate}${randomHex}`;

    const maskedAcc = maskAccount(cleanAccount);
    const newBalance = Number(wallet.balance) - chargeAmount;

    // 6. Deduct charge from wallet atomically before upstream call
    const [, , localTxn] = await prisma.$transaction([
      prisma.wallet.update({
        where: { userId },
        data: { balance: newBalance },
      }),
      prisma.walletTransaction.create({
        data: {
          toUserId: userId,
          amount: chargeAmount,
          type: "penny_drop_fee",
          description: `Penny Drop Verification: ${maskedAcc} (${cleanIfsc})`,
          toBalanceAfter: newBalance,
          createdBy: userId,
          reference: referenceId,
        },
      }),
      prisma.transaction.create({
        data: {
          userId,
          serviceType: "penny_drop",
          type: "VERIFICATION",
          sender: cleanIfsc,
          beneficiary: beneficiary_name ? `${beneficiary_name} (${maskedAcc})` : maskedAcc,
          bank: bank_name || "Bank Verification",
          category: "Bank Account Verification",
          amount: chargeAmount,
          status: "pending",
          clientRefId: referenceId,
        },
      }),
    ]);

    // 7. Dispatch Upstream Penny Drop
    const upstreamPayload: PennyDropPayload = {
      account_number: cleanAccount,
      ifsc_code: cleanIfsc,
      beneficiary_name: beneficiary_name?.trim(),
    };

    const upstreamRes = await submitPennyDropVerification(upstreamPayload, referenceId);
    const isSuccess = upstreamRes.success && (upstreamRes.code === 201 || upstreamRes.code === 200);

    // 8. If upstream failed due to Gateway/Network error: Auto-refund wallet
    if (!isSuccess) {
      const refundBal = Number(wallet.balance);
      await prisma.$transaction([
        prisma.wallet.update({
          where: { userId },
          data: { balance: refundBal },
        }),
        prisma.walletTransaction.create({
          data: {
            toUserId: userId,
            amount: chargeAmount,
            type: "penny_drop_refund",
            description: `Auto-Refund: Bank Verification Failed (${referenceId})`,
            toBalanceAfter: refundBal,
            createdBy: userId,
            reference: referenceId,
          },
        }),
        prisma.transaction.update({
          where: { id: localTxn.id },
          data: {
            status: "failed",
            refId: upstreamRes.message || "Gateway error",
          },
        }),
      ]);

      let errorMsg = upstreamRes.message || "Bank verification could not be completed. Fee refunded to your wallet.";
      if (errorMsg.toLowerCase().includes("vpn") || errorMsg.toLowerCase().includes("proxy")) {
        errorMsg = `DBDK Upstream Firewall: ${errorMsg} (Please request DBDK to exempt server IP from VPN/Proxy detection). Fee refunded.`;
      } else if (errorMsg.toLowerCase().includes("whitelist") || errorMsg.toLowerCase().includes("ip address")) {
        errorMsg = `DBDK Upstream: ${errorMsg} (Please whitelist your server public IP on DBDK portal). Fee refunded.`;
      }

      return res.status(400).json({
        success: false,
        code: 400,
        message: errorMsg,
        data: {
          reference_id: referenceId,
          status: "failed",
          account_exists: false,
          wallet_balance: Math.round(refundBal * 100) / 100,
        },
      });
    }

    // 9. Inspect verification result
    const verifiedData = upstreamRes.data;
    const accountExists = verifiedData?.account_exists !== false && verifiedData?.status !== "failed";
    const resolvedUtr = verifiedData?.utr_number || verifiedData?.gateway_txn_id || referenceId;
    const verifiedFullName = (verifiedData?.full_name || cleanBeneficiaryName).trim().toUpperCase();

    // If bank reports that account does not exist or verification failed
    if (!accountExists) {
      const refundBal = Number(wallet.balance);
      await prisma.$transaction([
        prisma.wallet.update({
          where: { userId },
          data: { balance: refundBal },
        }),
        prisma.walletTransaction.create({
          data: {
            toUserId: userId,
            amount: chargeAmount,
            type: "penny_drop_refund",
            description: `Auto-Refund: Bank Account Not Found (${referenceId})`,
            toBalanceAfter: refundBal,
            createdBy: userId,
            reference: referenceId,
          },
        }),
        prisma.transaction.update({
          where: { id: localTxn.id },
          data: {
            status: "failed",
            refId: "Account does not exist in beneficiary bank",
          },
        }),
      ]);

      return res.status(400).json({
        success: false,
        code: 400,
        message: upstreamRes.message || "Account does not exist in beneficiary bank records. Verification fee refunded to wallet.",
        data: {
          reference_id: referenceId,
          status: "failed",
          account_exists: false,
          wallet_balance: Math.round(refundBal * 100) / 100,
        },
      });
    }

    // 10. Verification succeeded
    await prisma.transaction.update({
      where: { id: localTxn.id },
      data: {
        status: "success",
        refId: resolvedUtr,
        beneficiary: verifiedFullName ? `${verifiedFullName} (${maskedAcc})` : maskedAcc,
      },
    });

    // NOTE: Auto-save disabled per user instruction! Beneficiaries must ONLY be saved when user explicitly chooses to save.
    const savedBeneficiaryEntry = null;

    return res.status(201).json({
      success: true,
      code: 201,
      message: upstreamRes.message || "Bank verification completed successfully.",
      data: {
        reference_id: referenceId,
        gateway_txn_id: verifiedData?.gateway_txn_id || referenceId,
        utr_number: resolvedUtr,
        account_exists: verifiedData?.account_exists !== false,
        full_name: verifiedFullName,
        status: "success",
        charge_amount: chargeAmount,
        total_deducted: chargeAmount,
        account_number: maskedAcc,
        ifsc_code: cleanIfsc,
        wallet_balance: Math.round(newBalance * 100) / 100,
        saved_beneficiary: savedBeneficiaryEntry,
      },
    });
  } catch (err: any) {
    console.error("[PennyDrop Execution Error]:", err);
    return res.status(500).json({
      success: false,
      code: 500,
      message: formatSafeErrorMessage(err, "Penny drop verification execution failed"),
    });
  }
}

router.post("/", requireAuth, transactionRateLimiter, handlePennyDropVerification);
router.post("/verify-account", requireAuth, transactionRateLimiter, handlePennyDropVerification);

// ─── 2. GET /api/client/pennydrop/:reference ──────────────────────────────────
router.get("/:reference", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const { reference } = req.params;
    const userId = req.userId!;

    const localTxn = await prisma.transaction.findFirst({
      where: {
        userId,
        serviceType: "penny_drop",
        OR: [{ clientRefId: reference }, { refId: reference }],
      },
    });

    if (localTxn) {
      return res.status(200).json({
        success: true,
        code: 200,
        message: "Transaction details.",
        data: {
          reference_id: localTxn.clientRefId || reference,
          utr_number: localTxn.refId,
          status: localTxn.status,
          account_exists: localTxn.status === "success",
          full_name: localTxn.beneficiary,
        },
      });
    }

    // Lookup upstream
    const upstreamRes = await fetchPennyDropStatus(reference);
    return res.status(upstreamRes.code || 200).json(upstreamRes);
  } catch (err: any) {
    return res.status(500).json({
      success: false,
      code: 500,
      message: err.message || "Failed to fetch verification status",
    });
  }
});

// ─── 3. GET /api/client/pennydrop — List Penny Drop Transactions ───────────────
router.get("/", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId!;
    const perPage = Math.min(100, Math.max(1, Number(req.query.per_page || 15)));
    const page = Math.max(1, Number(req.query.page || 1));
    const status = req.query.status ? String(req.query.status) : undefined;

    const whereClause: any = {
      userId,
      serviceType: "penny_drop",
    };
    if (status) {
      whereClause.status = status;
    }

    const [total, txns] = await Promise.all([
      prisma.transaction.count({ where: whereClause }),
      prisma.transaction.findMany({
        where: whereClause,
        orderBy: { createdAt: "desc" },
        skip: (page - 1) * perPage,
        take: perPage,
      }),
    ]);

    return res.status(200).json({
      success: true,
      code: 200,
      message: "Penny drop list.",
      data: {
        transactions: txns.map((t) => ({
          reference_id: t.clientRefId,
          utr_number: t.refId,
          beneficiary: t.beneficiary,
          ifsc_code: t.sender,
          status: t.status,
          charge_amount: Number(t.amount),
          created_at: t.createdAt,
        })),
        pagination: {
          total,
          per_page: perPage,
          current_page: page,
          last_page: Math.ceil(total / perPage) || 1,
        },
      },
    });
  } catch (err: any) {
    return res.status(500).json({
      success: false,
      code: 500,
      message: err.message || "Failed to list penny drop transactions",
    });
  }
});

export default router;
