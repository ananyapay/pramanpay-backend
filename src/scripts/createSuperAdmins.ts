import { PrismaClient } from "@prisma/client";
import bcrypt from "bcryptjs";
import { randomUUID } from "crypto";

const prisma = new PrismaClient();

const ADMINS = [
  {
    fullName: "sanjay parmar",
    email: "sanjayparmar@ananyapay.com",
    phone: "9512477886",
    password: "Admin@2101--",
  },
  {
    fullName: "admin",
    email: "satyakumar00sk@gmail.com",
    phone: "9914553240",
    password: "25092001",
  },
];

async function main() {
  console.log("=== Creating / Updating Super Admin Accounts ===");

  for (const admin of ADMINS) {
    const email = admin.email.toLowerCase().trim();
    const passwordHash = await bcrypt.hash(admin.password, 10);

    console.log(`\nProcessing admin: ${admin.fullName} (${email})...`);

    let authUser = await prisma.authUser.findUnique({
      where: { email },
    });

    let userId: string;

    if (authUser) {
      userId = authUser.userId;
      console.log(`AuthUser already exists for ${email}. Updating passwordHash & isActive...`);
      await prisma.authUser.update({
        where: { email },
        data: { passwordHash, isActive: true },
      });
    } else {
      userId = randomUUID();
      console.log(`Creating new AuthUser (${userId}) for ${email}...`);
      authUser = await prisma.authUser.create({
        data: {
          userId,
          email,
          passwordHash,
          isActive: true,
        },
      });
    }

    // Ensure Profile exists and is Super Admin
    const profile = await prisma.profile.findUnique({
      where: { userId },
    });

    if (profile) {
      console.log(`Updating Profile for ${email}...`);
      await prisma.profile.update({
        where: { userId },
        data: {
          fullName: admin.fullName,
          phone: admin.phone,
          status: "active",
          kycStatus: "verified",
          isMasterAdmin: true,
        },
      });
    } else {
      console.log(`Creating Profile for ${email}...`);
      await prisma.profile.create({
        data: {
          userId,
          fullName: admin.fullName,
          phone: admin.phone,
          status: "active",
          kycStatus: "verified",
          isMasterAdmin: true,
        },
      });
    }

    // Ensure UserRole is admin
    const existingRole = await prisma.userRole.findFirst({
      where: { userId },
    });

    if (existingRole) {
      if (existingRole.role !== "admin") {
        console.log(`Updating UserRole to admin for ${email}...`);
        await prisma.userRole.update({
          where: { id: existingRole.id },
          data: { role: "admin" },
        });
      }
    } else {
      console.log(`Creating UserRole as admin for ${email}...`);
      await prisma.userRole.create({
        data: { userId, role: "admin" },
      });
    }

    // Ensure StaffPermissions with all capabilities
    const existingPerm = await prisma.staffPermission.findUnique({
      where: { userId },
    });

    const fullPermissions = {
      // Section Masters
      canManageUsers: true,
      canManageFinance: true,
      canManageCommissions: true,
      canManageServices: true,
      canManageSupport: true,
      canManageInventory: true,
      // Users
      canCreateUsers: true,
      canEditUsers: true,
      canBlockUsers: true,
      canDeleteUsers: true,
      canManageUserServices: true,
      canChangeUserRoles: true,
      canResetUserPasswords: true,
      canViewUserDocs: true,
      // Finance
      canApproveFundRequests: true,
      canRejectFundRequests: true,
      canManageBankAccounts: true,
      canViewTransactions: true,
      canPerformWalletTransfer: true,
      // Services & Support
      canManageGlobalServices: true,
      canManageSettings: true,
      canManageSecurity: true,
      canReplySupportTickets: true,
      canViewReports: true,
      // Inventory
      canManageQrInventory: true,
      canManagePosInventory: true,
      canManageSoundboxInventory: true,
      grantedBy: userId,
    };

    if (existingPerm) {
      console.log(`Updating full StaffPermissions for ${email}...`);
      await prisma.staffPermission.update({
        where: { userId },
        data: fullPermissions,
      });
    } else {
      console.log(`Creating full StaffPermissions for ${email}...`);
      await prisma.staffPermission.create({
        data: {
          userId,
          ...fullPermissions,
        },
      });
    }

    // Ensure Wallet exists
    const existingWallet = await prisma.wallet.findUnique({
      where: { userId },
    });

    if (!existingWallet) {
      console.log(`Creating Wallet for ${email}...`);
      await prisma.wallet.create({
        data: {
          userId,
          balance: 0,
          eWalletBalance: 0,
        },
      });
    }

    console.log(`✓ Super Admin account ready: ${admin.fullName} | ${email} | Phone: ${admin.phone}`);
  }

  // Ensure legacy admin@pramanpay.tech has a distinct password so it never shares 25092001
  const legacyAdmin = await prisma.authUser.findUnique({
    where: { email: "admin@pramanpay.tech" },
  });
  if (legacyAdmin) {
    console.log("\nUpdating legacy admin@pramanpay.tech to distinct credentials...");
    const legacyHash = await bcrypt.hash("PramanPay@Master#2026", 10);
    await prisma.authUser.update({
      where: { email: "admin@pramanpay.tech" },
      data: { passwordHash: legacyHash },
    });
    console.log("✓ Legacy admin@pramanpay.tech password set to: PramanPay@Master#2026");
  }

  console.log("\n=== Super Admin Accounts Setup Complete! ===");
}

main()
  .catch((err) => {
    console.error("Error setting up super admins:", err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
