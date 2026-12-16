import "dotenv/config";
import dns from "dns";
dns.setDefaultResultOrder("ipv4first");

import {
  getCcBillUpstreamBaseUrl,
  getCcBillUpstreamHeaders,
  isCcBillConfigured,
} from "../services/ccBillService";

import {
  getBbpsUpstreamBaseUrl,
  getBbpsUpstreamHeaders,
  isBbpsConfigured,
} from "../services/bbpsService";

import {
  getPennyDropUpstreamBaseUrl,
  getPennyDropUpstreamHeaders,
  isPennyDropConfigured,
} from "../services/pennyDropService";

function mask(val: string | undefined): string {
  if (!val) return "(NOT SET)";
  if (val.length <= 8) return "******";
  return `${val.slice(0, 3)}...${val.slice(-4)}`;
}

async function runDiagnostics() {
  console.log("=================================================");
  console.log("       PRAMANPAY UPSTREAM DIAGNOSTICS CHECK      ");
  console.log("=================================================");

  // 1. Check Outbound Server IP
  try {
    const ipRes = await fetch("https://api.ipify.org?format=json");
    const ipJson: any = await ipRes.json();
    console.log(" [1] Server Outbound Public IPv4:", ipJson?.ip || "Unknown");
  } catch (e: any) {
    console.warn(" [1] Could not determine outbound IP:", e.message);
  }

  // 2. Check Detected Keys in .env
  console.log("\n [2] Environment Keys Status:");
  const envKeys = [
    "BBPS_API_KEY",
    "BBPS_API_SECRET",
    "CCBILL_API_KEY",
    "CCBILL_API_SECRET",
    "PENNYDROP_API_KEY",
    "PENNYDROP_API_SECRET",
    "DBDK_API_KEY",
    "DBDK_API_SECRET",
    "QR_UPSTREAM_API_KEY",
    "QR_UPSTREAM_API_SECRET",
    "DDPRINT_API_KEY",
    "DDPRINT_API_SECRET",
    "QR_UPSTREAM_URL",
    "DBDK_BASE_URL",
    "BBPS_UPSTREAM_URL",
    "CCBILL_UPSTREAM_URL",
  ];

  envKeys.forEach((key) => {
    if (process.env[key]) {
      console.log(`     ✓ ${key}: ${key.includes("URL") ? process.env[key] : mask(process.env[key])}`);
    }
  });

  // 3. Service Configuration Status
  console.log("\n [3] Services Status Check:");
  console.log(`     • BBPS Configured:       ${isBbpsConfigured() ? "✅ YES" : "❌ NO"}`);
  console.log(`       Base URL:             ${getBbpsUpstreamBaseUrl()}`);
  console.log(`     • CC Bill Configured:    ${isCcBillConfigured() ? "✅ YES" : "❌ NO"}`);
  console.log(`       Base URL:             ${getCcBillUpstreamBaseUrl()}`);
  console.log(`     • Penny Drop Configured: ${isPennyDropConfigured() ? "✅ YES" : "❌ NO"}`);
  console.log(`       Base URL:             ${getPennyDropUpstreamBaseUrl()}`);

  const rawHeaders = getBbpsUpstreamHeaders();
  const apiKey = rawHeaders["X-Api-Key"];
  const apiSecret = rawHeaders["X-Api-Secret"];

  const userAgentHeaders: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    "X-Api-Key": apiKey || "",
    "X-Api-Secret": apiSecret || "",
  };

  const candidateUrls = [
    "https://partner.dbdktechnology.com/api/v1",
    "https://ddprint.info/api/v1",
    "https://rechargekit.in/api/v1",
  ];

  console.log("\n [4] Testing Candidate Upstream Base URLs (Checking Proxy Shield)...");

  for (const url of candidateUrls) {
    console.log(`\n --- Testing: ${url} ---`);
    // Test A: with standard headers
    try {
      const respA = await fetch(`${url}/ccbill/operators`, {
        method: "GET",
        headers: rawHeaders,
      });
      const textA = await respA.text();
      console.log(`   (A) Plain Node fetch: HTTP ${respA.status} => ${textA.slice(0, 150)}`);
    } catch (e: any) {
      console.log(`   (A) Plain Node fetch error: ${e.message}`);
    }

    // Test B: with Browser User-Agent header
    try {
      const respB = await fetch(`${url}/ccbill/operators`, {
        method: "GET",
        headers: userAgentHeaders,
      });
      const textB = await respB.text();
      console.log(`   (B) Browser User-Agent: HTTP ${respB.status} => ${textB.slice(0, 150)}`);
    } catch (e: any) {
      console.log(`   (B) Browser User-Agent error: ${e.message}`);
    }

    // Test C: POST /bbps/fetch
    try {
      const respC = await fetch(`${url}/bbps/fetch`, {
        method: "POST",
        headers: userAgentHeaders,
        body: JSON.stringify({
          biller_id: "SBIC00000NAT01",
          customer_mobile: "9512477886",
          biller_adhoc: true,
          input_params: [
            { paramName: "Last 4 Digits of Card", paramValue: "5852" },
            { paramName: "Mobile Number", paramValue: "9512477886" },
          ],
          init_channel: "AGT",
        }),
      });
      const textC = await respC.text();
      console.log(`   (C) BBPS Fetch (Browser UA): HTTP ${respC.status} => ${textC.slice(0, 200)}`);
    } catch (e: any) {
      console.log(`   (C) BBPS Fetch error: ${e.message}`);
      // Test D: POST /pennydrop
      try {
        const respD = await fetch(`${url}/pennydrop`, {
          method: "POST",
          headers: userAgentHeaders,
          body: JSON.stringify({
            account_number: "99414879241",
            ifsc_code: "SBIN0011548",
            beneficiary_name: "rahul",
          }),
        });
        const textD = await respD.text();
        console.log(`   (D) Penny Drop Verify: HTTP ${respD.status} => ${textD.slice(0, 200)}`);
      } catch (e: any) {
        console.log(`   (D) Penny Drop Verify error: ${e.message}`);
      }
    }

  console.log("\n=================================================");
}

runDiagnostics();
