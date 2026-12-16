import dotenv from "dotenv";
dotenv.config();

import {
  getKycUpstreamCandidateUrls,
  getKycUpstreamHeaders,
  ddprintKycService,
} from "../services/ddprintKycService";

async function runDiagnostic() {
  console.log("============================================================");
  console.log("🔍 [KYC Diagnostic] Testing DBDK / DDPrint KYC Connectivity");
  console.log("============================================================");

  const candidateUrls = getKycUpstreamCandidateUrls();
  console.log("Candidate Base URLs to test in sequence:", candidateUrls);

  const headers = getKycUpstreamHeaders();
  console.log("Configured Headers:", {
    "X-Api-Key": headers["X-Api-Key"] ? `${headers["X-Api-Key"].substring(0, 4)}***` : "MISSING",
    "X-Api-Secret": headers["X-Api-Secret"] ? `${headers["X-Api-Secret"].substring(0, 4)}***` : "MISSING",
    "Content-Type": headers["Content-Type"],
    Accept: headers["Accept"],
  });

  if (!headers["X-Api-Key"] || !headers["X-Api-Secret"]) {
    console.error("❌ CRITICAL: X-Api-Key or X-Api-Secret is missing in .env! (Set DBDK_API_KEY & DBDK_API_SECRET)");
  }

  console.log("\nProbing Candidate URLs with a sample PAN query (/kyc/pan)...");
  for (const baseUrl of candidateUrls) {
    const testUrl = `${baseUrl}/kyc/pan`;
    console.log(`\nTesting: ${testUrl}`);
    try {
      const res = await fetch(testUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({ pan_number: "ABCDE1234F" }),
      });
      const text = await res.text();
      let json: any = null;
      try {
        json = JSON.parse(text);
      } catch {
        json = text;
      }
      console.log(`Response Status: [${res.status}]`);
      console.log("Response Body:", json);
      if (res.status !== 404) {
        console.log(`✅ Host ${baseUrl} has /kyc/pan endpoint registered!`);
      } else {
        console.log(`⚠️ Host ${baseUrl} returned 404 Endpoint not found.`);
      }
    } catch (err: any) {
      console.error(`❌ Connection failed to ${baseUrl}:`, err.message);
    }
  }

  console.log("\n============================================================");
  console.log("Diagnostic Completed.");
  console.log("============================================================");
}

runDiagnostic();
