import { Router, Request, Response } from "express";
import { prisma } from "../index";
import { processCcBillWebhookPayload } from "./ccBill";
import { processQrWebhookPayload } from "./qr";
import { handlePayoutCallback } from "./payout";
import { handlePgCallback } from "./pg";
import { processPosWebhookPayload } from "../services/posService";

const router = Router();

/**
 * Unified Webhook & Callback Dispatcher
 * Allows partners (e.g. RechargeKit / DDPrint / DBDK) that have only ONE single
 * Webhook URL setting in their dashboard to send callbacks for ALL services
 * (UPI QR, Credit Card Bill Pay, Payout, PG, etc.) to one endpoint.
 */
export async function handleUnifiedWebhook(req: Request, res: Response) {
  try {
    const payload = req.body || {};
    console.log("[Unified Webhook Dispatcher Received]:", JSON.stringify(payload));

    const data = payload.data || payload;
    const rawRef = String(
      data.reference_id ||
      data.reference ||
      data.client_ref_id ||
      data.clientRefId ||
      data.request_id ||
      data.order_id ||
      payload.reference_id ||
      payload.reference ||
      payload.client_ref_id ||
      payload.order_id ||
      ""
    ).trim();

    const rawEvent = String(payload.event || data.event || "").toLowerCase();
    const serviceName = String(data.service_name || payload.service_name || "").toLowerCase();
    const category = String(data.category || payload.category || "");

    // ─── 1. Explicit Identification by Service Signature ───────────────────────
    // A. Credit Card Bill Payment
    if (
      rawRef.startsWith("CCB") ||
      rawEvent.includes("ccbill") ||
      serviceName.includes("rkit cc") ||
      category === "11" ||
      data.operator_code !== undefined ||
      data.card_holder !== undefined
    ) {
      console.log(`[Unified Webhook]: Matched as Credit Card Bill Pay (Ref: ${rawRef})`);
      const result = await processCcBillWebhookPayload(payload);
      return res.status(200).json(result);
    }

    // B. UPI QR Collection / Fund Request
    if (
      rawRef.startsWith("QR") ||
      rawRef.startsWith("QRF") ||
      rawRef.startsWith("PPQR") ||
      rawRef.startsWith("ANQ") ||
      rawEvent.startsWith("qr_fund") ||
      data.qr_id !== undefined ||
      data.net_credit !== undefined ||
      (data.utr_number && data.request_id)
    ) {
      console.log(`[Unified Webhook]: Matched as UPI QR Collection (Ref: ${rawRef})`);
      const result = await processQrWebhookPayload(payload);
      return res.status(200).json(result);
    }

    // C. Payout Transfer
    if (
      rawRef.startsWith("PO") ||
      rawRef.startsWith("PAYOUT") ||
      data.transfer_type !== undefined
    ) {
      console.log(`[Unified Webhook]: Matched as Payout Callback (Ref: ${rawRef})`);
      return handlePayoutCallback(req, res);
    }

    // D. POS Terminal Transaction Callback (MID/TID/deviceSerial/SALE)
    if (
      (data.mid !== undefined && data.tid !== undefined) ||
      data.deviceSerial !== undefined ||
      data.txnType === "SALE" ||
      rawEvent.includes("pos")
    ) {
      console.log(`[Unified Webhook]: Matched as POS Callback (TxnId: ${data.txnId || rawRef})`);
      const result = await processPosWebhookPayload(payload);
      return res.status(200).json(result);
    }

    // E. Payment Gateway (PG)
    if (
      rawRef.startsWith("PG") ||
      data.payment_id !== undefined ||
      payload.payment_id !== undefined
    ) {
      console.log(`[Unified Webhook]: Matched as PG Callback (Ref: ${rawRef})`);
      return handlePgCallback(req, res);
    }

    // ─── 2. Smart Database Lookup by Reference ID ──────────────────────────────
    if (rawRef) {
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(rawRef);
      const localTxn = await prisma.transaction.findFirst({
        where: {
          OR: [
            { clientRefId: rawRef },
            { refId: rawRef },
            ...(isUuid ? [{ id: rawRef }] : []),
          ],
        },
        select: { serviceType: true },
      });

      if (localTxn) {
        if (localTxn.serviceType === "cc_bill_pay") {
          console.log(`[Unified Webhook]: Matched via DB serviceType as CC Bill (Ref: ${rawRef})`);
          const result = await processCcBillWebhookPayload(payload);
          return res.status(200).json(result);
        }

        if (localTxn.serviceType === "payout") {
          console.log(`[Unified Webhook]: Matched via DB serviceType as Payout (Ref: ${rawRef})`);
          return handlePayoutCallback(req, res);
        }

        if (localTxn.serviceType === "pg") {
          console.log(`[Unified Webhook]: Matched via DB serviceType as PG (Ref: ${rawRef})`);
          return handlePgCallback(req, res);
        }

        if (localTxn.serviceType === "pos") {
          console.log(`[Unified Webhook]: Matched via DB serviceType as POS (Ref: ${rawRef})`);
          const result = await processPosWebhookPayload(payload);
          return res.status(200).json(result);
        }
      }

      // Check in QR Fund Requests
      const qrRecord = await prisma.qrFundRequest.findFirst({
        where: {
          OR: [
            { referenceId: rawRef },
            { upstreamRequestId: rawRef },
          ],
        },
      });

      if (qrRecord) {
        console.log(`[Unified Webhook]: Matched via DB qrFundRequest (Ref: ${rawRef})`);
        const result = await processQrWebhookPayload(payload);
        return res.status(200).json(result);
      }
    }

    // ─── 3. Fallback Acknowledgment (Always return 200 OK so upstream does not retry) ───
    console.warn(`[Unified Webhook]: Unrecognized callback payload (Ref: ${rawRef || "None"}). Acknowledged.`);
    return res.status(200).json({
      success: true,
      message: "Webhook received and acknowledged by PramanPay",
    });
  } catch (err: any) {
    console.error("[Unified Webhook Error]:", err);
    return res.status(200).json({ success: false, message: err.message });
  }
}

// Mount all common callback aliases
router.post("/webhook", handleUnifiedWebhook);
router.post("/callback", handleUnifiedWebhook);
router.all("/webhook", handleUnifiedWebhook);
router.all("/callback", handleUnifiedWebhook);

export default router;

