import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

async function main() {
  const users = await prisma.authUser.findMany({
    select: {
      userId: true,
      email: true,
      isActive: true,
      createdAt: true,
    },
    orderBy: { createdAt: "desc" },
  });

  console.log(`TOTAL AUTH USERS IN DATABASE: ${users.length}`);
  users.forEach((u) => {
    console.log(` - ${u.email} (ID: ${u.userId})`);
  });

  const txnCount = await prisma.transaction.count();
  console.log(`TOTAL TRANSACTIONS: ${txnCount}`);

  const walletTxns = await prisma.walletTransaction.count();
  console.log(`TOTAL WALLET TRANSACTIONS: ${walletTxns}`);

  const profiles = await prisma.profile.count();
  console.log(`TOTAL PROFILES: ${profiles}`);
}

main()
  .catch(console.error)
  .finally(() => prisma.$disconnect());

