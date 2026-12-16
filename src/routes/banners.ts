import { Router } from "express";
import fs from "fs";
import fsp from "fs/promises";
import path from "path";
import { randomUUID } from "crypto";
import { prisma } from "../index";
import { requireAuth, requireAdmin, AuthRequest } from "../middleware/auth";
import { logSystemActivity } from "./systemLogs";

const router = Router();

const BANNERS_DIR = path.resolve(process.cwd(), "uploads", "banners");
fsp.mkdir(BANNERS_DIR, { recursive: true }).catch(() => {});

// ─── 0. POST /api/banners/admin/upload (Admin upload banner from device) ─────
router.post("/admin/upload", requireAuth, requireAdmin, async (req: AuthRequest, res) => {
  try {
    const { imageBase64, fileName } = req.body || {};
    if (!imageBase64 || typeof imageBase64 !== "string") {
      return res.status(400).json({ success: false, message: "Image base64 data is required." });
    }

    let ext = "png";
    let base64Data = imageBase64;
    const match = imageBase64.match(/^data:image\/([a-zA-Z0-9+]+);base64,(.+)$/);
    if (match) {
      ext = match[1] === "jpeg" ? "jpg" : match[1].replace(/\+xml$/, "");
      base64Data = match[2];
    } else if (fileName) {
      const parts = fileName.split(".");
      if (parts.length > 1) {
        ext = parts.pop()!.toLowerCase();
      }
    }

    const fileBuffer = Buffer.from(base64Data, "base64");
    if (fileBuffer.length === 0 || fileBuffer.length > 35 * 1024 * 1024) {
      return res.status(400).json({ success: false, message: "Invalid image or size exceeds 35MB limit." });
    }

    await fsp.mkdir(BANNERS_DIR, { recursive: true });
    const safeFileName = `banner_${Date.now()}_${randomUUID().slice(0, 8)}.${ext}`;
    const fullPath = path.join(BANNERS_DIR, safeFileName);
    await fsp.writeFile(fullPath, fileBuffer);

    const relativeUrl = `/uploads/banners/${safeFileName}`;
    return res.json({
      success: true,
      imageUrl: relativeUrl,
      fileName: safeFileName,
      size: fileBuffer.length,
      message: "Banner image uploaded successfully from device.",
    });
  } catch (err: any) {
    console.error("[Upload Banner Image Error]:", err);
    return res.status(500).json({ success: false, message: err.message || "Failed to upload image." });
  }
});

// ─── 1. GET /api/banners/active (Public / User Dashboard Popup) ───────────────
router.get("/active", async (_req, res) => {
  try {
    const banners = await prisma.announcementBanner.findMany({
      where: { isActive: true },
      orderBy: { createdAt: "desc" },
    });
    return res.json({ success: true, banners });
  } catch (err: any) {
    console.error("[Get Active Banners Error]:", err);
    return res.status(500).json({ success: false, message: err.message || "Failed to load active banners." });
  }
});

// ─── 2. GET /api/banners/admin (Admin list all banners) ────────────────────────
router.get("/admin", requireAuth, requireAdmin, async (_req, res) => {
  try {
    const banners = await prisma.announcementBanner.findMany({
      orderBy: { createdAt: "desc" },
    });
    return res.json({ success: true, banners });
  } catch (err: any) {
    console.error("[Admin List Banners Error]:", err);
    return res.status(500).json({ success: false, message: err.message || "Failed to load banners." });
  }
});

// ─── 3. POST /api/banners/admin (Admin create new banner) ──────────────────────
router.post("/admin", requireAuth, requireAdmin, async (req: AuthRequest, res) => {
  try {
    const { title, imageUrl, linkUrl, isActive = true } = req.body || {};

    if (!title || !imageUrl) {
      return res.status(400).json({ success: false, message: "Title and Image URL are required." });
    }

    const banner = await prisma.announcementBanner.create({
      data: {
        title: String(title).trim(),
        imageUrl: String(imageUrl).trim(),
        linkUrl: linkUrl ? String(linkUrl).trim() : null,
        isActive: Boolean(isActive),
        createdBy: req.userId || null,
      },
    });

    await logSystemActivity({
      userId: req.userId,
      action: "CREATE_ANNOUNCEMENT_BANNER",
      module: "SETTINGS",
      severity: "info",
      details: {
        bannerId: banner.id,
        title: banner.title,
        isActive: banner.isActive,
      },
    });

    return res.json({ success: true, banner, message: "Banner created successfully." });
  } catch (err: any) {
    console.error("[Create Banner Error]:", err);
    return res.status(500).json({ success: false, message: err.message || "Failed to create banner." });
  }
});

// ─── 4. PATCH /api/banners/admin/:id/toggle (Admin enable/disable toggle) ─────
router.patch("/admin/:id/toggle", requireAuth, requireAdmin, async (req: AuthRequest, res) => {
  try {
    const bannerId = String(req.params.id);
    const banner = await prisma.announcementBanner.findUnique({ where: { id: bannerId } });

    if (!banner) {
      return res.status(404).json({ success: false, message: "Banner not found." });
    }

    const updated = await prisma.announcementBanner.update({
      where: { id: bannerId },
      data: { isActive: !banner.isActive },
    });

    await logSystemActivity({
      userId: req.userId,
      action: updated.isActive ? "ENABLE_ANNOUNCEMENT_BANNER" : "DISABLE_ANNOUNCEMENT_BANNER",
      module: "SETTINGS",
      severity: "info",
      details: {
        bannerId: updated.id,
        title: updated.title,
        isActive: updated.isActive,
      },
    });

    return res.json({
      success: true,
      banner: updated,
      message: `Banner has been ${updated.isActive ? "enabled" : "disabled"}.`,
    });
  } catch (err: any) {
    console.error("[Toggle Banner Error]:", err);
    return res.status(500).json({ success: false, message: err.message || "Failed to toggle banner status." });
  }
});

// ─── 5. DELETE /api/banners/admin/:id (Admin delete banner & physical file) ───
router.delete("/admin/:id", requireAuth, requireAdmin, async (req: AuthRequest, res) => {
  try {
    const bannerId = String(req.params.id);
    const banner = await prisma.announcementBanner.findUnique({ where: { id: bannerId } });

    if (!banner) {
      return res.status(404).json({ success: false, message: "Banner not found." });
    }

    // Strict Banner Rule: Delete image file from server disk if stored in uploads/banners
    let deletedFile: string | null = null;
    if (banner.imageUrl && banner.imageUrl.includes("/uploads/banners/")) {
      try {
        const urlParts = banner.imageUrl.split("/uploads/banners/");
        if (urlParts.length > 1) {
          const rawFileName = urlParts[1].split("?")[0].replace(/[/\\]/g, "");
          const filePath = path.resolve(BANNERS_DIR, rawFileName);
          if (fs.existsSync(filePath)) {
            await fsp.unlink(filePath).catch((err) => {
              console.warn("[Banner File Unlink Warning]:", err.message);
            });
            deletedFile = filePath;
            console.log(`[Banner Deletion]: Successfully removed physical image file: ${filePath}`);
          }
        }
      } catch (fileErr: any) {
        console.warn("[Banner File Cleanup Error]:", fileErr.message);
      }
    }

    await prisma.announcementBanner.delete({ where: { id: bannerId } });

    await logSystemActivity({
      userId: req.userId,
      action: "DELETE_ANNOUNCEMENT_BANNER",
      module: "SETTINGS",
      severity: "warning",
      details: {
        bannerId,
        title: banner.title,
        deletedPhysicalFile: deletedFile || "N/A (External URL)",
      },
    });

    return res.json({
      success: true,
      message: "Banner and associated image file permanently deleted.",
    });
  } catch (err: any) {
    console.error("[Delete Banner Error]:", err);
    return res.status(500).json({ success: false, message: err.message || "Failed to delete banner." });
  }
});

export default router;
