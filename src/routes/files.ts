import { Router } from "express";
import fs from "fs/promises";
import path from "path";
import { randomUUID } from "crypto";
import { requireAuth, AuthRequest } from "../middleware/auth";
import { uploadRateLimiter } from "../middleware/rateLimit";
import { formatSafeErrorMessage } from "../middleware/security";

const router = Router();

// Strict 5MB limit
const MAX_BYTES = 5 * 1024 * 1024;

// Strictly permitted folders
const ALLOWED_FOLDERS = new Set(["documents", "kyc", "avatars", "receipts", "qr-inventory"]);

// Strictly permitted extensions and MIME types
const ALLOWED_EXTENSIONS = new Set(["jpg", "jpeg", "png", "webp", "pdf"]);
const ALLOWED_MIME_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "application/pdf",
]);

/**
 * Validates magic signature bytes to verify real file format
 */
function validateMagicBytes(buffer: Buffer, extension: string): boolean {
  if (buffer.length < 12) return false;

  switch (extension) {
    case "jpg":
    case "jpeg":
      // JPEG starts with FF D8 FF
      return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;

    case "png":
      // PNG starts with 89 50 4E 47 0D 0A 1A 0A
      return (
        buffer[0] === 0x89 &&
        buffer[1] === 0x50 &&
        buffer[2] === 0x4e &&
        buffer[3] === 0x47
      );

    case "webp":
      // WebP starts with RIFF (bytes 0..3) and WEBP (bytes 8..11)
      const riff = buffer.toString("ascii", 0, 4);
      const webp = buffer.toString("ascii", 8, 12);
      return riff === "RIFF" && webp === "WEBP";

    case "pdf":
      // PDF starts with %PDF-
      return buffer.toString("ascii", 0, 5) === "%PDF-";

    default:
      return false;
  }
}

router.post("/upload", requireAuth, uploadRateLimiter, async (req: AuthRequest, res) => {
  try {
    const rawFolder = String(req.body?.folder || "documents").trim().toLowerCase();
    const originalName = String(req.body?.filename || "file.bin").trim();
    const declaredMimeType = String(req.body?.mimeType || "application/octet-stream").trim().toLowerCase();
    const base64 = String(req.body?.contentBase64 || "");

    // 1. Validate payload presence
    if (!base64) {
      return res.status(400).json({ error: "File content (base64) is required" });
    }

    // 2. Validate folder allowlist (prevents path traversal)
    if (!ALLOWED_FOLDERS.has(rawFolder)) {
      return res.status(400).json({
        error: `Invalid folder. Permitted: ${Array.from(ALLOWED_FOLDERS).join(", ")}`,
      });
    }

    // 3. Extract and validate file extension
    const ext = path.extname(originalName).replace(".", "").toLowerCase();
    if (!ALLOWED_EXTENSIONS.has(ext)) {
      return res.status(400).json({
        error: `Unsupported file type .${ext}. Only JPG, PNG, WEBP, and PDF files are allowed.`,
      });
    }

    // 4. Validate declared MIME type
    if (!ALLOWED_MIME_TYPES.has(declaredMimeType)) {
      return res.status(400).json({
        error: `Unsupported MIME type: ${declaredMimeType}. Only images and PDFs are accepted.`,
      });
    }

    // 5. Decode buffer and check size
    let fileBuffer: Buffer;
    try {
      fileBuffer = Buffer.from(base64, "base64");
    } catch {
      return res.status(400).json({ error: "Invalid base64 encoding" });
    }

    if (!fileBuffer.length || Number.isNaN(fileBuffer.length)) {
      return res.status(400).json({ error: "File content is empty" });
    }

    if (fileBuffer.length > MAX_BYTES) {
      return res.status(400).json({ error: "File size exceeds the 5MB security limit" });
    }

    // 6. Validate magic signature bytes
    if (!validateMagicBytes(fileBuffer, ext)) {
      return res.status(400).json({
        error: "File content does not match the declared file extension or signature.",
      });
    }

    // 7. Safe target directory resolution & path traversal defense
    const uploadsBaseDir = path.resolve(process.cwd(), "uploads");
    const userSafeId = String(req.userId!).replace(/[^a-zA-Z0-9_-]/g, "");
    const targetDir = path.resolve(uploadsBaseDir, userSafeId, rawFolder);

    // Verify targetDir is strictly within uploadsBaseDir
    if (!targetDir.startsWith(uploadsBaseDir)) {
      return res.status(403).json({ error: "Access denied: Invalid directory path" });
    }

    await fs.mkdir(targetDir, { recursive: true });

    // 8. Generate safe cryptographically random filename
    const safeStorageFileName = `${Date.now()}_${randomUUID()}.${ext}`;
    const fullPath = path.join(targetDir, safeStorageFileName);

    await fs.writeFile(fullPath, fileBuffer);

    const relativePath = path
      .join("uploads", userSafeId, rawFolder, safeStorageFileName)
      .replace(/\\/g, "/");

    const backendUrl = process.env.BACKEND_URL || `http://localhost:${process.env.PORT || 4000}`;

    res.json({
      success: true,
      filePath: relativePath,
      mimeType: declaredMimeType,
      publicUrl: `${backendUrl}/${relativePath}`,
      size: fileBuffer.length,
    });
  } catch (e: any) {
    res.status(500).json({ error: formatSafeErrorMessage(e) });
  }
});

export default router;
