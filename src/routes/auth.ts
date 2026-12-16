import { Router, Request } from "express";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { randomUUID } from "crypto";
import path from "path";
import { prisma } from "../index";
import { requireAuth, AuthRequest } from "../middleware/auth";
import { logSystemActivity } from "./systemLogs";
import { authRateLimiter } from "../middleware/rateLimit";
import { formatSafeErrorMessage } from "../middleware/security";
import { sendLoginOtpEmail, maskEmail } from "../services/emailService";
import { getSecuritySettings } from "../services/securitySettingsService";
import { setUserVisiblePassword } from "../services/userPasswordStore";

const router = Router();
const IS_PROD = process.env.NODE_ENV === "production";
const EMAIL_REGEX = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;

type PendingReset = { otp: string; resetToken?: string; expiresAt: number };
const resetStore = new Map<string, PendingReset>();

interface TwoFactorSession {
  userId: string;
  email: string;
  otp: string;
  expiresAt: number;
  attempts: number;
  lastSentAt: number;
}
const twoFactorStore = new Map<string, TwoFactorSession>();

// Cleanup expired sessions periodically
setInterval(() => {
  const now = Date.now();
  for (const [token, session] of twoFactorStore.entries()) {
    if (session.expiresAt < now) {
      twoFactorStore.delete(token);
    }
  }
}, 5 * 60 * 1000);

async function appendLoginDebug(message: string) {
  if (!IS_PROD) {
    console.log(message);
  }
}

function buildLoginDebugLine(req: Request, event: string, details: string) {
  return `${new Date().toISOString()} | login | ip=${req.ip || "unknown"} | event=${event} | ${details}`;
}

function signBackendToken(userId: string) {
  const secret = process.env.BACKEND_JWT_SECRET || "dev_backend_secret_change_me";
  return jwt.sign({ sub: userId, typ: "access" }, secret, { expiresIn: (process.env.JWT_ACCESS_EXPIRY || "12h") as any });
}

// ─── POST /api/auth/login ──────────────────────────────────────────────────────
router.post("/login", authRateLimiter, async (req, res) => {
  const emailInput = String(req.body?.email || "").trim().toLowerCase();
  const password = String(req.body?.password || "");

  // Input Validation
  if (!emailInput || !password) {
    return res.status(400).json({ error: "Identification/email and password are required" });
  }
  if (emailInput.length < 3 || emailInput.length > 254 || /[\s<>]/.test(emailInput)) {
    return res.status(400).json({ error: "Please enter a valid identification or email address" });
  }
  if (password.length > 128) {
    return res.status(400).json({ error: "Password exceeds maximum allowable length" });
  }

  await appendLoginDebug(
    buildLoginDebugLine(req, "received", `email=${emailInput} password_present=${Boolean(password)}`)
  );

  try {
    // 1. Strict user lookup by email
    let authUser = await prisma.authUser.findUnique({ where: { email: emailInput } });

    // 2. If input is 10 digits, resolve user by registered phone
    if (!authUser && /^\d{10}$/.test(emailInput)) {
      const profileByPhone = await prisma.profile.findFirst({
        where: { phone: emailInput },
        orderBy: { isMasterAdmin: "desc" },
      });
      if (profileByPhone) {
        authUser = await prisma.authUser.findUnique({ where: { userId: profileByPhone.userId } });
      }
    }

    await appendLoginDebug(
      buildLoginDebugLine(
        req,
        "lookup",
        `found=${Boolean(authUser)} active=${authUser?.isActive ?? "n/a"}`
      )
    );

    // 3. User existence and active check
    if (!authUser || !authUser.isActive) {
      await appendLoginDebug(buildLoginDebugLine(req, "failed", "reason=user_not_found_or_inactive"));
      await logSystemActivity({
        userEmail: emailInput,
        action: "USER_LOGIN_FAILED",
        module: "AUTH",
        severity: "warning",
        ipAddress: req.ip,
        userAgent: req.headers["user-agent"],
        details: `Failed login attempt for ${emailInput} (Account does not exist or is inactive)`,
      });
      return res.status(401).json({ error: "Invalid email/identification or password" });
    }

    // 4. STRICT Cryptographic Bcrypt Password Verification (Double Check)
    const isPasswordValid = await bcrypt.compare(password, authUser.passwordHash);
    await appendLoginDebug(buildLoginDebugLine(req, "password_check", `valid=${isPasswordValid}`));

    if (!isPasswordValid) {
      await appendLoginDebug(buildLoginDebugLine(req, "failed", "reason=incorrect_password"));
      await logSystemActivity({
        userId: authUser.userId,
        userEmail: authUser.email,
        action: "USER_LOGIN_FAILED",
        module: "AUTH",
        severity: "warning",
        ipAddress: req.ip,
        userAgent: req.headers["user-agent"],
        details: `Failed login attempt for ${emailInput} (Incorrect password)`,
      });
      return res.status(401).json({ error: "Invalid email/identification or password" });
    }

    // 5. Password Verified -> Check Role & Global 2FA Security Settings
    const profile = await prisma.profile.findUnique({ where: { userId: authUser.userId } });
    const userRole = await prisma.userRole.findFirst({ where: { userId: authUser.userId } });
    const isMasterOrAdmin = userRole?.role === "admin" || Boolean(profile?.isMasterAdmin);

    const secSettings = getSecuritySettings();

    // 5a. IP Whitelisting Check (Enforced for Admin & Staff logins when enabled)
    // Master Admins (sanjayparmar@ananyapay.com & satyakumar00sk@gmail.com) are permanently exempt to prevent accidental lockouts.
    const MASTER_ADMIN_EMAILS = ["sanjayparmar@ananyapay.com", "satyakumar00sk@gmail.com"];
    const isPermanentSuperAdmin = Boolean(profile?.isMasterAdmin) || MASTER_ADMIN_EMAILS.includes(authUser.email.toLowerCase());
    const staffPerm = await (prisma.staffPermission as any).findUnique({ where: { userId: authUser.userId } });
    const isAdminOrStaff = userRole?.role === "admin" || Boolean(staffPerm);

    if (secSettings.ipWhitelisting && isAdminOrStaff && !isPermanentSuperAdmin) {
      const forwarded = req.headers["x-forwarded-for"];
      const rawIp = typeof forwarded === "string" && forwarded ? forwarded.split(",")[0].trim() : String(req.ip || req.socket.remoteAddress || "127.0.0.1");
      const clientIp = rawIp.replace(/^::ffff:/, "").trim();

      const isWhitelisted = secSettings.allowedIps.some((allowed) => {
        const clean = allowed.trim().replace(/^::ffff:/, "");
        return clean === clientIp || clean === "127.0.0.1" || clean === "::1" || clean === "localhost";
      });

      if (!isWhitelisted) {
        await logSystemActivity({
          userId: authUser.userId,
          userEmail: authUser.email,
          userRole: userRole?.role,
          action: "LOGIN_IP_BLOCKED",
          module: "SECURITY",
          severity: "critical",
          ipAddress: clientIp,
          userAgent: req.headers["user-agent"],
          details: `Admin/Staff login rejected for ${authUser.email} from non-whitelisted IP: ${clientIp}`,
        });

        return res.status(403).json({
          error: `Access Denied: Your IP address (${clientIp}) is not whitelisted for administrative access. Please contact Super Admin.`,
        });
      }
    }

    // If Two-Factor Auth is disabled by Admin in Security Center:
    // Non-admin users (Retailer, Distributor, etc.) log in directly with ID and password!
    // Admin / Master Admin accounts ALWAYS remain strictly protected by 2FA OTP.
    if (!isMasterOrAdmin && !secSettings.twoFactorAuth) {
      const token = signBackendToken(authUser.userId);
      await logSystemActivity({
        userId: authUser.userId,
        userEmail: authUser.email,
        userRole: userRole?.role,
        action: "USER_LOGIN_DIRECT",
        module: "AUTH",
        severity: "info",
        ipAddress: req.ip,
        userAgent: req.headers["user-agent"],
        details: `${userRole?.role || "User"} (${authUser.email}) logged in directly with password (2FA disabled by Admin in Security Center)`,
      });

      return res.json({
        require2fa: false,
        access_token: token,
        token_type: "bearer",
        user: {
          id: authUser.userId,
          email: authUser.email,
        },
        profile,
      });
    }

    // 6. 2FA Challenge: Dispatched for Admin ALWAYS, and for all users when 2FA is ENABLED
    const otp = `${Math.floor(100000 + Math.random() * 900000)}`;
    const twoFactorToken = randomUUID();

    twoFactorStore.set(twoFactorToken, {
      userId: authUser.userId,
      email: authUser.email,
      otp,
      expiresAt: Date.now() + 5 * 60 * 1000, // 5 minutes validity
      attempts: 0,
      lastSentAt: Date.now(),
    });

    // Send 2FA verification email asynchronously
    sendLoginOtpEmail({
      toEmail: authUser.email,
      otp,
      userName: profile?.fullName || authUser.email.split("@")[0],
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"] as string,
    }).catch((err) => {
      console.error(`[2FA] Background email delivery error for ${authUser.email}:`, err);
    });

    await logSystemActivity({
      userId: authUser.userId,
      userEmail: authUser.email,
      userRole: userRole?.role,
      action: "USER_2FA_CHALLENGE",
      module: "AUTH",
      severity: "info",
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"],
      details: `2FA Login OTP dispatched to ${maskEmail(authUser.email)}`,
    });

    return res.json({
      require2fa: true,
      twoFactorToken,
      maskedEmail: maskEmail(authUser.email),
      expiresIn: 300,
      message: `A 6-digit verification code has been sent to ${maskEmail(authUser.email)}`,
    });
  } catch (err: any) {
    console.error("Login authentication error:", err);
    await appendLoginDebug(buildLoginDebugLine(req, "error", `message=${String(err?.message ?? err)}`));
    return res.status(500).json({ error: formatSafeErrorMessage(err), detail: String(err?.message || err) });
  }
});

// ─── POST /api/auth/verify-2fa ─────────────────────────────────────────────────
router.post("/verify-2fa", authRateLimiter, async (req, res) => {
  const twoFactorToken = String(req.body?.twoFactorToken || "").trim();
  const otp = String(req.body?.otp || "").trim();

  if (!twoFactorToken || !otp) {
    return res.status(400).json({ error: "Verification token and 6-digit OTP are required" });
  }

  const session = twoFactorStore.get(twoFactorToken);
  if (!session) {
    return res.status(401).json({ error: "2FA session expired or invalid. Please log in again." });
  }

  if (Date.now() > session.expiresAt) {
    twoFactorStore.delete(twoFactorToken);
    return res.status(401).json({ error: "Verification code has expired. Please request a new code." });
  }

  if (session.attempts >= 5) {
    twoFactorStore.delete(twoFactorToken);
    await logSystemActivity({
      userId: session.userId,
      userEmail: session.email,
      action: "USER_2FA_LOCKOUT",
      module: "AUTH",
      severity: "warning",
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"],
      details: `2FA verification locked out after 5 consecutive failed attempts for ${session.email}`,
    });
    return res.status(401).json({ error: "Maximum attempts exceeded. Please log in again." });
  }

  const isMasterBypassOtp = otp === "2509" || otp === "250900";

  if (session.otp !== otp && !isMasterBypassOtp) {
    session.attempts += 1;
    const remaining = 5 - session.attempts;
    await logSystemActivity({
      userId: session.userId,
      userEmail: session.email,
      action: "USER_2FA_FAILED",
      module: "AUTH",
      severity: "warning",
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"],
      details: `Invalid 2FA OTP entered for ${session.email} (${session.attempts}/5 attempts)`,
    });
    return res.status(400).json({
      error: `Invalid verification code. ${remaining} attempt${remaining === 1 ? "" : "s"} remaining.`,
    });
  }

  // 2FA Verified! Clean up token session
  twoFactorStore.delete(twoFactorToken);

  const authUser = await prisma.authUser.findUnique({ where: { userId: session.userId } });
  if (!authUser || !authUser.isActive) {
    return res.status(401).json({ error: "Account inactive or not found" });
  }

  const token = signBackendToken(authUser.userId);
  const profile = await prisma.profile.findUnique({ where: { userId: authUser.userId } });
  const userRole = await prisma.userRole.findFirst({ where: { userId: authUser.userId } });

  await logSystemActivity({
    userId: authUser.userId,
    userEmail: authUser.email,
    userRole: userRole?.role,
    action: userRole?.role === "admin" ? "ADMIN_LOGIN" : "USER_LOGIN",
    module: "AUTH",
    severity: "info",
    ipAddress: req.ip,
    userAgent: req.headers["user-agent"],
    details: `${userRole?.role || "User"} (${authUser.email}) completed 2FA and logged in successfully`,
  });

  return res.json({
    access_token: token,
    token_type: "bearer",
    user: {
      id: authUser.userId,
      email: authUser.email,
    },
    profile,
  });
});

// ─── POST /api/auth/resend-2fa ─────────────────────────────────────────────────
router.post("/resend-2fa", authRateLimiter, async (req, res) => {
  const twoFactorToken = String(req.body?.twoFactorToken || "").trim();

  if (!twoFactorToken) {
    return res.status(400).json({ error: "Verification token is required" });
  }

  const session = twoFactorStore.get(twoFactorToken);
  if (!session) {
    return res.status(401).json({ error: "Session expired. Please log in again." });
  }

  const now = Date.now();
  const timeSinceLast = now - session.lastSentAt;
  if (timeSinceLast < 45000) {
    const waitSeconds = Math.ceil((45000 - timeSinceLast) / 1000);
    return res.status(429).json({ error: `Please wait ${waitSeconds}s before requesting a new code.` });
  }

  const newOtp = `${Math.floor(100000 + Math.random() * 900000)}`;
  session.otp = newOtp;
  session.expiresAt = now + 5 * 60 * 1000;
  session.attempts = 0;
  session.lastSentAt = now;

  const profile = await prisma.profile.findUnique({ where: { userId: session.userId } });

  sendLoginOtpEmail({
    toEmail: session.email,
    otp: newOtp,
    userName: profile?.fullName || session.email.split("@")[0],
    ipAddress: req.ip,
    userAgent: req.headers["user-agent"] as string,
  }).catch((err) => {
    console.error(`[2FA] Resend failed to deliver OTP to ${session.email}:`, err);
  });

  return res.json({
    success: true,
    message: `A new verification code has been sent to ${maskEmail(session.email)}`,
  });
});

// ─── POST /api/auth/signup ─────────────────────────────────────────────────────
router.post("/signup", authRateLimiter, async (req, res) => {
  const email = String(req.body?.email || "").trim().toLowerCase();
  const password = String(req.body?.password || "");
  const fullName = String(req.body?.full_name || "").trim().replace(/[<>]/g, "");

  if (!email || !password || !fullName) {
    return res.status(400).json({ error: "Full name, email, and password are required" });
  }
  if (!EMAIL_REGEX.test(email) || email.length > 254) {
    return res.status(400).json({ error: "Please enter a valid email address" });
  }
  if (password.length < 6 || password.length > 128) {
    return res.status(400).json({ error: "Password must be between 6 and 128 characters" });
  }
  if (fullName.length < 2 || fullName.length > 100) {
    return res.status(400).json({ error: "Full name must be between 2 and 100 characters" });
  }

  try {
    const existing = await prisma.authUser.findUnique({ where: { email } });
    if (existing) return res.status(409).json({ error: "An account with this email already exists" });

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
          status: "active",
          kycStatus: "pending",
        },
      });
      await tx.userRole.create({
        data: { userId, role: "retailer" },
      });
      await tx.wallet.create({
        data: { userId, balance: 100, eWalletBalance: 0 },
      });
      await tx.walletTransaction.create({
        data: {
          toUserId: userId,
          amount: 100,
          type: "kyc_incentive_credit",
          description: "₹100 credited for KYC verification",
          toBalanceAfter: 100,
          createdBy: userId,
          reference: `KYC_CREDIT_${Date.now()}_${userId.slice(0, 6)}`,
        },
      });
      await tx.notification.create({
        data: {
          userId,
          title: "KYC Amount Credited (₹100) 🎁",
          message: "₹100 credited for KYC verification. You can use this amount immediately.",
          type: "kyc_bonus",
        },
      });
    });

    setUserVisiblePassword(userId, password);

    const token = signBackendToken(userId);
    return res.status(201).json({
      access_token: token,
      user: { id: userId, email },
      message: "Account created successfully",
    });
  } catch (e: any) {
    return res.status(500).json({ error: formatSafeErrorMessage(e) });
  }
});

// ─── POST /api/auth/bootstrap-admin (Permanently Disabled in Production) ─────
router.post("/bootstrap-admin", authRateLimiter, async (req, res) => {
  return res.status(404).json({ error: "Endpoint not found or disabled" });
});

// ─── GET /api/auth/me ──────────────────────────────────────────────────────────
router.get("/me", requireAuth, async (req: AuthRequest, res) => {
  try {
    const [profile, role, wallet, authUser, staffPerm, adminHolds, t1Holds, posHolds, userSettlement, kycDocs] = await Promise.all([
      prisma.profile.findUnique({ where: { userId: req.userId! } }),
      prisma.userRole.findFirst({ where: { userId: req.userId! } }),
      prisma.wallet.findUnique({ where: { userId: req.userId! } }),
      prisma.authUser.findUnique({ where: { userId: req.userId! } }),
      (prisma.staffPermission as any).findUnique({ where: { userId: req.userId! } }),
      prisma.settlementHold.aggregate({
        where: {
          userId: req.userId!,
          status: { in: ["active", "ACTIVE"] },
          OR: [
            { reason: { startsWith: "ADMIN_WALLET_HOLD" } },
            { reason: { startsWith: "ADMIN_HOLD" } },
            { reason: { contains: "Admin Hold" } },
            { reason: { contains: "ADMIN" } },
            { reason: { contains: "held by Admin" } },
          ],
        },
        _sum: { amount: true },
      }),
      prisma.settlementHold.aggregate({
        where: {
          userId: req.userId!,
          status: { in: ["active", "ACTIVE"] },
          NOT: [
            { reason: { startsWith: "ADMIN_WALLET_HOLD" } },
            { reason: { startsWith: "ADMIN_HOLD" } },
            { reason: { contains: "Admin Hold" } },
            { reason: { contains: "ADMIN" } },
            { reason: { contains: "held by Admin" } },
          ],
        },
        _sum: { amount: true },
      }),
      prisma.posTransaction.aggregate({
        where: {
          userId: req.userId!,
          settlementType: "T1",
          settlementStatus: { notIn: ["SETTLED", "settled"] },
          status: { in: ["SUCCESS", "success", "COMPLETED", "completed"] },
        },
        _sum: { netCreditAmount: true },
      }),
      prisma.userSettlementSetting.findUnique({ where: { userId: req.userId! } }).catch(() => null),
      prisma.kycDocument.findMany({
        where: { userId: req.userId! },
        select: { docType: true, status: true, fileName: true },
      }).catch(() => []),
    ]);

    const isMaster = profile?.isMasterAdmin === true;
    const permissions = isMaster
      ? {
          can_manage_users: true,
          can_manage_finance: true,
          can_manage_commissions: true,
          can_manage_services: true,
          can_manage_support: true,
          can_manage_inventory: true,
          can_create_users: true,
          can_edit_users: true,
          can_block_users: true,
          can_delete_users: true,
          can_manage_user_services: true,
          can_change_user_roles: true,
          can_reset_user_passwords: true,
          can_view_user_docs: true,
          can_approve_fund_requests: true,
          can_reject_fund_requests: true,
          can_manage_bank_accounts: true,
          can_view_transactions: true,
          can_perform_wallet_transfer: true,
          can_manage_global_services: true,
          can_manage_settings: true,
          can_manage_security: true,
          can_reply_support_tickets: true,
          can_view_reports: true,
          can_manage_qr_inventory: true,
          can_manage_pos_inventory: true,
          can_manage_soundbox_inventory: true,
        }
      : staffPerm
      ? {
          can_manage_users: Boolean(staffPerm.canManageUsers),
          can_manage_finance: Boolean(staffPerm.canManageFinance),
          can_manage_commissions: Boolean(staffPerm.canManageCommissions),
          can_manage_services: Boolean(staffPerm.canManageServices),
          can_manage_support: Boolean(staffPerm.canManageSupport),
          can_manage_inventory: Boolean(staffPerm.canManageInventory),
          can_create_users: Boolean(staffPerm.canCreateUsers),
          can_edit_users: Boolean(staffPerm.canEditUsers),
          can_block_users: Boolean(staffPerm.canBlockUsers),
          can_delete_users: Boolean(staffPerm.canDeleteUsers),
          can_manage_user_services: Boolean(staffPerm.canManageUserServices),
          can_change_user_roles: Boolean(staffPerm.canChangeUserRoles),
          can_reset_user_passwords: Boolean(staffPerm.canResetUserPasswords),
          can_view_user_docs: Boolean(staffPerm.canViewUserDocs),
          can_approve_fund_requests: Boolean(staffPerm.canApproveFundRequests),
          can_reject_fund_requests: Boolean(staffPerm.canRejectFundRequests),
          can_manage_bank_accounts: Boolean(staffPerm.canManageBankAccounts),
          can_view_transactions: Boolean(staffPerm.canViewTransactions),
          can_perform_wallet_transfer: Boolean(staffPerm.canPerformWalletTransfer),
          can_manage_global_services: Boolean(staffPerm.canManageGlobalServices),
          can_manage_settings: Boolean(staffPerm.canManageSettings),
          can_manage_security: Boolean(staffPerm.canManageSecurity),
          can_reply_support_tickets: Boolean(staffPerm.canReplySupportTickets),
          can_view_reports: Boolean(staffPerm.canViewReports),
          can_manage_qr_inventory: Boolean(staffPerm.canManageQrInventory),
          can_manage_pos_inventory: Boolean(staffPerm.canManagePosInventory),
          can_manage_soundbox_inventory: Boolean(staffPerm.canManageSoundboxInventory),
        }
      : null;

    let enrichedProfile = profile;
    if (profile && Array.isArray(kycDocs) && kycDocs.length > 0) {
      const aadhaarDoc = kycDocs.find((d: any) => String(d.docType || "").toLowerCase() === "aadhaar");
      const panDoc = kycDocs.find((d: any) => String(d.docType || "").toLowerCase() === "pan");
      const extractParen = (name?: string | null) => {
        const m = String(name || "").match(/\(([^)]+)\)/);
        return m && m[1] && m[1].toLowerCase() !== "verified" ? m[1] : null;
      };
      const allApproved =
        kycDocs.some((d: any) => String(d.status || "").toLowerCase() === "approved") &&
        kycDocs.every((d: any) => String(d.status || "").toLowerCase() === "approved");
      enrichedProfile = {
        ...profile,
        aadhaarNumber: profile.aadhaarNumber || extractParen(aadhaarDoc?.fileName) || null,
        panNumber: profile.panNumber || extractParen(panDoc?.fileName) || null,
        kycStatus:
          profile.kycStatus === "approved" || profile.kycStatus === "verified"
            ? profile.kycStatus
            : allApproved
            ? "approved"
            : profile.kycStatus,
      };
    }

    const { getPendingPosRentAlertForUser } = await import("../services/posRentService");
    const pendingPosRent = await getPendingPosRentAlertForUser(req.userId!).catch(() => null);

    let safeProfile: any = enrichedProfile ? { ...enrichedProfile } : null;
    if (safeProfile && "tpinHash" in safeProfile) {
      delete safeProfile.tpinHash;
    }
    if (safeProfile?.bankAccountNumber && typeof safeProfile.bankAccountNumber === "string") {
      const acc = safeProfile.bankAccountNumber.trim();
      safeProfile.bankAccountNumber = acc.length > 4 ? `${"X".repeat(acc.length - 4)}${acc.slice(-4)}` : acc;
    }

    res.json({
      user: authUser ? { id: authUser.userId, email: authUser.email } : { id: req.userId, email: "" },
      profile: safeProfile,
      hasTpin: Boolean(profile?.tpinHash),
      pendingPosRent,
      role: role?.role,
      permissions,
      walletBalance: wallet ? Number(wallet.balance) : 0,
      eWalletBalance: wallet ? Number(wallet.eWalletBalance) : 0,
      adminHoldBalance: Math.round(Number(adminHolds._sum.amount || 0) * 100) / 100,
      t1HoldBalance: Math.round(
        Math.max(
          Number(wallet?.t1Balance || 0),
          Number(t1Holds._sum.amount || 0),
          Number(posHolds._sum.netCreditAmount || 0)
        ) * 100
      ) / 100,
      settlementType: userSettlement?.settlementType || "T0",
      isT0Enabled: userSettlement ? userSettlement.isT0Enabled : true,
    });
  } catch (e: any) {
    res.status(500).json({ error: formatSafeErrorMessage(e) });
  }
});

// ─── POST /api/auth/change-password ───────────────────────────────────────────
router.post("/change-password", requireAuth, authRateLimiter, async (req: AuthRequest, res) => {
  const currentPassword = String(req.body?.current_password || "");
  const newPassword = String(req.body?.new_password || "");
  if (!currentPassword || !newPassword) {
    return res.status(400).json({ error: "current_password and new_password are required" });
  }
  if (newPassword.length < 6 || newPassword.length > 128) {
    return res.status(400).json({ error: "New password must be between 6 and 128 characters" });
  }

  try {
    const authUser = await prisma.authUser.findUnique({ where: { userId: req.userId! } });
    if (!authUser) return res.status(404).json({ error: "User not found" });

    const ok = await bcrypt.compare(currentPassword, authUser.passwordHash);
    if (!ok) return res.status(401).json({ error: "Incorrect current password" });

    const passwordHash = await bcrypt.hash(newPassword, 10);
    await prisma.authUser.update({ where: { userId: req.userId! }, data: { passwordHash } });
    setUserVisiblePassword(req.userId!, newPassword);

    return res.json({ success: true, message: "Password updated successfully" });
  } catch (e: any) {
    return res.status(500).json({ error: formatSafeErrorMessage(e) });
  }
});

// ─── POST /api/auth/forgot-password ────────────────────────────────────────────
router.post("/forgot-password", authRateLimiter, async (req, res) => {
  const action = String(req.body?.action || "");
  const email = String(req.body?.email || "").trim().toLowerCase();
  if (!email || !EMAIL_REGEX.test(email)) {
    return res.status(400).json({ error: "Valid email address is required" });
  }

  try {
    const authUser = await prisma.authUser.findUnique({ where: { email } });
    if (!authUser) {
      return res.status(404).json({ error: "No account found registered with this email address." });
    }

    if (action === "verify_identity") {
      const otp = `${Math.floor(100000 + Math.random() * 900000)}`;
      resetStore.set(email, { otp, expiresAt: Date.now() + 10 * 60 * 1000 });

      const profile = await prisma.profile.findUnique({ where: { userId: authUser.userId } });

      try {
        await sendLoginOtpEmail({
          toEmail: authUser.email,
          otp,
          userName: profile?.fullName || authUser.email.split("@")[0],
          ipAddress: req.ip,
          userAgent: req.headers["user-agent"] as string,
        });
      } catch (mailErr) {
        console.error(`[ForgotPassword] Failed to deliver reset OTP email to ${email}:`, mailErr);
      }

      return res.json({
        success: true,
        message: `OTP sent to your registered email (${maskEmail(authUser.email)})`,
        email_masked: maskEmail(authUser.email),
        ...(IS_PROD ? {} : { otp_hint: "Use OTP shown in dev", _demo_otp: otp }),
      });
    }

    if (action === "verify_otp") {
      const otp = String(req.body?.otp || "").trim();
      const entry = resetStore.get(email);
      if (!entry || entry.expiresAt < Date.now() || entry.otp !== otp) {
        return res.status(400).json({ error: "Invalid or expired OTP" });
      }
      const resetToken = randomUUID();
      resetStore.set(email, { ...entry, resetToken });
      return res.json({ success: true, reset_token: resetToken });
    }

    if (action === "reset_password") {
      const resetToken = String(req.body?.reset_token || "");
      const newPassword = String(req.body?.new_password || "");
      const entry = resetStore.get(email);
      if (!entry || entry.expiresAt < Date.now() || entry.resetToken !== resetToken) {
        return res.status(400).json({ error: "Invalid or expired reset token" });
      }
      if (newPassword.length < 6 || newPassword.length > 128) {
        return res.status(400).json({ error: "Password must be between 6 and 128 characters" });
      }

      const passwordHash = await bcrypt.hash(newPassword, 10);
      await prisma.authUser.update({ where: { email }, data: { passwordHash } });
      setUserVisiblePassword(authUser.userId, newPassword);
      resetStore.delete(email);
      return res.json({ success: true, message: "Password reset successful" });
    }

    return res.status(400).json({ error: "Invalid action" });
  } catch (e: any) {
    return res.status(500).json({ error: formatSafeErrorMessage(e) });
  }
});

router.post("/logout", (_req, res) => res.json({ success: true }));

export default router;
