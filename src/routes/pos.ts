import { Router, Request, Response } from "express";
import bcrypt from "bcryptjs";
import fs from "fs";
import path from "path";
import { prisma } from "../index";
import { requireAuth, AuthRequest } from "../middleware/auth";
import {
  fetchUpstreamPosTransactions,
  getPosUpstreamConfig,
  ingestPosTransaction,
  processPosWebhookPayload,
} from "../services/posService";

const router = Router();

// In-memory fallback / cache for POS Inventory Machines & Companies if DB model is dynamic
let inMemoryCompanies: string[] = [];
let inMemoryMachines: any[] = [];

async function isAdminOrStaff(userId: string): Promise<boolean> {
  const roleRow = await prisma.userRole.findFirst({ where: { userId } });
  const r = String(roleRow?.role || "").toLowerCase();
  return r === "admin" || r === "employee" || r === "staff";
}

// ─── 1. POS Webhook / Callback Receiver ──────────────────────────────────────
export async function handlePosCallback(req: Request, res: Response) {
  try {
    const result = await processPosWebhookPayload(req.body || {});
    return res.status(200).json(result);
  } catch (err: any) {
    console.error("[POS Callback Handler Error]:", err);
    return res.status(200).json({
      success: false,
      message: err?.message || "Failed to process POS callback",
    });
  }
}

router.post("/webhook", handlePosCallback);
router.post("/callback", handlePosCallback);

// ─── 2. POS Transactions (Local + Upstream Sync) ─────────────────────────────
router.get("/transactions", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId!;
    const adminView = await isAdminOrStaff(userId);

    const page = Math.max(1, Number(req.query.page || 1));
    const limit = Math.min(100, Math.max(1, Number(req.query.limit || 20)));
    const status = String(req.query.status || "").trim().toUpperCase();
    const search = String(req.query.search || "").trim();
    const startDate = String(req.query.start_date || "").trim();
    const endDate = String(req.query.end_date || "").trim();

    const where: any = {};
    if (!adminView) {
      where.userId = userId;
      // Filter out transactions that took place before POS machine was assigned to user
      const userDevices = await prisma.deviceInventory.findMany({
        where: { category: "POS", assignedUserId: userId },
        select: { id: true, assignedAt: true },
      });
      const validAssignedDates = userDevices.map((d) => d.assignedAt).filter(Boolean) as Date[];
      if (validAssignedDates.length > 0) {
        const minAssignedAt = validAssignedDates.reduce((min, cur) => (cur < min ? cur : min), validAssignedDates[0]);
        if (minAssignedAt) {
          where.createdAt = { ...(where.createdAt || {}), gte: minAssignedAt };
        }
      }
    }
    if (status && status !== "ALL") {
      where.status = status;
    }
    if (startDate || endDate) {
      where.createdAt = {};
      if (startDate) {
        const d = new Date(startDate);
        if (!Number.isNaN(d.getTime())) where.createdAt.gte = d;
      }
      if (endDate) {
        const d = new Date(endDate);
        if (!Number.isNaN(d.getTime())) {
          d.setHours(23, 59, 59, 999);
          where.createdAt.lte = d;
        }
      }
    }
    if (search) {
      where.OR = [
        { txnId: { contains: search, mode: "insensitive" } },
        { mid: { contains: search, mode: "insensitive" } },
        { tid: { contains: search, mode: "insensitive" } },
        { deviceSerial: { contains: search, mode: "insensitive" } },
        { rrNumber: { contains: search, mode: "insensitive" } },
        { customerName: { contains: search, mode: "insensitive" } },
      ];
    }

    const [totalItems, items, assignedDevices] = await Promise.all([
      prisma.posTransaction.count({ where }),
      prisma.posTransaction.findMany({
        where,
        orderBy: [{ postingDate: "desc" }, { createdAt: "desc" }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.deviceInventory.count({
        where: {
          category: "POS",
          ...(adminView ? {} : { assignedUserId: userId }),
        },
      }),
    ]);

    const cfg = getPosUpstreamConfig();

    return res.json({
      success: true,
      data: {
        items,
        pagination: {
          page,
          limit,
          totalItems,
          totalPages: Math.max(1, Math.ceil(totalItems / limit)),
        },
      },
      meta: {
        integrationConfigured: cfg.isConfigured,
        assignedDeviceCount: assignedDevices,
      },
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message || "Failed to load POS transactions" });
  }
});

router.post("/transactions/sync", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId!;
    const adminView = await isAdminOrStaff(userId);
    const { page = 1, limit = 20, start_date, end_date, status } = req.body || {};

    const upstream = await fetchUpstreamPosTransactions({
      page: Number(page) || 1,
      limit: Number(limit) || 20,
      start_date,
      end_date,
      status,
    });

    const syncedItems: any[] = [];
    for (const item of upstream.items) {
      try {
        const saved = await ingestPosTransaction(item, "sync");
        if (adminView || saved.userId === userId) {
          syncedItems.push(saved);
        }
      } catch (itemErr) {
        console.warn("[POS Sync Item Skipped]:", itemErr);
      }
    }

    return res.json({
      success: true,
      message: upstream.message,
      data: {
        items: syncedItems,
        pagination: upstream.pagination,
      },
    });
  } catch (err: any) {
    const statusCode = String(err?.message || "").includes("403") ? 403 : 500;
    return res.status(statusCode).json({
      success: false,
      message: err?.message || "Failed to sync POS transactions from upstream",
    });
  }
});

// ─── 3. Customer Callback Webhook Configuration ──────────────────────────────
router.get("/webhook-config", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId!;
    const config = await prisma.posWebhookConfig.findUnique({ where: { userId } });
    const hostBase = `${req.protocol}://${req.get("host") || "pramanpay.tech"}`;

    return res.json({
      success: true,
      callbackUrl: config?.callbackUrl || "",
      lastStatus: config?.lastStatus ?? null,
      lastAttemptAt: config?.lastAttemptAt ?? null,
      lastError: config?.lastError ?? null,
      inboundWebhookUrls: [
        `${hostBase}/api/pos/webhook`,
        `${hostBase}/pos-callback`,
      ],
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message || "Failed to load webhook config" });
  }
});

router.post("/webhook-config", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId!;
    const { callbackUrl, password } = req.body || {};

    if (!password || typeof password !== "string") {
      return res.status(400).json({
        success: false,
        message: "Account password is required to save or update the callback URL.",
      });
    }

    const authUser = await prisma.authUser.findUnique({ where: { userId } });
    if (!authUser) {
      return res.status(404).json({ success: false, message: "User account not found." });
    }

    const passwordOk = await bcrypt.compare(password, authUser.passwordHash);
    if (!passwordOk) {
      return res.status(401).json({ success: false, message: "Incorrect account password." });
    }

    const cleanedUrl = String(callbackUrl || "").trim();
    if (cleanedUrl) {
      try {
        const parsed = new URL(cleanedUrl);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          return res.status(400).json({ success: false, message: "Callback URL must start with http:// or https://" });
        }
      } catch {
        return res.status(400).json({ success: false, message: "Invalid Callback URL format." });
      }
    }

    const saved = await prisma.posWebhookConfig.upsert({
      where: { userId },
      create: {
        userId,
        callbackUrl: cleanedUrl || null,
      },
      update: {
        callbackUrl: cleanedUrl || null,
        lastError: null,
      },
    });

    return res.json({
      success: true,
      message: cleanedUrl ? "Callback URL saved successfully." : "Callback URL cleared.",
      callbackUrl: saved.callbackUrl || "",
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message || "Failed to update callback URL" });
  }
});

// ─── 3b. POS Rental Charges & Deduction Date Configuration ───────────────────
const DATA_DIR = path.resolve(process.cwd(), "data");
const POS_RENTAL_FILE = path.join(DATA_DIR, "pos_rental_config.json");

export interface PosCompanyRentalRule {
  id: string;
  companyName: string;
  chargeAmount: number;
  deductionDay: number; // 1-31 (Day of month)
  billingCycle: "monthly" | "quarterly" | "yearly";
  isCustomDate: boolean;
  status: "Active" | "Inactive";
  deviceCount?: number;
  notes?: string;
  updatedAt: string;
}

export interface UserRentalOverride {
  userId: string;
  perPosRent?: number;
  deductionDay?: number;
  notes?: string;
  updatedAt: string;
}

export interface UserPosRentalItem {
  userId: string;
  userName: string;
  businessName?: string;
  phone: string;
  email?: string;
  role: string;
  posCount: number;
  devices: Array<{
    id: string;
    serialNumber: string;
    terminalId: string | null;
    merchantId: string | null;
    companyName: string | null;
    isActive: boolean;
    status: string;
  }>;
  companies: string[];
  perPosRent: number;
  deductionDay: number;
  isCustomRate: boolean;
  isCustomDate: boolean;
  totalRent: number; // posCount * perPosRent
  rentClearedThisMonth?: boolean;
  status: "Active" | "Inactive";
}

export interface PosRentalConfig {
  defaultDeductionDay: number; // 1-31 (Default: 5th of every month)
  defaultChargeAmount: number; // Default rental charge in ₹ per POS machine
  defaultBillingCycle: "monthly" | "quarterly" | "yearly";
  companies: PosCompanyRentalRule[];
  userOverrides?: Record<string, UserRentalOverride>;
  lastUpdated: string;
}

function loadPosRentalConfig(): PosRentalConfig {
  try {
    if (fs.existsSync(POS_RENTAL_FILE)) {
      const content = fs.readFileSync(POS_RENTAL_FILE, "utf-8");
      const parsed = JSON.parse(content);
      if (parsed && typeof parsed.defaultDeductionDay === "number" && Array.isArray(parsed.companies)) {
        return parsed;
      }
    }
  } catch (err) {
    console.warn("[POS Rental] Failed to load config from file:", err);
  }
  return {
    defaultDeductionDay: 5,
    defaultChargeAmount: 500,
    defaultBillingCycle: "monthly",
    companies: [],
    lastUpdated: new Date().toISOString(),
  };
}

function persistPosRentalConfig(config: PosRentalConfig) {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    config.lastUpdated = new Date().toISOString();
    fs.writeFileSync(POS_RENTAL_FILE, JSON.stringify(config, null, 2), "utf-8");
  } catch (err) {
    console.error("[POS Rental] Failed to persist config:", err);
  }
}

export async function syncAndGetRentalConfig(): Promise<PosRentalConfig> {
  const config = loadPosRentalConfig();

  // 1. Fetch all registered POS companies from DB
  const dbCompanies = await prisma.inventoryCompany.findMany({
    where: { category: "POS" },
    select: { name: true },
    orderBy: { name: "asc" },
  });

  // 2. Fetch distinct POS devices for company breakdown
  const deviceCompanies = await prisma.deviceInventory.findMany({
    where: { category: "POS" },
    select: { companyName: true },
  });

  // 3. Count machines per company
  const deviceCounts = new Map<string, number>();
  for (const dev of deviceCompanies) {
    const raw = String(dev.companyName || "").trim();
    if (!raw) continue;
    const key = raw.toLowerCase();
    deviceCounts.set(key, (deviceCounts.get(key) || 0) + 1);
  }

  // 4. Merge all unique company names
  const allCompanyNames = new Set<string>();
  for (const c of dbCompanies) {
    const name = String(c.name || "").trim();
    if (name) allCompanyNames.add(name);
  }
  for (const dev of deviceCompanies) {
    const name = String(dev.companyName || "").trim();
    if (name) allCompanyNames.add(name);
  }

  // Ensure baseline company exists if empty
  if (allCompanyNames.size === 0) {
    allCompanyNames.add("aromatic");
  }

  let changed = false;
  const existingMap = new Map<string, PosCompanyRentalRule>();
  for (const comp of config.companies) {
    existingMap.set(comp.companyName.trim().toLowerCase(), comp);
  }

  for (const cName of allCompanyNames) {
    const key = cName.toLowerCase();
    const count = deviceCounts.get(key) || 0;
    const existing = existingMap.get(key);

    if (existing) {
      if (existing.deviceCount !== count) {
        existing.deviceCount = count;
        changed = true;
      }
      if (!existing.isCustomDate && existing.deductionDay !== config.defaultDeductionDay) {
        existing.deductionDay = config.defaultDeductionDay;
        changed = true;
      }
    } else {
      // Auto-add new company with platform default deduction date & charge
      const newRule: PosCompanyRentalRule = {
        id: `rental_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
        companyName: cName,
        chargeAmount: config.defaultChargeAmount || 500,
        deductionDay: config.defaultDeductionDay || 5,
        billingCycle: config.defaultBillingCycle || "monthly",
        isCustomDate: false,
        status: "Active",
        deviceCount: count,
        updatedAt: new Date().toISOString(),
      };
      config.companies.push(newRule);
      existingMap.set(key, newRule);
      changed = true;
    }
  }

  if (changed) {
    persistPosRentalConfig(config);
  }

  return config;
}

export async function getUserPosRentals(config: PosRentalConfig): Promise<UserPosRentalItem[]> {
  // 1. Find all POS devices in deviceInventory
  const allPosDevices = await prisma.deviceInventory.findMany({
    where: { category: "POS" },
    select: {
      id: true,
      serialNumber: true,
      terminalId: true,
      merchantId: true,
      companyName: true,
      isActive: true,
      assignedUserId: true,
      status: true,
    },
    orderBy: { createdAt: "desc" },
  });

  // 2. Group by assignedUserId
  const userDevicesMap = new Map<string, typeof allPosDevices>();
  for (const dev of allPosDevices) {
    if (!dev.assignedUserId) continue;
    const list = userDevicesMap.get(dev.assignedUserId) || [];
    list.push(dev);
    userDevicesMap.set(dev.assignedUserId, list);
  }

  // 3. Fetch profile and role info for all assigned users
  const userIds = Array.from(userDevicesMap.keys());
  const [profiles, userRoles] = await Promise.all([
    userIds.length > 0
      ? prisma.profile.findMany({
          where: { userId: { in: userIds } },
          select: { userId: true, fullName: true, phone: true, businessName: true },
        })
      : [],
    userIds.length > 0
      ? prisma.userRole.findMany({
          where: { userId: { in: userIds } },
          select: { userId: true, role: true },
        })
      : [],
  ]);

  const profileMap = new Map<string, { userId: string; fullName: string; phone: string | null; businessName: string | null }>();
  for (const p of profiles) {
    profileMap.set(p.userId, p);
  }

  const roleMap = new Map<string, string>();
  for (const r of userRoles) {
    roleMap.set(r.userId, r.role);
  }

  const userOverrides = config.userOverrides || {};
  const istNow = new Date(Date.now() + 330 * 60 * 1000);
  const currentMonthKey = istNow.toISOString().slice(0, 7);
  const paidRentTxns = await prisma.walletTransaction.findMany({
    where: {
      type: "pos_rent",
      reference: { startsWith: `POS_RENT_${currentMonthKey}_` },
    },
    select: { fromUserId: true },
  });
  const paidRentUserIds = new Set(paidRentTxns.map((t) => t.fromUserId).filter(Boolean) as string[]);

  const userRentals: UserPosRentalItem[] = [];

  for (const [uId, devices] of userDevicesMap.entries()) {
    const prof = profileMap.get(uId);
    const role = roleMap.get(uId) || "retailer";
    const override = userOverrides[uId];

    const companies = Array.from(
      new Set(devices.map((d) => d.companyName).filter(Boolean) as string[])
    );
    if (companies.length === 0) companies.push("aromatic");

    // Company rate if primary company has specific rule
    const primaryCompany = companies[0]?.toLowerCase();
    const compRule = config.companies.find((c) => c.companyName.toLowerCase() === primaryCompany);

    const isCustomRate = override?.perPosRent !== undefined;
    const perPosRent = isCustomRate
      ? Number(override.perPosRent)
      : (compRule ? Number(compRule.chargeAmount) : Number(config.defaultChargeAmount || 500));

    const isCustomDate = override?.deductionDay !== undefined;
    const deductionDay = isCustomDate
      ? Number(override.deductionDay)
      : (compRule && compRule.isCustomDate ? Number(compRule.deductionDay) : Number(config.defaultDeductionDay || 5));

    const posCount = devices.length;
    // Total rent formula: POS Count * Per POS Rate
    const totalRent = posCount * perPosRent;

    userRentals.push({
      userId: uId,
      userName: prof?.fullName || "User",
      businessName: prof?.businessName || undefined,
      phone: prof?.phone || "—",
      role: String(role).toLowerCase(),
      posCount,
      devices: devices.map((d) => ({
        id: d.id,
        serialNumber: d.serialNumber,
        terminalId: d.terminalId,
        merchantId: d.merchantId,
        companyName: d.companyName,
        isActive: d.isActive,
        status: d.status,
      })),
      companies,
      perPosRent,
      deductionDay,
      isCustomRate,
      isCustomDate,
      totalRent,
      rentClearedThisMonth: paidRentUserIds.has(uId),
      status: devices.some((d) => d.isActive) ? "Active" : "Inactive",
    });
  }

  // Sort descending by posCount, then by userName
  userRentals.sort((a, b) => b.posCount - a.posCount || a.userName.localeCompare(b.userName));

  return userRentals;
}

// GET /api/pos/rental-charges
router.get("/rental-charges", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const config = await syncAndGetRentalConfig();
    const userRentals = await getUserPosRentals(config);
    return res.json({
      success: true,
      data: {
        ...config,
        userRentals,
      },
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message || "Failed to load POS rental charges" });
  }
});

// POST /api/pos/rental-charges/default-rate (Admin Only) - Set default per-POS rental fee
router.post("/rental-charges/default-rate", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId!;
    const adminOk = await isAdminOrStaff(userId);
    if (!adminOk) {
      return res.status(403).json({ success: false, message: "Access denied. Only administrators can update default POS rent." });
    }

    const { defaultChargeAmount } = req.body;
    const amount = Math.max(0, Number(defaultChargeAmount) || 0);

    const config = await syncAndGetRentalConfig();
    config.defaultChargeAmount = amount;

    // Update companies using base default rate
    for (const comp of config.companies) {
      if (comp.chargeAmount === 0 || comp.chargeAmount === 500) {
        comp.chargeAmount = amount;
        comp.updatedAt = new Date().toISOString();
      }
    }

    persistPosRentalConfig(config);
    const userRentals = await getUserPosRentals(config);

    return res.json({
      success: true,
      message: `Default POS rental fee set to ₹${amount.toFixed(2)} per machine.`,
      data: {
        ...config,
        userRentals,
      },
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message || "Failed to update default POS rent" });
  }
});

// POST /api/pos/rental-charges/user-rate (Admin Only) - Override rent per POS or deduction date for a specific user
router.post("/rental-charges/user-rate", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId!;
    const adminOk = await isAdminOrStaff(userId);
    if (!adminOk) {
      return res.status(403).json({ success: false, message: "Access denied. Only administrators can customize user rental rates." });
    }

    const { targetUserId, perPosRent, deductionDay, isCustomRate, isCustomDate, notes } = req.body;
    if (!targetUserId) {
      return res.status(400).json({ success: false, message: "Target user ID is required." });
    }

    const config = await syncAndGetRentalConfig();
    if (!config.userOverrides) config.userOverrides = {};

    if (isCustomRate || isCustomDate) {
      config.userOverrides[targetUserId] = {
        userId: targetUserId,
        perPosRent: isCustomRate ? Math.max(0, Number(perPosRent) || 0) : undefined,
        deductionDay: isCustomDate ? Math.min(31, Math.max(1, Number(deductionDay) || config.defaultDeductionDay)) : undefined,
        notes: notes ? String(notes).trim() : undefined,
        updatedAt: new Date().toISOString(),
      };
    } else {
      delete config.userOverrides[targetUserId];
    }

    persistPosRentalConfig(config);
    const userRentals = await getUserPosRentals(config);

    return res.json({
      success: true,
      message: "User rental rate configuration updated successfully.",
      data: {
        ...config,
        userRentals,
      },
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message || "Failed to update user rental rate" });
  }
});

// POST /api/pos/rental-charges/default-date (Admin Only)
router.post("/rental-charges/default-date", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId!;
    const adminOk = await isAdminOrStaff(userId);
    if (!adminOk) {
      return res.status(403).json({ success: false, message: "Access denied. Only administrators can update default deduction date." });
    }

    const { defaultDeductionDay } = req.body;
    const day = Math.min(31, Math.max(1, Number(defaultDeductionDay) || 5));

    const config = await syncAndGetRentalConfig();
    config.defaultDeductionDay = day;

    // Update all non-customized companies to follow the new default deduction day
    for (const comp of config.companies) {
      if (!comp.isCustomDate) {
        comp.deductionDay = day;
        comp.updatedAt = new Date().toISOString();
      }
    }

    persistPosRentalConfig(config);

    return res.json({
      success: true,
      message: `Default charge deduction date updated to ${day}th of every month.`,
      data: config,
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message || "Failed to update default deduction date" });
  }
});

// POST /api/pos/rental-charges (Admin Only) - Update or add company rental rule
router.post("/rental-charges", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId!;
    const adminOk = await isAdminOrStaff(userId);
    if (!adminOk) {
      return res.status(403).json({ success: false, message: "Access denied. Only administrators can update POS rental charges." });
    }

    const {
      id,
      companyName,
      chargeAmount,
      deductionDay,
      isCustomDate,
      billingCycle,
      status,
      notes,
    } = req.body;

    if (!companyName || typeof companyName !== "string") {
      return res.status(400).json({ success: false, message: "Company name is required." });
    }

    const config = await syncAndGetRentalConfig();
    const cleanCompany = companyName.trim();
    const cleanAmount = Math.max(0, Number(chargeAmount) || 0);
    const cleanDay = Math.min(31, Math.max(1, Number(deductionDay) || config.defaultDeductionDay));
    const cleanStatus = status === "Inactive" ? "Inactive" : "Active";
    const cleanCycle = billingCycle === "quarterly" || billingCycle === "yearly" ? billingCycle : "monthly";

    let target = config.companies.find((c) => (id && c.id === id) || c.companyName.toLowerCase() === cleanCompany.toLowerCase());

    if (target) {
      target.companyName = cleanCompany;
      target.chargeAmount = cleanAmount;
      target.deductionDay = isCustomDate ? cleanDay : config.defaultDeductionDay;
      target.isCustomDate = Boolean(isCustomDate);
      target.billingCycle = cleanCycle;
      target.status = cleanStatus;
      if (notes !== undefined) target.notes = String(notes || "").trim();
      target.updatedAt = new Date().toISOString();
    } else {
      const newRule: PosCompanyRentalRule = {
        id: id || `rental_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
        companyName: cleanCompany,
        chargeAmount: cleanAmount,
        deductionDay: isCustomDate ? cleanDay : config.defaultDeductionDay,
        billingCycle: cleanCycle,
        isCustomDate: Boolean(isCustomDate),
        status: cleanStatus,
        notes: notes ? String(notes).trim() : undefined,
        updatedAt: new Date().toISOString(),
      };
      config.companies.push(newRule);
    }

    // Ensure company exists in DB inventory_companies as well
    try {
      await prisma.inventoryCompany.upsert({
        where: {
          category_name: {
            category: "POS",
            name: cleanCompany.toLowerCase(),
          },
        },
        update: {},
        create: {
          category: "POS",
          name: cleanCompany.toLowerCase(),
          createdBy: userId,
        },
      });
    } catch {
      // non-fatal
    }

    persistPosRentalConfig(config);

    return res.json({
      success: true,
      message: `Rental charges for ${cleanCompany} saved successfully.`,
      data: config,
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message || "Failed to save POS rental charges" });
  }
});

// GET /api/pos/rental-report?month=YYYY-MM (Admin/Staff)
router.get("/rental-report", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const adminOk = await isAdminOrStaff(req.userId!);
    if (!adminOk) {
      return res.status(403).json({ success: false, message: "Access denied." });
    }

    const istMs = Date.now() + 5.5 * 3600 * 1000;
    const istDate = new Date(istMs);
    const defaultMonth = `${istDate.getUTCFullYear()}-${String(istDate.getUTCMonth() + 1).padStart(2, "0")}`;
    const month = String(req.query.month || defaultMonth).trim();
    const currentDay = istDate.getUTCDate();

    const config = await syncAndGetRentalConfig();
    const userRentals = await getUserPosRentals(config);
    const { loadPosRentalHistory } = await import("../services/posRentService");
    const allHistory = loadPosRentalHistory().filter((h) => h.monthKey === month);

    // Also check PostgreSQL WalletTransaction for pos_monthly_rent in this month so DB-debited users always show RECEIVED
    const dbRentTxns = await prisma.walletTransaction.findMany({
      where: {
        type: "pos_monthly_rent",
        description: { contains: `(${month})` },
      },
      select: { toUserId: true, reference: true, createdAt: true },
    });
    const dbRentMap = new Map(dbRentTxns.map((w) => [w.toUserId, w]));

    const rows = userRentals
      .filter((u) => u.posCount > 0 && u.totalRent > 0)
      .map((u) => {
        const successEntry = allHistory.find((h) => h.userId === u.userId && h.status === "success");
        const dbEntry = dbRentMap.get(u.userId);
        const failedEntry = allHistory.find((h) => h.userId === u.userId && h.status === "failed");

        if (successEntry || dbEntry) {
          return {
            userId: u.userId,
            userName: u.userName,
            userEmail: (u as any).userEmail || "",
            userPhone: (u as any).userPhone || "",
            month,
            posCount: u.posCount,
            perPosRent: u.perPosRent,
            totalRent: u.totalRent,
            status: "RECEIVED",
            reason: "Auto-debited from Main Wallet",
            reference: successEntry?.reference || dbEntry?.reference || "—",
            date: successEntry?.createdAt || dbEntry?.createdAt?.toISOString() || null,
          };
        }

        const defaultReason =
          month === defaultMonth && currentDay < (u.deductionDay || 5)
            ? `Scheduled for Day ${u.deductionDay || 5}`
            : "Pending deduction / Not yet run";

        return {
          userId: u.userId,
          userName: u.userName,
          userEmail: (u as any).userEmail || "",
          userPhone: (u as any).userPhone || "",
          month,
          posCount: u.posCount,
          perPosRent: u.perPosRent,
          totalRent: u.totalRent,
          status: "LEFT",
          reason: failedEntry?.reason || defaultReason,
          reference: failedEntry?.reference || "—",
          date: failedEntry?.createdAt || null,
        };
      });

    const receivedRows = rows.filter((r) => r.status === "RECEIVED");
    const leftRows = rows.filter((r) => r.status === "LEFT");

    return res.json({
      success: true,
      month,
      summary: {
        totalExpected: Math.round(rows.reduce((s, r) => s + r.totalRent, 0) * 100) / 100,
        totalCount: rows.length,
        totalMachines: rows.reduce((s, r) => s + r.posCount, 0),
        totalReceived: Math.round(receivedRows.reduce((s, r) => s + r.totalRent, 0) * 100) / 100,
        receivedCount: receivedRows.length,
        totalLeft: Math.round(leftRows.reduce((s, r) => s + r.totalRent, 0) * 100) / 100,
        leftCount: leftRows.length,
      },
      rows,
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message || "Failed to load POS rental report" });
  }
});

// GET /api/pos/rental-history (Admin/Staff)
router.get("/rental-history", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const adminOk = await isAdminOrStaff(req.userId!);
    if (!adminOk) {
      return res.status(403).json({ success: false, message: "Access denied." });
    }
    const { loadPosRentalHistory } = await import("../services/posRentService");
    const items = loadPosRentalHistory();
    return res.json({ success: true, data: items });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message || "Failed to load POS rental history" });
  }
});

// POST /api/pos/rental-deduct-now (Admin Only)
router.post("/rental-deduct-now", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const adminOk = await isAdminOrStaff(req.userId!);
    if (!adminOk) {
      return res.status(403).json({ success: false, message: "Access denied. Only administrators can trigger POS rent deduction." });
    }
    const { runMonthlyPosRentDeduction } = await import("../services/posRentService");
    const result = await runMonthlyPosRentDeduction("ADMIN_MANUAL");
    return res.json({
      success: true,
      message: `POS Rent processed for ${result.monthKey}: ${result.debitedCount} debited (₹${result.totalDebitedAmount.toFixed(2)}), ${result.failedCount} failed, ${result.skippedCount} skipped.`,
      data: result,
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message || "Failed to run POS rent deduction" });
  }
});

// DELETE /api/pos/rental-charges/:id (Admin Only)
router.delete("/rental-charges/:id", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId!;
    const adminOk = await isAdminOrStaff(userId);
    if (!adminOk) {
      return res.status(403).json({ success: false, message: "Access denied. Only administrators can delete rental rules." });
    }

    const { id } = req.params;
    const config = await syncAndGetRentalConfig();
    const prevLen = config.companies.length;
    config.companies = config.companies.filter((c) => c.id !== id);

    if (config.companies.length !== prevLen) {
      persistPosRentalConfig(config);
    }

    return res.json({
      success: true,
      message: "Rental charge rule removed.",
      data: config,
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message || "Failed to delete rental charge rule" });
  }
});

// ─── 4. Legacy In-Memory POS Inventory Routes (Preserved) ────────────────────
router.get("/companies", async (_req, res) => {
  try {
    res.json(inMemoryCompanies);
  } catch (err: any) {
    res.status(500).json({ error: err.message || "Failed to fetch companies" });
  }
});

router.post("/companies", async (req, res) => {
  try {
    const { name } = req.body;
    if (!name || typeof name !== "string") {
      return res.status(400).json({ error: "Company name is required" });
    }
    const upper = name.trim().toUpperCase();
    if (!inMemoryCompanies.includes(upper)) {
      inMemoryCompanies.push(upper);
    }
    res.json({ success: true, company: upper, companies: inMemoryCompanies });
  } catch (err: any) {
    res.status(500).json({ error: err.message || "Failed to add company" });
  }
});

router.get("/inventory", async (_req, res) => {
  try {
    res.json(inMemoryMachines);
  } catch (err: any) {
    res.status(500).json({ error: err.message || "Failed to fetch POS inventory" });
  }
});

router.post("/inventory", async (req, res) => {
  try {
    const { companyName, bankName, serialNumber, tidNumber, midNumber } = req.body;
    if (!serialNumber || !tidNumber || !midNumber) {
      return res.status(400).json({ error: "Serial number, TID, and MID are required" });
    }
    const companyUpper = (companyName || "GENERAL").trim().toUpperCase();
    if (!inMemoryCompanies.includes(companyUpper)) {
      inMemoryCompanies.push(companyUpper);
    }
    const newMachine = {
      id: (inMemoryMachines.length + 1).toString(),
      companyName: companyUpper,
      bankName: bankName || "Axis Bank",
      serialNumber,
      tidNumber,
      midNumber,
      status: "unassigned",
      franchiseName: "-",
      assignToName: "-",
      assignToId: "-",
      assignToPhone: "-",
      createdAt: new Date().toISOString(),
    };
    inMemoryMachines.unshift(newMachine);
    res.json({ success: true, machine: newMachine });
  } catch (err: any) {
    res.status(500).json({ error: err.message || "Failed to register POS machine" });
  }
});

router.post("/inventory/bulk", async (req, res) => {
  try {
    const { items } = req.body;
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: "Invalid or empty machine list" });
    }
    const added: any[] = [];
    for (const item of items) {
      const companyUpper = (item.companyName || "GENERAL").trim().toUpperCase();
      if (!inMemoryCompanies.includes(companyUpper)) {
        inMemoryCompanies.push(companyUpper);
      }
      const newM = {
        id: (inMemoryMachines.length + 1).toString(),
        companyName: companyUpper,
        bankName: item.bankName || "Axis Bank",
        serialNumber: item.serialNumber || `SN-${Date.now()}`,
        tidNumber: item.tidNumber || `TID-${Date.now()}`,
        midNumber: item.midNumber || `MID-${Date.now()}`,
        status: item.status || "unassigned",
        franchiseName: item.franchiseName || "-",
        assignToName: item.assignToName || "-",
        assignToId: item.assignToId || "-",
        assignToPhone: item.assignToPhone || "-",
        createdAt: new Date().toISOString(),
      };
      inMemoryMachines.unshift(newM);
      added.push(newM);
    }
    res.json({ success: true, count: added.length, machines: inMemoryMachines });
  } catch (err: any) {
    res.status(500).json({ error: err.message || "Failed bulk upload" });
  }
});

router.put("/inventory/:id", async (req, res) => {
  try {
    const { id } = req.params;
    const index = inMemoryMachines.findIndex((m) => m.id === id);
    if (index === -1) {
      return res.status(404).json({ error: "Machine not found" });
    }
    inMemoryMachines[index] = { ...inMemoryMachines[index], ...req.body };
    res.json({ success: true, machine: inMemoryMachines[index] });
  } catch (err: any) {
    res.status(500).json({ error: err.message || "Failed to update machine" });
  }
});

router.delete("/inventory/:id", async (req, res) => {
  try {
    const { id } = req.params;
    inMemoryMachines = inMemoryMachines.filter((m) => m.id !== id);
    res.json({ success: true, message: "Machine deleted" });
  } catch (err: any) {
    res.status(500).json({ error: err.message || "Failed to delete machine" });
  }
});

export default router;
