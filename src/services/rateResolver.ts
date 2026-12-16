import { AppRole, PrismaClient } from "@prisma/client";

export interface ChargeSlabItem {
  id?: string | number;
  minAmount: number;
  maxAmount: number;
  rateType: "FLAT_FEE" | "PERCENT" | string;
  rateValue: number;
  newRate?: number | null;
  rateT1?: number | null;
  status?: string;
}

export interface HierarchySlabItem {
  id?: string | number;
  slabId?: string | number;
  companyName?: string;
  minAmount: number;
  maxAmount: number;
  rateType: "FLAT_FEE" | "PERCENT" | string;
  myCharge: number;
  myChargeT1?: number | null;
  rateT1?: number | null;
  downlineRate?: number | null;
  downlineRateT1?: number | null;
  status?: string;
}

export interface ResolvedChargeResult {
  found: boolean;
  charge: number;
  netCredit: number;
  totalDebit: number;
  chargeType: "flat" | "percent";
  rateValue: number;
  source: "override" | "hierarchy" | "admin_default" | "commission_slab" | "none";
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function computeCharge(amount: number, rateType: "flat" | "percent", rateValue: number): ResolvedChargeResult["charge"] {
  const safeVal = Number.isFinite(rateValue) ? Math.max(0, rateValue) : 0;
  if (rateType === "percent") {
    return round2((amount * safeVal) / 100);
  }
  return round2(safeVal);
}

function buildResult(
  amount: number,
  chargeType: "flat" | "percent",
  rateValue: number,
  source: ResolvedChargeResult["source"]
): ResolvedChargeResult {
  const charge = computeCharge(amount, chargeType, rateValue);
  return {
    found: true,
    charge,
    netCredit: Math.max(0, round2(amount - charge)),
    totalDebit: round2(amount + charge),
    chargeType,
    rateValue: round2(rateValue),
    source,
  };
}

/**
 * Resolves exact platform charge for a service and amount:
 * 1. User-specific override (by userId or profile.id)
 * 2. Role hierarchy slab (derived from Admin Default)
 * 3. Admin Default active slab
 * 4. Active DB CommissionSlab fallback
 * Returns `found: false` when no active rate is configured.
 */
export async function resolveServiceChargeDetails(params: {
  prisma: PrismaClient;
  amount: number;
  userId?: string | null;
  serviceKeys: string[];
  adminSlabs: ChargeSlabItem[];
  getHierarchySlabs?: (role: string) => HierarchySlabItem[];
  allowZeroNewRate?: boolean;
  requestedSettlementType?: "T0" | "T1";
}): Promise<ResolvedChargeResult> {
  const {
    prisma,
    amount,
    userId,
    serviceKeys,
    adminSlabs,
    getHierarchySlabs,
    allowZeroNewRate = false,
    requestedSettlementType,
  } = params;

  let userRoleName: string | null = null;
  let userSettlementType: "T0" | "T1" = requestedSettlementType || "T0";

  if (userId) {
    try {
      const profile = await prisma.profile.findFirst({
        where: { OR: [{ userId }, { id: userId }] },
        select: { id: true, userId: true },
      });
      const resolvedUserId = profile?.userId || userId;
      const [userRole, settRow] = await Promise.all([
        prisma.userRole.findFirst({
          where: { userId: resolvedUserId },
          select: { role: true },
        }),
        prisma.userSettlementSetting.findFirst({
          where: { userId: resolvedUserId },
          select: { settlementType: true, isT0Enabled: true },
        }).catch(() => null),
      ]);
      userRoleName = userRole?.role ? String(userRole.role).toLowerCase() : (profile ? "retailer" : null);
      if (requestedSettlementType) {
        userSettlementType = requestedSettlementType;
      } else if (String(settRow?.settlementType || "").toUpperCase() === "T1" || settRow?.isT0Enabled === false) {
        userSettlementType = "T1";
      }

      const targetIds = Array.from(new Set([userId, resolvedUserId, ...(profile?.id ? [profile.id] : [])]));
      const overrides = await prisma.userCommissionOverride.findMany({
        where: {
          targetUserId: { in: targetIds },
          serviceKey: { in: serviceKeys },
          isActive: true,
        },
        orderBy: { updatedAt: "desc" },
      });

      if (overrides.length > 0) {
        const rangeMatched = overrides.find((o) => {
          if (o.minAmount == null && o.maxAmount == null) return false;
          const min = o.minAmount != null ? Number(o.minAmount) : 0;
          const max = o.maxAmount != null ? Number(o.maxAmount) : Infinity;
          return amount >= min && amount <= max;
        });
        const globalMatched = overrides.find((o) => o.minAmount == null && o.maxAmount == null);
        const matchedOverride = rangeMatched || globalMatched;

        if (matchedOverride) {
          const val = Number(matchedOverride.chargeValue ?? matchedOverride.commissionValue ?? 0);
          // If override value is 0 or less, only treat as override if allowZeroNewRate is explicitly true.
          // Otherwise it's an unconfigured / empty override and should safely fallback to hierarchy / admin slabs.
          if (val > 0 || allowZeroNewRate) {
            const rawType = String(matchedOverride.chargeType || matchedOverride.commissionType || "flat").toLowerCase();
            const cType = rawType === "percent" ? "percent" : "flat";
            return buildResult(amount, cType, val, "override");
          }
        }
      }
    } catch (e) {
      console.warn(`[rateResolver] Failed user override check for [${serviceKeys.join(",")}]:`, e);
    }
  }

  // 2. Role Hierarchy slabs (for roles participating in cascading rates)
  if (userRoleName && getHierarchySlabs) {
    const roleSlabs = getHierarchySlabs(userRoleName).filter((s) => (s.status || "Active") === "Active");
    // Find exact range match; if amount exceeds the maximum slab, fall back to the highest active slab
    const matchingRoleSlab =
      roleSlabs.find((s) => amount >= Number(s.minAmount) && amount <= Number(s.maxAmount)) ||
      (roleSlabs.length > 0
        ? [...roleSlabs].sort((a, b) => Number(b.maxAmount) - Number(a.maxAmount))[0]
        : null);

    if (matchingRoleSlab) {
      let resolvedHierarchyCharge: number | null = null;
      if (userSettlementType === "T1") {
        if (matchingRoleSlab.myChargeT1 != null && !isNaN(Number(matchingRoleSlab.myChargeT1)) && Number(matchingRoleSlab.myChargeT1) > 0) {
          resolvedHierarchyCharge = Number(matchingRoleSlab.myChargeT1);
        } else if (matchingRoleSlab.rateT1 != null && !isNaN(Number(matchingRoleSlab.rateT1)) && Number(matchingRoleSlab.rateT1) > 0) {
          resolvedHierarchyCharge = Number(matchingRoleSlab.rateT1);
        } else {
          // If role slab does not have an explicit T1 override, check matching admin slab for T1 rate
          const matchingAdminForSlab =
            adminSlabs.find((s) => s.id === matchingRoleSlab.id || s.id === matchingRoleSlab.slabId) ||
            adminSlabs.find((s) => amount >= Number(s.minAmount) && amount <= Number(s.maxAmount));
          if (
            matchingAdminForSlab &&
            matchingAdminForSlab.rateT1 != null &&
            !isNaN(Number(matchingAdminForSlab.rateT1)) &&
            Number(matchingAdminForSlab.rateT1) > 0
          ) {
            resolvedHierarchyCharge = Number(matchingAdminForSlab.rateT1);
          }
        }
      }

      // If not T1 or no T1 rate found, use normal T0 myCharge
      if (resolvedHierarchyCharge == null && Number(matchingRoleSlab.myCharge) > 0) {
        resolvedHierarchyCharge = Number(matchingRoleSlab.myCharge);
      }

      if (resolvedHierarchyCharge != null && (resolvedHierarchyCharge > 0 || allowZeroNewRate)) {
        const cType = String(matchingRoleSlab.rateType).toUpperCase() === "PERCENT" ? "percent" : "flat";
        return buildResult(amount, cType, resolvedHierarchyCharge, "hierarchy");
      }
    }
  }

  // 3. Admin Default active slabs
  const activeAdminSlabs = adminSlabs.filter((s) => (s.status || "Active") === "Active");
  const matchingAdminSlab =
    activeAdminSlabs.find((s) => amount >= Number(s.minAmount) && amount <= Number(s.maxAmount)) ||
    (activeAdminSlabs.length > 0
      ? [...activeAdminSlabs].sort((a, b) => Number(b.maxAmount) - Number(a.maxAmount))[0]
      : null);

  if (matchingAdminSlab) {
    let rate: number;
    if (userSettlementType === "T1" && matchingAdminSlab.rateT1 != null && !isNaN(Number(matchingAdminSlab.rateT1)) && Number(matchingAdminSlab.rateT1) > 0) {
      rate = Number(matchingAdminSlab.rateT1);
    } else {
      const hasNewRate =
        matchingAdminSlab.newRate != null &&
        !isNaN(Number(matchingAdminSlab.newRate)) &&
        (allowZeroNewRate ? Number(matchingAdminSlab.newRate) >= 0 : Number(matchingAdminSlab.newRate) > 0);
      rate = hasNewRate ? Number(matchingAdminSlab.newRate) : Number(matchingAdminSlab.rateValue);
    }
    if (rate > 0 || allowZeroNewRate) {
      const cType = String(matchingAdminSlab.rateType).toUpperCase() === "PERCENT" ? "percent" : "flat";
      return buildResult(amount, cType, rate, "admin_default");
    }
  }

  // 4. DB CommissionSlab fallback if Admin configured DB commission slabs
  if (userRoleName) {
    try {
      const dbSlabs = await prisma.commissionSlab.findMany({
        where: {
          serviceKey: { in: serviceKeys },
          role: userRoleName as AppRole,
          isActive: true,
        },
        orderBy: { updatedAt: "desc" },
      });
      const matchedDbSlab = dbSlabs.find((s) => {
        const min = s.minAmount != null ? Number(s.minAmount) : 0;
        const max = s.maxAmount != null ? Number(s.maxAmount) : Infinity;
        return amount >= min && amount <= max;
      });
      if (matchedDbSlab) {
        const cType = String(matchedDbSlab.commissionType || "flat").toLowerCase() === "percent" ? "percent" : "flat";
        return buildResult(amount, cType, Number(matchedDbSlab.commissionValue || 0), "commission_slab");
      }
    } catch (e) {
      console.warn(`[rateResolver] Failed commissionSlab check for [${serviceKeys.join(",")}]:`, e);
    }
  }

  // 5. Ultimate Fallback for UPI QR: Platform baseline is 0.7% (never 0% unless explicit override)
  if (serviceKeys.some((k) => k.includes("qr"))) {
    return buildResult(amount, "percent", 0.7, "admin_default");
  }

  return {
    found: false,
    charge: 0,
    netCredit: round2(amount),
    totalDebit: round2(amount),
    chargeType: "flat",
    rateValue: 0,
    source: "none",
  };
}
