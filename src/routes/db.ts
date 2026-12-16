import { Router } from "express";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { randomUUID } from "crypto";
import { prisma } from "../index";

const router = Router();

// GET or POST /api/db/test-login
router.all("/test-login", async (_req, res) => {
  try {
    const email = "admin@pramanpay.tech";
    const password = "password";
    const authUser = await prisma.authUser.findUnique({ where: { email } });
    if (!authUser) {
      return res.json({ error: "User not found in authUser" });
    }
    const ok = await bcrypt.compare(password, authUser.passwordHash);
    const profile = await prisma.profile.findUnique({ where: { userId: authUser.userId } });
    const userRole = await prisma.userRole.findFirst({ where: { userId: authUser.userId } });
    const secret = process.env.BACKEND_JWT_SECRET || "dev_backend_secret_change_me";
    const token = jwt.sign({ sub: authUser.userId, typ: "access" }, secret, { expiresIn: "7d" });

    return res.json({
      success: true,
      ok,
      token,
      user: { id: authUser.userId, email: authUser.email },
      profile,
      role: userRole?.role,
    });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || String(err), stack: err?.stack });
  }
});

// GET or POST /api/db/setup-admin — ensure admin@pramanpay.tech exists with password 'password'
router.all("/setup-admin", async (_req, res) => {
  try {
    const email = "admin@pramanpay.tech";
    const password = "password";
    const fullName = "Super Admin";
    const passwordHash = await bcrypt.hash(password, 10);

    let authUser = await prisma.authUser.findUnique({ where: { email } });
    let userId: string;

    if (!authUser) {
      userId = randomUUID();
      authUser = await prisma.authUser.create({
        data: { userId, email, passwordHash, isActive: true },
      });
    } else {
      userId = authUser.userId;
      await prisma.authUser.update({
        where: { userId },
        data: { passwordHash, isActive: true },
      });
    }

    // Profile
    const existingProfile = await prisma.profile.findUnique({ where: { userId } });
    if (!existingProfile) {
      await prisma.profile.create({
        data: {
          userId,
          fullName,
          status: "active",
          kycStatus: "verified",
          isMasterAdmin: true,
        },
      });
    } else {
      await prisma.profile.update({
        where: { userId },
        data: { isMasterAdmin: true, status: "active", kycStatus: "verified" },
      });
    }

    // Role
    const existingRole = await prisma.userRole.findFirst({ where: { userId, role: "admin" } });
    if (!existingRole) {
      await prisma.userRole.create({
        data: { userId, role: "admin" },
      });
    }

    // Wallet
    const existingWallet = await prisma.wallet.findUnique({ where: { userId } });
    if (!existingWallet) {
      await prisma.wallet.create({
        data: { userId, balance: 0, eWalletBalance: 0 },
      });
    }

    res.json({
      success: true,
      message: "Admin account admin@pramanpay.tech is ready with password 'password'",
      user: { id: userId, email },
    });
  } catch (error: any) {
    res.status(500).json({
      success: false,
      error: error?.message || "Failed to setup admin",
    });
  }
});

// GET /api/db/status — verify database connectivity and return auth user list
router.get("/status", async (_req, res) => {
  try {
    const users = await prisma.authUser.findMany({
      select: {
        userId: true,
        email: true,
        isActive: true,
        createdAt: true,
        updatedAt: true,
      },
      orderBy: { createdAt: "desc" },
      take: 100,
    });

    res.json({
      status: "ok",
      db: "connected",
      userCount: users.length,
      users,
    });
  } catch (error: any) {
    res.status(500).json({
      status: "error",
      db: "disconnected",
      message: error?.message || "Database connection failed",
    });
  }
});

// GET /api/db/ping — simple route without any database call
router.get("/ping", (_req, res) => {
  res.json({
    status: "ok",
    message: "pong",
  });
});

export default router;
