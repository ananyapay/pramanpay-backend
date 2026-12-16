import { randomUUID } from "crypto";
import { prisma } from "../index";
import { logSystemActivity } from "../routes/systemLogs";

/**
 * Helper to get current Indian Standard Time (IST) Date parts
 */
export function getIndianTime(): { hour: number; minute: number; timeString: string; dateString: string } {
  const now = new Date();
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const parts = formatter.formatToParts(now);
  const map: Record<string, string> = {};
  for (const p of parts) {
    map[p.type] = p.value;
  }
  let hour = parseInt(map.hour || "0", 10);
  if (hour === 24) hour = 0;
  const minute = parseInt(map.minute || "0", 10);
  const timeString = `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
  const dateString = `${map.year}-${map.month}-${map.day}`;
  return { hour, minute, timeString, dateString };
}

/**
 * Checks whether night service cutoff is in effect for a given service.
 * Cutoff window: From 10:30 PM (22:30) IST to 06:00 AM IST next morning.
 * Services affected by default: Payout, Payout QR, BBPS, CC Bill.
 * Admin override:
 * 1. Admin users are never blocked.
 * 2. If a specific user has an explicit active override (userServiceOverride.isEnabled === true), allow them.
 * 3. If NightCutoffConfig.isCutoffActive is manually false, or if admin exempted.
 */
export async function isNightCutoffActiveForService(
  serviceKey: "payout" | "payout_qr" | "bbps" | "bbps_ab" | "cc_bill_pay",
  userId?: string,
  userRole?: string
): Promise<{ blocked: boolean; message?: string }> {
  // Admin is NEVER blocked
  if (userRole === "admin") {
    return { blocked: false };
  }

  // Check user role if not provided
  if (userId && !userRole) {
    const roleRow = await prisma.userRole.findFirst({ where: { userId } });
    if (roleRow?.role === "admin") {
      return { blocked: false };
    }
  }

  // Check specific user service override (Admin can explicitly enable for specific user)
  if (userId) {
    const override = await prisma.userServiceOverride.findFirst({
      where: {
        userId,
        serviceKey: { in: [serviceKey, serviceKey.replace(/_/g, ""), "all_night_access"] },
      },
    });
    if (override && override.isEnabled === true) {
      return { blocked: false };
    }
  }

  // Check current IST time
  const { hour, minute, timeString } = getIndianTime();
  // Cutoff is active between 22:30 IST and 06:00 AM IST
  const isNightHours = (hour === 22 && minute >= 30) || hour >= 23 || hour < 6;

  // Check if system config overrides cutoff
  const config = await prisma.nightCutoffConfig.findUnique({
    where: { key: "default" },
  });

  const shouldBlock = isNightHours || Boolean(config?.isCutoffActive);

  if (!shouldBlock) {
    return { blocked: false };
  }

  const sLabel =
    serviceKey === "payout"
      ? "Payout AB"
      : serviceKey === "payout_qr"
      ? "Payout QR"
      : serviceKey === "bbps_ab"
      ? "BBPS AB Bill Pay"
      : serviceKey === "bbps"
      ? "BBPS QR Bill Pay"
      : "Credit Card Bill Pay";
  return {
    blocked: true,
    message: `${sLabel} is currently closed under Daily 10:30 PM IST Night Cutoff. Transactions resume next morning or upon Admin manual clearance.`,
  };
}

let lastConvertedDate = "";

/**
 * Executes the complete 10:30 PM IST Night Cutoff:
 * 1. Converts ALL users to T0 (Instant Settlement) in DB
 * 2. Auto-disables Payout, BBPS, and CC Bill at Master Control level (userServiceOverride isEnabled: false for all non-admin users)
 * 3. Sets nightCutoffConfig.isCutoffActive = true
 * 4. Logs the event in Admin SystemActivity logs
 */
export async function executeNightCutoffAndT0Conversion(triggeredBy: string = "AUTO_1030PM_CRON"): Promise<{
  usersConverted: number;
  servicesDisabled: string[];
  istTime: string;
}> {
  const { timeString, dateString } = getIndianTime();
  console.log(`[Night Cutoff Execution] Running by ${triggeredBy} at ${timeString} IST...`);

  // 1. Auto T1->T0 conversion at 10:30 PM disabled per admin rule: T1 users remain T1.
  const allProfiles = await prisma.profile.findMany({ select: { userId: true } });
  const targetUserIds = allProfiles.map((p) => p.userId);
  const updatedCount = 0;

  // 2. Master Control Auto-Disable for Payout, Payout QR, BBPS QR, BBPS AB, and CC Bill Pay
  const servicesToBlock = ["payout", "payout_qr", "payoutqr", "bbps", "bbps_ab", "cc_bill_pay", "ccbill"];

  const adminRoles = await prisma.userRole.findMany({
    where: { role: "admin" },
    select: { userId: true },
  });
  const adminUserIds = new Set(adminRoles.map((r) => r.userId));
  const nonAdminUserIds = targetUserIds.filter((id) => !adminUserIds.has(id));

  for (const svcKey of servicesToBlock) {
    const overrideRows = nonAdminUserIds.map((uId) => ({
      id: randomUUID(),
      userId: uId,
      serviceKey: svcKey,
      isEnabled: false,
      disabledBy: null, // Note: must be null, cannot pass non-uuid string to @db.Uuid column
    }));

    await prisma.userServiceOverride.deleteMany({
      where: { serviceKey: svcKey, userId: { in: nonAdminUserIds } },
    });

    await prisma.userServiceOverride.createMany({
      data: overrideRows,
      skipDuplicates: true,
    });
  }

  // 3. Mark night cutoff active in config table
  await prisma.nightCutoffConfig.upsert({
    where: { key: "default" },
    create: {
      key: "default",
      isCutoffActive: true,
      cutoffTime: "22:30",
      servicesBlocked: "payout,payout_qr,bbps,bbps_ab,cc_bill_pay",
    },
    update: {
      isCutoffActive: true,
      updatedAt: new Date(),
    },
  });

  // 4. Record in Admin System Activity Logs
  await logSystemActivity({
    action: "AUTO_1030PM_T1_TO_T0_CONVERT",
    module: "SETTLEMENT_AUTOMATION",
    severity: "info",
    details: {
      event: "Daily 10:30 PM IST Automation & Master Control Cutoff",
      triggeredBy,
      usersConvertedToT0: updatedCount,
      servicesDisabled: ["payout", "payout_qr", "bbps", "bbps_ab", "cc_bill_pay"],
      istTime: `${timeString} IST`,
      executionDate: dateString,
    },
  });

  console.log(`[Night Cutoff Execution] Completed! ${updatedCount} users on T0; Payout, Payout QR, BBPS QR, BBPS AB & CC Bill disabled at Master Control.`);
  return {
    usersConverted: updatedCount,
    servicesDisabled: ["payout", "payout_qr", "bbps", "bbps_ab", "cc_bill_pay"],
    istTime: `${timeString} IST`,
  };
}

/**
 * Resets Night Cutoff: restores services in config and logs reset
 */
export async function resetNightCutoff(triggeredBy: string = "ADMIN_MANUAL_RESET"): Promise<void> {
  const { timeString, dateString } = getIndianTime();
  await prisma.nightCutoffConfig.upsert({
    where: { key: "default" },
    create: {
      key: "default",
      isCutoffActive: false,
      cutoffTime: "22:30",
      servicesBlocked: "",
    },
    update: {
      isCutoffActive: false,
      updatedAt: new Date(),
    },
  });

  await logSystemActivity({
    action: "RESET_NIGHT_CUTOFF",
    module: "SETTLEMENT_AUTOMATION",
    severity: "info",
    details: {
      event: "Night Cutoff Reset / Services Resumed",
      triggeredBy,
      istTime: `${timeString} IST`,
      executionDate: dateString,
    },
  });
}

/**
 * Background Scheduler to run 10:30 PM IST T1->T0 conversion & Night Cutoff trigger
 */
export async function checkAndExecute1030PmISTAutomation(): Promise<void> {
  try {
    const { hour, minute, dateString } = getIndianTime();
    // Night cutoff window: 22:30 to 23:59 IST or 00:00 to 05:59 IST
    const isNightCutoffWindow = (hour === 22 && minute >= 30) || hour >= 23 || hour < 6;

    if (isNightCutoffWindow) {
      const config = await prisma.nightCutoffConfig.findUnique({ where: { key: "default" } }).catch(() => null);
      const overrideCount = await prisma.userServiceOverride.count({
        where: { serviceKey: "payout", isEnabled: false },
      }).catch(() => 0);

      // Execute if date changed OR cutoff not active in config OR no negative overrides recorded yet
      if (lastConvertedDate !== dateString || !config?.isCutoffActive || overrideCount === 0) {
        await executeNightCutoffAndT0Conversion("AUTO_1030PM_CRON");
        lastConvertedDate = dateString;
      }
    } else if (hour >= 6 && hour < 22 && (lastConvertedDate === dateString || lastConvertedDate !== "")) {
      // Morning reset after 6 AM IST
      await resetNightCutoff("MORNING_6AM_AUTO_RESET");
      lastConvertedDate = "";
    }
  } catch (err: any) {
    console.error("[Night 10:30 PM IST Automation Error]:", err);
  }
}

/**
 * Start periodic 1-minute poller for exact 10:30 PM IST trigger
 */
export function startNightCutoffCron(): void {
  // Initial check on server launch
  checkAndExecute1030PmISTAutomation();
  // Check every 60 seconds
  setInterval(checkAndExecute1030PmISTAutomation, 60 * 1000);
}
