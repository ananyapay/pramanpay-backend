import { prisma } from "../index";
import { calculatePgCardCharge } from "../routes/pg";
import { distributeHierarchyMargin } from "./hierarchyCommissionEngine";
import { logSystemActivity } from "../routes/systemLogs";

export interface PosUpstreamQueryParams {
  page?: number;
  limit?: number;
  start_date?: string;
  end_date?: string;
  status?: string;
}

export interface PosTransactionPayload {
  txnId: string;
  mid?: string | null;
  tid?: string | null;
  amount: number;
  currencyCode?: string;
  paymentMode?: string | null;
  paymentCardType?: string | null;
  paymentCardBrand?: string | null;
  subType?: string | null;
  classification?: string | null;
  rrNumber?: string | null;
  deviceSerial?: string | null;
  postingDate?: string | null;
  status: string;
  authCode?: string | null;
  batchNumber?: string | null;
  customerName?: string | null;
  customerReceiptUrl?: string | null;
  formattedPan?: string | null;
  settlementStatus?: string | null;
  txnType?: string | null;
  creditedAmount?: number | null;
  holdWalletBalanceAfter?: number | null;
  walletBalanceAfter?: number | null;
  createdAt?: string | null;
  [key: string]: any;
}

export function getPosUpstreamConfig() {
  let baseUrl = (
    process.env.POS_BASE_URL ||
    process.env.ABHEEPAY_BASE_URL ||
    process.env.ABHEEPAY_API_URL ||
    process.env.PG_BASE_URL ||
    "https://api.abheepay.com"
  ).trim();

  if (!baseUrl || baseUrl.includes("<") || baseUrl.includes(">")) {
    baseUrl = "https://api.abheepay.com";
  }
  baseUrl = baseUrl
    .replace(/\/api\/client\/transactions\/?$/, "")
    .replace(/\/api\/client\/pg\/?$/, "")
    .replace(/\/api\/?$/, "")
    .replace(/\/$/, "");

  const clientId = (
    process.env.POS_CLIENT_ID ||
    process.env.PAYOUT_CLIENT_ID ||
    process.env.ABHEEPAY_CLIENT_ID ||
    process.env.PG_CLIENT_ID ||
    process.env.CLIENT_ID ||
    ""
  ).trim();

  const clientPassword = (
    process.env.POS_CLIENT_PASSWORD ||
    process.env.PAYOUT_CLIENT_PASSWORD ||
    process.env.PAYOUT_ENCRYPTION_KEY ||
    process.env.ABHEEPAY_ENCRYPTION_KEY ||
    process.env.ABHEEPAY_CLIENT_PASSWORD ||
    process.env.ABHEEPAY_CLIENT_SECRET ||
    process.env.PG_CLIENT_SECRET ||
    process.env.CLIENT_SECRET ||
    ""
  ).trim();

  return {
    baseUrl,
    endpoint: `${baseUrl}/api/client/transactions`,
    clientId,
    clientPassword,
    isConfigured: Boolean(clientId && clientPassword),
  };
}

/**
 * Fetch POS transactions from the upstream Client Transaction API:
 * POST https://api.abheepay.com/api/client/transactions
 */
export async function fetchUpstreamPosTransactions(params: PosUpstreamQueryParams = {}) {
  const cfg = getPosUpstreamConfig();
  if (!cfg.isConfigured) {
    throw new Error(
      "POS upstream credentials are not configured. Set POS_CLIENT_ID and POS_CLIENT_PASSWORD (or ABHEEPAY_CLIENT_ID / ABHEEPAY_ENCRYPTION_KEY) in backend .env."
    );
  }

  const body: Record<string, any> = {};
  if (params.page != null && Number.isFinite(Number(params.page))) body.page = Number(params.page);
  if (params.limit != null && Number.isFinite(Number(params.limit))) body.limit = Number(params.limit);
  if (params.start_date && String(params.start_date).trim()) body.start_date = String(params.start_date).trim();
  if (params.end_date && String(params.end_date).trim()) body.end_date = String(params.end_date).trim();
  if (params.status && String(params.status).trim() && String(params.status).toUpperCase() !== "ALL") {
    body.status = String(params.status).trim().toUpperCase();
  }

  const resp = await fetch(cfg.endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "x-client-id": cfg.clientId,
      "x-client-password": cfg.clientPassword,
    },
    body: JSON.stringify(body),
  });

  const text = await resp.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`Invalid JSON from POS upstream (${resp.status}): ${text.slice(0, 200)}`);
  }

  if (resp.status === 403) {
    throw new Error(
      json?.message || "Upstream rejected request (403 Forbidden): Server IP is not whitelisted for POS Client API."
    );
  }

  if (!resp.ok || json?.success === false) {
    throw new Error(json?.message || `Upstream POS API failed with status ${resp.status}`);
  }

  const items: PosTransactionPayload[] = Array.isArray(json?.data?.items)
    ? json.data.items
    : Array.isArray(json?.items)
    ? json.items
    : [];

  const pagination = json?.data?.pagination || {
    page: body.page || 1,
    limit: body.limit || 20,
    totalItems: items.length,
    totalPages: 1,
  };

  return {
    success: true,
    message: json?.message || "Client transactions fetched successfully",
    items,
    pagination,
  };
}

/**
 * Resolve which assigned retailer/merchant owns a POS transaction by MID, TID, or Device Serial.
 */
export async function resolvePosDeviceOwner(identifiers: {
  mid?: string | null;
  tid?: string | null;
  deviceSerial?: string | null;
}) {
  const mid = String(identifiers.mid || "").trim();
  const tid = String(identifiers.tid || "").trim();
  const serial = String(identifiers.deviceSerial || "").trim();

  const orClauses: any[] = [];
  if (serial) orClauses.push({ serialNumber: serial });
  if (tid) orClauses.push({ terminalId: tid });
  if (mid) orClauses.push({ merchantId: mid });

  if (orClauses.length === 0) {
    return { deviceId: null as string | null, userId: null as string | null, assignedAt: null as Date | null };
  }

  const devices = await prisma.deviceInventory.findMany({
    where: {
      category: "POS",
      OR: orClauses,
    },
    orderBy: { assignedAt: "desc" },
  });

  // Prefer a device that is actively assigned to a user
  const matched = devices.find((d) => Boolean(d.assignedUserId)) || devices[0] || null;
  return {
    deviceId: matched?.id || null,
    userId: matched?.assignedUserId || null,
    assignedAt: matched?.assignedAt || null,
  };
}

function parseOptionalDate(val: unknown): Date | null {
  if (!val) return null;
  const d = new Date(String(val));
  return Number.isNaN(d.getTime()) ? null : d;
}

function parseOptionalNumber(val: unknown): number | null {
  if (val === undefined || val === null || val === "") return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

async function resolveUserPosCharge(
  userId: string,
  amount: number,
  item: PosTransactionPayload,
  forceT1 = false
): Promise<{
  ratePercent: number;
  chargeAmount: number;
  netAmount: number;
  settlementType: "T0" | "T1";
  limitExhaustedSwitched: boolean;
  t0Limit: number;
  t0UsedBefore: number;
  userName: string;
}> {
  let userRole: string | undefined;
  let userOverrideRate: number | null = null;
  let requestedSettlementType: "T0" | "T1" = forceT1 ? "T1" : "T0";
  let limitExhaustedSwitched = false;
  let t0Limit = 0;
  let t0UsedBefore = 0;
  let userName = "User";

  try {
    const uRole = await prisma.userRole.findFirst({ where: { userId } });
    if (uRole?.role) userRole = String(uRole.role);

    const profile = await prisma.profile.findFirst({ where: { userId } });
    if (profile?.fullName) userName = profile.fullName;
    const targetIds = [userId, ...(profile ? [profile.id] : [])];
    const ovs = await prisma.userCommissionOverride.findMany({
      where: {
        targetUserId: { in: targetIds },
        serviceKey: { in: ["pos", "pg", "co_pg1"] },
        isActive: true,
      },
    });
    const ov =
      ovs.find((o) => o.serviceKey === "pos") ||
      ovs.find((o) => o.serviceKey === "co_pg1") ||
      ovs.find((o) => o.serviceKey === "pg") ||
      ovs[0];

    if (ov) {
      userOverrideRate = Number(ov.chargeValue ?? ov.commissionValue ?? 0);
    }

    const uSet = await prisma.userSettlementSetting.findUnique({ where: { userId } });
    if (uSet) {
      const todayKey = new Date().toISOString().slice(0, 10);
      const lastUsedKey = uSet.lastUsedDate || "";
      t0UsedBefore = lastUsedKey === todayKey ? Number(uSet.t0TodayUsed || 0) : 0;
      if (lastUsedKey !== todayKey && Number(uSet.t0TodayUsed || 0) > 0) {
        await prisma.userSettlementSetting.update({
          where: { userId },
          data: { t0TodayUsed: 0, lastUsedDate: todayKey },
        });
      }

      t0Limit = Number(uSet.t0DailyLimit || 0);
      const userIsT1 = uSet.settlementType?.toUpperCase() === "T1" || !uSet.isT0Enabled;
      if (forceT1 || userIsT1) {
        requestedSettlementType = "T1";
      } else if (t0Limit > 0 && t0UsedBefore + amount > t0Limit) {
        requestedSettlementType = "T1";
        limitExhaustedSwitched = true;
      } else {
        requestedSettlementType = "T0";
      }
    }
  } catch (err) {
    console.warn("[POS Charge Lookup Warning]:", err);
  }

  // Strict separation: txnType (e.g. "SALE", "ECOMMERCE", "COMM") is NOT a card tier classification!
  const cardClassification =
    item.classification && item.classification !== "ANY"
      ? item.classification
      : item.subType && item.subType !== "ANY"
      ? item.subType
      : undefined;

  const calc = calculatePgCardCharge(
    amount,
    {
      network: item.paymentCardBrand || undefined,
      classification: cardClassification,
      cardType: item.paymentMode || item.paymentCardType || undefined,
      targetRole: userRole,
      settlementType: requestedSettlementType,
      gateway: "pos",
      userId: userId || undefined,
    },
    userOverrideRate
  );

  return {
    ...calc,
    limitExhaustedSwitched,
    t0Limit,
    t0UsedBefore,
    userName,
  };
}

/**
 * Forward processed POS transaction payload to user's configured Customer Callback URL.
 */
async function forwardPosCustomerCallback(userId: string | null, payload: PosTransactionPayload) {
  if (!userId) return;
  const config = await prisma.posWebhookConfig.findUnique({ where: { userId } });
  if (!config?.callbackUrl) return;

  try {
    const resp = await fetch(config.callbackUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    await prisma.posWebhookConfig.update({
      where: { userId },
      data: {
        lastStatus: resp.status,
        lastAttemptAt: new Date(),
        lastError: resp.ok ? null : `HTTP ${resp.status}`,
      },
    });
  } catch (err: any) {
    await prisma.posWebhookConfig
      .update({
        where: { userId },
        data: {
          lastStatus: 0,
          lastAttemptAt: new Date(),
          lastError: err?.message || "Callback delivery failed",
        },
      })
      .catch(() => {});
  }
}

/**
 * Store or update a POS transaction idempotently, sync to Transaction ledger,
 * and credit user wallet (T0 or T1) once on SUCCESS.
 */
export async function ingestPosTransaction(
  rawItem: PosTransactionPayload,
  source: "webhook" | "sync" = "webhook"
) {
  const txnId = String(rawItem?.txnId || rawItem?.rrNumber || "").trim();
  if (!txnId) {
    throw new Error("Missing txnId in POS transaction payload");
  }

  const amount = Number(rawItem.amount || 0);
  const statusUpper = String(rawItem.status || "PENDING").trim().toUpperCase();
  const settlementUpper = String(rawItem.settlementStatus || "").trim().toUpperCase();
  const holdBal = parseOptionalNumber(rawItem.holdWalletBalanceAfter);
  const isUpstreamHold =
    (holdBal !== null && holdBal > 0 && settlementUpper !== "SETTLED") ||
    ["HOLD", "ON_HOLD", "UNSETTLED", "PENDING", "PENDING_SETTLEMENT", "T1"].includes(settlementUpper) ||
    (statusUpper === "AUTHORIZED" && settlementUpper !== "SETTLED");
  const isSuccess = statusUpper === "SUCCESS" || statusUpper === "AUTHORIZED" || statusUpper === "CAPTURED" || settlementUpper === "SETTLED";

  const { deviceId, userId, assignedAt } = await resolvePosDeviceOwner({
    mid: rawItem.mid,
    tid: rawItem.tid,
    deviceSerial: rawItem.deviceSerial,
  });

  const existing = await prisma.posTransaction.findUnique({ where: { txnId } });
  const txnTimestamp = parseOptionalDate(rawItem.postingDate) || parseOptionalDate(rawItem.createdAt) || new Date();
  // Machine post-assignment rule: If transaction occurred BEFORE device assignment, do not assign or settle to this user
  const isPreAssignment = Boolean(userId && assignedAt && txnTimestamp.getTime() < new Date(assignedAt).getTime());
  const effectiveUserId = isPreAssignment ? null : (existing?.userId || userId);
  const effectiveDeviceId = existing?.deviceId || deviceId;

  let chargeAmount = Number(existing?.chargeAmount ?? 0);
  let netCreditAmount = Number(existing?.netCreditAmount ?? 0);
  let settlementType: "T0" | "T1" = (existing?.settlementType as "T0" | "T1") || "T0";
  let ratePercent = 0;
  let limitExhaustedSwitched = false;
  let t0LimitInfo = { t0Limit: 0, t0UsedBefore: 0, userName: "User" };

  if (effectiveUserId && amount > 0 && !existing?.walletCredited) {
    const calc = await resolveUserPosCharge(effectiveUserId, amount, rawItem, false);
    ratePercent = calc.ratePercent;
    chargeAmount = calc.chargeAmount;
    netCreditAmount = calc.netAmount > 0 ? calc.netAmount : Math.max(0, Math.round((amount - chargeAmount) * 100) / 100);
    settlementType = calc.settlementType;
    limitExhaustedSwitched = calc.limitExhaustedSwitched;
    t0LimitInfo = { t0Limit: calc.t0Limit, t0UsedBefore: calc.t0UsedBefore, userName: calc.userName };
  } else if (isUpstreamHold && !existing?.settlementType) {
    settlementType = "T1";
  }

  const resolvedSettlementStatus =
    settlementUpper === "SETTLED"
      ? "SETTLED"
      : isUpstreamHold
      ? settlementUpper || "ON_HOLD"
      : settlementUpper || (settlementType === "T1" ? "ON_HOLD" : isSuccess ? "SETTLED" : "PENDING");

  const posRecord = await prisma.posTransaction.upsert({
    where: { txnId },
    create: {
      txnId,
      userId: effectiveUserId,
      deviceId: effectiveDeviceId,
      mid: rawItem.mid ? String(rawItem.mid).trim() : null,
      tid: rawItem.tid ? String(rawItem.tid).trim() : null,
      deviceSerial: rawItem.deviceSerial ? String(rawItem.deviceSerial).trim() : null,
      amount,
      currencyCode: String(rawItem.currencyCode || "INR"),
      paymentMode: rawItem.paymentMode ? String(rawItem.paymentMode) : null,
      paymentCardType: rawItem.paymentCardType ? String(rawItem.paymentCardType) : null,
      paymentCardBrand: rawItem.paymentCardBrand ? String(rawItem.paymentCardBrand) : null,
      subType: rawItem.subType ? String(rawItem.subType) : null,
      classification: rawItem.classification ? String(rawItem.classification) : null,
      rrNumber: rawItem.rrNumber ? String(rawItem.rrNumber) : null,
      postingDate: parseOptionalDate(rawItem.postingDate),
      status: statusUpper,
      authCode: rawItem.authCode ? String(rawItem.authCode) : null,
      batchNumber: rawItem.batchNumber ? String(rawItem.batchNumber) : null,
      customerName: rawItem.customerName ? String(rawItem.customerName) : null,
      customerReceiptUrl: rawItem.customerReceiptUrl ? String(rawItem.customerReceiptUrl) : null,
      formattedPan: rawItem.formattedPan ? String(rawItem.formattedPan) : null,
      settlementStatus: resolvedSettlementStatus,
      txnType: rawItem.txnType ? String(rawItem.txnType) : null,
      creditedAmount: parseOptionalNumber(rawItem.creditedAmount),
      holdWalletBalanceAfter: parseOptionalNumber(rawItem.holdWalletBalanceAfter),
      walletBalanceAfter: parseOptionalNumber(rawItem.walletBalanceAfter),
      chargeAmount,
      netCreditAmount,
      settlementType,
      source,
      rawPayload: rawItem as any,
    },
    update: {
      userId: effectiveUserId || undefined,
      deviceId: effectiveDeviceId || undefined,
      mid: rawItem.mid ? String(rawItem.mid).trim() : undefined,
      tid: rawItem.tid ? String(rawItem.tid).trim() : undefined,
      deviceSerial: rawItem.deviceSerial ? String(rawItem.deviceSerial).trim() : undefined,
      status: statusUpper,
      settlementStatus: resolvedSettlementStatus,
      settlementType,
      customerReceiptUrl: rawItem.customerReceiptUrl ? String(rawItem.customerReceiptUrl) : undefined,
      creditedAmount: parseOptionalNumber(rawItem.creditedAmount) ?? undefined,
      holdWalletBalanceAfter: parseOptionalNumber(rawItem.holdWalletBalanceAfter) ?? undefined,
      walletBalanceAfter: parseOptionalNumber(rawItem.walletBalanceAfter) ?? undefined,
      rawPayload: rawItem as any,
    },
  });

  // Sync to unified Transaction table for POS Reports & Ledger
  if (effectiveUserId) {
    const ledgerStatus =
      statusUpper === "FAILED" || statusUpper === "DECLINED"
        ? "failed"
        : isSuccess
        ? "success"
        : "pending";

    const existingLedger = await prisma.transaction.findFirst({
      where: { serviceType: "pos", refId: txnId },
    });

    if (existingLedger) {
      await prisma.transaction.update({
        where: { id: existingLedger.id },
        data: {
          status: ledgerStatus,
          sender: rawItem.customerName || existingLedger.sender,
          bank: rawItem.mid || existingLedger.bank,
          consumer: rawItem.tid || rawItem.deviceSerial || existingLedger.consumer,
        },
      });
    } else {
      await prisma.transaction.create({
        data: {
          userId: effectiveUserId,
          serviceType: "pos",
          type: String(rawItem.txnType || "SALE").toLowerCase(),
          sender: rawItem.customerName ? String(rawItem.customerName) : null,
          beneficiary: rawItem.formattedPan ? `Card ${rawItem.formattedPan}` : rawItem.rrNumber || null,
          bank: rawItem.mid ? String(rawItem.mid) : null,
          consumer: rawItem.tid || rawItem.deviceSerial || null,
          category: rawItem.paymentMode || "CARD",
          provider: rawItem.paymentCardBrand || "POS",
          amount,
          status: ledgerStatus,
          refId: txnId,
          clientRefId: rawItem.rrNumber ? String(rawItem.rrNumber) : txnId,
        },
      });
    }
  }

  // Idempotent Wallet Credit on SUCCESS
  if (isSuccess && effectiveUserId && netCreditAmount > 0 && !posRecord.walletCredited) {
    const alreadyCredited = await prisma.walletTransaction.findFirst({
      where: {
        toUserId: effectiveUserId,
        type: { in: ["pos_collection", "pos_t1_hold"] },
        reference: txnId,
      },
    });

    if (!alreadyCredited) {
      const wallet = await prisma.wallet.findUnique({ where: { userId: effectiveUserId } });
      const posCardLabel = [
        rawItem.paymentCardBrand,
        rawItem.paymentCardType || rawItem.paymentMode,
        rawItem.classification && rawItem.classification !== "ANY" ? `(${rawItem.classification})` : "",
      ]
        .filter(Boolean)
        .join(" ");

      if (wallet) {
        if (settlementType === "T1") {
          const newT1Balance = Number(wallet.t1Balance || 0) + netCreditAmount;
          await prisma.$transaction([
            prisma.wallet.update({
              where: { userId: effectiveUserId },
              data: { t1Balance: newT1Balance },
            }),
            prisma.walletTransaction.create({
              data: {
                toUserId: effectiveUserId,
                amount: netCreditAmount,
                type: "pos_t1_hold",
                description: `POS Collection (${posCardLabel || "CARD"}) (T+1 Hold) (Txn: ${txnId}) - Gross: ₹${amount}, Rate T1: ${ratePercent}%, Fee: ₹${chargeAmount}, Net: ₹${netCreditAmount}`,
                toBalanceAfter: Number(wallet.balance),
                createdBy: effectiveUserId,
                reference: txnId,
              },
            }),
            prisma.settlementHold.create({
              data: {
                userId: effectiveUserId,
                amount: netCreditAmount,
                reason: `POS T+1 Settlement Hold for Txn ${txnId}`,
                status: "active",
                placedBy: effectiveUserId,
              },
            }),
            prisma.notification.create({
              data: {
                userId: effectiveUserId,
                title: "POS Payment Received (T+1 Settlement)",
                message: `₹${netCreditAmount} received via POS (${rawItem.paymentCardBrand || "CARD"}) and placed in T+1 balance (Gross: ₹${amount}, Fee: ₹${chargeAmount}).`,
                type: "transaction",
              },
            }),
            prisma.posTransaction.update({
              where: { txnId },
              data: { walletCredited: true },
            }),
          ]);

          if (limitExhaustedSwitched) {
            try {
              const adminRoles = await prisma.userRole.findMany({ where: { role: "admin" }, select: { userId: true } });
              const notifRows = [
                {
                  userId: effectiveUserId,
                  title: "T0 Daily Limit Exhausted — Switched to T1",
                  message: `Your T0 daily limit (₹${t0LimitInfo.t0Limit.toLocaleString("en-IN")}) is exhausted. POS Txn ${txnId} (₹${amount}) has been settled under T1 rate (${ratePercent}%) and placed in T1 Hold.`,
                  type: "warning",
                },
                ...adminRoles.map((a) => ({
                  userId: a.userId,
                  title: "User T0 Limit Exhausted — Routed to T1",
                  message: `${t0LimitInfo.userName} exceeded T0 daily limit (₹${t0LimitInfo.t0Limit.toLocaleString("en-IN")}). POS Txn ${txnId} (₹${amount}) automatically switched to T1 rate (${ratePercent}%).`,
                  type: "warning",
                })),
              ];
              await prisma.notification.createMany({ data: notifRows });
            } catch (nErr) {
              console.warn("[POS T0 Limit Notification Warning]:", nErr);
            }
          }
        } else {
          const newBalance = Number(wallet.balance) + netCreditAmount;
          await prisma.$transaction([
            prisma.wallet.update({
              where: { userId: effectiveUserId },
              data: { balance: newBalance },
            }),
            prisma.walletTransaction.create({
              data: {
                toUserId: effectiveUserId,
                amount: netCreditAmount,
                type: "pos_collection",
                description: `POS Collection (${posCardLabel || "CARD"}) (T+0 Instant) (Txn: ${txnId}) - Gross: ₹${amount}, Rate T0: ${ratePercent}%, Fee: ₹${chargeAmount}, Net: ₹${netCreditAmount}`,
                toBalanceAfter: newBalance,
                createdBy: effectiveUserId,
                reference: txnId,
              },
            }),
            prisma.notification.create({
              data: {
                userId: effectiveUserId,
                title: "POS Payment Credited",
                message: `₹${netCreditAmount} credited to your wallet (Gross: ₹${amount}, Fee: ₹${chargeAmount}) for POS Txn ${txnId}.`,
                type: "transaction",
              },
            }),
            prisma.posTransaction.update({
              where: { txnId },
              data: { walletCredited: true },
            }),
          ]);

          if (t0LimitInfo.t0Limit > 0) {
            const todayKey = new Date().toISOString().slice(0, 10);
            await prisma.userSettlementSetting
              .update({
                where: { userId: effectiveUserId },
                data: {
                  t0TodayUsed: t0LimitInfo.t0UsedBefore + amount,
                  lastUsedDate: todayKey,
                },
              })
              .catch(() => {});
          }
        }

        try {
          await distributeHierarchyMargin({
            serviceKey: "pos",
            amount,
            retailerUserId: effectiveUserId,
            referenceId: txnId,
            network: rawItem.paymentCardBrand || undefined,
            classification: rawItem.classification || rawItem.paymentCardType || undefined,
            cardType: rawItem.paymentMode || undefined,
          });
        } catch (hErr) {
          console.error("[POS Hierarchy Margin Error]:", hErr);
        }
      }
    } else {
      await prisma.posTransaction.update({
        where: { txnId },
        data: { walletCredited: true },
      });
    }
  }

  // Forward to customer callback URL if webhook event
  if (source === "webhook") {
    forwardPosCustomerCallback(effectiveUserId, rawItem).catch(() => {});
  }

  return posRecord;
}

/**
 * Process incoming POS Webhook Callback payload (supports single payload or array/data wrapper).
 */
export async function processPosWebhookPayload(body: any) {
  const rawData = body?.data?.items ? body.data.items : body?.data ? body.data : body;
  const items: PosTransactionPayload[] = Array.isArray(rawData) ? rawData : [rawData];

  const processed: any[] = [];
  for (const item of items) {
    if (!item || (!item.txnId && !item.rrNumber)) continue;
    await logSystemActivity({
      severity: "info",
      action: `[POS Callback] TxnId: ${item.txnId || item.rrNumber}, MID: ${item.mid || "-"}, TID: ${item.tid || "-"}, Status: ${item.status || "-"}, Amount: ₹${item.amount || 0}`,
      module: "pos_webhook",
    }).catch(() => {});

    const rec = await ingestPosTransaction(item, "webhook");
    processed.push(rec);
  }

  return {
    success: true,
    message: processed.length > 0 ? "POS callback processed successfully" : "No valid POS transaction in payload",
    count: processed.length,
    txnIds: processed.map((p) => p.txnId),
  };
}

let isPosCronRunning = false;

/**
 * Background auto-sync cron: polls upstream POS Client Transaction API every 60s
 * so new POS swipes appear in POS Portal, POS Report, and POS Ledger even if
 * upstream webhook delivery was delayed or not configured.
 */
export function startPosCron() {
  const cfg = getPosUpstreamConfig();
  if (!cfg.isConfigured) {
    console.warn("[POS Cron] Skipping POS auto-sync cron: POS_CLIENT_ID / POS_CLIENT_PASSWORD not configured.");
    return;
  }

  const runOnce = async () => {
    if (isPosCronRunning) return;
    isPosCronRunning = true;
    try {
      const upstream = await fetchUpstreamPosTransactions({ page: 1, limit: 20 });
      for (const item of upstream.items || []) {
        await ingestPosTransaction(item, "sync").catch((err) => {
          console.warn("[POS Cron Item Error]:", err?.message || err);
        });
      }
    } catch (err: any) {
      console.warn("[POS Cron Sync Error]:", err?.message || err);
    } finally {
      isPosCronRunning = false;
    }
  };

  // Run shortly after boot, then every 2 minutes
  setTimeout(runOnce, 10_000);
  setInterval(runOnce, 120_000);
  console.log("🕒 POS auto-sync cron started (interval: 2m)");
}
