import "dotenv/config";
import dns from "dns";
dns.setDefaultResultOrder("ipv4first");

import {
  getCcBillUpstreamBaseUrl,
  getCcBillUpstreamHeaders,
} from "../services/ccBillService";

async function runHeaderTests() {
  console.log("=================================================");
  console.log("   TESTING DBDK PROXY BYPASS HEADER COMBINATIONS ");
  console.log("=================================================");

  const baseUrl = "https://partner.dbdktechnology.com/api/v1";
  const rawHeaders = getCcBillUpstreamHeaders();
  const apiKey = rawHeaders["X-Api-Key"];
  const apiSecret = rawHeaders["X-Api-Secret"];
  const serverIp = "187.127.190.171";

  const testCases: { name: string; headers: Record<string, string> }[] = [
    {
      name: "1. Baseline (X-Api-Key + X-Api-Secret only)",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-Api-Key": apiKey || "",
        "X-Api-Secret": apiSecret || "",
      },
    },
    {
      name: "2. With X-Forwarded-For = Server IP",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-Api-Key": apiKey || "",
        "X-Api-Secret": apiSecret || "",
        "X-Forwarded-For": serverIp,
        "X-Real-IP": serverIp,
      },
    },
    {
      name: "3. With CF-Connecting-IP & True-Client-IP = Server IP",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-Api-Key": apiKey || "",
        "X-Api-Secret": apiSecret || "",
        "CF-Connecting-IP": serverIp,
        "True-Client-IP": serverIp,
        "X-Real-IP": serverIp,
      },
    },
    {
      name: "4. With Custom App User-Agent (PramanPay/1.0)",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-Api-Key": apiKey || "",
        "X-Api-Secret": apiSecret || "",
        "User-Agent": "PramanPay/1.0 (Production Node.js Backend)",
      },
    },
    {
      name: "5. With Bearer Token Auth (Authorization: Bearer <key>)",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-Api-Key": apiKey || "",
        "X-Api-Secret": apiSecret || "",
        Authorization: `Bearer ${apiKey}`,
      },
    },
    {
      name: "6. With Partner Client IP Header (X-Client-IP)",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-Api-Key": apiKey || "",
        "X-Api-Secret": apiSecret || "",
        "X-Client-IP": serverIp,
        "Client-IP": serverIp,
      },
    },
  ];

  for (const tc of testCases) {
    try {
      const resp = await fetch(`${baseUrl}/ccbill/operators`, {
        method: "GET",
        headers: tc.headers,
      });
      const text = await resp.text();
      const statusIcon = resp.status === 200 ? "✅ SUCCESS" : `❌ HTTP ${resp.status}`;
      console.log(`\n${tc.name}:`);
      console.log(`   Result: ${statusIcon}`);
      console.log(`   Response: ${text.slice(0, 160)}`);
    } catch (e: any) {
      console.log(`\n${tc.name}: Error: ${e.message}`);
    }
  }

  console.log("\n=================================================");
}

runHeaderTests();

