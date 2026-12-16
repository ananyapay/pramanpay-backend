import { Router } from "express";
import fs from "fs";
import path from "path";
import { prisma } from "../index";
import { requireAuth, AuthRequest } from "../middleware/auth";
import { ddprintKycService } from "../services/ddprintKycService";

const router = Router();

// ─── KYC Rate Settings ───────────────────────────────────────────────────────
const KYC_RATES_FILE = path.join(__dirname, "../../data/kyc_rates.json");

export interface KycRatesConfig {
  aadhaarBaseRate: number; // ₹5.00 flat base from provider
  aadhaarRetailRate: number; // ₹5.00 default charged to user
  panBaseRate: number; // ₹3.00 flat base from provider
  panRetailRate: number; // ₹3.00 default charged to user
}

const DEFAULT_KYC_RATES: KycRatesConfig = {
  aadhaarBaseRate: 5.0,
  aadhaarRetailRate: 5.0,
  panBaseRate: 3.0,
  panRetailRate: 3.0,
};

let kycRates: KycRatesConfig = { ...DEFAULT_KYC_RATES };

function loadKycRates() {
  try {
    if (fs.existsSync(KYC_RATES_FILE)) {
      const raw = fs.readFileSync(KYC_RATES_FILE, "utf-8");
      const parsed = JSON.parse(raw);
      kycRates = {
        aadhaarBaseRate: Number(parsed.aadhaarBaseRate ?? DEFAULT_KYC_RATES.aadhaarBaseRate),
        aadhaarRetailRate: Number(parsed.aadhaarRetailRate ?? DEFAULT_KYC_RATES.aadhaarRetailRate),
        panBaseRate: Number(parsed.panBaseRate ?? DEFAULT_KYC_RATES.panBaseRate),
        panRetailRate: Number(parsed.panRetailRate ?? DEFAULT_KYC_RATES.panRetailRate),
      };
    } else {
      persistKycRates();
    }
  } catch (err: any) {
    console.warn("[KYC] Failed to load kyc_rates.json:", err.message);
  }
}

function persistKycRates() {
  try {
    const dir = path.dirname(KYC_RATES_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(KYC_RATES_FILE, JSON.stringify(kycRates, null, 2), "utf-8");
  } catch (err: any) {
    console.warn("[KYC] Failed to persist kyc_rates.json:", err.message);
  }
}

loadKycRates();

// ─── Rate Settings Endpoints ─────────────────────────────────────────────────
// GET /api/kyc/rates
router.get("/rates", (_req, res) => {
  return res.json({
    success: true,
    rates: kycRates,
  });
});

// POST /api/kyc/rates (Admin only)
router.post("/rates", requireAuth, async (req: AuthRequest, res) => {
  try {
    const roleRow = await prisma.userRole.findFirst({ where: { userId: req.userId! } });
    if (roleRow?.role !== "admin") {
      return res.status(403).json({ success: false, message: "Forbidden: Admin access required" });
    }

    const { aadhaarRetailRate, panRetailRate } = req.body;
    if (aadhaarRetailRate != null && !isNaN(Number(aadhaarRetailRate))) {
      kycRates.aadhaarRetailRate = Math.max(0, Number(aadhaarRetailRate));
    }
    if (panRetailRate != null && !isNaN(Number(panRetailRate))) {
      kycRates.panRetailRate = Math.max(0, Number(panRetailRate));
    }

    persistKycRates();

    return res.json({
      success: true,
      message: "KYC rates updated successfully",
      rates: kycRates,
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// ─── Live KYC Verification: Aadhaar ──────────────────────────────────────────
// POST /api/kyc/aadhaar/generate-otp
router.post("/aadhaar/generate-otp", requireAuth, async (req: AuthRequest, res) => {
  const userId = req.userId!;
  const { aadhaar_number } = req.body;

  const cleanAadhaar = String(aadhaar_number || "").replace(/\D/g, "");
  if (cleanAadhaar.length !== 12) {
    return res.status(400).json({
      success: false,
      message: "Invalid Aadhaar number. Must be exactly 12 digits.",
    });
  }

  const charge = Number(kycRates.aadhaarRetailRate || 5.0);

  try {
    // 1. Check user wallet balance
    const wallet = await prisma.wallet.findUnique({ where: { userId } });
    const currentBalance = Number(wallet?.balance || 0);

    if (currentBalance < charge) {
      return res.status(400).json({
        success: false,
        message: `Insufficient wallet balance. Aadhaar verification fee is ₹${charge.toFixed(2)}, your balance is ₹${currentBalance.toFixed(2)}.`,
      });
    }

    // 2. Debit fee from wallet
    const maskedAadhaar = `XXXXXXXX${cleanAadhaar.slice(-4)}`;
    const newBalance = currentBalance - charge;
    const refCode = `KYC_ADH_${Date.now()}_${Math.random().toString(36).substring(2, 6).toUpperCase()}`;

    await prisma.$transaction([
      prisma.wallet.update({
        where: { userId },
        data: { balance: newBalance },
      }),
      prisma.walletTransaction.create({
        data: {
          toUserId: userId,
          amount: -charge,
          type: "kyc_fee",
          description: `Aadhaar Verification Fee (${maskedAadhaar})`,
          reference: refCode,
          toBalanceAfter: newBalance,
          createdBy: userId,
        },
      }),
    ]);

    // 3. Call Upstream Provider
    try {
      const upstreamRes = await ddprintKycService.generateAadhaarOtp(cleanAadhaar);

      return res.json({
        success: true,
        message: upstreamRes.message || "OTP sent to the mobile number linked with Aadhaar.",
        data: {
          ...upstreamRes.data,
          charge_amount: charge,
          wallet_balance: newBalance,
        },
      });
    } catch (upstreamErr: any) {
      // 4. Auto Refund if OTP generation failed
      console.warn("[Aadhaar OTP Failed] Issuing immediate refund to user wallet:", upstreamErr.message);
      const refundedBalance = newBalance + charge;

      await prisma.$transaction([
        prisma.wallet.update({
          where: { userId },
          data: { balance: refundedBalance },
        }),
        prisma.walletTransaction.create({
          data: {
            toUserId: userId,
            amount: charge,
            type: "refund",
            description: `Refund: Aadhaar OTP Failed (${maskedAadhaar})`,
            reference: `REF_${refCode}`,
            toBalanceAfter: refundedBalance,
            createdBy: userId,
          },
        }),
      ]);

      return res.status(400).json({
        success: false,
        message: upstreamErr.message || "Failed to generate Aadhaar OTP. Verification fee has been refunded.",
        refunded: true,
      });
    }
  } catch (err: any) {
    console.error("[KYC Generate Aadhaar OTP Error]:", err);
    return res.status(500).json({ success: false, message: err.message || "Internal server error" });
  }
});

// POST /api/kyc/aadhaar/submit-otp
router.post("/aadhaar/submit-otp", requireAuth, async (req: AuthRequest, res) => {
  const userId = req.userId!;
  const { reference_id, otp } = req.body;

  const cleanRef = String(reference_id || "").trim();
  const cleanOtp = String(otp || "").trim();

  if (!cleanRef || !cleanOtp) {
    return res.status(400).json({
      success: false,
      message: "reference_id and 6-digit otp are required.",
    });
  }

  try {
    const upstreamRes = await ddprintKycService.submitAadhaarOtp(cleanRef, cleanOtp);

    // Save verified Aadhaar document record in Neon DB
    const verifiedData = upstreamRes.data;
    const docName = `Aadhaar Card (${verifiedData.id_number_masked || "Verified"})`;

    const existingDoc = await prisma.kycDocument.findFirst({
      where: { userId, docType: "aadhaar" },
    });

    if (existingDoc) {
      await prisma.kycDocument.update({
        where: { id: existingDoc.id },
        data: {
          status: "pending",
          fileName: docName,
          reviewNote: `Live UIDAI API Verified (${verifiedData.full_name || "Success"})`,
          updatedAt: new Date(),
        },
      });
    } else {
      await prisma.kycDocument.create({
        data: {
          userId,
          docType: "aadhaar",
          filePath: "api_verified_aadhaar",
          fileName: docName,
          status: "pending",
          reviewNote: `Live UIDAI API Verified (${verifiedData.full_name || "Success"})`,
        },
      });
    }

    // Save verified Aadhaar number & set profile kycStatus if not already approved
    const profile = await prisma.profile.findUnique({ where: { userId } });
    if (profile) {
      const aadhaarToSave = verifiedData.id_number_masked || profile.aadhaarNumber || null;
      const nextStatus =
        profile.kycStatus === "approved" || profile.kycStatus === "verified"
          ? profile.kycStatus
          : "pending";
      await prisma.profile.update({
        where: { userId },
        data: {
          kycStatus: nextStatus,
          ...(aadhaarToSave ? { aadhaarNumber: aadhaarToSave } : {}),
        },
      });
    }

    return res.json({
      success: true,
      message: "Aadhaar verified successfully via OTP. Application submitted for Admin approval.",
      data: verifiedData,
    });
  } catch (err: any) {
    console.error("[KYC Submit Aadhaar OTP Error]:", err);
    return res.status(400).json({
      success: false,
      message: err.message || "Failed to verify Aadhaar OTP.",
    });
  }
});

// ─── Live KYC Verification: PAN ──────────────────────────────────────────────
// POST /api/kyc/pan
router.post("/pan", requireAuth, async (req: AuthRequest, res) => {
  const userId = req.userId!;
  const { pan_number } = req.body;

  const cleanPan = String(pan_number || "").trim().toUpperCase();
  const panRegex = /^[A-Z]{5}[0-9]{4}[A-Z]{1}$/;
  if (!panRegex.test(cleanPan)) {
    return res.status(400).json({
      success: false,
      message: "Invalid PAN format. Must be 10 characters (e.g. ABCDE1234F).",
    });
  }

  const charge = Number(kycRates.panRetailRate || 3.0);

  try {
    // 1. Check user wallet balance
    const wallet = await prisma.wallet.findUnique({ where: { userId } });
    const currentBalance = Number(wallet?.balance || 0);

    if (currentBalance < charge) {
      return res.status(400).json({
        success: false,
        message: `Insufficient wallet balance. PAN verification fee is ₹${charge.toFixed(2)}, your balance is ₹${currentBalance.toFixed(2)}.`,
      });
    }

    // 2. Debit fee from wallet
    const maskedPan = `XXXXXX${cleanPan.slice(-4)}`;
    const newBalance = currentBalance - charge;
    const refCode = `KYC_PAN_${Date.now()}_${Math.random().toString(36).substring(2, 6).toUpperCase()}`;

    await prisma.$transaction([
      prisma.wallet.update({
        where: { userId },
        data: { balance: newBalance },
      }),
      prisma.walletTransaction.create({
        data: {
          toUserId: userId,
          amount: -charge,
          type: "kyc_fee",
          description: `PAN Verification Fee (${maskedPan})`,
          reference: refCode,
          toBalanceAfter: newBalance,
          createdBy: userId,
        },
      }),
    ]);

    // 3. Call Upstream Provider
    try {
      const upstreamRes = await ddprintKycService.verifyPan(cleanPan);
      const verifiedData = upstreamRes.data;

      // Save verified PAN document record in Neon DB
      const docName = `PAN Card (${verifiedData.id_number_masked || cleanPan})`;
      const existingDoc = await prisma.kycDocument.findFirst({
        where: { userId, docType: "pan" },
      });

      if (existingDoc) {
        await prisma.kycDocument.update({
          where: { id: existingDoc.id },
          data: {
            status: "pending",
            fileName: docName,
            reviewNote: `Live IT Dept API Verified (${verifiedData.full_name || "Success"})`,
            updatedAt: new Date(),
          },
        });
      } else {
        await prisma.kycDocument.create({
          data: {
            userId,
            docType: "pan",
            filePath: "api_verified_pan",
            fileName: docName,
            status: "pending",
            reviewNote: `Live IT Dept API Verified (${verifiedData.full_name || "Success"})`,
          },
        });
      }

      // Save verified PAN number & set profile kycStatus if not already approved
      const profile = await prisma.profile.findUnique({ where: { userId } });
      if (profile) {
        const panToSave = verifiedData.id_number_masked || cleanPan || profile.panNumber || null;
        const nextStatus =
          profile.kycStatus === "approved" || profile.kycStatus === "verified"
            ? profile.kycStatus
            : "pending";
        await prisma.profile.update({
          where: { userId },
          data: {
            kycStatus: nextStatus,
            ...(panToSave ? { panNumber: panToSave } : {}),
          },
        });
      }

      return res.json({
        success: true,
        message: upstreamRes.message || "PAN verified successfully via Income Tax API. Application submitted for Admin approval.",
        data: {
          ...verifiedData,
          charge_amount: charge,
          wallet_balance: newBalance,
        },
      });
    } catch (upstreamErr: any) {
      // 4. Auto Refund if upstream gateway error
      console.warn("[PAN Verify Failed] Issuing immediate refund to user wallet:", upstreamErr.message);
      const refundedBalance = newBalance + charge;

      await prisma.$transaction([
        prisma.wallet.update({
          where: { userId },
          data: { balance: refundedBalance },
        }),
        prisma.walletTransaction.create({
          data: {
            toUserId: userId,
            amount: charge,
            type: "refund",
            description: `Refund: PAN Verification Failed (${maskedPan})`,
            reference: `REF_${refCode}`,
            toBalanceAfter: refundedBalance,
            createdBy: userId,
          },
        }),
      ]);

      return res.status(400).json({
        success: false,
        message: upstreamErr.message || "Failed to verify PAN. Verification fee has been refunded.",
        refunded: true,
      });
    }
  } catch (err: any) {
    console.error("[KYC Verify PAN Error]:", err);
    return res.status(500).json({ success: false, message: err.message || "Internal server error" });
  }
});

// ─── Fetch Verification from Upstream ────────────────────────────────────────
// GET /api/kyc/upstream/:reference
router.get("/upstream/:reference", requireAuth, async (req: AuthRequest, res) => {
  try {
    const data = await ddprintKycService.getVerification(req.params.reference);
    return res.json(data);
  } catch (err: any) {
    return res.status(400).json({ success: false, message: err.message });
  }
});

// GET /api/kyc/upstream-list (Admin only)
router.get("/upstream-list", requireAuth, async (req: AuthRequest, res) => {
  try {
    const roleRow = await prisma.userRole.findFirst({ where: { userId: req.userId! } });
    if (roleRow?.role !== "admin") {
      return res.status(403).json({ success: false, message: "Forbidden" });
    }

    const { type, status, from, to, per_page } = req.query;
    const data = await ddprintKycService.listVerifications({
      type: type ? String(type) : undefined,
      status: status ? String(status) : undefined,
      from: from ? String(from) : undefined,
      to: to ? String(to) : undefined,
      per_page: per_page ? Number(per_page) : undefined,
    });
    return res.json(data);
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// ─── Existing Document Management ────────────────────────────────────────────
// GET /api/kyc — get KYC documents (admin sees all, others see their own)
router.get("/", requireAuth, async (req: AuthRequest, res) => {
  try {
    const roleRow = await prisma.userRole.findFirst({ where: { userId: req.userId! } });
    const isAdmin = roleRow?.role === "admin";

    const where = isAdmin ? {} : { userId: req.userId! };
    const docs = await prisma.kycDocument.findMany({
      where,
      orderBy: { createdAt: "desc" },
    });

    // Enrich with user names if admin
    if (isAdmin) {
      const userIds = Array.from(new Set(docs.map((d) => d.userId)));
      const profiles = await prisma.profile.findMany({
        where: { userId: { in: userIds } },
        select: { userId: true, fullName: true },
      });
      const roles = await prisma.userRole.findMany({
        where: { userId: { in: userIds } },
        select: { userId: true, role: true },
      });

      const profileMap = new Map(profiles.map((p) => [p.userId, p.fullName]));
      const roleMap = new Map(roles.map((r) => [r.userId, r.role]));

      const enriched = docs.map((d) => ({
        ...d,
        user_name: profileMap.get(d.userId) || "Unknown",
        user_role: roleMap.get(d.userId) || "—",
      }));
      return res.json(enriched);
    }

    res.json(docs);
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/kyc — create a new KYC document record
router.post("/", requireAuth, async (req: AuthRequest, res) => {
  const { doc_type, file_path, file_name } = req.body;
  if (!doc_type || !file_path || !file_name) {
    return res.status(400).json({ error: "Missing required fields" });
  }
  try {
    const doc = await prisma.kycDocument.create({
      data: {
        userId: req.userId!,
        docType: doc_type,
        filePath: file_path,
        fileName: file_name,
        status: "pending",
      },
    });

    // Update profile kyc_status to pending if it was rejected or NULL
    const profile = await prisma.profile.findUnique({ where: { userId: req.userId! } });
    if (profile && (profile.kycStatus === "rejected" || !profile.kycStatus)) {
      await prisma.profile.update({
        where: { userId: req.userId! },
        data: { kycStatus: "pending" },
      });
    }

    res.json(doc);
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// PATCH /api/kyc/:id/review — review a KYC document (admin only)
router.patch("/:id/review", requireAuth, async (req: AuthRequest, res) => {
  const { action, note } = req.body; // action: "approved" | "rejected"
  try {
    const roleRow = await prisma.userRole.findFirst({ where: { userId: req.userId! } });
    if (roleRow?.role !== "admin") return res.status(403).json({ error: "Forbidden" });

    const doc = await prisma.kycDocument.findUnique({ where: { id: req.params.id } });
    if (!doc) return res.status(404).json({ error: "Document not found" });

    const updatedDoc = await prisma.kycDocument.update({
      where: { id: req.params.id },
      data: {
        status: action,
        reviewNote: note || null,
        reviewedBy: req.userId!,
        reviewedAt: new Date(),
      },
    });

    // Update overall profile KYC status
    const allDocs = await prisma.kycDocument.findMany({ where: { userId: doc.userId } });
    const allApproved = allDocs.every((d) => d.status === "approved" || (d.id === doc.id && action === "approved"));
    const anyRejected = allDocs.some((d) => d.status === "rejected" || (d.id === doc.id && action === "rejected"));

    const newKycStatus = anyRejected ? "rejected" : allApproved ? "approved" : "pending";

    await prisma.profile.update({
      where: { userId: doc.userId },
      data: { kycStatus: newKycStatus },
    });

    // Notify user
    await prisma.notification.create({
      data: {
        userId: doc.userId,
        title: action === "approved" ? "Document Approved ✓" : "Document Rejected",
        message: `Your ${doc.docType} document was ${action}. ${note ? `Note: ${note}` : ""}`,
        type: action === "approved" ? "success" : "error",
      },
    });

    res.json(updatedDoc);
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/kyc/user/:userId/approve-all — approve all KYC docs & activate user for PG (Admin only)
router.post("/user/:userId/approve-all", requireAuth, async (req: AuthRequest, res) => {
  try {
    const roleRow = await prisma.userRole.findFirst({ where: { userId: req.userId! } });
    if (roleRow?.role !== "admin") return res.status(403).json({ error: "Forbidden: Admin access required" });

    const targetUserId = req.params.userId;
    const { note } = req.body;

    // Approve all docs
    await prisma.kycDocument.updateMany({
      where: { userId: targetUserId },
      data: {
        status: "approved",
        reviewNote: note || "Full KYC Approved by Admin",
        reviewedBy: req.userId!,
        reviewedAt: new Date(),
      },
    });

    // Update profile KYC status to approved
    await prisma.profile.update({
      where: { userId: targetUserId },
      data: { kycStatus: "approved" },
    });

    // Notify user
    await prisma.notification.create({
      data: {
        userId: targetUserId,
        title: "KYC Approved Successfully! 🎉",
        message: "Your KYC has been reviewed and approved by Admin. Payment Gateway (PG) and all payment services are now fully enabled.",
        type: "success",
      },
    });

    return res.json({
      success: true,
      message: "User KYC has been approved. Payment Gateway unlocked for this user.",
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// POST /api/kyc/user/:userId/reject-all — reject KYC (Admin only)
router.post("/user/:userId/reject-all", requireAuth, async (req: AuthRequest, res) => {
  try {
    const roleRow = await prisma.userRole.findFirst({ where: { userId: req.userId! } });
    if (roleRow?.role !== "admin") return res.status(403).json({ error: "Forbidden: Admin access required" });

    const targetUserId = req.params.userId;
    const { note } = req.body;

    // Reject docs
    await prisma.kycDocument.updateMany({
      where: { userId: targetUserId },
      data: {
        status: "rejected",
        reviewNote: note || "KYC Rejected by Admin",
        reviewedBy: req.userId!,
        reviewedAt: new Date(),
      },
    });

    // Update profile KYC status to rejected
    await prisma.profile.update({
      where: { userId: targetUserId },
      data: { kycStatus: "rejected" },
    });

    // Notify user
    await prisma.notification.create({
      data: {
        userId: targetUserId,
        title: "KYC Application Rejected",
        message: note ? `Reason: ${note}` : "Your KYC application was not approved. Please verify details and resubmit.",
        type: "error",
      },
    });

    return res.json({
      success: true,
      message: "User KYC has been rejected.",
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

export default router;
