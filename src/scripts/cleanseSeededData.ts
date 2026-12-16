import "dotenv/config";
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

async function main() {
  console.log("🧹 [PramanPay] Starting Database Cleanse - Removing all seeded & mock data...");

  // 1. Identify all mock / test user emails
  const mockUsers = await prisma.authUser.findMany({
    where: {
      OR: [
        { email: { endsWith: "@test.com" } },
        { email: { endsWith: "@example.com" } },
        { email: { startsWith: "retailer_new_" } },
        { email: { startsWith: "super_distributor_new_" } },
        { email: { startsWith: "distributor_new_" } },
        { email: { startsWith: "master_distributor_new_" } },
        { email: { startsWith: "mock_" } },
        { email: { startsWith: "dummy_" } },
        { email: { startsWith: "sd_delhi@" } },
        { email: { startsWith: "md_noida@" } },
        { email: { startsWith: "dist_connaught@" } },
        { email: { startsWith: "ret_chandni@" } },
        { email: { startsWith: "ret_karolbagh@" } },
      ],
      NOT: {
        email: "admin@pramanpay.tech",
      },
    },
    select: { userId: true, email: true },
  });

  const mockUserIds = mockUsers.map((u) => u.userId);
  console.log(`🔍 Found ${mockUserIds.length} seeded / mock user accounts to remove.`);

  if (mockUserIds.length > 0) {
    // 2. Delete all related records for mock users in proper dependency order
    console.log("🗑️ Deleting mock commission logs...");
    await prisma.commissionLog.deleteMany({
      where: { userId: { in: mockUserIds } },
    });

    console.log("🗑️ Deleting mock wallet transactions...");
    await prisma.walletTransaction.deleteMany({
      where: {
        OR: [
          { fromUserId: { in: mockUserIds } },
          { toUserId: { in: mockUserIds } },
          { createdBy: { in: mockUserIds } },
        ],
      },
    });

    console.log("🗑️ Deleting mock transactions...");
    await prisma.transaction.deleteMany({
      where: {
        OR: [
          { userId: { in: mockUserIds } },
          { refId: { startsWith: "SIM_" } },
          { refId: { startsWith: "MOCK_" } },
          { clientRefId: { startsWith: "MOCK_" } },
        ],
      },
    });

    console.log("🗑️ Deleting mock fund requests...");
    await prisma.fundRequest.deleteMany({
      where: {
        OR: [
          { userId: { in: mockUserIds } },
          { approvedBy: { in: mockUserIds } },
        ],
      },
    });

    console.log("🗑️ Deleting mock KYC documents & overrides...");
    await prisma.kycDocument.deleteMany({
      where: { userId: { in: mockUserIds } },
    });
    await prisma.userServiceOverride.deleteMany({
      where: { userId: { in: mockUserIds } },
    });
    await prisma.userCommissionOverride.deleteMany({
      where: { userId: { in: mockUserIds } },
    });
    await prisma.notification.deleteMany({
      where: { userId: { in: mockUserIds } },
    });

    console.log("🗑️ Deleting mock user limits & audit logs...");
    await prisma.userLimit.deleteMany({
      where: { userId: { in: mockUserIds } },
    });
    await prisma.limitAuditLog.deleteMany({
      where: { targetUserId: { in: mockUserIds } },
    });

    console.log("🗑️ Deleting mock wallets & roles...");
    await prisma.wallet.deleteMany({
      where: { userId: { in: mockUserIds } },
    });
    await prisma.userRole.deleteMany({
      where: { userId: { in: mockUserIds } },
    });

    console.log("🗑️ Deleting mock profiles & auth accounts...");
    // Clear parentId references on profiles to prevent foreign key errors
    await prisma.profile.updateMany({
      where: { userId: { in: mockUserIds } },
      data: { parentId: null },
    });
    await prisma.profile.deleteMany({
      where: { userId: { in: mockUserIds } },
    });
    await prisma.authUser.deleteMany({
      where: { userId: { in: mockUserIds } },
    });
  }

  // 3. Clean any lingering standalone test transactions with SIM_ or MOCK_
  const lingeringTxns = await prisma.transaction.deleteMany({
    where: {
      OR: [
        { refId: { startsWith: "SIM_" } },
        { refId: { startsWith: "MOCK_" } },
        { clientRefId: { startsWith: "MOCK_" } },
      ],
    },
  });

  // 4. Verify Remaining Live Counts
  const [remainingUsers, remainingTxns, remainingWallets] = await Promise.all([
    prisma.authUser.findMany({ select: { email: true } }),
    prisma.transaction.count(),
    prisma.wallet.count(),
  ]);

  console.log("\n=======================================================");
  console.log("✅ DATABASE CLEANSE COMPLETE - LIVE DATA READY");
  console.log("=======================================================");
  console.log(`Active Genuine Accounts (${remainingUsers.length}):`);
  remainingUsers.forEach((u) => console.log(`  - ${u.email}`));
  console.log(`Total Genuine Transactions: ${remainingTxns}`);
  console.log(`Total Active Wallets: ${remainingWallets}`);
  console.log("=======================================================\n");
}

main()
  .catch((e) => {
    console.error("❌ Cleanse failed:", e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());

