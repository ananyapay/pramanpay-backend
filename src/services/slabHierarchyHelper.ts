import fs from "fs";
import path from "path";
import jwt from "jsonwebtoken";
import { Router, Request, Response } from "express";
import { prisma } from "../index";
import { ChargeSlabItem } from "./rateResolver";

export interface HierarchySlabRow {
  id: string;
  slabId: string;
  minAmount: number;
  maxAmount: number;
  rateType: "FLAT_FEE" | "PERCENT";
  sortOrder: number;
  status: "Active" | "Inactive";
  currentRole: string;
  myCharge: number;
  downlineRole: string | null;
  downlineRate: number | null;
  margin: number;
}

type RoleHierarchyMap = Record<string, Record<string, number>>;

function resolveAdminRate(slab: ChargeSlabItem): number {
  const rawNew = slab.newRate;
  if (rawNew != null && !isNaN(Number(rawNew)) && Number(rawNew) >= 0) {
    return Number(rawNew);
  }
  return Number(slab.rateValue || 0);
}

/**
 * Shared cascading hierarchy slab manager (Admin -> SD -> MD -> Dist -> Retailer)
 * for range-based services like BBPS and Credit Card Bill Pay.
 */
export function createSlabHierarchyManager(options: {
  hierarchyFile: string;
  getBaseSlabs: () => ChargeSlabItem[];
  serviceLabel: string;
}) {
  const { hierarchyFile, getBaseSlabs, serviceLabel } = options;

  let hierarchyRates: RoleHierarchyMap = {
    super_distributor: {},
    master_distributor: {},
    distributor: {},
    retailer: {},
  };

  try {
    if (fs.existsSync(hierarchyFile)) {
      const content = fs.readFileSync(hierarchyFile, "utf-8");
      const parsed = JSON.parse(content);
      if (parsed && typeof parsed === "object") {
        hierarchyRates = {
          super_distributor: parsed.super_distributor || {},
          master_distributor: parsed.master_distributor || {},
          distributor: parsed.distributor || {},
          retailer: parsed.retailer || {},
        };
      }
    }
  } catch (e) {
    console.warn(`Failed to load ${serviceLabel} hierarchy ranges:`, e);
  }

  function persistHierarchyRates() {
    try {
      const dir = path.dirname(hierarchyFile);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.writeFileSync(hierarchyFile, JSON.stringify(hierarchyRates, null, 2), "utf-8");
    } catch (e) {
      console.warn(`Failed to persist ${serviceLabel} hierarchy ranges:`, e);
    }
  }

  function getRoleHierarchySlabs(roleKey: string): HierarchySlabRow[] {
    const rk = String(roleKey || "retailer").toLowerCase().replace(/[\s-]/g, "_");
    const baseSlabs = getBaseSlabs();

    return baseSlabs.map((slab, idx) => {
      const slabId = String(slab.id ?? `slab_${idx + 1}`);
      const adminRate = resolveAdminRate(slab);

      const sdDownline =
        hierarchyRates.super_distributor?.[slabId] != null
          ? Math.max(adminRate, Number(hierarchyRates.super_distributor[slabId]))
          : adminRate;

      const mdDownline =
        hierarchyRates.master_distributor?.[slabId] != null
          ? Math.max(sdDownline, Number(hierarchyRates.master_distributor[slabId]))
          : sdDownline;

      const distDownline =
        hierarchyRates.distributor?.[slabId] != null
          ? Math.max(mdDownline, Number(hierarchyRates.distributor[slabId]))
          : mdDownline;

      const retailerDownline =
        hierarchyRates.retailer?.[slabId] != null
          ? Math.max(distDownline, Number(hierarchyRates.retailer[slabId]))
          : distDownline;

      let myCharge = adminRate;
      let downlineRole: string | null = null;
      let downlineRate: number | null = null;

      if (rk === "super_distributor") {
        myCharge = adminRate;
        downlineRole = "super_distributor";
        downlineRate = sdDownline;
      } else if (rk === "master_distributor") {
        myCharge = sdDownline;
        downlineRole = "master_distributor";
        downlineRate = mdDownline;
      } else if (rk === "distributor") {
        myCharge = mdDownline;
        downlineRole = "distributor";
        downlineRate = distDownline;
      } else if (rk === "retailer") {
        myCharge = distDownline;
        downlineRole = "retailer";
        downlineRate = retailerDownline;
      } else {
        myCharge = adminRate;
        downlineRole = "super_distributor";
        downlineRate = sdDownline;
      }

      const margin =
        downlineRate != null ? Math.max(0, Math.round((downlineRate - myCharge) * 100) / 100) : 0;

      return {
        id: slabId,
        slabId,
        minAmount: Number(slab.minAmount),
        maxAmount: Number(slab.maxAmount),
        rateType: String(slab.rateType).toUpperCase() === "PERCENT" ? "PERCENT" : "FLAT_FEE",
        sortOrder: Number((slab as any).sortOrder ?? idx),
        status: slab.status === "Inactive" ? "Inactive" : "Active",
        currentRole: rk,
        myCharge,
        downlineRole,
        downlineRate,
        margin,
      };
    });
  }

  function registerRoutes(router: Router) {
    router.get("/hierarchy-ranges", (req: Request, res: Response) => {
      try {
        const targetRole = String(req.query.targetRole || "retailer")
          .toLowerCase()
          .replace(/[\s-]/g, "_");
        return res.json({
          success: true,
          targetRole,
          data: getRoleHierarchySlabs(targetRole),
        });
      } catch (err: any) {
        return res.status(500).json({
          success: false,
          message: err.message || `Failed to fetch hierarchy ${serviceLabel} ranges`,
        });
      }
    });

    router.get("/all-hierarchy-ranges", (_req: Request, res: Response) => {
      try {
        return res.json({
          success: true,
          data: {
            super_distributor: getRoleHierarchySlabs("super_distributor"),
            master_distributor: getRoleHierarchySlabs("master_distributor"),
            distributor: getRoleHierarchySlabs("distributor"),
            retailer: getRoleHierarchySlabs("retailer"),
          },
        });
      } catch (err: any) {
        return res.status(500).json({
          success: false,
          message: err.message || `Failed to fetch all hierarchy ${serviceLabel} ranges`,
        });
      }
    });

    router.post("/hierarchy-ranges", async (req: Request, res: Response) => {
      try {
        const authHeader = req.headers.authorization;
        let userId = (req.headers["x-user-id"] || req.headers["x-client-id"]) as string;
        if (!userId && authHeader && authHeader.startsWith("Bearer ")) {
          try {
            const decoded = jwt.verify(authHeader.split(" ")[1], process.env.BACKEND_JWT_SECRET || "dev_backend_secret_change_me") as any;
            if (decoded?.sub) userId = decoded.sub;
          } catch (_) {}
        }
        const { role, ranges } = req.body;
        const rk = String(role || "").toLowerCase().replace(/[\s-]/g, "_");

        if (userId) {
          const uRole = await prisma.userRole.findFirst({ where: { userId } });
          const roleName = String(uRole?.role || "").toLowerCase();
          const isAdmin = ["admin", "super_admin", "staff"].includes(roleName);
          if (!isAdmin) {
            if (roleName === "retailer") {
              return res.status(403).json({ success: false, message: "Retailers cannot configure downline rates." });
            }
            if (roleName !== rk) {
              return res.status(403).json({ success: false, message: `Access denied. You can only configure rates for your own downline (${roleName}).` });
            }
          }
        }

        if (!["super_distributor", "master_distributor", "distributor", "retailer"].includes(rk)) {
          return res.status(400).json({
            success: false,
            message: `Invalid role for setting ${serviceLabel} ranges. Must be super_distributor, master_distributor, distributor, or retailer.`,
          });
        }

        if (!Array.isArray(ranges) || ranges.length === 0) {
          return res.status(400).json({ success: false, message: "ranges array is required" });
        }

        const currentRanges = getRoleHierarchySlabs(rk);
        const rangeMap = new Map(currentRanges.map((r) => [r.slabId, r]));

        if (!hierarchyRates[rk]) {
          hierarchyRates[rk] = {};
        }

        for (const item of ranges) {
          const slabId = String(item.slabId || item.id);
          const downlineVal = Number(item.downlineRate);

          if (!slabId || isNaN(downlineVal) || downlineVal < 0) {
            return res.status(400).json({
              success: false,
              message: `Invalid rate value for slab ${slabId}`,
            });
          }

          const existingSlab = rangeMap.get(slabId);
          if (existingSlab && downlineVal < existingSlab.myCharge) {
            const unit = existingSlab.rateType === "PERCENT" ? `${downlineVal}%` : `₹${downlineVal}`;
            const floorUnit = existingSlab.rateType === "PERCENT" ? `${existingSlab.myCharge}%` : `₹${existingSlab.myCharge}`;
            return res.status(400).json({
              success: false,
              message: `Downline fee (${unit}) cannot be less than your inherited charge (${floorUnit}) for slab ₹${existingSlab.minAmount} – ₹${existingSlab.maxAmount}.`,
            });
          }

          hierarchyRates[rk][slabId] = Math.round(downlineVal * 100) / 100;
        }

        persistHierarchyRates();

        return res.json({
          success: true,
          message: `Downline ${serviceLabel} slabs updated successfully for ${rk}`,
          data: getRoleHierarchySlabs(rk),
        });
      } catch (err: any) {
        return res.status(500).json({
          success: false,
          message: err.message || `Failed to update hierarchy ${serviceLabel} ranges`,
        });
      }
    });
  }

  return {
    getRoleHierarchySlabs,
    registerRoutes,
  };
}
