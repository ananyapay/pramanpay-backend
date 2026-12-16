import { prisma } from "../lib/prisma";

export async function reconcileMaqboolTxnOnce() {
  try {
    const targetTxnId = "13b229ea-4464-4b25-970e-d847eaa782cc";
    const targetClientRef = "PAYIN_REF_1794767621997_199";

    // Check if target transaction exists
    const txn = await prisma.transaction.findFirst({
      where: {
        OR: [
          { id: targetTxnId },
          { clientRefId: targetClientRef },
          { refId: "order_U0YGMiCUUwu2ts" },
          { amount: "37598" },
        ],
      },
    });

    if (!txn) {
      return { skipped: true, reason: "Target transaction not found" };
    }

    // Check if refund already applied
    const existingRefund = await prisma.walletTransaction.findFirst({
      where: {
        toUserId: txn.userId,
        type: "refund",
        OR: [
          { reference: { startsWith: "MDR_REFUND_" } },
          { description: { contains: "MDR Adjustment Refund" } },
          { description: { contains: targetTxnId } },
          { description: { contains: targetClientRef } },
        ],
      },
    });

    // Check existing collection wallet transaction
    const refCandidates = [txn.clientRefId, txn.refId, txn.id].filter(Boolean) as string[];
    const wt = await prisma.walletTransaction.findFirst({
      where: {
        toUserId: txn.userId,
        type: { in: ["pg_payin_collection", "pg_payin_t1_hold"] },
        OR: [
          { reference: { in: refCandidates } },
          { description: { contains: txn.refId || "order_U0YGMiCUUwu2ts" } },
          { description: { contains: targetClientRef } },
        ],
      },
    });

    const isDescAlready2Percent = wt?.description && wt.description.includes("2%") && !wt.description.includes("2.3%");

    if (existingRefund && isDescAlready2Percent) {
      return { skipped: true, reason: "Already reconciled" };
    }

    const user = await prisma.authUser.findUnique({
      where: { userId: txn.userId },
    });
    if (!user) return { skipped: true, reason: "User not found" };

    const wallet = await prisma.wallet.findUnique({
      where: { userId: user.userId },
    });
    if (!wallet) return { skipped: true, reason: "Wallet not found" };

    const grossAmount = Number(txn.amount || 37598);
    const oldFee = 864.75;
    const newFee = Math.round(((grossAmount * 2.0) / 100) * 100) / 100; // 751.96
    const diffRefund = Math.round((oldFee - newFee) * 100) / 100; // 112.79
    const currentBalance = Number(wallet.balance);

    const oldDesc = wt?.description || "";
    let updatedDesc = oldDesc;
    if (oldDesc) {
      updatedDesc = updatedDesc
        .replace(/Rate\s*(?:T[01])?:\s*2\.3%/gi, "Rate T0: 2%")
        .replace(/2\.3%/g, "2%")
        .replace(/Fee:\s*₹?\s*[0-9.]+/gi, `Fee: ₹${newFee.toFixed(2)}`)
        .replace(/Net:\s*₹?\s*[0-9.]+/gi, `Net: ₹${(grossAmount - newFee).toFixed(2)}`);
    } else {
      updatedDesc = `PG Pay-in Collection credit (MASTERCARD Credit (Consumer)) (T+0 Instant) for Order ${txn.refId || "order_U0YGMiCUUwu2ts"} (Gross: ₹${grossAmount}, Rate T0: 2%, Fee: ₹${newFee.toFixed(2)}, Net: ₹${(grossAmount - newFee).toFixed(2)})`;
    }

    await prisma.$transaction(async (tx) => {
      // 1. Update walletTransaction description so reports parse 2% instead of 2.3%
      if (wt) {
        await tx.walletTransaction.update({
          where: { id: wt.id },
          data: { description: updatedDesc },
        });
      }

      // 2. Credit the refund difference if not already refunded
      if (!existingRefund) {
        const newBal = Math.round((currentBalance + diffRefund) * 100) / 100;
        await tx.wallet.update({
          where: { userId: user.userId },
          data: { balance: newBal },
        });

        const refundRef = `MDR_REFUND_${Date.now()}`;
        await tx.walletTransaction.create({
          data: {
            toUserId: user.userId,
            amount: diffRefund,
            type: "refund",
            description: `MDR Adjustment Refund: Excess 0.3% fee refunded for Successful PG Order ${txn.refId || "order_U0YGMiCUUwu2ts"} (Ref: ${txn.clientRefId}). Rate adjusted from 2.3% to standard 2.0%.`,
            toBalanceAfter: newBal,
            createdBy: user.userId,
            reference: refundRef,
          },
        });

        await tx.notification.create({
          data: {
            userId: user.userId,
            title: "MDR Excess Fee Refunded (₹112.79) 💰",
            message: `₹${diffRefund.toFixed(2)} excess MDR charge on your ₹${grossAmount.toLocaleString("en-IN")} transaction (${txn.clientRefId}) has been refunded to your wallet. Rate adjusted to standard 2.0%.`,
            type: "transaction",
          },
        });
      }
    });

    console.log(`[RECONCILE] ✅ Successfully reconciled Maqbool txn to 2% MDR. Refunded ₹${diffRefund}.`);
    return { success: true, diffRefund };
  } catch (err) {
    console.error("[RECONCILE] ❌ Failed to auto-reconcile:", err);
    return { error: err };
  }
}

export async function reconcileAlpeshFailedTxnOnce() {
  try {
    const targetRef = "BBPSAB_1795949664426_2479";
    const targetTxnId = "4455054d-72c1-4d9c-8e91-7e5cb002891e";

    // Check if transaction exists
    const txn = await prisma.transaction.findFirst({
      where: {
        OR: [{ id: targetTxnId }, { clientRefId: targetRef }, { refId: targetRef }],
      },
    });

    if (!txn) {
      console.log("[RECONCILE ALPESH] Target transaction not found in database yet, skipping.");
      return;
    }

    // Check if refund already exists
    const existingRefund = await prisma.walletTransaction.findFirst({
      where: {
        toUserId: txn.userId,
        OR: [
          { reference: `REFUND_${targetRef}` },
          { description: { contains: targetRef } },
        ],
        type: { in: ["bbps_refund", "admin_refund", "refund"] },
      },
    });

    if (existingRefund) {
      console.log("[RECONCILE ALPESH] Refund already processed on", existingRefund.createdAt);
      return;
    }

    // Find original debit transaction to get exact amount deducted (bill + fee)
    const debitWt = await prisma.walletTransaction.findFirst({
      where: {
        toUserId: txn.userId,
        OR: [{ reference: targetRef }, { id: "0f670833-9304-4562-82bf-232721f96805" }],
      },
    });

    const refundAmount = debitWt ? Math.abs(Number(debitWt.amount)) : 23760;

    const wallet = await prisma.wallet.findUnique({
      where: { userId: txn.userId },
    });

    if (!wallet) return;

    const currentBal = Number(wallet.balance || 0);
    const newBal = Math.round((currentBal + refundAmount) * 100) / 100;

    await prisma.$transaction([
      prisma.wallet.update({
        where: { userId: txn.userId },
        data: { balance: newBal },
      }),
      prisma.walletTransaction.create({
        data: {
          toUserId: txn.userId,
          amount: refundAmount,
          type: "bbps_refund",
          description: `Auto-Refund for Failed BBPS AB Bill Payment (Ref: ${targetRef}) [Inc. Fee ₹30.00]`,
          toBalanceAfter: newBal,
          createdBy: "system",
          reference: `REFUND_${targetRef}`,
        },
      }),
      prisma.transaction.update({
        where: { id: txn.id },
        data: { status: "refunded" },
      }),
      prisma.notification.create({
        data: {
          userId: txn.userId,
          title: "BBPS AB Bill Payment Refunded ↩️",
          message: `₹${refundAmount.toFixed(2)} has been refunded to your wallet for failed bill payment ${targetRef}. New Balance: ₹${newBal.toFixed(2)}`,
          type: "transaction",
        },
      }),
    ]);

    console.log(`[RECONCILE ALPESH] ✅ Successfully refunded ₹${refundAmount} to user ${txn.userId}. New Balance: ₹${newBal}`);
  } catch (err: any) {
    console.error("[RECONCILE ALPESH] Error during boot refund reconciliation:", err.message);
  }
}
