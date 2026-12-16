import "dotenv/config";
import dns from "dns";

// Ensure Node.js resolves hostnames using IPv4 first to prevent upstream proxy/IPv6 mismatch
try {
  dns.setDefaultResultOrder("ipv4first");
} catch {}

import { initConsoleMasker } from "./middleware/consoleMasker";

// Initialize global console masking immediately to sanitize all stdout/stderr
initConsoleMasker();

import express from "express";
import cors from "cors";
import path from "path";
import { prisma } from "./lib/prisma";
export { prisma };

// Security Middleware
import { securityHeadersMiddleware, globalErrorHandler } from "./middleware/security";
import { generalApiRateLimiter } from "./middleware/rateLimit";

// Routes
import authRoutes from "./routes/auth";
import walletRoutes from "./routes/wallet";
import usersRoutes from "./routes/users";
import transactionsRoutes from "./routes/transactions";
import instantpayRoutes from "./routes/instantpay";
import commissionRoutes from "./routes/commission";
import fundRequestRoutes from "./routes/fundRequests";
import notificationsRoutes from "./routes/notifications";
import statsRoutes from "./routes/stats";
import kycRoutes from "./routes/kyc";
import supportRoutes from "./routes/support";
import serviceConfigRoutes from "./routes/serviceConfig";
import tpinRoutes from "./routes/tpin";
import filesRoutes from "./routes/files";
import staffRoutes from "./routes/staff";
import publicServiceInfoRoutes from "./routes/publicServiceInfo";
import publicContactRoutes from "./routes/publicContact";
import dbRoutes from "./routes/db";
import settlementRoutes from "./routes/settlements";
import limitRoutes from "./routes/limits";
import systemLogsRoutes from "./routes/systemLogs";
import posRoutes, { handlePosCallback } from "./routes/pos";
import payoutRoutes, { handlePayoutCallback } from "./routes/payout";
import payoutQrRoutes from "./routes/payoutQr";
import pgRoutes, { handlePgCallback } from "./routes/pg";
import qrRoutes from "./routes/qr";
import inventoryRoutes from "./routes/inventory";
import securitySettingsRoutes from "./routes/securitySettings";
import bannerRoutes from "./routes/banners";
import deployRoutes from "./routes/deploy";
import ccBillRoutes from "./routes/ccBill";
import bbpsRoutes from "./routes/bbps";
import bbpsAbRoutes from "./routes/bbpsAb";
import pennyDropRoutes from "./routes/pennyDrop";
import unifiedWebhookRoutes, { handleUnifiedWebhook } from "./routes/unifiedWebhook";

const app = express();
app.disable("x-powered-by");
const PORT = process.env.PORT || 4000;
const IS_PROD = process.env.NODE_ENV === "production";

// Security Headers
app.use(securityHeadersMiddleware);

// CORS Policy
const allowedOrigins = [
  process.env.FRONTEND_URL,
  "https://pramanpay.tech",
  "https://www.pramanpay.tech",
  "http://localhost:5173",
  "http://localhost:3000",
  "https://PramanPay.vercel.app",
].filter(Boolean) as string[];

app.use(
  cors({
    origin: (origin, callback) => {
      // Allow requests with no origin (mobile apps, curl, server-to-server)
      if (!origin) return callback(null, true);
      if (!IS_PROD) return callback(null, true);
      
      const isAllowed = allowedOrigins.includes(origin) || /\.vercel\.app$/.test(origin);
      if (isAllowed) {
        callback(null, true);
      } else {
        callback(new Error(`CORS blocked for origin: ${origin}`), false);
      }
    },
    credentials: true,
  })
);

// Payload size limit to support compressed banner uploads and batch operations
app.use(express.json({ limit: "50mb" }));
app.use(express.urlencoded({ extended: true, limit: "50mb" }));

// Safe static upload serving with anti-sniffing headers
app.use(
  ["/uploads", "/api/uploads"],
  express.static(path.join(process.cwd(), "uploads"), {
    setHeaders: (res) => {
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Content-Security-Policy", "default-src 'none'");
    },
  })
);

// Health check
app.get("/health", (_req, res) => {
  res.json({ status: "ok", time: new Date().toISOString() });
});
app.get("/api/health", (_req, res) => {
  res.json({ status: "ok", time: new Date().toISOString() });
});

// Rate limiting on all API routes
app.use("/api", generalApiRateLimiter);

// API Routes
app.use("/api/auth", authRoutes);
app.use("/api/wallet", walletRoutes);
app.use("/api/users", usersRoutes);
app.use("/api/transactions", transactionsRoutes);
app.use("/api/instantpay", instantpayRoutes);
app.use("/api/commission", commissionRoutes);
app.use("/api/fund-requests", fundRequestRoutes);
app.use("/api/notifications", notificationsRoutes);
app.use("/api/stats", statsRoutes);
app.use("/api/kyc", kycRoutes);
app.use("/api/support", supportRoutes);
app.use("/api/service-config", serviceConfigRoutes);
app.use("/api/tpin", tpinRoutes);
app.use("/api/files", filesRoutes);
app.use("/api/staff", staffRoutes);
app.use("/api/db", dbRoutes);
app.use("/api/settlements", settlementRoutes);
app.use("/api/limits", limitRoutes);
app.use("/api/system-logs", systemLogsRoutes);
app.use("/api/pos", posRoutes);
app.use("/api/client/pos", posRoutes);
app.post("/pos-callback", handlePosCallback);
app.use("/api/public", publicServiceInfoRoutes);
app.use("/api/public", publicContactRoutes);
app.use("/api/public", deployRoutes);
app.use("/api/qr", qrRoutes);
app.use("/api/inventory", inventoryRoutes);
app.use("/api/security", securitySettingsRoutes);
app.use("/api/banners", bannerRoutes);
app.use("/api/client/qr", qrRoutes);
app.use("/api/client/payout", payoutRoutes);
app.use("/api/payout", payoutRoutes);
app.use("/api/client/payout-qr", payoutQrRoutes);
app.use("/api/payout-qr", payoutQrRoutes);
app.post("/payout-callback", handlePayoutCallback);
app.use("/api/client/pg", pgRoutes);
app.use("/api/pg", pgRoutes);
app.post("/pg-callback", handlePgCallback);
app.use("/api/client/ccbill", ccBillRoutes);
app.use("/api/ccbill", ccBillRoutes);
app.use("/api/client/bbps", bbpsRoutes);
app.use("/api/bbps", bbpsRoutes);
app.use("/api/client/bbps-ab", bbpsAbRoutes);
app.use("/api/bbps-ab", bbpsAbRoutes);
app.use("/api/client/pennydrop", pennyDropRoutes);
app.use("/api/pennydrop", pennyDropRoutes);

// ─── Unified Universal Webhooks (handles QR, CC Bill, Payout, PG in 1 single URL) ───
app.use("/api", unifiedWebhookRoutes);
app.post("/webhook", handleUnifiedWebhook);
app.post("/callback", handleUnifiedWebhook);
app.post("/transaction-callback", handleUnifiedWebhook);

// 404 Route Handler
app.use((_req, res) => {
  res.status(404).json({ error: "API endpoint not found" });
});

// Global Error Handler (Sanitizes stack traces & DB errors)
app.use(globalErrorHandler);

import { startPayoutCron } from "./services/payoutCron";
import { startPosCron } from "./services/posService";
import { startNightCutoffCron } from "./services/nightCutoffService";
import { startPosRentCron } from "./services/posRentService";
import { reconcileMaqboolTxnOnce, reconcileAlpeshFailedTxnOnce } from "./services/reconcileService";

app.listen(PORT, () => {
  console.log(`✅ PramanPay backend running on http://localhost:${PORT}`);
  // Ensure schema columns are synchronized automatically
  prisma.$executeRawUnsafe(`ALTER TABLE qr_fund_requests ADD COLUMN IF NOT EXISTS qr_image_path TEXT;`)
    .catch((err) => console.warn("[DB Auto-Sync Warning]:", err.message));
  startPayoutCron();
  startPosCron();
  startNightCutoffCron();
  startPosRentCron();
  // Auto-reconcile target Maqbool 37,598 txn to 2% and refund extra fee
  reconcileMaqboolTxnOnce().catch((err) =>
    console.error("[RECONCILE] Error during boot reconciliation:", err)
  );
  // Auto-reconcile and refund target Alpesh failed BBPS AB transaction
  reconcileAlpeshFailedTxnOnce().catch((err) =>
    console.error("[RECONCILE ALPESH] Boot refund error:", err)
  );
});

export default app;
