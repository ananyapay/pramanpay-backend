import { Router } from "express";
import { randomUUID } from "crypto";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { prisma } from "../index";
import { requireAuth, AuthRequest } from "../middleware/auth";
import { requirePermission } from "../middleware/permissions";
import { ensureServiceConfigSeed } from "../lib/ensureServiceConfigSeed";
import { getIndianTime, executeNightCutoffAndT0Conversion } from "../services/nightCutoffService";
import { getUserVisiblePassword, setUserVisiblePassword, getAllUserVisiblePasswords } from "../services/userPasswordStore";

const router = Router();

async function getRecursiveDownlineProfiles(rootProfileId: string) {
  const collected: any[] = [];
  let currentParentIds: string[] = [rootProfileId];

  while (currentParentIds.length > 0) {
    const batch = await prisma.profile.findMany({
      where: { parentId: { in: currentParentIds }, status: "active" },
      orderBy: { createdAt: "desc" },
    });
    if (batch.length === 0) break;
    collected.push(...batch);
    currentParentIds = batch.map((p) => p.id);
  }

  return collected;
}

// GET /api/users — get my downline users
router.get("/", requireAuth, async (req: AuthRequest, res) => {
  try {
    // Get my profile to find my profile ID
    const myProfile = await prisma.profile.findUnique({ where: { userId: req.userId! } });
    if (!myProfile) return res.status(404).json({ error: "Profile not found" });

    const myRole = await prisma.userRole.findFirst({ where: { userId: req.userId! } });

    let profiles;
    if (myRole?.role === "admin") {
      // Admin sees all users, but NEVER show super admins or admin accounts in the user list
      profiles = await prisma.profile.findMany({
        where: { isMasterAdmin: false },
        orderBy: { createdAt: "desc" },
      });
    } else {
      // Non-admin sees full recursive downline (all descendants)
      profiles = await getRecursiveDownlineProfiles(myProfile.id);
    }

    // Get roles for each user
    const userIds = profiles.map(p => p.userId);

    const [roles, wallets, overrides, authUsers, allChronologicalProfiles, settlementSettings, adminHolds, kycDocs] = await Promise.all([
      prisma.userRole.findMany({ where: { userId: { in: userIds } } }),
      prisma.wallet.findMany({ where: { userId: { in: userIds } } }),
      prisma.userServiceOverride.findMany({ where: { userId: { in: userIds }, isEnabled: false } }),
      prisma.authUser.findMany({ where: { userId: { in: userIds } }, select: { userId: true, email: true } }),
      prisma.profile.findMany({ select: { userId: true }, orderBy: { createdAt: "asc" } }),
      prisma.userSettlementSetting.findMany({ where: { userId: { in: userIds } } }),
      prisma.settlementHold.findMany({
        where: {
          userId: { in: userIds },
          status: "active",
          reason: { startsWith: "ADMIN_WALLET_HOLD" },
        },
        select: { userId: true, amount: true },
      }),
      prisma.kycDocument.findMany({
        where: { userId: { in: userIds } },
        select: { id: true, userId: true, docType: true, filePath: true, fileName: true, status: true },
      }),
    ]);

    const kycDocMap = new Map<string, Array<{ id: string; docType: string; filePath: string; fileName: string; status: string }>>();
    for (const doc of kycDocs) {
      const list = kycDocMap.get(doc.userId) || [];
      list.push(doc);
      kycDocMap.set(doc.userId, list);
    }

    const roleMap = new Map(roles.map(r => [r.userId, r.role]));
    const walletMap = new Map(wallets.map(w => [w.userId, w.balance]));
    const walletQrMap = new Map(wallets.map(w => [w.userId, (w as any).eWalletBalance ?? 0]));
    const walletT1Map = new Map(wallets.map(w => [w.userId, (w as any).t1Balance ?? 0]));
    const settlementMap = new Map(settlementSettings.map(s => [s.userId, s.settlementType || "T0"]));
    const emailMap = new Map(authUsers.map(a => [a.userId, a.email]));

    const adminHoldMap = new Map<string, number>();
    for (const h of adminHolds) {
      adminHoldMap.set(h.userId, (adminHoldMap.get(h.userId) || 0) + Number(h.amount));
    }

    const uidMap = new Map<string, string>();
    allChronologicalProfiles.forEach((p, idx) => {
      uidMap.set(p.userId, `PP${String(idx + 1).padStart(4, "0")}`);
    });

    const { hour, minute } = getIndianTime();
    const isNightHours = (hour === 22 && minute >= 30) || hour >= 23 || hour < 6;
    const cutoffConfig = await prisma.nightCutoffConfig.findUnique({ where: { key: "default" } }).catch(() => null);
    const isCutoffActive = isNightHours || Boolean(cutoffConfig?.isCutoffActive);

    const nightBlockedServices = ["payout", "bbps", "bbps_ab", "cc_bill_pay"];

    const disabledMap = new Map<string, string[]>();
    for (const ov of overrides) {
      const list = disabledMap.get(ov.userId) || [];
      list.push(ov.serviceKey);
      disabledMap.set(ov.userId, list);
    }

    if (isCutoffActive) {
      const explicitAllows = await prisma.userServiceOverride.findMany({
        where: { userId: { in: userIds }, isEnabled: true },
      }).catch(() => []);
      const userAllowedMap = new Map<string, Set<string>>();
      for (const al of explicitAllows) {
        if (!userAllowedMap.has(al.userId)) userAllowedMap.set(al.userId, new Set());
        userAllowedMap.get(al.userId)!.add(al.serviceKey);
      }

      for (const p of profiles) {
        const uRole = roleMap.get(p.userId);
        if (uRole === "admin") continue;

        const currentDisabled = new Set(disabledMap.get(p.userId) || []);
        const allowed = userAllowedMap.get(p.userId);

        for (const svc of nightBlockedServices) {
          if (!allowed?.has(svc)) {
            currentDisabled.add(svc);
          }
        }
        disabledMap.set(p.userId, Array.from(currentDisabled));
      }
    }

    const passMap = myRole?.role === "admin" ? getAllUserVisiblePasswords() : {};

    const result = profiles
      .filter(p => {
        const uRole = roleMap.get(p.userId);
        return uRole !== "admin" && !p.isMasterAdmin;
      })
      .map(p => ({
        ...p,
        role: roleMap.get(p.userId),
        walletBalance: walletMap.get(p.userId) ?? 0,
        qrWalletBalance: walletQrMap.get(p.userId) ?? 0,
        eWalletBalance: walletQrMap.get(p.userId) ?? 0,
        t1Balance: walletT1Map.get(p.userId) ?? 0,
        adminHoldBalance: adminHoldMap.get(p.userId) ?? 0,
        settlementType: settlementMap.get(p.userId) || "T0",
        disabledServices: disabledMap.get(p.userId) || [],
        email: emailMap.get(p.userId) || "",
        uid: uidMap.get(p.userId) || "PP0001",
        kycDocuments: kycDocMap.get(p.userId) || [],
        aadhaarImagePath: p.aadhaarImagePath || null,
        panImagePath: p.panImagePath || null,
        ...(myRole?.role === "admin" ? { password: passMap[p.userId] || null } : {}),
      }));

    res.json(result);
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/users/downline — list downline users for selects (wallet transfer / commissions)
router.get("/downline", requireAuth, async (req: AuthRequest, res) => {
  try {
    const [myProfile, myRole] = await Promise.all([
      prisma.profile.findUnique({ where: { userId: req.userId! } }),
      prisma.userRole.findFirst({ where: { userId: req.userId! } }),
    ]);
    if (!myProfile || !myRole) return res.status(404).json({ error: "Profile not found" });

    let profiles;
    if (myRole.role === "admin") {
      profiles = await prisma.profile.findMany({
        where: { status: "active", isMasterAdmin: false, userId: { not: req.userId! } },
        orderBy: { fullName: "asc" },
      });
    } else {
      profiles = await getRecursiveDownlineProfiles(myProfile.id);
    }

    const userIds = profiles.map((p) => p.userId);
    const [roles, allChronologicalProfiles] = await Promise.all([
      prisma.userRole.findMany({ where: { userId: { in: userIds } } }),
      prisma.profile.findMany({ select: { userId: true }, orderBy: { createdAt: "asc" } }),
    ]);
    const roleMap = new Map(roles.map((r) => [r.userId, r.role]));
    const uidMap = new Map<string, string>();
    allChronologicalProfiles.forEach((p, idx) => {
      uidMap.set(p.userId, `PP${String(idx + 1).padStart(4, "0")}`);
    });

    const result = profiles
      .filter((p) => {
        const uRole = roleMap.get(p.userId);
        return uRole !== "admin" && !p.isMasterAdmin;
      })
      .map((p) => ({
        user_id: p.userId,
        full_name: p.fullName,
        role: roleMap.get(p.userId) || "retailer",
        uid: uidMap.get(p.userId) || "PP0001",
      }))
      .sort((a, b) => String(a.full_name || "").localeCompare(String(b.full_name || ""), "en"));

    res.json(result);
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/users/profile — get my own profile
router.get("/profile", requireAuth, async (req: AuthRequest, res) => {
  try {
    const profile = await prisma.profile.findUnique({ where: { userId: req.userId! } });
    const role = await prisma.userRole.findFirst({ where: { userId: req.userId! } });
    const wallet = await prisma.wallet.findUnique({ where: { userId: req.userId! } });
    res.json({ ...profile, role: role?.role, walletBalance: wallet?.balance });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// PATCH /api/users/profile — update own profile
router.patch("/profile", requireAuth, async (req: AuthRequest, res) => {
  const {
    full_name,
    phone,
    business_name,
    bank_name,
    bank_account_number,
    bank_ifsc,
    bank_account_holder,
    aadhaar_image_path,
    pan_image_path,
  } = req.body;
  try {
    const profile = await prisma.profile.update({
      where: { userId: req.userId! },
      data: {
        fullName: full_name,
        phone,
        businessName: business_name,
        bankName: bank_name,
        bankAccountNumber: bank_account_number,
        bankIfsc: bank_ifsc,
        bankAccountHolder: bank_account_holder,
        ...(aadhaar_image_path !== undefined ? { aadhaarImagePath: aadhaar_image_path } : {}),
        ...(pan_image_path !== undefined ? { panImagePath: pan_image_path } : {}),
      },
    });
    res.json(profile);
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/users/services — get enabled services for me
router.get("/services", requireAuth, async (req: AuthRequest, res) => {
  try {
    const userId = req.userId!;

    // Super Distributor, Master Distributor, and Distributor should never see or consume services
    const userRole = await prisma.userRole.findFirst({ where: { userId } });
    const role = userRole?.role;
    if (role === "super_distributor" || role === "master_distributor" || role === "distributor") {
      return res.json([]);
    }

    await ensureServiceConfigSeed(prisma);

    // Get all enabled services globally
    const services = await prisma.serviceConfig.findMany({
      where: { isEnabled: true },
      orderBy: { serviceLabel: "asc" },
    });

    // For Admin, any globally enabled service in Service Management stays ON by default
    if (role === "admin") {
      return res.json(services);
    }

    // Get user-specific overrides
    const overrides = await prisma.userServiceOverride.findMany({
      where: { userId },
    });

    const disabledKeys = new Set(
      overrides.filter(o => !o.isEnabled).map(o => o.serviceKey)
    );

    const { hour, minute } = getIndianTime();
    const isNightHours = (hour === 22 && minute >= 30) || hour >= 23 || hour < 6;
    const cutoffConfig = await prisma.nightCutoffConfig.findUnique({ where: { key: "default" } }).catch(() => null);
    const isCutoffActive = isNightHours || Boolean(cutoffConfig?.isCutoffActive);

    const nightBlockedServices = new Set(["payout", "bbps", "bbps_ab", "cc_bill_pay", "ccbill"]);
    const explicitlyAllowedKeys = new Set(
      overrides.filter(o => o.isEnabled).map(o => o.serviceKey)
    );

    const filteredServices = services.filter(s => {
      if (disabledKeys.has(s.serviceKey)) return false;
      if (isCutoffActive && nightBlockedServices.has(s.serviceKey) && !explicitlyAllowedKeys.has(s.serviceKey)) {
        return false;
      }
      return true;
    });

    res.json(filteredServices);
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/users/:target_id/services — get services for a specific user (admin/parent only)
router.get("/:target_id/services", requireAuth, async (req: AuthRequest, res) => {
  const { target_id } = req.params;
  try {
    await ensureServiceConfigSeed(prisma);
    const [services, overrides] = await Promise.all([
      prisma.serviceConfig.findMany({ orderBy: { serviceLabel: "asc" } }),
      prisma.userServiceOverride.findMany({ where: { userId: target_id } }),
    ]);

    const overrideMap = new Set(overrides.filter(o => !o.isEnabled).map(o => o.serviceKey));
    const result = services.map(s => ({
      service_key: s.serviceKey,
      service_label: s.serviceLabel,
      is_enabled: s.isEnabled,
      user_disabled: overrideMap.has(s.serviceKey),
    }));

    res.json(result);
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/users/bulk-toggle-service — bulk enable or disable a service for all users
router.post("/bulk-toggle-service", requireAuth, async (req: AuthRequest, res) => {
  try {
    const callerId = req.userId!;
    const role = await prisma.userRole.findFirst({ where: { userId: callerId } });
    if (role?.role !== "admin") {
      return res.status(403).json({ error: "Only admin can toggle master service controls" });
    }

    const { service_key, is_enabled } = req.body;
    if (!service_key) {
      return res.status(400).json({ error: "service_key is required" });
    }

    await ensureServiceConfigSeed(prisma);

    // Note: Do NOT alter serviceConfig.isEnabled here.
    // serviceConfig is strictly controlled by Service Management.
    // Master service controls only manage user-level accessibility (userServiceOverride).

    if (is_enabled) {
      // If enabling for all users, remove any user-level overrides that disabled this service
      await prisma.userServiceOverride.deleteMany({
        where: { serviceKey: service_key },
      });

      // If Night Cutoff is active and admin explicitly enables for all, grant isEnabled: true overrides
      const { hour, minute } = getIndianTime();
      const isNightHours = (hour === 22 && minute >= 30) || hour >= 23 || hour < 6;
      const cutoffConfig = await prisma.nightCutoffConfig.findUnique({ where: { key: "default" } }).catch(() => null);
      if (isNightHours || Boolean(cutoffConfig?.isCutoffActive)) {
        const allProfiles = await prisma.profile.findMany({ select: { userId: true } });
        const allowedData = allProfiles.map((p) => ({
          userId: p.userId,
          serviceKey: service_key,
          isEnabled: true,
          disabledBy: callerId,
        }));
        await prisma.userServiceOverride.createMany({
          data: allowedData,
          skipDuplicates: true,
        });
      }
    } else {
      // If disabling for all users, add override for all non-admin user profiles
      const allProfiles = await prisma.profile.findMany({ select: { userId: true } });
      const overrideData = allProfiles.map((p) => ({
        userId: p.userId,
        serviceKey: service_key,
        isEnabled: false,
        disabledBy: callerId,
      }));

      await prisma.userServiceOverride.deleteMany({
        where: { serviceKey: service_key },
      });

      await prisma.userServiceOverride.createMany({
        data: overrideData,
        skipDuplicates: true,
      });
    }

    return res.json({
      success: true,
      message: `Service ${service_key} ${is_enabled ? "Enabled for All" : "Disabled for All"} successfully`,
    });
  } catch (e: any) {
    return res.status(500).json({ error: e.message });
  }
});

// POST /api/users/manage — handle various user management actions
router.post("/manage", requireAuth, async (req: AuthRequest, res) => {
  const { action, target_user_id, ...params } = req.body;
  const callerId = req.userId!;

  if (!action || !target_user_id) {
    return res.status(400).json({ error: "action and target_user_id required" });
  }

  try {
    const [callerRole, targetRole, callerProfile, targetProfile] = await Promise.all([
      prisma.userRole.findFirst({ where: { userId: callerId } }),
      prisma.userRole.findFirst({ where: { userId: target_user_id } }),
      prisma.profile.findUnique({ where: { userId: callerId } }),
      prisma.profile.findUnique({ where: { userId: target_user_id } }),
    ]);

    if (!callerRole || !targetRole || !callerProfile || !targetProfile) {
      return res.status(404).json({ error: "User or role not found" });
    }

    const ROLE_LEVEL: Record<string, number> = {
      admin: 1, super_distributor: 2, master_distributor: 3, distributor: 4, retailer: 5,
    };

    // Hierarchy Check for non-admins
    if (callerRole.role !== "admin") {
      const callerLevel = ROLE_LEVEL[callerRole.role as string] || 99;
      const targetLevel = ROLE_LEVEL[targetRole.role as string] || 99;

      if (callerLevel >= targetLevel) {
        return res.status(403).json({ error: "Cannot manage users at or above your level" });
      }

      // Recursive check: is callerId an ancestor of targetProfile.id?
      let currentParentId = targetProfile.parentId;
      let isAncestor = false;
      while (currentParentId) {
        if (currentParentId === callerProfile.id) {
          isAncestor = true;
          break;
        }
        const parent = await prisma.profile.findUnique({ where: { id: currentParentId }, select: { parentId: true } });
        currentParentId = parent?.parentId || null;
      }

      if (!isAncestor) {
        return res.status(403).json({ error: "Target user is not in your downline" });
      }
    }

    // --- Granular Permission Checks for Admins ---
    if (callerRole.role === "admin" && !callerProfile.isMasterAdmin) {
      const permMap: Record<string, string> = {
        edit_profile: "canEditUsers",
        change_role: "canChangeUserRoles",
        remap_parent: "canEditUsers",
        block: "canBlockUsers",
        unblock: "canBlockUsers",
        toggle_service: "canManageUserServices",
        update_documents: "canEditUsers", // or canViewUserDocs
        delete: "canDeleteUsers",
        reset_password: "canResetUserPasswords",
        impersonate: "canManageSecurity", // Impersonation is high security
      };

      const requiredPerm = permMap[action];
      if (requiredPerm) {
        const perms = await prisma.staffPermission.findUnique({ where: { userId: callerId } });
        if (!perms || !(perms as any)[requiredPerm]) {
          return res.status(403).json({ error: "Permission denied", requiredPermission: requiredPerm });
        }
      }
    }

    // Action handling
    switch (action) {
      case "edit_profile": {
        const {
          full_name,
          phone,
          business_name,
          email,
          aadhaar_number,
          pan_number,
          bank_name,
          bank_account_number,
          bank_ifsc,
          bank_account_holder,
        } = params;

        // 1. Email update validation & update in auth_users
        if (email !== undefined && email !== null) {
          const cleanEmail = String(email).trim().toLowerCase();
          if (cleanEmail) {
            // Only admin can change user email addresses
            if (callerRole.role !== "admin") {
              return res.status(403).json({ error: "Only administrators can modify user email addresses" });
            }

            // Check if email format is valid
            const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
            if (!emailRegex.test(cleanEmail)) {
              return res.status(400).json({ error: "Invalid email address format" });
            }

            // Check duplicate email
            const existingUser = await prisma.authUser.findFirst({
              where: {
                email: cleanEmail,
                userId: { not: target_user_id },
              },
            });
            if (existingUser) {
              return res.status(400).json({ error: "Email address is already in use by another account" });
            }

            await prisma.authUser.update({
              where: { userId: target_user_id },
              data: { email: cleanEmail },
            });
          }
        }

        // 2. Profile fields update
        const profileUpdate: any = {};
        if (full_name !== undefined) profileUpdate.fullName = String(full_name).trim();
        if (phone !== undefined) profileUpdate.phone = String(phone).trim();
        if (business_name !== undefined) profileUpdate.businessName = String(business_name).trim();
        if (aadhaar_number !== undefined) profileUpdate.aadhaarNumber = String(aadhaar_number).trim();
        if (pan_number !== undefined) profileUpdate.panNumber = String(pan_number).trim();
        if (bank_name !== undefined) profileUpdate.bankName = String(bank_name).trim();
        if (bank_account_number !== undefined) profileUpdate.bankAccountNumber = String(bank_account_number).trim();
        if (bank_ifsc !== undefined) profileUpdate.bankIfsc = String(bank_ifsc).trim();
        if (bank_account_holder !== undefined) profileUpdate.bankAccountHolder = String(bank_account_holder).trim();

        if (Object.keys(profileUpdate).length > 0) {
          await prisma.profile.update({
            where: { userId: target_user_id },
            data: profileUpdate,
          });
        }

        // 3. Admin password update
        const passwordToSet = params.new_password || params.password;
        if (passwordToSet) {
          if (callerRole.role !== "admin") {
            return res.status(403).json({ error: "Only administrators can update user passwords" });
          }
          const cleanPass = String(passwordToSet).trim();
          if (cleanPass.length < 6) {
            return res.status(400).json({ error: "Password must be at least 6 characters" });
          }
          const passwordHash = await bcrypt.hash(cleanPass, 10);
          await prisma.authUser.update({
            where: { userId: target_user_id },
            data: { passwordHash },
          });
          setUserVisiblePassword(target_user_id, cleanPass);
        }

        return res.json({ success: true, message: "User details updated successfully" });
      }

      case "change_role": {
        if (callerRole.role !== "admin") return res.status(403).json({ error: "Only admins can change roles" });
        const { new_role } = params;
        await prisma.userRole.updateMany({
          where: { userId: target_user_id },
          data: { role: new_role },
        });
        return res.json({ success: true, message: `Role changed to ${new_role}` });
      }

      case "remap_parent": {
        if (callerRole.role !== "admin") {
          return res.status(403).json({ error: "Only administrators can map or reassign user upline" });
        }

        const { new_parent_id } = params;

        // If mapping under Admin directly (root level)
        if (!new_parent_id || new_parent_id === "admin" || new_parent_id === "none" || new_parent_id === "root") {
          await prisma.profile.update({
            where: { userId: target_user_id },
            data: { parentId: null },
          });
          return res.json({
            success: true,
            message: `${targetProfile.fullName || "User"} successfully mapped directly under Admin (Root Level)`,
          });
        }

        // Target cannot be mapped under themselves
        if (new_parent_id === target_user_id || new_parent_id === targetProfile.id) {
          return res.status(400).json({ error: "User cannot be mapped under themselves" });
        }

        // Find the new parent profile
        const newParentRec = await prisma.profile.findFirst({
          where: {
            OR: [
              { id: new_parent_id },
              { userId: new_parent_id }
            ]
          }
        });

        if (!newParentRec) {
          return res.status(404).json({ error: "Selected upline user not found" });
        }

        // Prevent circular loop: new parent cannot be a downline descendant of target
        const targetDownline = await getRecursiveDownlineProfiles(targetProfile.id);
        if (targetDownline.some((p) => p.id === newParentRec.id || p.userId === newParentRec.userId)) {
          return res.status(400).json({
            error: "Cannot map user under their own downline descendant (circular hierarchy detected)",
          });
        }

        // Hierarchy rank check: new parent's role must be strictly higher in rank than target
        const newParentRole = await prisma.userRole.findFirst({ where: { userId: newParentRec.userId } });
        if (newParentRole) {
          const parentLevel = ROLE_LEVEL[newParentRole.role] || 99;
          const targetLevel = ROLE_LEVEL[targetRole.role] || 99;
          if (parentLevel >= targetLevel) {
            return res.status(400).json({
              error: `Invalid hierarchy: ${newParentRec.fullName} (${newParentRole.role}) cannot be parent of ${targetProfile.fullName} (${targetRole.role})`,
            });
          }
        }

        await prisma.profile.update({
          where: { userId: target_user_id },
          data: { parentId: newParentRec.id },
        });

        return res.json({
          success: true,
          message: `${targetProfile.fullName || "User"} successfully mapped under ${newParentRec.fullName || "new upline"}`,
        });
      }

      case "block": {
        await prisma.profile.update({
          where: { userId: target_user_id },
          data: { status: "blocked" },
        });
        return res.json({ success: true, message: "User status set to blocked" });
      }

      case "unblock": {
        await prisma.profile.update({
          where: { userId: target_user_id },
          data: { status: "active" },
        });
        return res.json({ success: true, message: "User status set to active" });
      }

      case "toggle_service": {
        const { service_key, is_enabled } = params;
        if (is_enabled) {
          // If enabling, save isEnabled: true so explicit allowance works even during night cutoff
          await prisma.userServiceOverride.upsert({
            where: { userId_serviceKey: { userId: target_user_id, serviceKey: service_key } },
            create: { userId: target_user_id, serviceKey: service_key, isEnabled: true, disabledBy: callerId },
            update: { isEnabled: true, disabledBy: callerId },
          });
        } else {
          await prisma.userServiceOverride.upsert({
            where: { userId_serviceKey: { userId: target_user_id, serviceKey: service_key } },
            create: { userId: target_user_id, serviceKey: service_key, isEnabled: false, disabledBy: callerId },
            update: { isEnabled: false, disabledBy: callerId },
          });
        }
        return res.json({ success: true, message: `Service ${service_key} toggled` });
      }

      case "update_documents": {
        const {
          aadhaar_image_path,
          pan_image_path,
          aadhaar_back_image_path,
          passbook_image_path,
        } = params;

        // Update profile photo paths
        await prisma.profile.update({
          where: { userId: target_user_id },
          data: {
            ...(aadhaar_image_path !== undefined ? { aadhaarImagePath: aadhaar_image_path } : {}),
            ...(pan_image_path !== undefined ? { panImagePath: pan_image_path } : {}),
          },
        });

        // Insert / Upsert into kyc_documents table
        const docs = [
          { type: "aadhaar_front", path: aadhaar_image_path, name: "Aadhaar Front Card" },
          { type: "aadhaar_back", path: aadhaar_back_image_path, name: "Aadhaar Back Card" },
          { type: "pan_card", path: pan_image_path, name: "PAN Card Document" },
          { type: "bank_passbook", path: passbook_image_path, name: "Bank Passbook / Cheque" },
        ];

        for (const d of docs) {
          if (d.path) {
            await prisma.kycDocument.create({
              data: {
                userId: target_user_id,
                docType: d.type,
                filePath: d.path,
                fileName: d.name,
                status: "pending",
              },
            });
          }
        }

        return res.json({ success: true, message: "All KYC documents and profile paths updated successfully" });
      }

      case "delete": {
        if (callerRole.role !== "admin") return res.status(403).json({ error: "Only admins can delete users" });

        const targetWallet = await prisma.wallet.findUnique({ where: { userId: target_user_id } });
        if (targetWallet && Number(targetWallet.balance) > 0) {
          return res.status(400).json({ error: "Cannot delete user with non-zero wallet balance" });
        }

        await prisma.$transaction(async (tx) => {
          // 1. Service overrides
          await tx.userServiceOverride.deleteMany({ where: { userId: target_user_id } });
          // 2. Roles
          await tx.userRole.deleteMany({ where: { userId: target_user_id } });
          // 3. Wallet
          await tx.wallet.deleteMany({ where: { userId: target_user_id } });
          // 4. Profile
          await tx.profile.deleteMany({ where: { userId: target_user_id } });
          // 5. AuthUser
          await tx.authUser.deleteMany({ where: { userId: target_user_id } });
        });

        return res.json({ success: true, message: "User deleted successfully" });
      }

      case "impersonate": {
        if (callerRole.role !== "admin") return res.status(403).json({ error: "Only admins can impersonate" });
        const targetProf = await prisma.profile.findUnique({ where: { userId: target_user_id } });
        if (targetProf?.isMasterAdmin) {
          return res.status(403).json({ error: "Security restriction: Master Admin accounts cannot be impersonated" });
        }
        const secret = process.env.BACKEND_JWT_SECRET || "dev_backend_secret_change_me";
        const jti = `${Date.now()}_${Math.random().toString(36).slice(2, 12)}`;
        const code = jwt.sign({ sub: target_user_id, typ: "impersonate_code", jti }, secret, { expiresIn: "60s" });
        return res.json({
          success: true,
          message: "Impersonation code ready",
          code,
          user_id: target_user_id,
        });
      }

      case "reset_password": {
        if (callerRole.role !== "admin") return res.status(403).json({ error: "Only admins can reset passwords" });
        const targetProf = await prisma.profile.findUnique({ where: { userId: target_user_id } });
        if (targetProf?.isMasterAdmin) {
          const callerProf = await prisma.profile.findUnique({ where: { userId: req.userId! } });
          if (!callerProf?.isMasterAdmin) {
            return res.status(403).json({ error: "Security restriction: Master Admin passwords cannot be modified by standard admins" });
          }
        }
        const newPassword = String(params.new_password || "");
        if (newPassword.length < 6) return res.status(400).json({ error: "Password must be at least 6 characters" });
        const passwordHash = await bcrypt.hash(newPassword, 10);
        await prisma.authUser.update({
          where: { userId: target_user_id },
          data: { passwordHash },
        });
        setUserVisiblePassword(target_user_id, newPassword);
        return res.json({ success: true, message: "Password reset successful" });
      }

      default:
        return res.status(400).json({ error: `Unknown action: ${action}` });
    }
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

const usedImpersonateCodes = new Set<string>();

// POST /api/users/impersonate-exchange — exchange short-lived one-time code for access token
router.post("/impersonate-exchange", async (req, res) => {
  try {
    const code = String(req.body?.code || "").trim();
    if (!code) return res.status(400).json({ error: "Missing impersonation code" });
    const secret = process.env.BACKEND_JWT_SECRET || "dev_backend_secret_change_me";
    const decoded = jwt.verify(code, secret) as { sub?: string; typ?: string; jti?: string };
    if (decoded.typ !== "impersonate_code" || !decoded.sub || !decoded.jti) {
      return res.status(400).json({ error: "Invalid impersonation code" });
    }
    if (usedImpersonateCodes.has(decoded.jti)) {
      return res.status(400).json({ error: "Impersonation code already used" });
    }
    usedImpersonateCodes.add(decoded.jti);
    if (usedImpersonateCodes.size > 1000) {
      const first = usedImpersonateCodes.values().next().value;
      if (first) usedImpersonateCodes.delete(first);
    }
    const accessToken = jwt.sign({ sub: decoded.sub, typ: "access" }, secret, { expiresIn: "2h" });
    const targetAuth = await prisma.authUser.findUnique({ where: { userId: decoded.sub } });
    return res.json({
      success: true,
      access_token: accessToken,
      user_id: decoded.sub,
      email: targetAuth?.email || "",
    });
  } catch {
    return res.status(401).json({ error: "Impersonation code expired or invalid" });
  }
});

// POST /api/users — creation of a new user
router.post("/", requireAuth, requirePermission("canCreateUsers"), async (req: AuthRequest, res) => {
  const { email, password, full_name, role, parent_id, ...extra } = req.body;
  try {
    const callerRole = await prisma.userRole.findFirst({ where: { userId: req.userId! } });
    if (!callerRole) return res.status(403).json({ error: "Forbidden" });

    if (!email || !password || password.length < 6) {
      return res.status(400).json({ error: "Valid email and password are required" });
    }

    const existing = await prisma.authUser.findUnique({ where: { email: String(email).toLowerCase() } });
    if (existing) return res.status(409).json({ error: "Email already exists" });

    const tempId = randomUUID();
    const passwordHash = await bcrypt.hash(String(password), 10);

    const result = await prisma.$transaction(async (tx) => {
      await tx.authUser.create({
        data: {
          userId: tempId,
          email: String(email).toLowerCase(),
          passwordHash,
          isActive: true,
        },
      });
      let resolvedParentId: string | null = null;
      if (parent_id && parent_id !== "admin" && parent_id !== "none") {
        const parentRec = await tx.profile.findFirst({
          where: {
            OR: [
              { id: parent_id },
              { userId: parent_id }
            ]
          }
        });
        resolvedParentId = parentRec ? parentRec.id : null;
      }

      if (!resolvedParentId && callerRole.role !== "admin") {
        const myProfile = await tx.profile.findUnique({ where: { userId: req.userId! } });
        if (myProfile) {
          resolvedParentId = myProfile.id;
        }
      }

      const profile = await tx.profile.create({
        data: {
          userId: tempId,
          fullName: full_name,
          phone: extra.phone,
          businessName: extra.business_name,
          parentId: resolvedParentId,
          status: "active",
          kycStatus: "pending",
          aadhaarNumber: extra.aadhaar_number,
          panNumber: extra.pan_number,
          bankName: extra.bank_name,
          bankAccountNumber: extra.bank_account_number,
          bankIfsc: extra.bank_ifsc,
          bankAccountHolder: extra.bank_account_holder,
          aadhaarImagePath: extra.aadhaar_image_path,
          panImagePath: extra.pan_image_path,
        },
      });
      await tx.userRole.create({
        data: { userId: tempId, role: role || "retailer" },
      });
      await tx.wallet.create({
        data: { userId: tempId, balance: 100, eWalletBalance: 0 },
      });
      await tx.walletTransaction.create({
        data: {
          toUserId: tempId,
          amount: 100,
          type: "kyc_incentive_credit",
          description: "₹100 credited for KYC verification",
          toBalanceAfter: 100,
          createdBy: req.userId!,
          reference: `KYC_CREDIT_${Date.now()}_${tempId.slice(0, 6)}`,
        },
      });
      await tx.notification.create({
        data: {
          userId: tempId,
          title: "KYC Amount Credited (₹100) 🎁",
          message: "₹100 credited for KYC verification. You can use this amount immediately.",
          type: "kyc_bonus",
        },
      });
      return profile;
    });

    if (password) {
      setUserVisiblePassword(tempId, String(password));
    }

    res.json({ success: true, user: { id: tempId }, profile: result });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/users/:target_id/password — Admin only live user password retrieval
router.get("/:target_id/password", requireAuth, async (req: AuthRequest, res) => {
  try {
    const callerId = req.userId!;
    const callerRole = await prisma.userRole.findFirst({ where: { userId: callerId } });
    if (callerRole?.role !== "admin") {
      return res.status(403).json({ error: "Only administrators can view user passwords." });
    }

    const { target_id } = req.params;
    const pwd = getUserVisiblePassword(target_id);
    return res.json({ success: true, password: pwd });
  } catch (e: any) {
    return res.status(500).json({ error: e.message });
  }
});

// ─── ADMIN WALLET HOLD & UNHOLD ──────────────────────────────────────────────

// GET /api/users/:target_id/wallet-holds — list active & past admin holds for a user
router.get("/:target_id/wallet-holds", requireAuth, async (req: AuthRequest, res) => {
  try {
    const callerId = req.userId!;
    const callerRole = await prisma.userRole.findFirst({ where: { userId: callerId } });
    if (callerRole?.role !== "admin") {
      return res.status(403).json({ error: "Only administrators can view admin wallet holds." });
    }

    const { target_id } = req.params;
    const [wallet, holds, targetProfile] = await Promise.all([
      prisma.wallet.findUnique({ where: { userId: target_id } }),
      prisma.settlementHold.findMany({
        where: {
          userId: target_id,
          reason: { startsWith: "ADMIN_WALLET_HOLD" },
        },
        orderBy: { createdAt: "desc" },
      }),
      prisma.profile.findUnique({ where: { userId: target_id } }),
    ]);

    if (!wallet) return res.status(404).json({ error: "Target user wallet not found." });

    const activeHolds = holds.filter((h) => h.status === "active");
    const pastHolds = holds.filter((h) => h.status !== "active");
    const totalHeld = activeHolds.reduce((sum, h) => sum + Number(h.amount), 0);

    return res.json({
      success: true,
      targetUserId: target_id,
      merchantName: targetProfile?.fullName || "User",
      availableBalance: Number(wallet.balance),
      totalHeld: Math.round(totalHeld * 100) / 100,
      activeHolds,
      pastHolds,
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// POST /api/users/wallet-hold — hold funds from user's usable Main Wallet
router.post("/wallet-hold", requireAuth, async (req: AuthRequest, res) => {
  try {
    const callerId = req.userId!;
    const callerRole = await prisma.userRole.findFirst({ where: { userId: callerId } });
    if (callerRole?.role !== "admin") {
      return res.status(403).json({ error: "Only administrators can place wallet holds." });
    }

    const { target_user_id, amount, reason, wallet_type, walletType } = req.body;
    const isQrWallet = String(wallet_type || walletType || "main").toLowerCase().trim() === "qr";
    const walletLabel = isQrWallet ? "QR Wallet" : "Main Wallet";
    const holdAmount = Math.round(Number(amount) * 100) / 100;
    const holdReason = String(reason || "").trim();

    if (!target_user_id || !holdAmount || holdAmount <= 0) {
      return res.status(400).json({ error: "Valid target user ID and hold amount (> 0) are required." });
    }
    if (!holdReason) {
      return res.status(400).json({ error: "Reason for holding wallet funds is required." });
    }

    const targetWallet = await prisma.wallet.findUnique({ where: { userId: target_user_id } });
    if (!targetWallet) return res.status(404).json({ error: "Target user wallet not found." });

    const curBal = isQrWallet ? Number((targetWallet as any).eWalletBalance || 0) : Number(targetWallet.balance);
    if (holdAmount > curBal) {
      return res.status(400).json({
        error: `Cannot hold ₹${holdAmount.toLocaleString("en-IN", { minimumFractionDigits: 2 })}. User's available ${walletLabel} balance is ₹${curBal.toLocaleString("en-IN", { minimumFractionDigits: 2 })}.`,
      });
    }

    const newBalance = Math.round((curBal - holdAmount) * 100) / 100;
    const holdRef = `ADM_HOLD_${Date.now()}_${target_user_id.slice(0, 6)}`;
    const holdReasonFull = isQrWallet
      ? `ADMIN_QR_WALLET_HOLD: ${holdReason}`
      : `ADMIN_WALLET_HOLD: ${holdReason}`;

    const walletUpdateData: any = isQrWallet ? { eWalletBalance: newBalance } : { balance: newBalance };

    const [hold, updatedWallet] = await prisma.$transaction([
      // 1. Create active settlement hold record
      prisma.settlementHold.create({
        data: {
          userId: target_user_id,
          amount: holdAmount,
          reason: holdReasonFull,
          status: "active",
          placedBy: callerId,
        },
      }),
      // 2. Deduct hold amount from usable balance
      prisma.wallet.update({
        where: { userId: target_user_id },
        data: walletUpdateData,
      }),
      // 3. Create wallet ledger entry for audit transparency
      prisma.walletTransaction.create({
        data: {
          toUserId: target_user_id,
          amount: -holdAmount,
          type: isQrWallet ? "admin_qr_wallet_hold" : "admin_wallet_hold",
          description: `Admin ${walletLabel} Hold: ₹${holdAmount.toLocaleString("en-IN", { minimumFractionDigits: 2 })} held by Admin. Reason: ${holdReason}`,
          toBalanceAfter: newBalance,
          createdBy: callerId,
          reference: holdRef,
        },
      }),
      // 4. Notify user about the hold
      prisma.notification.create({
        data: {
          userId: target_user_id,
          title: `${walletLabel} Amount Placed on Hold 🔒`,
          message: `₹${holdAmount.toLocaleString("en-IN", { minimumFractionDigits: 2 })} from your ${walletLabel} has been placed on hold by Admin. Reason: ${holdReason}. Available Balance: ₹${newBalance.toLocaleString("en-IN", { minimumFractionDigits: 2 })}.`,
          type: "warning",
        },
      }),
      // 5. Audit log
      prisma.settlementAuditLog.create({
        data: {
          userId: target_user_id,
          actionBy: callerId,
          action: "HOLD_PLACED",
          details: JSON.stringify({
            amount: holdAmount,
            reason: holdReason,
            walletType: isQrWallet ? "qr" : "main",
            usableBalanceAfter: newBalance,
            type: isQrWallet ? "ADMIN_QR_WALLET_HOLD" : "ADMIN_WALLET_HOLD",
          }),
        },
      }),
    ]);

    // Recalculate total active admin hold for user
    const totalAdminHolds = await prisma.settlementHold.aggregate({
      where: {
        userId: target_user_id,
        status: "active",
        reason: { startsWith: "ADMIN_WALLET_HOLD" },
      },
      _sum: { amount: true },
    });

    const totalHeld = Math.round(Number(totalAdminHolds._sum.amount || 0) * 100) / 100;

    return res.json({
      success: true,
      message: `₹${holdAmount.toLocaleString("en-IN", { minimumFractionDigits: 2 })} successfully held from Main Wallet.`,
      newBalance,
      adminHoldBalance: totalHeld,
      hold,
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// POST /api/users/wallet-unhold — release held funds back to user's usable Main Wallet
router.post("/wallet-unhold", requireAuth, async (req: AuthRequest, res) => {
  try {
    const callerId = req.userId!;
    const callerRole = await prisma.userRole.findFirst({ where: { userId: callerId } });
    if (callerRole?.role !== "admin") {
      return res.status(403).json({ error: "Only administrators can release wallet holds." });
    }

    const { target_user_id, hold_id, amount, reason } = req.body;
    const unholdReason = String(reason || "").trim() || "Released to usable balance by Admin";

    if (!target_user_id) {
      return res.status(400).json({ error: "Target user ID is required." });
    }

    const targetWallet = await prisma.wallet.findUnique({ where: { userId: target_user_id } });
    if (!targetWallet) return res.status(404).json({ error: "Target user wallet not found." });

    let unholdAmount = 0;
    const now = new Date();

    if (hold_id) {
      // 1. Release specific hold by hold_id
      const hold = await prisma.settlementHold.findUnique({ where: { id: hold_id } });
      if (!hold || hold.userId !== target_user_id) {
        return res.status(404).json({ error: "Settlement hold record not found for this user." });
      }
      if (hold.status === "released") {
        return res.status(400).json({ error: "This hold has already been released." });
      }

      unholdAmount = Math.round(Number(hold.amount) * 100) / 100;
      const isQrHold = String(hold.reason || "").startsWith("ADMIN_QR_WALLET_HOLD");
      const walletLabel = isQrHold ? "QR Wallet" : "Main Wallet";
      const curBal = isQrHold ? Number((targetWallet as any).eWalletBalance || 0) : Number(targetWallet.balance);
      const newBalance = Math.round((curBal + unholdAmount) * 100) / 100;
      const walletUpdateData: any = isQrHold ? { eWalletBalance: newBalance } : { balance: newBalance };

      await prisma.$transaction([
        prisma.settlementHold.update({
          where: { id: hold_id },
          data: {
            status: "released",
            releasedBy: callerId,
            releasedAt: now,
          },
        }),
        prisma.wallet.update({
          where: { userId: target_user_id },
          data: walletUpdateData,
        }),
        prisma.walletTransaction.create({
          data: {
            toUserId: target_user_id,
            amount: unholdAmount,
            type: isQrHold ? "admin_qr_wallet_unhold" : "admin_wallet_unhold",
            description: `Admin ${walletLabel} Unhold: ₹${unholdAmount.toLocaleString("en-IN", { minimumFractionDigits: 2 })} released back to ${walletLabel}. Reason: ${unholdReason}`,
            toBalanceAfter: newBalance,
            createdBy: callerId,
            reference: hold.id,
          },
        }),
        prisma.notification.create({
          data: {
            userId: target_user_id,
            title: `${walletLabel} Hold Released 🔓`,
            message: `₹${unholdAmount.toLocaleString("en-IN", { minimumFractionDigits: 2 })} has been released back to your ${walletLabel}. Available Balance: ₹${newBalance.toLocaleString("en-IN", { minimumFractionDigits: 2 })}.`,
            type: "info",
          },
        }),
        prisma.settlementAuditLog.create({
          data: {
            userId: target_user_id,
            actionBy: callerId,
            action: "HOLD_RELEASED",
            details: JSON.stringify({
              holdId: hold.id,
              amount: unholdAmount,
              walletType: isQrHold ? "qr" : "main",
              reason: unholdReason,
              usableBalanceAfter: newBalance,
              type: isQrHold ? "ADMIN_QR_WALLET_UNHOLD" : "ADMIN_WALLET_UNHOLD",
            }),
          },
        }),
      ]);
    } else if (amount && Number(amount) > 0) {
      // 2. Custom partial or full amount unhold across active admin holds
      const reqUnholdAmt = Math.round(Number(amount) * 100) / 100;
      const activeAdminHolds = await prisma.settlementHold.findMany({
        where: {
          userId: target_user_id,
          status: "active",
          reason: { startsWith: "ADMIN_WALLET_HOLD" },
        },
        orderBy: { createdAt: "asc" },
      });

      const totalActiveHeld = activeAdminHolds.reduce((acc, h) => acc + Number(h.amount), 0);
      if (totalActiveHeld <= 0) {
        return res.status(400).json({ error: "User has no active admin wallet holds to unhold." });
      }
      if (reqUnholdAmt > totalActiveHeld) {
        return res.status(400).json({
          error: `Cannot unhold ₹${reqUnholdAmt.toLocaleString("en-IN")}. Total active admin hold is ₹${totalActiveHeld.toLocaleString("en-IN")}.`,
        });
      }

      unholdAmount = reqUnholdAmt;
      let remainingToUnhold = reqUnholdAmt;
      const holdsToClose: string[] = [];

      for (const h of activeAdminHolds) {
        const hAmt = Number(h.amount);
        if (remainingToUnhold >= hAmt) {
          holdsToClose.push(h.id);
          remainingToUnhold = Math.round((remainingToUnhold - hAmt) * 100) / 100;
        } else if (remainingToUnhold > 0) {
          // Partial hold split
          const newRemainder = Math.round((hAmt - remainingToUnhold) * 100) / 100;
          await prisma.settlementHold.update({
            where: { id: h.id },
            data: { amount: newRemainder },
          });
          remainingToUnhold = 0;
          break;
        }
      }

      if (holdsToClose.length > 0) {
        await prisma.settlementHold.updateMany({
          where: { id: { in: holdsToClose } },
          data: {
            status: "released",
            releasedBy: callerId,
            releasedAt: now,
          },
        });
      }

      const curBal = Number(targetWallet.balance);
      const newBalance = Math.round((curBal + unholdAmount) * 100) / 100;

      await prisma.$transaction([
        prisma.wallet.update({
          where: { userId: target_user_id },
          data: { balance: newBalance },
        }),
        prisma.walletTransaction.create({
          data: {
            toUserId: target_user_id,
            amount: unholdAmount,
            type: "admin_wallet_unhold",
            description: `Admin Wallet Unhold: ₹${unholdAmount.toLocaleString("en-IN", { minimumFractionDigits: 2 })} released back to Main Wallet. Reason: ${unholdReason}`,
            toBalanceAfter: newBalance,
            createdBy: callerId,
            reference: `UNHOLD_${Date.now()}`,
          },
        }),
        prisma.notification.create({
          data: {
            userId: target_user_id,
            title: "Wallet Hold Released 🔓",
            message: `₹${unholdAmount.toLocaleString("en-IN", { minimumFractionDigits: 2 })} has been released back to your Main Wallet. Available Balance: ₹${newBalance.toLocaleString("en-IN", { minimumFractionDigits: 2 })}.`,
            type: "info",
          },
        }),
        prisma.settlementAuditLog.create({
          data: {
            userId: target_user_id,
            actionBy: callerId,
            action: "HOLD_RELEASED",
            details: JSON.stringify({
              amount: unholdAmount,
              reason: unholdReason,
              usableBalanceAfter: newBalance,
              type: "ADMIN_WALLET_UNHOLD",
            }),
          },
        }),
      ]);
    } else {
      return res.status(400).json({ error: "Either hold_id or a valid amount (> 0) to unhold must be provided." });
    }

    // Recalculate remaining active admin holds
    const totalRemainingHolds = await prisma.settlementHold.aggregate({
      where: {
        userId: target_user_id,
        status: "active",
        reason: { startsWith: "ADMIN_WALLET_HOLD" },
      },
      _sum: { amount: true },
    });

    const curWallet = await prisma.wallet.findUnique({ where: { userId: target_user_id } });
    const remainingHeld = Math.round(Number(totalRemainingHolds._sum.amount || 0) * 100) / 100;

    return res.json({
      success: true,
      message: `₹${unholdAmount.toLocaleString("en-IN", { minimumFractionDigits: 2 })} successfully released back to Main Wallet.`,
      newBalance: Number(curWallet?.balance || 0),
      adminHoldBalance: remainingHeld,
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

export default router;
