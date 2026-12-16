import "dotenv/config";
import { PrismaClient } from "@prisma/client";
import fs from "fs";
import path from "path";

const prisma = new PrismaClient();

async function main() {
  console.log("================================================================================");
  console.log("             🔍 PRAMANPAY PAYOUT AUDIT REPORT: BENEFICIARY = 'RAHUL'            ");
  console.log("================================================================================\n");

  // 1. Query all Transaction records where beneficiary or consumer or description contains "rahul"
  const rawTxns = await prisma.transaction.findMany({
    where: {
      OR: [
        { beneficiary: { contains: "rahul", mode: "insensitive" } },
        { consumer: { contains: "rahul", mode: "insensitive" } },
        { sender: { contains: "rahul", mode: "insensitive" } },
        { refId: { contains: "rahul", mode: "insensitive" } },
        { clientRefId: { contains: "rahul", mode: "insensitive" } },
      ],
    },
    orderBy: { createdAt: "desc" },
  });

  // Also query any payout transaction where serviceType = 'payout'
  const allPayouts = await prisma.transaction.findMany({
    where: {
      serviceType: { equals: "payout", mode: "insensitive" },
    },
    orderBy: { createdAt: "desc" },
  });

  // Filter payouts that match rahul in any field
  const rahulPayoutTxns = allPayouts.filter((t) => {
    const combined = `${t.beneficiary || ""} ${t.consumer || ""} ${t.sender || ""} ${t.refId || ""} ${t.clientRefId || ""}`.toLowerCase();
    return combined.includes("rahul");
  });

  // Combine unique transactions by ID
  const txnMap = new Map<string, any>();
  for (const t of [...rawTxns, ...rahulPayoutTxns]) {
    txnMap.set(t.id, t);
  }
  const matchedTxns = Array.from(txnMap.values()).sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
  );

  // 2. Fetch User Profiles for Initiators
  const userIds = Array.from(new Set(matchedTxns.map((t) => t.userId).filter(Boolean)));
  const profiles = await prisma.profile.findMany({
    where: { userId: { in: userIds } },
  });
  const profileMap = new Map(profiles.map((p) => [p.userId, p]));

  // 3. Query Wallet Transactions with "rahul"
  const walletTxns = await prisma.walletTransaction.findMany({
    where: {
      OR: [
        { description: { contains: "rahul", mode: "insensitive" } },
        { reference: { contains: "rahul", mode: "insensitive" } },
      ],
    },
    orderBy: { createdAt: "desc" },
  });

  // 4. Read Stored Beneficiaries from file
  const benFilePath = path.join(process.cwd(), "uploads", "payout_beneficiaries.json");
  let storedRahulBens: any[] = [];
  if (fs.existsSync(benFilePath)) {
    try {
      const data = JSON.parse(fs.readFileSync(benFilePath, "utf-8")) || {};
      for (const uid of Object.keys(data)) {
        const list = data[uid] || [];
        for (const b of list) {
          if (
            String(b.beneficiaryName || "").toLowerCase().includes("rahul") ||
            String(b.verifiedName || "").toLowerCase().includes("rahul")
          ) {
            storedRahulBens.push({ userId: uid, ...b });
          }
        }
      }
    } catch (_) {}
  }

  // ─── Summary Calculations ───
  let successCount = 0;
  let successAmount = 0;
  let pendingCount = 0;
  let pendingAmount = 0;
  let failedCount = 0;
  let failedAmount = 0;

  for (const t of matchedTxns) {
    const amt = Number(t.amount || 0);
    const st = (t.status || "").toLowerCase();
    if (["success", "completed", "settled", "approved"].includes(st)) {
      successCount++;
      successAmount += amt;
    } else if (["pending", "initiated", "processing"].includes(st)) {
      pendingCount++;
      pendingAmount += amt;
    } else {
      failedCount++;
      failedAmount += amt;
    }
  }

  const totalCount = matchedTxns.length;
  const totalAmount = successAmount + pendingAmount + failedAmount;

  console.log("📊 ─── SUMMARY OVERVIEW ─────────────────────────────────────────────");
  console.log(`• Total Payout Records for Rahul : ${totalCount}`);
  console.log(`• Total Amount of All Records    : ₹${totalAmount.toLocaleString("en-IN", { minimumFractionDigits: 2 })}`);
  console.log("");
  console.log(`  ✅ SUCCESS / COMPLETED : ${successCount} txns | ₹${successAmount.toLocaleString("en-IN", { minimumFractionDigits: 2 })}`);
  console.log(`  ⏳ PENDING / INITIATED : ${pendingCount} txns | ₹${pendingAmount.toLocaleString("en-IN", { minimumFractionDigits: 2 })}`);
  console.log(`  ❌ FAILED / REJECTED   : ${failedCount} txns | ₹${failedAmount.toLocaleString("en-IN", { minimumFractionDigits: 2 })}`);
  console.log("────────────────────────────────────────────────────────────────────\n");

  if (matchedTxns.length > 0) {
    console.log("📋 ─── DETAILED TRANSACTION RECORDS ────────────────────────────────\n");
    matchedTxns.forEach((t, idx) => {
      const initiator = profileMap.get(t.userId);
      const initiatorName = initiator?.fullName || initiator?.businessName || t.userId || "Unknown";
      const initiatorPhone = initiator?.phone || "—";
      const dateStr = new Date(t.createdAt).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" });

      console.log(`[#${idx + 1}] ID / REF: ${t.clientRefId || t.refId || t.id}`);
      console.log(`    • Beneficiary   : ${t.beneficiary || "—"}`);
      console.log(`    • Amount        : ₹${Number(t.amount || 0).toLocaleString("en-IN", { minimumFractionDigits: 2 })}`);
      console.log(`    • Status        : ${(t.status || "PENDING").toUpperCase()}`);
      console.log(`    • Bank / Mode   : ${t.bank || "—"} (${t.type || "standard"})`);
      console.log(`    • UTR / Gateway : ${t.refId || "—"}`);
      console.log(`    • Initiated By  : ${initiatorName} (Phone: ${initiatorPhone}, UID: ${t.userId})`);
      console.log(`    • Date & Time   : ${dateStr}`);
      console.log(`    • Service Type  : ${t.serviceType}`);
      console.log("--------------------------------------------------------------------");
    });
    console.log("");
  } else {
    console.log("ℹ️  No payout records found in 'transactions' table with beneficiary matching 'Rahul'.\n");
  }

  if (walletTxns.length > 0) {
    console.log(`💼 ─── MATCHING WALLET LEDGER TRANSACTIONS (${walletTxns.length}) ─────────────────\n`);
    walletTxns.forEach((w, idx) => {
      const dateStr = new Date(w.createdAt).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" });
      console.log(`[#${idx + 1}] Wallet Txn ID: ${w.id}`);
      console.log(`    • Description : ${w.description}`);
      console.log(`    • Amount      : ₹${Number(w.amount || 0).toFixed(2)}`);
      console.log(`    • Status      : ${w.status}`);
      console.log(`    • Date & Time : ${dateStr}`);
      console.log("--------------------------------------------------------------------");
    });
    console.log("");
  }

  if (storedRahulBens.length > 0) {
    console.log(`👤 ─── SAVED BENEFICIARIES IN DIRECTORY (${storedRahulBens.length}) ───────────────\n`);
    storedRahulBens.forEach((b, idx) => {
      console.log(`[#${idx + 1}] Beneficiary Name: ${b.beneficiaryName} (Verified: ${b.verifiedName || "No"})`);
      console.log(`    • Account Number : ${b.accountNumber}`);
      console.log(`    • IFSC Code      : ${b.ifscCode}`);
      console.log(`    • Bank Name      : ${b.bankName || "—"}`);
      console.log(`    • Mobile         : ${b.mobile || "—"}`);
      console.log(`    • Added By User  : ${b.userId}`);
      console.log("--------------------------------------------------------------------");
    });
    console.log("");
  }

  console.log("================================================================================");
  console.log("                          ✅ AUDIT COMPLETED SUCCESSFULLY                       ");
  console.log("================================================================================");
}

main()
  .catch((err) => {
    console.error("❌ Error executing audit:", err);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
