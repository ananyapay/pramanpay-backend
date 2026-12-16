import { Router } from "express";
import { prisma } from "../index";
import { requireAuth, AuthRequest } from "../middleware/auth";
import { logSystemActivity } from "./systemLogs";

const router = Router();

// Helper to check admin status
async function isAdminUser(userId: string) {
  const roleRow = await prisma.userRole.findFirst({ where: { userId } });
  return roleRow?.role === "admin";
}

// Helper to check if actor can manage limits (Admin, Staff with perm, or Sponsor)
async function canManageTargetLimit(actorId: string, targetUserId: string): Promise<boolean> {
  const isAdm = await isAdminUser(actorId);
  if (isAdm) return true;

  // Staff permission check
  const perm = await prisma.staffPermission.findUnique({
    where: { userId: actorId },
  });
  if (perm && (perm.canManageUsers || perm.canManageFinance)) {
    return true;
  }

  // Hierarchy check: sponsor of downline
  const targetProfile = await prisma.profile.findUnique({ where: { userId: targetUserId } });
  if (targetProfile?.parentId === actorId) {
    return true;
  }

  return false;
}

// Helper to get today's date string YYYY-MM-DD in IST/local time
function getTodayDateString(): string {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

// Helper to get or create SystemLimitConfig
async function getOrCreateSystemLimitConfig() {
  let config = await prisma.systemLimitConfig.findFirst();
  if (!config) {
    config = await prisma.systemLimitConfig.create({
      data: {
        defaultDailyLimit: 0,
        defaultPerTxnLimit: 0,
        globalUnlimited: false,
      },
    });
  }
  return config;
}

// Helper to ensure UserLimit record exists and resets daily usage if date changed
async function getOrInitUserLimit(userId: string, systemConfig: any) {
  const todayStr = getTodayDateString();
  let userLimit = await prisma.userLimit.findUnique({ where: { userId } });

  if (userLimit && userLimit.lastUsedDate !== todayStr) {
    userLimit = await prisma.userLimit.update({
      where: { userId },
      data: {
        todayUsedAmount: 0,
        lastUsedDate: todayStr,
      },
    });
  }

  const isCustom = Boolean(
    userLimit &&
    !userLimit.isUnlimited &&
    ((userLimit.dailyLimit !== null && Number(userLimit.dailyLimit) > 0) ||
     (userLimit.perTxnLimit !== null && Number(userLimit.perTxnLimit) > 0))
  );

  const isUnlim = Boolean(
    userLimit?.isUnlimited ||
    systemConfig.globalUnlimited ||
    !isCustom
  );

  const effectiveDailyLimit = isUnlim || !isCustom
    ? -1
    : Number(userLimit?.dailyLimit || 0);

  const effectivePerTxnLimit = isUnlim || !isCustom
    ? -1
    : Number(userLimit?.perTxnLimit || 0);

  const usedAmount = Number(userLimit?.todayUsedAmount || 0);
  const remainingDailyLimit = (isUnlim || effectiveDailyLimit <= 0) ? -1 : Math.max(0, effectiveDailyLimit - usedAmount);

  return {
    raw: userLimit,
    effectiveDailyLimit,
    effectivePerTxnLimit,
    isUnlimited: isUnlim,
    isCustom,
    todayUsedAmount: usedAmount,
    remainingDailyLimit,
  };
}

// ─── 1. GET /api/limits ───────────────────────────────────────────────────────
router.get("/", requireAuth, async (req: AuthRequest, res) => {
  try {
    const requesterId = req.userId!;
    const isAdm = await isAdminUser(requesterId);

    const search = (req.query.search as string || "").trim().toLowerCase();
    const roleFilter = req.query.role as string;
    const limitTypeFilter = req.query.limitType as string; // "custom", "unlimited", "default"

    const page = parseInt((req.query.page as string) || "1", 10);
    const limit = parseInt((req.query.limit as string) || "20", 10);
    const skip = (page - 1) * limit;

    const systemConfig = await getOrCreateSystemLimitConfig();

    // Fetch auth users + profiles + roles
    const authUsers = await prisma.authUser.findMany({
      orderBy: { createdAt: "desc" },
    });

    const userIds = authUsers.map((a) => a.userId);
    const profiles = await prisma.profile.findMany({ where: { userId: { in: userIds } } });
    const roles = await prisma.userRole.findMany({ where: { userId: { in: userIds } } });
    const userLimits = await prisma.userLimit.findMany({ where: { userId: { in: userIds } } });

    const profileMap = new Map(profiles.map((p) => [p.userId, p]));
    const roleMap = new Map(roles.map((r) => [r.userId, r.role]));
    const limitMap = new Map(userLimits.map((l) => [l.userId, l]));

    const todayStr = getTodayDateString();

    let list = authUsers.map((a) => {
      const p = profileMap.get(a.userId);
      const r = roleMap.get(a.userId) || "retailer";
      const ul = limitMap.get(a.userId);

      let usedAmount = Number(ul?.todayUsedAmount || 0);
      if (ul && ul.lastUsedDate !== todayStr) {
        usedAmount = 0;
      }

      const hasCustomLimits = Boolean(
        ul &&
        !ul.isUnlimited &&
        ((ul.dailyLimit !== null && Number(ul.dailyLimit) > 0) ||
         (ul.perTxnLimit !== null && Number(ul.perTxnLimit) > 0))
      );

      const isUnlim = Boolean(ul?.isUnlimited || systemConfig.globalUnlimited || !hasCustomLimits);

      const dailyLimitVal = isUnlim || !hasCustomLimits
        ? -1
        : Number(ul?.dailyLimit || 0);

      const perTxnLimitVal = isUnlim || !hasCustomLimits
        ? -1
        : Number(ul?.perTxnLimit || 0);

      const remaining = (isUnlim || dailyLimitVal <= 0) ? -1 : Math.max(0, dailyLimitVal - usedAmount);

      return {
        userId: a.userId,
        email: a.email,
        fullName: p?.fullName || a.email,
        phone: p?.phone || "",
        businessName: p?.businessName || "",
        role: r,
        status: p?.status || "active",
        dailyLimit: dailyLimitVal,
        perTxnLimit: perTxnLimitVal,
        isUnlimited: isUnlim,
        isCustom: hasCustomLimits,
        todayUsedAmount: usedAmount,
        remainingDailyLimit: remaining,
        systemDefaultDaily: Number(systemConfig.defaultDailyLimit),
        systemDefaultPerTxn: Number(systemConfig.defaultPerTxnLimit),
      };
    });

    // Exclude admin accounts from client limits list
    list = list.filter((item) => item.role !== "admin");

    // Apply role check if non-admin (non-admins see only downlines or lower roles)
    if (!isAdm) {
      const downlineUserIds = new Set(
        profiles.filter((p) => p.parentId === requesterId).map((p) => p.userId)
      );
      list = list.filter((item) => downlineUserIds.has(item.userId));
    }

    // Filter by Search
    if (search) {
      list = list.filter(
        (u) =>
          u.fullName.toLowerCase().includes(search) ||
          u.email.toLowerCase().includes(search) ||
          u.phone.toLowerCase().includes(search) ||
          u.userId.toLowerCase().includes(search)
      );
    }

    // Filter by Role
    if (roleFilter && roleFilter !== "all") {
      list = list.filter((u) => u.role === roleFilter);
    }

    // Filter by Limit Type
    if (limitTypeFilter && limitTypeFilter !== "all") {
      if (limitTypeFilter === "unlimited") {
        list = list.filter((u) => u.isUnlimited);
      } else if (limitTypeFilter === "custom") {
        list = list.filter((u) => u.isCustom && !u.isUnlimited);
      } else if (limitTypeFilter === "default") {
        list = list.filter((u) => !u.isCustom && !u.isUnlimited);
      }
    }

    const total = list.length;
    const paginatedItems = list.slice(skip, skip + limit);

    res.json({
      items: paginatedItems,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
      systemConfig: {
        defaultDailyLimit: Number(systemConfig.defaultDailyLimit),
        defaultPerTxnLimit: Number(systemConfig.defaultPerTxnLimit),
        globalUnlimited: systemConfig.globalUnlimited,
      },
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ─── 2. GET /api/limits/my-limit ─────────────────────────────────────────────
router.get("/my-limit", requireAuth, async (req: AuthRequest, res) => {
  try {
    const userId = req.userId!;
    const systemConfig = await getOrCreateSystemLimitConfig();
    const info = await getOrInitUserLimit(userId, systemConfig);
    res.json({
      ...info,
      systemConfig: {
        defaultDailyLimit: Number(systemConfig.defaultDailyLimit),
        defaultPerTxnLimit: Number(systemConfig.defaultPerTxnLimit),
        globalUnlimited: systemConfig.globalUnlimited,
      },
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ─── 3. GET /api/limits/config ───────────────────────────────────────────────
router.get("/config", requireAuth, async (_req, res) => {
  try {
    const config = await getOrCreateSystemLimitConfig();
    res.json(config);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ─── 4. PUT /api/limits/config ───────────────────────────────────────────────
router.put("/config", requireAuth, async (req: AuthRequest, res) => {
  try {
    const adminId = req.userId!;
    const isAdm = await isAdminUser(adminId);
    if (!isAdm) return res.status(403).json({ error: "Only admins can update system limit configurations." });

    const { defaultDailyLimit, defaultPerTxnLimit, globalUnlimited } = req.body;

    const existingConfig = await getOrCreateSystemLimitConfig();

    const updatedConfig = await prisma.systemLimitConfig.update({
      where: { id: existingConfig.id },
      data: {
        defaultDailyLimit: defaultDailyLimit !== undefined ? Number(defaultDailyLimit) : existingConfig.defaultDailyLimit,
        defaultPerTxnLimit: defaultPerTxnLimit !== undefined ? Number(defaultPerTxnLimit) : existingConfig.defaultPerTxnLimit,
        globalUnlimited: globalUnlimited !== undefined ? Boolean(globalUnlimited) : existingConfig.globalUnlimited,
        updatedBy: adminId,
      },
    });

    await prisma.limitAuditLog.create({
      data: {
        targetUserId: adminId,
        actionBy: adminId,
        action: "SYSTEM_CONFIG_UPDATED",
        newDailyLimit: Number(updatedConfig.defaultDailyLimit),
        newPerTxnLimit: Number(updatedConfig.defaultPerTxnLimit),
        details: JSON.stringify({ globalUnlimited: updatedConfig.globalUnlimited }),
      },
    });

    await logSystemActivity({
      userId: adminId,
      action: "SYSTEM_LIMIT_CONFIG_UPDATED",
      module: "LIMITS",
      severity: "info",
      details: {
        defaultDailyLimit: Number(updatedConfig.defaultDailyLimit),
        defaultPerTxnLimit: Number(updatedConfig.defaultPerTxnLimit),
        globalUnlimited: updatedConfig.globalUnlimited,
      },
    });

    res.json({ message: "System limit defaults updated successfully", config: updatedConfig });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ─── 5. PUT /api/limits/user/:userId ──────────────────────────────────────────
router.put("/user/:targetUserId", requireAuth, async (req: AuthRequest, res) => {
  try {
    const actionBy = req.userId!;
    const targetUserId = req.params.targetUserId;
    const allowed = await canManageTargetLimit(actionBy, targetUserId);
    if (!allowed) return res.status(403).json({ error: "Only authorized administrators, staff, or direct sponsors can update transaction limits." });

    const { dailyLimit, perTxnLimit, isUnlimited, resetDailyUsage } = req.body;

    const systemConfig = await getOrCreateSystemLimitConfig();
    const existingLimit = await prisma.userLimit.findUnique({ where: { userId: targetUserId } });

    const newDaily = isUnlimited ? null : (dailyLimit !== undefined && dailyLimit !== null && dailyLimit !== "" ? Number(dailyLimit) : null);
    const newPerTxn = isUnlimited ? null : (perTxnLimit !== undefined && perTxnLimit !== null && perTxnLimit !== "" ? Number(perTxnLimit) : null);
    const newUnlim = Boolean(isUnlimited);

    const todayStr = getTodayDateString();

    const updatedUserLimit = await prisma.userLimit.upsert({
      where: { userId: targetUserId },
      create: {
        userId: targetUserId,
        dailyLimit: newDaily,
        perTxnLimit: newPerTxn,
        isUnlimited: newUnlim,
        todayUsedAmount: resetDailyUsage ? 0 : 0,
        lastUsedDate: todayStr,
        updatedBy: actionBy,
      },
      update: {
        dailyLimit: newDaily,
        perTxnLimit: newPerTxn,
        isUnlimited: newUnlim,
        ...(resetDailyUsage ? { todayUsedAmount: 0, lastUsedDate: todayStr } : {}),
        updatedBy: actionBy,
      },
    });

    // Record Audit Log
    await prisma.limitAuditLog.create({
      data: {
        targetUserId,
        actionBy,
        action: "SET_USER_LIMIT",
        previousDailyLimit: existingLimit?.dailyLimit ? Number(existingLimit.dailyLimit) : null,
        newDailyLimit: newDaily,
        previousPerTxnLimit: existingLimit?.perTxnLimit ? Number(existingLimit.perTxnLimit) : null,
        newPerTxnLimit: newPerTxn,
        details: JSON.stringify({ isUnlimited: newUnlim, resetDailyUsage }),
      },
    });

    await logSystemActivity({
      userId: actionBy,
      action: "USER_LIMIT_UPDATED",
      module: "LIMITS",
      severity: "info",
      details: { targetUserId, newDaily, newPerTxn, isUnlimited: newUnlim, resetDailyUsage },
    });

    // Send Notification
    await prisma.notification.create({
      data: {
        userId: targetUserId,
        title: "Transaction Limits Updated ⚙️",
        message: newUnlim
          ? "Your transaction limit has been set to UNLIMITED by administration."
          : `Your new daily limit is ₹${newDaily ?? systemConfig.defaultDailyLimit} and per-txn limit is ₹${newPerTxn ?? systemConfig.defaultPerTxnLimit}.`,
        type: "info",
      },
    });

    res.json({ message: "User limit updated successfully", limit: updatedUserLimit });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ─── 6. POST /api/limits/batch ────────────────────────────────────────────────
router.post("/batch", requireAuth, async (req: AuthRequest, res) => {
  try {
    const actionBy = req.userId!;
    const isAdm = await isAdminUser(actionBy);
    if (!isAdm) return res.status(403).json({ error: "Only admins can perform batch limit updates." });

    const { updates } = req.body; // Array of { userId, dailyLimit, perTxnLimit, isUnlimited }
    if (!Array.isArray(updates) || updates.length === 0) {
      return res.status(400).json({ error: "Invalid payload: updates array is required." });
    }

    const todayStr = getTodayDateString();
    let updatedCount = 0;

    for (const item of updates) {
      if (!item.userId) continue;

      const newDaily = item.isUnlimited ? null : (item.dailyLimit !== undefined && item.dailyLimit !== null && item.dailyLimit !== "" ? Number(item.dailyLimit) : null);
      const newPerTxn = item.isUnlimited ? null : (item.perTxnLimit !== undefined && item.perTxnLimit !== null && item.perTxnLimit !== "" ? Number(item.perTxnLimit) : null);
      const newUnlim = Boolean(item.isUnlimited);

      await prisma.userLimit.upsert({
        where: { userId: item.userId },
        create: {
          userId: item.userId,
          dailyLimit: newDaily,
          perTxnLimit: newPerTxn,
          isUnlimited: newUnlim,
          todayUsedAmount: 0,
          lastUsedDate: todayStr,
          updatedBy: actionBy,
        },
        update: {
          dailyLimit: newDaily,
          perTxnLimit: newPerTxn,
          isUnlimited: newUnlim,
          updatedBy: actionBy,
        },
      });

      await prisma.limitAuditLog.create({
        data: {
          targetUserId: item.userId,
          actionBy,
          action: "BATCH_LIMIT_UPDATE",
          newDailyLimit: newDaily,
          newPerTxnLimit: newPerTxn,
          details: JSON.stringify({ isUnlimited: newUnlim }),
        },
      });

      updatedCount++;
    }

    await logSystemActivity({
      userId: actionBy,
      action: "BATCH_LIMIT_UPDATE",
      module: "LIMITS",
      severity: "info",
      details: { updatedCount },
    });

    res.json({ message: `Successfully updated transaction limits for ${updatedCount} user(s).`, updatedCount });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ─── 7. GET /api/limits/audit-logs ───────────────────────────────────────────
router.get("/audit-logs", requireAuth, async (req: AuthRequest, res) => {
  try {
    const requesterId = req.userId!;
    const isAdm = await isAdminUser(requesterId);
    if (!isAdm) return res.status(403).json({ error: "Only admins can view limit audit logs." });

    const logs = await prisma.limitAuditLog.findMany({
      orderBy: { createdAt: "desc" },
      take: 100,
    });

    res.json(logs);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ─── 8. Exported Limit Enforcement Helpers for Payout, BBPS, CC Bill, etc. ───

export async function validateUserWalletLimit(
  userId: string,
  amount: number,
  serviceName = "Transaction"
): Promise<{ allowed: boolean; error?: string; remainingDaily?: number }> {
  try {
    const isAdm = await isAdminUser(userId);
    if (isAdm) return { allowed: true };

    const userLimit = await prisma.userLimit.findUnique({ where: { userId } });
    // Default is unlimited if no record or marked unlimited or no limits set
    if (!userLimit || userLimit.isUnlimited) return { allowed: true };

    const perTxnLimit = userLimit.perTxnLimit !== null ? Number(userLimit.perTxnLimit) : 0;
    const dailyLimit = userLimit.dailyLimit !== null ? Number(userLimit.dailyLimit) : 0;

    // If both limits are <= 0, user has no restriction (unlimited)
    if (perTxnLimit <= 0 && dailyLimit <= 0) return { allowed: true };

    // 1. Check Per-Transaction limit
    if (perTxnLimit > 0 && amount > perTxnLimit) {
      return {
        allowed: false,
        error: `Per-transaction limit of ₹${perTxnLimit.toLocaleString("en-IN")} exceeded for ${serviceName}. (Attempted: ₹${amount.toLocaleString("en-IN")})`,
      };
    }

    // 2. Check Daily Usage limit
    if (dailyLimit > 0) {
      const todayStr = getTodayDateString();
      let todayUsed = Number(userLimit.todayUsedAmount || 0);
      if (userLimit.lastUsedDate !== todayStr) {
        todayUsed = 0;
      }

      if (todayUsed + amount > dailyLimit) {
        const remaining = Math.max(0, dailyLimit - todayUsed);
        return {
          allowed: false,
          remainingDaily: remaining,
          error: `Daily limit of ₹${dailyLimit.toLocaleString("en-IN")} exceeded for ${serviceName}. Remaining today: ₹${remaining.toLocaleString("en-IN")} (Attempted: ₹${amount.toLocaleString("en-IN")})`,
        };
      }
    }

    return { allowed: true };
  } catch (err) {
    console.warn("[validateUserWalletLimit Error]:", err);
    return { allowed: true };
  }
}

export async function consumeUserWalletLimit(userId: string, amount: number): Promise<void> {
  try {
    const todayStr = getTodayDateString();
    const userLimit = await prisma.userLimit.findUnique({ where: { userId } });
    if (!userLimit) {
      await prisma.userLimit.create({
        data: {
          userId,
          dailyLimit: null,
          perTxnLimit: null,
          isUnlimited: true,
          todayUsedAmount: amount,
          lastUsedDate: todayStr,
        },
      });
      return;
    }

    let todayUsed = Number(userLimit.todayUsedAmount || 0);
    if (userLimit.lastUsedDate !== todayStr) {
      todayUsed = 0;
    }

    await prisma.userLimit.update({
      where: { userId },
      data: {
        todayUsedAmount: todayUsed + amount,
        lastUsedDate: todayStr,
      },
    });
  } catch (err) {
    console.warn("[consumeUserWalletLimit Error]:", err);
  }
}

export async function refundUserWalletLimit(userId: string, amount: number): Promise<void> {
  try {
    const todayStr = getTodayDateString();
    const userLimit = await prisma.userLimit.findUnique({ where: { userId } });
    if (!userLimit || userLimit.lastUsedDate !== todayStr) return;

    const todayUsed = Number(userLimit.todayUsedAmount || 0);
    const updated = Math.max(0, todayUsed - amount);

    await prisma.userLimit.update({
      where: { userId },
      data: {
        todayUsedAmount: updated,
      },
    });
  } catch (err) {
    console.warn("[refundUserWalletLimit Error]:", err);
  }
}

export default router;
