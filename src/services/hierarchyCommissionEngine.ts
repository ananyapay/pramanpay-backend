import { prisma } from "../lib/prisma";
import { getRoleHierarchyCardRates } from "../routes/pg";
import { getRoleHierarchyPayoutRanges } from "../routes/payout";
import { getRoleHierarchyQrRanges } from "../routes/qr";

export interface MarginSplitOptions {
  serviceKey: string;
  amount: number;
  retailerUserId: string;
  referenceId: string;
  network?: string;
  classification?: string;
  cardType?: string;
  isFlat?: boolean;
}

export interface SplitResultItem {
  userId: string;
  role: string;
  marginRate: number;
  marginAmount: number;
}

// Services that give commission (incentive) rather than taking surcharge (fees)
const COMMISSION_SERVICES = new Set(["aeps", "matm", "bbps", "bbps_ab", "recharge", "pan", "insurance"]);

export function isCommissionService(serviceKey: string): boolean {
  return COMMISSION_SERVICES.has(serviceKey.toLowerCase().trim());
}

/**
 * Resolves the effective rate or fee for a specific user and role for a given service.
 */
export async function getEffectiveRateForUser(
  userId: string,
  roleKey: string,
  serviceKey: string,
  amount: number,
  options: { network?: string; classification?: string } = {}
): Promise<{ rate: number; isFlat: boolean }> {
  const normRole = (roleKey || "retailer").toLowerCase().replace(/[\s-]/g, "_");
  const normSvc = serviceKey.toLowerCase().trim();

  // 1. Check user-specific custom override in userCommissionOverride table first
  try {
    const profile = await prisma.profile.findFirst({
      where: { OR: [{ userId }, { id: userId }] },
      select: { id: true, userId: true },
    });
    const targetIds = profile ? [profile.userId, profile.id] : [userId];
    const override = await prisma.userCommissionOverride.findFirst({
      where: { targetUserId: { in: targetIds }, serviceKey: normSvc, isActive: true },
    });
    if (override) {
      const val = Number(override.chargeValue ?? override.commissionValue ?? 0);
      if (val > 0) {
        const isFlat = (override.chargeType || override.commissionType || "flat").toLowerCase() === "flat";
        return { rate: val, isFlat };
      }
    }
  } catch (_) {}

  // 2. Service-Specific Hierarchy Resolvers
  if (normSvc === "pg") {
    // Payment Gateway Card Rates
    const cardRates = getRoleHierarchyCardRates(normRole);
    const network = String(options.network || "").toLowerCase();
    const classification = String(options.classification || "").toLowerCase();

    // Exact match: Network + Classification
    let matched = cardRates.find(
      (r) =>
        r.status === "Active" &&
        network &&
        r.network.toLowerCase() === network &&
        classification &&
        r.classification.toLowerCase() === classification
    );

    // Specific network match
    if (!matched && network) {
      matched = cardRates.find((r) => r.status === "Active" && r.network.toLowerCase() === network);
    }

    // Classification match under Any Network
    if (!matched && classification) {
      matched = cardRates.find(
        (r) =>
          r.status === "Active" &&
          (r.network.toLowerCase() === "any network" || r.network.toLowerCase() === "any") &&
          r.classification.toLowerCase() === classification
      );
    }

    // Default fallback to Consumer
    if (!matched) {
      matched =
        cardRates.find(
          (r) =>
            r.status === "Active" &&
            (r.network.toLowerCase() === "any network" || r.network.toLowerCase() === "any") &&
            r.classification.toLowerCase() === "consumer"
        ) || cardRates[0];
    }

    const rate = matched ? Number(matched.myCharge) : 1.24;
    return { rate, isFlat: false };
  }

  if (normSvc === "payout") {
    // Payout IMPS/NEFT Transfer Slabs
    const slabs = getRoleHierarchyPayoutRanges(normRole);
    const matchingSlab = slabs.find((s) => s.status === "Active" && amount >= s.minAmount && amount <= s.maxAmount);
    if (matchingSlab) {
      const isFlat = matchingSlab.rateType === "FLAT_FEE";
      return { rate: Number(matchingSlab.myCharge), isFlat };
    }
    // Fallback based on amount brackets
    if (amount <= 1000) return { rate: 6, isFlat: true };
    if (amount <= 5000) return { rate: 8, isFlat: true };
    if (amount <= 10000) return { rate: 10, isFlat: true };
    return { rate: 15, isFlat: true };
  }

  if (normSvc === "upi_qr" || normSvc === "upi-qr" || normSvc === "qr") {
    // UPI QR Slabs hierarchy
    const slabs = getRoleHierarchyQrRanges(normRole);
    const activeSlabs = slabs.filter((s) => s.status === "Active");
    const matchingSlab =
      activeSlabs.find((s) => amount >= s.minAmount && amount <= s.maxAmount) ||
      (activeSlabs.length > 0 ? [...activeSlabs].sort((a, b) => b.maxAmount - a.maxAmount)[0] : null);

    if (matchingSlab && Number(matchingSlab.myCharge) > 0) {
      const isFlat = matchingSlab.rateType === "FLAT_FEE";
      return { rate: Number(matchingSlab.myCharge), isFlat };
    }
    return { rate: 0.7, isFlat: false };
  }

  // 3. Fallback for any other current or future service: check commissionSlab table
  try {
    const slab = await prisma.commissionSlab.findFirst({
      where: {
        serviceKey: normSvc,
        role: normRole as any,
        isActive: true,
      },
    });
    if (slab) {
      const isFlat = (slab.commissionType || "flat").toLowerCase() === "flat";
      return { rate: Number(slab.commissionValue || 0), isFlat };
    }
  } catch (_) {}

  return { rate: 0, isFlat: false };
}

/**
 * Helper to fetch a user's role from DB.
 */
async function getUserRole(userId: string): Promise<string> {
  try {
    const uRole = await prisma.userRole.findFirst({ where: { userId } });
    return uRole?.role ? String(uRole.role).toLowerCase() : "retailer";
  } catch {
    return "retailer";
  }
}

/**
 * Universal Multi-Service Hierarchy Margin Distribution Engine.
 * Automatically traverses Profile.parentId up the chain:
 * Retailer -> Distributor -> Master Distributor -> Super Distributor
 * and calculates & credits the margin differential directly into upstream wallets atomically.
 */
export async function distributeHierarchyMargin(
  options: MarginSplitOptions
): Promise<{ success: boolean; distributedCount: number; totalDistributed: number; results: SplitResultItem[] }> {
  const { serviceKey, amount, retailerUserId, referenceId, network, classification } = options;

  if (!retailerUserId || !amount || amount <= 0) {
    return { success: false, distributedCount: 0, totalDistributed: 0, results: [] };
  }

  try {
    // 1. Fetch retailer profile
    const profile = await prisma.profile.findUnique({
      where: { userId: retailerUserId },
      select: { id: true, parentId: true },
    });

    if (!profile || !profile.parentId) {
      // Direct under admin or no parent chain configured
      return { success: true, distributedCount: 0, totalDistributed: 0, results: [] };
    }

    let currentParentProfileId: string | null = profile.parentId;
    let childUserId = retailerUserId;
    let childRole = await getUserRole(retailerUserId);
    let { rate: childRate, isFlat } = await getEffectiveRateForUser(
      childUserId,
      childRole,
      serviceKey,
      amount,
      { network, classification }
    );

    const isComm = isCommissionService(serviceKey);
    const results: SplitResultItem[] = [];
    let totalDistributed = 0;
    const visited = new Set<string>();

    while (currentParentProfileId && !visited.has(currentParentProfileId)) {
      visited.add(currentParentProfileId);

      const parentProfile = await prisma.profile.findUnique({
        where: { id: currentParentProfileId },
        select: { id: true, userId: true, parentId: true },
      });

      if (!parentProfile || !parentProfile.userId) break;

      const parentRole = await getUserRole(parentProfile.userId);

      // Reached platform admin root, break
      if (parentRole === "admin") {
        break;
      }

      const { rate: parentRate } = await getEffectiveRateForUser(
        parentProfile.userId,
        parentRole,
        serviceKey,
        amount,
        { network, classification }
      );

      // Calculate margin differential:
      // For Surcharges (PG, Payout, QR, DMT): childRate - parentRate
      // For Commissions (AEPS, BBPS, Recharge): parentRate - childRate
      let marginDiff = 0;
      if (isComm) {
        marginDiff = Math.max(0, parentRate - childRate);
      } else {
        marginDiff = Math.max(0, childRate - parentRate);
      }

      let marginAmount = 0;
      if (isFlat) {
        marginAmount = Math.round(marginDiff * 100) / 100;
      } else {
        marginAmount = Math.round(((amount * marginDiff) / 100) * 100) / 100;
      }

      if (marginAmount > 0) {
        // Atomic wallet credit and audit entry
        const parentWallet = await prisma.wallet.findUnique({
          where: { userId: parentProfile.userId },
        });

        if (parentWallet) {
          const newBalance = Number(parentWallet.balance) + marginAmount;

          await prisma.$transaction([
            prisma.wallet.update({
              where: { userId: parentProfile.userId },
              data: { balance: newBalance },
            }),
            prisma.walletTransaction.create({
              data: {
                toUserId: parentProfile.userId,
                amount: marginAmount,
                type: "hierarchy_commission_margin",
                description: `Commission margin on ${serviceKey.toUpperCase()} (Ref: ${referenceId})`,
                toBalanceAfter: newBalance,
                createdBy: childUserId,
                reference: referenceId,
              },
            }),
            prisma.commissionLog.create({
              data: {
                userId: parentProfile.userId,
                serviceKey: serviceKey.toLowerCase().trim(),
                transactionAmount: amount,
                commissionAmount: marginAmount,
                commissionType: isFlat ? "flat" : "percent",
                commissionValue: marginDiff,
                credited: true,
              },
            }),
            prisma.notification.create({
              data: {
                userId: parentProfile.userId,
                title: "Commission Margin Credited 💰",
                message: `₹${marginAmount.toFixed(2)} downline margin credited for ${serviceKey.toUpperCase()} order ${referenceId}.`,
                type: "transaction",
              },
            }),
          ]);

          results.push({
            userId: parentProfile.userId,
            role: parentRole,
            marginRate: marginDiff,
            marginAmount,
          });
          totalDistributed += marginAmount;
        }
      }

      // Elevate: This parent now becomes the child for the next tier up
      childUserId = parentProfile.userId;
      childRole = parentRole;
      childRate = parentRate;
      currentParentProfileId = parentProfile.parentId;
    }

    return {
      success: true,
      distributedCount: results.length,
      totalDistributed: Math.round(totalDistributed * 100) / 100,
      results,
    };
  } catch (err) {
    console.error("[Hierarchy Commission Distribution Error]:", err);
    return { success: false, distributedCount: 0, totalDistributed: 0, results: [] };
  }
}

