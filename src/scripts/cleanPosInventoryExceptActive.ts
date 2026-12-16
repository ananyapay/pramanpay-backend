import dotenv from "dotenv";
import path from "path";

// Load environment variables (.env from backend or root)
dotenv.config();
dotenv.config({ path: path.resolve(process.cwd(), ".env") });
dotenv.config({ path: path.resolve(__dirname, "../../.env") });
dotenv.config({ path: path.resolve(__dirname, "../../../.env") });

import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

const PRESERVED_SERIAL = "9323120601";
const PRESERVED_COMPANY = "aromatic";
const PRESERVED_TID = "25067694";
const PRESERVED_MID = "027127016540035";

async function main() {
  console.log("=================================================");
  console.log("  POS Inventory Restore & Cleanse Script");
  console.log(`  Target Machine Serial: ${PRESERVED_SERIAL}`);
  console.log(`  Target Company:        ${PRESERVED_COMPANY}`);
  console.log(`  Target TID / MID:      ${PRESERVED_TID} / ${PRESERVED_MID}`);
  console.log("=================================================\n");

  try {
    // 1. Find WHITE'S RETAILOR user ID
    let assignedUserId: string | null = null;
    let retailerName = "WHITE'S RETAILOR";

    // Priority 1: Match phone 2222222222
    let profile = await prisma.profile.findFirst({
      where: { phone: "2222222222" },
    });

    // Priority 2: Match email yxz@321.com
    if (!profile) {
      const auth = await prisma.authUser.findFirst({
        where: { email: { contains: "yxz", mode: "insensitive" } },
      });
      if (auth) {
        profile = await prisma.profile.findFirst({
          where: { userId: auth.userId },
        });
      }
    }

    // Priority 3: Match "RETAIL" in name
    if (!profile) {
      profile = await prisma.profile.findFirst({
        where: { fullName: { contains: "RETAIL", mode: "insensitive" } },
      });
    }

    if (profile) {
      assignedUserId = profile.userId;
      retailerName = profile.fullName || "WHITE'S RETAILOR";
      console.log(`[FOUND] Assigned user: ${retailerName} (User ID: ${assignedUserId}, Phone: ${profile.phone || "N/A"})`);
    } else {
      console.warn("[WARNING] White's Retailer profile not found; will assign to available retailer.");
      const anyRetailer = await prisma.userRole.findFirst({
        where: { role: "retailer" },
      });
      if (anyRetailer) {
        assignedUserId = anyRetailer.userId;
      }
    }

    // 2. Clean ALL other POS companies using safe in-memory filter + ID deletion
    const allPosCompanies = await prisma.inventoryCompany.findMany({
      where: { category: "POS" },
    });
    const toDeleteCompanyIds = allPosCompanies
      .filter((c) => c.name.trim().toLowerCase() !== PRESERVED_COMPANY.toLowerCase())
      .map((c) => c.id);

    if (toDeleteCompanyIds.length > 0) {
      const deletedCompanies = await prisma.inventoryCompany.deleteMany({
        where: { id: { in: toDeleteCompanyIds } },
      });
      console.log(`[CLEANED] Deleted ${deletedCompanies.count} unused POS company records.`);
    } else {
      console.log("[OK] No extra POS companies found to delete.");
    }

    // 3. Ensure 'aromatic' POS company exists
    const preservedCompanyRecord = await prisma.inventoryCompany.findFirst({
      where: {
        category: "POS",
        name: {
          equals: PRESERVED_COMPANY,
          mode: "insensitive",
        },
      },
    });

    if (!preservedCompanyRecord) {
      await prisma.inventoryCompany.create({
        data: {
          category: "POS",
          name: PRESERVED_COMPANY,
        },
      });
      console.log(`[CREATED] Registered '${PRESERVED_COMPANY}' company in inventory_companies.`);
    } else {
      console.log(`[OK] '${PRESERVED_COMPANY}' company is verified in DB.`);
    }

    // 4. Delete any other POS machines
    const allPosDevices = await prisma.deviceInventory.findMany({
      where: { category: "POS" },
    });
    const toDeleteDeviceIds = allPosDevices
      .filter((d) => d.serialNumber.trim() !== PRESERVED_SERIAL)
      .map((d) => d.id);

    if (toDeleteDeviceIds.length > 0) {
      const deletedDevices = await prisma.deviceInventory.deleteMany({
        where: { id: { in: toDeleteDeviceIds } },
      });
      console.log(`[CLEANED] Deleted ${deletedDevices.count} other POS machine(s).`);
    } else {
      console.log("[OK] No other POS machines found to delete.");
    }

    // 5. Restore / Upsert the exact machine 9323120601
    const machine = await prisma.deviceInventory.upsert({
      where: {
        category_serialNumber: {
          category: "POS",
          serialNumber: PRESERVED_SERIAL,
        },
      },
      update: {
        companyName: PRESERVED_COMPANY,
        terminalId: PRESERVED_TID,
        merchantId: PRESERVED_MID,
        isActive: true,
        status: "assigned",
        assignedUserId: assignedUserId,
        assignedAt: new Date(),
      },
      create: {
        category: "POS",
        serialNumber: PRESERVED_SERIAL,
        companyName: PRESERVED_COMPANY,
        label: "POS Machine",
        terminalId: PRESERVED_TID,
        merchantId: PRESERVED_MID,
        isActive: true,
        status: "assigned",
        assignedUserId: assignedUserId,
        assignedAt: new Date(),
      },
    });

    console.log(`[RESTORED] POS Machine ${machine.serialNumber} is active and assigned!`);
    console.log(`  - ID:          ${machine.id}`);
    console.log(`  - Company:     ${machine.companyName}`);
    console.log(`  - TID:         ${machine.terminalId}`);
    console.log(`  - MID:         ${machine.merchantId}`);
    console.log(`  - Assigned To: ${retailerName} (${assignedUserId})`);
    console.log(`  - Status:      ${machine.status} (Active: ${machine.isActive})`);

    // 6. Verification Summary
    const finalCompanies = await prisma.inventoryCompany.findMany({
      where: { category: "POS" },
    });
    const finalMachines = await prisma.deviceInventory.findMany({
      where: { category: "POS" },
    });

    console.log("\n=================== FINAL DATABASE STATE ===================");
    console.log(`Total POS Companies: ${finalCompanies.length}`);
    finalCompanies.forEach((c) => console.log(`  • ${c.name}`));

    console.log(`Total POS Machines:  ${finalMachines.length}`);
    finalMachines.forEach((m) =>
      console.log(`  • Serial: ${m.serialNumber} | TID: ${m.terminalId} | MID: ${m.merchantId} | User: ${m.assignedUserId} | Status: ${m.status}`)
    );
    console.log("============================================================\n");
    console.log("[SUCCESS] POS Inventory restoration & cleanup completed!");
  } catch (err) {
    console.error("[ERROR]", err);
    process.exit(1);
  } finally {
    await prisma.$disconnect();
  }
}

main();
