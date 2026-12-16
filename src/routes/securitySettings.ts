import { Router, Request } from "express";
import { prisma } from "../index";
import { requireAuth, AuthRequest } from "../middleware/auth";
import { logSystemActivity } from "./systemLogs";
import { formatSafeErrorMessage } from "../middleware/security";
import {
  getSecuritySettings,
  updateSecuritySettings,
  addWhitelistedIp,
  removeWhitelistedIp,
} from "../services/securitySettingsService";

const router = Router();

// Helper: extract client IP address cleanly
function extractClientIp(req: Request): string {
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded) {
    return forwarded.split(",")[0].trim().replace(/^::ffff:/, "");
  }
  return String(req.ip || req.socket.remoteAddress || "127.0.0.1").replace(/^::ffff:/, "");
}

// Helper: check if caller has admin privileges
async function verifyAdminOrMaster(userId: string): Promise<{ isAdmin: boolean; callerEmail?: string }> {
  const [role, profile, authUser] = await Promise.all([
    prisma.userRole.findFirst({ where: { userId } }),
    prisma.profile.findUnique({ where: { userId } }),
    prisma.authUser.findUnique({ where: { userId } }),
  ]);
  const isAdmin = role?.role === "admin" || Boolean(profile?.isMasterAdmin);
  return { isAdmin, callerEmail: authUser?.email };
}

// ─── GET /api/security/settings ────────────────────────────────────────────────
// Fetches current global security configuration along with caller's detected IP
router.get("/settings", requireAuth, async (req: AuthRequest, res) => {
  try {
    const settings = getSecuritySettings();
    const clientIp = extractClientIp(req);

    return res.json({
      success: true,
      settings,
      clientIp,
    });
  } catch (err: any) {
    return res.status(500).json({ error: formatSafeErrorMessage(err) });
  }
});

// ─── POST /api/security/settings ───────────────────────────────────────────────
// Updates global security configuration (Two-Factor Auth, T-PIN, IP Whitelisting)
router.post("/settings", requireAuth, async (req: AuthRequest, res) => {
  const userId = req.userId!;
  const { isAdmin, callerEmail } = await verifyAdminOrMaster(userId);

  if (!isAdmin) {
    return res.status(403).json({ error: "Access denied. Only Super Admin can modify system security controls." });
  }

  const { twoFactorAuth, tpinSystem, ipWhitelisting, allowedIps, strictWalletRules } = req.body;
  const adminIdentifier = callerEmail || "Admin";

  try {
    const updates: Record<string, any> = {};
    if (typeof twoFactorAuth === "boolean") updates.twoFactorAuth = twoFactorAuth;
    if (typeof tpinSystem === "boolean") updates.tpinSystem = tpinSystem;
    if (typeof ipWhitelisting === "boolean") updates.ipWhitelisting = ipWhitelisting;
    if (typeof strictWalletRules === "boolean") updates.strictWalletRules = strictWalletRules;
    if (Array.isArray(allowedIps)) updates.allowedIps = allowedIps;

    const previousSettings = getSecuritySettings();
    const updatedSettings = updateSecuritySettings(updates, adminIdentifier);

    // Record human-readable security audit trail entry
    const changes: string[] = [];
    if (updates.twoFactorAuth !== undefined && updates.twoFactorAuth !== previousSettings.twoFactorAuth) {
      changes.push(`2FA ${updates.twoFactorAuth ? "ENABLED (strict for all)" : "DISABLED (non-admin bypass)"}`);
    }
    if (updates.tpinSystem !== undefined && updates.tpinSystem !== previousSettings.tpinSystem) {
      changes.push(`T-PIN ${updates.tpinSystem ? "ENABLED" : "DISABLED"}`);
    }
    if (updates.strictWalletRules !== undefined && updates.strictWalletRules !== previousSettings.strictWalletRules) {
      changes.push(`Strict Wallet Rules ${updates.strictWalletRules ? "ENABLED (Main Wallet: BBPS AB, Payout AB | QR Wallet: BBPS QR, Payout QR, CC Bill)" : "DISABLED (Users can choose wallet)"}`);
    }
    if (updates.ipWhitelisting !== undefined && updates.ipWhitelisting !== previousSettings.ipWhitelisting) {
      changes.push(`IP Whitelisting ${updates.ipWhitelisting ? "ENABLED" : "DISABLED"}`);
    }

    const clientIp = extractClientIp(req);
    await logSystemActivity({
      userId,
      userEmail: adminIdentifier,
      action: "SECURITY_SETTINGS_UPDATED",
      module: "SECURITY",
      severity: "warning",
      ipAddress: clientIp,
      userAgent: req.headers["user-agent"],
      details: `Security configuration changed by ${adminIdentifier}: ${changes.join(", ") || "General configuration update"} (from IP: ${clientIp})`,
    });

    return res.json({
      success: true,
      message: "Security settings successfully saved.",
      settings: updatedSettings,
      clientIp,
    });
  } catch (err: any) {
    return res.status(500).json({ error: formatSafeErrorMessage(err) });
  }
});

// ─── POST /api/security/ip-whitelist ───────────────────────────────────────────
// Add an IP to the admin/staff whitelist
router.post("/ip-whitelist", requireAuth, async (req: AuthRequest, res) => {
  const userId = req.userId!;
  const { isAdmin, callerEmail } = await verifyAdminOrMaster(userId);

  if (!isAdmin) {
    return res.status(403).json({ error: "Access denied. Only Super Admin can manage IP whitelist." });
  }

  const ip = String(req.body?.ip || "").trim();
  if (!ip || ip.length < 3 || ip.length > 50) {
    return res.status(400).json({ error: "Please provide a valid IPv4 or IPv6 address to whitelist." });
  }

  try {
    const adminIdentifier = callerEmail || "Admin";
    const updatedSettings = addWhitelistedIp(ip, adminIdentifier);
    const clientIp = extractClientIp(req);

    await logSystemActivity({
      userId,
      userEmail: adminIdentifier,
      action: "IP_WHITELIST_ADDED",
      module: "SECURITY",
      severity: "info",
      ipAddress: clientIp,
      userAgent: req.headers["user-agent"],
      details: `Admin ${adminIdentifier} whitelisted IP [${ip}] for admin/staff access`,
    });

    return res.json({
      success: true,
      message: `IP ${ip} successfully whitelisted.`,
      settings: updatedSettings,
    });
  } catch (err: any) {
    return res.status(500).json({ error: formatSafeErrorMessage(err) });
  }
});

// ─── DELETE /api/security/ip-whitelist/:ip ─────────────────────────────────────
// Remove an IP from the admin/staff whitelist
router.delete("/ip-whitelist/:ip", requireAuth, async (req: AuthRequest, res) => {
  const userId = req.userId!;
  const { isAdmin, callerEmail } = await verifyAdminOrMaster(userId);

  if (!isAdmin) {
    return res.status(403).json({ error: "Access denied. Only Super Admin can manage IP whitelist." });
  }

  const targetIp = String(req.params.ip || "").trim();
  if (!targetIp) {
    return res.status(400).json({ error: "IP parameter is required." });
  }

  try {
    const adminIdentifier = callerEmail || "Admin";
    const updatedSettings = removeWhitelistedIp(targetIp, adminIdentifier);
    const clientIp = extractClientIp(req);

    await logSystemActivity({
      userId,
      userEmail: adminIdentifier,
      action: "IP_WHITELIST_REMOVED",
      module: "SECURITY",
      severity: "warning",
      ipAddress: clientIp,
      userAgent: req.headers["user-agent"],
      details: `Admin ${adminIdentifier} removed IP [${targetIp}] from whitelist`,
    });

    return res.json({
      success: true,
      message: `IP ${targetIp} removed from whitelist.`,
      settings: updatedSettings,
    });
  } catch (err: any) {
    return res.status(500).json({ error: formatSafeErrorMessage(err) });
  }
});

// ─── GET /api/security/audit-logs ──────────────────────────────────────────────
// Returns latest system audit logs for Security Center
router.get("/audit-logs", requireAuth, async (req: AuthRequest, res) => {
  const userId = req.userId!;
  const { isAdmin } = await verifyAdminOrMaster(userId);

  if (!isAdmin) {
    return res.status(403).json({ error: "Access denied." });
  }

  try {
    const logs = await prisma.systemLog.findMany({
      take: 25,
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        action: true,
        details: true,
        userEmail: true,
        userRole: true,
        severity: true,
        ipAddress: true,
        createdAt: true,
      },
    });

    return res.json({
      success: true,
      logs,
    });
  } catch (err: any) {
    return res.status(500).json({ error: formatSafeErrorMessage(err) });
  }
});

export default router;
