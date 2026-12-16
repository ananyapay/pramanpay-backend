import { Router } from "express";
import { randomUUID } from "crypto";
import bcrypt from "bcryptjs";
import { prisma } from "../index";
import { requireAuth, AuthRequest } from "../middleware/auth";

const router = Router();

async function requireMasterAdmin(userId: string) {
  const [role, profile] = await Promise.all([
    prisma.userRole.findFirst({ where: { userId } }),
    prisma.profile.findUnique({ where: { userId }, select: { isMasterAdmin: true } }),
  ]);

  return role?.role === "admin" && profile?.isMasterAdmin === true;
}

function mapPermissionsResponse(perm: any) {
  return {
    id: perm.id,
    // Section Masters
    can_manage_users: !!perm.canManageUsers,
    can_manage_finance: !!perm.canManageFinance,
    can_manage_commissions: !!perm.canManageCommissions,
    can_manage_services: !!perm.canManageServices,
    can_manage_support: !!perm.canManageSupport,
    can_manage_inventory: !!perm.canManageInventory,
    // Users
    can_create_users: !!perm.canCreateUsers,
    can_edit_users: !!perm.canEditUsers,
    can_block_users: !!perm.canBlockUsers,
    can_delete_users: !!perm.canDeleteUsers,
    can_manage_user_services: !!perm.canManageUserServices,
    can_change_user_roles: !!perm.canChangeUserRoles,
    can_reset_user_passwords: !!perm.canResetUserPasswords,
    can_view_user_docs: !!perm.canViewUserDocs,
    // Finance
    can_approve_fund_requests: !!perm.canApproveFundRequests,
    can_reject_fund_requests: !!perm.canRejectFundRequests,
    can_manage_bank_accounts: !!perm.canManageBankAccounts,
    can_view_transactions: !!perm.canViewTransactions,
    can_perform_wallet_transfer: !!perm.canPerformWalletTransfer,
    // Services & Support
    can_manage_global_services: !!perm.canManageGlobalServices,
    can_manage_settings: !!perm.canManageSettings,
    can_manage_security: !!perm.canManageSecurity,
    can_reply_support_tickets: !!perm.canReplySupportTickets,
    can_view_reports: !!perm.canViewReports,
    // Inventory
    can_manage_qr_inventory: !!perm.canManageQrInventory,
    can_manage_pos_inventory: !!perm.canManagePosInventory,
    can_manage_soundbox_inventory: !!perm.canManageSoundboxInventory,
  };
}

function buildPermissionData(p: Record<string, any> = {}, grantedBy: string) {
  return {
    grantedBy,
    // Section Masters
    canManageUsers: !!p.can_manage_users,
    canManageFinance: !!p.can_manage_finance,
    canManageCommissions: !!p.can_manage_commissions,
    canManageServices: !!p.can_manage_services,
    canManageSupport: !!p.can_manage_support,
    canManageInventory: !!p.can_manage_inventory,
    // Users
    canCreateUsers: !!p.can_create_users,
    canEditUsers: !!p.can_edit_users,
    canBlockUsers: !!p.can_block_users,
    canDeleteUsers: !!p.can_delete_users,
    canManageUserServices: !!p.can_manage_user_services,
    canChangeUserRoles: !!p.can_change_user_roles,
    canResetUserPasswords: !!p.can_reset_user_passwords,
    canViewUserDocs: !!p.can_view_user_docs,
    // Finance
    canApproveFundRequests: !!p.can_approve_fund_requests,
    canRejectFundRequests: !!p.can_reject_fund_requests,
    canManageBankAccounts: !!p.can_manage_bank_accounts,
    canViewTransactions: !!p.can_view_transactions,
    canPerformWalletTransfer: !!p.can_perform_wallet_transfer,
    // Services & Support
    canManageGlobalServices: !!p.can_manage_global_services,
    canManageSettings: !!p.can_manage_settings,
    canManageSecurity: !!p.can_manage_security,
    canReplySupportTickets: !!p.can_reply_support_tickets,
    canViewReports: !!p.can_view_reports,
    // Inventory
    canManageQrInventory: !!p.can_manage_qr_inventory,
    canManagePosInventory: !!p.can_manage_pos_inventory,
    canManageSoundboxInventory: !!p.can_manage_soundbox_inventory,
  };
}

// ─── GET /api/staff/my-permissions (Accessible to any logged-in staff) ──────
router.get("/my-permissions", requireAuth, async (req: AuthRequest, res) => {
  try {
    const profile = await prisma.profile.findUnique({ where: { userId: req.userId! } });
    if (profile?.isMasterAdmin) {
      return res.json({ is_master_admin: true, all_allowed: true });
    }

    const perm = await prisma.staffPermission.findUnique({ where: { userId: req.userId! } });
    if (!perm) return res.json({ is_master_admin: false, permissions: null });

    return res.json({
      is_master_admin: false,
      permissions: mapPermissionsResponse(perm),
    });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

router.get("/admins", requireAuth, async (req: AuthRequest, res) => {
  try {
    const isMaster = await requireMasterAdmin(req.userId!);
    if (!isMaster) return res.status(403).json({ error: "Only master admin can access staff management" });

    const roles = await prisma.userRole.findMany({
      where: { role: "admin" },
      select: { userId: true },
    });
    const adminIds = roles.map((r) => r.userId);
    if (adminIds.length === 0) return res.json([]);

    const [profiles, perms] = await Promise.all([
      prisma.profile.findMany({
        where: { userId: { in: adminIds } },
        select: { userId: true, fullName: true, isMasterAdmin: true },
      }),
      prisma.staffPermission.findMany({
        where: { userId: { in: adminIds } },
      }),
    ]);

    const permMap = new Map(perms.map((p) => [p.userId, p]));
    const result = profiles
      .map((p) => ({
        user_id: p.userId,
        full_name: p.fullName,
        is_master_admin: p.isMasterAdmin,
        permissions: permMap.get(p.userId) ? mapPermissionsResponse(permMap.get(p.userId)) : null,
      }))
      .sort((a, b) => Number(b.is_master_admin) - Number(a.is_master_admin));

    res.json(result);
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

router.post("/admins", requireAuth, async (req: AuthRequest, res) => {
  try {
    const isMaster = await requireMasterAdmin(req.userId!);
    if (!isMaster) return res.status(403).json({ error: "Only master admin can create staff admins" });

    const email = String(req.body?.email || "").trim().toLowerCase();
    const password = String(req.body?.password || "");
    const fullName = String(req.body?.full_name || "").trim();
    const phone = String(req.body?.phone || "").trim();
    const p = req.body?.permissions || {};

    if (!email || !password || !fullName) {
      return res.status(400).json({ error: "email, password, full_name are required" });
    }
    if (password.length < 6) return res.status(400).json({ error: "Password must be at least 6 characters" });

    const existing = await prisma.authUser.findUnique({ where: { email } });
    if (existing) return res.status(409).json({ error: "Email already exists" });

    const userId = randomUUID();
    const passwordHash = await bcrypt.hash(password, 10);

    await prisma.$transaction(async (tx) => {
      await tx.authUser.create({
        data: { userId, email, passwordHash, isActive: true },
      });
      await tx.profile.create({
        data: {
          userId,
          fullName,
          phone: phone || null,
          status: "active",
          kycStatus: "pending",
          isMasterAdmin: false,
        },
      });
      await tx.userRole.create({
        data: { userId, role: "admin" as any },
      });
      await tx.wallet.create({
        data: { userId, balance: 0, eWalletBalance: 0 },
      });
      await (tx.staffPermission as any).create({
        data: {
          userId,
          ...buildPermissionData(p, req.userId!),
        },
      });
    }, {
      timeout: 15000,
    });

    res.json({ success: true, user_id: userId });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

router.patch("/permissions/:userId", requireAuth, async (req: AuthRequest, res) => {
  try {
    const isMaster = await requireMasterAdmin(req.userId!);
    if (!isMaster) return res.status(403).json({ error: "Only master admin can update permissions" });

    const targetUserId = req.params.userId;
    const targetProfile = await prisma.profile.findUnique({
      where: { userId: targetUserId },
      select: { isMasterAdmin: true },
    });
    if (targetProfile?.isMasterAdmin) {
      return res.status(400).json({ error: "Cannot edit master admin permissions" });
    }

    const p = req.body || {};
    const permData = buildPermissionData(p, req.userId!);
    const updated = await (prisma.staffPermission as any).upsert({
      where: { userId: targetUserId },
      create: {
        userId: targetUserId,
        ...permData,
      },
      update: permData,
    });

    res.json({ success: true, id: updated.id });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// ─── DELETE /api/staff/admins/:userId (Master Admin Only) ──────────────────────
router.delete("/admins/:userId", requireAuth, async (req: AuthRequest, res) => {
  try {
    const isMaster = await requireMasterAdmin(req.userId!);
    if (!isMaster) return res.status(403).json({ error: "Only master admin can delete staff members" });

    const targetUserId = req.params.userId;
    if (targetUserId === req.userId) {
      return res.status(400).json({ error: "Cannot delete your own master admin account" });
    }

    const targetProfile = await prisma.profile.findUnique({ where: { userId: targetUserId } });
    if (targetProfile?.isMasterAdmin) {
      return res.status(400).json({ error: "Cannot delete master admin account" });
    }

    await prisma.$transaction(async (tx) => {
      await tx.staffPermission.deleteMany({ where: { userId: targetUserId } });
      await tx.userRole.deleteMany({ where: { userId: targetUserId } });
      await tx.profile.deleteMany({ where: { userId: targetUserId } });
      await tx.authUser.deleteMany({ where: { userId: targetUserId } });
    });

    res.json({ success: true, message: "Staff member deleted successfully" });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

export default router;
