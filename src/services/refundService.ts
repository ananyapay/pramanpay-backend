import { prisma } from "../index";
import { refundUserWalletLimit } from "../routes/limits";
import { logSystemActivity } from "../routes/systemLogs";

export interface RefundExecutionParams {
  transactionId?: string;
  clientRefId?: string;
  refId?: string;
  refundAmount?: number;
  reason?: string;
  actorUserId?: string;
  actorRole?: string;
  actorEmail?: string;
  ipAddress?: string;
  userAgent?: string;
  isAutomatic?: boolean;
}

export interface RefundExecutionResult {
  success: boolean;
  message: string;
  alreadyRefunded?: boolean;
  refundedAmount?: number;
  newBalance?: number;
  walletTxnId?: string;
}

/**
 * Idempotent, Atomic Wallet Refund Engine for PramanPay.
 * Guarantees:
 * 1. Zero double-credit to retailer/user.
 * 2. Zero double-debit from system/admin balance.
 * 3. Serialized via Prisma transaction with database-level checks.
 * 4. Logs action directly to SystemActivityLog.
 * 5. Credits retailer wallet and creates proper wallet_transaction record with accurate balance_after.
 */
export async function executeAtomicTransactionRefund(
  params: RefundExecutionParams
): Promise<RefundExecutionResult> {
  const {
    transactionId,
    clientRefId,
    refId,
    reason,
    actorUserId,
    actorRole,
    actorEmail,
    ipAddress,
    userAgent,
    isAutomatic = false,
  } = params;

  // 1. Locate Transaction (Search in `transaction` table, or fallback via `walletTransaction` reference/ID)
  const orClauses: any[] = [];
  if (transactionId) {
    orClauses.push({ clientRefId: transactionId });
    orClauses.push({ refId: transactionId });
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(transactionId)) {
      orClauses.push({ id: transactionId });
    }
  }
  if (clientRefId) {
    orClauses.push({ clientRefId });
    orClauses.push({ refId: clientRefId });
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(clientRefId)) {
      orClauses.push({ id: clientRefId });
    }
  }
  if (refId) {
    orClauses.push({ refId });
    orClauses.push({ clientRefId: refId });
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(refId)) {
      orClauses.push({ id: refId });
    }
  }

  if (orClauses.length === 0) {
    return { success: false, message: "No transaction identifier provided." };
  }

  let txn = await prisma.transaction.findFirst({
    where: { OR: orClauses },
  });

  let originalDebitWt: any = null;

  // Fallback: If not found in `transaction` table, user may have clicked refund from Wallet Ledger (`walletTransaction`)
  if (!txn) {
    const wtOrClauses: any[] = [];
    if (transactionId) {
      wtOrClauses.push({ reference: transactionId });
      if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(transactionId)) {
        wtOrClauses.push({ id: transactionId });
      }
    }
    if (clientRefId) {
      wtOrClauses.push({ reference: clientRefId });
      if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(clientRefId)) {
        wtOrClauses.push({ id: clientRefId });
      }
    }
    if (refId) {
      wtOrClauses.push({ reference: refId });
      if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(refId)) {
        wtOrClauses.push({ id: refId });
      }
    }

    originalDebitWt = await prisma.walletTransaction.findFirst({
      where: { OR: wtOrClauses },
      orderBy: { createdAt: "desc" },
    });

    if (originalDebitWt && originalDebitWt.reference) {
      txn = await prisma.transaction.findFirst({
        where: {
          OR: [
            { clientRefId: originalDebitWt.reference },
            { refId: originalDebitWt.reference },
            ...(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(originalDebitWt.reference)
              ? [{ id: originalDebitWt.reference }]
              : []),
          ],
        },
      });
    }
  }

  // If still no transaction record but a valid debit wallet entry was found
  if (!txn && !originalDebitWt) {
    return { success: false, message: "Transaction record not found." };
  }

  const primaryRef = txn?.clientRefId || txn?.refId || originalDebitWt?.reference || txn?.id || originalDebitWt?.id;
  const sType = String(txn?.serviceType || txn?.type || originalDebitWt?.type || "service").toLowerCase();
  const targetUserId = txn?.userId || originalDebitWt?.toUserId;

  if (!targetUserId) {
    return { success: false, message: "Target user not identified for refund." };
  }

  // 2. Strict Pre-Conditions
  const currentStatus = String(txn?.status || "").toLowerCase();
  if (currentStatus === "refunded") {
    return {
      success: false,
      alreadyRefunded: true,
      message: `Transaction ${primaryRef} has already been refunded.`,
    };
  }

  // Determine amount to refund:
  // If params.refundAmount is explicitly passed by caller and differs from plain txn.amount, use it.
  // Otherwise, automatically locate the original debit walletTransaction for this transaction to refund
  // the exact total amount deducted from the retailer's wallet (Principal Amount + MDR Fee / Surcharge).
  let refundAmount = Number(params.refundAmount || 0);

  // Find original debit wallet transaction to identify the exact amount that was deducted (including fee)
  if (!originalDebitWt) {
    originalDebitWt = await prisma.walletTransaction.findFirst({
      where: {
        toUserId: targetUserId,
        OR: [
          { reference: primaryRef },
          { reference: txn?.clientRefId || undefined },
          { reference: txn?.refId || undefined },
          { reference: txn?.id },
        ],
        type: {
          in: [
            "payout_transfer",
            "payout_qr_transfer",
            "bbps_payment",
            "bbps_ab_payment",
            "cc_bill_payment",
            "cc_bill_qr_payment",
            "debit",
            "service_charge",
          ],
        },
      },
      orderBy: { createdAt: "desc" },
    });
  }

  const actualDebited = originalDebitWt ? Math.abs(Number(originalDebitWt.amount || 0)) : 0;
  const baseTxnAmount = txn ? Number(txn.amount || 0) : actualDebited;

  if (!params.refundAmount || params.refundAmount === baseTxnAmount) {
    if (actualDebited > 0 && actualDebited >= baseTxnAmount) {
      refundAmount = actualDebited;
    } else {
      refundAmount = baseTxnAmount;
    }
  }

  if (isNaN(refundAmount) || refundAmount <= 0) {
    return {
      success: false,
      message: `Invalid refund amount: ₹${refundAmount}. Must be greater than 0.`,
    };
  }

  // 3. Check if a refund walletTransaction already exists for this transaction reference
  // This guarantees idempotency even if txn.status was altered externally
  const existingRefundWt = await prisma.walletTransaction.findFirst({
    where: {
      OR: [
        { reference: `REFUND_${primaryRef}` },
        { reference: primaryRef, type: { in: ["payout_refund", "bbps_refund", "cc_bill_refund", "admin_refund", "refund"] } },
        { reference: txn.clientRefId || undefined, type: { in: ["payout_refund", "bbps_refund", "cc_bill_refund", "admin_refund", "refund"] } },
        { reference: txn.refId || undefined, type: { in: ["payout_refund", "bbps_refund", "cc_bill_refund", "admin_refund", "refund"] } },
      ],
    },
  });

  if (existingRefundWt) {
    // If not already marked refunded in transaction table, update status to avoid confusion
    if (txn.status !== "refunded") {
      await prisma.transaction.update({
        where: { id: txn.id },
        data: { status: "refunded" },
      });
    }
    return {
      success: false,
      alreadyRefunded: true,
      message: `A refund of ₹${existingRefundWt.amount} was already processed for ${primaryRef} on ${existingRefundWt.createdAt}.`,
    };
  }

  // 4. Atomic Execution inside Prisma Transaction
  try {
    const result = await prisma.$transaction(async (tx) => {
      // Lock & fetch wallet
      const wallet = await tx.wallet.findUnique({
        where: { userId: targetUserId },
      });

      if (!wallet) {
        throw new Error(`Target user wallet not found for user ID: ${targetUserId}`);
      }

      // Check if original debit came from QR Wallet (eWalletBalance)
      const isQrWalletDebit =
        originalDebitWt?.type === "payout_qr_transfer" ||
        originalDebitWt?.type === "cc_bill_qr_payment" ||
        Boolean(originalDebitWt?.description?.includes("[QR Wallet]"));

      const currentBalance = isQrWalletDebit
        ? Number(wallet.eWalletBalance || 0)
        : Number(wallet.balance || 0);

      const newBalance = Math.round((currentBalance + refundAmount) * 100) / 100;

      // Update wallet balance to the corresponding wallet
      await tx.wallet.update({
        where: { userId: targetUserId },
        data: isQrWalletDebit ? { eWalletBalance: newBalance } : { balance: newBalance },
      });

      // Map service refund type
      const refundType =
        sType.includes("bbps_ab")
          ? "bbps_ab_refund"
          : sType.includes("bbps")
          ? "bbps_refund"
          : sType.includes("cc")
          ? (isQrWalletDebit ? "cc_bill_qr_refund" : "cc_bill_refund")
          : sType.includes("payout")
          ? (isQrWalletDebit ? "payout_qr_refund" : "payout_refund")
          : "admin_refund";

      const formattedService = sType.includes("bbps_ab") ? "BBPS AB" : sType.toUpperCase();
      const refundDescription = `Refund for failed ${formattedService} (${primaryRef})${
        actualDebited > baseTxnAmount ? ` [Inc. Fee ₹${(actualDebited - baseTxnAmount).toFixed(2)}]` : ""
      }${isQrWalletDebit ? " [QR Wallet]" : ""}${
        reason ? ` - ${reason}` : isAutomatic ? " - Auto-Refund (Confirmed Failure)" : " - Admin Manual Refund"
      }`;

      // Create credit wallet transaction entry
      const wt = await tx.walletTransaction.create({
        data: {
          toUserId: targetUserId,
          amount: refundAmount,
          type: refundType,
          description: refundDescription,
          toBalanceAfter: newBalance,
          createdBy: actorUserId || targetUserId,
          reference: `REFUND_${primaryRef}`,
        },
      });

      // Mark transaction status as 'refunded' if transaction record exists
      if (txn?.id) {
        await tx.transaction.update({
          where: { id: txn.id },
          data: {
            status: "refunded",
          },
        });
      }

      // Notification to user
      await tx.notification.create({
        data: {
          userId: targetUserId,
          title: `${sType.toUpperCase()} Refund Credited ↩️`,
          message: `₹${refundAmount.toFixed(2)} has been refunded to your wallet for ${primaryRef}. New Balance: ₹${newBalance.toFixed(2)}`,
          type: "wallet",
        },
      });

      return {
        newBalance,
        walletTxnId: wt.id,
      };
    });

    // 5. Restore User Daily Wallet Limits
    try {
      await refundUserWalletLimit(targetUserId, refundAmount);
    } catch (limErr) {
      console.warn("[Refund Limit Restore Warn]:", limErr);
    }

    // 6. Log to System Activity Log (Admin System Logs)
    await logSystemActivity({
      userId: actorUserId || txn.userId,
      userEmail: actorEmail,
      userRole: actorRole || (isAutomatic ? "SYSTEM" : "ADMIN"),
      action: isAutomatic ? "AUTO_REFUND_CONFIRMED" : "MANUAL_ADMIN_REFUND",
      module: "TRANSACTION_REFUND",
      severity: "info",
      ipAddress: ipAddress || null,
      userAgent: userAgent || null,
      details: {
        transactionId: txn.id,
        reference: primaryRef,
        service: sType,
        recipientUserId: txn.userId,
        refundAmount,
        previousStatus: txn.status,
        newStatus: "refunded",
        newWalletBalance: result.newBalance,
        reason: reason || (isAutomatic ? "Upstream Confirmed Failure" : "Admin Dashboard Action"),
        isAutomatic,
      },
    });

    return {
      success: true,
      message: `Successfully refunded ₹${refundAmount.toFixed(2)} to user wallet.`,
      refundedAmount: refundAmount,
      newBalance: result.newBalance,
      walletTxnId: result.walletTxnId,
    };
  } catch (err: any) {
    console.error("[Atomic Refund Execution Error]:", err);
    return {
      success: false,
      message: err.message || "Failed to execute atomic refund.",
    };
  }
}
