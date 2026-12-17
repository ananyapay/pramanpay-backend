import fs from "fs";
import path from "path";
import { prisma } from "../index";

const DATA_DIR = path.resolve(process.cwd(), "data");
const POS_RENTAL_HISTORY_FILE = path.join(DATA_DIR, "pos_rental_history.json");

export interface PosRentalHistoryItem {
  id: string;
  monthKey: string; // e.g. "2026-12"
  userId: string;
  userName: string;
  userUid: string;
  posCount: number;
  perPosRent: number;
  totalRent: number;
  status: "success" | "failed";
  reason?: string;
  reference: string;
  triggeredBy: string;
  createdAt: string;
}

export function loadPosRentalHistory(): PosRentalHistoryItem[] {
  try {
    if (fs.existsSync(POS_RENTAL_HISTORY_FILE)) {
      const raw = fs.readFileSync(POS_RENTAL_HISTORY_FILE, "utf-8");
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
    }
  } catch (e) {
    console.warn("[POS Rent] Failed to load rental history:", e);
  }
  return [];
}

function persistPosRentalHistory(items: PosRentalHistoryItem[]) {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(POS_RENTAL_HISTORY_FILE, JSON.stringify(items.slice(0, 2000), null, 2), "utf-8");
  } catch (e) {
    console.warn("[POS Rent] Failed to persist rental history:", e);
  }
}

function getIstDateInfo() {
  const istMs = Date.now() + 5.5 * 3600 * 1000;
  const d = new Date(istMs);
  const year = d.getUTCFullYear();
  const month = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = d.getUTCDate();
  return { monthKey: `${year}-${month}`, day };
}

let isRunningRentJob = false;

export async function runMonthlyPosRentDeduction(triggeredBy = "AUTO_CRON"): Promise<{
  monthKey: string;
  processed: number;
  debitedCount: number;
  totalDebitedAmount: number;
  failedCount: number;
  skippedCount: number;
}> {
  if (isRunningRentJob) {
    const { monthKey } = getIstDateInfo();
    return { monthKey, processed: 0, debitedCount: 0, totalDebitedAmount: 0, failedCount: 0, skippedCount: 0 };
  }
  isRunningRentJob = true;

  try {
    const { syncAndGetRentalConfig, getUserPosRentals } = await import("../routes/pos");
    const config = await syncAndGetRentalConfig();
    const userRentals = await getUserPosRentals(config);
    const { monthKey, day } = getIstDateInfo();

    const history = loadPosRentalHistory();
    let debitedCount = 0;
    let totalDebitedAmount = 0;
    let failedCount = 0;
    let skippedCount = 0;

    for (const u of userRentals) {
      if (u.posCount <= 0 || u.totalRent <= 0) {
        skippedCount++;
        continue;
      }

      // Only deduct if today's IST day >= user's configured deductionDay
      if (day < (u.deductionDay || 5)) {
        skippedCount++;
        continue;
      }

      // Idempotency: skip if already successfully debited for this monthKey (file + DB guard)
      const alreadyDebited = history.some(
        (h) => h.userId === u.userId && h.monthKey === monthKey && h.status === "success"
      );
      if (alreadyDebited) {
        skippedCount++;
        continue;
      }

      const dbAlreadyDebited = await prisma.walletTransaction.findFirst({
        where: {
          toUserId: u.userId,
          type: "pos_monthly_rent",
          description: { contains: `(${monthKey})` },
        },
        select: { id: true },
      });
      if (dbAlreadyDebited) {
        skippedCount++;
        continue;
      }

      const refId = `POSRENT_${monthKey.replace("-", "")}_${u.userId.slice(0, 6).toUpperCase()}_${Date.now().toString().slice(-4)}`;
      const wallet = await prisma.wallet.findUnique({ where: { userId: u.userId } });
      const currentBal = Number(wallet?.balance || 0);

      if (!wallet || currentBal < u.totalRent) {
        failedCount++;
        history.unshift({
          id: `rent_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          monthKey,
          userId: u.userId,
          userName: u.userName,
          userUid: (u as any).userUid || u.userId.slice(0, 8).toUpperCase(),
          posCount: u.posCount,
          perPosRent: u.perPosRent,
          totalRent: u.totalRent,
          status: "failed",
          reason: `Insufficient Main Wallet balance (Available: ₹${currentBal.toFixed(2)}, Required: ₹${u.totalRent.toFixed(2)})`,
          reference: refId,
          triggeredBy,
          createdAt: new Date().toISOString(),
        });
        continue;
      }

      const newBalance = Math.round((currentBal - u.totalRent) * 100) / 100;
      const desc = `Monthly POS Rent (${monthKey}): ${u.posCount} machine(s) × ₹${u.perPosRent}`;

      await prisma.$transaction([
        prisma.wallet.update({
          where: { userId: u.userId },
          data: { balance: newBalance },
        }),
        prisma.walletTransaction.create({
          data: {
            fromUserId: u.userId,
            toUserId: u.userId,
            amount: -u.totalRent,
            type: "pos_monthly_rent",
            description: desc,
            fromBalanceAfter: newBalance,
            toBalanceAfter: newBalance,
            createdBy: u.userId,
            reference: refId,
          },
        }),
        prisma.transaction.create({
          data: {
            userId: u.userId,
            serviceType: "pos_rent",
            type: "debit",
            sender: u.userName,
            beneficiary: "PramanPay POS Rental",
            bank: "Main Wallet",
            consumer: `${u.posCount} POS Machine(s) @ ₹${u.perPosRent}`,
            category: "POS Monthly Rent",
            provider: "SYSTEM",
            amount: u.totalRent,
            status: "success",
            refId,
            clientRefId: refId,
          },
        }),
        prisma.notification.create({
          data: {
            userId: u.userId,
            title: "POS Monthly Rent Debited",
            message: `₹${u.totalRent.toFixed(2)} debited for ${u.posCount} POS machine(s) (${monthKey}).`,
            type: "transaction",
          },
        }),
      ]);

      debitedCount++;
      totalDebitedAmount = Math.round((totalDebitedAmount + u.totalRent) * 100) / 100;
      history.unshift({
        id: `rent_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        monthKey,
        userId: u.userId,
        userName: u.userName,
        userUid: (u as any).userUid || u.userId.slice(0, 8).toUpperCase(),
        posCount: u.posCount,
        perPosRent: u.perPosRent,
        totalRent: u.totalRent,
        status: "success",
        reference: refId,
        triggeredBy,
        createdAt: new Date().toISOString(),
      });
    }

    persistPosRentalHistory(history);
    console.log(`[POS Rent Cron] (${triggeredBy}) month=${monthKey}: debited=${debitedCount} (₹${totalDebitedAmount}), failed=${failedCount}, skipped=${skippedCount}`);
    return {
      monthKey,
      processed: debitedCount + failedCount,
      debitedCount,
      totalDebitedAmount,
      failedCount,
      skippedCount,
    };
  } finally {
    isRunningRentJob = false;
  }
}

export async function getPendingPosRentAlertForUser(userId: string): Promise<{
  pending: boolean;
  monthKey: string;
  posCount: number;
  perPosRent: number;
  totalRent: number;
} | null> {
  try {
    const { syncAndGetRentalConfig, getUserPosRentals } = await import("../routes/pos");
    const config = await syncAndGetRentalConfig();
    const userRentals = await getUserPosRentals(config);
    const u = userRentals.find((r) => r.userId === userId);
    if (!u || u.posCount <= 0 || u.totalRent <= 0) return null;

    const { monthKey, day } = getIstDateInfo();
    const deductionDay = u.deductionDay || 5;
    // Show warning starting 1 day before deductionDay (e.g. day 4 for 5th)
    if (day < Math.max(1, deductionDay - 1)) return null;

    const history = loadPosRentalHistory();
    const [yr, mo] = monthKey.split("-").map(Number);
    const monthStartUtc = new Date(Date.UTC(yr, mo - 1, 1, 0, 0, 0) - 330 * 60 * 1000);
    const dbPaid = await prisma.walletTransaction.findFirst({
      where: {
        fromUserId: userId,
        createdAt: { gte: monthStartUtc },
        OR: [
          { type: { in: ["pos_rent", "pos_monthly_rent", "pos_rental"] } },
          { reference: { startsWith: `POS_RENT_${monthKey}` } },
          { AND: [{ description: { contains: "POS", mode: "insensitive" } }, { description: { contains: "Rent", mode: "insensitive" } }] },
        ],
      },
      select: { id: true },
    });
    const alreadyPaid =
      Boolean(u.rentClearedThisMonth) ||
      Boolean(dbPaid) ||
      history.some((h) => h.userId === userId && h.monthKey === monthKey && h.status === "success");
    if (alreadyPaid) return null;

    return {
      pending: true,
      monthKey,
      posCount: u.posCount,
      perPosRent: u.perPosRent,
      totalRent: u.totalRent,
    };
  } catch {
    return null;
  }
}

export async function runPendingRecoveries(): Promise<void> {
  const recFile = path.join(DATA_DIR, "pending_recoveries.json");
  if (!fs.existsSync(recFile)) return;
  let items: any[] = [];
  try {
    items = JSON.parse(fs.readFileSync(recFile, "utf-8"));
  } catch {
    return;
  }
  if (!Array.isArray(items) || items.length === 0) return;

  let changed = false;
  for (const item of items) {
    if (item.status === "recovered") continue;
    const recRef = `RECOVERY_${item.ref}`;
    const already = await prisma.walletTransaction.findFirst({
      where: { reference: recRef },
      select: { id: true },
    });
    if (already) {
      item.status = "recovered";
      changed = true;
      continue;
    }

    const wallet = await prisma.wallet.findUnique({ where: { userId: item.userId } });
    const bal = Number(wallet?.balance || 0);
    if (!wallet || bal < Number(item.amount)) continue;

    const newBal = Math.round((bal - Number(item.amount)) * 100) / 100;
    await prisma.$transaction([
      prisma.wallet.update({ where: { userId: item.userId }, data: { balance: newBal } }),
      prisma.walletTransaction.create({
        data: {
          fromUserId: item.userId,
          toUserId: item.userId,
          amount: -Number(item.amount),
          type: "admin_recovery_debit",
          description: item.description || `Recovery debit for successful txn (${item.ref}) previously auto-refunded`,
          fromBalanceAfter: newBal,
          toBalanceAfter: newBal,
          createdBy: item.userId,
          reference: recRef,
        },
      }),
    ]);
    item.status = "recovered";
    item.recoveredAt = new Date().toISOString();
    changed = true;
    console.log(`[Auto Recovery] Recovered ₹${item.amount} from ${item.userId} for ${item.ref}`);
  }
  if (changed) {
    fs.writeFileSync(recFile, JSON.stringify(items, null, 2), "utf-8");
  }
}

export function startPosRentCron() {
  setTimeout(() => {
    runMonthlyPosRentDeduction("AUTO_STARTUP_CRON").catch((e) =>
      console.error("[POS Rent Startup Cron Error]:", e)
    );
    runPendingRecoveries().catch((e) => console.error("[Auto Recovery Startup Error]:", e));
  }, 10 * 1000);

  // Check every 2 minutes so any user whose wallet receives funds gets auto-debited immediately
  setInterval(() => {
    runMonthlyPosRentDeduction("AUTO_POLL_CRON").catch((e) =>
      console.error("[POS Rent Periodic Cron Error]:", e)
    );
    runPendingRecoveries().catch((e) => console.error("[Auto Recovery Poll Error]:", e));
  }, 2 * 60 * 1000);
}
