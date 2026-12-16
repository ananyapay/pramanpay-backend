import { Router, Response, NextFunction } from "express";
import { prisma } from "../index";
import { requireAuth, AuthRequest } from "../middleware/auth";
import { requirePermission } from "../middleware/permissions";

const router = Router();

type InventoryCategory = "QR" | "POS" | "SOUNDBOX";

const CATEGORY_MAP: Record<string, { dbCategory: InventoryCategory; permField: string; displayName: string }> = {
  qr: { dbCategory: "QR", permField: "canManageQrInventory", displayName: "UPI QR" },
  pos: { dbCategory: "POS", permField: "canManagePosInventory", displayName: "POS Machine" },
  soundbox: { dbCategory: "SOUNDBOX", permField: "canManageSoundboxInventory", displayName: "SoundBox Device" },
};

function resolveCategory(raw: unknown) {
  const key = String(raw || "").trim().toLowerCase();
  return CATEGORY_MAP[key] || null;
}

// Middleware to enforce Admin role
async function requireAdmin(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const roleRow = await prisma.userRole.findFirst({ where: { userId: req.userId! } });
    if (roleRow?.role !== "admin") {
      return res.status(403).json({ success: false, message: "Admin privileges required" });
    }
    next();
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message });
  }
}

function requireCategoryPermission(getRawCategory: (req: AuthRequest) => unknown) {
  return (req: AuthRequest, res: Response, next: NextFunction) => {
    const resolved = resolveCategory(getRawCategory(req));
    if (!resolved) {
      return res.status(400).json({ success: false, message: "Invalid inventory category" });
    }
    return requirePermission(resolved.permField)(req, res, next);
  };
}

async function ensureCompaniesRegistered(category: InventoryCategory, names: Array<string | null | undefined>, createdBy: string) {
  const cleanNames = Array.from(
    new Set(
      names
        .map((n) => String(n || "").trim())
        .filter((n) => n.length > 0)
    )
  );
  if (cleanNames.length === 0) return;

  await prisma.inventoryCompany.createMany({
    data: cleanNames.map((name) => ({ category, name, createdBy })),
    skipDuplicates: true,
  });
}

async function enrichWithAssignedUsers<T extends { assignedUserId: string | null }>(items: T[]) {
  const assignedUserIds = Array.from(
    new Set(items.map((i) => i.assignedUserId).filter(Boolean) as string[])
  );

  const profiles =
    assignedUserIds.length > 0
      ? await prisma.profile.findMany({
          where: { userId: { in: assignedUserIds } },
          select: {
            userId: true,
            fullName: true,
            phone: true,
            businessName: true,
          },
        })
      : [];

  const profileMap = new Map(profiles.map((p) => [p.userId, p]));
  return items.map((item) => ({
    ...item,
    assignedUser: item.assignedUserId ? profileMap.get(item.assignedUserId) || null : null,
  }));
}

async function enrichQrItemsWithAssignedUsers(
  items: Array<any & { assignments?: Array<{ userId: string; assignedAt: Date }> }>
) {
  const allUserIds = new Set<string>();
  for (const item of items) {
    if (item.assignedUserId) allUserIds.add(item.assignedUserId);
    for (const a of item.assignments || []) {
      allUserIds.add(a.userId);
    }
  }

  const userIdList = Array.from(allUserIds);
  const profiles =
    userIdList.length > 0
      ? await prisma.profile.findMany({
          where: { userId: { in: userIdList } },
          select: {
            userId: true,
            fullName: true,
            phone: true,
            businessName: true,
          },
        })
      : [];

  const profileMap = new Map(profiles.map((p) => [p.userId, p]));

  return items.map((item) => {
    const mergedMap = new Map<string, { userId: string; fullName: string; phone: string | null; businessName: string | null; assignedAt: Date | string | null }>();
    for (const a of item.assignments || []) {
      const p = profileMap.get(a.userId);
      if (p) {
        mergedMap.set(a.userId, { ...p, assignedAt: a.assignedAt });
      }
    }
    if (item.assignedUserId && !mergedMap.has(item.assignedUserId)) {
      const p = profileMap.get(item.assignedUserId);
      if (p) {
        mergedMap.set(item.assignedUserId, { ...p, assignedAt: item.assignedAt });
      }
    }

    const assignedUsers = Array.from(mergedMap.values());
    return {
      ...item,
      assignedUsers,
      assignedUser: assignedUsers[0] || null,
    };
  });
}

async function buildCompanyBreakdown(
  category: InventoryCategory,
  allItems: Array<{ companyName: string | null; isActive: boolean; status: string }>
) {
  const savedCompanies = await prisma.inventoryCompany.findMany({
    where: { category },
    orderBy: { name: "asc" },
  });

  const statsMap = new Map<
    string,
    { id: string | null; name: string; total: number; active: number; inactive: number; assigned: number; available: number }
  >();

  for (const c of savedCompanies) {
    statsMap.set(c.name.toLowerCase(), {
      id: c.id,
      name: c.name,
      total: 0,
      active: 0,
      inactive: 0,
      assigned: 0,
      available: 0,
    });
  }

  for (const item of allItems) {
    const rawName = String(item.companyName || "").trim();
    if (!rawName) continue;
    const key = rawName.toLowerCase();
    if (!statsMap.has(key)) {
      statsMap.set(key, {
        id: null,
        name: rawName,
        total: 0,
        active: 0,
        inactive: 0,
        assigned: 0,
        available: 0,
      });
    }
    const entry = statsMap.get(key)!;
    entry.total += 1;
    if (item.isActive) entry.active += 1;
    else entry.inactive += 1;
    if (item.status === "assigned") entry.assigned += 1;
    else entry.available += 1;
  }

  return Array.from(statsMap.values()).sort((a, b) => a.name.localeCompare(b.name));
}

function buildStatusWhere(statusRaw: string | undefined, companyRaw: string | undefined) {
  const where: any = {};
  const status = statusRaw ? statusRaw.trim().toLowerCase() : undefined;
  const company = companyRaw ? companyRaw.trim() : undefined;

  if (status && status !== "all") {
    if (status === "active") where.isActive = true;
    else if (status === "inactive") where.isActive = false;
    else if (status === "available" || status === "assigned") where.status = status;
  }

  if (company && company !== "all") {
    where.companyName = { equals: company, mode: "insensitive" };
  }

  return where;
}

function computeStockStats(
  allItems: Array<{ isActive: boolean; status: string }>,
  companiesCount: number
) {
  let active = 0;
  let inactive = 0;
  let assigned = 0;
  let available = 0;

  for (const item of allItems) {
    if (item.isActive) active += 1;
    else inactive += 1;
    if (item.status === "assigned") assigned += 1;
    else available += 1;
  }

  return {
    total: allItems.length,
    active,
    inactive,
    assigned,
    available,
    companiesCount,
  };
}

// ─── MY ASSIGNED INVENTORY (/api/inventory/my — Any Authenticated User) ──────
router.get("/my", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId!;

    const [qrs, posMachines, soundboxes] = await Promise.all([
      prisma.qrInventory.findMany({
        where: {
          isActive: true,
          OR: [
            { assignedUserId: userId, status: "assigned" },
            { assignments: { some: { userId } } },
          ],
        },
        include: {
          assignments: {
            where: { userId },
            select: { assignedAt: true },
          },
        },
        orderBy: { createdAt: "desc" },
      }),
      prisma.deviceInventory.findMany({
        where: {
          category: "POS",
          isActive: true,
          assignedUserId: userId,
          status: "assigned",
        },
        orderBy: { assignedAt: "desc" },
      }),
      prisma.deviceInventory.findMany({
        where: {
          category: "SOUNDBOX",
          isActive: true,
          assignedUserId: userId,
          status: "assigned",
        },
        orderBy: { assignedAt: "desc" },
      }),
    ]);

    const normalizedQrs = qrs.map((q) => ({
      id: q.id,
      qrId: q.qrId,
      label: q.label,
      vpa: q.vpa,
      companyName: q.companyName,
      imageUrl: q.imageUrl,
      assignedAt: q.assignments?.[0]?.assignedAt || q.assignedAt || q.createdAt,
      isActive: q.isActive,
    }));

    res.json({
      success: true,
      qrs: normalizedQrs,
      posMachines,
      soundboxes,
    });
  } catch (err: any) {
    console.error("[Inventory My Assets Error]", err);
    res.status(500).json({ success: false, message: err.message });
  }
});

// ─── COMPANY NAMES MANAGEMENT (/api/inventory/companies) ──────────────────────

router.get(
  "/companies",
  requireAuth,
  requireAdmin,
  requireCategoryPermission((req) => req.query.category),
  async (req: AuthRequest, res: Response) => {
    try {
      const resolved = resolveCategory(req.query.category)!;
      const items =
        resolved.dbCategory === "QR"
          ? await prisma.qrInventory.findMany({ select: { companyName: true, isActive: true, status: true } })
          : await prisma.deviceInventory.findMany({
              where: { category: resolved.dbCategory },
              select: { companyName: true, isActive: true, status: true },
            });

      const companies = await buildCompanyBreakdown(resolved.dbCategory, items);
      res.json({ success: true, companies });
    } catch (err: any) {
      res.status(500).json({ success: false, message: err.message });
    }
  }
);

router.post(
  "/companies",
  requireAuth,
  requireAdmin,
  requireCategoryPermission((req) => req.body.category),
  async (req: AuthRequest, res: Response) => {
    try {
      const resolved = resolveCategory(req.body.category)!;
      const cleanName = String(req.body.name || "").trim();
      if (!cleanName) {
        return res.status(400).json({ success: false, message: "Company name is required" });
      }

      const existing = await prisma.inventoryCompany.findFirst({
        where: { category: resolved.dbCategory, name: { equals: cleanName, mode: "insensitive" } },
      });
      if (existing) {
        return res.status(409).json({ success: false, message: `Company '${existing.name}' already exists` });
      }

      const created = await prisma.inventoryCompany.create({
        data: {
          category: resolved.dbCategory,
          name: cleanName,
          createdBy: req.userId!,
        },
      });

      res.status(201).json({ success: true, message: "Company added successfully", company: created });
    } catch (err: any) {
      res.status(500).json({ success: false, message: err.message });
    }
  }
);

router.delete("/companies/:id", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const id = String(req.params.id);
    const company = await prisma.inventoryCompany.findUnique({ where: { id } });
    if (!company) {
      return res.status(404).json({ success: false, message: "Company not found" });
    }

    const resolved = resolveCategory(company.category);
    if (!resolved) {
      return res.status(400).json({ success: false, message: "Invalid company category" });
    }

    return requirePermission(resolved.permField)(req, res, async () => {
      await prisma.inventoryCompany.delete({ where: { id } });
      res.json({ success: true, message: `Company '${company.name}' deleted` });
    });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ─── QR INVENTORY (/api/inventory/qr*) ────────────────────────────────────────

router.get("/qr", requireAuth, requireAdmin, requirePermission("canManageQrInventory"), async (req: AuthRequest, res: Response) => {
  try {
    const status = req.query.status ? String(req.query.status) : undefined;
    const company = req.query.company ? String(req.query.company) : undefined;
    const search = req.query.search ? String(req.query.search).trim() : undefined;

    const where: any = buildStatusWhere(status, company);
    if (search) {
      where.OR = [
        { qrId: { contains: search, mode: "insensitive" } },
        { label: { contains: search, mode: "insensitive" } },
        { vpa: { contains: search, mode: "insensitive" } },
        { companyName: { contains: search, mode: "insensitive" } },
      ];
    }

    const [items, allItems] = await Promise.all([
      prisma.qrInventory.findMany({
        where,
        include: { assignments: { orderBy: { assignedAt: "asc" } } },
        orderBy: { createdAt: "desc" },
      }),
      prisma.qrInventory.findMany({ select: { companyName: true, isActive: true, status: true } }),
    ]);

    const [enrichedItems, companies] = await Promise.all([
      enrichQrItemsWithAssignedUsers(items),
      buildCompanyBreakdown("QR", allItems),
    ]);

    res.json({
      success: true,
      items: enrichedItems,
      companies,
      stats: computeStockStats(allItems, companies.length),
    });
  } catch (err: any) {
    console.error("[Inventory QR List Error]", err);
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post("/qr", requireAuth, requireAdmin, requirePermission("canManageQrInventory"), async (req: AuthRequest, res: Response) => {
  try {
    const { qrId, label, vpa, companyName, imageUrl, isActive } = req.body;
    const cleanQrId = String(qrId || "").trim();
    const cleanCompany = companyName ? String(companyName).trim() : null;

    if (!cleanQrId) {
      return res.status(400).json({ success: false, message: "QR Identifier is required" });
    }

    const existing = await prisma.qrInventory.findUnique({ where: { qrId: cleanQrId } });
    if (existing) {
      return res.status(409).json({ success: false, message: `QR with ID '${cleanQrId}' already exists in inventory` });
    }

    if (cleanCompany) {
      await ensureCompaniesRegistered("QR", [cleanCompany], req.userId!);
    }

    const created = await prisma.qrInventory.create({
      data: {
        qrId: cleanQrId,
        label: label ? String(label).trim() : "Store QR",
        vpa: vpa ? String(vpa).trim() : null,
        companyName: cleanCompany,
        isActive: isActive !== undefined ? Boolean(isActive) : true,
        imageUrl: imageUrl ? String(imageUrl).trim() : `/api/qr/image/${encodeURIComponent(cleanQrId)}`,
        status: "available",
        createdBy: req.userId!,
      },
    });

    res.status(201).json({
      success: true,
      message: "QR added to inventory successfully",
      data: created,
    });
  } catch (err: any) {
    console.error("[Inventory QR Create Error]", err);
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post("/qr/bulk", requireAuth, requireAdmin, requirePermission("canManageQrInventory"), async (req: AuthRequest, res: Response) => {
  try {
    const rawItems = Array.isArray(req.body.items) ? req.body.items : [];
    const defaultCompany = req.body.defaultCompanyName ? String(req.body.defaultCompanyName).trim() : null;
    const defaultActive = req.body.isActive !== undefined ? Boolean(req.body.isActive) : true;

    const normalized = rawItems
      .map((row: any) => ({
        qrId: String(row.qrId || row.id || "").trim(),
        companyName: String(row.companyName || defaultCompany || "").trim() || null,
        label: String(row.label || "").trim() || "Store QR",
        vpa: row.vpa ? String(row.vpa).trim() : null,
      }))
      .filter((r: any) => r.qrId.length > 0);

    if (normalized.length === 0) {
      return res.status(400).json({ success: false, message: "No valid QR rows found to upload" });
    }

    const uniqueMap = new Map<string, any>();
    for (const row of normalized) {
      if (!uniqueMap.has(row.qrId)) uniqueMap.set(row.qrId, row);
    }
    const candidateRows = Array.from(uniqueMap.values());

    const existingRows = await prisma.qrInventory.findMany({
      where: { qrId: { in: candidateRows.map((r) => r.qrId) } },
      select: { qrId: true },
    });
    const existingSet = new Set(existingRows.map((e) => e.qrId));
    const toCreate = candidateRows.filter((r) => !existingSet.has(r.qrId));
    const skippedIds = candidateRows.filter((r) => existingSet.has(r.qrId)).map((r) => r.qrId);

    await ensureCompaniesRegistered(
      "QR",
      toCreate.map((r) => r.companyName),
      req.userId!
    );

    if (toCreate.length > 0) {
      await prisma.qrInventory.createMany({
        data: toCreate.map((r) => ({
          qrId: r.qrId,
          label: r.label,
          vpa: r.vpa,
          companyName: r.companyName,
          isActive: defaultActive,
          imageUrl: `/api/qr/image/${encodeURIComponent(r.qrId)}`,
          status: "available",
          createdBy: req.userId!,
        })),
        skipDuplicates: true,
      });
    }

    res.status(201).json({
      success: true,
      message: `${toCreate.length} QR(s) uploaded${skippedIds.length > 0 ? `, ${skippedIds.length} duplicate(s) skipped` : ""}.`,
      createdCount: toCreate.length,
      skippedCount: skippedIds.length,
      skippedIds,
    });
  } catch (err: any) {
    console.error("[Inventory QR Bulk Error]", err);
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post("/qr/assign", requireAuth, requireAdmin, requirePermission("canManageQrInventory"), async (req: AuthRequest, res: Response) => {
  try {
    const { qrInventoryId, ids, userId, userIds, assignToAll, settlementMode } = req.body;
    const targetIds: string[] = Array.isArray(ids) && ids.length > 0 ? ids : qrInventoryId ? [qrInventoryId] : [];

    let targetUserIds: string[] = Array.isArray(userIds) && userIds.length > 0 ? userIds : userId ? [userId] : [];

    if (assignToAll) {
      // Find all non-admin active users
      const allProfiles = await prisma.profile.findMany({
        where: { isMasterAdmin: false, status: "active" },
        select: { userId: true },
      });
      targetUserIds = allProfiles.map((p) => p.userId);
    }

    if (targetIds.length === 0 || targetUserIds.length === 0) {
      return res.status(400).json({ success: false, message: "At least one QR item and one target user are required" });
    }

    const targetUsers = await prisma.profile.findMany({ where: { userId: { in: targetUserIds } } });
    if (targetUsers.length === 0) {
      return res.status(404).json({ success: false, message: "Target user(s) not found" });
    }
    const validUserIds = targetUsers.map((u) => u.userId);

    const qrs = await prisma.qrInventory.findMany({
      where: { id: { in: targetIds } },
      include: { assignments: true },
    });
    if (qrs.length === 0) {
      return res.status(404).json({ success: false, message: "Selected QR inventory item(s) not found" });
    }

    // If settlementMode (T0 or T1) is specified, apply that settlement mode to all target users
    if (settlementMode && (settlementMode === "T0" || settlementMode === "T1")) {
      const isT0 = settlementMode === "T0";
      await Promise.all(
        validUserIds.map((uId) =>
          prisma.userSettlementSetting.upsert({
            where: { userId: uId },
            create: {
              userId: uId,
              settlementType: settlementMode,
              isT0Enabled: isT0,
              t0DailyLimit: 0,
              remainingSelfLimit: 100000,
            },
            update: {
              settlementType: settlementMode,
              isT0Enabled: isT0,
            },
          }).catch((e) => console.warn(`[qr/assign] Settlement mode update failed for ${uId}:`, e.message))
        )
      );
    }

    // Backfill any legacy single-user assignment before adding additional users
    const assignmentRows: Array<{ qrInventoryId: string; userId: string; assignedBy: string }> = [];
    for (const qr of qrs) {
      if (qr.assignedUserId && !qr.assignments.some((a) => a.userId === qr.assignedUserId)) {
        assignmentRows.push({
          qrInventoryId: qr.id,
          userId: qr.assignedUserId,
          assignedBy: req.userId!,
        });
      }
      for (const uId of validUserIds) {
        assignmentRows.push({
          qrInventoryId: qr.id,
          userId: uId,
          assignedBy: req.userId!,
        });
      }
    }

    await prisma.qrInventoryAssignment.createMany({
      data: assignmentRows,
      skipDuplicates: true,
    });

    const now = new Date();
    await Promise.all(
      qrs.map((qr) =>
        prisma.qrInventory.update({
          where: { id: qr.id },
          data: {
            assignedUserId: qr.assignedUserId || validUserIds[0],
            assignedAt: qr.assignedAt || now,
            status: "assigned",
            isActive: true,
          },
        })
      )
    );

    const modeText = settlementMode ? ` with ${settlementMode} settlement mode` : "";
    await prisma.notification
      .createMany({
        data: validUserIds.map((uId) => ({
          userId: uId,
          title: "UPI QR Assigned",
          message:
            qrs.length === 1
              ? `UPI QR (${qrs[0].label} - ${qrs[0].qrId}) has been assigned to your account${modeText}.`
              : `${qrs.length} UPI QR codes have been assigned to your account${modeText}.`,
          type: "success",
        })),
      })
      .catch(() => {});

    res.json({
      success: true,
      message: `${qrs.length} QR(s) assigned to ${validUserIds.length} user(s)${modeText} successfully`,
      updatedCount: qrs.length,
    });
  } catch (err: any) {
    console.error("[Inventory QR Assign Error]", err);
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post("/qr/unassign", requireAuth, requireAdmin, requirePermission("canManageQrInventory"), async (req: AuthRequest, res: Response) => {
  try {
    const { qrInventoryId, ids, userId, userIds, assignments } = req.body;
    const affectedQrIds = new Set<string>();

    if (Array.isArray(assignments) && assignments.length > 0) {
      for (const pair of assignments) {
        if (!pair?.qrInventoryId || !pair?.userId) continue;
        affectedQrIds.add(String(pair.qrInventoryId));
        await prisma.qrInventoryAssignment.deleteMany({
          where: { qrInventoryId: String(pair.qrInventoryId), userId: String(pair.userId) },
        });
        await prisma.qrInventory.updateMany({
          where: { id: String(pair.qrInventoryId), assignedUserId: String(pair.userId) },
          data: { assignedUserId: null },
        });
      }
    } else {
      const targetIds: string[] = Array.isArray(ids) && ids.length > 0 ? ids : qrInventoryId ? [qrInventoryId] : [];
      if (targetIds.length === 0) {
        return res.status(400).json({ success: false, message: "At least one QR item ID is required" });
      }
      targetIds.forEach((id) => affectedQrIds.add(id));

      const targetUserIds: string[] =
        Array.isArray(userIds) && userIds.length > 0 ? userIds : userId ? [userId] : [];

      if (targetUserIds.length > 0) {
        // Unassign specific user(s) from selected QRs while keeping other assigned users intact
        const existingQrs = await prisma.qrInventory.findMany({
          where: { id: { in: targetIds } },
          include: { assignments: true },
        });
        const backfillRows: Array<{ qrInventoryId: string; userId: string; assignedBy: string }> = [];
        for (const qr of existingQrs) {
          if (
            qr.assignedUserId &&
            !targetUserIds.includes(qr.assignedUserId) &&
            !qr.assignments.some((a) => a.userId === qr.assignedUserId)
          ) {
            backfillRows.push({
              qrInventoryId: qr.id,
              userId: qr.assignedUserId,
              assignedBy: req.userId!,
            });
          }
        }
        if (backfillRows.length > 0) {
          await prisma.qrInventoryAssignment.createMany({ data: backfillRows, skipDuplicates: true });
        }

        await prisma.qrInventoryAssignment.deleteMany({
          where: { qrInventoryId: { in: targetIds }, userId: { in: targetUserIds } },
        });
        await prisma.qrInventory.updateMany({
          where: { id: { in: targetIds }, assignedUserId: { in: targetUserIds } },
          data: { assignedUserId: null },
        });
      } else {
        // Unassign all users from selected QRs
        await prisma.qrInventoryAssignment.deleteMany({
          where: { qrInventoryId: { in: targetIds } },
        });
        await prisma.qrInventory.updateMany({
          where: { id: { in: targetIds } },
          data: { assignedUserId: null, assignedAt: null, status: "available" },
        });
      }
    }

    // Recompute parent status/primary assignedUserId for each affected QR
    const qrIdList = Array.from(affectedQrIds);
    for (const qId of qrIdList) {
      const qr = await prisma.qrInventory.findUnique({
        where: { id: qId },
        include: { assignments: { orderBy: { assignedAt: "asc" } } },
      });
      if (!qr) continue;
      if (qr.assignments.length > 0) {
        await prisma.qrInventory.update({
          where: { id: qId },
          data: {
            status: "assigned",
            assignedUserId: qr.assignments[0].userId,
          },
        });
      } else {
        await prisma.qrInventory.update({
          where: { id: qId },
          data: {
            status: "available",
            assignedUserId: null,
            assignedAt: null,
          },
        });
      }
    }

    res.json({
      success: true,
      message: `Updated QR assignment(s) successfully`,
      updatedCount: qrIdList.length,
    });
  } catch (err: any) {
    console.error("[Inventory QR Unassign Error]", err);
    res.status(500).json({ success: false, message: err.message });
  }
});

router.patch("/qr/:id/status", requireAuth, requireAdmin, requirePermission("canManageQrInventory"), async (req: AuthRequest, res: Response) => {
  try {
    const id = String(req.params.id);
    const isActive = Boolean(req.body.isActive);
    const updated = await prisma.qrInventory.update({
      where: { id },
      data: { isActive },
    });

    res.json({
      success: true,
      message: `QR '${updated.qrId}' marked as ${isActive ? "Active" : "Inactive"}`,
      data: updated,
    });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.delete("/qr/:id", requireAuth, requireAdmin, requirePermission("canManageQrInventory"), async (req: AuthRequest, res: Response) => {
  try {
    const id = String(req.params.id);
    await prisma.qrInventory.delete({ where: { id } });
    res.json({ success: true, message: "QR item removed from inventory" });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ─── UNIFIED DEVICE INVENTORY (/api/inventory/devices/:category — POS & SOUNDBOX) ─

router.get(
  "/devices/:category",
  requireAuth,
  requireAdmin,
  requireCategoryPermission((req) => req.params.category),
  async (req: AuthRequest, res: Response) => {
    try {
      const resolved = resolveCategory(req.params.category)!;
      if (resolved.dbCategory === "QR") {
        return res.status(400).json({ success: false, message: "Use /inventory/qr for QR items" });
      }

      const status = req.query.status ? String(req.query.status) : undefined;
      const company = req.query.company ? String(req.query.company) : undefined;
      const search = req.query.search ? String(req.query.search).trim() : undefined;

      const where: any = {
        category: resolved.dbCategory,
        ...buildStatusWhere(status, company),
      };

      if (search) {
        where.OR = [
          { serialNumber: { contains: search, mode: "insensitive" } },
          { companyName: { contains: search, mode: "insensitive" } },
          { label: { contains: search, mode: "insensitive" } },
          { terminalId: { contains: search, mode: "insensitive" } },
          { merchantId: { contains: search, mode: "insensitive" } },
        ];
      }

      const [items, allItems] = await Promise.all([
        prisma.deviceInventory.findMany({ where, orderBy: { createdAt: "desc" } }),
        prisma.deviceInventory.findMany({
          where: { category: resolved.dbCategory },
          select: { companyName: true, isActive: true, status: true },
        }),
      ]);

      const [enrichedItems, companies] = await Promise.all([
        enrichWithAssignedUsers(items),
        buildCompanyBreakdown(resolved.dbCategory, allItems),
      ]);

      res.json({
        success: true,
        items: enrichedItems,
        companies,
        stats: computeStockStats(allItems, companies.length),
      });
    } catch (err: any) {
      console.error("[Inventory Device List Error]", err);
      res.status(500).json({ success: false, message: err.message });
    }
  }
);

router.post(
  "/devices/:category",
  requireAuth,
  requireAdmin,
  requireCategoryPermission((req) => req.params.category),
  async (req: AuthRequest, res: Response) => {
    try {
      const resolved = resolveCategory(req.params.category)!;
      if (resolved.dbCategory === "QR") {
        return res.status(400).json({ success: false, message: "Use /inventory/qr for QR items" });
      }

      const cleanSerial = String(req.body.serialNumber || "").trim();
      const cleanCompany = req.body.companyName ? String(req.body.companyName).trim() : null;
      const cleanLabel = req.body.label ? String(req.body.label).trim() : null;
      const cleanTid = req.body.terminalId ? String(req.body.terminalId).trim() : null;
      const cleanMid = req.body.merchantId ? String(req.body.merchantId).trim() : null;
      const isActive = req.body.isActive !== undefined ? Boolean(req.body.isActive) : true;

      if (!cleanSerial) {
        return res.status(400).json({ success: false, message: "Serial / Machine Number is required" });
      }

      const existing = await prisma.deviceInventory.findUnique({
        where: { category_serialNumber: { category: resolved.dbCategory, serialNumber: cleanSerial } },
      });
      if (existing) {
        return res.status(409).json({
          success: false,
          message: `${resolved.displayName} with serial '${cleanSerial}' already exists`,
        });
      }

      if (cleanCompany) {
        await ensureCompaniesRegistered(resolved.dbCategory, [cleanCompany], req.userId!);
      }

      const created = await prisma.deviceInventory.create({
        data: {
          category: resolved.dbCategory,
          serialNumber: cleanSerial,
          companyName: cleanCompany,
          label: cleanLabel,
          terminalId: cleanTid,
          merchantId: cleanMid,
          isActive,
          status: "available",
          createdBy: req.userId!,
        },
      });

      res.status(201).json({
        success: true,
        message: `${resolved.displayName} added to inventory successfully`,
        data: created,
      });
    } catch (err: any) {
      console.error("[Inventory Device Create Error]", err);
      res.status(500).json({ success: false, message: err.message });
    }
  }
);

router.post(
  "/devices/:category/bulk",
  requireAuth,
  requireAdmin,
  requireCategoryPermission((req) => req.params.category),
  async (req: AuthRequest, res: Response) => {
    try {
      const resolved = resolveCategory(req.params.category)!;
      if (resolved.dbCategory === "QR") {
        return res.status(400).json({ success: false, message: "Use /inventory/qr/bulk for QR items" });
      }

      const rawItems = Array.isArray(req.body.items) ? req.body.items : [];
      const defaultCompany = req.body.defaultCompanyName ? String(req.body.defaultCompanyName).trim() : null;
      const defaultActive = req.body.isActive !== undefined ? Boolean(req.body.isActive) : true;

      const normalized = rawItems
        .map((row: any) => ({
          serialNumber: String(row.serialNumber || row.serial || row.id || "").trim(),
          companyName: String(row.companyName || defaultCompany || "").trim() || null,
          label: row.label ? String(row.label).trim() : null,
          terminalId: row.terminalId || row.tid ? String(row.terminalId || row.tid).trim() : null,
          merchantId: row.merchantId || row.mid ? String(row.merchantId || row.mid).trim() : null,
        }))
        .filter((r: any) => r.serialNumber.length > 0);

      if (normalized.length === 0) {
        return res.status(400).json({ success: false, message: "No valid rows found to upload" });
      }

      const uniqueMap = new Map<string, any>();
      for (const row of normalized) {
        if (!uniqueMap.has(row.serialNumber)) uniqueMap.set(row.serialNumber, row);
      }
      const candidateRows = Array.from(uniqueMap.values());

      const existingRows = await prisma.deviceInventory.findMany({
        where: {
          category: resolved.dbCategory,
          serialNumber: { in: candidateRows.map((r) => r.serialNumber) },
        },
        select: { serialNumber: true },
      });
      const existingSet = new Set(existingRows.map((e) => e.serialNumber));
      const toCreate = candidateRows.filter((r) => !existingSet.has(r.serialNumber));
      const skippedIds = candidateRows.filter((r) => existingSet.has(r.serialNumber)).map((r) => r.serialNumber);

      await ensureCompaniesRegistered(
        resolved.dbCategory,
        toCreate.map((r) => r.companyName),
        req.userId!
      );

      if (toCreate.length > 0) {
        await prisma.deviceInventory.createMany({
          data: toCreate.map((r) => ({
            category: resolved.dbCategory,
            serialNumber: r.serialNumber,
            companyName: r.companyName,
            label: r.label,
            terminalId: r.terminalId,
            merchantId: r.merchantId,
            isActive: defaultActive,
            status: "available",
            createdBy: req.userId!,
          })),
          skipDuplicates: true,
        });
      }

      res.status(201).json({
        success: true,
        message: `${toCreate.length} ${resolved.displayName}(s) uploaded${skippedIds.length > 0 ? `, ${skippedIds.length} duplicate(s) skipped` : ""}.`,
        createdCount: toCreate.length,
        skippedCount: skippedIds.length,
        skippedIds,
      });
    } catch (err: any) {
      console.error("[Inventory Device Bulk Error]", err);
      res.status(500).json({ success: false, message: err.message });
    }
  }
);

router.post(
  "/devices/:category/assign",
  requireAuth,
  requireAdmin,
  requireCategoryPermission((req) => req.params.category),
  async (req: AuthRequest, res: Response) => {
    try {
      const resolved = resolveCategory(req.params.category)!;
      const { id, ids, userId } = req.body;
      const targetIds: string[] = Array.isArray(ids) && ids.length > 0 ? ids : id ? [id] : [];

      if (targetIds.length === 0 || !userId) {
        return res.status(400).json({ success: false, message: "At least one item and userId are required" });
      }

      const targetUser = await prisma.profile.findUnique({ where: { userId } });
      if (!targetUser) {
        return res.status(404).json({ success: false, message: "Target user not found" });
      }

      const devices = await prisma.deviceInventory.findMany({
        where: { id: { in: targetIds }, category: resolved.dbCategory },
      });
      if (devices.length === 0) {
        return res.status(404).json({ success: false, message: "Selected inventory item(s) not found" });
      }

      await prisma.deviceInventory.updateMany({
        where: { id: { in: targetIds }, category: resolved.dbCategory },
        data: {
          assignedUserId: userId,
          assignedAt: new Date(),
          status: "assigned",
          isActive: true,
        },
      });

      await prisma.notification
        .create({
          data: {
            userId,
            title: `${resolved.displayName} Assigned`,
            message:
              devices.length === 1
                ? `${resolved.displayName} (${devices[0].serialNumber}) has been assigned to your account.`
                : `${devices.length} ${resolved.displayName}(s) have been assigned to your account.`,
            type: "success",
          },
        })
        .catch(() => {});

      res.json({
        success: true,
        message: `${devices.length} ${resolved.displayName}(s) assigned to ${targetUser.fullName || targetUser.phone || "User"} successfully`,
        updatedCount: devices.length,
      });
    } catch (err: any) {
      console.error("[Inventory Device Assign Error]", err);
      res.status(500).json({ success: false, message: err.message });
    }
  }
);

router.post(
  "/devices/:category/unassign",
  requireAuth,
  requireAdmin,
  requireCategoryPermission((req) => req.params.category),
  async (req: AuthRequest, res: Response) => {
    try {
      const resolved = resolveCategory(req.params.category)!;
      const { id, ids } = req.body;
      const targetIds: string[] = Array.isArray(ids) && ids.length > 0 ? ids : id ? [id] : [];

      if (targetIds.length === 0) {
        return res.status(400).json({ success: false, message: "At least one item ID is required" });
      }

      const result = await prisma.deviceInventory.updateMany({
        where: { id: { in: targetIds }, category: resolved.dbCategory },
        data: {
          assignedUserId: null,
          assignedAt: null,
          status: "available",
        },
      });

      if (result.count === 0) {
        return res.status(404).json({ success: false, message: "Inventory item(s) not found" });
      }

      res.json({
        success: true,
        message: `${result.count} ${resolved.displayName}(s) unassigned and returned to available stock`,
        updatedCount: result.count,
      });
    } catch (err: any) {
      console.error("[Inventory Device Unassign Error]", err);
      res.status(500).json({ success: false, message: err.message });
    }
  }
);

router.patch(
  "/devices/:category/:id/status",
  requireAuth,
  requireAdmin,
  requireCategoryPermission((req) => req.params.category),
  async (req: AuthRequest, res: Response) => {
    try {
      const resolved = resolveCategory(req.params.category)!;
      const id = String(req.params.id);
      const isActive = Boolean(req.body.isActive);

      const existing = await prisma.deviceInventory.findFirst({
        where: { id, category: resolved.dbCategory },
      });
      if (!existing) {
        return res.status(404).json({ success: false, message: `${resolved.displayName} not found` });
      }

      const updated = await prisma.deviceInventory.update({
        where: { id },
        data: { isActive },
      });

      res.json({
        success: true,
        message: `${resolved.displayName} '${updated.serialNumber}' marked as ${isActive ? "Active" : "Inactive"}`,
        data: updated,
      });
    } catch (err: any) {
      res.status(500).json({ success: false, message: err.message });
    }
  }
);

router.delete(
  "/devices/:category/:id",
  requireAuth,
  requireAdmin,
  requireCategoryPermission((req) => req.params.category),
  async (req: AuthRequest, res: Response) => {
    try {
      const resolved = resolveCategory(req.params.category)!;
      const id = String(req.params.id);
      const existing = await prisma.deviceInventory.findFirst({
        where: { id, category: resolved.dbCategory },
      });
      if (!existing) {
        return res.status(404).json({ success: false, message: `${resolved.displayName} not found` });
      }

      await prisma.deviceInventory.delete({ where: { id } });

      res.json({
        success: true,
        message: `${resolved.displayName} removed from inventory`,
      });
    } catch (err: any) {
      res.status(500).json({ success: false, message: err.message });
    }
  }
);

export default router;
