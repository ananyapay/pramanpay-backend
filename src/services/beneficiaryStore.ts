import fs from "fs";
import path from "path";

export interface StoredBeneficiary {
  id: string;
  beneficiaryName: string;
  accountNumber: string;
  ifscCode: string;
  bankName?: string;
  bankNameCode?: string;
  beneficiaryStateCode?: string;
  mobile?: string;
  emailId?: string;
  isVerified?: boolean;
  verifiedName?: string;
  utrNumber?: string;
  verifiedAt?: string;
  createdAt: string;
}

const BENEFICIARIES_FILE = path.join(process.cwd(), "uploads", "payout_beneficiaries.json");

export function readStoredBeneficiaries(): Record<string, StoredBeneficiary[]> {
  try {
    if (fs.existsSync(BENEFICIARIES_FILE)) {
      const data = fs.readFileSync(BENEFICIARIES_FILE, "utf-8");
      return JSON.parse(data) || {};
    }
  } catch (e) {
    console.warn("[Beneficiaries Store] Error reading file:", e);
  }
  return {};
}

export function writeStoredBeneficiaries(data: Record<string, StoredBeneficiary[]>) {
  try {
    const dir = path.dirname(BENEFICIARIES_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(BENEFICIARIES_FILE, JSON.stringify(data, null, 2), "utf-8");
  } catch (e) {
    console.warn("[Beneficiaries Store] Error writing file:", e);
  }
}

export function saveBeneficiaryForUser(
  userId: string,
  entry: Partial<StoredBeneficiary> & { accountNumber: string; ifscCode: string; beneficiaryName: string }
): StoredBeneficiary {
  const all = readStoredBeneficiaries();
  const list = all[userId] || [];
  const cleanAccount = String(entry.accountNumber).trim();
  const existingIdx = list.findIndex((b) => b.accountNumber === cleanAccount);

  const fullEntry: StoredBeneficiary = {
    id: existingIdx >= 0 && list[existingIdx].id ? list[existingIdx].id : `ben_${Date.now()}`,
    beneficiaryName: String(entry.beneficiaryName).trim(),
    accountNumber: cleanAccount,
    ifscCode: String(entry.ifscCode).trim().toUpperCase(),
    bankName: entry.bankName ? String(entry.bankName).trim() : "Bank Transfer",
    bankNameCode: entry.bankNameCode ? String(entry.bankNameCode) : "",
    beneficiaryStateCode: entry.beneficiaryStateCode ? String(entry.beneficiaryStateCode) : "",
    mobile: entry.mobile ? String(entry.mobile).trim() : "",
    emailId: entry.emailId ? String(entry.emailId).trim() : "",
    isVerified: entry.isVerified !== undefined ? Boolean(entry.isVerified) : true,
    verifiedName: entry.verifiedName || entry.beneficiaryName,
    utrNumber: entry.utrNumber || (existingIdx >= 0 ? list[existingIdx].utrNumber : undefined),
    verifiedAt: entry.verifiedAt || (existingIdx >= 0 && list[existingIdx].verifiedAt ? list[existingIdx].verifiedAt : new Date().toISOString()),
    createdAt: existingIdx >= 0 && list[existingIdx].createdAt ? list[existingIdx].createdAt : new Date().toISOString(),
  };

  if (existingIdx >= 0) {
    list[existingIdx] = { ...list[existingIdx], ...fullEntry };
  } else {
    list.unshift(fullEntry);
  }

  all[userId] = list;
  writeStoredBeneficiaries(all);
  return fullEntry;
}

