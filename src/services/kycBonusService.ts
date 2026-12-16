import { PrismaClient, Prisma } from "@prisma/client";
import { prisma } from "../index";

/**
 * Grants the ₹100 KYC verification credit to a new user upon account creation
 */
export async function grantNewUserKycBonus(
  userId: string,
  tx?: Prisma.TransactionClient
) {
  const db = tx || prisma;
  try {
    // Check if bonus already given
    const existingBonus = await db.walletTransaction.findFirst({
      where: {
        toUserId: userId,
        type: "kyc_incentive_credit",
      },
    });
    if (existingBonus) return;

    // Ensure wallet exists and add 100
    const wallet = await db.wallet.findUnique({ where: { userId } });
    const currentBalance = Number(wallet?.balance || 0);
    const newBal = Math.round((currentBalance + 100) * 100) / 100;

    if (wallet) {
      await db.wallet.update({
        where: { userId },
        data: { balance: newBal },
      });
    } else {
      await db.wallet.create({
        data: { userId, balance: 100, eWalletBalance: 0 },
      });
    }

    await db.walletTransaction.create({
      data: {
        toUserId: userId,
        amount: 100,
        type: "kyc_incentive_credit",
        description: "₹100 credited for KYC verification",
        toBalanceAfter: newBal,
        createdBy: userId,
        reference: `KYC_CREDIT_${Date.now()}_${userId.slice(0, 6)}`,
      },
    });

    await db.notification.create({
      data: {
        userId,
        title: "KYC Amount Credited (₹100) 🎁",
        message: "₹100 credited for KYC verification. You can use this amount immediately.",
        type: "kyc_bonus",
      },
    });

    console.log(`[KYC Bonus Grant]: ₹100 credited to user ${userId} for KYC verification.`);
  } catch (err: any) {
    console.error(`[KYC Bonus Grant Error for ${userId}]:`, err.message);
  }
}

/**
 * Checks if user received the ₹100 KYC bonus and wallet balance is >= 500.
 * If so, auto-debits ₹100 with notification "KYC amount given by admin is debited".
 */
export async function checkAndRecoverKycBonus(
  userId: string,
  tx?: Prisma.TransactionClient
): Promise<boolean> {
  const db = tx || prisma;
  try {
    // 1. Check if user received KYC bonus
    const bonusCredit = await db.walletTransaction.findFirst({
      where: {
        toUserId: userId,
        type: "kyc_incentive_credit",
      },
    });
    if (!bonusCredit) return false;

    // 2. Check if already recovered
    const alreadyRecovered = await db.walletTransaction.findFirst({
      where: {
        OR: [
          { fromUserId: userId, type: "kyc_incentive_recovery" },
          { toUserId: userId, type: "kyc_incentive_recovery" },
          { fromUserId: userId, description: { contains: "KYC amount given by admin is debited" } },
        ],
      },
    });
    if (alreadyRecovered) return false;

    // 3. Check wallet balance
    const wallet = await db.wallet.findUnique({ where: { userId } });
    if (!wallet) return false;

    const currentBal = Number(wallet.balance || 0);
    if (currentBal >= 500) {
      const newBal = Math.round((currentBal - 100) * 100) / 100;
      await db.wallet.update({
        where: { userId },
        data: { balance: newBal },
      });

      await db.walletTransaction.create({
        data: {
          fromUserId: userId,
          toUserId: userId,
          amount: 100,
          type: "kyc_incentive_recovery",
          description: "KYC amount given by admin is debited",
          fromBalanceAfter: newBal,
          toBalanceAfter: newBal,
          createdBy: userId,
          reference: `KYC_RECOVERY_${Date.now()}_${userId.slice(0, 6)}`,
        },
      });

      await db.notification.create({
        data: {
          userId,
          title: "KYC Amount Debited (₹100) ℹ️",
          message: "KYC amount given by admin is debited",
          type: "kyc_recovery",
        },
      });

      console.log(`[KYC Bonus Recovery]: Successfully recovered ₹100 from user ${userId}. New balance: ₹${newBal}`);
      return true;
    }
  } catch (err: any) {
    console.error(`[KYC Bonus Recovery Error for ${userId}]:`, err.message);
  }
  return false;
}
