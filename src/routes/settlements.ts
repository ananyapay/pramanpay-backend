import { Router } from "express";
import { prisma } from "../index";
import { requireAuth, AuthRequest } from "../middleware/auth";
import { logSystemActivity } from "./systemLogs";
import { verifyUpstreamHoldReleaseEligibility } from "../services/settlementVerificationService";
import { checkAndReleaseT1DailySettlement } from "../services/payoutCron";
import {
  executeNightCutoffAndT0Conversion,
  resetNightCutoff,
  getIndianTime,
} from "../services/nightCutoffService";
import { runFullSettlementAuditAndReconcile } from "../scripts/auditAndDebitExtraSettlements";

const router = Router();

// Helper to check admin status
async function isAdminUser(userId: string) {
  const roleRow = await prisma.userRole.findFirst({ where: { userId } });
  return roleRow?.role === "admin";
}

// Helper to get or create system config
async function getOrCreateSettlementConfig() {
  let config = await prisma.settlementConfig.findFirst();
  if (!config) {
    config = await prisma.settlementConfig.create({
      data: {
        minSettlementAmount: 100,
        maxSettlementAmount: 500000,
        settlementFeeType: "flat",
        settlementFeeValue: 5,
        autoSettlementEnabled: false,
        settlementSchedule: "instant",
      },
    });
  }
  return config;
}

// ─── 1. GET /api/settlements/summary ──────────────────────────────────────────
router.get("/summary", requireAuth, async (req: AuthRequest, res) => {
  try {
    const requesterId = req.userId!;
    const isAdm = await isAdminUser(requesterId);
    const targetUserId = (req.query.userId as string) || (isAdm ? "" : requesterId);

    const isGlobal = isAdm && !targetUserId;
    const filterUser = targetUserId || requesterId;

    let mainBalance = 0;
    let t1Balance = 0;
    let totalHoldAmount = 0;
    let activeHoldsCount = 0;
    let pendingSettlementAmount = 0;
    let totalSettledAmount = 0;
    let completedSettlementsCount = 0;
    let kycStatus = "approved";
    let profile: any = null;

    if (isGlobal) {
      // Platform-wide aggregation for admin dashboard
      const allWallets = await prisma.wallet.findMany();
      mainBalance = allWallets.reduce((acc, w) => acc + Number(w.balance || 0), 0);
      t1Balance = allWallets.reduce((acc, w) => acc + Number(w.t1Balance || 0), 0);

      const activeHolds = await prisma.settlementHold.findMany({
        where: {
          status: "active",
          NOT: [
            { reason: { startsWith: "ADMIN_WALLET_HOLD" } },
            { reason: { startsWith: "ADMIN_HOLD" } },
            { reason: { contains: "Admin Hold" } },
          ],
        },
      });
      totalHoldAmount = activeHolds.reduce((acc, h) => acc + Number(h.amount), 0);
      activeHoldsCount = activeHolds.length;

      // Pending settlements are active holds + T1 wallet balance waiting to settle
      pendingSettlementAmount = Math.max(t1Balance, totalHoldAmount);

      const [settledPos, completedSettlements] = await Promise.all([
        prisma.posTransaction.findMany({
          where: {
            OR: [
              { settlementType: "T0", walletCredited: true },
              { settlementStatus: "SETTLED" },
            ],
          },
        }),
        prisma.settlementRequest.findMany({ where: { status: "completed" } }),
      ]);

      const posSettledTotal = settledPos.reduce((acc, p) => acc + Number(p.netCreditAmount || p.amount || 0), 0);
      const reqSettledTotal = completedSettlements.reduce((acc, s) => acc + Number(s.netAmount || s.amount || 0), 0);
      totalSettledAmount = posSettledTotal + reqSettledTotal;
      completedSettlementsCount = settledPos.length + completedSettlements.length;
    } else {
      // Specific merchant / retailer summary
      const wallet = await prisma.wallet.findUnique({ where: { userId: filterUser } });
      profile = await prisma.profile.findUnique({ where: { userId: filterUser } });
      mainBalance = Number(wallet?.balance || 0);
      t1Balance = Number(wallet?.t1Balance || 0);
      kycStatus = profile?.kycStatus || "approved";

      const activeHolds = await prisma.settlementHold.findMany({
        where: {
          userId: filterUser,
          status: "active",
          NOT: [
            { reason: { startsWith: "ADMIN_WALLET_HOLD" } },
            { reason: { startsWith: "ADMIN_HOLD" } },
            { reason: { contains: "Admin Hold" } },
          ],
        },
      });
      totalHoldAmount = activeHolds.reduce((acc, h) => acc + Number(h.amount), 0);
      activeHoldsCount = activeHolds.length;

      pendingSettlementAmount = Math.max(t1Balance, totalHoldAmount);

      const [settledPos, completedSettlements] = await Promise.all([
        prisma.posTransaction.findMany({
          where: {
            userId: filterUser,
            OR: [
              { settlementType: "T0", walletCredited: true },
              { settlementStatus: "SETTLED" },
            ],
          },
        }),
        prisma.settlementRequest.findMany({ where: { userId: filterUser, status: "completed" } }),
      ]);

      const posSettledTotal = settledPos.reduce((acc, p) => acc + Number(p.netCreditAmount || p.amount || 0), 0);
      const reqSettledTotal = completedSettlements.reduce((acc, s) => acc + Number(s.netAmount || s.amount || 0), 0);
      totalSettledAmount = posSettledTotal + reqSettledTotal;
      completedSettlementsCount = settledPos.length + completedSettlements.length;
    }

    const availableForSettlement = mainBalance;
    const config = await getOrCreateSettlementConfig();

    res.json({
      mainBalance,
      availableForSettlement,
      pendingSettlementAmount,
      totalHoldAmount,
      activeHoldsCount,
      totalSettledAmount,
      completedSettlementsCount,
      t1Balance,
      bankDetails: {
        bankName: profile?.bankName || "",
        accountNumber: profile?.bankAccountNumber || "",
        ifsc: profile?.bankIfsc || "",
        accountHolder: profile?.bankAccountHolder || profile?.fullName || "",
      },
      kycStatus,
      config: {
        minSettlementAmount: Number(config.minSettlementAmount),
        maxSettlementAmount: Number(config.maxSettlementAmount),
        settlementFee: Number(config.settlementFeeValue),
        settlementFeeType: config.settlementFeeType,
        settlementFeeValue: Number(config.settlementFeeValue),
        autoSettlementEnabled: (config as any).autoSettlementEnabled ?? true,
        settlementSchedule: (config as any).settlementSchedule || "11:30 AM",
      },
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ─── 2. GET /api/settlements/history ──────────────────────────────────────────
router.get("/history", requireAuth, async (req: AuthRequest, res) => {
  try {
    const userId = req.userId!;
    const isAdm = await isAdminUser(userId);

    const statusFilter = req.query.status as string;
    const search = (req.query.search as string || "").trim().toLowerCase();
    const filterUserId = req.query.userId as string;

    const page = parseInt((req.query.page as string) || "1", 10);
    const limit = parseInt((req.query.limit as string) || "20", 10);
    const skip = (page - 1) * limit;

    const whereClause: any = {};

    if (isAdm && filterUserId) {
      whereClause.userId = filterUserId;
    } else if (!isAdm) {
      whereClause.userId = userId;
    }

    if (statusFilter && statusFilter !== "all") {
      whereClause.status = statusFilter;
    }

    if (search) {
      whereClause.OR = [
        { referenceId: { contains: search, mode: "insensitive" } },
        { bankAccountNumber: { contains: search, mode: "insensitive" } },
        { bankName: { contains: search, mode: "insensitive" } },
      ];
    }

    const [total, items] = await prisma.$transaction([
      prisma.settlementRequest.count({ where: whereClause }),
      prisma.settlementRequest.findMany({
        where: whereClause,
        orderBy: { createdAt: "desc" },
        skip,
        take: limit,
      }),
    ]);

    // Attach user profile info if admin
    let mappedItems = items;
    if (isAdm) {
      const userIds = Array.from(new Set(items.map((i) => i.userId)));
      const profiles = await prisma.profile.findMany({
        where: { userId: { in: userIds } },
      });
      const authUsers = await prisma.authUser.findMany({
        where: { userId: { in: userIds } },
      });

      const profileMap = new Map(profiles.map((p) => [p.userId, p]));
      const authMap = new Map(authUsers.map((a) => [a.userId, a]));

      mappedItems = items.map((item) => {
        const p = profileMap.get(item.userId);
        const a = authMap.get(item.userId);
        return {
          ...item,
          userName: p?.fullName || a?.email || "Unknown User",
          userEmail: a?.email || "",
          userPhone: p?.phone || "",
        } as any;
      });
    }

    res.json({
      items: mappedItems,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ─── 3. POST /api/settlements/request ─────────────────────────────────────────
router.post("/request", requireAuth, async (req: AuthRequest, res) => {
  const { amount, payoutMode, remarks } = req.body;
  const requestedAmount = Number(amount);

  if (!requestedAmount || requestedAmount <= 0) {
    return res.status(400).json({ error: "Invalid settlement amount" });
  }

  const mode = payoutMode || "bank_transfer";

  try {
    const userId = req.userId!;
    const profile = await prisma.profile.findUnique({ where: { userId } });

    // KYC Check
    if (profile?.kycStatus !== "approved") {
      return res.status(400).json({
        error: "Settlement request failed: Your KYC must be approved before requesting settlements.",
      });
    }

    // Bank Account details check if bank transfer
    if (mode === "bank_transfer" && (!profile?.bankAccountNumber || !profile?.bankIfsc)) {
      return res.status(400).json({
        error: "Bank details missing: Please update your Bank Account Number & IFSC in profile settings.",
      });
    }

    // Config checks
    const config = await getOrCreateSettlementConfig();
    const minAmt = Number(config.minSettlementAmount);
    const maxAmt = Number(config.maxSettlementAmount);

    if (requestedAmount < minAmt) {
      return res.status(400).json({
        error: `Minimum settlement amount allowed is ₹${minAmt}`,
      });
    }
    if (requestedAmount > maxAmt) {
      return res.status(400).json({
        error: `Maximum settlement amount allowed per transaction is ₹${maxAmt}`,
      });
    }

    // Calculate fee
    let fee = 0;
    if (config.settlementFeeType === "percent") {
      fee = (requestedAmount * Number(config.settlementFeeValue)) / 100;
    } else {
      fee = Number(config.settlementFeeValue);
    }
    const netAmount = Math.max(0, requestedAmount - fee);

    // Check Wallet & Hold balance
    const wallet = await prisma.wallet.findUnique({ where: { userId } });
    const currentBalance = Number(wallet?.balance ?? 0);

    const activeHolds = await prisma.settlementHold.findMany({
      where: { userId, status: "active" },
    });
    const totalHold = activeHolds.reduce((acc, h) => acc + Number(h.amount), 0);
    const availableBalance = Math.max(0, currentBalance - totalHold);

    if (requestedAmount > availableBalance) {
      return res.status(400).json({
        error: `Insufficient available balance. Balance: ₹${currentBalance}, Active Holds: ₹${totalHold}, Available: ₹${availableBalance}`,
      });
    }

    // Double Submission Guard: Check for identical settlement request within 2 minutes
    const recentDuplicate = await prisma.settlementRequest.findFirst({
      where: {
        userId,
        amount: requestedAmount,
        createdAt: { gte: new Date(Date.now() - 2 * 60 * 1000) },
      },
    });
    if (recentDuplicate) {
      return res.status(429).json({
        error: "Duplicate settlement blocked: An identical settlement request was submitted less than 2 minutes ago. Please wait 2 minutes.",
      });
    }

    const newBalance = currentBalance - requestedAmount;
    const initialStatus = config.autoSettlementEnabled ? "completed" : "pending";
    const refId = `SETTLE_${Date.now()}_${Math.floor(1000 + Math.random() * 9000)}`;

    const [updatedWallet, settlementReq, walletTxn] = await prisma.$transaction([
      prisma.wallet.update({
        where: { userId },
        data: { balance: newBalance },
      }),
      prisma.settlementRequest.create({
        data: {
          userId,
          amount: requestedAmount,
          fee,
          netAmount,
          settlementType: "manual",
          payoutMode: mode,
          status: initialStatus,
          bankName: profile?.bankName || null,
          bankAccountNumber: profile?.bankAccountNumber || null,
          bankIfsc: profile?.bankIfsc || null,
          bankAccountHolder: profile?.bankAccountHolder || profile?.fullName || null,
          referenceId: refId,
          remarks: remarks || "Settlement request submitted",
          processedAt: config.autoSettlementEnabled ? new Date() : null,
        },
      }),
      prisma.walletTransaction.create({
        data: {
          toUserId: userId,
          amount: requestedAmount,
          type: "settlement_deduction",
          description: `Settlement request (${refId}) - Fee: ₹${fee.toFixed(2)}, Net Payout: ₹${netAmount.toFixed(2)}`,
          toBalanceAfter: newBalance,
          createdBy: userId,
        },
      }),
    ]);

    // Create Audit Log
    await prisma.settlementAuditLog.create({
      data: {
        settlementId: settlementReq.id,
        userId,
        actionBy: userId,
        action: "REQUEST_CREATED",
        details: JSON.stringify({
          amount: requestedAmount,
          fee,
          netAmount,
          payoutMode: mode,
          status: initialStatus,
          referenceId: refId,
        }),
      },
    });

    await logSystemActivity({
      userId,
      action: "SETTLEMENT_REQUESTED",
      module: "SETTLEMENTS",
      severity: "info",
      details: { amount: requestedAmount, fee, netAmount, payoutMode: mode, referenceId: refId, status: initialStatus },
    });

    // Send Notification
    await prisma.notification.create({
      data: {
        userId,
        title: initialStatus === "completed" ? "Settlement Processed ✓" : "Settlement Requested",
        message: initialStatus === "completed"
          ? `Your settlement of ₹${requestedAmount} (Net: ₹${netAmount}) has been processed successfully.`
          : `Your settlement request of ₹${requestedAmount} has been submitted for approval.`,
        type: "success",
      },
    });

    res.json({
      message: "Settlement request submitted successfully",
      settlement: settlementReq,
      newBalance,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ─── 4. GET /api/settlements/holds ─────────────────────────────────────────────
router.get("/holds", requireAuth, async (req: AuthRequest, res) => {
  try {
    const userId = req.userId!;
    const isAdm = await isAdminUser(userId);
    const filterUserId = req.query.userId as string;

    const whereClause: any = {
      NOT: [
        { reason: { startsWith: "ADMIN_WALLET_HOLD" } },
        { reason: { startsWith: "ADMIN_HOLD" } },
        { reason: { contains: "Admin Hold" } },
      ],
    };
    if (isAdm && filterUserId) {
      whereClause.userId = filterUserId;
    } else if (!isAdm) {
      whereClause.userId = userId;
    }

    const holds = await prisma.settlementHold.findMany({
      where: whereClause,
      orderBy: { createdAt: "desc" },
    });

    const userIds = Array.from(new Set(holds.map((h) => h.userId).filter(Boolean)));
    const profiles = userIds.length > 0 ? await prisma.profile.findMany({ where: { userId: { in: userIds } } }) : [];
    const roles = userIds.length > 0 ? await prisma.userRole.findMany({ where: { userId: { in: userIds } } }) : [];
    const profMap = new Map<string, any>(profiles.map((p) => [p.userId, p]));
    const roleMap = new Map<string, string>(roles.map((r) => [r.userId, (r.role || "retailer").replace(/_/g, " ").toUpperCase()]));

    const isUuid = (val: string) =>
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(val || "").trim());

    // Extract transaction IDs and order IDs from hold reasons
    const posTxnIds: string[] = [];
    const pgOrderIds: string[] = [];

    holds.forEach((h) => {
      const r = String(h.reason || "");
      const pm = r.match(/Txn\s+([A-Za-z0-9_-]+)/i);
      if (pm && pm[1]) posTxnIds.push(pm[1].trim());

      const om = r.match(/Order\s+([A-Za-z0-9_-]+)/i);
      if (om && om[1]) pgOrderIds.push(om[1].trim());
    });

    const [posTxns, pgTxns, walletTxns] = await Promise.all([
      posTxnIds.length > 0
        ? prisma.posTransaction.findMany({ where: { txnId: { in: posTxnIds } } })
        : Promise.resolve([]),
      pgOrderIds.length > 0
        ? prisma.transaction.findMany({
            where: {
              OR: [
                { clientRefId: { in: pgOrderIds } },
                { refId: { in: pgOrderIds } },
                ...pgOrderIds.filter(isUuid).map((id) => ({ id })),
              ],
            },
          })
        : Promise.resolve([]),
      userIds.length > 0
        ? prisma.walletTransaction.findMany({
            where: {
              OR: [
                { reference: { in: [...posTxnIds, ...pgOrderIds] } },
                { toUserId: { in: userIds } },
              ],
            },
            take: 200,
          })
        : Promise.resolve([]),
    ]);

    const posMap = new Map(posTxns.map((p) => [p.txnId, p]));
    const pgMap = new Map<string, any>();
    pgTxns.forEach((t) => {
      if (t.clientRefId) pgMap.set(t.clientRefId, t);
      if (t.refId) pgMap.set(t.refId, t);
      if (t.id) pgMap.set(t.id, t);
    });
    const wtMap = new Map(walletTxns.map((w) => [w.reference, w]));

    const enriched = holds.map((h) => {
      const p = profMap.get(h.userId);
      const rStr = String(h.reason || "");
      const posMatch = rStr.match(/Txn\s+([A-Za-z0-9_-]+)/i);
      const pgMatch = rStr.match(/Order\s+([A-Za-z0-9_-]+)/i);

      const isPgHold = Boolean(pgMatch) || rStr.toUpperCase().includes("PG");
      const txnId = posMatch ? posMatch[1] : "";
      const orderId = pgMatch ? pgMatch[1] : "";

      const pos = txnId ? posMap.get(txnId) : null;
      const pgTxn = orderId ? pgMap.get(orderId) : null;
      const wt = (txnId && wtMap.get(txnId)) || (orderId && wtMap.get(orderId)) || null;

      let service: "PG" | "POS" = isPgHold ? "PG" : "POS";
      let gateway: "pg1" | "pg2" | "pos" = "pos";
      let gatewayLabel = "POS";

      if (isPgHold) {
        service = "PG";
        const isPg2 =
          String(pgTxn?.provider || "").toLowerCase() === "cs_pg2" ||
          String(pgTxn?.provider || "").toLowerCase().includes("chalo") ||
          String(pgTxn?.category || "").includes("CS PG2") ||
          String(pgTxn?.category || "").includes("PG 2");
        gateway = isPg2 ? "pg2" : "pg1";
        gatewayLabel = isPg2 ? "CS PG2" : "CO PG1";
      }

      const grossAmount = pos
        ? Number(pos.amount || 0)
        : pgTxn
        ? Number(pgTxn.amount || 0)
        : Number(h.amount || 0);

      const chargeAmount = pos
        ? Number(pos.chargeAmount || 0)
        : grossAmount > Number(h.amount)
        ? Math.round((grossAmount - Number(h.amount)) * 100) / 100
        : 0;

      const netAmount = Number(h.amount || (pos ? pos.netCreditAmount : grossAmount - chargeAmount) || 0);

      const closingBalance = wt ? Number(wt.toBalanceAfter ?? 0) : 0;
      const openingBalance = closingBalance;

      let beneficiary = "Hold Balance";
      if (service === "PG") {
        beneficiary = pgTxn?.beneficiary || `${gatewayLabel} Wallet`;
      } else if (pos) {
        const cardPan = pos.formattedPan ? `**** ${pos.formattedPan}` : pos.paymentCardBrand ? `${pos.paymentCardBrand}` : "**** *xxxxxx";
        beneficiary = `Card ${cardPan}`;
      }

      const rrn =
        (service === "PG" ? pgTxn?.clientRefId || pgTxn?.refId || orderId : pos?.rrNumber || txnId) ||
        h.id.slice(0, 8);

      const rawTxnStatus = String(
        (service === "PG" ? pgTxn?.status : pos?.status) || (h.status === "active" ? "AUTHORIZED" : "RELEASED")
      ).toUpperCase();

      return {
        ...h,
        uid: p?.userId ? "PF" + p.userId.slice(-5).toUpperCase() : "PF0001",
        userName: p?.fullName || "User",
        userPhone: p?.phone || "-",
        userEmail: p?.email || "-",
        userUid: p?.userId ? p.userId.slice(0, 8).toUpperCase() : "PP0001",
        userRole: roleMap.get(h.userId) || "RETAILER",
        service,
        gateway,
        gatewayLabel,
        openingBalance,
        grossAmount,
        chargeAmount,
        netAmount,
        closingBalance,
        settlementType: "T1",
        settlementStatus: h.status === "active" ? "ON_HOLD" : "SETTLED",
        txnStatus: rawTxnStatus,
        reference: rrn,
        beneficiary,
        isHold: h.status === "active",
      };
    });

    // Apply Service and Gateway query filters if provided
    const serviceFilter = String(req.query.service || "").toLowerCase();
    const gatewayFilter = String(req.query.gateway || "").toLowerCase();

    let filtered = enriched;
    if (serviceFilter === "pg") {
      filtered = filtered.filter((h) => h.service === "PG");
    } else if (serviceFilter === "pos") {
      filtered = filtered.filter((h) => h.service === "POS");
    }

    if (gatewayFilter === "pg1") {
      filtered = filtered.filter((h) => h.gateway === "pg1");
    } else if (gatewayFilter === "pg2") {
      filtered = filtered.filter((h) => h.gateway === "pg2");
    }

    res.json(filtered);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ─── 4b. GET /api/settlements/pg-summary ───────────────────────────────────────
router.get("/pg-summary", requireAuth, async (req: AuthRequest, res) => {
  try {
    const userId = req.userId!;
    const isAdm = await isAdminUser(userId);

    const holdWhere: any = {};
    const txnWhere: any = {
      serviceType: { in: ["pg", "payin"] },
    };

    if (!isAdm) {
      holdWhere.userId = userId;
      txnWhere.userId = userId;
    }

    const [allHolds, allPgTxns, wallet] = await Promise.all([
      prisma.settlementHold.findMany({ where: holdWhere }),
      prisma.transaction.findMany({
        where: txnWhere,
        select: { id: true, amount: true, status: true, provider: true, category: true, createdAt: true },
      }),
      prisma.wallet.findUnique({ where: { userId } }),
    ]);

    // Filter holds that belong to PG
    const pgHolds = allHolds.filter((h) => {
      const r = String(h.reason || "").toUpperCase();
      return r.includes("PG") || r.includes("ORDER");
    });

    const activePgHolds = pgHolds.filter((h) => h.status === "active");
    const releasedPgHolds = pgHolds.filter((h) => h.status !== "active");

    const totalHoldAmount = activePgHolds.reduce((acc, h) => acc + Number(h.amount || 0), 0);
    const activeHoldsCount = activePgHolds.length;

    const totalSettledAmount = releasedPgHolds.reduce((acc, h) => acc + Number(h.amount || 0), 0);
    const completedSettlementsCount = releasedPgHolds.length;

    // Gateway breakdown for PG1 vs PG2
    let pg1ActiveAmount = 0;
    let pg1ActiveCount = 0;
    let pg2ActiveAmount = 0;
    let pg2ActiveCount = 0;

    activePgHolds.forEach((h) => {
      const r = String(h.reason || "").toLowerCase();
      const isPg2 = r.includes("cs_pg2") || r.includes("pg2") || r.includes("chalo");
      const amt = Number(h.amount || 0);
      if (isPg2) {
        pg2ActiveAmount += amt;
        pg2ActiveCount++;
      } else {
        pg1ActiveAmount += amt;
        pg1ActiveCount++;
      }
    });

    // Total successful PG volume
    const successfulTxns = allPgTxns.filter((t) => ["success", "completed", "authorized", "settled", "approved"].includes(String(t.status || "").toLowerCase()));
    const totalPgVolume = successfulTxns.reduce((acc, t) => acc + Number(t.amount || 0), 0);
    const totalPgCount = successfulTxns.length;

    let pg1Volume = 0;
    let pg1Count = 0;
    let pg2Volume = 0;
    let pg2Count = 0;

    successfulTxns.forEach((t) => {
      const prov = String(t.provider || "").toLowerCase();
      const cat = String(t.category || "").toLowerCase();
      const isPg2 = prov === "cs_pg2" || prov.includes("chalo") || cat.includes("cs pg2") || cat.includes("pg 2");
      const amt = Number(t.amount || 0);
      if (isPg2) {
        pg2Volume += amt;
        pg2Count++;
      } else {
        pg1Volume += amt;
        pg1Count++;
      }
    });

    res.json({
      mainBalance: Number(wallet?.balance || 0),
      t1Balance: Number(wallet?.t1Balance || 0),
      availableForSettlement: Number(wallet?.balance || 0),
      totalHoldAmount,
      activeHoldsCount,
      totalSettledAmount,
      completedSettlementsCount,
      pg1ActiveAmount,
      pg1ActiveCount,
      pg2ActiveAmount,
      pg2ActiveCount,
      totalPgVolume,
      totalPgCount,
      pg1Volume,
      pg1Count,
      pg2Volume,
      pg2Count,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ─── 4c. GET /api/settlements/pos-summary ───────────────────────────────────────
router.get("/pos-summary", requireAuth, async (req: AuthRequest, res) => {
  try {
    const userId = req.userId!;
    const isAdm = await isAdminUser(userId);

    const holdWhere: any = {};
    const posWhere: any = {};

    if (!isAdm) {
      holdWhere.userId = userId;
      posWhere.userId = userId;
    }

    const [allHolds, allPosTxns, wallet] = await Promise.all([
      prisma.settlementHold.findMany({ where: holdWhere }),
      prisma.posTransaction.findMany({ where: posWhere }),
      prisma.wallet.findUnique({ where: { userId } }),
    ]);

    // Filter holds that belong strictly to POS (Exclude PG and Admin Manual Wallet Holds)
    const posHolds = allHolds.filter((h) => {
      const r = String(h.reason || "").toUpperCase();
      const isPg = r.includes("PG") || r.includes("ORDER");
      const isAdminHold = r.startsWith("ADMIN_WALLET_HOLD") || r.startsWith("ADMIN_HOLD");
      return !isPg && !isAdminHold;
    });

    const activePosHolds = posHolds.filter((h) => h.status === "active");
    const releasedPosHolds = posHolds.filter((h) => h.status !== "active");

    const totalHoldAmount = activePosHolds.reduce((acc, h) => acc + Number(h.amount || 0), 0);
    const activeHoldsCount = activePosHolds.length;

    // Settled POS transactions
    const settledPosTxns = allPosTxns.filter((p) => p.settlementStatus === "SETTLED" || (p.settlementType === "T0" && p.walletCredited));
    const totalSettledAmount = settledPosTxns.reduce((acc, p) => acc + Number(p.netCreditAmount || p.amount || 0), 0);
    const completedSettlementsCount = settledPosTxns.length;

    // Successful POS volume
    const successfulPosTxns = allPosTxns.filter((p) => ["SUCCESS", "COMPLETED", "AUTHORIZED", "SETTLED", "APPROVED"].includes(String(p.status || "").toUpperCase()));
    const totalPosVolume = successfulPosTxns.reduce((acc, p) => acc + Number(p.amount || 0), 0);
    const totalPosCount = successfulPosTxns.length;

    // T0 vs T1 breakdown
    const t0Txns = successfulPosTxns.filter((p) => (p.settlementType || "T0") === "T0");
    const t1Txns = successfulPosTxns.filter((p) => (p.settlementType || "T0") === "T1");
    const t0Volume = t0Txns.reduce((acc, p) => acc + Number(p.amount || 0), 0);
    const t1Volume = t1Txns.reduce((acc, p) => acc + Number(p.amount || 0), 0);

    res.json({
      success: true,
      mainBalance: Number(wallet?.balance || 0),
      t1Balance: Number(wallet?.t1Balance || 0),
      availableForSettlement: Number(wallet?.balance || 0),
      totalHoldAmount,
      activeHoldsCount,
      totalSettledAmount,
      completedSettlementsCount,
      totalPosVolume,
      totalPosCount,
      t0Volume,
      t0Count: t0Txns.length,
      t1Volume,
      t1Count: t1Txns.length,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ─── 5. POST /api/settlements/holds ────────────────────────────────────────────
router.post("/holds", requireAuth, async (req: AuthRequest, res) => {
  try {
    const adminId = req.userId!;
    const isAdm = await isAdminUser(adminId);
    if (!isAdm) return res.status(403).json({ error: "Only admins can place settlement holds." });

    const { targetUserId, amount, reason } = req.body;
    const holdAmount = Number(amount);

    if (!targetUserId || !holdAmount || holdAmount <= 0 || !reason) {
      return res.status(400).json({ error: "Target user ID, valid amount, and reason are required." });
    }

    const hold = await prisma.settlementHold.create({
      data: {
        userId: targetUserId,
        amount: holdAmount,
        reason,
        status: "active",
        placedBy: adminId,
      },
    });

    // Audit Log
    await prisma.settlementAuditLog.create({
      data: {
        userId: targetUserId,
        actionBy: adminId,
        action: "HOLD_PLACED",
        details: JSON.stringify({ holdId: hold.id, amount: holdAmount, reason }),
      },
    });

    await logSystemActivity({
      userId: adminId,
      action: "SETTLEMENT_HOLD_PLACED",
      module: "SETTLEMENTS",
      severity: "warning",
      details: { targetUserId, holdId: hold.id, amount: holdAmount, reason },
    });

    // Notification
    await prisma.notification.create({
      data: {
        userId: targetUserId,
        title: "Settlement Hold Placed ⚠️",
        message: `A settlement hold of ₹${holdAmount} was placed on your account. Reason: ${reason}`,
        type: "warning",
      },
    });

    res.json({ message: "Settlement hold placed successfully", hold });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ─── 6. POST /api/settlements/holds/:id/release ───────────────────────────────
router.post("/holds/:id/release", requireAuth, async (req: AuthRequest, res) => {
  try {
    const adminId = req.userId!;
    const isAdm = await isAdminUser(adminId);
    if (!isAdm) return res.status(403).json({ error: "Only admins can release settlement holds." });

    const holdId = req.params.id;
    const hold = await prisma.settlementHold.findUnique({ where: { id: holdId } });

    if (!hold) return res.status(404).json({ error: "Settlement hold record not found." });
    if (hold.status === "released") return res.status(400).json({ error: "Hold is already released." });

    // Strict T+1 Rule: Under NO circumstance can a same-day hold be released on the same day!
    const istNow = new Date(Date.now() + (330 * 60 * 1000));
    const todayDateStr = istNow.toISOString().slice(0, 10);
    const [y, m, d] = todayDateStr.split("-").map(Number);
    const todayStartIstInUtc = new Date(Date.UTC(y, m - 1, d, 0, 0, 0) - (330 * 60 * 1000));

    if (new Date(hold.createdAt) >= todayStartIstInUtc) {
      return res.status(400).json({
        success: false,
        error: "Strict T+1 Rule Enforced: This hold was created today. T+1 holds can ONLY be settled on next day (T+1). It will mature and auto-settle tomorrow after 11:30 AM IST.",
      });
    }

    // Strict Rule: Upstream provider response must confirm settlement before release
    const verification = await verifyUpstreamHoldReleaseEligibility(hold);
    if (!verification.canRelease) {
      return res.status(400).json({
        success: false,
        error: `Strict Rule Enforced: Upstream provider has not released/settled this transaction yet. Upstream status: '${verification.upstreamStatus}'. (${verification.reason}). Hold will ONLY be released after positive upstream confirmation.`,
        upstreamStatus: verification.upstreamStatus,
        details: verification.reason,
      });
    }

    const updatedHold = await prisma.settlementHold.update({
      where: { id: holdId },
      data: {
        status: "released",
        releasedBy: adminId,
        releasedAt: new Date(),
      },
    });

    const releaseAmt = Number(hold.amount);
    const wallet = await prisma.wallet.findUnique({ where: { userId: hold.userId } });
    if (wallet && releaseAmt > 0) {
      const curT1 = Number(wallet.t1Balance || 0);
      const deductFromT1 = Math.min(curT1, releaseAmt);
      const newT1 = Math.max(0, curT1 - deductFromT1);
      const newBal = Number(wallet.balance) + releaseAmt;
      await prisma.$transaction([
        prisma.wallet.update({
          where: { userId: hold.userId },
          data: { t1Balance: newT1, balance: newBal },
        }),
        prisma.walletTransaction.create({
          data: {
            toUserId: hold.userId,
            amount: releaseAmt,
            type: "hold_release_credit",
            description: `Settlement Hold Released (${hold.reason}) - ₹${releaseAmt} credited to usable balance`,
            toBalanceAfter: newBal,
            createdBy: adminId,
            reference: hold.id,
          },
        }),
      ]);
    }

    const txnMatch = String(hold.reason || "").match(/Txn\s+([A-Za-z0-9_-]+)/i);
    if (txnMatch?.[1]) {
      await prisma.posTransaction
        .updateMany({
          where: { txnId: txnMatch[1] },
          data: { settlementStatus: "SETTLED" },
        })
        .catch(() => {});
    }

    // Audit Log
    await prisma.settlementAuditLog.create({
      data: {
        userId: hold.userId,
        actionBy: adminId,
        action: "HOLD_RELEASED",
        details: JSON.stringify({ holdId, amount: Number(hold.amount) }),
      },
    });

    await logSystemActivity({
      userId: adminId,
      action: "SETTLEMENT_HOLD_RELEASED",
      module: "SETTLEMENTS",
      severity: "info",
      details: { targetUserId: hold.userId, holdId, amount: Number(hold.amount) },
    });

    // Notification
    await prisma.notification.create({
      data: {
        userId: hold.userId,
        title: "Settlement Hold Released ✓",
        message: `Your settlement hold of ₹${Number(hold.amount)} has been released.`,
        type: "success",
      },
    });

    res.json({ message: "Hold released successfully", hold: updatedHold });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ─── 6b. GET /api/settlements/holds/:id/verify-upstream ──────────────────────────
router.get("/holds/:id/verify-upstream", requireAuth, async (req: AuthRequest, res) => {
  try {
    const holdId = req.params.id;
    const hold = await prisma.settlementHold.findUnique({ where: { id: holdId } });
    if (!hold) return res.status(404).json({ error: "Settlement hold record not found." });

    const verification = await verifyUpstreamHoldReleaseEligibility(hold);
    return res.json({
      success: true,
      holdId,
      canRelease: verification.canRelease,
      upstreamSettled: verification.upstreamSettled,
      upstreamStatus: verification.upstreamStatus,
      serviceType: verification.serviceType,
      referenceId: verification.referenceId,
      reason: verification.reason,
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message || "Failed to verify upstream status" });
  }
});

// ─── 7. POST /api/settlements/:id/process ──────────────────────────────────────
router.post("/:id/process", requireAuth, async (req: AuthRequest, res) => {
  try {
    const adminId = req.userId!;
    const isAdm = await isAdminUser(adminId);
    if (!isAdm) return res.status(403).json({ error: "Only admins can process settlement requests." });

    const settlementId = req.params.id;
    const { action, referenceId, failureReason, remarks } = req.body;

    const request = await prisma.settlementRequest.findUnique({ where: { id: settlementId } });
    if (!request) return res.status(404).json({ error: "Settlement request not found." });

    if (request.status === "completed" || request.status === "failed") {
      return res.status(400).json({ error: `Settlement request is already ${request.status}.` });
    }

    // Atomic Status Lock: Ensures this settlement cannot be completed or refunded twice
    const atomicLock = await prisma.settlementRequest.updateMany({
      where: { id: settlementId, status: { in: ["pending", "processing"] } },
      data: {
        status: action === "complete" ? "completed" : "failed",
        referenceId: action === "complete" ? (referenceId || request.referenceId) : request.referenceId,
        failureReason: action === "reject" ? (failureReason || "Rejected by administrator") : null,
        remarks: remarks || request.remarks,
        processedBy: adminId,
        processedAt: new Date(),
      },
    });

    if (atomicLock.count === 0) {
      return res.status(409).json({ error: "Settlement request is already processed or completed by another administrator." });
    }

    if (action === "complete") {
      const updatedReq = await prisma.settlementRequest.findUnique({ where: { id: settlementId } });

      await prisma.settlementAuditLog.create({
        data: {
          settlementId,
          userId: request.userId,
          actionBy: adminId,
          action: "COMPLETED",
          details: JSON.stringify({ referenceId, remarks, netAmount: Number(request.netAmount) }),
        },
      });

      await logSystemActivity({
        userId: adminId,
        action: "SETTLEMENT_COMPLETED",
        module: "SETTLEMENTS",
        severity: "info",
        details: { settlementId, targetUserId: request.userId, referenceId, remarks, netAmount: Number(request.netAmount) },
      });

      await prisma.notification.create({
        data: {
          userId: request.userId,
          title: "Settlement Completed ✓",
          message: `Your settlement of ₹${request.amount} (Net Payout: ₹${request.netAmount}) has been completed. Ref UTR: ${referenceId || "N/A"}`,
          type: "success",
        },
      });

      return res.json({ message: "Settlement marked as completed", settlement: updatedReq });
    } else if (action === "reject") {
      // Refund wallet balance (guaranteed to run exactly once)
      const wallet = await prisma.wallet.findUnique({ where: { userId: request.userId } });
      const refundAmount = Number(request.amount);
      const newBalance = Number(wallet?.balance ?? 0) + refundAmount;

      await prisma.$transaction([
        prisma.wallet.update({
          where: { userId: request.userId },
          data: { balance: newBalance },
        }),
        prisma.walletTransaction.create({
          data: {
            toUserId: request.userId,
            amount: refundAmount,
            type: "settlement_refund",
            description: `Settlement Request Refund (${request.referenceId}) - Reason: ${failureReason || "Rejected"}`,
            toBalanceAfter: newBalance,
            createdBy: adminId,
          },
        }),
      ]);

      const updatedReq = await prisma.settlementRequest.findUnique({ where: { id: settlementId } });

      await prisma.settlementAuditLog.create({
        data: {
          settlementId,
          userId: request.userId,
          actionBy: adminId,
          action: "REJECTED",
          details: JSON.stringify({ failureReason, refundAmount }),
        },
      });

      await logSystemActivity({
        userId: adminId,
        action: "SETTLEMENT_REJECTED",
        module: "SETTLEMENTS",
        severity: "warning",
        details: { settlementId, targetUserId: request.userId, failureReason, refundAmount },
      });

      await prisma.notification.create({
        data: {
          userId: request.userId,
          title: "Settlement Request Rejected ❌",
          message: `Your settlement request of ₹${refundAmount} was rejected. Amount has been refunded to your wallet. Reason: ${failureReason || "N/A"}`,
          type: "error",
        },
      });

      return res.json({ message: "Settlement rejected and refunded to wallet", settlement: updatedReq });
    } else {
      return res.status(400).json({ error: "Invalid action. Allowed values: 'complete', 'reject'." });
    }
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ─── 8. GET /api/settlements/config ───────────────────────────────────────────
router.get("/config", requireAuth, async (_req, res) => {
  try {
    const config = await getOrCreateSettlementConfig();
    res.json(config);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ─── 9. PUT /api/settlements/config ───────────────────────────────────────────
router.put("/config", requireAuth, async (req: AuthRequest, res) => {
  try {
    const adminId = req.userId!;
    const isAdm = await isAdminUser(adminId);
    if (!isAdm) return res.status(403).json({ error: "Only admins can update settlement settings." });

    const {
      minSettlementAmount,
      maxSettlementAmount,
      settlementFeeType,
      settlementFeeValue,
      autoSettlementEnabled,
      settlementSchedule,
    } = req.body;

    const existingConfig = await getOrCreateSettlementConfig();

    const updatedConfig = await prisma.settlementConfig.update({
      where: { id: existingConfig.id },
      data: {
        minSettlementAmount: minSettlementAmount !== undefined ? Number(minSettlementAmount) : existingConfig.minSettlementAmount,
        maxSettlementAmount: maxSettlementAmount !== undefined ? Number(maxSettlementAmount) : existingConfig.maxSettlementAmount,
        settlementFeeType: settlementFeeType || existingConfig.settlementFeeType,
        settlementFeeValue: settlementFeeValue !== undefined ? Number(settlementFeeValue) : existingConfig.settlementFeeValue,
        autoSettlementEnabled: autoSettlementEnabled !== undefined ? Boolean(autoSettlementEnabled) : existingConfig.autoSettlementEnabled,
        settlementSchedule: settlementSchedule || existingConfig.settlementSchedule,
        updatedBy: adminId,
      },
    });

    await prisma.settlementAuditLog.create({
      data: {
        userId: adminId,
        actionBy: adminId,
        action: "CONFIG_UPDATED",
        details: JSON.stringify(updatedConfig),
      },
    });

    res.json({ message: "Settlement configuration updated successfully", config: updatedConfig });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ─── 10. GET /api/settlements/audit-logs ──────────────────────────────────────
router.get("/audit-logs", requireAuth, async (req: AuthRequest, res) => {
  try {
    const userId = req.userId!;
    const isAdm = await isAdminUser(userId);

    const txnWhere: any = {};
    if (!isAdm) {
      txnWhere.userId = userId;
    }

    const [txns, auditLogs] = await Promise.all([
      prisma.transaction.findMany({
        where: txnWhere,
        orderBy: { createdAt: "desc" },
        take: 150,
      }),
      prisma.settlementAuditLog.findMany({
        where: isAdm ? {} : { userId },
        orderBy: { createdAt: "desc" },
        take: 50,
      }),
    ]);

    const userIds = Array.from(new Set(txns.map((t) => t.userId).filter(Boolean)));
    const allRefs = Array.from(
      new Set([
        ...(txns.map((t) => t.clientRefId).filter(Boolean) as string[]),
        ...(txns.map((t) => t.refId).filter(Boolean) as string[]),
      ])
    );
    const posRefIds = Array.from(
      new Set(txns.filter((t) => (t.serviceType || "").toLowerCase() === "pos" && t.refId).map((t) => t.refId!))
    );

    const profiles = userIds.length > 0 ? await prisma.profile.findMany({ where: { userId: { in: userIds } } }) : [];
    const roles = userIds.length > 0 ? await prisma.userRole.findMany({ where: { userId: { in: userIds } } }) : [];
    const wallets = userIds.length > 0 ? await prisma.wallet.findMany({ where: { userId: { in: userIds } } }) : [];
    const walletTxns = allRefs.length > 0 ? await prisma.walletTransaction.findMany({ where: { reference: { in: allRefs } } }) : [];
    const posTxns = posRefIds.length > 0 ? await prisma.posTransaction.findMany({ where: { txnId: { in: posRefIds } } }) : [];
    const userSettlements = userIds.length > 0 ? await prisma.userSettlementSetting.findMany({ where: { userId: { in: userIds } } }) : [];

    const profMap = new Map<string, any>(profiles.map((p) => [p.userId, p]));
    const roleMap = new Map<string, string>(roles.map((r) => [r.userId, (r.role || "retailer").replace(/_/g, " ").toUpperCase()]));
    const walletMap = new Map<string, number>(wallets.map((w) => [w.userId, Number(w.balance || 0)]));
    const wtMap = new Map<string, any>();
    walletTxns.forEach((w) => {
      if (w.reference) wtMap.set(w.reference, w);
    });
    const posMap = new Map<string, any>(posTxns.map((p) => [p.txnId, p]));
    const uSetMap = new Map<string, string>(userSettlements.map((s) => [s.userId, s.settlementType]));

    const transactionAuditLogs = txns.map((t) => {
      const p = profMap.get(t.userId);
      const sType = (t.serviceType || t.type || "").toLowerCase();
      const isCredit = ["pg", "payin", "pos", "upi_qr", "upi-qr", "qr", "qr_load", "deposit", "credit", "top_up", "refund", "aeps_credit", "commission"].includes(sType);
      const amt = Number(t.amount || 0);
      const wt = (t.clientRefId ? wtMap.get(t.clientRefId) : null) || (t.refId ? wtMap.get(t.refId) : null);
      let closingBalance = 0;
      let openingBalance = 0;
      if (wt) {
        if (!isCredit) {
          closingBalance = Number(wt.fromBalanceAfter ?? wt.toBalanceAfter ?? 0);
          openingBalance = closingBalance + amt;
        } else {
          closingBalance = Number(wt.toBalanceAfter ?? 0);
          openingBalance = Math.max(0, closingBalance - Number(wt.amount || amt));
        }
      } else {
        closingBalance = walletMap.get(t.userId) ?? 0;
        openingBalance = isCredit ? Math.max(0, closingBalance - amt) : closingBalance + amt;
      }

      const pos = sType === "pos" && t.refId ? posMap.get(t.refId) : null;
      const isHoldWt = String(wt?.type || "").toLowerCase().includes("t1_hold");
      const settlementType = pos?.settlementType || (isHoldWt ? "T1" : uSetMap.get(t.userId) || "T0");
      const settlementStatus = pos?.settlementStatus || (isHoldWt ? "ON_HOLD" : String(t.status || "").toLowerCase() === "pending" ? "PENDING" : "SETTLED");

      const cardInfo = pos
        ? [pos.paymentCardBrand, pos.paymentCardType, pos.formattedPan].filter(Boolean).join(" • ") || pos.paymentMode || "POS CARD"
        : [t.provider, t.category, t.beneficiary].filter(Boolean).join(" • ") || sType.toUpperCase();

      return {
        id: t.id,
        createdAt: t.createdAt,
        refId: t.refId || t.clientRefId || t.id,
        userId: t.userId,
        userName: p?.fullName || "User",
        userPhone: p?.phone || "-",
        userUid: t.userId.slice(0, 8).toUpperCase(),
        userRole: roleMap.get(t.userId) || "RETAILER",
        serviceType: sType.toUpperCase(),
        cardInfo,
        rrNumber: pos?.rrNumber || t.clientRefId || "-",
        openingBalance: Math.round(openingBalance * 100) / 100,
        amount: amt,
        fee: pos ? Number(pos.chargeAmount || 0) : 0,
        netAmount: pos ? Number(pos.netCreditAmount || amt) : amt,
        closingBalance: Math.round(closingBalance * 100) / 100,
        settlementType,
        settlementStatus,
        status: String(t.status || "pending").toUpperCase(),
      };
    });

    res.json({
      transactionAuditLogs,
      settlementAuditLogs: auditLogs,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ─── 10B. GET /api/settlements/users-limits ──────────────────────────────────
router.get("/users-limits", requireAuth, async (req: AuthRequest, res) => {
  try {
    const callerId = req.userId!;
    const isAdm = await isAdminUser(callerId);
    if (!isAdm) {
      return res.status(403).json({ error: "Admin access required" });
    }

    const [profiles, roles, settings] = await Promise.all([
      prisma.profile.findMany({ orderBy: { createdAt: "desc" } }),
      prisma.userRole.findMany(),
      prisma.userSettlementSetting.findMany(),
    ]);

    const roleMap = new Map<string, string>(roles.map((r) => [r.userId, String(r.role || "retailer").toLowerCase()]));
    const settingMap = new Map<string, any>(settings.map((s) => [s.userId, s]));
    const todayKey = new Date().toISOString().slice(0, 10);

    const list = profiles
      .filter((p) => roleMap.get(p.userId) !== "admin")
      .map((p) => {
        const roleKey = roleMap.get(p.userId) || "retailer";
        const s = settingMap.get(p.userId);
        const lastUsedKey = s?.lastUsedDate || "";
        const t0TodayUsed = lastUsedKey === todayKey ? Number(s?.t0TodayUsed || 0) : 0;
        const settlementType = s?.settlementType || "T0";
        const isT0Enabled = s ? s.isT0Enabled : true;
        return {
          id: p.userId,
          code: p.userId.slice(0, 8).toUpperCase(),
          name: p.fullName || p.businessName || "User",
          phone: p.phone || "-",
          roleType: roleKey,
          roleLabel: roleKey.replace(/_/g, " ").toUpperCase(),
          settlementType,
          isT0Enabled,
          t0DailyLimit: Number(s?.t0DailyLimit || 0),
          t0TodayUsed,
        };
      });

    res.json(list);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ─── 11. GET /api/settlements/t0-t1-settings ──────────────────────────────────
router.get("/t0-t1-settings", requireAuth, async (req: AuthRequest, res) => {
  try {
    const userId = req.userId!;
    const targetUserId = (req.query.userId as string) || userId;

    if (targetUserId !== userId) {
      const isAdm = await isAdminUser(userId);
      if (!isAdm) return res.status(403).json({ error: "Forbidden" });
    }

    const config = await getOrCreateSettlementConfig();
    const wallet = await prisma.wallet.findUnique({ where: { userId: targetUserId } });

    let setting = await prisma.userSettlementSetting.findUnique({ where: { userId: targetUserId } });
    if (!setting) {
      setting = await prisma.userSettlementSetting.create({
        data: {
          userId: targetUserId,
          settlementType: "T0",
          t0DailyLimit: 0,
          t0TodayUsed: 0,
          allocatedDownlineLimit: 0,
          remainingSelfLimit: 0,
          isT0Enabled: true,
        },
      });
    }

    // Calculate pool allocation for downlines
    const childrenProfiles = await prisma.profile.findMany({ where: { parentId: targetUserId } });
    const childrenUserIds = childrenProfiles.map((c) => c.userId);
    const childrenSettings = await prisma.userSettlementSetting.findMany({
      where: { userId: { in: childrenUserIds } },
    });

    const totalAllocatedToDownlines = childrenSettings.reduce((acc, s) => acc + Number(s.t0DailyLimit), 0);
    const totalPoolLimit = Number(setting.t0DailyLimit);
    const remainingSelfLimit = totalPoolLimit <= 0 ? 0 : Math.max(0, totalPoolLimit - totalAllocatedToDownlines);

    res.json({
      settlementType: setting.settlementType,
      t0DailyLimit: Number(setting.t0DailyLimit),
      t0TodayUsed: Number(setting.t0TodayUsed),
      allocatedDownlineLimit: totalAllocatedToDownlines,
      remainingSelfLimit,
      isT0Enabled: setting.isT0Enabled,
      usableMainWalletBalance: Number(wallet?.balance ?? 0),
      t1WalletBalance: Number(wallet?.t1Balance ?? 0),
      featureFlags: {
        posT0Settlement: (config as any).posT0Settlement ?? true,
        userDailyLimit: (config as any).userDailyLimit ?? true,
        t1CutoffTime: (config as any).t1CutoffTime ?? "10:00 AM",
      },
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ─── 12. POST /api/settlements/update-user-settlement-type ────────────────────
router.post("/update-user-settlement-type", requireAuth, async (req: AuthRequest, res) => {
  try {
    const actionBy = req.userId!;
    const isAdm = await isAdminUser(actionBy);
    const { targetUserId, settlementType, t0DailyLimit, isT0Enabled } = req.body;

    if (!targetUserId) return res.status(400).json({ error: "targetUserId is required" });

    // Hierarchy validation: check if actionBy is parent or admin
    if (!isAdm) {
      const targetProfile = await prisma.profile.findUnique({ where: { userId: targetUserId } });
      if (targetProfile?.parentId !== actionBy) {
        return res.status(403).json({ error: "Forbidden: You can only update settlement rules for your direct downlines." });
      }

      // Validate parent pool limit only if parent has a restricted pool (> 0)
      const parentSetting = await prisma.userSettlementSetting.findUnique({ where: { userId: actionBy } });
      const parentTotalLimit = Number(parentSetting?.t0DailyLimit ?? 0);

      if (parentTotalLimit > 0) {
        const siblingSettings = await prisma.userSettlementSetting.findMany({
          where: { userId: { not: targetUserId } },
        });

        const proposedLimit = Number(t0DailyLimit ?? 0);
        const totalSiblingAllocated = siblingSettings.reduce((acc, s) => acc + Number(s.t0DailyLimit), 0);

        if (totalSiblingAllocated + proposedLimit > parentTotalLimit) {
          return res.status(400).json({
            error: `Limit Allocation Exceeded: Proposed T0 limit ₹${proposedLimit} exceeds parent available pool (Max Available: ₹${Math.max(0, parentTotalLimit - totalSiblingAllocated)}).`,
          });
        }
      }
    }

    const updatedSetting = await prisma.userSettlementSetting.upsert({
      where: { userId: targetUserId },
      create: {
        userId: targetUserId,
        settlementType: settlementType || "T0",
        t0DailyLimit: t0DailyLimit !== undefined ? Number(t0DailyLimit) : 0,
        isT0Enabled: isT0Enabled !== undefined ? Boolean(isT0Enabled) : true,
        updatedBy: actionBy,
      },
      update: {
        settlementType: settlementType || undefined,
        t0DailyLimit: t0DailyLimit !== undefined ? Number(t0DailyLimit) : undefined,
        isT0Enabled: isT0Enabled !== undefined ? Boolean(isT0Enabled) : undefined,
        updatedBy: actionBy,
      },
    });

    await prisma.settlementAuditLog.create({
      data: {
        userId: targetUserId,
        actionBy,
        action: "UPDATE_USER_SETTLEMENT_TYPE",
        details: JSON.stringify({ settlementType, t0DailyLimit, isT0Enabled }),
      },
    });

    const displayLimitStr = Number(updatedSetting.t0DailyLimit) > 0
      ? `₹${Number(updatedSetting.t0DailyLimit).toLocaleString()}`
      : "Unlimited";

    await prisma.notification.create({
      data: {
        userId: targetUserId,
        title: "Settlement Mode Updated ⚙️",
        message: `Your settlement mode is set to ${updatedSetting.settlementType} with T0 limit ${displayLimitStr}.`,
        type: "info",
      },
    });

    res.json({ message: "User settlement mode updated successfully", setting: updatedSetting });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ─── 13. POST /api/settlements/update-all-user-settlement-type ────────────────
router.post("/update-all-user-settlement-type", requireAuth, async (req: AuthRequest, res) => {
  try {
    const actionBy = req.userId!;
    const isAdm = await isAdminUser(actionBy);
    const { settlementType, isT0Enabled } = req.body;

    if (settlementType !== "T0" && settlementType !== "T1" && settlementType !== "AUTO") {
      return res.status(400).json({ error: "Invalid settlementType. Expected T0, T1, or AUTO." });
    }

    const resolvedT0Enabled =
      isT0Enabled !== undefined ? Boolean(isT0Enabled) : settlementType === "T0" || settlementType === "AUTO";

    let targetUserIds: string[] = [];
    if (isAdm) {
      const allAuthUsers = await prisma.authUser.findMany({ select: { userId: true } });
      targetUserIds = allAuthUsers.map((u) => u.userId);
    } else {
      const myProfile = await prisma.profile.findUnique({ where: { userId: actionBy }, select: { id: true } });
      const downlineProfiles = await prisma.profile.findMany({
        where: { parentId: { in: myProfile ? [myProfile.id, actionBy] : [actionBy] } },
        select: { userId: true },
      });
      targetUserIds = downlineProfiles.map((p) => p.userId);
    }

    if (targetUserIds.length > 0) {
      const existingSettings = await prisma.userSettlementSetting.findMany({
        where: { userId: { in: targetUserIds } },
        select: { userId: true },
      });
      const existingSet = new Set(existingSettings.map((s) => s.userId));
      const missingUserIds = targetUserIds.filter((id) => !existingSet.has(id));

      await prisma.userSettlementSetting.updateMany({
        where: { userId: { in: targetUserIds } },
        data: {
          settlementType,
          isT0Enabled: resolvedT0Enabled,
          updatedBy: actionBy,
        },
      });

      if (missingUserIds.length > 0) {
        await prisma.userSettlementSetting.createMany({
          data: missingUserIds.map((uId) => ({
            userId: uId,
            settlementType,
            isT0Enabled: resolvedT0Enabled,
            updatedBy: actionBy,
          })),
          skipDuplicates: true,
        });
      }

      await prisma.settlementAuditLog.create({
        data: {
          userId: actionBy,
          actionBy,
          action: "BULK_UPDATE_SETTLEMENT_TYPE",
          details: JSON.stringify({ settlementType, isT0Enabled: resolvedT0Enabled, updatedCount: targetUserIds.length }),
        },
      });
    }

    res.json({
      message: `Successfully updated settlement mode to ${settlementType} for ${targetUserIds.length} user(s).`,
      updatedCount: targetUserIds.length,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ─── 14. POST /api/settlements/trigger-t1-settlement ──────────────────────────
router.post("/trigger-t1-settlement", requireAuth, async (req: AuthRequest, res) => {
  try {
    const userId = req.userId!;
    const wallet = await prisma.wallet.findUnique({ where: { userId } });

    const t1Amt = Number(wallet?.t1Balance ?? 0);
    if (t1Amt <= 0) {
      return res.status(400).json({ error: "No pending T1 wallet balance to settle." });
    }

    const newT1Balance = 0;
    const newMainBalance = Number(wallet?.balance ?? 0) + t1Amt;

    await prisma.$transaction([
      prisma.wallet.update({
        where: { userId },
        data: {
          t1Balance: newT1Balance,
          balance: newMainBalance,
        },
      }),
      prisma.walletTransaction.create({
        data: {
          toUserId: userId,
          amount: t1Amt,
          type: "t1_auto_settlement",
          description: "T1 Next-Day Auto-Settlement credited to Main Wallet",
          toBalanceAfter: newMainBalance,
          createdBy: userId,
        },
      }),
    ]);

    res.json({ message: `Successfully auto-settled T1 balance of ₹${t1Amt} to Main Wallet.`, newMainBalance });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ─── 14b. POST /api/settlements/auto-settle-all-mature (Admin force trigger) ────
router.post("/auto-settle-all-mature", requireAuth, async (req: AuthRequest, res) => {
  try {
    const isAdm = await isAdminUser(req.userId!);
    if (!isAdm) return res.status(403).json({ error: "Admin access required." });

    const settledCount = await checkAndReleaseT1DailySettlement(true);
    res.json({
      success: true,
      message: `T+1 Auto-Settlement processed for ${settledCount} merchant(s). Eligible mature holds released & credited to Main Wallet.`,
      settledCount,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ─── 14c. POST /api/settlements/reconcile-audit (Audit & Auto-Debit Extra Settle) ─
router.post("/reconcile-audit", requireAuth, async (req: AuthRequest, res) => {
  try {
    const isAdm = await isAdminUser(req.userId!);
    if (!isAdm) return res.status(403).json({ error: "Admin access required." });

    const autoDebit = Boolean(req.body?.autoDebit ?? true);
    const results = await runFullSettlementAuditAndReconcile({ autoDebit });

    return res.json({
      success: true,
      message: autoDebit
        ? "Settlement audit complete. Any premature/extra credits have been debited from Main Wallet and restored to T1 Hold."
        : "Settlement audit complete (Dry Run). Review report.",
      results,
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// ─── 15. POST /api/settlements/trigger-night-cutoff (Admin force trigger) ────
router.post("/trigger-night-cutoff", requireAuth, async (req: AuthRequest, res) => {
  try {
    const isAdm = await isAdminUser(req.userId!);
    if (!isAdm) return res.status(403).json({ error: "Admin access required." });

    const result = await executeNightCutoffAndT0Conversion(`ADMIN_MANUAL_BY_${req.userId}`);
    return res.json({
      success: true,
      message: `Night Cutoff triggered! Converted ${result.usersConverted} users to T0 and disabled Payout, BBPS & CC Bill at Master Control.`,
      result,
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// ─── 16. POST /api/settlements/reset-night-cutoff (Admin reset) ──────────────
router.post("/reset-night-cutoff", requireAuth, async (req: AuthRequest, res) => {
  try {
    const isAdm = await isAdminUser(req.userId!);
    if (!isAdm) return res.status(403).json({ error: "Admin access required." });

    await resetNightCutoff(`ADMIN_MANUAL_BY_${req.userId}`);
    return res.json({
      success: true,
      message: "Night Cutoff has been reset.",
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// ─── 17. GET /api/settlements/night-cutoff-status ────────────────────────────
router.get("/night-cutoff-status", requireAuth, async (_req, res) => {
  try {
    const config = await prisma.nightCutoffConfig.findUnique({ where: { key: "default" } });
    const { timeString, hour, minute } = getIndianTime();
    const isNightCutoffWindow = (hour === 22 && minute >= 30) || hour >= 23 || hour < 6;
    return res.json({
      success: true,
      istTime: timeString,
      isNightCutoffWindow,
      isCutoffActive: Boolean(config?.isCutoffActive),
      config,
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// ─── 18. POST /api/settlements/audit-all-wallets (System-wide Balance & Settlement Audit) ─
router.post("/audit-all-wallets", requireAuth, async (req: AuthRequest, res) => {
  try {
    const isAdm = await isAdminUser(req.userId!);
    if (!isAdm) return res.status(403).json({ error: "Admin access required." });

    const [wallets, profiles, authUsers, roles, allHolds, posTxns] = await Promise.all([
      prisma.wallet.findMany(),
      prisma.profile.findMany({ select: { userId: true, fullName: true, phone: true } }),
      prisma.authUser.findMany({ select: { userId: true, email: true } }),
      prisma.userRole.findMany({ select: { userId: true, role: true } }),
      prisma.settlementHold.findMany({ orderBy: { createdAt: "desc" } }),
      prisma.posTransaction.findMany({
        where: { settlementType: "T1" },
        select: { txnId: true, userId: true, amount: true, netCreditAmount: true, status: true, settlementStatus: true, createdAt: true },
      }),
    ]);

    const profileMap = new Map(profiles.map((p) => [p.userId, p]));
    const authMap = new Map(authUsers.map((a) => [a.userId, a]));
    const roleMap = new Map(roles.map((r) => [r.userId, r.role]));

    const userAuditList = wallets.map((w) => {
      const p = profileMap.get(w.userId);
      const a = authMap.get(w.userId);
      const userRole = roleMap.get(w.userId) || "retailer";
      const userHolds = allHolds.filter((h) => h.userId === w.userId);
      const activeHolds = userHolds.filter((h) => h.status === "active");
      const releasedHolds = userHolds.filter((h) => h.status === "released");

      const activeHoldSum = activeHolds.reduce((acc, h) => acc + Number(h.amount || 0), 0);
      const releasedHoldSum = releasedHolds.reduce((acc, h) => acc + Number(h.amount || 0), 0);

      const userPosT1 = posTxns.filter((pos) => pos.userId === w.userId);
      const failedPosT1 = userPosT1.filter((pos) => String(pos.status).toUpperCase() === "FAILED");
      const successPosT1 = userPosT1.filter((pos) => String(pos.status).toUpperCase() === "SUCCESS");

      const mainBalance = Number(w.balance || 0);
      const t1HoldBalance = Number(w.t1Balance || 0);
      const qrBalance = Number((w as any).eWalletBalance || (w as any).qrBalance || 0);

      // Discrepancy checks:
      // 1. T1 hold mismatch with active holds
      const t1HoldMismatch = Math.abs(t1HoldBalance - activeHoldSum) > 1.0;
      // 2. Negative balances
      const hasNegativeBalance = mainBalance < 0 || t1HoldBalance < 0 || qrBalance < 0;

      return {
        userId: w.userId,
        name: p?.fullName || a?.email || "Unknown",
        role: userRole,
        phone: p?.phone || "-",
        mainWalletBalance: mainBalance,
        t1HoldBalance,
        activeHoldSum,
        releasedHoldSum,
        qrBalance,
        hasDiscrepancy: t1HoldMismatch || hasNegativeBalance,
        discrepancyReason: t1HoldMismatch
          ? `T1 balance (₹${t1HoldBalance}) does not match active hold sum (₹${activeHoldSum})`
          : hasNegativeBalance
          ? "Negative wallet balance detected"
          : null,
        activeHoldsCount: activeHolds.length,
        releasedHoldsCount: releasedHolds.length,
        successT1PosCount: successPosT1.length,
        failedT1PosCount: failedPosT1.length,
      };
    });

    const totalMainBalance = userAuditList.reduce((acc, u) => acc + u.mainWalletBalance, 0);
    const totalT1Hold = userAuditList.reduce((acc, u) => acc + u.t1HoldBalance, 0);
    const totalActiveHolds = userAuditList.reduce((acc, u) => acc + u.activeHoldSum, 0);
    const discrepanciesFound = userAuditList.filter((u) => u.hasDiscrepancy);

    return res.json({
      success: true,
      timestamp: new Date().toISOString(),
      summary: {
        totalUsers: userAuditList.length,
        totalMainBalance: Math.round(totalMainBalance * 100) / 100,
        totalT1Hold: Math.round(totalT1Hold * 100) / 100,
        totalActiveHolds: Math.round(totalActiveHolds * 100) / 100,
        discrepancyCount: discrepanciesFound.length,
        systemStatus: discrepanciesFound.length === 0 ? "ALL_WALLETS_HEALTHY" : "DISCREPANCIES_DETECTED",
      },
      discrepancies: discrepanciesFound,
      users: userAuditList,
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// ─── 19. GET /api/settlements/hold-ledger (Dedicated Hold Wallet Ledger) ────────────
router.get("/hold-ledger", requireAuth, async (req: AuthRequest, res) => {
  try {
    const isAdm = await isAdminUser(req.userId!);
    const queryUserId = typeof req.query.userId === "string" ? req.query.userId.trim() : "";
    const filterService = typeof req.query.service === "string" ? req.query.service.toLowerCase().trim() : "all";
    const filterStatus = typeof req.query.status === "string" ? req.query.status.toLowerCase().trim() : "all";
    const targetUserId = isAdm ? (queryUserId && queryUserId !== "all" ? queryUserId : undefined) : req.userId!;

    const whereClause: any = {};
    if (targetUserId) {
      whereClause.userId = targetUserId;
    }
    if (filterStatus === "active" || filterStatus === "hold" || filterStatus === "on_hold") {
      whereClause.status = "active";
    } else if (filterStatus === "released" || filterStatus === "settled") {
      whereClause.status = "released";
    }

    const [holds, profiles, authUsers, posTxns, pgTxns, settlements] = await Promise.all([
      prisma.settlementHold.findMany({
        where: whereClause,
        orderBy: { createdAt: "desc" },
      }),
      prisma.profile.findMany({ select: { userId: true, fullName: true, phone: true } }),
      prisma.authUser.findMany({ select: { userId: true, email: true } }),
      prisma.posTransaction.findMany({
        where: { settlementType: "T1" },
        select: {
          txnId: true,
          amount: true,
          chargeAmount: true,
          netCreditAmount: true,
          status: true,
          settlementStatus: true,
          rrNumber: true,
          formattedPan: true,
          paymentCardBrand: true,
          paymentCardType: true,
          createdAt: true,
        },
      }),
      prisma.transaction.findMany({
        where: { serviceType: "pg" },
        select: {
          id: true,
          clientRefId: true,
          refId: true,
          amount: true,
          status: true,
          beneficiary: true,
          category: true,
          provider: true,
          createdAt: true,
        },
      }),
      prisma.walletTransaction.findMany({
        where: { type: "t1_auto_settlement" },
        select: {
          id: true,
          toUserId: true,
          amount: true,
          description: true,
          toBalanceAfter: true,
          reference: true,
          createdAt: true,
        },
        orderBy: { createdAt: "desc" },
      }),
    ]);

    const profileMap = new Map(profiles.map((p) => [p.userId, p]));
    const authMap = new Map(authUsers.map((a) => [a.userId, a]));
    const posMap = new Map(posTxns.map((p) => [p.txnId, p]));
    const pgMap = new Map<string, any>();
    pgTxns.forEach((t) => {
      if (t.clientRefId) pgMap.set(t.clientRefId, t);
      if (t.refId) pgMap.set(t.refId, t);
      if (t.id) pgMap.set(t.id, t);
    });

    const ledgerEntries: any[] = [];

    // 1. Process all T1 collection holds (CREDIT to Hold Wallet)
    holds.forEach((h) => {
      const p = profileMap.get(h.userId);
      const a = authMap.get(h.userId);
      const rStr = String(h.reason || "");
      const posMatch = rStr.match(/Txn\s+([A-Za-z0-9_-]+)/i);
      const pgMatch = rStr.match(/Order\s+([A-Za-z0-9_-]+)/i);

      const isPgHold = Boolean(pgMatch) || rStr.toUpperCase().includes("PG");
      const isQrHold = rStr.toLowerCase().includes("qr");
      const txnId = posMatch ? posMatch[1] : "";
      const orderId = pgMatch ? pgMatch[1] : "";

      const svcKey = isPgHold ? "pg" : isQrHold ? "qr" : "pos";
      if (filterService !== "all" && filterService !== svcKey) {
        return;
      }

      const pos = txnId ? posMap.get(txnId) : null;
      const pgTxn = orderId ? pgMap.get(orderId) : null;

      const grossAmount = pos
        ? Number(pos.amount || 0)
        : pgTxn
        ? Number(pgTxn.amount || 0)
        : Number(h.amount || 0);

      const netAmount = Number(h.amount || 0);
      const chargeAmount = grossAmount > netAmount ? Math.round((grossAmount - netAmount) * 100) / 100 : 0;
      const mdrPercent = grossAmount > 0 && chargeAmount > 0
        ? Math.round((chargeAmount / grossAmount) * 10000) / 100
        : null;

      let cardInfo = "—";
      if (pos) {
        cardInfo = [pos.paymentCardBrand, pos.paymentCardType].filter(Boolean).join(" ");
        if (pos.formattedPan) cardInfo += ` •••• ${pos.formattedPan}`;
      } else if (pgTxn) {
        cardInfo = pgTxn.beneficiary || "PG Card/UPI";
      }

      const rrn = pos?.rrNumber || pgTxn?.clientRefId || pgTxn?.refId || txnId || orderId || h.id.slice(0, 8);

      ledgerEntries.push({
        id: h.id,
        userId: h.userId,
        userName: p?.fullName || a?.email || "Unknown",
        userPhone: p?.phone || "-",
        service: svcKey.toUpperCase(),
        serviceKey: svcKey,
        type: "HOLD_CREDIT",
        direction: "in",
        amount: netAmount,
        grossAmount,
        chargeAmount,
        mdrPercent,
        mdrDisplay: mdrPercent ? `${mdrPercent}% (₹${chargeAmount})` : chargeAmount > 0 ? `₹${chargeAmount}` : "—",
        cardClassification: cardInfo,
        reference: rrn,
        status: h.status === "active" ? "ON_HOLD" : "SETTLED",
        isSettled: h.status === "released",
        description: `T1 Hold Collection (${svcKey.toUpperCase()}) - Gross: ₹${grossAmount}, Fee: ₹${chargeAmount}, Net: ₹${netAmount}`,
        createdAt: h.createdAt,
        settledAt: h.releasedAt,
      });
    });

    // 2. Process Daily 11:30 AM settlement releases (DEBIT from Hold Wallet -> Transferred to Main Wallet)
    const targetUserIds = targetUserId ? [targetUserId] : Array.from(new Set(holds.map((h) => h.userId)));
    const relevantSettlements = settlements.filter((s) => targetUserIds.includes(s.toUserId));

    relevantSettlements.forEach((s) => {
      const p = profileMap.get(s.toUserId);
      const a = authMap.get(s.toUserId);

      ledgerEntries.push({
        id: s.id,
        userId: s.toUserId,
        userName: p?.fullName || a?.email || "Unknown",
        userPhone: p?.phone || "-",
        service: "SETTLEMENT",
        serviceKey: "settlement",
        type: "HOLD_SETTLE_DEBIT",
        direction: "out",
        amount: Number(s.amount || 0),
        grossAmount: Number(s.amount || 0),
        chargeAmount: 0,
        mdrPercent: null,
        mdrDisplay: "—",
        cardClassification: "Main Wallet Settlement",
        reference: s.reference || s.id.slice(0, 8),
        status: "SETTLED",
        isSettled: true,
        description: s.description || "T+1 Daily Auto-Settlement transferred to Main Wallet",
        createdAt: s.createdAt,
        settledAt: s.createdAt,
      });
    });

    // 3. Sort chronologically to compute running Hold Wallet opening & closing balance
    ledgerEntries.sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());

    // Balance calculation per user
    const userHoldRunning = new Map<string, number>();
    const finalizedEntries = ledgerEntries.map((e) => {
      const cur = userHoldRunning.get(e.userId) ?? 0;
      let opening = cur;
      let closing = cur;
      if (e.direction === "in") {
        closing = Math.round((opening + e.amount) * 100) / 100;
        userHoldRunning.set(e.userId, closing);
      } else {
        closing = Math.max(0, Math.round((opening - e.amount) * 100) / 100);
        userHoldRunning.set(e.userId, closing);
      }
      return {
        ...e,
        openingBalance: opening,
        closingBalance: closing,
      };
    });

    // Return in reverse chronological order for table display
    finalizedEntries.reverse();

    return res.json({
      success: true,
      count: finalizedEntries.length,
      data: finalizedEntries,
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

export default router;
