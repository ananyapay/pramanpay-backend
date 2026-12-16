import { prisma } from "../lib/prisma";
import { verifyUpstreamHoldReleaseEligibility } from "./settlementVerificationService";

declare const fetch: any;
declare const process: any;

function getValidUpstreamUrl(): string {
  let url = (
    process.env.PAYOUT_UPSTREAM_URL ||
    process.env.ABHEEPAY_BASE_URL ||
    process.env.ABHEEPAY_API_URL ||
    process.env.ABHEEPAY_URL ||
    process.env.PAYOUT_BASE_URL ||
    "https://api.abheepay.com"
  ).trim();

  if (!url || url.includes("<") || url.includes(">") || url.includes("your-payout-provider")) {
    url = "https://api.abheepay.com";
  }
  return url.replace(/\/api\/client\/payout\/?$/, "").replace(/\/api\/?$/, "").replace(/\/$/, "");
}

function getUpstreamHeaders(): Record<string, string> {
  const clientId = (process.env.PAYOUT_CLIENT_ID || process.env.ABHEEPAY_CLIENT_ID || process.env.CLIENT_ID || "").trim();
  const clientSecret = (
    process.env.PAYOUT_CLIENT_PASSWORD ||
    process.env.PAYOUT_CLIENT_SECRET ||
    process.env.PAYOUT_ENCRYPTION_KEY ||
    process.env.ABHEEPAY_CLIENT_SECRET ||
    process.env.ABHEEPAY_CLIENT_PASSWORD ||
    process.env.ABHEEPAY_SECRET_KEY ||
    ""
  ).trim();
  const apiKey = (process.env.PAYOUT_API_KEY || process.env.ABHEEPAY_API_KEY || process.env.ABHEEPAY_TOKEN || "").trim();

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (clientId) headers["x-client-id"] = clientId;
  if (clientSecret) headers["x-client-password"] = clientSecret;
  if (apiKey) {
    headers["Authorization"] = apiKey.startsWith("Bearer ") ? apiKey : `Bearer ${apiKey}`;
    headers["x-api-key"] = apiKey;
  }
  return headers;
}

let isCronRunning = false;

export async function syncPendingPayoutTransactionsOnce(): Promise<{ checked: number; updated: number }> {
  if (isCronRunning) return { checked: 0, updated: 0 };
  isCronRunning = true;

  let checked = 0;
  let updated = 0;

  try {
    // Find all pending payout transactions in the last 48 hours
    const sinceDate = new Date(Date.now() - 48 * 60 * 60 * 1000);
    const pendingTxns = await prisma.transaction.findMany({
      where: {
        serviceType: "payout",
        status: { in: ["pending", "PENDING", "processing", "PROCESSING"] },
        createdAt: { gte: sinceDate },
      },
      orderBy: { createdAt: "desc" },
      take: 25, // limit to 25 per cycle to prevent rate-limits
    });

    checked = pendingTxns.length;
    if (checked === 0) {
      isCronRunning = false;
      return { checked: 0, updated: 0 };
    }

    const upstreamUrl = getValidUpstreamUrl();
    const headers = getUpstreamHeaders();

    for (const txn of pendingTxns) {
      const clientRef = txn.clientRefId || txn.refId;
      if (!clientRef) continue;

      try {
        const fetchUrl = `${upstreamUrl}/api/client/payout/status/${encodeURIComponent(clientRef)}`;
        const res = await fetch(fetchUrl, { headers });

        if (res.ok) {
          const json: any = await res.json();
          const rawStatus = String(json.status || json.data?.status || "").toUpperCase();

          const isSuccess = rawStatus === "SUCCESS" || rawStatus === "SETTLED" || rawStatus === "COMPLETED";
          const isFailed = rawStatus === "FAILED" || rawStatus === "REJECTED" || rawStatus === "FAILURE";

          if (isSuccess) {
            await prisma.transaction.update({
              where: { id: txn.id },
              data: {
                status: "completed",
                refId: json.txnId || json.refId || json.data?.txnId || txn.refId,
              },
            });
            updated++;
            console.log(`[Payout Auto-Cron] Ref ${clientRef} -> SUCCESS. Database updated.`);
          } else if (isFailed) {
            // Update transaction to failed and auto-refund wallet
            await prisma.transaction.update({
              where: { id: txn.id },
              data: {
                status: "failed",
                refId: json.txnId || json.refId || json.data?.txnId || txn.refId,
              },
            });
            updated++;

            // Refund wallet if amount present (protected against double refund)
            if (txn.userId && txn.amount) {
              const alreadyRefunded = await prisma.walletTransaction.findFirst({
                where: {
                  toUserId: txn.userId,
                  type: "payout_refund",
                  reference: { in: [clientRef, txn.refId, `REFUND_${clientRef}`, `REFUND_${txn.refId}`].filter(Boolean) as string[] },
                },
              });

              if (!alreadyRefunded) {
                const userWallet = await prisma.wallet.findUnique({ where: { userId: txn.userId } });
                if (userWallet) {
                  const refundAmount = Number(txn.amount);
                  const newBalance = Number(userWallet.balance) + refundAmount;

                  await prisma.$transaction([
                    prisma.wallet.update({
                      where: { userId: txn.userId },
                      data: { balance: newBalance },
                    }),
                  prisma.walletTransaction.create({
                    data: {
                      toUserId: txn.userId,
                      amount: refundAmount,
                      type: "payout_refund",
                      description: `Refund for rejected payout transfer ${clientRef}`,
                      toBalanceAfter: newBalance,
                      createdBy: txn.userId,
                      reference: clientRef,
                    },
                  }),
                  prisma.notification.create({
                    data: {
                      userId: txn.userId,
                      title: "Payout Transfer Refunded",
                      message: `Payout ${clientRef} was rejected by upstream gateway. ₹${refundAmount} has been refunded to your wallet.`,
                      type: "transaction",
                    },
                  }),
                ]);
                console.log(`[Payout Auto-Cron] Ref ${clientRef} -> FAILED. Refunded ₹${refundAmount} to user ${txn.userId}.`);
              }
            }
          }
        }
      }
    } catch (err: any) {
      console.warn(`[Payout Auto-Cron] Error checking ref ${clientRef}:`, err.message);
    }
  }
  } catch (globalErr: any) {
    console.error("[Payout Auto-Cron Global Error]:", globalErr.message);
  } finally {
    isCronRunning = false;
  }

  return { checked, updated };
}

function getValidPgUpstreamUrl(): string {
  let url = (
    process.env.PG_UPSTREAM_URL ||
    process.env.PG_BASE_URL ||
    process.env.ABHEEPAY_BASE_URL ||
    process.env.ABHEEPAY_API_URL ||
    process.env.PAYOUT_BASE_URL ||
    "https://api.abheepay.com"
  ).trim();

  if (!url || url.includes("<") || url.includes(">") || url.includes("your-payout-provider")) {
    url = "https://api.abheepay.com";
  }
  return url.replace(/\/api\/client\/pg\/?$/, "").replace(/\/api\/?$/, "").replace(/\/$/, "");
}

function getPgUpstreamHeaders(): Record<string, string> {
  const clientId = (
    process.env.PG_CLIENT_ID ||
    process.env.ABHEEPAY_CLIENT_ID ||
    process.env.PAYOUT_CLIENT_ID ||
    process.env.CLIENT_ID ||
    ""
  ).trim();

  const clientSecret = (
    process.env.PG_CLIENT_SECRET ||
    process.env.ABHEEPAY_CLIENT_SECRET ||
    process.env.PAYOUT_CLIENT_PASSWORD ||
    process.env.PAYOUT_CLIENT_SECRET ||
    process.env.CLIENT_SECRET ||
    ""
  ).trim();

  const apiKey = (
    process.env.PG_API_KEY ||
    process.env.ABHEEPAY_API_KEY ||
    process.env.PAYOUT_API_KEY ||
    ""
  ).trim();

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };

  if (clientId) headers["x-client-id"] = clientId;
  if (clientSecret) {
    headers["x-client-password"] = clientSecret;
    headers["x-client-secret"] = clientSecret;
  }
  if (apiKey) {
    headers["Authorization"] = apiKey.startsWith("Bearer ") ? apiKey : `Bearer ${apiKey}`;
    headers["x-api-key"] = apiKey;
  }
  return headers;
}

let isPgCronRunning = false;

/**
 * One-time & Startup cleanup:
 * Mark all PG transactions created on or before 14-Nov-2026 23:59:59 IST as "failed".
 */
export async function cleanupLegacyPendingTransactions(): Promise<number> {
  try {
    const cutoffDate14th = new Date("2026-11-14T18:29:59.999Z"); // 23:59:59.999 IST on 14-Nov-2026
    const res = await prisma.transaction.updateMany({
      where: {
        serviceType: "pg",
        status: { in: ["pending", "PENDING", "initiated", "INITIATED", "processing", "PROCESSING"] },
        createdAt: { lte: cutoffDate14th },
      },
      data: {
        status: "failed",
      },
    });

    if (res.count > 0) {
      console.log(`🧹 [PG Auto-Cleanup] Marked ${res.count} legacy pending transactions (<= 14-Nov-2026) as FAILED.`);
    }
    return res.count;
  } catch (err: any) {
    console.error("[PG Auto-Cleanup Error]:", err.message);
    return 0;
  }
}

export async function syncPendingPgTransactionsOnce(): Promise<{ checked: number; updated: number }> {
  if (isPgCronRunning) return { checked: 0, updated: 0 };
  isPgCronRunning = true;

  let checked = 0;
  let updated = 0;

  try {
    const now = new Date();
    // Convert to IST (UTC + 5:30)
    const istTime = new Date(now.getTime() + (330 * 60 * 1000));
    const istHours = istTime.getUTCHours();
    const todayDateStr = istTime.toISOString().slice(0, 10);
    const [year, month, day] = todayDateStr.split("-").map(Number);
    const todayStartIstInUtc = new Date(Date.UTC(year, month - 1, day, 0, 0, 0) - (330 * 60 * 1000));
    const is12PmOrLater = istHours >= 12;

    // Scan pending transactions up to 7 days back
    const sinceDate = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    const pendingTxns = await prisma.transaction.findMany({
      where: {
        serviceType: "pg",
        status: { in: ["pending", "PENDING", "initiated", "INITIATED", "processing", "PROCESSING"] },
        createdAt: { gte: sinceDate },
      },
      orderBy: { createdAt: "desc" },
      take: 40,
    });

    checked = pendingTxns.length;
    if (checked === 0) {
      isPgCronRunning = false;
      return { checked: 0, updated: 0 };
    }

    const upstreamUrl = getValidPgUpstreamUrl();
    const headers = getPgUpstreamHeaders();
    const hasCredentials = Boolean(
      headers["x-client-id"] && (headers["x-client-password"] || headers["x-client-secret"])
    );

    for (const txn of pendingTxns) {
      const clientRef = txn.clientRefId || txn.refId;
      if (!clientRef) continue;

      const txnAgeMs = now.getTime() - new Date(txn.createdAt).getTime();
      const ageMinutes = txnAgeMs / (60 * 1000);
      const isPreviousDayTxn = new Date(txn.createdAt).getTime() < todayStartIstInUtc.getTime();

      let upstreamData: any = null;
      let upstreamNotFound = false;
      let rawStatus = "";

      if (hasCredentials) {
        try {
          const fetchUrl = `${upstreamUrl}/api/client/pg/status/${encodeURIComponent(clientRef)}`;
          const res = await fetch(fetchUrl, { headers });

          if (res.ok) {
            const json: any = await res.json().catch(() => null);
            if (json && json.success !== false) {
              upstreamData = json?.data || json;
              rawStatus = String(upstreamData?.status || "").toUpperCase();
            } else {
              upstreamNotFound = true;
            }
          } else if (res.status === 404 || res.status === 400) {
            upstreamNotFound = true;
          }
        } catch (fetchErr: any) {
          console.warn(`[PG Auto-Cron] Fetch exception for ref ${clientRef}:`, fetchErr.message);
        }
      }

      const isSuccess =
        rawStatus === "SUCCESS" ||
        rawStatus === "SETTLED" ||
        rawStatus === "COMPLETED" ||
        rawStatus === "PAID";

      const isExplicitPending =
        rawStatus === "PENDING" ||
        rawStatus === "INITIATED" ||
        rawStatus === "PROCESSING" ||
        rawStatus === "IN_PROGRESS" ||
        rawStatus === "AWAITING_PAYMENT";

      const isExplicitFailed =
        rawStatus === "FAILED" ||
        rawStatus === "FAILURE" ||
        rawStatus === "REJECTED" ||
        rawStatus === "CANCELLED" ||
        rawStatus === "CANCELED" ||
        rawStatus === "EXPIRED" ||
        rawStatus === "TIMEOUT" ||
        rawStatus === "TIMED_OUT" ||
        rawStatus === "DECLINED" ||
        rawStatus === "USER_DROPPED" ||
        rawStatus === "ABORTED" ||
        rawStatus === "ERROR" ||
        rawStatus === "NOT_FOUND";

      // 1. If upstream confirmed SUCCESS -> settle / complete
      if (isSuccess) {
        const orderId = upstreamData?.orderId || upstreamData?.order_id || upstreamData?.txnId || txn.refId;
        const credited = Number(txn.amount);

        const currentTxn = await prisma.transaction.findUnique({ where: { id: txn.id } });
        if (currentTxn && currentTxn.status !== "completed" && currentTxn.status !== "success") {
          await prisma.transaction.update({
            where: { id: txn.id },
            data: {
              status: "completed",
              refId: orderId,
            },
          });
          updated++;

          // Credit merchant wallet (protected against duplicate credit)
          if (txn.userId && credited > 0) {
            const alreadyCredited = await prisma.walletTransaction.findFirst({
              where: {
                toUserId: txn.userId,
                type: { in: ["pg_payin_collection", "pg_payin_t1_hold"] },
                reference: { in: [clientRef, orderId, txn.clientRefId, txn.refId].filter(Boolean) as string[] },
              },
            });

            if (!alreadyCredited) {
              const userWallet = await prisma.wallet.findUnique({ where: { userId: txn.userId } });
              if (userWallet) {
                let userSettlementType: "T0" | "T1" = "T0";
                try {
                  const uSet = await prisma.userSettlementSetting.findUnique({
                    where: { userId: txn.userId },
                  });
                  if (uSet?.settlementType?.toUpperCase() === "T1") {
                    userSettlementType = "T1";
                  }
                } catch (_) {}

                if (userSettlementType === "T1") {
                  const newT1 = Number(userWallet.t1Balance || 0) + credited;
                  await prisma.$transaction([
                    prisma.wallet.update({
                      where: { userId: txn.userId },
                      data: { t1Balance: newT1 },
                    }),
                    prisma.walletTransaction.create({
                      data: {
                        toUserId: txn.userId,
                        amount: credited,
                        type: "pg_payin_t1_hold",
                        description: `PG Pay-in Collection (T+1 Settlement Pending) for Order ${orderId} (Net: ₹${credited}) - Auto-releases next day at 11:30 AM`,
                        toBalanceAfter: Number(userWallet.balance),
                        createdBy: txn.userId,
                        reference: clientRef,
                      },
                    }),
                    prisma.settlementHold.create({
                      data: {
                        userId: txn.userId,
                        amount: credited,
                        reason: `PG T+1 Payin Hold for Order ${orderId}`,
                        status: "active",
                        placedBy: txn.userId,
                      },
                    }),
                    prisma.notification.create({
                      data: {
                        userId: txn.userId,
                        title: "PG Payment Received (T+1 Settlement) ⏳",
                        message: `Payment of ₹${credited} for reference ${clientRef} placed in T+1 pending balance. Auto-releases next day at 11:30 AM.`,
                        type: "transaction",
                      },
                    }),
                  ]);
                  console.log(`[PG Auto-Cron] Ref ${clientRef} -> SUCCESS. Held ₹${credited} in T+1 balance.`);
                } else {
                  const newBalance = Number(userWallet.balance) + credited;
                  await prisma.$transaction([
                    prisma.wallet.update({
                      where: { userId: txn.userId },
                      data: { balance: newBalance },
                    }),
                    prisma.walletTransaction.create({
                      data: {
                        toUserId: txn.userId,
                        amount: credited,
                        type: "pg_payin_collection",
                        description: `PG Pay-in Collection credit (T+0 Instant) for Order ${orderId} (Net: ₹${credited})`,
                        toBalanceAfter: newBalance,
                        createdBy: txn.userId,
                        reference: clientRef,
                      },
                    }),
                    prisma.notification.create({
                      data: {
                        userId: txn.userId,
                        title: "Payment Received via PG 🎉",
                        message: `Payment of ₹${credited} for reference ${clientRef} was successful.`,
                        type: "transaction",
                      },
                    }),
                  ]);
                  console.log(`[PG Auto-Cron] Ref ${clientRef} -> SUCCESS. Credited ₹${credited} to user.`);
                }
              }
            }
          }
        }
      }
      // 2. Upstream explicitly failed
      else if (isExplicitFailed) {
        await prisma.transaction.update({
          where: { id: txn.id },
          data: { status: "failed" },
        });
        updated++;
        console.log(`[PG Auto-Cron] Ref ${clientRef} -> FAILED (Upstream reported ${rawStatus}).`);
      }
      // 3. Upstream 404 / not found on switch (and txn is older than 5 minutes)
      else if (upstreamNotFound && ageMinutes >= 5) {
        await prisma.transaction.update({
          where: { id: txn.id },
          data: { status: "failed" },
        });
        updated++;
        console.log(`[PG Auto-Cron] Ref ${clientRef} -> FAILED (Not found on upstream switch, age: ${Math.round(ageMinutes)}m).`);
      }
      // 4. PREVIOUS DAY AUTO-FAIL RULE AT 12:00 PM:
      // If transaction was created on previous day or earlier (< 00:00:00 IST today),
      // and it is 12:00 PM noon or later, and upstream has NOT confirmed success AND is not explicitly pending:
      else if (isPreviousDayTxn && is12PmOrLater && !isExplicitPending) {
        await prisma.transaction.update({
          where: { id: txn.id },
          data: { status: "failed" },
        });
        updated++;
        console.log(`[PG Auto-Cron] Ref ${clientRef} -> FAILED (Previous day transaction past 12:00 PM without upstream success).`);
      }
      // 5. Hard timeout for any pending transaction older than 36 hours that never succeeded:
      else if (ageMinutes >= 36 * 60) {
        await prisma.transaction.update({
          where: { id: txn.id },
          data: { status: "failed" },
        });
        updated++;
        console.log(`[PG Auto-Cron] Ref ${clientRef} -> FAILED (Hard 36hr timeout reached).`);
      }
    }
  } catch (globalErr: any) {
    console.error("[PG Auto-Cron Global Error]:", globalErr.message);
  } finally {
    isPgCronRunning = false;
  }

  return { checked, updated };
}


let lastT1CheckTimestamp = 0;

/**
 * Daily 11:30 AM Auto-Settlement for T+1 Balance
 * Checks IST time (UTC + 5:30). If 11:30 AM or later,
 * transfers all accumulated mature t1Balance to merchant main wallet.
 */
export async function checkAndReleaseT1DailySettlement(force: boolean = false): Promise<number> {
  try {
    const now = new Date();
    // Convert to IST (UTC + 5:30 = 330 minutes)
    const istTime = new Date(now.getTime() + (330 * 60 * 1000));
    const istHours = istTime.getUTCHours();
    const istMinutes = istTime.getUTCMinutes();
    const todayDateStr = istTime.toISOString().slice(0, 10);

    // Check if current IST time is 11:30 AM or later
    const is1130OrLater = (istHours === 11 && istMinutes >= 30) || (istHours >= 12);
    if (!force && !is1130OrLater) {
      return 0;
    }

    // Cooldown check (run at most every 30 seconds unless forced)
    const nowMs = Date.now();
    if (!force && nowMs - lastT1CheckTimestamp < 30000) {
      return 0;
    }
    lastT1CheckTimestamp = nowMs;

    // Calculate 00:00:00 IST of today in UTC:
    const [year, month, day] = todayDateStr.split("-").map(Number);
    const todayStartIstInUtc = new Date(Date.UTC(year, month - 1, day, 0, 0, 0) - (330 * 60 * 1000));

    // STRICT T+1 RULE: ONLY holds created on PREVIOUS DAY or earlier (< 00:00:00 IST today) are eligible!
    // Holds created today MUST remain on hold until tomorrow (T+1). Under NO circumstance can same-day holds settle!
    // STRICT RULE: Admin Manual Wallet Holds (ADMIN_WALLET_HOLD) must NEVER be auto-settled! Only Admin can release them.
    const holdWhere: any = {
      status: "active",
      createdAt: { lt: todayStartIstInUtc },
      NOT: [
        { reason: { startsWith: "ADMIN_WALLET_HOLD" } },
        { reason: { startsWith: "ADMIN_HOLD" } },
        { reason: { contains: "Admin Hold" } },
      ],
    };

    const matureHolds = await prisma.settlementHold.findMany({
      where: holdWhere,
      orderBy: { createdAt: "asc" },
    });

    // Also check same-day POS holds for users who have T0 enabled:
    // if upstream confirms settlement, auto-release them immediately.
    const sameDayPosHolds = await prisma.settlementHold.findMany({
      where: {
        status: "active",
        createdAt: { gte: todayStartIstInUtc },
        reason: { startsWith: "POS T+1 Settlement Hold for Txn " },
      },
      orderBy: { createdAt: "asc" },
    });

    if (sameDayPosHolds.length > 0) {
      const t0UserIds = Array.from(new Set(sameDayPosHolds.map((h) => h.userId)));
      const t0Settings = await prisma.userSettlementSetting.findMany({
        where: { userId: { in: t0UserIds }, isT0Enabled: true, NOT: { settlementType: "T1" } },
        select: { userId: true },
      });
      const t0EnabledSet = new Set(t0Settings.map((s) => s.userId));
      for (const h of sameDayPosHolds) {
        if (t0EnabledSet.has(h.userId)) {
          matureHolds.push(h);
        }
      }
    }

    if (matureHolds.length === 0) {
      console.log(`⏰ [T1 Settlement Cron]: No mature previous-day T+1 holds found for ${todayDateStr} (Today's new holds stay active for tomorrow).`);
      return 0;
    }

    console.log(`⏰ [T1 Settlement Cron]: Found ${matureHolds.length} mature T+1 hold(s) (created before ${todayDateStr} 00:00 IST) to verify and settle...`);

    // Verify upstream status before releasing
    const eligibleHolds: typeof matureHolds = [];
    for (const h of matureHolds) {
      try {
        const verification = await verifyUpstreamHoldReleaseEligibility(h);
        if (verification.canRelease) {
          eligibleHolds.push(h);
        } else {
          console.log(
            `🔒 [Strict Upstream Verification Blocked]: Hold ${h.id} (${h.reason}) cannot be auto-released. Upstream status: ${verification.upstreamStatus} (${verification.reason}). Remaining in Active Settlement Holds.`
          );
        }
      } catch (err: any) {
        console.error(`🔒 [Strict Verification Error]: Hold ${h.id} verification threw error:`, err.message || err);
      }
    }

    if (eligibleHolds.length === 0) {
      console.log(`⏰ [T1 Settlement Cron]: ${matureHolds.length} mature hold(s) checked, but pending upstream confirmation.`);
      return 0;
    }

    // Group eligible holds by user
    const holdsByUser = new Map<string, typeof eligibleHolds>();
    for (const h of eligibleHolds) {
      const list = holdsByUser.get(h.userId) || [];
      list.push(h);
      holdsByUser.set(h.userId, list);
    }

    let releasedCount = 0;
    for (const [mUserId, userHolds] of holdsByUser.entries()) {
      const holdIds = userHolds.map((h) => h.id);

      // Re-verify that all holds are strictly active right now to prevent race conditions & double credits (Strictly exclude Admin Manual Holds)
      const activeUserHolds = await prisma.settlementHold.findMany({
        where: {
          id: { in: holdIds },
          status: "active",
          createdAt: { lt: todayStartIstInUtc },
          NOT: [
            { reason: { startsWith: "ADMIN_WALLET_HOLD" } },
            { reason: { startsWith: "ADMIN_HOLD" } },
            { reason: { contains: "Admin Hold" } },
          ],
        },
      });
      if (activeUserHolds.length === 0) continue;

      const validHoldIds = activeUserHolds.map((h) => h.id);
      const releaseAmt = activeUserHolds.reduce((acc, h) => acc + Number(h.amount), 0);
      if (releaseAmt <= 0) continue;

      const w = await prisma.wallet.findUnique({ where: { userId: mUserId } });
      if (!w) continue;

      const curT1 = Number(w.t1Balance || 0);
      const newT1 = Math.max(0, curT1 - releaseAmt);
      const newMainBalance = Number(w.balance) + releaseAmt;

      await prisma.$transaction([
        prisma.wallet.update({
          where: { userId: mUserId },
          data: {
            t1Balance: newT1,
            balance: newMainBalance,
          },
        }),
        prisma.walletTransaction.create({
          data: {
            toUserId: mUserId,
            amount: releaseAmt,
            type: "t1_auto_settlement",
            description: `T+1 Daily Auto-Settlement credited to Main Wallet (${validHoldIds.length} transaction holds settled from yesterday)`,
            toBalanceAfter: newMainBalance,
            createdBy: mUserId,
            reference: `T1_SETTLE_${todayDateStr}_${mUserId.slice(0, 8)}`,
          },
        }),
        prisma.settlementHold.updateMany({
          where: { id: { in: validHoldIds }, status: "active" },
          data: { status: "released", releasedAt: new Date() },
        }),
        prisma.notification.create({
          data: {
            userId: mUserId,
            title: "T+1 Settlement Released 🎉",
            message: `₹${releaseAmt.toLocaleString("en-IN", { minimumFractionDigits: 2 })} has been transferred from your T+1 balance to your Main Wallet.`,
            type: "transaction",
          },
        }),
      ]);

      // Also mark matching posTransactions and pg transactions as SETTLED
      for (const h of userHolds) {
        const txnMatch = String(h.reason || "").match(/Txn\s+([A-Za-z0-9_-]+)/i);
        if (txnMatch?.[1]) {
          await prisma.posTransaction
            .updateMany({
              where: { txnId: txnMatch[1] },
              data: { settlementStatus: "SETTLED" },
            })
            .catch(() => {});
        }

        const pgMatch = String(h.reason || "").match(/Order\s+([A-Za-z0-9_-]+)/i);
        if (pgMatch?.[1]) {
          const pgRef = pgMatch[1].trim();
          const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(pgRef);
          const orList: any[] = [
            { clientRefId: pgRef },
            { refId: pgRef },
          ];
          if (isUuid) {
            orList.push({ id: pgRef });
          }
          await prisma.transaction
            .updateMany({
              where: { OR: orList },
              data: { status: "success" },
            })
            .catch(() => {});
        }
      }

      releasedCount++;
      console.log(`[T1 Auto-Settlement]: Released ₹${releaseAmt} to merchant ${mUserId}`);
    }

    console.log(`⏰ [T1 Settlement Cron]: Daily auto-settlement completed. ${releasedCount} merchant(s) settled.`);
    return releasedCount;
  } catch (err: any) {
    console.error("[T1 Auto-Settlement Error]:", err.message);
    return 0;
  }
}

let cronInterval: any = null;

export function startPayoutCron(): void {
  if (cronInterval) return;

  console.log("⏱️ [Background Cron] Payout & PG status reconciler initiated (Interval: 12 seconds).");
  
  // Run once immediately on startup after 3 seconds
  setTimeout(() => {
    cleanupLegacyPendingTransactions().catch(() => {});
    syncPendingPayoutTransactionsOnce().catch(() => {});
    syncPendingPgTransactionsOnce().catch(() => {});
    checkAndReleaseT1DailySettlement().catch(() => {});
  }, 3000);

  // Then recurring every 12 seconds
  cronInterval = setInterval(() => {
    syncPendingPayoutTransactionsOnce().catch(() => {});
    syncPendingPgTransactionsOnce().catch(() => {});
    checkAndReleaseT1DailySettlement().catch(() => {});
  }, 12000);
}

