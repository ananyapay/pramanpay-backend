import { Router } from "express";
import { prisma } from "../index";
import { requireAuth, AuthRequest } from "../middleware/auth";
import { requirePermission } from "../middleware/permissions";
import { logSystemActivity } from "./systemLogs";
import { transactionRateLimiter } from "../middleware/rateLimit";
import { formatSafeErrorMessage } from "../middleware/security";
import { approveQrFundRequest, rejectQrFundRequest } from "./qr";

const router = Router();

// GET /api/fund-requests — get fund requests (my own + downline for admins)
router.get("/", requireAuth, async (req: AuthRequest, res) => {
  try {
    const myRole = await prisma.userRole.findFirst({ where: { userId: req.userId! } });
    const isAdmin = myRole?.role === "admin";
    const where = isAdmin ? {} : { requesterId: req.userId! };

    const [requests, qrRequests] = await Promise.all([
      prisma.fundRequest.findMany({
        where,
        include: {
          bankAccount: true,
        },
        orderBy: { createdAt: "desc" },
      }),
      prisma.qrFundRequest.findMany({
        where: isAdmin ? {} : { userId: req.userId! },
        orderBy: { createdAt: "desc" },
      }),
    ]);

    // Manually enrich with user names (since there's no direct relation in Prisma yet for requesterId to Profile)
    const userIds = new Set<string>();
    requests.forEach(r => {
      userIds.add(r.requesterId);
      if (r.approvedBy) userIds.add(r.approvedBy);
    });
    qrRequests.forEach(q => {
      userIds.add(q.userId);
    });

    const [profiles, roles, authUsers] = await Promise.all([
      prisma.profile.findMany({
        where: { userId: { in: Array.from(userIds) } },
      }),
      prisma.userRole.findMany({
        where: { userId: { in: Array.from(userIds) } },
      }),
      prisma.authUser.findMany({
        where: { userId: { in: Array.from(userIds) } },
        select: { userId: true, email: true },
      }),
    ]);

    const profileMap = new Map(profiles.map(p => [p.userId, p]));
    const roleMap = new Map(roles.map(r => [r.userId, r.role]));
    const emailMap = new Map(authUsers.map(u => [u.userId, u.email]));

    const enrichedBankRequests = requests.map(r => ({
      ...r,
      sourceType: "bank",
      requesterName: profileMap.get(r.requesterId)?.fullName || "Unknown",
      requesterRole: roleMap.get(r.requesterId) || "—",
      requesterPhone: profileMap.get(r.requesterId)?.phone || "-",
      requesterEmail: emailMap.get(r.requesterId) || "-",
      requesterUid: (profileMap.get(r.requesterId) as any)?.uid || (roleMap.get(r.requesterId) === "admin" ? "PP0001" : `PP00${r.requesterId.slice(0, 2)}`),
      approverName: r.approvedBy ? profileMap.get(r.approvedBy)?.fullName || "—" : null,
      bankName: r.bankAccount?.bankName || "—",
    }));

    const enrichedQrRequests = qrRequests.map(q => {
      const prof = profileMap.get(q.userId);
      const roleStr = roleMap.get(q.userId) || "retailer";
      const modeMatch = (q.remarks || "").match(/\[MODE:(T0|T1)\]/i);
      const effectiveMode = modeMatch ? modeMatch[1].toUpperCase() : "T1";

      return {
        id: q.id,
        requesterId: q.userId,
        bankAccountId: q.qrId || "qr",
        amount: Number(q.amount),
        netCredit: Number(q.netCredit || q.amount),
        charge: Number(q.charge || 0),
        paymentMode: `UPI QR (${effectiveMode})`,
        paymentReference: q.utrNumber || q.referenceId,
        paymentDate: q.createdAt.toISOString().split("T")[0],
        receiptPath: q.screenshotPath,
        receiptName: "QR Receipt",
        qrImagePath: q.qrImagePath,
        remarks: q.remarks,
        status: q.status,
        approvedBy: null,
        approvedAt: q.reviewedAt?.toISOString() || null,
        rejectionReason: q.rejectionReason,
        createdAt: q.createdAt.toISOString(),
        sourceType: "upi_qr",
        settlementMode: effectiveMode,
        requesterName: prof?.fullName || "Unknown",
        requesterRole: roleStr,
        requesterPhone: prof?.phone || "-",
        requesterEmail: emailMap.get(q.userId) || "-",
        requesterUid: (prof as any)?.uid || `PP00${q.userId.slice(0, 2)}`,
        approverName: q.status === "approved" ? "Admin" : null,
        bankName: `UPI QR Stand (${q.qrId || "Default"})`,
      };
    });

    const combined = [...enrichedBankRequests, ...enrichedQrRequests].sort(
      (a, b) => new Date(b.createdAt || (b as any).created_at).getTime() - new Date(a.createdAt || (a as any).created_at).getTime()
    );

    res.json(combined);
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/fund-requests — submit a new fund request
router.post("/", requireAuth, transactionRateLimiter, async (req: AuthRequest, res) => {
  const { bank_account_id, amount, payment_mode, payment_reference, payment_date, remarks } = req.body;
  const numAmount = Number(amount);
  if (!bank_account_id || !Number.isFinite(numAmount) || numAmount <= 0 || numAmount > 10000000 || !payment_reference) {
    return res.status(400).json({ error: "Missing required fields or invalid amount (max ₹1,00,00,000)" });
  }
  // Double Submission Guard: Check for duplicate payment reference or rapid identical submission
  const existingRef = await prisma.fundRequest.findFirst({
    where: { paymentReference: String(payment_reference).trim() },
  });
  if (existingRef) {
    return res.status(409).json({ error: "Duplicate fund request: A request with this payment reference already exists." });
  }

  const recentSubmission = await prisma.fundRequest.findFirst({
    where: {
      requesterId: req.userId!,
      amount: numAmount,
      createdAt: { gte: new Date(Date.now() - 2 * 60 * 1000) },
    },
  });
  if (recentSubmission) {
    return res.status(429).json({ error: "Duplicate submission blocked: You just submitted a fund request for this amount less than 2 minutes ago. Please wait 2 minutes." });
  }

  try {
    const request = await prisma.fundRequest.create({
      data: {
        requesterId: req.userId!,
        bankAccountId: bank_account_id,
        amount: Number(amount),
        paymentMode: payment_mode || "bank_transfer",
        paymentReference: payment_reference,
        paymentDate: new Date(payment_date),
        remarks,
      },
    });

    // Notify admin
    const adminRoles = await prisma.userRole.findMany({ where: { role: "admin" } });
    for (const ar of adminRoles) {
      await prisma.notification.create({
        data: {
          userId: ar.userId,
          title: "New Fund Request",
          message: `A fund request of ₹${amount} has been submitted.`,
          type: "info",
        },
      });
    }

    await logSystemActivity({
      userId: req.userId!,
      action: "FUND_REQUEST_SUBMITTED",
      module: "WALLET",
      severity: "info",
      details: { requestId: request.id, amount: Number(amount), paymentMode: payment_mode, paymentReference: payment_reference },
    });

    res.json(request);
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// PATCH /api/fund-requests/:id/approve — approve a fund request (supports both Bank & QR Fund requests)
router.patch("/:id/approve", requireAuth, requirePermission("canApproveFundRequests"), async (req: AuthRequest, res) => {
  try {
    const id = req.params.id;
    const fundReq = await prisma.fundRequest.findUnique({ where: { id } });
    if (!fundReq) {
      // Check if it's a QR Fund Request
      const qrReq = await prisma.qrFundRequest.findUnique({ where: { id } });
      if (!qrReq) return res.status(404).json({ error: "Fund request not found" });

      if (qrReq.status !== "pending") {
        return res.status(409).json({ error: `QR fund request is already ${qrReq.status}.` });
      }

      await approveQrFundRequest(qrReq, Number(qrReq.netCredit), req.body?.remark || null, req.userId!);
      return res.json({ success: true, message: "QR fund request approved and credited.", request: { ...qrReq, status: "approved" } });
    }

    if (fundReq.status !== "pending") {
      return res.status(409).json({ error: `Fund request is already ${fundReq.status}. Cannot approve again.` });
    }

    // Atomic status transition lock: Prevents double credit if two admins approve simultaneously
    const atomicLock = await prisma.fundRequest.updateMany({
      where: { id: req.params.id, status: "pending" },
      data: { status: "approved", approvedBy: req.userId!, approvedAt: new Date() },
    });

    if (atomicLock.count === 0) {
      return res.status(409).json({ error: "Fund request is already being processed or approved by another administrator." });
    }

    // Credit wallet atomically
    const wallet = await prisma.wallet.findUnique({ where: { userId: fundReq.requesterId } });
    const newBalance = Number(wallet?.balance ?? 0) + Number(fundReq.amount);

    const [, txn] = await prisma.$transaction([
      prisma.wallet.update({
        where: { userId: fundReq.requesterId },
        data: { balance: newBalance },
      }),
      prisma.walletTransaction.create({
        data: {
          toUserId: fundReq.requesterId,
          amount: Number(fundReq.amount),
          type: "fund_request",
          description: `Fund Request Approved (${fundReq.paymentReference})`,
          toBalanceAfter: newBalance,
          createdBy: req.userId!,
        },
      }),
    ]);

    // Notify requester
    await prisma.notification.create({
      data: {
        userId: fundReq.requesterId,
        title: "Fund Request Approved ✓",
        message: `Your fund request of ₹${fundReq.amount} has been approved.`,
        type: "success",
      },
    });

    await logSystemActivity({
      userId: req.userId!,
      action: "FUND_REQUEST_APPROVED",
      module: "WALLET",
      severity: "info",
      details: { requestId: req.params.id, requesterId: fundReq.requesterId, amount: Number(fundReq.amount) },
    });

    res.json({ success: true, txnId: txn.id, request: { ...fundReq, status: "approved" } });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// PATCH /api/fund-requests/:id/reject — reject a fund request (supports both Bank & QR Fund requests)
router.patch("/:id/reject", requireAuth, requirePermission("canRejectFundRequests"), async (req: AuthRequest, res) => {
  const { reason } = req.body;
  try {
    const id = req.params.id;
    const fundReq = await prisma.fundRequest.findUnique({ where: { id } });
    if (!fundReq) {
      const qrReq = await prisma.qrFundRequest.findUnique({ where: { id } });
      if (!qrReq) return res.status(404).json({ error: "Fund request not found" });

      if (qrReq.status !== "pending") {
        return res.status(409).json({ error: `QR fund request is already ${qrReq.status}.` });
      }

      await rejectQrFundRequest(qrReq, reason || "Rejected by admin");
      return res.json({ success: true, message: "QR fund request rejected." });
    }

    await prisma.fundRequest.update({
      where: { id },
      data: { status: "rejected", rejectionReason: reason || "Not specified" },
    });

    await prisma.notification.create({
      data: {
        userId: fundReq.requesterId,
        title: "Fund Request Rejected",
        message: `Your fund request of ₹${fundReq.amount} was rejected. Reason: ${reason || "Not specified"}`,
        type: "error",
      },
    });

    await logSystemActivity({
      userId: req.userId!,
      action: "FUND_REQUEST_REJECTED",
      module: "WALLET",
      severity: "warning",
      details: { requestId: req.params.id, requesterId: fundReq.requesterId, amount: Number(fundReq.amount), reason },
    });

    res.json({ success: true });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/fund-requests/bank-accounts — get active company bank accounts
router.get("/bank-accounts", requireAuth, async (_req, res) => {
  try {
    const accounts = await prisma.companyBankAccount.findMany({ where: { isActive: true } });
    res.json(accounts);
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/fund-requests/bank-accounts/all — get all company bank accounts (admin only)
router.get("/bank-accounts/all", requireAuth, async (req: AuthRequest, res) => {
  try {
    const roleRow = await prisma.userRole.findFirst({ where: { userId: req.userId! } });
    if (roleRow?.role !== "admin") return res.status(403).json({ error: "Forbidden" });

    const accounts = await prisma.companyBankAccount.findMany({ orderBy: { createdAt: "asc" } });
    res.json(accounts);
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/fund-requests/bank-accounts — add a new bank account (admin only)
router.post("/bank-accounts", requireAuth, requirePermission("canManageBankAccounts"), async (req: AuthRequest, res) => {
  const { bank_name, account_name, account_number, ifsc_code, upi_id } = req.body;
  try {
    const roleRow = await prisma.userRole.findFirst({ where: { userId: req.userId! } });
    if (roleRow?.role !== "admin") return res.status(403).json({ error: "Forbidden" });

    const account = await prisma.companyBankAccount.create({
      data: {
        bankName: bank_name,
        accountName: account_name,
        accountNumber: account_number,
        ifscCode: ifsc_code,
        upiId: upi_id || null,
        createdBy: req.userId!,
      },
    });
    res.json(account);
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// PATCH /api/fund-requests/bank-accounts/:id — update a bank account (admin only)
router.patch("/bank-accounts/:id", requireAuth, requirePermission("canManageBankAccounts"), async (req: AuthRequest, res) => {
  try {
    const roleRow = await prisma.userRole.findFirst({ where: { userId: req.userId! } });
    if (roleRow?.role !== "admin") return res.status(403).json({ error: "Forbidden" });

    const updated = await prisma.companyBankAccount.update({
      where: { id: req.params.id },
      data: {
        bankName: req.body.bank_name,
        accountName: req.body.account_name,
        accountNumber: req.body.account_number,
        ifscCode: req.body.ifsc_code,
        upiId: req.body.upi_id || null,
        isActive: req.body.is_active,
      },
    });
    res.json(updated);
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// PATCH /api/fund-requests/bank-accounts/:id/toggle — toggle bank account status
router.patch("/bank-accounts/:id/toggle", requireAuth, requirePermission("canManageBankAccounts"), async (req: AuthRequest, res) => {
  try {
    const roleRow = await prisma.userRole.findFirst({ where: { userId: req.userId! } });
    if (roleRow?.role !== "admin") return res.status(403).json({ error: "Forbidden" });

    const bank = await prisma.companyBankAccount.findUnique({ where: { id: req.params.id } });
    if (!bank) return res.status(404).json({ error: "Not found" });

    const updated = await prisma.companyBankAccount.update({
      where: { id: req.params.id },
      data: { isActive: !bank.isActive },
    });
    res.json(updated);
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// DELETE /api/fund-requests/bank-accounts/:id — delete a bank account (admin only)
router.delete("/bank-accounts/:id", requireAuth, requirePermission("canManageBankAccounts"), async (req: AuthRequest, res) => {
  try {
    const roleRow = await prisma.userRole.findFirst({ where: { userId: req.userId! } });
    if (roleRow?.role !== "admin") return res.status(403).json({ error: "Forbidden" });

    await prisma.companyBankAccount.delete({ where: { id: req.params.id } });
    res.json({ success: true, message: "Bank account removed successfully" });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

export default router;
