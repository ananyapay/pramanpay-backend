import { Router } from "express";
import { prisma } from "../index";
import { requireAuth, AuthRequest } from "../middleware/auth";

const router = Router();

// GET /api/support/tickets — get tickets (admin sees all with user info, others see their own)
router.get("/tickets", requireAuth, async (req: AuthRequest, res) => {
  try {
    const roleRow = await prisma.userRole.findFirst({ where: { userId: req.userId! } });
    const isAdmin = roleRow?.role === "admin";

    const where = isAdmin ? {} : { userId: req.userId! };
    const tickets = await prisma.supportTicket.findMany({
      where,
      orderBy: { createdAt: "desc" },
    });

    if (isAdmin && tickets.length > 0) {
      const userIds = Array.from(new Set(tickets.map((t) => t.userId)));
      const [profiles, userRoles, authUsers] = await Promise.all([
        prisma.profile.findMany({
          where: { userId: { in: userIds } },
          select: { userId: true, fullName: true, phone: true },
        }),
        prisma.userRole.findMany({
          where: { userId: { in: userIds } },
          select: { userId: true, role: true },
        }),
        prisma.authUser.findMany({
          where: { userId: { in: userIds } },
          select: { userId: true, email: true },
        }),
      ]);

      const profileMap = new Map<string, { userId: string; fullName: string; phone: string | null }>(
        profiles.map((p) => [p.userId, p])
      );
      const roleMap = new Map<string, string>(
        userRoles.map((r) => [r.userId, r.role])
      );
      const authUserMap = new Map<string, { userId: string; email: string }>(
        authUsers.map((u) => [u.userId, u])
      );

      const enriched = tickets.map((t) => {
        const p = profileMap.get(t.userId);
        const r = roleMap.get(t.userId);
        const u = authUserMap.get(t.userId);
        return {
          ...t,
          requesterName: p?.fullName || u?.email?.split("@")[0] || "User",
          requesterPhone: p?.phone || "-",
          requesterEmail: u?.email || "-",
          requesterRole: r || "retailer",
          requesterUid: `PP${t.userId.slice(0, 4)}`,
        };
      });

      return res.json(enriched);
    }

    res.json(tickets);
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/support/tickets — create a new ticket
router.post("/tickets", requireAuth, async (req: AuthRequest, res) => {
  const { subject, message, category } = req.body;
  if (!subject || !message) {
    return res.status(400).json({ error: "Missing subject or message" });
  }
  try {
    const ticket = await prisma.supportTicket.create({
      data: {
        userId: req.userId!,
        subject,
        message,
        category: category || "general",
        status: "open",
      },
    });

    // Notify admins
    const admins = await prisma.userRole.findMany({ where: { role: "admin" } });
    for (const a of admins) {
      await prisma.notification.create({
        data: {
          userId: a.userId,
          title: "New Support Ticket",
          message: `A new ticket "${subject}" was submitted.`,
          type: "info",
        },
      });
    }

    res.json(ticket);
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// PATCH /api/support/tickets/:id/reply — reply to a ticket (admin only)
router.patch("/tickets/:id/reply", requireAuth, async (req: AuthRequest, res) => {
  const { reply_text, status } = req.body;
  try {
    const roleRow = await prisma.userRole.findFirst({ where: { userId: req.userId! } });
    if (roleRow?.role !== "admin") return res.status(403).json({ error: "Forbidden" });

    const ticket = await prisma.supportTicket.findUnique({ where: { id: req.params.id } });
    if (!ticket) return res.status(404).json({ error: "Ticket not found" });

    const updated = await prisma.supportTicket.update({
      where: { id: req.params.id },
      data: {
        adminReply: reply_text,
        repliedBy: req.userId!,
        repliedAt: new Date(),
        status: status || ticket.status,
      },
    });

    // Notify user
    await prisma.notification.create({
      data: {
        userId: ticket.userId,
        title: "Support Reply Received",
        message: `An admin has replied to your ticket: "${ticket.subject}".`,
        type: "info",
      },
    });

    res.json(updated);
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

export default router;
