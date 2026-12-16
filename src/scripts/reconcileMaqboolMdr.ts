import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

async function main() {
  const isApply = process.argv.includes("--apply") || process.argv.includes("--fix");

  console.log("================================================================================");
  console.log("     IZHAR MAQBOOL SHAIKH - SUCCESSFUL PG TXN (37,598) 2% MDR RECONCILIATION   ");
  console.log("================================================================================");
  console.log(`Execution Mode: ${isApply ? "⚡ APPLY / LIVE REFUND & UPDATE" : "🔍 PREVIEW ONLY (DRY RUN)"}`);
  console.log("--------------------------------------------------------------------------------\n");

  const targetTxnId = "13b229ea-4464-4b25-970e-d847eaa782cc";
  const targetClientRef = "PAYIN_REF_1794767621997_199";

  // 1. Fetch the exact transaction
  const txn = await prisma.transaction.findFirst({
    where: {
      OR: [
        { id: targetTxnId },
        { clientRefId: targetClientRef },
      ],
      status: { in: ["success", "SUCCESS", "completed", "COMPLETED"] },
    },
  });

  if (!txn) {
    console.error(`❌ Transaction ${targetClientRef} not found or not in success status!`);
    return;
  }

  console.log(`✅ Found Target Successful Transaction:`);
  console.log(`   ID: ${txn.id}`);
  console.log(`   Client Ref: ${txn.clientRefId}`);
  console.log(`   Order Ref: ${txn.refId}`);
  console.log(`   Amount: ₹${Number(txn.amount || 0).toLocaleString("en-IN", { minimumFractionDigits: 2 })}`);
  console.log(`   Status: ${txn.status}`);
  console.log(`   Card / Beneficiary: ${txn.beneficiary}\n`);

  // 2. Locate User & Wallet
  const user = await prisma.authUser.findUnique({
    where: { userId: txn.userId },
  });

  if (!user) {
    console.error(`❌ User ${txn.userId} not found!`);
    return;
  }

  const wallet = await prisma.wallet.findUnique({
    where: { userId: user.userId },
  });

  if (!wallet) {
    console.error(`❌ Wallet not found for user ${user.userId}!`);
    return;
  }

  const currentBalance = Number(wallet.balance);
  console.log(`👤 User: ${user.email} (ID: ${user.userId})`);
  console.log(`💰 Current Wallet Balance: ₹${currentBalance.toLocaleString("en-IN", { minimumFractionDigits: 2 })}\n`);

  // 3. Find associated wallet transaction
  const refCandidates = [txn.clientRefId, txn.refId, txn.id].filter(Boolean) as string[];
  const wt = await prisma.walletTransaction.findFirst({
    where: {
      toUserId: user.userId,
      type: { in: ["pg_payin_collection", "pg_payin_t1_hold"] },
      OR: [
        { reference: { in: refCandidates } },
        { description: { contains: txn.refId || "order_U0YGMiCUUwu2ts" } },
        { description: { contains: txn.clientRefId || "PAYIN_REF_1794767621997_199" } },
      ],
    },
  });

  const grossAmount = Number(txn.amount || 37598);
  const oldRate = 2.3;
  const oldFee = 864.75;
  const newRate = 2.0;
  const newFee = Math.round(((grossAmount * newRate) / 100) * 100) / 100; // ₹751.96
  const diffRefund = Math.round((oldFee - newFee) * 100) / 100; // ₹112.79

  console.log("--------------------------------------------------------------------------------");
  console.log(`📊 CALCULATION SUMMARY:`);
  console.log(`   Gross Txn Amount:          ₹${grossAmount.toFixed(2)}`);
  console.log(`   Previous Rate (2.3%):      ₹${oldFee.toFixed(2)} deducted`);
  console.log(`   Correct Rate (2.0%):       ₹${newFee.toFixed(2)} standard fee`);
  console.log(`   💰 0.3% Extra To Refund:   ₹${diffRefund.toFixed(2)}`);
  console.log(`   New Wallet Balance:        ₹${(currentBalance + diffRefund).toFixed(2)}`);
  console.log("--------------------------------------------------------------------------------\n");

  const oldDesc = wt?.description || "";
  let updatedDesc = oldDesc;

  if (oldDesc) {
    // Replace 2.3% with 2%
    updatedDesc = updatedDesc.replace(/Rate\s*(?:T[01])?:\s*2\.3%/gi, "Rate T0: 2%");
    updatedDesc = updatedDesc.replace(/2\.3%/g, "2%");
    // Replace Fee
    updatedDesc = updatedDesc.replace(/Fee:\s*₹?\s*[0-9.]+/gi, `Fee: ₹${newFee.toFixed(2)}`);
    // Replace Net
    const netCredited = Math.round((grossAmount - newFee) * 100) / 100;
    updatedDesc = updatedDesc.replace(/Net:\s*₹?\s*[0-9.]+/gi, `Net: ₹${netCredited.toFixed(2)}`);
  } else {
    updatedDesc = `PG Pay-in Collection credit (MASTERCARD Credit (Consumer)) (T+0 Instant) for Order ${txn.refId || "order_U0YGMiCUUwu2ts"} (Gross: ₹${grossAmount}, Rate T0: 2%, Fee: ₹${newFee.toFixed(2)}, Net: ₹${(grossAmount - newFee).toFixed(2)})`;
  }

  console.log(`Original Wallet Txn Note:\n${oldDesc || "(Not found in wt record)"}\n`);
  console.log(`Updated Wallet Txn Note (will render 2% in UI):\n${updatedDesc}\n`);

  if (!isApply) {
    console.log("⚠️  PREVIEW ONLY: No changes made to database.");
    console.log("👉 To execute live refund & update reports to 2%, run with --apply:");
    console.log("   node dist/scripts/reconcileMaqboolMdr.js --apply\n");
    return;
  }

  console.log("⚡ Executing Live Database Updates in Transaction...");

  await prisma.$transaction(async (tx) => {
    // 1. Update existing wallet transaction note if present
    if (wt) {
      await tx.walletTransaction.update({
        where: { id: wt.id },
        data: {
          description: updatedDesc,
        },
      });
    }

    // 2. Credit the 0.3% refund difference to user wallet
    const newBal = Math.round((currentBalance + diffRefund) * 100) / 100;
    await tx.wallet.update({
      where: { userId: user.userId },
      data: {
        balance: newBal,
      },
    });

    // 3. Create a clean refund WalletTransaction ledger record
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

    // 4. Create Notification
    await tx.notification.create({
      data: {
        userId: user.userId,
        title: "MDR Excess Fee Refunded (₹112.79) 💰",
        message: `₹${diffRefund.toFixed(2)} excess MDR charge on your ₹${grossAmount.toLocaleString("en-IN")} transaction (${txn.clientRefId}) has been refunded to your wallet. Rate adjusted to standard 2.0%.`,
        type: "transaction",
      },
    });
  });

  console.log("================================================================================");
  console.log(`✅ SUCCESS! LIVE UPDATES APPLIED:`);
  console.log(`   1. ₹${diffRefund.toFixed(2)} credited to ${user.email}'s wallet.`);
  console.log(`   2. Transaction ledger updated to show exact 2.0% MDR across all reports.`);
  console.log(`   3. Refund notification created.`);
  console.log("================================================================================");
}

main()
  .catch((e) => {
    console.error("❌ Error executing script:", e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
