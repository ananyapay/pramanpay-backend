import { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";

export interface AuthRequest<P = Record<string, any>, B = any, Q = any> extends Request<P, any, B, Q> {
  userId?: string;
  userRole?: string;
}

export async function requireAuth(req: AuthRequest, res: Response, next: NextFunction) {
  // 1. Check Bearer Token (JWT / API Token)
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith("Bearer ")) {
    const token = authHeader.split(" ")[1];
    const backendSecret = process.env.BACKEND_JWT_SECRET || "dev_backend_secret_change_me";
    try {
      const decoded = jwt.verify(token, backendSecret) as { sub?: string };
      if (decoded?.sub) {
        req.userId = decoded.sub;
        return next();
      }
    } catch {
      // Continue to check B2B client headers below
    }
  }

  // 2. Check B2B Client API Key / Header (X-Api-Key, x-client-id, x-user-id)
  const clientKey = (
    req.headers["x-api-key"] ||
    req.headers["x-client-id"] ||
    req.headers["x-user-id"] ||
    req.headers["X-Api-Key"]
  ) as string;

  if (clientKey && typeof clientKey === "string") {
    const cleanKey = clientKey.trim();
    try {
      const { prisma } = await import("../index");
      const user = await prisma.authUser.findFirst({
        where: {
          OR: [
            { userId: cleanKey },
            { email: cleanKey },
          ],
          isActive: true,
        },
        select: { userId: true },
      });

      if (user) {
        req.userId = user.userId;
        return next();
      }
    } catch (dbErr) {
      console.warn("[Auth Middleware B2B lookup error]:", dbErr);
    }
  }

  return res.status(401).json({
    success: false,
    code: 401,
    error: "Missing or invalid authorization. Provide Bearer token or X-Api-Key.",
  });
}

/**
 * Middleware: Verifies user is admin role.
 */
export async function requireAdmin(req: AuthRequest, res: Response, next: NextFunction) {
  if (!req.userId) return res.status(401).json({ error: "Unauthorized" });
  const { prisma } = await import("../index");
  const role = await prisma.userRole.findFirst({ where: { userId: req.userId } });
  if (role?.role !== "admin") return res.status(403).json({ error: "Admin access required" });
  next();
}
