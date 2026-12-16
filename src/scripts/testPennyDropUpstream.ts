import "dotenv/config";
import dns from "dns";
dns.setDefaultResultOrder("ipv4first");

import {
  getPennyDropUpstreamBaseUrl,
  getPennyDropUpstreamHeaders,
  isPennyDropConfigured,
} from "../services/pennyDropService";

async function runPennyDropTest() {
  console.log("=================================================");
  console.log("      LIVE PENNY DROP & BANK SWITCH TEST         ");
  console.log("=================================================");

  // 1. Check Outbound Server Public IP
  try {
    const ipRes = await fetch("https://api.ipify.org?format=json");
    const ipJson: any = await ipRes.json();
    console.log(" [1] Server Outbound Public IPv4:", ipJson?.ip || "Unknown");
    console.log("     👉 Ensure THIS IP is whitelisted on your DDPrint / RechargeKit dashboard!");
  } catch (e: any) {
    console.warn(" [1] Could not determine outbound IP:", e.message);
  }

  // 2. Check Credentials
  const baseUrl = getPennyDropUpstreamBaseUrl();
  const headers = getPennyDropUpstreamHeaders();
  const configured = isPennyDropConfigured();

  console.log("\n [2] Credentials Check:");
  console.log("     Base URL:", baseUrl);
  console.log("     Has X-Api-Key:", Boolean(headers["X-Api-Key"]));
  console.log("     Has X-Api-Secret:", Boolean(headers["X-Api-Secret"]));
  console.log("     Configured:", configured);

  if (!configured) {
    console.error("\n❌ ERROR: PENNYDROP_API_KEY or DDPRINT_API_KEY is missing in your backend .env file!");
    console.error("   Please add these lines to /var/www/codezen/backend/.env:");
    console.error("   PENNYDROP_API_KEY=your_key");
    console.error("   PENNYDROP_API_SECRET=your_secret");
    return;
  }

  // 3. Command-line Account Args or Default
  const args = process.argv.slice(2);
  const testAccount = args[0] || "1234567890";
  const testIfsc = (args[1] || "HDFC0001234").toUpperCase();
  const testName = args[2] || "Test Beneficiary";

  console.log(`\n [3] Dispatching Live POST ${baseUrl}/pennydrop...`);
  console.log(`     Account: ${testAccount}`);
  console.log(`     IFSC:    ${testIfsc}`);
  console.log(`     Name:    ${testName}`);

  try {
    const startTime = Date.now();
    const resp = await fetch(`${baseUrl}/pennydrop`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        account_number: testAccount,
        ifsc_code: testIfsc,
        beneficiary_name: testName,
      }),
    });

    const elapsed = Date.now() - startTime;
    console.log(`\n [4] Upstream Response received in ${elapsed}ms:`);
    console.log(`     HTTP Status: ${resp.status} ${resp.statusText}`);

    const rawText = await resp.text();
    console.log("     Raw Response Body:");
    console.log("     ---------------------------------------------");
    console.log(rawText);
    console.log("     ---------------------------------------------");

    try {
      const json = JSON.parse(rawText);
      if (json.success && json.data) {
        console.log("\n✅ SUCCESS: Bank Verification Response Details:");
        console.log("   • Account Exists:", json.data.account_exists);
        console.log("   • Bank Verified Full Name:", json.data.full_name);
        console.log("   • Bank UTR Number:", json.data.utr_number);
        console.log("   • Status:", json.data.status);
      } else {
        console.log("\n⚠️ Upstream returned non-success response:");
        console.log("   • Code:", json.code);
        console.log("   • Message:", json.message);
      }
    } catch {
      // not json
    }
  } catch (err: any) {
    console.error("\n❌ Network connection error:", err.message);
  }

  console.log("\n=================================================");
}

runPennyDropTest();

