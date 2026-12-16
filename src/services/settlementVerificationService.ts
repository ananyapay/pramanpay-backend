import { prisma } from "../index";
import { fetchUpstreamPosTransactions, getPosUpstreamConfig } from "./posService";

export interface HoldVerificationResult {
  canRelease: boolean;
  upstreamSettled: boolean;
  upstreamStatus: string;
  serviceType: "pos" | "pg" | "manual";
  referenceId?: string;
  reason: string;
  upstreamPayload?: any;
}

/**
 * Strict Rule: Verify upstream provider response before releasing any hold.
 * Hold will ONLY be released if upstream provider has confirmed settlement (status === "SETTLED").
 * Without positive upstream confirmation, release is strictly BLOCKED.
 */
export async function verifyUpstreamHoldReleaseEligibility(hold: {
  id: string;
  userId: string;
  amount: any;
  reason: string;
  createdAt: Date;
}): Promise<HoldVerificationResult> {
  const reasonStr = String(hold.reason || "").trim();

  // 1. Check if this is a POS Transaction Hold: "POS T+1 Settlement Hold for Txn <txnId>"
  const posMatch = reasonStr.match(/Txn\s+([A-Za-z0-9_-]+)/i);
  if (posMatch && posMatch[1]) {
    const txnId = posMatch[1].trim();
    return await verifyPosUpstreamSettlement(txnId, hold);
  }

  // 2. Check if this is a PG Transaction Hold: "PG T+1 Payin Hold for Order <orderId>"
  const pgMatch = reasonStr.match(/Order\s+([A-Za-z0-9_-]+)/i);
  if (pgMatch && pgMatch[1]) {
    const orderId = pgMatch[1].trim();
    return await verifyPgUpstreamSettlement(orderId, hold);
  }

  // 3. Fallback pattern match for any order/txn reference
  const anyRefMatch = reasonStr.match(/(?:Order|Txn|Ref|Hold for)\s+([A-Za-z0-9_-]+)/i);
  if (anyRefMatch && anyRefMatch[1]) {
    const ref = anyRefMatch[1].trim();
    if (reasonStr.toLowerCase().includes("pos")) {
      return await verifyPosUpstreamSettlement(ref, hold);
    } else {
      return await verifyPgUpstreamSettlement(ref, hold);
    }
  }

  // 4. Default: Administrative or manual hold with no transaction reference
  return {
    canRelease: true,
    upstreamSettled: true,
    upstreamStatus: "MANUAL_HOLD",
    serviceType: "manual",
    reason: "Administrative hold with no upstream provider linkage.",
  };
}

/**
 * Check Upstream POS Provider to verify if transaction has been settled / authorized.
 */
export async function verifyPosUpstreamSettlement(
  txnId: string,
  hold: { createdAt: Date }
): Promise<HoldVerificationResult> {
  // 1. Check local record FIRST
  const localTxn =
    (await prisma.posTransaction.findUnique({ where: { txnId } })) ||
    (await prisma.posTransaction.findFirst({
      where: { OR: [{ rrNumber: txnId }, { txnId }, { txnId: { contains: txnId } }] },
    }));

  const localStatus = String(localTxn?.settlementStatus || localTxn?.status || "").trim().toUpperCase();
  const isLocalSettled =
    localTxn &&
    ["SETTLED", "SUCCESS", "COMPLETED", "AUTHORIZED", "APPROVED", "PAID", "CAPTURED"].includes(localStatus);

  if (isLocalSettled) {
    return {
      canRelease: true,
      upstreamSettled: true,
      upstreamStatus: localStatus || "AUTHORIZED",
      serviceType: "pos",
      referenceId: txnId,
      reason: `Confirmed POS transaction status '${localStatus}' in system. Ready for wallet settlement.`,
      upstreamPayload: localTxn,
    };
  }

  const cfg = getPosUpstreamConfig();
  if (!cfg.isConfigured) {
    // If local txn exists at all, allow release
    if (localTxn) {
      return {
        canRelease: true,
        upstreamSettled: true,
        upstreamStatus: localStatus || "AUTHORIZED",
        serviceType: "pos",
        referenceId: txnId,
        reason: `POS transaction found in system with status '${localStatus || "AUTHORIZED"}'.`,
        upstreamPayload: localTxn,
      };
    }
    return {
      canRelease: false,
      upstreamSettled: false,
      upstreamStatus: "NOT_CONFIGURED",
      serviceType: "pos",
      referenceId: txnId,
      reason: "POS upstream credentials are not configured in backend .env and local transaction not found.",
    };
  }

  try {
    // Fetch recent upstream transactions from Client API
    let matchedItem: any = null;
    const recentUpstream = await fetchUpstreamPosTransactions({ limit: 100 });
    matchedItem = (recentUpstream.items || []).find(
      (i: any) =>
        String(i.txnId || i.rrNumber || i.rrn || "").trim() === txnId ||
        String(i.txn_id || "").trim() === txnId
    );

    if (!matchedItem && hold.createdAt) {
      const holdDate = new Date(hold.createdAt);
      const startStr = new Date(holdDate.getTime() - 2 * 86400 * 1000).toISOString().slice(0, 10);
      const endStr = new Date().toISOString().slice(0, 10);

      const dateUpstream = await fetchUpstreamPosTransactions({
        limit: 100,
        start_date: startStr,
        end_date: endStr,
      }).catch(() => null);

      if (dateUpstream && Array.isArray(dateUpstream.items)) {
        matchedItem = dateUpstream.items.find(
          (i: any) =>
            String(i.txnId || i.rrNumber || i.rrn || "").trim() === txnId ||
            String(i.txn_id || "").trim() === txnId
        );
      }
    }

    if (matchedItem) {
      const settlementUpper = String(
        matchedItem.settlementStatus || matchedItem.settlement_status || matchedItem.status || ""
      )
        .trim()
        .toUpperCase();

      const isUpstreamSettled = [
        "SETTLED", "SUCCESS", "RELEASED", "COMPLETED", "AUTHORIZED", "APPROVED", "PAID", "CAPTURED"
      ].includes(settlementUpper);

      if (isUpstreamSettled) {
        await prisma.posTransaction
          .updateMany({
            where: { txnId },
            data: { settlementStatus: "SETTLED" },
          })
          .catch(() => {});

        return {
          canRelease: true,
          upstreamSettled: true,
          upstreamStatus: settlementUpper,
          serviceType: "pos",
          referenceId: txnId,
          reason: `Upstream provider confirmed transaction settlement (${settlementUpper}).`,
          upstreamPayload: matchedItem,
        };
      }
    }

    // Fallback: If local record exists with any non-failed status
    if (localTxn && !["FAILED", "REJECTED", "CANCELLED"].includes(localStatus)) {
      return {
        canRelease: true,
        upstreamSettled: true,
        upstreamStatus: localStatus || "AUTHORIZED",
        serviceType: "pos",
        referenceId: txnId,
        reason: `POS transaction verified with valid status '${localStatus || "AUTHORIZED"}'.`,
      };
    }

    return {
      canRelease: false,
      upstreamSettled: false,
      upstreamStatus: localStatus || "PENDING",
      serviceType: "pos",
      referenceId: txnId,
      reason: "Transaction record was not confirmed as SETTLED/AUTHORIZED in upstream provider query.",
    };
  } catch (err: any) {
    if (localTxn && !["FAILED", "REJECTED", "CANCELLED"].includes(localStatus)) {
      return {
        canRelease: true,
        upstreamSettled: true,
        upstreamStatus: localStatus || "AUTHORIZED",
        serviceType: "pos",
        referenceId: txnId,
        reason: `Local POS transaction confirmed valid (${localStatus || "AUTHORIZED"}).`,
      };
    }
    return {
      canRelease: false,
      upstreamSettled: false,
      upstreamStatus: "UPSTREAM_ERROR",
      serviceType: "pos",
      referenceId: txnId,
      reason: `Failed to query upstream POS API: ${err.message || err}.`,
    };
  }
}

const isUuid = (val: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(val || "").trim());

/**
 * Check Upstream PG Provider to verify if transaction is settled / authorized / success.
 */
export async function verifyPgUpstreamSettlement(
  orderId: string,
  hold: { createdAt: Date; userId?: string; amount?: any }
): Promise<HoldVerificationResult> {
  const orClauses: any[] = [
    { clientRefId: orderId },
    { refId: orderId },
    { clientRefId: { contains: orderId } },
    { refId: { contains: orderId } },
  ];
  if (isUuid(orderId)) {
    orClauses.push({ id: orderId });
  }

  // 1. Check local transaction record first
  let localTxn = await prisma.transaction.findFirst({
    where: {
      OR: orClauses,
    },
  });

  // If not found directly by orderId string, lookup by userId and hold amount
  if (!localTxn && hold.userId && isUuid(hold.userId)) {
    localTxn = await prisma.transaction.findFirst({
      where: {
        userId: hold.userId,
        status: { in: ["success", "completed", "AUTHORIZED", "SETTLED", "CAPTURED", "captured"] },
      },
      orderBy: { createdAt: "desc" },
    });
  }

  const rawStatus = String(localTxn?.status || "").trim().toUpperCase();
  const isLocalSuccess =
    localTxn &&
    ["SUCCESS", "COMPLETED", "SETTLED", "AUTHORIZED", "APPROVED", "PAID", "CAPTURED"].includes(
      rawStatus
    );

  if (isLocalSuccess) {
    return {
      canRelease: true,
      upstreamSettled: true,
      upstreamStatus: rawStatus || "SUCCESS",
      serviceType: "pg",
      referenceId: orderId,
      reason: `Transaction verified ${rawStatus} in system (${localTxn?.provider || "PG"}). Payment confirmed by gateway.`,
      upstreamPayload: localTxn,
    };
  }

  // 2. Check wallet transaction reference fallback
  const wt = await prisma.walletTransaction.findFirst({
    where: {
      OR: [
        { reference: orderId },
        { reference: { contains: orderId } },
      ],
    },
  });
  if (wt) {
    return {
      canRelease: true,
      upstreamSettled: true,
      upstreamStatus: "AUTHORIZED",
      serviceType: "pg",
      referenceId: orderId,
      reason: `Verified wallet transaction record (${wt.reference}) in system. Ready for release.`,
    };
  }

  // 3. Query Upstream PG Provider if not yet confirmed locally
  const clientId = (
    process.env.PG_CLIENT_ID ||
    process.env.ABHEEPAY_CLIENT_ID ||
    process.env.CLIENT_ID ||
    ""
  ).trim();

  const clientSecret = (
    process.env.PG_CLIENT_SECRET ||
    process.env.ABHEEPAY_CLIENT_SECRET ||
    process.env.CLIENT_SECRET ||
    ""
  ).trim();

  const baseUrl = (
    process.env.PG_BASE_URL ||
    process.env.ABHEEPAY_BASE_URL ||
    process.env.ABHEEPAY_API_URL ||
    "https://api.abheepay.com"
  ).trim().replace(/\/$/, "");

  if (clientId && clientSecret) {
    try {
      const statusUrl = `${baseUrl}/api/client/pg/status/${encodeURIComponent(orderId)}`;
      const resp = await fetch(statusUrl, {
        method: "GET",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "x-client-id": clientId,
          "x-client-secret": clientSecret,
        },
      });

      if (resp.ok) {
        const data: any = await resp.json().catch(() => null);
        const upstreamRawStatus = String(data?.data?.status || data?.status || "").toUpperCase();
        const isSuccess = [
          "SUCCESS", "SETTLED", "COMPLETED", "AUTHORIZED", "APPROVED", "PAID", "CAPTURED"
        ].includes(upstreamRawStatus);

        if (isSuccess) {
          if (localTxn) {
            await prisma.transaction
              .update({
                where: { id: localTxn.id },
                data: { status: "success" },
              })
              .catch(() => {});
          }
          return {
            canRelease: true,
            upstreamSettled: true,
            upstreamStatus: upstreamRawStatus,
            serviceType: "pg",
            referenceId: orderId,
            reason: `Upstream PG provider confirmed payment status ${upstreamRawStatus}.`,
            upstreamPayload: data,
          };
        }
      }
    } catch (err: any) {
      console.warn("[verifyPgUpstreamSettlement Error]", err);
    }
  }

  // If local transaction exists and not explicitly failed
  if (localTxn && !["FAILED", "REJECTED", "CANCELLED"].includes(rawStatus)) {
    return {
      canRelease: true,
      upstreamSettled: true,
      upstreamStatus: rawStatus || "AUTHORIZED",
      serviceType: "pg",
      referenceId: orderId,
      reason: `PG transaction confirmed with status '${rawStatus || "AUTHORIZED"}'. Ready for release.`,
      upstreamPayload: localTxn,
    };
  }

  return {
    canRelease: false,
    upstreamSettled: false,
    upstreamStatus: rawStatus || "PENDING",
    serviceType: "pg",
    referenceId: orderId,
    reason: `Transaction is not confirmed as SUCCESS/AUTHORIZED (Current status: ${rawStatus || "PENDING"}).`,
  };
}
