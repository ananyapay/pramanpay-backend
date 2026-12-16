import { PrismaClient } from "@prisma/client";
import { verifyUpstreamHoldReleaseEligibility } from "../services/settlementVerificationService";

const prisma = new PrismaClient();

export interface UserSettlementAuditResult {
  userId: string;
  userName: string;
  userUid: string;
  userPhone: string;
  currentBalance: number;
  currentT1: number;
  eligible13NovSettlement: number;
  settled13NovHoldsCount: number;
  premature14NovSettlement: number;
  premature14NovHoldsCount: number;
  actualSettlementCreditedToday: number;
  extraOverpayment: number;
  actionTaken: string;
  newBalance: number;
  newT1: number;
}

export async function runFullSettlementAuditAndReconcile(options: { autoDebit: boolean }) {
  const { autoDebit } = options;

  console.log("==========================================================================================");
  console.log("            FULL T+1 SETTLEMENT AUDIT & LIVE UPSTREAM DUAL VERIFICATION                    ");
  console.log("==========================================================================================");
  console.log(`Action Mode: ${autoDebit ? "⚡ AUTO-DEBIT & RECONCILE (ACTIVE BALANCE CORRECTION)" : "🔍 AUDIT & VERIFY ONLY (DRY RUN)"}`);
  console.log("------------------------------------------------------------------------------------------");

  // 1. Calculate IST Thresholds
  const now = new Date();
  const istTime = new Date(now.getTime() + (330 * 60 * 1000));
  const todayDateStr = istTime.toISOString().slice(0, 10);
  const [y, m, d] = todayDateStr.split("-").map(Number);

  // Midnight 00:00:00 IST of today in UTC:
  const todayStartIstInUtc = new Date(Date.UTC(y, m - 1, d, 0, 0, 0) - (330 * 60 * 1000));

  // Midnight 00:00:00 IST of yesterday (13-Nov) in UTC:
  const yesterdayStartIstInUtc = new Date(todayStartIstInUtc.getTime() - (24 * 60 * 60 * 1000));

  console.log(`Current IST Time:                 ${istTime.toISOString().replace("Z", "+05:30")}`);
  console.log(`Today IST Date:                   ${todayDateStr}`);
  console.log(`Yesterday IST Window (13-Nov):    ${yesterdayStartIstInUtc.toISOString()} to ${todayStartIstInUtc.toISOString()}`);
  console.log(`Today IST Window (14-Nov):        >= ${todayStartIstInUtc.toISOString()}`);
  console.log("------------------------------------------------------------------------------------------\n");

  // 2. Fetch all released holds that were processed today (or created for 13-Nov vs 14-Nov)
  const allHolds = await prisma.settlementHold.findMany({
    orderBy: { createdAt: "asc" },
  });

  const releasedTodayHolds = allHolds.filter(
    (h) => h.status === "released" && h.releasedAt && new Date(h.releasedAt) >= todayStartIstInUtc
  );

  console.log(`Total System Holds: ${allHolds.length}`);
  console.log(`Holds Released Today (${todayDateStr}): ${releasedTodayHolds.length}`);

  // Categorize holds:
  // A. Holds created on 13-Nov (Yesterday)
  const holds13Nov = allHolds.filter(
    (h) => new Date(h.createdAt) >= yesterdayStartIstInUtc && new Date(h.createdAt) < todayStartIstInUtc
  );

  // B. Holds created on 14-Nov (Today)
  const holds14Nov = allHolds.filter((h) => new Date(h.createdAt) >= todayStartIstInUtc);

  console.log(`Holds Created Yesterday (13-Nov): ${holds13Nov.length}`);
  console.log(`Holds Created Today (14-Nov):     ${holds14Nov.length}`);
  console.log("------------------------------------------------------------------------------------------\n");

  // Dual verify 13-Nov holds with upstream provider
  console.log("🔍 Dual-verifying 13-Nov holds with upstream provider switch...");
  const verified13NovHolds: typeof holds13Nov = [];
  for (const h of holds13Nov) {
    try {
      const v = await verifyUpstreamHoldReleaseEligibility(h);
      if (v.upstreamSettled || v.canRelease) {
        verified13NovHolds.push(h);
      } else {
        console.warn(`[Upstream Warning] Hold ${h.id} (${h.reason}) not confirmed settled in upstream: ${v.reason}`);
      }
    } catch (e: any) {
      console.warn(`[Verification Exception] Hold ${h.id}:`, e.message);
      // If error but was already marked released, keep for analysis
      if (h.status === "released") verified13NovHolds.push(h);
    }
  }
  console.log(`✔ Confirmed 13-Nov Settled Holds: ${verified13NovHolds.length} of ${holds13Nov.length}\n`);

  // Group by user
  const uniqueUserIds = Array.from(
    new Set([
      ...allHolds.map((h) => h.userId),
      ...releasedTodayHolds.map((h) => h.userId),
    ])
  );

  const profiles = await prisma.profile.findMany({ where: { userId: { in: uniqueUserIds } } });
  const authUsers = await prisma.authUser.findMany({ where: { userId: { in: uniqueUserIds } } });
  const wallets = await prisma.wallet.findMany({ where: { userId: { in: uniqueUserIds } } });

  const profileMap = new Map(profiles.map((p) => [p.userId, p]));
  const authMap = new Map(authUsers.map((a) => [a.userId, a]));
  const walletMap = new Map(wallets.map((w) => [w.userId, w]));

  const auditResults: UserSettlementAuditResult[] = [];

  for (const userId of uniqueUserIds) {
    const p = profileMap.get(userId);
    const a = authMap.get(userId);
    const w = walletMap.get(userId);

    const userName = p?.fullName || a?.email || "Unknown User";
    const userUid = (p as any)?.referralCode || (p as any)?.role || p?.businessName || "N/A";
    const userPhone = p?.phone || "N/A";

    const currentBalance = Number(w?.balance || 0);
    const currentT1 = Number(w?.t1Balance || 0);

    // 1. Genuine 13-Nov Eligible Settlement Amount
    const user13NovHolds = verified13NovHolds.filter((h) => h.userId === userId);
    const eligible13NovSettlement = user13NovHolds.reduce((acc, h) => acc + Number(h.amount), 0);

    // 2. Holds created TODAY (14-Nov) that were released today (PREMATURE SETTLEMENTS)
    const userPremature14NovHolds = holds14Nov.filter((h) => h.userId === userId && h.status === "released");
    const premature14NovSettlement = userPremature14NovHolds.reduce((acc, h) => acc + Number(h.amount), 0);

    // 3. Actual Settlement Credits given to this user today
    const walletSettlementTxns = await prisma.walletTransaction.findMany({
      where: {
        toUserId: userId,
        type: { in: ["t1_auto_settlement", "hold_release_credit"] },
        createdAt: { gte: todayStartIstInUtc },
      },
    });

    const actualSettlementCreditedToday = walletSettlementTxns.reduce(
      (acc, t) => acc + Number(t.amount || 0),
      0
    );

    // Overpayment calculation:
    // If user received more than their genuine 13-Nov settlement entitlement
    // OR if user had 14-Nov premature holds released
    const excessCreditsToday = Math.max(
      0,
      Math.round((actualSettlementCreditedToday - eligible13NovSettlement) * 100) / 100
    );
    let extraOverpayment = Math.max(excessCreditsToday, premature14NovSettlement);

    if (eligible13NovSettlement === 0 && actualSettlementCreditedToday === 0 && premature14NovSettlement === 0) {
      continue; // No settlement activity for this user
    }

    let actionTaken = "BALANCED (No Extra Credit)";
    let newBalance = currentBalance;

    // Accurate T1 Target: Sum of all genuinely active holds + any premature 14-Nov holds being restored to active
    const currentlyActiveHolds = allHolds.filter((h) => h.userId === userId && h.status === "active");
    const activeHoldsSum = currentlyActiveHolds.reduce((acc, h) => acc + Number(h.amount), 0);
    const revertedHoldsSum = userPremature14NovHolds.reduce((acc, h) => acc + Number(h.amount), 0);
    let newT1 = Math.round((activeHoldsSum + revertedHoldsSum) * 100) / 100;

    console.log(`==========================================================================================`);
    console.log(`👤 MERCHANT: ${userName} | UID: ${userUid} | Phone: ${userPhone}`);
    console.log(`   User ID:                        ${userId}`);
    console.log(`   Current Main Wallet Balance:    ₹${currentBalance.toLocaleString("en-IN", { minimumFractionDigits: 2 })}`);
    console.log(`   Current T1 Hold Balance:        ₹${currentT1.toLocaleString("en-IN", { minimumFractionDigits: 2 })}`);
    console.log(`   ✔ 13-Nov Eligible Settlement:   ₹${eligible13NovSettlement.toLocaleString("en-IN", { minimumFractionDigits: 2 })} (${user13NovHolds.length} verified holds)`);
    console.log(`   📥 Total Credited Today:        ₹${actualSettlementCreditedToday.toLocaleString("en-IN", { minimumFractionDigits: 2 })} (${walletSettlementTxns.length} credit entries)`);

    if (premature14NovSettlement > 0) {
      console.log(`   ⚠️ 14-Nov Premature Settled:    ₹${premature14NovSettlement.toLocaleString("en-IN", { minimumFractionDigits: 2 })} (${userPremature14NovHolds.length} holds created today)`);
      userPremature14NovHolds.forEach((h) => {
        console.log(`      - Premature Hold [${h.id}]: ₹${Number(h.amount).toLocaleString("en-IN")} | ${h.reason} | Created: ${h.createdAt.toISOString()}`);
      });
    }

    if (extraOverpayment > 0) {
      console.log(`   🚨 DETECTED OVERPAYMENT / PREMATURE AMOUNT: ₹${extraOverpayment.toLocaleString("en-IN", { minimumFractionDigits: 2 })}`);

      newBalance = Math.max(0, Math.round((currentBalance - extraOverpayment) * 100) / 100);

      if (autoDebit) {
        actionTaken = `DEBITED ₹${extraOverpayment} (Main: ₹${newBalance}, T1: ₹${newT1})`;

        const prematureIds = userPremature14NovHolds.map((h) => h.id);

        await prisma.$transaction([
          // A. Deduct overpaid extra amount from main wallet and set accurate T1 balance
          prisma.wallet.update({
            where: { userId },
            data: {
              balance: newBalance,
              t1Balance: newT1,
            },
          }),
          // B. Revert premature 14-Nov holds back to ACTIVE so they settle tomorrow
          prisma.settlementHold.updateMany({
            where: { id: { in: prematureIds } },
            data: {
              status: "active",
              releasedAt: null,
              releasedBy: null,
            },
          }),
          // C. Log explicit debit transaction in wallet ledger
          prisma.walletTransaction.create({
            data: {
              toUserId: userId,
              amount: -extraOverpayment,
              type: "settlement_overpayment_debit",
              description: `Correction / Auto-Debit: Reversal of extra / premature T+1 settlement (₹${extraOverpayment.toFixed(2)}). Legitimate 13-Nov settlement of ₹${eligible13NovSettlement.toFixed(2)} retained. T+1 Hold balance set to ₹${newT1.toFixed(2)} for tomorrow's (15-Nov) settlement.`,
              toBalanceAfter: newBalance,
              createdBy: userId,
              reference: `REV_OVERPAY_${Date.now()}_${userId.slice(0, 8)}`,
            },
          }),
          // D. Notify user
          prisma.notification.create({
            data: {
              userId,
              title: "T+1 Settlement Balance Reconciled",
              message: `Settlement balance has been reconciled. Yesterday's (13-Nov) verified settlement of ₹${eligible13NovSettlement.toLocaleString("en-IN")} is retained in your Main Wallet. ₹${newT1.toLocaleString("en-IN")} is securely held in T+1 for tomorrow's (15-Nov) settlement.`,
              type: "info",
            },
          }),
        ]);

        console.log(`   ✅ ACTION EXECUTED: ₹${extraOverpayment.toLocaleString("en-IN")} debited from Main Wallet. T1 Hold balance set to ₹${newT1.toLocaleString("en-IN")}.`);
      } else {
        actionTaken = `OVERPAID (Needs Debit of ₹${extraOverpayment})`;
        console.log(`   👉 DRY RUN: Would debit ₹${extraOverpayment.toLocaleString("en-IN")} from Main Wallet and set T1 Hold to ₹${newT1.toLocaleString("en-IN")}.`);
      }

      console.log(`   Target Main Wallet:             ₹${newBalance.toLocaleString("en-IN", { minimumFractionDigits: 2 })}`);
      console.log(`   Target T1 Balance:              ₹${newT1.toLocaleString("en-IN", { minimumFractionDigits: 2 })}`);
    } else {
      console.log(`   ✅ ALL CORRECT: No overpayment. Total credited matches 13-Nov eligible verified amount.`);
    }

    auditResults.push({
      userId,
      userName,
      userUid,
      userPhone,
      currentBalance,
      currentT1,
      eligible13NovSettlement,
      settled13NovHoldsCount: user13NovHolds.length,
      premature14NovSettlement,
      premature14NovHoldsCount: userPremature14NovHolds.length,
      actualSettlementCreditedToday,
      extraOverpayment,
      actionTaken,
      newBalance,
      newT1,
    });
  }

  console.log("\n==========================================================================================");
  console.log("                                    SUMMARY AUDIT TABLE                                   ");
  console.log("==========================================================================================");
  console.table(
    auditResults.map((r) => ({
      Merchant: r.userName,
      UID: r.userUid,
      "13-Nov Verified": `₹${r.eligible13NovSettlement.toLocaleString("en-IN")}`,
      "Credited Today": `₹${r.actualSettlementCreditedToday.toLocaleString("en-IN")}`,
      "Extra / Premature": `₹${r.extraOverpayment.toLocaleString("en-IN")}`,
      "Main Bal After": `₹${r.newBalance.toLocaleString("en-IN")}`,
      "T1 Bal After": `₹${r.newT1.toLocaleString("en-IN")}`,
      Status: r.actionTaken,
    }))
  );

  return auditResults;
}

async function cli() {
  const autoDebit =
    process.argv.includes("--auto-debit") ||
    process.argv.includes("--fix") ||
    process.argv.includes("--apply");

  try {
    await runFullSettlementAuditAndReconcile({ autoDebit });
  } catch (err: any) {
    console.error("FATAL ERROR in settlement audit:", err);
  } finally {
    await prisma.$disconnect();
    process.exit(0);
  }
}

if (require.main === module) {
  cli();
}
