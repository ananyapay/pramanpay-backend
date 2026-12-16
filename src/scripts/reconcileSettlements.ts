import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

async function main() {
  const isFixMode = process.argv.includes("--fix") || process.argv.includes("--apply");

  console.log("================================================================================");
  console.log("       T+1 SETTLEMENT AUDIT & PREMATURE CREDIT RECONCILIATION SCRIPT            ");
  console.log("================================================================================");
  console.log(`Execution Mode: ${isFixMode ? "⚡ APPLY / FIX (LIVE UPDATES)" : "🔍 REPORT ONLY (DRY RUN)"}`);
  console.log("--------------------------------------------------------------------------------");

  const now = new Date();
  const istTime = new Date(now.getTime() + (330 * 60 * 1000));
  const todayDateStr = istTime.toISOString().slice(0, 10);
  const [y, m, d] = todayDateStr.split("-").map(Number);
  const todayStartIstInUtc = new Date(Date.UTC(y, m - 1, d, 0, 0, 0) - (330 * 60 * 1000));

  console.log(`Current IST Time: ${istTime.toISOString().replace("Z", "+05:30")}`);
  console.log(`Today IST Date: ${todayDateStr}`);
  console.log(`Today Midnight IST (UTC Threshold): ${todayStartIstInUtc.toISOString()}`);
  console.log("--------------------------------------------------------------------------------");

  // 1. Fetch all released settlement holds created today (PREMATURE SAME-DAY SETTLEMENTS)
  const prematureHolds = await prisma.settlementHold.findMany({
    where: {
      status: "released",
      createdAt: { gte: todayStartIstInUtc },
    },
    orderBy: { createdAt: "asc" },
  });

  // 2. Fetch all valid released settlement holds created yesterday or earlier
  const validYesterdayHolds = await prisma.settlementHold.findMany({
    where: {
      status: "released",
      createdAt: { lt: todayStartIstInUtc },
      releasedAt: { gte: todayStartIstInUtc },
    },
    orderBy: { createdAt: "asc" },
  });

  console.log(`Valid Previous-Day (13-Nov & earlier) Holds Released Today: ${validYesterdayHolds.length}`);
  console.log(`Premature Same-Day (14-Nov) Holds Released Today: ${prematureHolds.length}`);
  console.log("--------------------------------------------------------------------------------\n");

  // Group premature holds by user
  const prematureByUser = new Map<string, typeof prematureHolds>();
  for (const h of prematureHolds) {
    const list = prematureByUser.get(h.userId) || [];
    list.push(h);
    prematureByUser.set(h.userId, list);
  }

  // Group valid holds by user
  const validByUser = new Map<string, typeof validYesterdayHolds>();
  for (const h of validYesterdayHolds) {
    const list = validByUser.get(h.userId) || [];
    list.push(h);
    validByUser.set(h.userId, list);
  }

  // Collect all unique userIds involved
  const allUserIds = Array.from(new Set([...prematureByUser.keys(), ...validByUser.keys()]));

  if (allUserIds.length === 0) {
    console.log("✅ No settlement records found released today. System is clean!");
    await prisma.$disconnect();
    return;
  }

  const profiles = await prisma.profile.findMany({ where: { userId: { in: allUserIds } } });
  const authUsers = await prisma.authUser.findMany({ where: { userId: { in: allUserIds } } });
  const wallets = await prisma.wallet.findMany({ where: { userId: { in: allUserIds } } });

  const profileMap = new Map(profiles.map((p) => [p.userId, p]));
  const authMap = new Map(authUsers.map((a) => [a.userId, a]));
  const walletMap = new Map(wallets.map((w) => [w.userId, w]));

  const summaryReport: any[] = [];

  for (const userId of allUserIds) {
    const p = profileMap.get(userId);
    const a = authMap.get(userId);
    const w = walletMap.get(userId);

    const userName = p?.fullName || a?.email || "Unknown";
    const userUid = p?.referralCode || p?.role || "N/A";
    const userPhone = p?.phone || "N/A";

    const vHolds = validByUser.get(userId) || [];
    const pHolds = prematureByUser.get(userId) || [];

    const validSettledAmount = vHolds.reduce((acc, h) => acc + Number(h.amount), 0);
    const prematureSettledAmount = pHolds.reduce((acc, h) => acc + Number(h.amount), 0);

    const currentBalance = Number(w?.balance || 0);
    const currentT1 = Number(w?.t1Balance || 0);

    console.log(`👤 USER: ${userName} (UID: ${userUid}, Phone: ${userPhone}) [UserId: ${userId}]`);
    console.log(`   Current Main Wallet Balance: ₹${currentBalance.toLocaleString("en-IN", { minimumFractionDigits: 2 })}`);
    console.log(`   Current T1 Hold Balance:     ₹${currentT1.toLocaleString("en-IN", { minimumFractionDigits: 2 })}`);
    console.log(`   ✔ Valid 13-Nov Settlement Amount (KEPT): ₹${validSettledAmount.toLocaleString("en-IN", { minimumFractionDigits: 2 })} (${vHolds.length} hold records)`);

    if (vHolds.length > 0) {
      vHolds.forEach((h) => {
        console.log(`      - Valid Hold [${h.id}]: ₹${Number(h.amount).toLocaleString("en-IN")} | Reason: ${h.reason} | Created: ${h.createdAt.toISOString()}`);
      });
    }

    if (pHolds.length > 0) {
      console.log(`   ⚠️ PREMATURE 14-Nov Settlement Amount (NEEDS REVERSAL): ₹${prematureSettledAmount.toLocaleString("en-IN", { minimumFractionDigits: 2 })} (${pHolds.length} hold records)`);
      pHolds.forEach((h) => {
        console.log(`      - Premature Hold [${h.id}]: ₹${Number(h.amount).toLocaleString("en-IN")} | Reason: ${h.reason} | Created: ${h.createdAt.toISOString()}`);
      });

      const newBalanceAfterReversal = Math.max(0, currentBalance - prematureSettledAmount);
      const newT1AfterReversal = currentT1 + prematureSettledAmount;

      console.log(`   👉 Action: Deduct ₹${prematureSettledAmount.toLocaleString("en-IN")} from Main Wallet, restore ₹${prematureSettledAmount.toLocaleString("en-IN")} to T1 Balance`);
      console.log(`      Target Main Wallet: ₹${newBalanceAfterReversal.toLocaleString("en-IN", { minimumFractionDigits: 2 })} | Target T1 Balance: ₹${newT1AfterReversal.toLocaleString("en-IN", { minimumFractionDigits: 2 })}`);

      if (isFixMode) {
        const prematureHoldIds = pHolds.map((h) => h.id);

        await prisma.$transaction([
          // 1. Deduct premature amount from main wallet and return to T1
          prisma.wallet.update({
            where: { userId },
            data: {
              balance: newBalanceAfterReversal,
              t1Balance: newT1AfterReversal,
            },
          }),
          // 2. Revert holds back to active status
          prisma.settlementHold.updateMany({
            where: { id: { in: prematureHoldIds } },
            data: {
              status: "active",
              releasedAt: null,
              releasedBy: null,
            },
          }),
          // 3. Record reversal transaction in ledger
          prisma.walletTransaction.create({
            data: {
              toUserId: userId,
              amount: -prematureSettledAmount,
              type: "settlement_reversal",
              description: `Adjustment: Reversal of premature same-day T+1 settlement (${pHolds.length} hold(s) from 14-Nov). Returned to T+1 Hold for tomorrow's settlement.`,
              toBalanceAfter: newBalanceAfterReversal,
              createdBy: userId,
              reference: `REV_T1_${Date.now()}_${userId.slice(0, 8)}`,
            },
          }),
          // 4. Send notification
          prisma.notification.create({
            data: {
              userId,
              title: "T+1 Settlement Adjustment",
              message: `₹${prematureSettledAmount.toLocaleString("en-IN")} has been moved back to your T+1 Hold balance. Today's collections settle tomorrow at 11:30 AM.`,
              type: "warning",
            },
          }),
        ]);

        console.log(`   ✅ APPLIED: Successfully adjusted wallet and restored ${pHolds.length} holds to active.`);
      }
    } else {
      console.log(`   ✅ No premature same-day settlements for this user.`);
    }

    summaryReport.push({
      userName,
      userUid,
      userPhone,
      validSettledAmount,
      prematureSettledAmount,
      initialBalance: currentBalance,
      finalBalance: isFixMode && prematureSettledAmount > 0 ? Math.max(0, currentBalance - prematureSettledAmount) : currentBalance,
      initialT1: currentT1,
      finalT1: isFixMode && prematureSettledAmount > 0 ? currentT1 + prematureSettledAmount : currentT1,
      status: pHolds.length > 0 ? (isFixMode ? "REVERSED & RESTORED" : "REQUIRES REVERSAL") : "OK (VALID)",
    });

    console.log("--------------------------------------------------------------------------------");
  }

  console.log("\n================================================================================");
  console.log("                              SUMMARY TABLE                                     ");
  console.log("================================================================================");
  console.table(summaryReport);

  if (!isFixMode) {
    console.log("\n⚠️ NOTE: This was a DRY RUN (report only). No database changes were made.");
    console.log("To apply these adjustments and restore balances on VPS, run:");
    console.log("👉  npx tsx src/scripts/reconcileSettlements.ts --fix\n");
  } else {
    console.log("\n✅ ALL ADJUSTMENTS SUCCESSFULLY COMMITTED TO DATABASE.");
    console.log("Premature same-day amounts have been deducted from Main Wallet and restored to T1 Hold.");
    console.log("They will automatically settle tomorrow (15-Nov) after 11:30 AM IST.\n");
  }

  await prisma.$disconnect();
}

main().catch(async (e) => {
  console.error("FATAL ERROR in reconciliation script:", e);
  await prisma.$disconnect();
  process.exit(1);
});
