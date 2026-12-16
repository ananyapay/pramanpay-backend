import { Router } from "express";
import { prisma } from "../index";
import { requireAuth, AuthRequest } from "../middleware/auth";
import { ensureServiceConfigSeed } from "../lib/ensureServiceConfigSeed";
import { fetchDbdkWalletBalance } from "../services/dbdkQrService";
import { abheePayBbpsService } from "../services/abheepayBbpsService";

const router = Router();

/**
 * Helper to compute the start of the current day in Indian Standard Time (IST: UTC+5:30),
 * expressed as a UTC Date for accurate database range querying.
 *
 * Example: In India, a business day starts at 00:00:00 IST.
 * That corresponds to 18:30:00 UTC of the previous calendar day.
 * Without this, transactions created between 12:00 AM and 5:30 AM IST on a UTC server
 * are erroneously treated as yesterday.
 */
export function getIstStartOfDay(now = new Date()): Date {
  const IST_OFFSET = 5.5 * 60 * 60 * 1000;
  const istNow = new Date(now.getTime() + IST_OFFSET);
  const year = istNow.getUTCFullYear();
  const month = istNow.getUTCMonth();
  const date = istNow.getUTCDate();
  return new Date(Date.UTC(year, month, date) - IST_OFFSET);
}

// GET /api/stats/services-today — today's volume & collection broken down by service (Payout, PG, POS, etc.)
router.get("/services-today", requireAuth, async (req: AuthRequest, res) => {
  try {
    const todayStart = getIstStartOfDay();

    // Ensure system service config is seeded and fetch active/enabled services
    await ensureServiceConfigSeed(prisma);
    const serviceConfigs = await prisma.serviceConfig.findMany({
      where: { isEnabled: true },
      orderBy: { serviceLabel: "asc" },
    });

    // Fetch today's non-failed transactions in IST day
    const todayTxns = await prisma.transaction.findMany({
      where: {
        createdAt: { gte: todayStart },
        status: {
          notIn: [
            "failed", "Failed", "FAILED",
            "cancelled", "Cancelled", "CANCELLED",
            "rejected", "Rejected", "REJECTED",
          ],
        },
      },
      select: {
        id: true,
        amount: true,
        serviceType: true,
        provider: true,
        category: true,
        bank: true,
        beneficiary: true,
        type: true,
      },
    });

    const txnVolumeByService = new Map<string, { volume: number; count: number }>();
    todayTxns.forEach((t) => {
      const amt = Number(t.amount || 0);
      const sType = (t.serviceType || t.type || "").toLowerCase().trim();
      const prov = (t.provider || "").toLowerCase().trim();
      const cat = (t.category || "").toLowerCase().trim();
      const bank = (t.bank || "").toLowerCase().trim();
      const bene = (t.beneficiary || "").toLowerCase().trim();
      const combined = `${prov} ${cat} ${bank} ${bene}`;

      let key = sType;
      if (sType === "pg" || sType === "payin" || sType === "co_pg1" || sType === "cs_pg2") {
        if (
          combined.includes("cs_pg2") ||
          combined.includes("cs pg2") ||
          combined.includes("chalo") ||
          combined.includes("pg2")
        ) {
          key = "cs_pg2";
        } else {
          key = "co_pg1";
        }
      } else if (sType === "pos") {
        key = "pos";
      } else if (sType === "payout" || sType === "payouts") {
        key = "payout";
      } else if (sType === "bbps_ab") {
        key = "bbps_ab";
      } else if (sType === "bbps" || sType === "bbps_qr") {
        key = "bbps";
      } else if (sType === "upi_qr" || sType === "qr" || sType === "upi-qr") {
        key = "upi_qr";
      } else if (sType === "aeps") {
        key = "aeps";
      } else if (sType === "recharge") {
        key = "recharge";
      } else if (sType === "cc_bill_pay" || sType === "credit_card") {
        key = "cc_bill_pay";
      }

      const prev = txnVolumeByService.get(key) || { volume: 0, count: 0 };
      txnVolumeByService.set(key, {
        volume: Math.round((prev.volume + amt) * 100) / 100,
        count: prev.count + 1,
      });
    });

    // Priority ordering: payout, co_pg1, cs_pg2, pg, pos, upi_qr, qr, aeps, bbps, bbps_ab, recharge, etc.
    const priorityOrder = ["payout", "co_pg1", "cs_pg2", "pg", "pos", "upi_qr", "qr", "aeps", "bbps", "bbps_ab", "recharge", "remittance"];

    const serviceList = serviceConfigs.map((svc) => {
      const key = svc.serviceKey.toLowerCase().trim();
      const txnData = txnVolumeByService.get(key) || { volume: 0, count: 0 };
      return {
        serviceKey: svc.serviceKey,
        serviceLabel: svc.serviceLabel,
        volume: txnData.volume,
        count: txnData.count,
        isEnabled: svc.isEnabled,
        routePath: svc.routePath,
      };
    });

    serviceList.sort((a, b) => {
      const aIdx = priorityOrder.indexOf(a.serviceKey.toLowerCase());
      const bIdx = priorityOrder.indexOf(b.serviceKey.toLowerCase());
      if (aIdx !== -1 && bIdx !== -1) return aIdx - bIdx;
      if (aIdx !== -1) return -1;
      if (bIdx !== -1) return 1;
      return a.serviceLabel.localeCompare(b.serviceLabel);
    });

    const totalVolume = Math.round(serviceList.reduce((sum, item) => sum + item.volume, 0) * 100) / 100;
    const totalCount = serviceList.reduce((sum, item) => sum + item.count, 0);

    res.json({
      success: true,
      data: serviceList,
      totalVolume,
      totalCount,
      date: new Date().toISOString(),
    });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message || "Failed to fetch today's service volumes" });
  }
});

// GET /api/stats/retailer — get retailer dashboard stats
router.get("/retailer", requireAuth, async (req: AuthRequest, res) => {
  try {
    const userId = req.userId!;
    const startOfDay = getIstStartOfDay();

    // 8-day date boundary
    const eightDaysAgo = getIstStartOfDay();
    eightDaysAgo.setDate(eightDaysAgo.getDate() - 7);

    const [earningsToday, transactionsToday, recentTxns, eightDayTxns, eightDayComms, todayCredits, todayDebits] = await Promise.all([
      prisma.commissionLog.aggregate({
        where: { userId, createdAt: { gte: startOfDay } },
        _sum: { commissionAmount: true },
      }),
      prisma.transaction.count({
        where: { userId, createdAt: { gte: startOfDay } },
      }),
      prisma.transaction.findMany({
        where: { userId },
        orderBy: { createdAt: "desc" },
        take: 6,
      }),
      prisma.transaction.findMany({
        where: {
          userId,
          createdAt: { gte: eightDaysAgo },
          status: { notIn: ["failed", "Failed", "cancelled", "Cancelled"] },
        },
        select: { createdAt: true, amount: true },
      }),
      prisma.commissionLog.findMany({
        where: {
          userId,
          createdAt: { gte: eightDaysAgo },
        },
        select: { createdAt: true, commissionAmount: true },
      }),
      prisma.walletTransaction.aggregate({
        where: {
          toUserId: userId,
          createdAt: { gte: startOfDay },
          amount: { gt: 0 },
        },
        _sum: { amount: true },
      }),
      prisma.walletTransaction.aggregate({
        where: {
          toUserId: userId,
          createdAt: { gte: startOfDay },
          amount: { lt: 0 },
        },
        _sum: { amount: true },
      }),
    ]);

    // Build 8 days bucket
    const chartMap = new Map<string, { date: string; volume: number; earned: number }>();
    for (let i = 7; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      const key = d.toLocaleDateString("en-IN", { month: "short", day: "numeric" });
      chartMap.set(key, { date: key, volume: 0, earned: 0 });
    }

    eightDayTxns.forEach((t) => {
      const key = new Date(t.createdAt).toLocaleDateString("en-IN", { month: "short", day: "numeric" });
      if (chartMap.has(key)) {
        chartMap.get(key)!.volume += Math.abs(Number(t.amount || 0));
      }
    });

    eightDayComms.forEach((c) => {
      const key = new Date(c.createdAt).toLocaleDateString("en-IN", { month: "short", day: "numeric" });
      if (chartMap.has(key)) {
        chartMap.get(key)!.earned += Number(c.commissionAmount || 0);
      }
    });

    const chartData = Array.from(chartMap.values());

    res.json({
      earningsToday: Number(earningsToday._sum.commissionAmount || 0),
      transactionsToday,
      todayCredits: Math.abs(Number(todayCredits._sum.amount || 0)),
      todayDebits: Math.abs(Number(todayDebits._sum.amount || 0)),
      recentTransactions: recentTxns,
      chartData,
    });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/stats/admin — admin dashboard stats (with per-service breakdown for PG, Payout, POS, etc.)
router.get("/admin", requireAuth, async (req: AuthRequest, res) => {
  try {
    const role = await prisma.userRole.findFirst({ where: { userId: req.userId! } });
    if (role?.role !== "admin") return res.status(403).json({ error: "Forbidden" });

    const [walletAgg, usersCount, wallets, roleRows] = await Promise.all([
      prisma.wallet.aggregate({
        _sum: { balance: true },
      }),
      prisma.profile.count(),
      prisma.wallet.findMany({
        select: { userId: true, balance: true, eWalletBalance: true },
      }),
      prisma.userRole.findMany({
        select: { role: true, userId: true },
      }),
    ]);

    const roleByUser = new Map(roleRows.map((r) => [r.userId, r.role]));
    const walletByUser = new Map(wallets.map((w) => [w.userId, Number(w.balance || 0)]));

    const topWallets = [...wallets]
      .sort((a, b) => Number(b.balance || 0) - Number(a.balance || 0))
      .slice(0, 10);

    const topUsersProfiles = await prisma.profile.findMany({
      where: { userId: { in: topWallets.map((w) => w.userId) } },
      select: { userId: true, fullName: true },
    });
    const topNameMap = new Map(topUsersProfiles.map((p) => [p.userId, p.fullName]));

    const topUsers = topWallets.map((w) => ({
      user_id: w.userId,
      name: topNameMap.get(w.userId) || "User",
      role: roleByUser.get(w.userId) || "retailer",
      total_balance: Number(w.balance || 0),
      e_wallet_balance: Number(w.eWalletBalance || 0),
    }));

    const todayStart = getIstStartOfDay();
    const volumeToday = await prisma.transaction.aggregate({
      where: {
        createdAt: { gte: todayStart },
        status: {
          in: [
            "success", "Success", "SUCCESS",
            "completed", "Completed", "COMPLETED",
            "settled", "Settled", "SETTLED",
            "authorized", "Authorized", "AUTHORIZED",
            "captured", "Captured", "CAPTURED",
          ],
        },
      },
      _sum: { amount: true },
    });

    const successCount = await prisma.transaction.count({
      where: { status: { in: ["success", "Success", "SUCCESS", "completed", "COMPLETED", "settled", "approved", "Approved"] } },
    });
    const totalTxn = await prisma.transaction.count();
    const successRate = totalTxn > 0 ? (successCount / totalTxn) * 100 : 0;

    // Range support: 1d (last 24 hours / today), 1w (7 days), 1m (30 days)
    const range = String(req.query.range || "1w").toLowerCase();
    let days = 7;
    if (range === "1m") days = 30;
    else if (range === "1d") days = 1;

    const startDate = getIstStartOfDay();
    startDate.setDate(startDate.getDate() - (days - 1));

    const [recentTxns, recentComms] = await Promise.all([
      prisma.transaction.findMany({
        where: {
          createdAt: { gte: startDate },
          status: { notIn: ["failed", "Failed", "FAILED", "cancelled", "Cancelled", "CANCELLED"] },
        },
        select: { createdAt: true, amount: true, serviceType: true, provider: true },
      }),
      prisma.commissionLog.findMany({
        where: { createdAt: { gte: startDate } },
        select: { createdAt: true, commissionAmount: true, serviceKey: true },
      }),
    ]);

    const revenueMap = new Map<string, any>();
    for (let i = 0; i < days; i++) {
      const d = new Date(startDate);
      d.setDate(d.getDate() + i);
      const dateStr = d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
      revenueMap.set(dateStr, {
        date: dateStr,
        volume: 0,
        commission: 0,
        payoutVolume: 0,
        pgVolume: 0,
        posVolume: 0,
        qrVolume: 0,
        aepsVolume: 0,
        bbpsVolume: 0,
        rechargeVolume: 0,
      });
    }

    recentTxns.forEach((t) => {
      const dateStr = new Date(t.createdAt).toLocaleDateString("en-US", { month: "short", day: "numeric" });
      if (revenueMap.has(dateStr)) {
        const item = revenueMap.get(dateStr);
        const amount = Number(t.amount || 0);
        item.volume += amount;

        const svc = (t.serviceType || "").toLowerCase().trim();
        // Record both normalized and specific keys
        item[svc] = (item[svc] || 0) + amount;

        if (svc === "payout" || svc === "payout_ab") {
          item.payoutVolume += amount;
          item["Payout AB"] = (item["Payout AB"] || 0) + amount;
          item["Payout"] = (item["Payout"] || 0) + amount;
        } else if (svc === "payout_qr") {
          item.payoutQrVolume = (item.payoutQrVolume || 0) + amount;
          item["Payout QR"] = (item["Payout QR"] || 0) + amount;
        } else if (svc === "co_pg1") {
          item.coPg1Volume = (item.coPg1Volume || 0) + amount;
          item["CO PG1"] = (item["CO PG1"] || 0) + amount;
          item.pgVolume += amount;
          item["PG"] = (item["PG"] || 0) + amount;
        } else if (svc === "cs_pg2") {
          item.csPg2Volume = (item.csPg2Volume || 0) + amount;
          item["CS PG2"] = (item["CS PG2"] || 0) + amount;
          item.pgVolume += amount;
          item["PG"] = (item["PG"] || 0) + amount;
        } else if (svc === "pg" || svc === "payin") {
          item.pgVolume += amount;
          item["PG"] = (item["PG"] || 0) + amount;
        } else if (svc === "pos") {
          item.posVolume += amount;
          item["POS"] = (item["POS"] || 0) + amount;
        } else if (svc === "upi_qr" || svc === "qr") {
          item.qrVolume += amount;
          item["UPI QR"] = (item["UPI QR"] || 0) + amount;
          item["QR"] = (item["QR"] || 0) + amount;
        } else if (svc === "bbps_ab") {
          item.bbpsAbVolume = (item.bbpsAbVolume || 0) + amount;
          item["BBPS AB"] = (item["BBPS AB"] || 0) + amount;
        } else if (svc === "bbps" || svc === "bbps_qr") {
          item.bbpsVolume += amount;
          item["BBPS QR"] = (item["BBPS QR"] || 0) + amount;
          item["BBPS"] = (item["BBPS"] || 0) + amount;
        } else if (svc === "cc_bill_pay" || svc === "credit_card") {
          item.ccBillVolume = (item.ccBillVolume || 0) + amount;
          item["CC Bill Pay"] = (item["CC Bill Pay"] || 0) + amount;
        } else if (svc === "aeps") {
          item.aepsVolume += amount;
          item["AEPS"] = (item["AEPS"] || 0) + amount;
        } else if (svc === "recharge") {
          item.rechargeVolume += amount;
          item["Recharge"] = (item["Recharge"] || 0) + amount;
        } else {
          item[`${svc}Volume`] = (item[`${svc}Volume`] || 0) + amount;
          item[svc] = (item[svc] || 0) + amount;
        }
      }
    });

    recentComms.forEach((c) => {
      const dateStr = new Date(c.createdAt).toLocaleDateString("en-US", { month: "short", day: "numeric" });
      if (revenueMap.has(dateStr)) {
        revenueMap.get(dateStr).commission += Number(c.commissionAmount || 0);
      }
    });

    const retailerUserIds = new Set(
      roleRows.filter((r) => r.role === "retailer").map((r) => r.userId)
    );
    const retailerTotalBalance = wallets
      .filter((w) => retailerUserIds.has(w.userId))
      .reduce((sum, w) => sum + Number(w.balance || 0), 0);

    // Fetch upstream live balances for DBDK & AbheePay in parallel with timeout safeguards
    const [dbdkRes, abheepayRes] = await Promise.all([
      fetchDbdkWalletBalance().catch((err) => ({
        success: false,
        balance: 0,
        currency: "INR",
        status: "error" as const,
        message: err.message || "Failed to fetch DBDK balance",
      })),
      abheePayBbpsService.getWalletBalance().catch((err) => ({
        success: false,
        balance: 0,
        currency: "INR",
        status: "error" as const,
        message: err.message || "Failed to fetch AbheePay balance",
      })),
    ]);

    res.json({
      platformBalance: Number(walletAgg._sum.balance || 0),
      retailerTotalBalance: Math.round(retailerTotalBalance * 100) / 100,
      retailerCount: retailerUserIds.size,
      todaysVolume: Number(volumeToday._sum.amount || 0),
      totalUsers: usersCount,
      successRate: Number(successRate.toFixed(2)),
      topUsers,
      dbdkWallet: {
        balance: dbdkRes.balance || 0,
        currency: dbdkRes.currency || "INR",
        status: dbdkRes.status,
        message: dbdkRes.message,
        success: dbdkRes.success,
      },
      abheepayWallet: {
        balance: abheepayRes.balance || 0,
        currency: abheepayRes.currency || "INR",
        status: abheepayRes.status,
        message: abheepayRes.message,
        success: abheepayRes.success,
      },
      userBreakdown: {
        super_distributor: roleRows.filter((r) => r.role === "super_distributor").length,
        master_distributor: roleRows.filter((r) => r.role === "master_distributor").length,
        distributor: roleRows.filter((r) => r.role === "distributor").length,
        retailer: roleRows.filter((r) => r.role === "retailer").length,
      },
      topUsersTotalBalance: topUsers.reduce((sum, u) => sum + u.total_balance, 0),
      avgWalletBalance:
        usersCount > 0
          ? Number(
              (
                Array.from(walletByUser.values()).reduce((s, v) => s + v, 0) /
                usersCount
              ).toFixed(2)
            )
          : 0,
      revenueData: Array.from(revenueMap.values()),
    });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/stats/upstream-wallets — Dedicated endpoint to refresh DBDK & AbheePay balances in realtime
router.get("/upstream-wallets", requireAuth, async (req: AuthRequest, res) => {
  try {
    const role = await prisma.userRole.findFirst({ where: { userId: req.userId! } });
    if (role?.role !== "admin") return res.status(403).json({ error: "Forbidden" });

    const [dbdkRes, abheepayRes] = await Promise.all([
      fetchDbdkWalletBalance().catch((err) => ({
        success: false,
        balance: 0,
        currency: "INR",
        status: "error" as const,
        message: err.message,
      })),
      abheePayBbpsService.getWalletBalance().catch((err) => ({
        success: false,
        balance: 0,
        currency: "INR",
        status: "error" as const,
        message: err.message,
      })),
    ]);

    res.json({
      success: true,
      timestamp: new Date().toISOString(),
      dbdkWallet: dbdkRes,
      abheepayWallet: abheepayRes,
    });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message });
  }
});

export default router;
