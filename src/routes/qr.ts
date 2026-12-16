import { Router, Request, Response } from "express";
import fs from "fs";
import fsp from "fs/promises";
import path from "path";
import jwt from "jsonwebtoken";
import { prisma } from "../index";
import { requireAuth, AuthRequest } from "../middleware/auth";
import { transactionRateLimiter } from "../middleware/rateLimit";
import {
  fetchActiveQrs,
  fetchQrImage,
  generateFallbackQrSvg,
  submitQrFundRequest,
  fetchQrRequestDetails,
  verifyQrWebhookSignature,
} from "../services/dbdkQrService";
import { distributeHierarchyMargin } from "../services/hierarchyCommissionEngine";
import { resolveServiceChargeDetails, ResolvedChargeResult } from "../services/rateResolver";

const router = Router();

// Ensure upload directory exists
const QR_RECEIPTS_DIR = path.resolve(process.cwd(), "uploads", "qr-receipts");
fsp.mkdir(QR_RECEIPTS_DIR, { recursive: true }).catch(() => {});

// ─── QR Rate Persistence ─────────────────────────────────────────────────────
export interface QrChargeRange {
  id: string;
  companyName?: string; // e.g. "DBDK", "Paytm", "Custom", etc.
  minAmount: number;
  maxAmount: number;
  rateType: "FLAT_FEE" | "PERCENT";
  rateValue: number;
  newRate?: number | null;
  rateT1?: number | null;
  sortOrder?: number;
  status: "Active" | "Inactive";
}

const DATA_DIR = path.resolve(process.cwd(), "data");
const QR_RANGES_FILE = path.join(DATA_DIR, "qr_charge_ranges.json");
const QR_HIERARCHY_FILE = path.join(DATA_DIR, "qr_hierarchy_ranges.json");

export let QR_CHARGE_RANGES: QrChargeRange[] = [
  { id: "qr_slab_1", companyName: "DBDK", minAmount: 1, maxAmount: 2000, rateType: "PERCENT", rateValue: 0.7, newRate: null, rateT1: null, sortOrder: 1, status: "Active" },
  { id: "qr_slab_2", companyName: "DBDK", minAmount: 2001, maxAmount: 10000, rateType: "PERCENT", rateValue: 0.7, newRate: null, rateT1: null, sortOrder: 2, status: "Active" },
  { id: "qr_slab_3", companyName: "DBDK", minAmount: 10001, maxAmount: 100000, rateType: "PERCENT", rateValue: 0.7, newRate: null, rateT1: null, sortOrder: 3, status: "Active" },
];

export function loadPersistedQrRanges() {
  try {
    if (fs.existsSync(QR_RANGES_FILE)) {
      const content = fs.readFileSync(QR_RANGES_FILE, "utf-8");
      const parsed = JSON.parse(content);
      if (Array.isArray(parsed) && parsed.length > 0) {
        QR_CHARGE_RANGES = parsed.map((item: any, idx: number) => {
          const maxAmt = Number(item.maxAmount);
          // Preserve exactly what the admin configured; do NOT auto-expand to 1 crore
          return {
            id: item.id || `qr_slab_${idx + 1}`,
            companyName: (item.companyName || "DBDK").trim(),
            minAmount: Number(item.minAmount),
            maxAmount: !isNaN(maxAmt) ? maxAmt : 100000,
            rateType: item.rateType === "PERCENT" ? "PERCENT" : "FLAT_FEE",
            rateValue: Number(item.rateValue || 0.7) > 0 ? Number(item.rateValue || 0.7) : 0.7,
            newRate: item.newRate != null && !isNaN(Number(item.newRate)) && Number(item.newRate) > 0 ? Number(item.newRate) : null,
            rateT1: item.rateT1 != null && !isNaN(Number(item.rateT1)) && Number(item.rateT1) > 0 ? Number(item.rateT1) : null,
            sortOrder: Number(item.sortOrder ?? idx + 1),
            status: item.status === "Inactive" ? "Inactive" : "Active",
          };
        });
      }
    }
  } catch (e) {
    console.warn("Failed to load persisted QR charge ranges:", e);
  }
}

export function persistQrRanges() {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    fs.writeFileSync(QR_RANGES_FILE, JSON.stringify(QR_CHARGE_RANGES, null, 2), "utf-8");
  } catch (e) {
    console.warn("Failed to persist QR charge ranges:", e);
  }
}

export let QR_HIERARCHY_RANGES: Record<string, Record<string, number>> = {
  super_distributor: {},
  master_distributor: {},
  distributor: {},
  retailer: {},
};

export function loadPersistedQrHierarchy() {
  try {
    if (fs.existsSync(QR_HIERARCHY_FILE)) {
      const content = fs.readFileSync(QR_HIERARCHY_FILE, "utf-8");
      const parsed = JSON.parse(content);
      if (parsed && typeof parsed === "object") {
        QR_HIERARCHY_RANGES = {
          super_distributor: parsed.super_distributor || {},
          master_distributor: parsed.master_distributor || {},
          distributor: parsed.distributor || {},
          retailer: parsed.retailer || {},
        };
      }
    }
  } catch (e) {
    console.warn("Failed to load QR hierarchy ranges:", e);
  }
}

export function persistQrHierarchy() {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    fs.writeFileSync(QR_HIERARCHY_FILE, JSON.stringify(QR_HIERARCHY_RANGES, null, 2), "utf-8");
  } catch (e) {
    console.warn("Failed to persist QR hierarchy ranges:", e);
  }
}

loadPersistedQrRanges();
loadPersistedQrHierarchy();

// Clean up any stale zero/null-rate overrides for UPI QR so users default to live hierarchy / admin slabs
prisma.userCommissionOverride
  .deleteMany({
    where: {
      serviceKey: { in: ["upi-qr", "upi_qr", "qr"] },
      OR: [
        { chargeValue: { lte: 0 }, commissionValue: { lte: 0 } },
        { chargeValue: null, commissionValue: null },
      ],
    },
  })
  .then((res) => {
    if (res.count > 0) {
      console.log(`[QR] Cleaned up ${res.count} stale zero-rate UPI QR overrides`);
    }
  })
  .catch(() => {});

export function getRoleHierarchyQrRanges(roleKey: string, companyName: string = "DBDK") {
  const rk = roleKey.toLowerCase().replace(/[\s-]/g, "_");
  const targetCompany = (companyName || "DBDK").trim().toUpperCase();

  let targetRanges = QR_CHARGE_RANGES.filter(
    (s) => (s.companyName || "DBDK").trim().toUpperCase() === targetCompany
  );

  if (targetRanges.length === 0) {
    targetRanges = QR_CHARGE_RANGES.filter(
      (s) => (s.companyName || "DBDK").trim().toUpperCase() === "DBDK"
    );
  }

  if (targetRanges.length === 0) {
    targetRanges = QR_CHARGE_RANGES;
  }

  return targetRanges.map((slab, idx) => {
    const adminRate =
      slab.newRate != null && !isNaN(Number(slab.newRate)) && Number(slab.newRate) > 0
        ? Number(slab.newRate)
        : Number(slab.rateValue) > 0
        ? Number(slab.rateValue)
        : 0.7;

    const adminRateT1 =
      slab.rateT1 != null && !isNaN(Number(slab.rateT1)) && Number(slab.rateT1) > 0
        ? Number(slab.rateT1)
        : null;

    const sdDownline =
      QR_HIERARCHY_RANGES.super_distributor?.[slab.id] != null && Number(QR_HIERARCHY_RANGES.super_distributor[slab.id]) > 0
        ? Math.max(adminRate, Number(QR_HIERARCHY_RANGES.super_distributor[slab.id]))
        : adminRate;

    const mdDownline =
      QR_HIERARCHY_RANGES.master_distributor?.[slab.id] != null && Number(QR_HIERARCHY_RANGES.master_distributor[slab.id]) > 0
        ? Math.max(sdDownline, Number(QR_HIERARCHY_RANGES.master_distributor[slab.id]))
        : sdDownline;

    const distDownline =
      QR_HIERARCHY_RANGES.distributor?.[slab.id] != null && Number(QR_HIERARCHY_RANGES.distributor[slab.id]) > 0
        ? Math.max(mdDownline, Number(QR_HIERARCHY_RANGES.distributor[slab.id]))
        : mdDownline;

    const retailerDownline =
      QR_HIERARCHY_RANGES.retailer?.[slab.id] != null && Number(QR_HIERARCHY_RANGES.retailer[slab.id]) > 0
        ? Math.max(distDownline, Number(QR_HIERARCHY_RANGES.retailer[slab.id]))
        : distDownline;

    let myCharge = adminRate;
    let myChargeT1: number | null = adminRateT1;
    let downlineRole: string | null = null;
    let downlineRate: number | null = null;

    if (rk === "super_distributor") {
      myCharge = adminRate;
      myChargeT1 = adminRateT1;
      downlineRole = "super_distributor";
      downlineRate = sdDownline;
    } else if (rk === "master_distributor") {
      myCharge = sdDownline;
      myChargeT1 = adminRateT1;
      downlineRole = "master_distributor";
      downlineRate = mdDownline;
    } else if (rk === "distributor") {
      myCharge = mdDownline;
      myChargeT1 = adminRateT1;
      downlineRole = "distributor";
      downlineRate = distDownline;
    } else if (rk === "retailer") {
      myCharge = Math.max(adminRate, distDownline);
      myChargeT1 = adminRateT1;
      downlineRole = "retailer";
      downlineRate = Math.max(myCharge, retailerDownline);
    } else {
      myCharge = adminRate;
      myChargeT1 = adminRateT1;
      downlineRole = "super_distributor";
      downlineRate = sdDownline;
    }

    const marginVal =
      downlineRate != null ? Math.max(0, Math.round((downlineRate - myCharge) * 100) / 100) : 0;

    return {
      id: slab.id,
      slabId: slab.id,
      companyName: slab.companyName || "DBDK",
      minAmount: slab.minAmount,
      maxAmount: slab.maxAmount,
      rateType: slab.rateType,
      sortOrder: slab.sortOrder ?? idx + 1,
      status: slab.status,
      currentRole: rk,
      myCharge,
      myChargeT1,
      rateT1: adminRateT1,
      downlineRole,
      downlineRate,
      margin: marginVal,
    };
  });
}

export async function resolveQrChargeDetails(
  amount: number,
  userId?: string | null,
  companyName: string = "DBDK",
  settlementType?: "T0" | "T1"
): Promise<ResolvedChargeResult> {
  const targetCompany = (companyName || "DBDK").trim().toUpperCase();
  let slabsForCompany = QR_CHARGE_RANGES.filter(
    (s) => (s.companyName || "DBDK").trim().toUpperCase() === targetCompany
  );
  if (slabsForCompany.length === 0) {
    slabsForCompany = QR_CHARGE_RANGES.filter(
      (s) => (s.companyName || "DBDK").trim().toUpperCase() === "DBDK"
    );
  }
  if (slabsForCompany.length === 0) {
    slabsForCompany = QR_CHARGE_RANGES;
  }

  return resolveServiceChargeDetails({
    prisma,
    amount,
    userId,
    serviceKeys: ["upi-qr", "upi_qr", "qr"],
    adminSlabs: slabsForCompany,
    getHierarchySlabs: (rk) => getRoleHierarchyQrRanges(rk, companyName),
    requestedSettlementType: settlementType,
  });
}

export async function calculateQrCharge(
  amount: number,
  userId?: string | null,
  companyName: string = "DBDK",
  settlementType?: "T0" | "T1"
): Promise<number> {
  const resolved = await resolveQrChargeDetails(amount, userId, companyName, settlementType);
  return resolved.found ? resolved.charge : 0;
}

// ─── 0. GET /api/qr/calculate-charge — Preview Exact QR Charge & Net Credit ──
router.get("/calculate-charge", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const numAmount = Number(req.query.amount);
    const companyParam = req.query.company ? String(req.query.company).trim() : "DBDK";
    if (!Number.isFinite(numAmount) || numAmount < 1 || numAmount > 5000000) {
      return res.status(400).json({
        success: false,
        message: "Please enter a valid amount between ₹1 and ₹50,00,000.",
      });
    }

    // Determine user's settlement mode if not passed explicitly in query
    let modeParam: "T0" | "T1" | undefined = undefined;
    if (req.query.mode === "T1" || req.query.mode === "T0" || req.query.settlementType === "T1" || req.query.settlementType === "T0") {
      modeParam = (req.query.mode || req.query.settlementType) as "T0" | "T1";
    } else {
      const userSettSetting = await prisma.userSettlementSetting
        .findUnique({ where: { userId: req.userId! } })
        .catch(() => null);
      if (userSettSetting?.settlementType?.toUpperCase() === "T1" || userSettSetting?.isT0Enabled === false) {
        modeParam = "T1";
      } else {
        modeParam = "T0";
      }
    }

    const details = await resolveQrChargeDetails(numAmount, req.userId!, companyParam, modeParam);
    if (!details.found) {
      return res.status(400).json({
        success: false,
        code: "RATE_NOT_SET",
        message: `Rate not set for ${companyParam} UPI QR at this amount. Please contact Admin.`,
      });
    }

    return res.json({
      success: true,
      company: companyParam,
      amount: numAmount,
      settlementMode: modeParam,
      charge: details.charge,
      netCredit: details.netCredit,
      chargeType: details.chargeType,
      rateValue: details.rateValue,
      source: details.source,
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message || "Failed to calculate QR charge" });
  }
});

// ─── 1. GET /api/qr/active — List Active QR Codes ───────────────────────────
router.get("/active", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId!;
    const qrs = await fetchActiveQrs();

    // Check all QRs assigned to this user (supports multi-user shared QR assignments)
    const assignedQrs = await prisma.qrInventory.findMany({
      where: {
        isActive: true,
        OR: [
          { assignedUserId: userId, status: "assigned" },
          { assignments: { some: { userId } } },
        ],
      },
      orderBy: { createdAt: "desc" },
    });

    const sanitizedItems = qrs.items.map((item) => ({
      ...item,
      image_url: `/api/qr/image/${encodeURIComponent(item.qr_id)}`,
    }));

    const seenIds = new Set(sanitizedItems.map((i) => i.qr_id));
    for (let idx = assignedQrs.length - 1; idx >= 0; idx -= 1) {
      const aQr = assignedQrs[idx];
      if (!seenIds.has(aQr.qrId)) {
        const resolvedImg =
          aQr.imageUrl && aQr.imageUrl.startsWith("uploads/")
            ? `/api/${aQr.imageUrl}`
            : aQr.imageUrl && aQr.imageUrl.startsWith("/uploads/")
            ? `/api${aQr.imageUrl}`
            : aQr.imageUrl || `/api/qr/image/${encodeURIComponent(aQr.qrId)}`;
        sanitizedItems.unshift({
          qr_id: aQr.qrId,
          label: `${aQr.label} (Assigned to you)`,
          image_url: resolvedImg,
          vpa: aQr.vpa || undefined,
          companyName: aQr.companyName || undefined,
          status: "active",
        } as any);
        seenIds.add(aQr.qrId);
      }
    }

    res.json({
      success: true,
      items: sanitizedItems,
      assignedQr: assignedQrs[0] || null,
      assignedQrs,
    });
  } catch (err: any) {
    console.error("[QR Route] /active error:", err.message);
    res.status(500).json({
      success: false,
      message: err.message || "Failed to load active QR codes",
    });
  }
});

// ─── 2. GET /api/qr/image/:qrId — Stream QR Image Byte Proxy ────────────────
router.get("/image/:qrId", async (req: Request, res: Response) => {
  try {
    const qrId = String(req.params.qrId).trim();
    if (!qrId) {
      return res.status(400).send("QR ID required");
    }

    // 1. Check local QR Inventory first (custom uploaded image or local metadata)
    const invItem = qrId !== "DEFAULT_PRAMANPAY_QR"
      ? await prisma.qrInventory.findUnique({ where: { qrId } }).catch(() => null)
      : null;

    if (invItem?.imageUrl && !invItem.imageUrl.startsWith("/api/qr/image/") && !/^https?:\/\//i.test(invItem.imageUrl)) {
      const uploadsBase = path.resolve(process.cwd(), "uploads");
      const rel = invItem.imageUrl.replace(/^\/?(api\/)?uploads\//i, "");
      const candidatePath = path.resolve(uploadsBase, rel);
      if (candidatePath.startsWith(uploadsBase) && fs.existsSync(candidatePath)) {
        const ext = path.extname(candidatePath).toLowerCase();
        const mime =
          ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : ext === ".svg" ? "image/svg+xml" : "image/jpeg";
        const fileBuf = await fsp.readFile(candidatePath);
        res.setHeader("Content-Type", mime);
        res.setHeader("Cache-Control", "public, max-age=300");
        res.setHeader("X-Content-Type-Options", "nosniff");
        return res.send(fileBuf);
      }
    }

    // 2. Try upstream DBDK image, and gracefully fall back to deterministic valid SVG QR for custom inventory QRs
    try {
      const { buffer, contentType } = await fetchQrImage(qrId);
      res.setHeader("Content-Type", contentType);
      res.setHeader("Cache-Control", "public, max-age=300");
      res.setHeader("X-Content-Type-Options", "nosniff");
      return res.send(buffer);
    } catch {
      const { buffer, contentType } = generateFallbackQrSvg(qrId, invItem?.vpa, invItem?.label);
      res.setHeader("Content-Type", contentType);
      res.setHeader("Cache-Control", "public, max-age=300");
      res.setHeader("X-Content-Type-Options", "nosniff");
      return res.send(buffer);
    }
  } catch (err: any) {
    console.error("[QR Route] /image error:", err.message);
    const { buffer, contentType } = generateFallbackQrSvg("PRAMANPAY QR");
    res.setHeader("Content-Type", contentType);
    res.send(buffer);
  }
});

// ─── 3. POST /api/qr/submit — Submit Fund Request with UTR & Receipt ─────────
router.post("/submit", requireAuth, transactionRateLimiter, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId!;
    const {
      qr_id,
      amount,
      utr_number,
      screenshotBase64,
      screenshotFilename,
      screenshotMime,
      qrImageBase64,
      qrImageFilename,
      qrImageMime,
      remarks,
    } = req.body;

    const numAmount = Number(amount);
    const cleanUtr = String(utr_number || "").trim().toUpperCase();
    const cleanQrId = String(qr_id || "").trim();
    const cleanRemarks = remarks ? String(remarks).trim().substring(0, 255) : undefined;

    if (!cleanQrId) {
      return res.status(400).json({ success: false, message: "QR ID is required" });
    }

    if (!Number.isFinite(numAmount) || numAmount < 1 || numAmount > 5000000) {
      return res.status(400).json({
        success: false,
        message: "Invalid amount. Must be between ₹1 and ₹50,00,000",
      });
    }

    if (!cleanUtr || !/^[A-Za-z0-9]{6,64}$/.test(cleanUtr)) {
      return res.status(400).json({
        success: false,
        message: "Invalid UTR / Reference number. Must be 6-64 alphanumeric characters.",
      });
    }

    if (!screenshotBase64) {
      return res.status(400).json({
        success: false,
        message: "Payment screenshot is required",
      });
    }

    if (!qrImageBase64) {
      return res.status(400).json({
        success: false,
        message: "QR code image is required (Upload QR / Paste QR)",
      });
    }

    // Determine Company Name for QR (defaults to DBDK)
    let qrCompanyName = "DBDK";
    const qrInventoryItem = await prisma.qrInventory
      .findUnique({ where: { qrId: cleanQrId } })
      .catch(() => null);
    if (qrInventoryItem?.companyName) {
      qrCompanyName = qrInventoryItem.companyName.trim();
    }

    // Determine User's Settlement Mode (T0 vs T1)
    const userSettSetting = await prisma.userSettlementSetting
      .findUnique({ where: { userId } })
      .catch(() => null);
    const effectiveMode: "T0" | "T1" =
      userSettSetting?.settlementType?.toUpperCase() === "T1" || userSettSetting?.isT0Enabled === false
        ? "T1"
        : "T0";

    const chargeDetails = await resolveQrChargeDetails(numAmount, userId, qrCompanyName, effectiveMode);
    if (!chargeDetails.found) {
      return res.status(400).json({
        success: false,
        code: "RATE_NOT_SET",
        message: `Rate not set for ${qrCompanyName} UPI QR at this amount. Please contact Admin.`,
      });
    }

    const existingUtr = await prisma.qrFundRequest.findFirst({
      where: {
        utrNumber: cleanUtr,
        status: { in: ["pending", "approved"] },
      },
    });

    if (existingUtr) {
      return res.status(409).json({
        success: false,
        message: `Duplicate UTR blocked: UTR '${cleanUtr}' has already been submitted (Status: ${existingUtr.status}).`,
      });
    }

    const recentDuplicate = await prisma.qrFundRequest.findFirst({
      where: {
        userId,
        amount: numAmount,
        createdAt: { gte: new Date(Date.now() - 2 * 60 * 1000) },
      },
    });

    if (recentDuplicate) {
      return res.status(429).json({
        success: false,
        message: "Duplicate submission blocked: You submitted an identical request less than 2 minutes ago.",
      });
    }

    let fileBuffer: Buffer;
    try {
      fileBuffer = Buffer.from(screenshotBase64, "base64");
    } catch {
      return res.status(400).json({ success: false, message: "Invalid screenshot base64 encoding" });
    }

    if (fileBuffer.length > 2 * 1024 * 1024) {
      return res.status(400).json({ success: false, message: "Screenshot file exceeds maximum 2 MB limit" });
    }

    const ext = path.extname(screenshotFilename || "receipt.jpg").replace(".", "").toLowerCase() || "jpg";
    const allowedExts = ["jpg", "jpeg", "png", "webp"];
    if (!allowedExts.includes(ext)) {
      return res.status(400).json({
        success: false,
        message: "Invalid file format. Only JPG, PNG, and WEBP images are supported.",
      });
    }

    const referenceId = `PPQR_${Date.now()}_${Math.random().toString(36).substring(2, 6).toUpperCase()}`;
    const savedFileName = `${referenceId}.${ext}`;
    const savedFilePath = path.join(QR_RECEIPTS_DIR, savedFileName);
    await fsp.writeFile(savedFilePath, fileBuffer);
    const publicScreenshotUrl = `/uploads/qr-receipts/${savedFileName}`;

    // Process & Save Second Mandate Image: QR Code Image / Scan
    let publicQrImageUrl: string | null = null;
    if (qrImageBase64) {
      let qrBuffer: Buffer;
      try {
        qrBuffer = Buffer.from(qrImageBase64, "base64");
      } catch {
        return res.status(400).json({ success: false, message: "Invalid QR image base64 encoding" });
      }
      if (qrBuffer.length > 2 * 1024 * 1024) {
        return res.status(400).json({ success: false, message: "QR image exceeds maximum 2 MB limit" });
      }
      const qrExt = path.extname(qrImageFilename || "qr.png").replace(".", "").toLowerCase() || "png";
      if (!allowedExts.includes(qrExt)) {
        return res.status(400).json({ success: false, message: "Invalid QR image format. Only JPG, PNG, and WEBP supported." });
      }
      const savedQrFileName = `${referenceId}_qr.${qrExt}`;
      const savedQrFilePath = path.join(QR_RECEIPTS_DIR, savedQrFileName);
      await fsp.writeFile(savedQrFilePath, qrBuffer);
      publicQrImageUrl = `/uploads/qr-receipts/${savedQrFileName}`;
    }

    let upstreamData: any = null;
    try {
      upstreamData = await submitQrFundRequest({
        qr_id: cleanQrId,
        amount: numAmount,
        utr_number: cleanUtr,
        reference_id: referenceId,
        screenshotBuffer: fileBuffer,
        screenshotFilename: savedFileName,
        screenshotMime: screenshotMime || `image/${ext === "jpg" ? "jpeg" : ext}`,
        remarks: cleanRemarks,
      });
    } catch (upstreamErr: any) {
      // Allow local/custom Inventory QRs (added via Admin Inventory) even if upstream switch doesn't host that QR ID
      const localQrInv = await prisma.qrInventory.findUnique({ where: { qrId: cleanQrId } }).catch(() => null);
      if (localQrInv) {
        console.warn(`[QR Submit] Upstream skipped for local inventory QR '${cleanQrId}':`, upstreamErr.message);
      } else {
        await fsp.unlink(savedFilePath).catch(() => {});
        return res.status(400).json({
          success: false,
          message: upstreamErr.message || "Upstream rejected QR fund request",
        });
      }
    }

    const charge = chargeDetails.charge;
    const chargeType = chargeDetails.chargeType;
    const chargeValue = chargeDetails.rateValue;
    const netCredit = chargeDetails.netCredit;

    // Attach settlement mode to remarks so it is permanently preserved and auditable: [MODE:T0] or [MODE:T1]
    const modeTag = `[MODE:${effectiveMode}]`;
    const finalRemarks = cleanRemarks ? `${modeTag} ${cleanRemarks}`.substring(0, 255) : modeTag;

    const createdRequest = await prisma.qrFundRequest.create({
      data: {
        userId,
        qrId: cleanQrId,
        referenceId,
        upstreamRequestId: upstreamData?.request_id || null,
        amount: numAmount,
        charge,
        chargeType,
        chargeValue,
        netCredit,
        utrNumber: cleanUtr,
        screenshotPath: publicScreenshotUrl,
        qrImagePath: publicQrImageUrl,
        remarks: finalRemarks,
        status: "pending",
      },
    });

    await prisma.transaction.create({
      data: {
        userId,
        serviceType: "upi_qr",
        type: "qr_load",
        bank: cleanQrId,
        category: "UPI QR",
        amount: numAmount,
        status: "pending",
        refId: upstreamData?.request_id || referenceId,
        clientRefId: referenceId,
        beneficiary: `QR Fund (${effectiveMode}) (UTR: ${cleanUtr})`,
      },
    }).catch((e) => console.warn("[QR Transaction Create Non-fatal]", e));

    res.status(201).json({
      success: true,
      message: `QR fund request (${effectiveMode} mode) submitted successfully. Waiting for admin approval.`,
      data: {
        id: createdRequest.id,
        reference_id: referenceId,
        request_id: upstreamData?.request_id || null,
        amount: numAmount,
        charge,
        net_credit: netCredit,
        settlement_mode: effectiveMode,
        utr_number: cleanUtr,
        status: "pending",
        created_at: createdRequest.createdAt,
      },
    });
  } catch (err: any) {
    console.error("[QR Submit Error]", err);
    res.status(500).json({
      success: false,
      message: err.message || "Failed to submit QR fund request",
    });
  }
});

// ─── 3b. GET /api/qr/summary — User's QR collections summary & stats ────────
router.get("/summary", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId!;
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);

    const [totalApproved, todayApproved, requests] = await Promise.all([
      prisma.qrFundRequest.aggregate({
        where: { userId, status: "approved" },
        _sum: { netCredit: true, amount: true },
        _count: { id: true },
      }),
      prisma.qrFundRequest.aggregate({
        where: { userId, status: "approved", createdAt: { gte: todayStart } },
        _sum: { netCredit: true, amount: true },
        _count: { id: true },
      }),
      prisma.qrFundRequest.findMany({
        where: { userId },
        orderBy: { createdAt: "desc" },
        take: 100,
      }),
    ]);

    const totalCollections = Number(totalApproved._sum.netCredit ?? totalApproved._sum.amount ?? 0);
    const todayCollections = Number(todayApproved._sum.netCredit ?? todayApproved._sum.amount ?? 0);

    res.json({
      success: true,
      totalCollections,
      totalCount: totalApproved._count.id || 0,
      todayCollections,
      todayCount: todayApproved._count.id || 0,
      requests,
    });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ─── 4. GET /api/qr/my-requests — List current user's requests ───────────────
router.get("/my-requests", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId!;
    const status = req.query.status ? String(req.query.status).trim().toLowerCase() : undefined;
    const page = Math.max(1, Number(req.query.page || 1));
    const limit = Math.min(100, Math.max(5, Number(req.query.limit || 20)));
    const skip = (page - 1) * limit;

    const where: any = { userId };
    if (status && ["pending", "approved", "rejected"].includes(status)) {
      where.status = status;
    }

    const [items, total, userSett] = await Promise.all([
      prisma.qrFundRequest.findMany({
        where,
        orderBy: { createdAt: "desc" },
        skip,
        take: limit,
      }),
      prisma.qrFundRequest.count({ where }),
      prisma.userSettlementSetting.findUnique({ where: { userId } }).catch(() => null),
    ]);

    const defaultMode =
      userSett?.settlementType?.toUpperCase() === "T1" || userSett?.isT0Enabled === false ? "T1" : "T0";

    const mappedItems = items.map((item) => {
      const match = (item.remarks || "").match(/\[MODE:(T0|T1)\]/i);
      const settlementMode = match ? match[1].toUpperCase() : defaultMode;
      return {
        ...item,
        settlementMode,
      };
    });

    res.json({
      success: true,
      items: mappedItems,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ─── 5. GET /api/qr/admin/requests — Admin list across all users ─────────────
router.get("/admin/requests", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const myRole = await prisma.userRole.findFirst({ where: { userId: req.userId! } });
    if (myRole?.role !== "admin") {
      return res.status(403).json({ success: false, message: "Admin access required" });
    }

    const status = req.query.status ? String(req.query.status).trim().toLowerCase() : undefined;
    const search = req.query.search ? String(req.query.search).trim() : undefined;
    const page = Math.max(1, Number(req.query.page || 1));
    const limit = Math.min(100, Math.max(5, Number(req.query.limit || 20)));
    const skip = (page - 1) * limit;

    const where: any = {};
    if (status && ["pending", "approved", "rejected"].includes(status)) {
      where.status = status;
    }
    if (search) {
      where.OR = [
        { utrNumber: { contains: search, mode: "insensitive" } },
        { referenceId: { contains: search, mode: "insensitive" } },
        { upstreamRequestId: { contains: search, mode: "insensitive" } },
      ];
    }

    const [items, total] = await Promise.all([
      prisma.qrFundRequest.findMany({
        where,
        orderBy: { createdAt: "desc" },
        skip,
        take: limit,
      }),
      prisma.qrFundRequest.count({ where }),
    ]);

    const userIds = Array.from(new Set(items.map((i) => i.userId)));
    const [profiles, userSettlements, authUsers, userRoles, allProfiles] = await Promise.all([
      prisma.profile.findMany({
        where: { userId: { in: userIds } },
        select: { userId: true, fullName: true, phone: true, businessName: true },
      }),
      prisma.userSettlementSetting.findMany({
        where: { userId: { in: userIds } },
        select: { userId: true, settlementType: true, isT0Enabled: true },
      }),
      prisma.authUser.findMany({
        where: { userId: { in: userIds } },
        select: { userId: true, email: true },
      }),
      prisma.userRole.findMany({
        where: { userId: { in: userIds } },
        select: { userId: true, role: true },
      }),
      prisma.profile.findMany({
        select: { userId: true },
        orderBy: { createdAt: "asc" },
      }),
    ]);
    const uidMap = new Map<string, string>();
    allProfiles.forEach((p, idx) => {
      uidMap.set(p.userId, `PP${String(idx + 1).padStart(4, "0")}`);
    });
    const emailMap = new Map(authUsers.map((a) => [a.userId, a.email]));
    const roleMap = new Map(userRoles.map((r) => [r.userId, r.role]));
    const profileMap = new Map(profiles.map((p) => [p.userId, p]));
    const settMap = new Map(
      userSettlements.map((s) => [
        s.userId,
        s.settlementType?.toUpperCase() === "T1" || s.isT0Enabled === false ? "T1" : "T0",
      ])
    );

    const enrichedItems = items.map((item) => {
      // Determine settlement mode: from [MODE:T0/T1] tag in remarks, or fallback to user's configured mode
      const match = (item.remarks || "").match(/\[MODE:(T0|T1)\]/i);
      const settlementMode = match ? match[1].toUpperCase() : settMap.get(item.userId) || "T0";
      const prof = profileMap.get(item.userId);

      return {
        ...item,
        settlementMode,
        user: {
          fullName: prof?.fullName || "Unknown",
          phone: prof?.phone || "-",
          email: emailMap.get(item.userId) || "-",
          uid: uidMap.get(item.userId) || "PP0001",
          businessName: prof?.businessName || null,
          role: roleMap.get(item.userId) || "retailer",
        },
      };
    });

    res.json({
      success: true,
      items: enrichedItems,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message });
  }
});

export async function approveQrFundRequest(
  record: { id: string; userId: string; amount: any; netCredit: any; utrNumber: string; referenceId: string; status: string; qrId?: string; remarks?: string | null; charge?: any; chargeType?: string | null; chargeValue?: any },
  creditAmt: number,
  remark: string | null,
  actionBy: string
) {
  if (record.status === "approved") return;
  const wallet = await prisma.wallet.findUnique({ where: { userId: record.userId } });
  if (!wallet) return;

  // Determine QR Company Name (defaults to DBDK)
  let qrCompanyName = "DBDK";
  if (record.qrId) {
    const qrInv = await prisma.qrInventory
      .findUnique({ where: { qrId: record.qrId } })
      .catch(() => null);
    if (qrInv?.companyName) {
      qrCompanyName = qrInv.companyName.trim();
    }
  }

  // ─── RULE MANDATE: STRICT RATE & CHARGE CALCULATION ───
  // Gross Amount from request
  const grossAmt = Number(record.amount || 0);

  // Recalculate / verify charge from configured DB QR rates
  const chargeDetails = await resolveQrChargeDetails(grossAmt, record.userId, qrCompanyName);
  const calcCharge = chargeDetails.found
    ? chargeDetails.charge
    : Number(record.charge ?? 0);
  const rateDisplay = chargeDetails.found
    ? (chargeDetails.chargeType === "percent" ? `${chargeDetails.rateValue}%` : `₹${chargeDetails.rateValue}`)
    : (record.chargeType === "percent" ? `${record.chargeValue}%` : `₹${record.chargeValue || calcCharge}`);

  // Mandate: Net credit MUST strictly be grossAmt - calcCharge
  const finalNetCredit = Math.max(0, Math.round((grossAmt - calcCharge) * 100) / 100);

  // Check if this QR request was submitted in T1 settlement mode
  const modeMatch = (record.remarks || "").match(/\[MODE:(T0|T1)\]/i);
  let isT1 = modeMatch ? modeMatch[1].toUpperCase() === "T1" : false;
  if (!modeMatch) {
    const uSett = await prisma.userSettlementSetting.findUnique({ where: { userId: record.userId } }).catch(() => null);
    isT1 = uSett?.settlementType?.toUpperCase() === "T1" || uSett?.isT0Enabled === false;
  }

  let walletTxn: any = null;

  if (isT1) {
    // T1 MODE: Credit to user's Hold Wallet (t1Balance) & create Hold record so Main Balance is untouched
    const currentT1Bal = Number(wallet.t1Balance || 0);
    const newT1Balance = Math.round((currentT1Bal + finalNetCredit) * 100) / 100;

    const [updatedW, createdHold] = await prisma.$transaction([
      prisma.wallet.update({
        where: { userId: record.userId },
        data: { t1Balance: newT1Balance },
      }),
      prisma.settlementHold.create({
        data: {
          userId: record.userId,
          amount: finalNetCredit,
          reason: `UPI QR Collection (${qrCompanyName}) (T+1 Hold) (Ref: ${record.referenceId}) - Gross: ₹${grossAmt}, Fee: ₹${calcCharge}, Net: ₹${finalNetCredit}`,
          status: "active",
          placedBy: actionBy,
        },
      }),
      prisma.qrFundRequest.update({
        where: { id: record.id },
        data: {
          status: "approved",
          charge: calcCharge,
          netCredit: finalNetCredit,
          chargeType: chargeDetails.found ? chargeDetails.chargeType : record.chargeType || "flat",
          chargeValue: chargeDetails.found ? chargeDetails.rateValue : record.chargeValue || calcCharge,
          reviewedAt: new Date(),
          rejectionReason: remark || null,
        },
      }),
      prisma.transaction.updateMany({
        where: { clientRefId: record.referenceId },
        data: {
          amount: finalNetCredit,
          status: "completed",
          category: "UPI QR",
          serviceType: "upi_qr",
          provider: qrCompanyName.toLowerCase(),
          refId: record.utrNumber,
          beneficiary: `UPI QR (${qrCompanyName}) (T1 Hold) - Gross: ₹${grossAmt}, Fee: ₹${calcCharge}, Net: ₹${finalNetCredit}`,
        },
      }),
      prisma.notification.create({
        data: {
          userId: record.userId,
          title: "QR Payment Received (T+1 Hold) ⏳",
          message: `₹${finalNetCredit.toLocaleString("en-IN")} credited to your Hold Wallet (Gross: ₹${grossAmt.toLocaleString("en-IN")}, Fee: ₹${calcCharge.toFixed(2)} at ${rateDisplay}) for UTR ${record.utrNumber}. Will settle tomorrow night.`,
          type: "success",
        },
      }),
    ]);
  } else {
    // T0 MODE: Instant credit to user's Main Wallet
    const currentBal = Number(wallet.balance || 0);
    const newBalance = Math.round((currentBal + finalNetCredit) * 100) / 100;

    const [, wTxn] = await prisma.$transaction([
      prisma.wallet.update({
        where: { userId: record.userId },
        data: { balance: newBalance },
      }),
      prisma.walletTransaction.create({
        data: {
          toUserId: record.userId,
          amount: finalNetCredit,
          type: "qr_fund_credit",
          description: `UPI QR Pay-in (${qrCompanyName}) (UTR: ${record.utrNumber}) - Gross: ₹${grossAmt.toLocaleString("en-IN")}, Fee: ₹${calcCharge.toFixed(2)} (${rateDisplay}), Net Credit: ₹${finalNetCredit.toLocaleString("en-IN")}`,
          toBalanceAfter: newBalance,
          createdBy: actionBy,
          reference: record.referenceId,
        },
      }),
      prisma.qrFundRequest.update({
        where: { id: record.id },
        data: {
          status: "approved",
          charge: calcCharge,
          netCredit: finalNetCredit,
          chargeType: chargeDetails.found ? chargeDetails.chargeType : record.chargeType || "flat",
          chargeValue: chargeDetails.found ? chargeDetails.rateValue : record.chargeValue || calcCharge,
          reviewedAt: new Date(),
          rejectionReason: remark || null,
        },
      }),
      prisma.transaction.updateMany({
        where: { clientRefId: record.referenceId },
        data: {
          amount: finalNetCredit,
          status: "completed",
          category: "UPI QR",
          serviceType: "upi_qr",
          provider: qrCompanyName.toLowerCase(),
          refId: record.utrNumber,
          beneficiary: `UPI QR (${qrCompanyName}) - Gross: ₹${grossAmt}, Fee: ₹${calcCharge}, Net: ₹${finalNetCredit}`,
        },
      }),
      prisma.notification.create({
        data: {
          userId: record.userId,
          title: "QR Payment Credited 💳",
          message: `₹${finalNetCredit.toLocaleString("en-IN")} credited to your wallet (Gross: ₹${grossAmt.toLocaleString("en-IN")}, Fee: ₹${calcCharge.toFixed(2)} at ${rateDisplay}) for UTR ${record.utrNumber}.`,
          type: "success",
        },
      }),
    ]);
    walletTxn = wTxn;
  }

  if (walletTxn?.id) {
    await prisma.qrFundRequest.update({
      where: { id: record.id },
      data: { walletTxnId: walletTxn.id },
    }).catch(() => {});
  }

  try {
    await distributeHierarchyMargin({
      serviceKey: "upi_qr",
      amount: Number(record.amount),
      retailerUserId: record.userId,
      referenceId: record.referenceId || record.utrNumber,
      isFlat: true,
    });
  } catch (qErr) {
    console.error("[QR Margin Distribution Error]:", qErr);
  }
}

export async function rejectQrFundRequest(
  record: { id: string; userId: string; amount: any; referenceId: string; status: string },
  remark: string
) {
  if (record.status !== "pending") return;
  await prisma.$transaction([
    prisma.qrFundRequest.update({
      where: { id: record.id },
      data: {
        status: "rejected",
        rejectionReason: remark,
        reviewedAt: new Date(),
      },
    }),
    prisma.transaction.updateMany({
      where: { clientRefId: record.referenceId },
      data: { status: "failed" },
    }),
    prisma.notification.create({
      data: {
        userId: record.userId,
        title: "QR Fund Request Rejected",
        message: `Your QR fund request of ₹${record.amount} was rejected: ${remark}`,
        type: "warning",
      },
    }),
  ]);
}

// ─── 6. POST /api/qr/admin/sync/:id — Manually sync status from Upstream ──────
router.post("/admin/sync/:id", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const myRole = await prisma.userRole.findFirst({ where: { userId: req.userId! } });
    if (myRole?.role !== "admin") {
      return res.status(403).json({ success: false, message: "Admin access required" });
    }

    const id = String(req.params.id);
    const record = await prisma.qrFundRequest.findUnique({ where: { id } });
    if (!record) {
      return res.status(404).json({ success: false, message: "QR request record not found" });
    }

    const lookupRef = record.upstreamRequestId || record.referenceId;
    const upstreamDetails = await fetchQrRequestDetails(lookupRef);

    if (!upstreamDetails) {
      return res.status(400).json({ success: false, message: "Upstream record unavailable; use Approve / Reject for local QR requests." });
    }

    const newStatus = String(upstreamDetails.status).toLowerCase();

    if (newStatus === "approved" && record.status === "pending") {
      const netCredit = Number(record.netCredit ?? upstreamDetails.net_credit);
      await approveQrFundRequest(record, netCredit, upstreamDetails.remark || null, req.userId!);
    } else if (newStatus === "rejected" && record.status === "pending") {
      await rejectQrFundRequest(record, upstreamDetails.remark || "Rejected by admin");
    }

    res.json({
      success: true,
      message: `Status synced: ${newStatus}`,
      upstream: upstreamDetails,
    });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ─── 6b. POST /api/qr/admin/review/:id — Admin Approve / Reject local QR request ─
router.post("/admin/review/:id", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const myRole = await prisma.userRole.findFirst({ where: { userId: req.userId! } });
    if (myRole?.role !== "admin") {
      return res.status(403).json({ success: false, message: "Admin access required" });
    }

    const id = String(req.params.id);
    const action = String(req.body.action || "").trim().toLowerCase();
    const remark = req.body.remark ? String(req.body.remark).trim() : null;

    if (action !== "approve" && action !== "reject") {
      return res.status(400).json({ success: false, message: "Invalid action. Expected 'approve' or 'reject'." });
    }

    const record = await prisma.qrFundRequest.findUnique({ where: { id } });
    if (!record) {
      return res.status(404).json({ success: false, message: "QR request record not found" });
    }
    if (record.status !== "pending") {
      return res.status(400).json({ success: false, message: `Request is already ${record.status}` });
    }

    if (action === "approve") {
      await approveQrFundRequest(record, Number(record.netCredit), remark, req.userId!);
      return res.json({ success: true, message: "QR fund request approved and wallet credited." });
    }

    await rejectQrFundRequest(record, remark || "Rejected by admin");
    return res.json({ success: true, message: "QR fund request rejected." });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ─── 7. Rate Setting APIs for QR ─────────────────────────────────────────────
router.get("/rates", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    res.json({ success: true, ranges: QR_CHARGE_RANGES });
  } catch (e: any) {
    res.status(500).json({ success: false, message: e.message });
  }
});

router.post("/rates", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const roleRow = await prisma.userRole.findFirst({ where: { userId: req.userId! } });
    if (roleRow?.role !== "admin") {
      return res.status(403).json({ success: false, message: "Admin access required" });
    }

    const { ranges } = req.body;
    if (Array.isArray(ranges)) {
      QR_CHARGE_RANGES = ranges;
      persistQrRanges();
    }
    res.json({ success: true, message: "QR charge rates updated successfully", ranges: QR_CHARGE_RANGES });
  } catch (e: any) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// User-specific overrides for QR
router.get("/overrides", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const overrides = await prisma.userCommissionOverride.findMany({
      where: { serviceKey: "upi-qr" },
      orderBy: { createdAt: "desc" },
    });
    res.json({ success: true, overrides });
  } catch (e: any) {
    res.status(500).json({ success: false, message: e.message });
  }
});

router.post("/overrides", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const roleRow = await prisma.userRole.findFirst({ where: { userId: req.userId! } });
    if (roleRow?.role !== "admin") {
      return res.status(403).json({ success: false, message: "Admin access required" });
    }

    const { targetUserId, chargeValue, chargeType } = req.body;
    if (!targetUserId) {
      return res.status(400).json({ success: false, message: "targetUserId required" });
    }

    const existing = await prisma.userCommissionOverride.findFirst({
      where: { targetUserId, serviceKey: "upi-qr" },
    });

    if (chargeValue == null || chargeValue === "") {
      if (existing) {
        await prisma.userCommissionOverride.update({
          where: { id: existing.id },
          data: { isActive: false },
        });
      }
      return res.json({ success: true, message: "Custom QR rate cleared; admin default applies" });
    }

    if (existing) {
      await prisma.userCommissionOverride.update({
        where: { id: existing.id },
        data: {
          chargeValue: Number(chargeValue),
          chargeType: chargeType || "flat",
          commissionValue: Number(chargeValue),
          commissionType: chargeType || "flat",
          isActive: true,
        },
      });
    } else {
      await prisma.userCommissionOverride.create({
        data: {
          setBy: req.userId!,
          targetUserId,
          serviceKey: "upi-qr",
          serviceLabel: "UPI QR Portal",
          chargeValue: Number(chargeValue),
          chargeType: chargeType || "flat",
          commissionValue: Number(chargeValue),
          commissionType: chargeType || "flat",
          isActive: true,
        },
      });
    }

    res.json({ success: true, message: "Custom QR rate saved successfully" });
  } catch (e: any) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// ─── 7b. Hierarchical QR Slabs APIs (Multi-Company & DBDK Bound) ──────────────
router.get("/charge-ranges", async (req: Request, res: Response) => {
  try {
    const companyQuery = req.query.company ? String(req.query.company).trim() : null;

    // Distinct list of companies from configured ranges
    const distinctCompanies = Array.from(
      new Set([
        "DBDK",
        ...QR_CHARGE_RANGES.map((r) => (r.companyName || "DBDK").trim()),
      ])
    ).filter(Boolean);

    // Also look up any companies registered in InventoryCompany with category "QR"
    try {
      const invQrCompanies = await prisma.inventoryCompany.findMany({
        where: { category: "QR" },
        select: { name: true },
      });
      invQrCompanies.forEach((c) => {
        if (c.name && !distinctCompanies.some((existing) => existing.toUpperCase() === c.name.trim().toUpperCase())) {
          distinctCompanies.push(c.name.trim());
        }
      });
    } catch (_) {}

    let ranges = QR_CHARGE_RANGES;
    if (companyQuery && companyQuery.toLowerCase() !== "all") {
      ranges = QR_CHARGE_RANGES.filter(
        (r) => (r.companyName || "DBDK").toLowerCase() === companyQuery.toLowerCase()
      );
    }

    return res.json({
      success: true,
      ranges,
      allRanges: QR_CHARGE_RANGES,
      companies: distinctCompanies,
    });
  } catch (e: any) {
    return res.status(500).json({ success: false, message: e.message });
  }
});

router.post("/charge-ranges", async (req: Request, res: Response) => {
  try {
    const { ranges, companyName, replaceCompanyOnly } = req.body;
    const targetComp = (companyName || "DBDK").trim();

    if (!Array.isArray(ranges)) {
      return res.status(400).json({ success: false, message: "Ranges array required" });
    }

    const sanitizedRanges: QrChargeRange[] = ranges.map((r: any, idx: number) => ({
      id: r.id || `qr_slab_${Date.now()}_${idx + 1}`,
      companyName: (r.companyName || targetComp || "DBDK").trim(),
      minAmount: Number(r.minAmount),
      maxAmount: Number(r.maxAmount),
      rateType: r.rateType === "PERCENT" ? "PERCENT" : "FLAT_FEE",
      rateValue: Number(r.rateValue || 0),
      newRate: r.newRate != null && !isNaN(Number(r.newRate)) ? Number(r.newRate) : null,
      rateT1: r.rateT1 != null && !isNaN(Number(r.rateT1)) ? Number(r.rateT1) : null,
      sortOrder: Number(r.sortOrder ?? idx + 1),
      status: r.status === "Inactive" ? "Inactive" : "Active",
    }));

    if (replaceCompanyOnly && targetComp) {
      // Replace only slabs for this company
      const otherRanges = QR_CHARGE_RANGES.filter(
        (r) => (r.companyName || "DBDK").toLowerCase() !== targetComp.toLowerCase()
      );
      QR_CHARGE_RANGES = [...otherRanges, ...sanitizedRanges];
    } else {
      QR_CHARGE_RANGES = sanitizedRanges;
    }

    persistQrRanges();

    // Ensure company is saved in inventory_companies table as category "QR"
    try {
      if (targetComp) {
        const existingComp = await prisma.inventoryCompany.findFirst({
          where: {
            category: "QR",
            name: { equals: targetComp, mode: "insensitive" },
          },
        });
        if (!existingComp) {
          await prisma.inventoryCompany.create({
            data: {
              category: "QR",
              name: targetComp,
            },
          });
        }
      }
    } catch (_) {}

    return res.json({
      success: true,
      message: `DB QR rates for ${targetComp} updated successfully`,
      ranges: QR_CHARGE_RANGES.filter(
        (r) => (r.companyName || "DBDK").toLowerCase() === targetComp.toLowerCase()
      ),
      allRanges: QR_CHARGE_RANGES,
    });
  } catch (e: any) {
    return res.status(500).json({ success: false, message: e.message });
  }
});

router.post("/add-company", async (req: Request, res: Response) => {
  try {
    const { companyName, minAmount, maxAmount, rateType, rateValue, newRate } = req.body;
    const cleanComp = String(companyName || "").trim();
    if (!cleanComp) {
      return res.status(400).json({ success: false, message: "Company name is required." });
    }

    // Check if company already has slabs
    const exists = QR_CHARGE_RANGES.some(
      (r) => (r.companyName || "DBDK").toLowerCase() === cleanComp.toLowerCase()
    );

    if (exists) {
      return res.status(400).json({
        success: false,
        message: `Company '${cleanComp}' already exists in DB QR Rates. Please select it from the company tabs.`,
      });
    }

    // Create initial default slab for this company
    const newSlab: QrChargeRange = {
      id: `qr_${cleanComp.toLowerCase().replace(/[^a-z0-9]/g, "_")}_1`,
      companyName: cleanComp,
      minAmount: Number(minAmount) || 1,
      maxAmount: Number(maxAmount) || 2000,
      rateType: rateType === "FLAT_FEE" ? "FLAT_FEE" : "PERCENT",
      rateValue: Number(rateValue || 0.7),
      newRate: newRate != null && !isNaN(Number(newRate)) ? Number(newRate) : null,
      sortOrder: 1,
      status: "Active",
    };

    QR_CHARGE_RANGES.push(newSlab);
    persistQrRanges();

    try {
      await prisma.inventoryCompany.upsert({
        where: {
          category_name: {
            category: "QR",
            name: cleanComp,
          },
        },
        update: {},
        create: {
          category: "QR",
          name: cleanComp,
        },
      });
    } catch (_) {}

    return res.json({
      success: true,
      message: `Company '${cleanComp}' registered with initial rate slab.`,
      company: cleanComp,
      slab: newSlab,
    });
  } catch (e: any) {
    return res.status(500).json({ success: false, message: e.message });
  }
});

router.get("/hierarchy-ranges", async (req: Request, res: Response) => {
  try {
    const targetRole = String(req.query.targetRole || "retailer").toLowerCase().replace(/[\s-]/g, "_");
    const company = req.query.company ? String(req.query.company).trim() : "DBDK";
    const ranges = getRoleHierarchyQrRanges(targetRole, company);
    return res.json({ success: true, data: ranges });
  } catch (e: any) {
    return res.status(500).json({ success: false, message: e.message });
  }
});

router.get("/all-hierarchy-ranges", (req: Request, res: Response) => {
  try {
    const company = req.query.company ? String(req.query.company).trim() : "DBDK";
    return res.json({
      success: true,
      data: {
        super_distributor: getRoleHierarchyQrRanges("super_distributor", company),
        master_distributor: getRoleHierarchyQrRanges("master_distributor", company),
        distributor: getRoleHierarchyQrRanges("distributor", company),
        retailer: getRoleHierarchyQrRanges("retailer", company),
      },
    });
  } catch (e: any) {
    return res.status(500).json({ success: false, message: e.message });
  }
});

router.post("/hierarchy-ranges", async (req: Request, res: Response) => {
  try {
    const authHeader = req.headers.authorization;
    let userId = (req.headers["x-user-id"] || req.headers["x-client-id"]) as string;
    if (!userId && authHeader && authHeader.startsWith("Bearer ")) {
      try {
        const decoded = jwt.verify(authHeader.split(" ")[1], process.env.BACKEND_JWT_SECRET || "dev_backend_secret_change_me") as any;
        if (decoded?.sub) userId = decoded.sub;
      } catch (_) {}
    }
    const { role, ranges, company } = req.body;
    const rk = String(role || "super_distributor").toLowerCase().replace(/[\s-]/g, "_");
    const targetComp = company ? String(company).trim() : "DBDK";

    if (userId) {
      const uRole = await prisma.userRole.findFirst({ where: { userId } });
      const roleName = String(uRole?.role || "").toLowerCase();
      const isAdmin = ["admin", "super_admin", "staff"].includes(roleName);
      if (!isAdmin) {
        if (roleName === "retailer") {
          return res.status(403).json({ success: false, message: "Retailers cannot configure downline rates." });
        }
        if (roleName !== rk) {
          return res.status(403).json({ success: false, message: `Access denied. You can only configure rates for your own downline (${roleName}).` });
        }
      }
    }

    if (!["super_distributor", "master_distributor", "distributor", "retailer", "admin"].includes(rk)) {
      return res.status(400).json({ success: false, message: "Invalid role for setting rates" });
    }

    if (!Array.isArray(ranges) || ranges.length === 0) {
      return res.status(400).json({ success: false, message: "Ranges array is required" });
    }

    const currentRanges = getRoleHierarchyQrRanges(rk, targetComp);
    if (!QR_HIERARCHY_RANGES[rk]) {
      QR_HIERARCHY_RANGES[rk] = {};
    }

    for (const item of ranges) {
      const slabId = item.slabId || item.id;
      const downlineVal = parseFloat(item.downlineRate);
      if (!slabId || isNaN(downlineVal) || downlineVal < 0) continue;

      const existing = currentRanges.find((r) => r.id === slabId || r.slabId === slabId);
      if (existing && downlineVal < existing.myCharge) {
        return res.status(400).json({
          success: false,
          message: `Floor Rate Violation: Downline rate for ₹${existing.minAmount}–₹${existing.maxAmount} cannot be lower than your charge (${existing.myCharge}).`,
        });
      }

      QR_HIERARCHY_RANGES[rk][slabId] = Math.round(downlineVal * 100) / 100;
    }

    persistQrHierarchy();
    const updated = getRoleHierarchyQrRanges(rk, targetComp);
    return res.json({ success: true, message: "Downline QR charges saved successfully", data: updated });
  } catch (e: any) {
    return res.status(500).json({ success: false, message: e.message });
  }
});

// ─── 8. POST /api/qr/webhook — Upstream Webhook Handler ───────────────────────
export async function processQrWebhookPayload(body: any): Promise<{ success: boolean; message: string }> {
  const { event, data } = body || {};
  console.log(`[QR Webhook Event] ${event}`, data);

  if (!data) {
    return { success: true, message: "No data payload" };
  }

  const { reference_id, request_id, qr_id, utr_number, amount, charge, net_credit, status, remark } = data;

  let record = await prisma.qrFundRequest.findFirst({
    where: {
      OR: [
        ...(reference_id ? [{ referenceId: reference_id }] : []),
        ...(request_id ? [{ upstreamRequestId: request_id }] : []),
      ],
    },
  });

  // Determine QR company: check qrInventory or default to "DBDK"
  let compName = "DBDK";
  let assignedUid: string | null = null;
  const cleanQrId = qr_id ? String(qr_id).trim() : null;

  if (cleanQrId) {
    const qrInv = await prisma.qrInventory
      .findUnique({
        where: { qrId: cleanQrId },
        include: { assignments: { orderBy: { assignedAt: "asc" } } },
      })
      .catch(() => null);

    if (qrInv?.companyName) {
      compName = qrInv.companyName.trim();
    }
    assignedUid = qrInv?.assignedUserId || qrInv?.assignments?.[0]?.userId || null;
  }

  // If no prior QrFundRequest exists, check whether qr_id belongs to an assigned local QrInventory item
  if (!record && cleanQrId && assignedUid) {
    const ref = String(reference_id || request_id || `QRWH_${Date.now()}`).trim();
    const utr = String(utr_number || ref).trim().toUpperCase();
    const grossAmt = Number(amount || 0);

    // Mandatorily resolve charge using our DB QR Rates for this company
    const whChargeDetails = await resolveQrChargeDetails(grossAmt, assignedUid, compName);
    const calcCharge = whChargeDetails.found ? whChargeDetails.charge : Number(charge ?? 0);
    const resolvedNet = whChargeDetails.found
      ? whChargeDetails.netCredit
      : Math.max(0, Math.round((grossAmt - calcCharge) * 100) / 100);

    record = await prisma.qrFundRequest.create({
      data: {
        userId: assignedUid,
        qrId: cleanQrId,
        referenceId: ref,
        upstreamRequestId: request_id ? String(request_id) : null,
        amount: grossAmt,
        charge: calcCharge,
        chargeType: whChargeDetails.found ? whChargeDetails.chargeType : "flat",
        chargeValue: whChargeDetails.found ? whChargeDetails.rateValue : calcCharge,
        netCredit: resolvedNet,
        utrNumber: utr,
        remarks: remark ? String(remark) : `${compName} Webhook QR Collection`,
        status: "pending",
      },
    });

    await prisma.transaction
      .create({
        data: {
          userId: assignedUid,
          serviceType: "upi_qr",
          type: "qr_load",
          bank: cleanQrId,
          category: "UPI QR",
          amount: grossAmt,
          status: "pending",
          refId: String(request_id || ref),
          clientRefId: ref,
          beneficiary: `${compName} QR Fund (UTR: ${utr})`,
        },
      })
      .catch(() => {});
  }

  // Mandatorily enforce our DB QR Rate calculation for DBDK / Company QRs if record exists
  if (record) {
    const grossAmt = Number(record.amount || amount || 0);
    if (grossAmt > 0) {
      const whCharge = await resolveQrChargeDetails(grossAmt, record.userId, compName);
      if (whCharge.found) {
        (record as any).charge = whCharge.charge;
        (record as any).netCredit = whCharge.netCredit;
        record.chargeType = whCharge.chargeType;
        (record as any).chargeValue = whCharge.rateValue;

        await prisma.qrFundRequest
          .update({
            where: { id: record.id },
            data: {
              charge: whCharge.charge,
              netCredit: whCharge.netCredit,
              chargeType: whCharge.chargeType,
              chargeValue: whCharge.rateValue,
            },
          })
          .catch(() => {});
      }
    }
  }

  if (!record) {
    console.warn("[QR Webhook] Record not found for reference:", reference_id || request_id);
    return { success: true, message: "Record not found locally, ignored" };
  }

  if (event === "qr_fund.approved" || status === "approved") {
    if (record.status !== "approved") {
      const creditAmt = Number(record.netCredit);
      await approveQrFundRequest(record, creditAmt, remark || null, record.userId);
    }
  } else if (event === "qr_fund.rejected" || status === "rejected") {
    if (record.status === "pending") {
      await rejectQrFundRequest(record, remark || "Invalid UTR");
    }
  }

  return { success: true, message: "Webhook processed" };
}

router.post("/webhook", async (req: Request, res: Response) => {
  try {
    const rawSignature = (
      req.headers["x-webhook-signature"] ||
      req.headers["X-Webhook-Signature"] ||
      ""
    ) as string;

    const rawBody = JSON.stringify(req.body);
    const isValid = verifyQrWebhookSignature(rawBody, rawSignature);

    if (!isValid) {
      console.warn("[QR Webhook] Unauthorized signature rejection:", rawSignature);
      return res.status(401).json({ success: false, message: "Unauthorized: Invalid webhook signature" });
    }

    const result = await processQrWebhookPayload(req.body);
    return res.status(200).json(result);
  } catch (err: any) {
    console.error("[QR Webhook Error]", err);
    return res.status(500).json({ success: false, message: err.message });
  }
});

export default router;
