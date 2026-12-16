import { Router, Request, Response } from "express";
import fs from "fs";
import path from "path";
import { prisma } from "../index";
import jwt from "jsonwebtoken";
import { transactionRateLimiter } from "../middleware/rateLimit";
import { formatSafeErrorMessage } from "../middleware/security";
import { logSystemActivity } from "./systemLogs";
import { syncPendingPgTransactionsOnce } from "../services/payoutCron";
import { distributeHierarchyMargin } from "../services/hierarchyCommissionEngine";
import { ensureServiceConfigSeed } from "../lib/ensureServiceConfigSeed";

const router = Router();

// In-memory store for PG callback webhook configuration if DB model isn't migrating
let configuredPgCallbackUrl = process.env.PG_WEBHOOK_URL || "";

export interface CardRateRule {
  id: string;
  method: string;
  network: string;
  cardType: string;
  classification: "Consumer" | "Business" | "Corporate" | string;
  chargePercent: number;
  newRate?: number | null; // Rate T0 (%)
  rateT1?: number | null;  // Rate T1 (%)
  status: "Active" | "Inactive";
}

export type PgGatewayKey = "pg1" | "pg2" | "pos";

export function normalizePgGateway(raw?: string | null): PgGatewayKey {
  const s = String(raw || "").trim().toLowerCase();
  if (s === "pos" || s === "service_pos" || s === "point_of_sale") {
    return "pos";
  }
  if (s === "pg2" || s === "cs_pg2" || s === "cs-pg2" || s.includes("chalo") || s === "v3" || s === "2") {
    return "pg2";
  }
  return "pg1";
}

// Configurable Default Card Rates for CO PG1 & CS PG2
const DEFAULT_BASE_PG_RULES: CardRateRule[] = [
  { id: "1", method: "CARD", network: "Any Network", cardType: "Credit", classification: "Consumer", chargePercent: 1.24, newRate: 2.0, rateT1: 1.8, status: "Active" },
  { id: "2", method: "CARD", network: "Any Network", cardType: "Credit", classification: "Business", chargePercent: 2.30, newRate: 3.0, rateT1: 2.8, status: "Active" },
  { id: "3", method: "CARD", network: "Any Network", cardType: "Credit", classification: "Corporate", chargePercent: 2.30, newRate: 3.0, rateT1: 2.8, status: "Active" },
  { id: "4", method: "CARD", network: "visa", cardType: "Credit", classification: "Consumer", chargePercent: 1.24, newRate: 2.0, rateT1: 1.8, status: "Active" },
  { id: "4b", method: "CARD", network: "visa", cardType: "Credit", classification: "Business", chargePercent: 2.30, newRate: 3.0, rateT1: 2.8, status: "Active" },
  { id: "4c", method: "CARD", network: "visa", cardType: "Credit", classification: "Corporate", chargePercent: 2.30, newRate: 3.0, rateT1: 2.8, status: "Active" },
  { id: "5", method: "CARD", network: "master", cardType: "Credit", classification: "Consumer", chargePercent: 1.24, newRate: 2.0, rateT1: 1.8, status: "Active" },
  { id: "5b", method: "CARD", network: "master", cardType: "Credit", classification: "Business", chargePercent: 2.30, newRate: 3.0, rateT1: 2.8, status: "Active" },
  { id: "5c", method: "CARD", network: "master", cardType: "Credit", classification: "Corporate", chargePercent: 2.30, newRate: 3.0, rateT1: 2.8, status: "Active" },
  { id: "pg_rupay_1", method: "CARD", network: "rupay", cardType: "Credit", classification: "Consumer", chargePercent: 1.24, newRate: 2.2, rateT1: 2.0, status: "Active" },
  { id: "pg_rupay_2", method: "CARD", network: "RUPAY", cardType: "Credit", classification: "Business", chargePercent: 2.30, newRate: 3.5, rateT1: 3.3, status: "Active" },
  { id: "pg_rupay_3", method: "CARD", network: "RUPAY", cardType: "Credit", classification: "Corporate", chargePercent: 2.30, newRate: 3.5, rateT1: 3.3, status: "Active" },
  { id: "pg_rupay_4", method: "CARD", network: "RUPAY", cardType: "Credit", classification: "ANY", chargePercent: 0.90, newRate: 2.2, rateT1: 2.0, status: "Active" },
  { id: "pg_rupay_5", method: "CARD", network: "RUPAY", cardType: "Prepaid", classification: "ANY", chargePercent: 2.30, newRate: 4.5, rateT1: 4.3, status: "Active" },
];

// Configurable Default POS Charge Matrix (Upstream Base Rates)
export const DEFAULT_BASE_POS_RULES: CardRateRule[] = [
  { id: "pos_1", method: "Card", network: "AMEX", cardType: "Credit", classification: "ANY", chargePercent: 2.30, newRate: null, rateT1: null, status: "Active" },
  { id: "pos_2", method: "Card", network: "DINERS CLUB", cardType: "Credit", classification: "ANY", chargePercent: 2.30, newRate: null, rateT1: null, status: "Active" },
  { id: "pos_3", method: "Card", network: "MASTERCARD", cardType: "Credit", classification: "ANY", chargePercent: 1.05, newRate: null, rateT1: null, status: "Active" },
  { id: "pos_4", method: "Card", network: "MASTERCARD", cardType: "Credit", classification: "Business", chargePercent: 3.00, newRate: null, rateT1: null, status: "Active" },
  { id: "pos_5", method: "Card", network: "MASTERCARD", cardType: "Credit", classification: "Classic", chargePercent: 1.05, newRate: null, rateT1: null, status: "Active" },
  { id: "pos_6", method: "Card", network: "MASTERCARD", cardType: "Credit", classification: "Platinum", chargePercent: 1.05, newRate: null, rateT1: null, status: "Active" },
  { id: "pos_7", method: "Card", network: "MASTERCARD", cardType: "Credit", classification: "Rewards", chargePercent: 1.05, newRate: null, rateT1: null, status: "Active" },
  { id: "pos_8", method: "Card", network: "MASTERCARD", cardType: "Prepaid", classification: "ANY", chargePercent: 3.00, newRate: null, rateT1: null, status: "Active" },
  { id: "pos_9", method: "Card", network: "OTHER", cardType: "Credit", classification: "ANY", chargePercent: 4.00, newRate: null, rateT1: null, status: "Active" },
  { id: "pos_10", method: "Card", network: "RUPAY", cardType: "Credit", classification: "ANY", chargePercent: 1.05, newRate: null, rateT1: null, status: "Active" },
  { id: "pos_10b", method: "Card", network: "RUPAY", cardType: "Credit", classification: "Consumer", chargePercent: 1.05, newRate: null, rateT1: null, status: "Active" },
  { id: "pos_11", method: "Card", network: "RUPAY", cardType: "Credit", classification: "Business", chargePercent: 3.00, newRate: null, rateT1: null, status: "Active" },
  { id: "pos_12", method: "Card", network: "RUPAY", cardType: "Credit", classification: "Classic", chargePercent: 1.05, newRate: null, rateT1: null, status: "Active" },
  { id: "pos_13", method: "Card", network: "RUPAY", cardType: "Credit", classification: "Platinum", chargePercent: 1.05, newRate: null, rateT1: null, status: "Active" },
  { id: "pos_14", method: "Card", network: "RUPAY", cardType: "Credit", classification: "Rewards", chargePercent: 1.05, newRate: null, rateT1: null, status: "Active" },
  { id: "pos_15", method: "Card", network: "RUPAY", cardType: "Prepaid", classification: "ANY", chargePercent: 3.00, newRate: null, rateT1: null, status: "Active" },
  { id: "pos_15b", method: "Card", network: "RUPAY", cardType: "Credit", classification: "ANY", chargePercent: 0.90, newRate: null, rateT1: null, status: "Active" },
  { id: "pos_16", method: "Card", network: "VISA", cardType: "Credit", classification: "ANY", chargePercent: 1.05, newRate: null, rateT1: null, status: "Active" },
  { id: "pos_17", method: "Card", network: "VISA", cardType: "Credit", classification: "Business", chargePercent: 3.00, newRate: 3.45, rateT1: 3.25, status: "Active" },
  { id: "pos_18", method: "Card", network: "VISA", cardType: "Credit", classification: "Classic", chargePercent: 1.05, newRate: null, rateT1: null, status: "Active" },
  { id: "pos_19", method: "Card", network: "VISA", cardType: "Credit", classification: "Platinum", chargePercent: 1.05, newRate: null, rateT1: null, status: "Active" },
  { id: "pos_20", method: "Card", network: "VISA", cardType: "Credit", classification: "Rewards", chargePercent: 1.05, newRate: null, rateT1: null, status: "Active" },
  { id: "pos_21", method: "Card", network: "VISA", cardType: "Prepaid", classification: "ANY", chargePercent: 3.00, newRate: null, rateT1: null, status: "Active" },
  { id: "pos_22", method: "UPI", network: "UPI", cardType: "UPI", classification: "ANY", chargePercent: 5.00, newRate: null, rateT1: null, status: "Active" },
];

export let PG_CARD_DEFAULT_RATES: CardRateRule[] = DEFAULT_BASE_PG_RULES.map((r) => ({ ...r }));
export let PG2_CARD_DEFAULT_RATES: CardRateRule[] = DEFAULT_BASE_PG_RULES.map((r) => ({ ...r }));
export let POS_CARD_DEFAULT_RATES: CardRateRule[] = DEFAULT_BASE_POS_RULES.map((r) => ({ ...r }));

const DATA_DIR = path.resolve(__dirname, "../../data");
const PG_RATES_FILE = path.join(DATA_DIR, "pg_card_rates.json");
const PG2_RATES_FILE = path.join(DATA_DIR, "pg2_card_rates.json");
const POS_RATES_FILE = path.join(DATA_DIR, "pos_card_rates.json");
const PG_HIERARCHY_RATES_FILE = path.join(DATA_DIR, "pg_hierarchy_rates.json");
const PG2_HIERARCHY_RATES_FILE = path.join(DATA_DIR, "pg2_hierarchy_rates.json");
const POS_HIERARCHY_RATES_FILE = path.join(DATA_DIR, "pos_hierarchy_rates.json");

function loadRatesFile(filePath: string, fallback: CardRateRule[]): CardRateRule[] {
  try {
    if (fs.existsSync(filePath)) {
      const content = fs.readFileSync(filePath, "utf-8");
      const parsed = JSON.parse(content);
      if (Array.isArray(parsed) && parsed.length > 0) {
        // Strict Rule: all cards are Credit, never Debit ("card type sare credit honge khi debit ni aaega")
        const cleanParsed = parsed.map((r: CardRateRule) => ({
          ...r,
          cardType: String(r.cardType || "").toLowerCase() === "debit" ? "Credit" : (r.cardType || "Credit"),
        }));
        const existingKeys = new Set(
          cleanParsed.map((r: CardRateRule) =>
            `${String(r.network).toLowerCase()}_${String(r.cardType).toLowerCase()}_${String(r.classification).toLowerCase()}`
          )
        );
        const merged = [...cleanParsed];
        for (const fb of fallback) {
          const key = `${String(fb.network).toLowerCase()}_${String(fb.cardType).toLowerCase()}_${String(fb.classification).toLowerCase()}`;
          if (!existingKeys.has(key)) {
            merged.push({ ...fb });
            existingKeys.add(key);
          }
        }
        return merged.map((r: CardRateRule) => ({
          ...r,
          cardType: String(r.cardType || "").toLowerCase() === "debit" ? "Credit" : (r.cardType || "Credit"),
        }));
      }
    }
  } catch (e) {
    console.warn(`Failed to load persisted PG card rates from ${filePath}:`, e);
  }
  return fallback;
}

function persistRatesFile(filePath: string, rules: CardRateRule[]) {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    fs.writeFileSync(filePath, JSON.stringify(rules, null, 2), "utf-8");
  } catch (e) {
    console.warn(`Failed to persist PG card rates to ${filePath}:`, e);
  }
}

export function loadPersistedPgRates() {
  PG_CARD_DEFAULT_RATES = loadRatesFile(PG_RATES_FILE, PG_CARD_DEFAULT_RATES);
  PG2_CARD_DEFAULT_RATES = loadRatesFile(
    PG2_RATES_FILE,
    PG_CARD_DEFAULT_RATES.map((r) => ({ ...r }))
  );
  POS_CARD_DEFAULT_RATES = loadRatesFile(POS_RATES_FILE, POS_CARD_DEFAULT_RATES);

  persistRatesFile(PG_RATES_FILE, PG_CARD_DEFAULT_RATES);
  persistRatesFile(PG2_RATES_FILE, PG2_CARD_DEFAULT_RATES);
}

export function persistPgRates(gateway: PgGatewayKey = "pg1") {
  if (gateway === "pos") {
    persistRatesFile(POS_RATES_FILE, POS_CARD_DEFAULT_RATES);
  } else if (gateway === "pg2") {
    persistRatesFile(PG2_RATES_FILE, PG2_CARD_DEFAULT_RATES);
  } else {
    persistRatesFile(PG_RATES_FILE, PG_CARD_DEFAULT_RATES);
  }
}

export function getGatewayDefaultRates(gateway: PgGatewayKey = "pg1"): CardRateRule[] {
  const mapRule = (r: CardRateRule): CardRateRule => ({
    ...r,
    cardType: String(r.cardType || "").toLowerCase() === "debit" ? "Credit" : (r.cardType || "Credit"),
  });
  if (gateway === "pos") return POS_CARD_DEFAULT_RATES.map(mapRule);
  const rates = gateway === "pg2" ? PG2_CARD_DEFAULT_RATES : PG_CARD_DEFAULT_RATES;
  return rates.map(mapRule);
}

// Hierarchical Card Rates per role (super_distributor -> master_distributor -> distributor -> retailer)
export type HierarchyRateValue = number | { t0?: number | null; t1?: number | null; rateT0?: number | null; rateT1?: number | null };

export let PG_HIERARCHY_RATES: Record<string, Record<string, HierarchyRateValue>> = {
  super_distributor: {},
  master_distributor: {},
  distributor: {},
  retailer: {},
};

export let PG2_HIERARCHY_RATES: Record<string, Record<string, HierarchyRateValue>> = {
  super_distributor: {},
  master_distributor: {},
  distributor: {},
  retailer: {},
};

export let POS_HIERARCHY_RATES: Record<string, Record<string, HierarchyRateValue>> = {
  super_distributor: {},
  master_distributor: {},
  distributor: {},
  retailer: {},
};

// Persist user card overrides using __dirname to guarantee same directory resolution regardless of process cwd
const USER_CARD_OVERRIDES_FILE = path.join(DATA_DIR, "user_card_overrides.json");
export let USER_CARD_OVERRIDES: Record<string, Record<string, Record<string, { t0?: number | null; t1?: number | null }>>> = {};

export function loadUserCardOverrides() {
  try {
    if (fs.existsSync(USER_CARD_OVERRIDES_FILE)) {
      const content = fs.readFileSync(USER_CARD_OVERRIDES_FILE, "utf-8");
      USER_CARD_OVERRIDES = JSON.parse(content) || {};
    }
  } catch (e) {
    console.warn("Failed to load user card overrides:", e);
  }
}

export function persistUserCardOverrides() {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    fs.writeFileSync(USER_CARD_OVERRIDES_FILE, JSON.stringify(USER_CARD_OVERRIDES, null, 2), "utf-8");
  } catch (e) {
    console.warn("Failed to persist user card overrides:", e);
  }
}
loadUserCardOverrides();

export function parseHierarchyEntry(entry: any): { t0: number | null; t1: number | null } {
  if (entry == null) return { t0: null, t1: null };
  if (typeof entry === "number") {
    return { t0: isNaN(entry) ? null : entry, t1: null };
  }
  if (typeof entry === "object") {
    const rawT0 = entry.t0 != null ? entry.t0 : (entry.rateT0 != null ? entry.rateT0 : entry.downlineRate);
    const rawT1 = entry.t1 != null ? entry.t1 : (entry.rateT1 != null ? entry.rateT1 : entry.downlineRateT1);
    const t0 = rawT0 != null && rawT0 !== "" ? Number(rawT0) : null;
    const t1 = rawT1 != null && rawT1 !== "" ? Number(rawT1) : null;
    return {
      t0: t0 != null && !isNaN(t0) ? t0 : null,
      t1: t1 != null && !isNaN(t1) ? t1 : null,
    };
  }
  const n = parseFloat(String(entry));
  return { t0: isNaN(n) ? null : n, t1: null };
}

function loadHierarchyFile(filePath: string): Record<string, Record<string, HierarchyRateValue>> {
  try {
    if (fs.existsSync(filePath)) {
      const content = fs.readFileSync(filePath, "utf-8");
      const parsed = JSON.parse(content);
      if (parsed && typeof parsed === "object") {
        return {
          super_distributor: parsed.super_distributor || {},
          master_distributor: parsed.master_distributor || {},
          distributor: parsed.distributor || {},
          retailer: parsed.retailer || {},
        };
      }
    }
  } catch (e) {
    console.warn(`Failed to load hierarchy PG rates from ${filePath}:`, e);
  }
  return { super_distributor: {}, master_distributor: {}, distributor: {}, retailer: {} };
}

export function loadPersistedHierarchyRates() {
  PG_HIERARCHY_RATES = loadHierarchyFile(PG_HIERARCHY_RATES_FILE);
  PG2_HIERARCHY_RATES = loadHierarchyFile(PG2_HIERARCHY_RATES_FILE);
  POS_HIERARCHY_RATES = loadHierarchyFile(POS_HIERARCHY_RATES_FILE);
}

export function persistHierarchyRates(gateway: PgGatewayKey = "pg1") {
  const filePath =
    gateway === "pos"
      ? POS_HIERARCHY_RATES_FILE
      : gateway === "pg2"
      ? PG2_HIERARCHY_RATES_FILE
      : PG_HIERARCHY_RATES_FILE;
  const data =
    gateway === "pos"
      ? POS_HIERARCHY_RATES
      : gateway === "pg2"
      ? PG2_HIERARCHY_RATES
      : PG_HIERARCHY_RATES;
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), "utf-8");
  } catch (e) {
    console.warn("Failed to persist hierarchy PG rates:", e);
  }
}

loadPersistedPgRates();
loadPersistedHierarchyRates();

export function getRoleHierarchyCardRates(roleKey: string, gateway: PgGatewayKey = "pg1") {
  const rk = roleKey.toLowerCase().replace(/[\s-]/g, "_");
  const baseRules = getGatewayDefaultRates(gateway);
  const hierMap =
    gateway === "pos"
      ? POS_HIERARCHY_RATES
      : gateway === "pg2"
      ? PG2_HIERARCHY_RATES
      : PG_HIERARCHY_RATES;

  return baseRules.map((rule) => {
    // Admin Rates (Floor for Super Distributor)
    const adminT0 =
      rule.newRate != null && !isNaN(Number(rule.newRate)) && Number(rule.newRate) > 0
        ? Number(rule.newRate)
        : Number(rule.chargePercent);
    const adminT1 =
      rule.rateT1 != null && !isNaN(Number(rule.rateT1)) && Number(rule.rateT1) > 0
        ? Number(rule.rateT1)
        : null;

    // Super distributor inherited from Admin
    const sdEntry = parseHierarchyEntry(hierMap.super_distributor?.[rule.id]);
    const sdDownlineT0 = sdEntry.t0 != null ? Math.max(adminT0, sdEntry.t0) : adminT0;
    const sdDownlineT1 = sdEntry.t1 != null ? (adminT1 != null ? Math.max(adminT1, sdEntry.t1) : sdEntry.t1) : adminT1;

    // Master distributor inherited from Super Distributor
    const mdEntry = parseHierarchyEntry(hierMap.master_distributor?.[rule.id]);
    const mdDownlineT0 = mdEntry.t0 != null ? Math.max(sdDownlineT0, mdEntry.t0) : sdDownlineT0;
    const mdDownlineT1 = mdEntry.t1 != null ? (sdDownlineT1 != null ? Math.max(sdDownlineT1, mdEntry.t1) : mdEntry.t1) : sdDownlineT1;

    // Distributor inherited from Master Distributor
    const distEntry = parseHierarchyEntry(hierMap.distributor?.[rule.id]);
    const distDownlineT0 = distEntry.t0 != null ? Math.max(mdDownlineT0, distEntry.t0) : mdDownlineT0;
    const distDownlineT1 = distEntry.t1 != null ? (mdDownlineT1 != null ? Math.max(mdDownlineT1, distEntry.t1) : mdEntry.t1) : mdDownlineT1;

    // Retailer inherited from Distributor
    const retEntry = parseHierarchyEntry(hierMap.retailer?.[rule.id]);
    const retDownlineT0 = retEntry.t0 != null ? Math.max(distDownlineT0, retEntry.t0) : distDownlineT0;
    const retDownlineT1 = retEntry.t1 != null ? (distDownlineT1 != null ? Math.max(distDownlineT1, retEntry.t1) : retEntry.t1) : distDownlineT1;

    let myChargeT0 = adminT0;
    let myChargeT1 = adminT1;
    let downlineRole: string | null = null;
    let downlineRateT0: number = sdDownlineT0;
    let downlineRateT1: number | null = sdDownlineT1;

    if (rk === "super_distributor") {
      myChargeT0 = adminT0;
      myChargeT1 = adminT1;
      downlineRole = "super_distributor";
      downlineRateT0 = sdDownlineT0;
      downlineRateT1 = sdDownlineT1;
    } else if (rk === "master_distributor") {
      myChargeT0 = sdDownlineT0;
      myChargeT1 = sdDownlineT1;
      downlineRole = "master_distributor";
      downlineRateT0 = mdDownlineT0;
      downlineRateT1 = mdDownlineT1;
    } else if (rk === "distributor") {
      myChargeT0 = mdDownlineT0;
      myChargeT1 = mdDownlineT1;
      downlineRole = "distributor";
      downlineRateT0 = distDownlineT0;
      downlineRateT1 = distDownlineT1;
    } else if (rk === "retailer") {
      myChargeT0 = distDownlineT0;
      myChargeT1 = distDownlineT1;
      downlineRole = "retailer";
      downlineRateT0 = retDownlineT0;
      downlineRateT1 = retDownlineT1;
    } else {
      myChargeT0 = adminT0;
      myChargeT1 = adminT1;
      downlineRole = "super_distributor";
      downlineRateT0 = sdDownlineT0;
      downlineRateT1 = sdDownlineT1;
    }

    const marginT0 = Math.max(0, Math.round((downlineRateT0 - myChargeT0) * 100) / 100);
    const marginT1 =
      downlineRateT1 != null && myChargeT1 != null
        ? Math.max(0, Math.round((downlineRateT1 - myChargeT1) * 100) / 100)
        : 0;

    return {
      id: rule.id,
      ruleId: rule.id,
      method: rule.method,
      network: rule.network,
      cardType: rule.cardType,
      classification: rule.classification,
      status: rule.status,
      currentRole: rk,
      baseCharge: rule.chargePercent,
      myCharge: myChargeT0,
      myChargeT0,
      myChargeT1,
      downlineRole,
      downlineRate: downlineRateT0,
      rateT0: downlineRateT0,
      rateT1: downlineRateT1,
      downlineRateT0,
      downlineRateT1,
      marginPercent: marginT0,
      marginT0,
      marginT1,
    };
  });
}

export function normalizeCardAttributes(rawNetwork?: string, rawCardType?: string, rawClassification?: string) {
  let net = String(rawNetwork || "").trim().toLowerCase();
  let type = String(rawCardType || "").trim().toLowerCase();
  let cls = String(rawClassification || "").trim().toLowerCase();

  const fullText = `${net} ${type} ${cls}`.toLowerCase();

  // Normalize Network
  if (fullText.includes("rupay")) net = "rupay";
  else if (fullText.includes("visa")) net = "visa";
  else if (fullText.includes("master") || fullText.includes("mc")) net = "mastercard";
  else if (fullText.includes("amex") || fullText.includes("american")) net = "amex";
  else if (fullText.includes("diners")) net = "diners club";
  else if (fullText.includes("upi")) net = "upi";
  else if (!net || net === "card" || net === "any" || net === "any network") net = "";

  // Normalize Card Type (Prepaid, UPI, Credit preserved; only Debit maps to Credit)
  if (fullText.includes("prepaid") || fullText.includes("ppc")) type = "prepaid";
  else if (fullText.includes("upi")) type = "upi";
  else if (fullText.includes("debit") || fullText.includes("dc")) type = "credit";
  else if (fullText.includes("credit") || fullText.includes("cc")) type = "credit";
  else if (!type || type === "card" || type === "any") type = "credit";

  // Normalize Classification (Strict word boundaries to prevent 'ecommerce'/'commerce' matching 'comm')
  if (/\b(corporate|corp)\b/i.test(cls)) {
    cls = "corporate";
  } else if (/\b(business|commercial|b2b)\b/i.test(cls)) {
    cls = "business";
  } else if (/\b(classic)\b/i.test(cls)) {
    cls = "classic";
  } else if (/\b(platinum|plat)\b/i.test(cls)) {
    cls = "platinum";
  } else if (/\b(rewards?|signature|infinite|world|magnus|regalia)\b/i.test(cls)) {
    cls = "rewards";
  } else {
    cls = "consumer";
  }

  return { network: net, cardType: type, classification: cls };
}

export interface DetectedCardInfo {
  network: "visa" | "master" | "rupay" | "amex" | "diners" | "unknown";
  cardType: "credit";
  classification: "consumer" | "business" | "corporate" | "classic" | "platinum" | "any";
  brandName: string;
  fullLabel: string;
  maskedCard?: string;
  isValidLength: boolean;
}

export function detectCardDetailsFromNumber(cardNumberInput: string, manualClassification?: string): DetectedCardInfo {
  const digits = String(cardNumberInput || "").replace(/\D/g, "");
  let network: DetectedCardInfo["network"] = "unknown";
  let brandName = "Card";
  let cardType: DetectedCardInfo["cardType"] = "credit";
  let classification: DetectedCardInfo["classification"] = "consumer";

  if (digits.startsWith("4")) {
    network = "visa";
    brandName = "VISA";
  } else if (/^(5[1-5]|222[1-9]|22[3-9]\d|2[3-6]\d{2}|27[01]\d|2720)/.test(digits)) {
    network = "master";
    brandName = "Mastercard";
  } else if (/^(60|65|81|82|508|353|356)/.test(digits)) {
    network = "rupay";
    brandName = "RuPay";
  } else if (/^3[47]/.test(digits)) {
    network = "amex";
    brandName = "AMEX";
  } else if (/^3(0[0-5]|[68])/.test(digits)) {
    network = "diners";
    brandName = "Diners Club";
  }

  // Strict Rule: All cards are Credit ("card type sare credit honge khi debit ni aaega")
  cardType = "credit";

  // Check manual classification override if explicitly specified (e.g. from UI dropdown or quote)
  const normManual = manualClassification ? manualClassification.toLowerCase().trim() : "";
  if (normManual === "business" || normManual === "corporate") {
    classification = normManual as "business" | "corporate";
  } else if (normManual === "consumer") {
    classification = "consumer";
  } else {
    // BIN ranges for Commercial, Corporate & Business Cards
    if (network === "rupay") {
      if (/^(652150|652850|607|608)/.test(digits)) {
        classification = "business";
      } else {
        classification = "consumer";
      }
    } else if (network === "visa") {
      if (/^(4008|4026|4123|4242|4312|4465|4697|4782|4052|4111|4213|4375|4514|4844|4854|4862|4908)/.test(digits)) {
        classification = "business";
      } else {
        classification = "consumer";
      }
    } else if (network === "master") {
      if (/^(5108|5228|5312|5424|5521|5573|5181|5242|5289|5353|5412|5555)/.test(digits)) {
        classification = "business";
      } else {
        classification = "consumer";
      }
    }
  }

  const fullLabel = `${brandName} Credit (${classification === "consumer" ? "Consumer" : classification === "business" ? "Business" : classification === "corporate" ? "Corporate" : "Consumer"})`;

  const maskedCard =
    digits.length >= 10
      ? `${digits.slice(0, 6)}******${digits.slice(-4)}`
      : digits.length >= 6
      ? `${digits.slice(0, 6)}******`
      : digits;

  return {
    network,
    cardType,
    classification,
    brandName,
    fullLabel,
    maskedCard,
    isValidLength: digits.length >= 15 && digits.length <= 19,
  };
}

export function calculatePgCardCharge(
  amount: number,
  classificationOrOptions?: string | {
    network?: string;
    classification?: string;
    cardType?: string;
    targetRole?: string;
    settlementType?: string;
    gateway?: PgGatewayKey;
    userId?: string;
  },
  userOverrideRate?: number | null
): { ratePercent: number; chargeAmount: number; netAmount: number; settlementType: "T0" | "T1"; rateFound: boolean } {
  let requestedSettlementType: "T0" | "T1" = "T0";
  let gateway: PgGatewayKey = "pg1";
  let optUserId: string | undefined = undefined;
  if (typeof classificationOrOptions === "object" && classificationOrOptions !== null) {
    if (String(classificationOrOptions.settlementType || "").toUpperCase() === "T1") {
      requestedSettlementType = "T1";
    }
    if (classificationOrOptions.gateway) {
      gateway = normalizePgGateway(classificationOrOptions.gateway);
    }
    if (classificationOrOptions.userId) {
      optUserId = classificationOrOptions.userId;
    }
  }

  // Check if user has granular card overrides configured for this gateway
  const hasUserGranularRules = Boolean(optUserId && USER_CARD_OVERRIDES[optUserId]?.[gateway] && Object.keys(USER_CARD_OVERRIDES[optUserId][gateway]).length > 0);

  // If user has specific granular card rules, granular overrides take precedence over legacy single-slab override
  const hasExplicitOverride =
    !hasUserGranularRules && userOverrideRate != null && Number.isFinite(Number(userOverrideRate)) && Number(userOverrideRate) >= 0;
  let ratePercent = hasExplicitOverride ? Number(userOverrideRate) : 0;
  let rateFound = hasExplicitOverride;
  if (!hasExplicitOverride) {
    let rawNetwork = "";
    let rawClassification = "";
    let rawCardType = "";
    let targetRole = "";

    if (typeof classificationOrOptions === "object" && classificationOrOptions !== null) {
      rawNetwork = String(classificationOrOptions.network || "").trim();
      rawClassification = String(classificationOrOptions.classification || "").trim();
      rawCardType = String(classificationOrOptions.cardType || "").trim();
      targetRole = String(classificationOrOptions.targetRole || "").trim().toLowerCase();
    } else {
      const inputStr = String(classificationOrOptions || "").trim();
      rawClassification = inputStr;
    }

    const norm = normalizeCardAttributes(rawNetwork, rawCardType, rawClassification);
    const network = norm.network;
    const cardType = norm.cardType;
    const classification = norm.classification;

    // Determine rules source: targetRole hierarchy rates if provided, otherwise default base rates
    let rules = getGatewayDefaultRates(gateway).map((r) => {
      let eff = Number(r.chargePercent);
      if (requestedSettlementType === "T1") {
        if (r.rateT1 != null && !isNaN(Number(r.rateT1)) && Number(r.rateT1) > 0) {
          eff = Number(r.rateT1);
        } else if (r.newRate != null && !isNaN(Number(r.newRate)) && Number(r.newRate) > 0) {
          eff = Number(r.newRate);
        }
      } else {
        if (r.newRate != null && !isNaN(Number(r.newRate)) && Number(r.newRate) > 0) {
          eff = Number(r.newRate);
        }
      }
      return {
        id: r.id,
        method: r.method,
        network: r.network,
        cardType: r.cardType,
        classification: r.classification,
        status: r.status,
        effectiveRate: eff,
      };
    });

    if (targetRole && ["super_distributor", "master_distributor", "distributor", "retailer"].includes(targetRole)) {
      try {
        const hier = getRoleHierarchyCardRates(targetRole, gateway);
        if (hier && hier.length > 0) {
          rules = hier.map((h) => {
            let eff: number;
            if (requestedSettlementType === "T1") {
              if (h.rateT1 != null && !isNaN(Number(h.rateT1)) && Number(h.rateT1) > 0) {
                eff = Number(h.rateT1);
              } else if (h.myChargeT1 != null && !isNaN(Number(h.myChargeT1)) && Number(h.myChargeT1) > 0) {
                eff = Number(h.myChargeT1);
              } else if (h.rateT0 != null && !isNaN(Number(h.rateT0)) && Number(h.rateT0) > 0) {
                eff = Number(h.rateT0);
              } else {
                eff = Number(h.myChargeT0 != null ? h.myChargeT0 : h.myCharge);
              }
            } else {
              // T0 settlement requested
              if (h.rateT0 != null && !isNaN(Number(h.rateT0)) && Number(h.rateT0) > 0) {
                eff = Number(h.rateT0);
              } else {
                eff = Number(h.myChargeT0 != null ? h.myChargeT0 : h.myCharge);
              }
            }
            return {
              id: h.ruleId,
              method: h.method,
              network: h.network,
              cardType: h.cardType,
              classification: h.classification,
              status: h.status,
              effectiveRate: eff,
            };
          });
        }
      } catch (_) {}
    }

    if (optUserId && USER_CARD_OVERRIDES[optUserId]?.[gateway]) {
      const userRules = USER_CARD_OVERRIDES[optUserId][gateway];
      rules = rules.map((r) => {
        const uRule = userRules[r.id];
        if (uRule) {
          let customRate: number | null = null;
          if (requestedSettlementType === "T1" && uRule.t1 != null && !isNaN(Number(uRule.t1)) && Number(uRule.t1) > 0) {
            customRate = Number(uRule.t1);
          } else if (uRule.t0 != null && !isNaN(Number(uRule.t0)) && Number(uRule.t0) > 0) {
            customRate = Number(uRule.t0);
          }
          if (customRate !== null) {
            return { ...r, effectiveRate: customRate };
          }
        }
        return r;
      });
    }

    const isConsumer = !classification || ["consumer", "retail", "personal", "standard", "classic", "platinum", "rewards", "any"].includes(classification.toLowerCase());
    const isBusiness = classification.toLowerCase() === "business";
    const isCorporate = classification.toLowerCase() === "corporate";

    const matchesNetwork = (ruleNet?: string, targetNet?: string): boolean => {
      const rn = String(ruleNet || "").toLowerCase().trim();
      const tn = String(targetNet || "").toLowerCase().trim();
      if (!rn || !tn) return false;
      if (rn === "any network" || rn === "any" || tn === "any network" || tn === "any") return true;
      if (rn === tn) return true;
      if ((rn === "master" || rn === "mastercard" || rn === "mc") && (tn === "master" || tn === "mastercard" || tn === "mc")) return true;
      if ((rn === "visa" || rn === "vi") && (tn === "visa" || tn === "vi")) return true;
      if ((rn === "rupay" || rn === "rup") && (tn === "rupay" || tn === "rup")) return true;
      if ((rn === "amex" || rn === "american express") && (tn === "amex" || tn === "american express")) return true;
      if ((rn === "diners" || rn === "diners club") && (tn === "diners" || tn === "diners club")) return true;
      return false;
    };

    const isSpecificNetworkMatch = (ruleNet?: string, targetNet?: string): boolean => {
      const rn = String(ruleNet || "").toLowerCase().trim();
      if (rn === "any network" || rn === "any" || !rn) return false;
      return matchesNetwork(rn, targetNet);
    };

    const matchesCardType = (ruleType?: string, targetType?: string): boolean => {
      const rt = String(ruleType || "").toLowerCase().trim();
      const tt = String(targetType || "").toLowerCase().trim();
      if (rt === "any" || !rt || tt === "any" || !tt) return true;
      if (rt === tt) return true;
      if ((rt === "credit" || rt === "debit") && (tt === "credit" || tt === "debit")) return true;
      return false;
    };

    const matchesExactClass = (ruleClass: string, targetClass: string) => {
      const rc = (ruleClass || "").toLowerCase().trim();
      const tc = (targetClass || "").toLowerCase().trim();
      if (!rc || rc === "any" || !tc || tc === "any") return false;
      if (rc === tc) return true;
      if (rc === "business" && isBusiness) return true;
      if (rc === "corporate" && isCorporate) return true;
      if (rc === "consumer" && isConsumer && !["business", "corporate"].includes(tc)) return true;
      return false;
    };

    const matchesClass = (ruleClass: string, targetClass: string) => {
      const rc = (ruleClass || "").toLowerCase().trim();
      const tc = (targetClass || "").toLowerCase().trim();
      if (rc === "any" || !rc) return true;
      if (rc === tc) return true;
      if (rc === "consumer" && isConsumer) return true;
      if (rc === "business" && isBusiness) return true;
      if (rc === "corporate" && isCorporate) return true;
      return false;
    };

    // Matching Priority Hierarchy (Exact matches strictly prioritized over wildcard/ANY):
    // 1. Strict Exact: Specific Network + CardType + Classification (e.g. visa + Credit + Business)
    let matched = (network && cardType && classification)
      ? rules.find(
          (r) =>
            r.status === "Active" &&
            isSpecificNetworkMatch(r.network, network) &&
            matchesCardType(r.cardType, cardType) &&
            matchesExactClass(r.classification, classification)
        )
      : null;

    // 1b. If target is Business/Corporate, check "Any Network" + CardType + Exact Business/Corporate
    // BEFORE falling back to Specific Network with ANY or Consumer classification
    if (!matched && (isBusiness || isCorporate) && cardType) {
      matched = rules.find(
        (r) =>
          r.status === "Active" &&
          (r.network.toLowerCase() === "any network" || r.network.toLowerCase() === "any") &&
          matchesCardType(r.cardType, cardType) &&
          matchesExactClass(r.classification, classification)
      );
    }

    // 2. Exact Specific Network + Exact CardType + Matching Classification
    // (Ensure Business/Corporate never matches a Consumer-only rule)
    if (!matched && network && cardType) {
      matched = rules.find(
        (r) =>
          r.status === "Active" &&
          isSpecificNetworkMatch(r.network, network) &&
          matchesCardType(r.cardType, cardType) &&
          (r.classification.toLowerCase() === "any" || !r.classification || matchesClass(r.classification, classification))
      );
    }

    // 3. Exact Specific Network + ANY CardType + Exact Classification
    if (!matched && network && classification) {
      matched = rules.find(
        (r) =>
          r.status === "Active" &&
          isSpecificNetworkMatch(r.network, network) &&
          matchesExactClass(r.classification, classification)
      );
    }

    // 4. Exact Specific Network + ANY CardType + ANY Classification
    if (!matched && network) {
      matched =
        rules.find(
          (r) =>
            r.status === "Active" &&
            isSpecificNetworkMatch(r.network, network) &&
            (r.classification.toLowerCase() === "any" || !r.classification)
        ) ||
        rules.find((r) => r.status === "Active" && isSpecificNetworkMatch(r.network, network));
    }

    // 5. UPI method/cardType match
    if (!matched && (cardType === "upi" || network === "upi")) {
      matched = rules.find(
        (r) => r.status === "Active" && (r.method.toUpperCase() === "UPI" || r.cardType.toUpperCase() === "UPI")
      );
    }

    // 6. ANY Network + Exact CardType + Classification
    if (!matched && cardType) {
      matched = rules.find(
        (r) =>
          r.status === "Active" &&
          (r.network.toLowerCase() === "any network" || r.network.toLowerCase() === "any") &&
          matchesCardType(r.cardType, cardType) &&
          matchesClass(r.classification, classification)
      );
    }

    // 7. ANY Network + ANY CardType + Classification
    if (!matched && classification) {
      matched = rules.find(
        (r) =>
          r.status === "Active" &&
          (r.network.toLowerCase() === "any network" || r.network.toLowerCase() === "any") &&
          matchesClass(r.classification, classification)
      );
    }

    // 8. ANY Network + Exact CardType
    if (!matched && cardType) {
      matched = rules.find(
        (r) =>
          r.status === "Active" &&
          (r.network.toLowerCase() === "any network" || r.network.toLowerCase() === "any") &&
          matchesCardType(r.cardType, cardType)
      );
    }

    // 9. Default fallback: Any Network + Consumer, or first active rule
    if (!matched) {
      matched =
        rules.find(
          (r) =>
            r.status === "Active" &&
            (r.network.toLowerCase() === "any network" || r.network.toLowerCase() === "any") &&
            r.classification.toLowerCase() === "consumer"
        ) ||
        rules.find((r) => r.status === "Active");
    }

    if (matched) {
      rateFound = true;
      ratePercent = matched.effectiveRate;
    } else {
      rateFound = false;
      ratePercent = 0;
    }
  }
  const chargeAmount = Math.round(((amount * ratePercent) / 100) * 100) / 100;
  const netAmount = Math.max(0, Math.round((amount - chargeAmount) * 100) / 100);
  return { ratePercent, chargeAmount, netAmount, settlementType: requestedSettlementType, rateFound };
}

function getValidPgUpstreamUrl(): string {
  let url = (
    process.env.PG_BASE_URL ||
    process.env.ABHEEPAY_BASE_URL ||
    process.env.ABHEEPAY_API_URL ||
    process.env.PAYOUT_UPSTREAM_URL ||
    "https://api.abheepay.com"
  ).trim();

  if (!url || url.includes("<") || url.includes(">") || url.includes("your-payout-provider")) {
    url = "https://api.abheepay.com";
  }
  try {
    const parsed = new URL(url);
    if (!parsed.protocol.startsWith("http")) {
      url = "https://api.abheepay.com";
    }
  } catch {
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

  if (clientId) {
    headers["x-client-id"] = clientId;
  }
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

// Helper to extract authenticated user ID from request (JWT bearer or API client header)
async function getUserIdFromRequest(req: Request): Promise<string | null> {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith("Bearer ")) {
    const token = authHeader.split(" ")[1];
    const backendSecret = process.env.BACKEND_JWT_SECRET || "dev_backend_secret_change_me";
    try {
      const decoded = jwt.verify(token, backendSecret) as { sub?: string };
      if (decoded?.sub) return decoded.sub;
    } catch {
      // Token invalid or expired
    }
  }

  // Check custom client auth header if present
  const clientHeader = (req.headers["x-user-id"] || req.headers["x-client-id"]) as string;
  if (clientHeader) {
    const user = await prisma.authUser.findUnique({ where: { userId: clientHeader } });
    if (user && user.isActive) return user.userId;
  }

  // Fallback to first available active user in DB for seamless local testing
  const fallbackUser = await prisma.authUser.findFirst({
    where: { isActive: true },
    select: { userId: true },
  });
  return fallbackUser?.userId || null;
}

// ─── 0. GET /api/client/pg/server-ip ──────────────────────────────────────────
// Helper endpoint to check outbound server IP for AbheePay gateway IP whitelisting
router.get("/server-ip", async (_req: Request, res: Response) => {
  try {
    const ipRes = await fetch("https://api.ipify.org?format=json");
    const ipJson: any = await ipRes.json();
    res.json({ success: true, ip: ipJson.ip });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message || "Failed to resolve outbound server IP" });
  }
});

// ─── 0b. GET /api/client/pg/quote ─────────────────────────────────────────────
// Dynamic Live Charge Quote preview for Payment Gateway orders before payment
router.get("/quote", async (req: Request, res: Response) => {
  try {
    const userId = (req as any).userId || (await getUserIdFromRequest(req));
    const amount = parseFloat(String(req.query.amount || 0));
    const rawGateway = String(req.query.gateway || "pg1");
    const gateway = normalizePgGateway(rawGateway);

    let userSettlementType: "T0" | "T1" = "T0";
    if (userId) {
      try {
        const uSet = await prisma.userSettlementSetting.findUnique({
          where: { userId },
        });
        if (uSet?.settlementType?.toUpperCase() === "T1") {
          userSettlementType = "T1";
        }
      } catch (_) {}
    }

    const requestedSettlementParam = req.query.settlementType ? String(req.query.settlementType).toUpperCase() : null;
    const settlementType: "T0" | "T1" = requestedSettlementParam === "T0" || requestedSettlementParam === "T1"
      ? (requestedSettlementParam as "T0" | "T1")
      : userSettlementType;

    if (isNaN(amount) || amount <= 0) {
      return res.status(400).json({ success: false, message: "Valid positive amount is required." });
    }

    const rawCardNumber = String(req.query.cardNumber || req.query.bin || "").replace(/\D/g, "");
    let network = String(req.query.network || "").toLowerCase();
    let cardType = String(req.query.cardType || "").toLowerCase();
    let classification = String(req.query.classification || "").toLowerCase();
    let cardInfo: DetectedCardInfo | null = null;

    if (rawCardNumber.length >= 1) {
      cardInfo = detectCardDetailsFromNumber(rawCardNumber, classification);
      if (!network && cardInfo.network !== "unknown") network = cardInfo.network;
      if (!cardType) cardType = cardInfo.cardType;
      if (!classification) classification = cardInfo.classification;
    }

    if (!cardType) cardType = "credit";
    if (!classification) classification = "consumer";

    let userRole = "retailer";
    let overrideRate: number | null = null;

    if (userId) {
      const userRoleRow = await prisma.userRole.findFirst({
        where: { userId },
      });
      if (userRoleRow?.role) {
        userRole = userRoleRow.role.toLowerCase();
      }

      try {
        const override = await prisma.userCommissionOverride.findFirst({
          where: {
            targetUserId: userId,
            serviceKey: { in: [gateway, "pg", "pg1", "pg2", "co_pg1", "cs_pg2"] },
            isActive: true,
          },
        });
        if (override && override.chargeValue !== null) {
          overrideRate = Number(override.chargeValue);
        }
      } catch (_) {}
    }

    const result = calculatePgCardCharge(
      amount,
      {
        targetRole: userRole,
        settlementType,
        gateway,
        network: network || undefined,
        cardType,
        classification,
        userId: userId || undefined,
      },
      overrideRate
    );

    return res.json({
      success: true,
      amount,
      gateway,
      settlementType,
      cardInfo: cardInfo || {
        network: "visa",
        cardType: "credit",
        classification: "consumer",
        brandName: "VISA",
        fullLabel: "VISA Credit (Consumer)",
        isValidLength: false,
      },
      ratePercent: result.ratePercent,
      chargeAmount: result.chargeAmount,
      netSettlementAmount: result.netAmount,
      rateFound: result.rateFound,
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message || "Failed to calculate quote" });
  }
});

interface PgInitiateFlowOptions {
  gatewayVersion: "v1" | "v3";
}

async function handlePgInitiation(req: Request, res: Response, options: PgInitiateFlowOptions) {
  const { gatewayVersion } = options;
  const isV3 = gatewayVersion === "v3";

  try {
    const { amount, clientRef, returnUrl, customerName, customerMobile, customerEmail, cardNumber } = req.body;

    const parsedAmount = Number(amount);
    if (!parsedAmount || isNaN(parsedAmount) || parsedAmount <= 0) {
      return res.status(400).json({
        success: false,
        message: "Invalid amount. Amount must be a positive number greater than 0.",
      });
    }

    if (isV3) {
      if (parsedAmount < 100 || parsedAmount > 80000) {
        return res.status(400).json({
          success: false,
          message: "Invalid amount. CS PG2 active limits are ₹100 to ₹80,000.",
        });
      }
    }

    // Number rule applied for both PG1 and PG2: Adjacent consecutive digits cannot be identical (e.g. 2121 allowed, 2209 rejected)
    const digitsOnly = String(amount).replace(/\D/g, "");
    for (let i = 1; i < digitsOnly.length; i++) {
      if (digitsOnly[i] === digitsOnly[i - 1]) {
        return res.status(400).json({
          success: false,
          message: `Adjacent consecutive digits cannot be identical (found '${digitsOnly[i]}${digitsOnly[i]}'). Every consecutive digit must be different (e.g. 2121, 2525, 1050 allowed; 2209 not allowed).`,
        });
      }
    }

    if (!customerName || typeof customerName !== "string" || !customerName.trim() || customerName.trim().length < 2) {
      return res.status(400).json({
        success: false,
        message: "Customer name is compulsory and must be at least 2 characters long.",
      });
    }

    const cleanMobile = customerMobile ? String(customerMobile).replace(/\D/g, "") : "";
    if (!cleanMobile || cleanMobile.length !== 10) {
      return res.status(400).json({
        success: false,
        message: "A valid 10-digit customer mobile number is compulsory.",
      });
    }

    const rawCardNum = String(cardNumber || "").replace(/\D/g, "");
    if (!rawCardNum || rawCardNum.length < 15 || rawCardNum.length > 19) {
      return res.status(400).json({
        success: false,
        message: "A valid 15 to 19-digit Card Number is mandatory for Payment Gateway.",
      });
    }

    // Always derive card classification from BIN on the server; never trust client-supplied classification
    const detectedCard = detectCardDetailsFromNumber(rawCardNum);
    const cardLast4 = rawCardNum.length >= 4 ? rawCardNum.slice(-4) : "";
    const cardClassificationLabel = detectedCard.fullLabel;

    const refPrefix = isV3 ? "CHS_PAYIN" : "PAYIN_REF";
    const uniqueClientRef =
      clientRef && typeof clientRef === "string" && clientRef.trim()
        ? clientRef.trim()
        : `${refPrefix}_${Date.now()}_${Math.floor(Math.random() * 9000 + 1000)}`;

    const gatewayParam = isV3 ? "pg2" : "pg1";
    const frontendBaseUrl = (process.env.FRONTEND_URL || "https://pramanpay.tech").replace(/\/$/, "");
    const effectiveReturnUrl =
      returnUrl && typeof returnUrl === "string" && returnUrl.trim()
        ? returnUrl.trim()
        : `${frontendBaseUrl}/dashboard/pg?gateway=${gatewayParam}&response=true&clientRef=${encodeURIComponent(uniqueClientRef)}`;

    const userId = await getUserIdFromRequest(req);
    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Authentication required to initiate payment order.",
      });
    }

    // Enforce global and per-user permission for CO PG1 / CS PG2
    const requiredServiceKey = isV3 ? "cs_pg2" : "co_pg1";
    const requiredServiceLabel = isV3 ? "CS PG2" : "CO PG1";
    await ensureServiceConfigSeed(prisma);
    const [svcConfig, userOverride] = await Promise.all([
      prisma.serviceConfig.findUnique({ where: { serviceKey: requiredServiceKey } }),
      prisma.userServiceOverride.findFirst({
        where: { userId, serviceKey: requiredServiceKey, isEnabled: false },
      }),
    ]);

    if (svcConfig && !svcConfig.isEnabled) {
      return res.status(403).json({
        success: false,
        message: `${requiredServiceLabel} service is currently disabled globally.`,
      });
    }

    if (userOverride) {
      return res.status(403).json({
        success: false,
        message: `Access denied: ${requiredServiceLabel} is disabled for your account.`,
      });
    }

    // Ensure PG rate is configured for this user (override, role hierarchy, or active admin default)
    const initiationGw: PgGatewayKey = isV3 ? "pg2" : "pg1";
    const serviceOvKeys = isV3 ? ["cs_pg2", "pg2", "pg"] : ["co_pg1", "pg1", "pg"];
    let pgOverrideRate: number | null = null;
    let pgUserRole: string | undefined = undefined;
    try {
      const [uRole, profile] = await Promise.all([
        prisma.userRole.findFirst({ where: { userId }, select: { role: true } }),
        prisma.profile.findFirst({ where: { userId }, select: { id: true, kycStatus: true } }),
      ]);
      if (uRole?.role) pgUserRole = String(uRole.role);

      // Strict KYC Verification requirement: User must be approved or verified to use PG
      const kycStatus = String(profile?.kycStatus || "").toLowerCase();
      if (pgUserRole !== "admin" && kycStatus !== "approved" && kycStatus !== "verified") {
        return res.status(403).json({
          success: false,
          code: "KYC_REQUIRED",
          message: "KYC verification is required before using Payment Gateway. Please complete your KYC verification first.",
        });
      }

      const targetIds = [userId, ...(profile?.id ? [profile.id] : [])];
      const ovs = await prisma.userCommissionOverride.findMany({
        where: { targetUserId: { in: targetIds }, serviceKey: { in: serviceOvKeys }, isActive: true },
      });
      const ov =
        ovs.find((o) => o.serviceKey === (isV3 ? "cs_pg2" : "co_pg1")) ||
        ovs.find((o) => o.serviceKey === "pg") ||
        ovs[0];
      if (ov) {
        pgOverrideRate = Number(ov.chargeValue ?? ov.commissionValue ?? 0);
      }
    } catch (_) {}

    let userSettlementType: "T0" | "T1" = "T0";
    try {
      const uSet = await prisma.userSettlementSetting.findUnique({
        where: { userId },
      });
      if (uSet?.settlementType?.toUpperCase() === "T1") {
        userSettlementType = "T1";
      }
    } catch (_) {}

    const pgRateCheck = calculatePgCardCharge(
      parsedAmount,
      {
        targetRole: pgUserRole,
        settlementType: userSettlementType,
        gateway: initiationGw,
        userId,
      },
      pgOverrideRate
    );
    if (!pgRateCheck.rateFound) {
      return res.status(400).json({
        success: false,
        code: "RATE_NOT_SET",
        message: "Rate not set for Payment Gateway. Please contact Admin.",
      });
    }

    // ─── Idempotency Check: Return existing order if clientRef already submitted ───
    if (clientRef && typeof clientRef === "string" && clientRef.trim()) {
      const existingTxn = await prisma.transaction.findFirst({
        where: {
          OR: [
            { clientRefId: uniqueClientRef },
            { refId: uniqueClientRef },
          ],
        },
      });

      if (existingTxn) {
        const existingIsV3 =
          existingTxn.provider === "chalosafar" ||
          String(existingTxn.category || "").includes("CS PG2") ||
          String(existingTxn.category || "").includes("PG 2");
        const fallbackCheckout = existingIsV3
          ? `https://chalosafar.com/checkout/${existingTxn.refId}`
          : `https://cognatehealthservices.in/api/create-order/pay.php?order_id=${existingTxn.refId}`;
        return res.status(200).json({
          success: true,
          message: "Order already initiated for this reference (Idempotent response)",
          data: {
            clientRef: uniqueClientRef,
            orderId: existingTxn.refId,
            amount: existingTxn.amount,
            paymentUrl: fallbackCheckout,
            status: existingTxn.status.toUpperCase(),
            createdAt: existingTxn.createdAt,
          },
        });
      }
    }

    const upstreamUrl = getValidPgUpstreamUrl();
    const upstreamHeaders = getPgUpstreamHeaders();
    const upstreamEndpoint = isV3
      ? `${upstreamUrl}/api/client/pg/v3/initiate`
      : `${upstreamUrl}/api/client/pg/initiate`;

    let upstreamData: any = null;
    let upstreamError: string | null = null;
    let upstreamStatus = 502;

    const hasCredentials = Boolean(
      upstreamHeaders["x-client-id"] &&
      (upstreamHeaders["x-client-secret"] || upstreamHeaders["x-client-password"])
    );

    if (hasCredentials) {
      try {
        console.log(`[PG ${isV3 ? "v3 CS PG2" : "v1 CO PG1"} Upstream] Calling ${upstreamEndpoint} with ref: ${uniqueClientRef}`);
        const upstreamRes = await fetch(upstreamEndpoint, {
          method: "POST",
          headers: upstreamHeaders,
          body: JSON.stringify({
            amount: parsedAmount,
            clientRef: uniqueClientRef,
            returnUrl: effectiveReturnUrl,
          }),
        });

        upstreamStatus = upstreamRes.status;
        const json: any = await upstreamRes.json().catch(() => null);
        if (upstreamRes.ok && json && json.success !== false) {
          upstreamData = json.data || json;
        } else {
          upstreamError = json?.message || `Upstream returned status ${upstreamRes.status}`;
          console.warn(`[PG ${isV3 ? "v3" : "v1"} Upstream Error]`, upstreamError);
        }
      } catch (err: any) {
        upstreamError = err.message || "Failed to reach PG upstream switch";
        console.warn(`[PG ${isV3 ? "v3" : "v1"} Upstream Exception]`, upstreamError);
      }
    }

    // For CS PG2 when live credentials are configured, fail fast instead of generating an invalid checkout URL
    if (isV3 && hasCredentials && (!upstreamData || !(upstreamData.paymentUrl || upstreamData.payment_url || upstreamData.checkoutUrl || upstreamData.url))) {
      return res.status(upstreamStatus >= 400 && upstreamStatus < 500 ? upstreamStatus : 502).json({
        success: false,
        message: upstreamError || "Failed to initiate CS PG2 payment order with upstream gateway.",
      });
    }

    const orderId =
      upstreamData?.orderId ||
      upstreamData?.order_id ||
      upstreamData?.txnId ||
      (isV3 ? `order_${Date.now()}` : `COG_ORD_${Date.now()}`);
    const paymentUrl =
      upstreamData?.paymentUrl ||
      upstreamData?.payment_url ||
      upstreamData?.checkoutUrl ||
      upstreamData?.url ||
      (isV3
        ? `https://chalosafar.com/checkout/${orderId}`
        : `https://cognatehealthservices.in/api/create-order/pay.php?order_id=${orderId}`);

    const status = (upstreamData?.status || "INITIATED").toUpperCase();
    const createdAt = upstreamData?.createdAt || new Date().toISOString();

    // Persist transaction record in DB
    try {
      await prisma.transaction.create({
        data: {
          userId,
          serviceType: "pg",
          type: "payin",
          sender: (customerName && String(customerName).trim()) || (customerMobile && String(customerMobile).trim()) || "Online Customer",
          beneficiary: cardLast4
            ? `Merchant PG Wallet (${cardClassificationLabel} •••• ${cardLast4})`
            : `Merchant PG Wallet (${cardClassificationLabel})`,
          bank: isV3 ? "CS PG2" : "CO PG1",
          consumer: customerEmail || customerMobile || "-",
          category: isV3 ? "CS PG2" : "CO PG1",
          provider: isV3 ? "cs_pg2" : "co_pg1",
          amount: parsedAmount,
          status: status === "INITIATED" ? "pending" : status.toLowerCase(),
          refId: orderId,
          clientRefId: uniqueClientRef,
        },
      });

      await logSystemActivity({
        severity: "info",
        action: `[${isV3 ? "CS PG2" : "CO PG1"} Initiate] Order created for ₹${parsedAmount} (Ref: ${uniqueClientRef}, OrderId: ${orderId}, Card: ${cardClassificationLabel})`,
        module: "payment_gateway",
        userId,
      });
    } catch (dbErr: any) {
      console.error("[PG DB Error on Initiate]", dbErr);
    }

    return res.status(200).json({
      success: true,
      message: upstreamData ? "Payment initiated successfully" : "Payment initiated successfully (Sandbox Mode)",
      data: {
        clientRef: uniqueClientRef,
        orderId,
        amount: parsedAmount,
        paymentUrl,
        status,
        provider: isV3 ? "cs_pg2" : "co_pg1",
        gateway: gatewayParam,
        cardClassification: cardClassificationLabel,
        maskedCard: detectedCard.maskedCard,
        createdAt,
      },
      warning: upstreamError ? `Gateway switch note: ${upstreamError}` : undefined,
    });
  } catch (err: any) {
    console.error(`[PG ${isV3 ? "v3" : "v1"} Initiate Order Error]`, err);
    return res.status(500).json({
      success: false,
      message: formatSafeErrorMessage(err) || "Failed to initiate PG payment order",
    });
  }
}

// ─── 1. POST /api/client/pg/initiate (PG 1 - Cognate) ─────────────────────────
router.post("/initiate", transactionRateLimiter, (req: Request, res: Response) =>
  handlePgInitiation(req, res, { gatewayVersion: "v1" })
);

// ─── 1B. POST /api/client/pg/v3/initiate (PG 2 - Chalo Safar v3) ───────────────
router.post("/v3/initiate", transactionRateLimiter, (req: Request, res: Response) =>
  handlePgInitiation(req, res, { gatewayVersion: "v3" })
);

// ─── 2. GET /api/client/pg/status/:clientRef ──────────────────────────────────
// Retrieves current database status of a Pay-in transaction using clientRef
router.get("/status/:clientRef", async (req: Request, res: Response) => {
  try {
    const { clientRef } = req.params;
    if (!clientRef || !clientRef.trim()) {
      return res.status(400).json({
        success: false,
        message: "Missing clientRef parameter",
      });
    }

    const trimmedRef = clientRef.trim();

    // Query local database for existing transaction
    let localTxn = await prisma.transaction.findFirst({
      where: {
        OR: [
          { clientRefId: trimmedRef },
          { refId: trimmedRef },
        ],
      },
    });

    const upstreamUrl = getValidPgUpstreamUrl();
    const upstreamHeaders = getPgUpstreamHeaders();
    let upstreamData: any = null;
    let upstreamNotFound = false;

    if (upstreamHeaders["x-client-id"] && (upstreamHeaders["x-client-secret"] || upstreamHeaders["x-client-password"])) {
      try {
        const upstreamRes = await fetch(`${upstreamUrl}/api/client/pg/status/${encodeURIComponent(trimmedRef)}`, {
          headers: upstreamHeaders,
        });

        if (upstreamRes.ok) {
          const json: any = await upstreamRes.json().catch(() => null);
          if (json && json.success !== false) {
            upstreamData = json.data || json;
          } else {
            upstreamNotFound = true;
          }
        } else if (upstreamRes.status === 404 || upstreamRes.status === 400) {
          upstreamNotFound = true;
        }
      } catch (err) {
        console.warn("[PG Status Upstream Error]", err);
      }
    }

    // If local txn not found and upstream returned 404
    if (!localTxn && !upstreamData) {
      return res.status(404).json({
        success: false,
        message: `Transaction not found for reference: ${trimmedRef}`,
      });
    }

    const provider = upstreamData?.provider || localTxn?.provider || "co_pg1";
    const isChaloSafar =
      String(provider).toLowerCase() === "cs_pg2" ||
      String(provider).toLowerCase().includes("chalo") ||
      String(localTxn?.category || "").includes("CS PG2") ||
      String(localTxn?.category || "").includes("PG 2");
    const statusGw: PgGatewayKey = isChaloSafar ? "pg2" : "pg1";

    const amount = Number(upstreamData?.amount || localTxn?.amount || 0);
    let userOverrideRate: number | null = null;
    let userRole: string | undefined = undefined;
    if (localTxn?.userId) {
      try {
        const uRole = await prisma.userRole.findFirst({
          where: { userId: localTxn.userId },
        });
        if (uRole?.role) userRole = String(uRole.role);

        const profile = await prisma.profile.findFirst({ where: { userId: localTxn.userId } });
        const targetIds = [localTxn.userId, ...(profile ? [profile.id] : [])];
        const statusOvKeys = isChaloSafar ? ["cs_pg2", "pg2", "pg"] : ["co_pg1", "pg1", "pg"];
        const ovs = await prisma.userCommissionOverride.findMany({
          where: { targetUserId: { in: targetIds }, serviceKey: { in: statusOvKeys }, isActive: true },
        });
        const ov =
          ovs.find((o) => o.serviceKey === (isChaloSafar ? "cs_pg2" : "co_pg1")) ||
          ovs.find((o) => o.serviceKey === "pg") ||
          ovs[0];
        if (ov) {
          userOverrideRate = Number(ov.chargeValue ?? ov.commissionValue ?? 0);
        }
      } catch (_) {}
    }
    let userSettlementType: "T0" | "T1" = "T0";
    try {
      const uSet = await prisma.userSettlementSetting.findUnique({
        where: { userId: localTxn?.userId || "" },
      });
      if (uSet?.settlementType?.toUpperCase() === "T1") {
        userSettlementType = "T1";
      }
    } catch (_) {}

    const rawCard =
      upstreamData?.payment_method?.card ||
      upstreamData?.payment?.payment_method?.card ||
      upstreamData?.data?.payment?.payment_method?.card ||
      upstreamData?.card ||
      upstreamData?.cardDetails ||
      {};

    const upstreamBrand =
      upstreamData?.paymentCardBrand ||
      upstreamData?.payment_card_brand ||
      upstreamData?.cardBrand ||
      upstreamData?.card_brand ||
      upstreamData?.network ||
      upstreamData?.card_network ||
      rawCard?.card_network ||
      rawCard?.network ||
      rawCard?.brand ||
      rawCard?.card_brand;
    const upstreamType =
      upstreamData?.paymentCardType ||
      upstreamData?.payment_card_type ||
      upstreamData?.cardType ||
      upstreamData?.paymentMode ||
      upstreamData?.card_type ||
      rawCard?.card_type ||
      rawCard?.type;
    const upstreamClass =
      upstreamData?.classification ||
      upstreamData?.cardClassification ||
      upstreamData?.card_classification ||
      upstreamData?.subType ||
      upstreamData?.sub_type ||
      rawCard?.card_sub_type ||
      rawCard?.sub_type ||
      rawCard?.classification;

    const { ratePercent, chargeAmount: calculatedCharge, netAmount: calculatedNet, settlementType: effectiveSettlementType } = calculatePgCardCharge(
      amount,
      {
        network: upstreamBrand,
        cardType: upstreamType,
        classification: upstreamClass,
        targetRole: userRole,
        settlementType: userSettlementType,
        gateway: statusGw,
        userId: localTxn?.userId || undefined,
      },
      userOverrideRate
    );
    const charges = calculatedCharge;
    const netAmount = calculatedNet;
    const status = String(upstreamData?.status || localTxn?.status || "PENDING").toUpperCase();
    const orderId = upstreamData?.orderId || upstreamData?.order_id || localTxn?.refId || `COG_ORD_${Date.now()}`;
    const paymentId = upstreamData?.paymentId || upstreamData?.payment_id || upstreamData?.cf_payment_id || (status === "SUCCESS" || status === "SETTLED" || status === "COMPLETED" ? `PAY_${Date.now()}` : undefined);
    const defaultPaymentUrl = isChaloSafar
      ? `https://chalosafar.com/checkout/${orderId}`
      : `https://cognatehealthservices.in/api/create-order/pay.php?order_id=${orderId}`;
    const paymentUrl =
      upstreamData?.paymentUrl ||
      upstreamData?.payment_url ||
      (localTxn?.refId ? defaultPaymentUrl : "-");
    const createdAt = upstreamData?.createdAt || localTxn?.createdAt?.toISOString() || new Date().toISOString();
    const updatedAt = upstreamData?.updatedAt || localTxn?.updatedAt?.toISOString() || new Date().toISOString();

    const statusNorm = normalizeCardAttributes(upstreamBrand, upstreamType, upstreamClass);
    const statusCardDisplay = statusNorm.network
      ? `${statusNorm.network.toUpperCase()} Credit (${(statusNorm.classification || "CONSUMER").toUpperCase()})`
      : "";

    // Comprehensive Status Evaluation with Full Failure & Timeout Matrix
    const rawUpstreamStatus = String(upstreamData?.status || "").toUpperCase();
    const isSuccess =
      rawUpstreamStatus === "SUCCESS" ||
      rawUpstreamStatus === "SETTLED" ||
      rawUpstreamStatus === "COMPLETED" ||
      rawUpstreamStatus === "PAID" ||
      status === "SUCCESS";

    const isFailedStatus =
      rawUpstreamStatus === "FAILED" ||
      rawUpstreamStatus === "FAILURE" ||
      rawUpstreamStatus === "REJECTED" ||
      rawUpstreamStatus === "CANCELLED" ||
      rawUpstreamStatus === "CANCELED" ||
      rawUpstreamStatus === "EXPIRED" ||
      rawUpstreamStatus === "TIMEOUT" ||
      rawUpstreamStatus === "TIMED_OUT" ||
      rawUpstreamStatus === "DECLINED" ||
      rawUpstreamStatus === "USER_DROPPED" ||
      rawUpstreamStatus === "ABORTED" ||
      rawUpstreamStatus === "ERROR" ||
      rawUpstreamStatus === "NOT_FOUND";

    const txnAgeMs = localTxn ? Date.now() - new Date(localTxn.createdAt).getTime() : 0;
    const isOldEnough = txnAgeMs > 5 * 60 * 1000;
    const shouldFailDueToNotFound = upstreamNotFound && isOldEnough;

    let normalizedStatus = localTxn?.status || "pending";
    if (isSuccess) {
      normalizedStatus = "success";
    } else if (isFailedStatus || shouldFailDueToNotFound) {
      normalizedStatus = "failed";
    }

    const finalStatusDisplay = normalizedStatus === "success" ? "SUCCESS" : normalizedStatus === "failed" ? "FAILED" : "PENDING";

    // If upstream returned updated status or card display or txn should fail
    if (localTxn && (upstreamData?.status || statusCardDisplay || shouldFailDueToNotFound || normalizedStatus !== localTxn.status)) {
      const shouldUpdateStatus = localTxn.status !== normalizedStatus;
      const shouldUpdateBeneficiary = statusCardDisplay && (!localTxn.beneficiary || !localTxn.beneficiary.includes(statusNorm.network.toUpperCase()));

      if (shouldUpdateStatus || shouldUpdateBeneficiary) {
        const upstreamPanRaw = String(
          rawCard?.last4 ||
          rawCard?.last_4 ||
          rawCard?.card_number ||
          rawCard?.cardNumber ||
          rawCard?.pan ||
          rawCard?.formattedPan ||
          upstreamData?.last4 ||
          upstreamData?.card_number ||
          upstreamData?.cardNumber ||
          upstreamData?.pan ||
          upstreamData?.formattedPan ||
          ""
        ).replace(/\D/g, "");
        const upstreamLast4 = upstreamPanRaw.length >= 4 ? upstreamPanRaw.slice(-4) : "";
        const existingLast4Match = String(localTxn.beneficiary || "").match(/(?:••••|[*]{4})\s*(\d{4})/);
        const last4 = existingLast4Match ? existingLast4Match[1] : upstreamLast4;
        const last4ToKeep = last4 ? ` •••• ${last4}` : "";
        await prisma.transaction.update({
          where: { id: localTxn.id },
          data: {
            ...(shouldUpdateStatus ? { status: normalizedStatus } : {}),
            refId: orderId,
            ...(statusCardDisplay ? { beneficiary: `Merchant PG Wallet (${statusCardDisplay}${last4ToKeep})` } : {}),
          },
        });
      }

        // Credit wallet if newly transitioned to success (with double credit guard)
        if (isSuccess && localTxn.status !== "success" && localTxn.status !== "completed") {
          const alreadyCredited = await prisma.walletTransaction.findFirst({
            where: {
              toUserId: localTxn.userId,
              type: { in: ["pg_payin_collection", "pg_payin_t1_hold"] },
              reference: { in: [trimmedRef, orderId, paymentId, localTxn.clientRefId, localTxn.refId].filter(Boolean) as string[] },
            },
          });

          if (!alreadyCredited) {
            const wallet = await prisma.wallet.findUnique({ where: { userId: localTxn.userId } });
            if (wallet) {
              const credited = netAmount;

              if (effectiveSettlementType === "T1") {
                // T+1 Mode: Credit t1Balance (Hold) and release next day at 11:30 AM
                const newT1 = Number(wallet.t1Balance || 0) + credited;
                await prisma.$transaction([
                  prisma.wallet.update({
                    where: { userId: localTxn.userId },
                    data: { t1Balance: newT1 },
                  }),
                  prisma.walletTransaction.create({
                    data: {
                      toUserId: localTxn.userId,
                      amount: credited,
                      type: "pg_payin_t1_hold",
                      description: `PG Pay-in Collection (${statusCardDisplay || "CARD"}) (T+1 Settlement Pending) for Order ${orderId} (Gross: ₹${amount}, Rate T1: ${ratePercent}%, Fee: ₹${charges}, Net: ₹${credited}) - Auto-releases next day at 11:30 AM`,
                      toBalanceAfter: Number(wallet.balance),
                      createdBy: localTxn.userId,
                      reference: trimmedRef,
                    },
                  }),
                  prisma.settlementHold.create({
                    data: {
                      userId: localTxn.userId,
                      amount: credited,
                      reason: `PG T+1 Payin Hold for Order ${orderId}`,
                      status: "active",
                      placedBy: localTxn.userId,
                    },
                  }),
                  prisma.notification.create({
                    data: {
                      userId: localTxn.userId,
                      title: "PG Payment Received (T+1 Settlement) ⏳",
                      message: `Payment of ₹${amount} (Net: ₹${credited}, Fee: ₹${charges} at ${ratePercent}%) is on hold in T+1 balance. Will be credited to your main wallet next day at 11:30 AM.`,
                      type: "transaction",
                    },
                  }),
                ]);
              } else {
                // T+0 Mode: Instant Settlement to main wallet
                const newBal = Number(wallet.balance) + credited;
                await prisma.$transaction([
                  prisma.wallet.update({
                    where: { userId: localTxn.userId },
                    data: { balance: newBal },
                  }),
                  prisma.walletTransaction.create({
                    data: {
                      toUserId: localTxn.userId,
                      amount: credited,
                      type: "pg_payin_collection",
                      description: `PG Pay-in Collection credit (${statusCardDisplay || "CARD"}) (T+0 Instant) for Order ${orderId} (Gross: ₹${amount}, Rate T0: ${ratePercent}%, Fee: ₹${charges}, Net: ₹${credited})`,
                      toBalanceAfter: newBal,
                      createdBy: localTxn.userId,
                      reference: trimmedRef,
                    },
                  }),
                  prisma.notification.create({
                    data: {
                      userId: localTxn.userId,
                      title: "Payment Received via PG 🎉",
                      message: `Payment of ₹${amount} (Net credited: ₹${credited}, Fee: ₹${charges} at ${ratePercent}%) for reference ${trimmedRef} was successful.`,
                      type: "transaction",
                    },
                  }),
                ]);
              }

            if (charges > 0) {
              try {
                await prisma.commissionLog.create({
                  data: {
                    userId: localTxn.userId,
                    serviceKey: "pg",
                    transactionAmount: amount,
                    commissionAmount: charges,
                    commissionType: "percent",
                    commissionValue: calculatedCharge,
                    credited: true,
                  },
                });
              } catch (commErr) {
                console.warn("[PG Commission Log Error]", commErr);
              }
            }

            try {
              await distributeHierarchyMargin({
                serviceKey: "pg",
                amount,
                retailerUserId: localTxn.userId,
                referenceId: trimmedRef || orderId,
              });
            } catch (hErr) {
              console.error("[PG Hierarchy Margin Error in status sync]:", hErr);
            }
          }
        }
      }
    }

    return res.status(200).json({
      success: true,
      message: "Transaction status fetched successfully",
      data: {
        clientRef: trimmedRef,
        orderId,
        paymentId,
        amount,
        charges,
        netAmount,
        status: finalStatusDisplay,
        paymentUrl,
        provider: isChaloSafar ? "cs_pg2" : "co_pg1",
        gateway: isChaloSafar ? "pg2" : "pg1",
        createdAt,
        updatedAt,
      },
    });
  } catch (err: any) {
    console.error("[PG Check Status Error]", err);
    res.status(500).json({
      success: false,
      message: formatSafeErrorMessage(err) || "Failed to fetch transaction status",
    });
  }
});

// ─── 3. POST /api/client/pg/sync/:clientRef ───────────────────────────────────
// Force sync status with upstream gateway switch
router.post("/sync/:clientRef", async (req: Request, res: Response) => {
  try {
    const { clientRef } = req.params;
    if (!clientRef) return res.status(400).json({ success: false, message: "Missing clientRef" });

    // Delegate to status logic
    const statusRes = await fetch(`http://localhost:${process.env.PORT || 4000}/api/client/pg/status/${encodeURIComponent(clientRef)}`);
    const statusJson = await statusRes.json();
    return res.status(statusRes.status).json(statusJson);
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message || "Failed to force sync" });
  }
});

// POST /api/client/pg/cron-sync
// Manually triggers pending PG status sync batch
router.post("/cron-sync", async (_req: Request, res: Response) => {
  try {
    const result = await syncPendingPgTransactionsOnce();
    res.json({ success: true, message: "PG cron sync executed", ...result });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message || "Cron sync error" });
  }
});

// ─── 4. GET /api/client/pg/transactions ───────────────────────────────────────
// Get recent PG transactions for the logged in user or admin
router.get("/transactions", async (req: Request, res: Response) => {
  try {
    const userId = await getUserIdFromRequest(req);
    const limit = Math.min(Number(req.query.limit || 50), 100);

    const whereClause: any = { serviceType: "pg" };
    if (userId) {
      // If regular user, show their transactions
      whereClause.userId = userId;
    }

    const txns = await prisma.transaction.findMany({
      where: whereClause,
      orderBy: { createdAt: "desc" },
      take: limit,
    });

    res.json({
      success: true,
      data: txns,
    });
  } catch (err: any) {
    res.status(500).json({ success: false, message: formatSafeErrorMessage(err) });
  }
});

// ─── 4b. GET & POST /api/client/pg/card-rates ────────────────────────────────
router.get("/card-rates", (req: Request, res: Response) => {
  const gateway = normalizePgGateway(req.query.gateway ? String(req.query.gateway) : undefined);
  res.json({
    success: true,
    gateway,
    data: getGatewayDefaultRates(gateway),
    pos: POS_CARD_DEFAULT_RATES,
    pg1: PG_CARD_DEFAULT_RATES,
    pg2: PG2_CARD_DEFAULT_RATES,
  });
});

router.post("/card-rates", async (req: Request, res: Response) => {
  try {
    const { rates, gateway: rawGateway } = req.body;
    const gateway = normalizePgGateway(rawGateway);
    if (Array.isArray(rates) && rates.length > 0) {
      const mapped: CardRateRule[] = rates.map((r: any, idx: number) => ({
        id: String(r.id || idx + 1),
        method: String(r.method || (gateway === "pos" ? "Card" : "CARD")),
        network: String(r.network || "Any Network"),
        cardType: String(r.cardType || "").toLowerCase() === "debit" ? "Credit" : String(r.cardType || "Credit"),
        classification: String(r.classification || "Consumer"),
        chargePercent: Number(
          r.chargePercent ?? (r.charge ? parseFloat(String(r.charge).replace(/[^0-9.]/g, "")) : 1.24)
        ),
        newRate: r.newRate != null && !isNaN(Number(r.newRate)) ? Number(r.newRate) : null,
        rateT1: r.rateT1 != null && !isNaN(Number(r.rateT1)) ? Number(r.rateT1) : null,
        status: (r.status === "Inactive" ? "Inactive" : "Active") as "Active" | "Inactive",
      }));
      if (gateway === "pos") {
        POS_CARD_DEFAULT_RATES = mapped;
      } else if (gateway === "pg2") {
        PG2_CARD_DEFAULT_RATES = mapped;
      } else {
        PG_CARD_DEFAULT_RATES = mapped;
      }
      persistPgRates(gateway);
      return res.json({
        success: true,
        gateway,
        message: `${gateway === "pos" ? "POS" : gateway === "pg2" ? "CS PG2" : "CO PG1"} card default rates updated successfully`,
        data: getGatewayDefaultRates(gateway),
        pos: POS_CARD_DEFAULT_RATES,
        pg1: PG_CARD_DEFAULT_RATES,
        pg2: PG2_CARD_DEFAULT_RATES,
      });
    }
    return res.status(400).json({ success: false, message: "Invalid rates array" });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message || "Failed to update PG card rates" });
  }
});

// ─── 4c. GET & POST /api/client/pg/hierarchy-card-rates ──────────────────────
// Cascading role-based card rates (Admin -> Super Dist -> Master Dist -> Dist -> Retailer)
router.get("/hierarchy-card-rates", async (req: Request, res: Response) => {
  try {
    const gateway = normalizePgGateway(req.query.gateway ? String(req.query.gateway) : undefined);
    let targetRole = String(req.query.targetRole || "").trim().toLowerCase();
    if (!targetRole) {
      const userId = await getUserIdFromRequest(req);
      if (userId) {
        const userRoleRow = await prisma.userRole.findFirst({
          where: { userId },
        });
        targetRole = userRoleRow?.role || "super_distributor";
      } else {
        targetRole = "super_distributor";
      }
    }

    const rates = getRoleHierarchyCardRates(targetRole, gateway);
    res.json({
      success: true,
      gateway,
      targetRole,
      data: rates,
    });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message || "Failed to fetch hierarchy card rates" });
  }
});

router.get("/all-hierarchy-rates", (req: Request, res: Response) => {
  try {
    const gateway = normalizePgGateway(req.query.gateway ? String(req.query.gateway) : undefined);
    const buildAll = (gw: PgGatewayKey) => ({
      super_distributor: getRoleHierarchyCardRates("super_distributor", gw),
      master_distributor: getRoleHierarchyCardRates("master_distributor", gw),
      distributor: getRoleHierarchyCardRates("distributor", gw),
      retailer: getRoleHierarchyCardRates("retailer", gw),
    });
    res.json({
      success: true,
      gateway,
      data: buildAll(gateway),
      pos: buildAll("pos"),
      pg1: buildAll("pg1"),
      pg2: buildAll("pg2"),
    });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message || "Failed to fetch all hierarchy rates" });
  }
});

router.post("/hierarchy-card-rates", async (req: Request, res: Response) => {
  try {
    const { role, rates, gateway: rawGateway } = req.body;
    const gateway = normalizePgGateway(rawGateway);
    const rk = String(role || "").toLowerCase().replace(/[\s-]/g, "_");

    const callerId = await getUserIdFromRequest(req);
    if (callerId) {
      const uRole = await prisma.userRole.findFirst({ where: { userId: callerId } });
      const roleName = String(uRole?.role || "").toLowerCase();
      const isAdmin = ["admin", "super_admin", "staff"].includes(roleName);
      if (!isAdmin) {
        if (roleName === "retailer") {
          return res.status(403).json({
            success: false,
            message: "Retailers cannot configure downline rates.",
          });
        }
        if (roleName !== rk) {
          return res.status(403).json({
            success: false,
            message: `Access denied. You can only configure rates for your own downline (${roleName}).`,
          });
        }
      }
    }

    if (!["super_distributor", "master_distributor", "distributor", "retailer"].includes(rk)) {
      return res.status(400).json({
        success: false,
        message: "Invalid role for setting rates. Must be super_distributor, master_distributor, distributor, or retailer.",
      });
    }

    if (!Array.isArray(rates) || rates.length === 0) {
      return res.status(400).json({ success: false, message: "rates array is required" });
    }

    // Get current inherited charges to enforce Floor Rate validation
    const currentRates = getRoleHierarchyCardRates(rk, gateway);
    const rateMap = new Map(currentRates.map((r) => [r.ruleId, r]));
    const hierMap =
      gateway === "pos"
        ? POS_HIERARCHY_RATES
        : gateway === "pg2"
        ? PG2_HIERARCHY_RATES
        : PG_HIERARCHY_RATES;

    if (!hierMap[rk]) {
      hierMap[rk] = {};
    }

    for (const item of rates) {
      const ruleId = String(item.ruleId || item.id);
      const rawT0 = item.downlineRateT0 != null ? item.downlineRateT0 : (item.rateT0 != null ? item.rateT0 : item.downlineRate);
      const rawT1 = item.downlineRateT1 != null ? item.downlineRateT1 : item.rateT1;

      const t0Val = rawT0 !== "" && rawT0 != null ? Number(rawT0) : NaN;
      const t1Val = rawT1 !== "" && rawT1 != null ? Number(rawT1) : null;

      if (isNaN(t0Val) || t0Val < 0) {
        return res.status(400).json({
          success: false,
          message: `Invalid Rate T0 value for rule ${ruleId}`,
        });
      }

      const existingRule = rateMap.get(ruleId);
      if (existingRule) {
        // Enforce Floor Rate Rule for T0
        const floorT0 = existingRule.myChargeT0 ?? existingRule.myCharge;
        if (t0Val < floorT0) {
          return res.status(400).json({
            success: false,
            message: `Rate T0 (${t0Val}%) cannot be less than your inherited charge (${floorT0}%) for ${existingRule.network} ${existingRule.classification}.`,
          });
        }
        // Enforce Floor Rate Rule for T1 if provided and base T1 exists
        if (t1Val != null && !isNaN(t1Val)) {
          const floorT1 = existingRule.myChargeT1;
          if (floorT1 != null && t1Val < floorT1) {
            return res.status(400).json({
              success: false,
              message: `Rate T1 (${t1Val}%) cannot be less than your inherited charge (${floorT1}%) for ${existingRule.network} ${existingRule.classification}.`,
            });
          }
        }
      }

      hierMap[rk][ruleId] = {
        t0: Math.round(t0Val * 100) / 100,
        t1: t1Val != null && !isNaN(t1Val) ? Math.round(t1Val * 100) / 100 : null,
      };
    }

    persistHierarchyRates(gateway);

    const updated = getRoleHierarchyCardRates(rk, gateway);
    return res.json({
      success: true,
      gateway,
      message: `Downline ${gateway === "pos" ? "POS" : gateway === "pg2" ? "CS PG2" : "CO PG1"} card rates (T0 & T1) updated successfully for ${rk}`,
      data: updated,
    });
  } catch (err: any) {
    return res.status(500).json({
      success: false,
      message: err.message || "Failed to update hierarchy card rates",
    });
  }
});

// ─── 4d. Individual Specific User Rate Overrides (Full Service Rate Matrix) ───
router.get("/user-specific-rates/:userId", async (req: Request, res: Response) => {
  try {
    const { userId } = req.params;
    const profile = await prisma.profile.findFirst({
      where: { OR: [{ userId }, { id: userId }] },
    });
    if (!profile) return res.status(404).json({ success: false, message: "User not found" });

    const resolvedUserId = profile.userId || userId;
    const userRole = await prisma.userRole.findFirst({ where: { userId: resolvedUserId } });
    const roleName = userRole?.role || "retailer";
    const settRow = await prisma.userSettlementSetting.findFirst({ where: { userId: resolvedUserId } });
    const settlementType = settRow?.settlementType || "T0";

    const userCardOv = USER_CARD_OVERRIDES[resolvedUserId] || {};

    const posRules = getRoleHierarchyCardRates(roleName, "pos").map((r) => {
      const ov = userCardOv.pos?.[r.ruleId];
      return {
        ...r,
        customT0: ov?.t0 ?? null,
        customT1: ov?.t1 ?? null,
        effectiveT0: ov?.t0 ?? r.myChargeT0 ?? r.myCharge,
        effectiveT1: ov?.t1 ?? r.myChargeT1 ?? null,
      };
    });

    const pg1Rules = getRoleHierarchyCardRates(roleName, "pg1").map((r) => {
      const ov = userCardOv.pg1?.[r.ruleId];
      return {
        ...r,
        customT0: ov?.t0 ?? null,
        customT1: ov?.t1 ?? null,
        effectiveT0: ov?.t0 ?? r.myChargeT0 ?? r.myCharge,
        effectiveT1: ov?.t1 ?? r.myChargeT1 ?? null,
      };
    });

    const pg2Rules = getRoleHierarchyCardRates(roleName, "pg2").map((r) => {
      const ov = userCardOv.pg2?.[r.ruleId];
      return {
        ...r,
        customT0: ov?.t0 ?? null,
        customT1: ov?.t1 ?? null,
        effectiveT0: ov?.t0 ?? r.myChargeT0 ?? r.myCharge,
        effectiveT1: ov?.t1 ?? r.myChargeT1 ?? null,
      };
    });

    const dbOverrides = await prisma.userCommissionOverride.findMany({
      where: { targetUserId: resolvedUserId, isActive: true },
    });

    const authUser = await prisma.authUser.findUnique({ where: { userId: resolvedUserId } });

    return res.json({
      success: true,
      userId: resolvedUserId,
      profile: {
        id: profile.id,
        userId: profile.userId,
        fullName: profile.fullName,
        email: authUser?.email || "",
        phone: profile.phone,
        role: roleName,
        settlementType,
      },
      posRules,
      pg1Rules,
      pg2Rules,
      dbOverrides,
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

router.post("/user-specific-rates/:userId", async (req: Request, res: Response) => {
  try {
    const { userId } = req.params;
    const { posRules, pg1Rules, pg2Rules, qrRate, payoutSurcharge } = req.body;

    const profile = await prisma.profile.findFirst({
      where: { OR: [{ userId }, { id: userId }] },
    });
    if (!profile) return res.status(404).json({ success: false, message: "User not found" });
    const resolvedUserId = profile.userId || userId;

    if (!USER_CARD_OVERRIDES[resolvedUserId]) {
      USER_CARD_OVERRIDES[resolvedUserId] = {};
    }

    if (Array.isArray(posRules)) {
      if (!USER_CARD_OVERRIDES[resolvedUserId].pos) USER_CARD_OVERRIDES[resolvedUserId].pos = {};
      for (const r of posRules) {
        if (r.ruleId) {
          USER_CARD_OVERRIDES[resolvedUserId].pos[r.ruleId] = {
            t0: r.rateT0 != null && r.rateT0 !== "" && !isNaN(Number(r.rateT0)) ? Number(r.rateT0) : null,
            t1: r.rateT1 != null && r.rateT1 !== "" && !isNaN(Number(r.rateT1)) ? Number(r.rateT1) : null,
          };
        }
      }
    }

    if (Array.isArray(pg1Rules)) {
      if (!USER_CARD_OVERRIDES[resolvedUserId].pg1) USER_CARD_OVERRIDES[resolvedUserId].pg1 = {};
      for (const r of pg1Rules) {
        if (r.ruleId) {
          USER_CARD_OVERRIDES[resolvedUserId].pg1[r.ruleId] = {
            t0: r.rateT0 != null && r.rateT0 !== "" && !isNaN(Number(r.rateT0)) ? Number(r.rateT0) : null,
            t1: r.rateT1 != null && r.rateT1 !== "" && !isNaN(Number(r.rateT1)) ? Number(r.rateT1) : null,
          };
        }
      }
    }

    if (Array.isArray(pg2Rules)) {
      if (!USER_CARD_OVERRIDES[resolvedUserId].pg2) USER_CARD_OVERRIDES[resolvedUserId].pg2 = {};
      for (const r of pg2Rules) {
        if (r.ruleId) {
          USER_CARD_OVERRIDES[resolvedUserId].pg2[r.ruleId] = {
            t0: r.rateT0 != null && r.rateT0 !== "" && !isNaN(Number(r.rateT0)) ? Number(r.rateT0) : null,
            t1: r.rateT1 != null && r.rateT1 !== "" && !isNaN(Number(r.rateT1)) ? Number(r.rateT1) : null,
          };
        }
      }
    }

    persistUserCardOverrides();

    // Surcharge and QR updates in userCommissionOverride - Only touch if explicitly provided in request
    if (qrRate !== undefined) {
      if (qrRate === null || qrRate === "" || qrRate === 0) {
        await prisma.userCommissionOverride.deleteMany({
          where: { targetUserId: resolvedUserId, serviceKey: { in: ["qr", "upi-qr", "upi_qr"] } },
        });
      } else {
        const numQr = Number(qrRate);
        if (!isNaN(numQr) && numQr > 0) {
          const callerId = (await getUserIdFromRequest(req)) || resolvedUserId;
          await prisma.userCommissionOverride.deleteMany({
            where: { targetUserId: resolvedUserId, serviceKey: { in: ["qr", "upi-qr", "upi_qr"] } },
          });
          await prisma.userCommissionOverride.create({
            data: {
              setBy: callerId,
              targetUserId: resolvedUserId,
              serviceKey: "upi_qr",
              serviceLabel: "UPI QR Collection",
              chargeType: "percent",
              chargeValue: numQr,
              isActive: true,
            },
          });
        }
      }
    }

    if (payoutSurcharge !== undefined) {
      if (payoutSurcharge === null || payoutSurcharge === "" || payoutSurcharge === 0) {
        await prisma.userCommissionOverride.deleteMany({
          where: { targetUserId: resolvedUserId, serviceKey: "payout" },
        });
      } else {
        const numPayout = Number(payoutSurcharge);
        if (!isNaN(numPayout) && numPayout > 0) {
          const callerId = (await getUserIdFromRequest(req)) || resolvedUserId;
          await prisma.userCommissionOverride.deleteMany({
            where: { targetUserId: resolvedUserId, serviceKey: "payout" },
          });
          await prisma.userCommissionOverride.create({
            data: {
              setBy: callerId,
              targetUserId: resolvedUserId,
              serviceKey: "payout",
              serviceLabel: "Payout Transfer Surcharge",
              chargeType: "flat",
              chargeValue: numPayout,
              isActive: true,
            },
          });
        }
      }
    }

    return res.json({
      success: true,
      message: `Specific rates applied successfully for ${profile.fullName || resolvedUserId}`,
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

router.post("/user-specific-rates/:userId/reset", async (req: Request, res: Response) => {
  try {
    const { userId } = req.params;
    const profile = await prisma.profile.findFirst({
      where: { OR: [{ userId }, { id: userId }] },
    });
    const resolvedUserId = profile?.userId || userId;

    if (USER_CARD_OVERRIDES[resolvedUserId]) {
      delete USER_CARD_OVERRIDES[resolvedUserId];
      persistUserCardOverrides();
    }

    await prisma.userCommissionOverride.deleteMany({
      where: { targetUserId: resolvedUserId },
    });

    return res.json({
      success: true,
      message: "Custom rates reset to role defaults successfully.",
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// Endpoint to fetch active user card overrides for admin table indicators
router.get("/user-card-overrides", async (_req: Request, res: Response) => {
  try {
    return res.json({
      success: true,
      overrides: USER_CARD_OVERRIDES,
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// ─── 5. GET & POST Webhook Destination Configuration ──────────────────────────
// Configure Callback Destination as mentioned in docs
router.get("/webhook-config", async (_req: Request, res: Response) => {
  res.json({
    success: true,
    callbackUrl: configuredPgCallbackUrl || "Not set",
    supportedPayload: {
      txnId: "240318123456",
      mid: "MID12345",
      tid: "TID12345",
      amount: 1000,
      currencyCode: "INR",
      paymentMode: "CARD",
      status: "SUCCESS",
      settlementStatus: "SETTLED",
      creditedAmount: 985,
    },
  });
});

router.post("/webhook-config", async (req: Request, res: Response) => {
  try {
    const { callbackUrl, password } = req.body;
    
    // In production, verify account password if provided
    if (password) {
      // Password provided for verification
    }

    configuredPgCallbackUrl = (callbackUrl || "").trim();
    res.json({
      success: true,
      message: configuredPgCallbackUrl ? "PG Callback URL saved successfully" : "PG Callback URL cleared",
      callbackUrl: configuredPgCallbackUrl || "Not set",
    });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message || "Failed to save webhook config" });
  }
});

// ─── 6. Webhook Callback Handler ──────────────────────────────────────────────
// POST /pg-callback and /api/client/pg/callback
// Delivered by Cognate PG switch upon payment completion
export async function handlePgCallback(req: Request, res: Response) {
  try {
    const payload = req.body;
    console.log("[PG Webhook Callback Received]", JSON.stringify(payload, null, 2));

    const {
      txnId,
      mid,
      tid,
      amount,
      currencyCode = "INR",
      paymentMode = "CARD",
      paymentCardType,
      paymentCardBrand,
      rrNumber,
      deviceSerial,
      postingDate,
      status = "SUCCESS",
      authCode,
      batchNumber,
      customerName,
      customerReceiptUrl,
      formattedPan,
      settlementStatus = "SETTLED",
      txnType = "SALE",
      creditedAmount,
      holdWalletBalanceAfter,
      walletBalanceAfter,
      clientRef,
      reference,
      orderId,
    } = payload;

    const rawCard =
      payload.payment_method?.card ||
      payload.payment?.payment_method?.card ||
      payload.data?.payment?.payment_method?.card ||
      payload.card ||
      payload.cardDetails ||
      {};

    const cbBrand =
      paymentCardBrand ||
      payload.payment_card_brand ||
      payload.cardBrand ||
      payload.card_brand ||
      payload.network ||
      payload.card_network ||
      rawCard.card_network ||
      rawCard.network ||
      rawCard.brand ||
      rawCard.card_brand;
    const cbType =
      paymentCardType ||
      payload.payment_card_type ||
      paymentMode ||
      payload.payment_mode ||
      payload.cardType ||
      payload.card_type ||
      rawCard.card_type ||
      rawCard.type;
    const cbClass =
      payload.classification ||
      payload.cardClassification ||
      payload.card_classification ||
      payload.subType ||
      payload.sub_type ||
      rawCard.card_sub_type ||
      rawCard.sub_type ||
      rawCard.classification ||
      undefined;

    const lookupRef =
      clientRef ||
      payload.client_ref ||
      payload.client_ref_id ||
      payload.clientRefId ||
      reference ||
      payload.reference_id ||
      orderId ||
      payload.order_id ||
      payload.data?.order?.order_id ||
      txnId ||
      payload.txn_id ||
      payload.transaction_id ||
      payload.data?.payment?.cf_payment_id ||
      rrNumber;

    if (!lookupRef && !txnId) {
      return res.status(400).json({
        success: false,
        message: "Missing txnId, rrNumber, or clientRef in webhook payload",
      });
    }

    // Log the incoming callback into system audit logs
    await logSystemActivity({
      severity: "info",
      action: `[PG Callback] Received for TxnId: ${txnId || lookupRef}, Status: ${status}, Amount: ₹${amount}`,
      module: "webhook_callback",
    });

    // Look up transaction
    const txn = await prisma.transaction.findFirst({
      where: {
        OR: [
          ...(lookupRef ? [{ refId: String(lookupRef) }, { clientRefId: String(lookupRef) }] : []),
          ...(txnId ? [{ refId: String(txnId) }] : []),
          ...(rrNumber ? [{ refId: String(rrNumber) }] : []),
        ],
      },
    });

    const isSuccess =
      String(status).toUpperCase() === "SUCCESS" ||
      String(settlementStatus).toUpperCase() === "SETTLED" ||
      String(payload.order_status || payload.payment_status || "").toUpperCase() === "PAID" ||
      String(payload.order_status || payload.payment_status || "").toUpperCase() === "SUCCESS";

    const cbNorm = normalizeCardAttributes(cbBrand, cbType, cbClass);
    const cbCardDisplay = cbNorm.network
      ? `${cbNorm.network.toUpperCase()} · ${cbNorm.cardType.toUpperCase()} (${(cbNorm.classification || "CONSUMER").toUpperCase()})`
      : "";

    if (txn) {
      const newStatus = isSuccess ? "success" : "failed";

      await prisma.transaction.update({
        where: { id: txn.id },
        data: {
          status: newStatus,
          refId: txnId ? String(txnId) : txn.refId,
          sender: customerName || txn.sender,
          beneficiary: cbCardDisplay ? `Merchant PG Wallet (${cbCardDisplay})` : txn.beneficiary,
        },
      });

      if (isSuccess && txn.status !== "success" && txn.status !== "completed") {
        const alreadyCredited = await prisma.walletTransaction.findFirst({
          where: {
            toUserId: txn.userId,
            type: "pg_payin_collection",
            reference: { in: [String(lookupRef), String(txnId), txn.clientRefId, txn.refId].filter(Boolean) as string[] },
          },
        });

        if (!alreadyCredited) {
          const cbIsChaloSafar =
            String(txn.provider || "").toLowerCase() === "cs_pg2" ||
            String(txn.provider || "").toLowerCase().includes("chalo") ||
            String(txn.category || "").includes("CS PG2") ||
            String(txn.category || "").includes("PG 2");
          const cbGateway: PgGatewayKey = cbIsChaloSafar ? "pg2" : "pg1";
          const cbOvKeys = cbIsChaloSafar ? ["cs_pg2", "pg2", "pg"] : ["co_pg1", "pg1", "pg"];
          const numAmt = Number(amount || txn.amount || 0);
          let userPgOverrideRate: number | null = null;
          let userRole: string | undefined = undefined;
          if (txn.userId) {
            try {
              const uRole = await prisma.userRole.findFirst({
                where: { userId: txn.userId },
              });
              if (uRole?.role) userRole = String(uRole.role);

              const profile = await prisma.profile.findFirst({ where: { userId: txn.userId } });
              const targetIds = [txn.userId, ...(profile ? [profile.id] : [])];
              const ovs = await prisma.userCommissionOverride.findMany({
                where: { targetUserId: { in: targetIds }, serviceKey: { in: cbOvKeys }, isActive: true },
              });
              const ov =
                ovs.find((o) => o.serviceKey === (cbIsChaloSafar ? "cs_pg2" : "co_pg1")) ||
                ovs.find((o) => o.serviceKey === "pg") ||
                ovs[0];
              if (ov) {
                userPgOverrideRate = Number(ov.chargeValue ?? ov.commissionValue ?? 0);
              }
            } catch (_) {}
          }
          let callbackSettlementType: "T0" | "T1" = "T0";
          try {
            const uSet = await prisma.userSettlementSetting.findUnique({
              where: { userId: txn.userId },
            });
            if (uSet?.settlementType?.toUpperCase() === "T1") {
              callbackSettlementType = "T1";
            }
          } catch (_) {}

          const { ratePercent, chargeAmount: calcFee, netAmount: calcNet, settlementType: effectiveSettlementType } = calculatePgCardCharge(
            numAmt,
            {
              network: cbBrand,
              classification: cbClass,
              cardType: cbType,
              targetRole: userRole,
              settlementType: callbackSettlementType,
              gateway: cbGateway,
              userId: txn.userId,
            },
            userPgOverrideRate
          );
          // Deduct platform rate/charge; do NOT use raw upstream creditedAmount (which is customer gross payment)
          const netCredit = numAmt > 0 ? Math.max(0, Math.round((numAmt - calcFee) * 100) / 100) : calcNet;
          const wallet = await prisma.wallet.findUnique({ where: { userId: txn.userId } });

          if (wallet && netCredit > 0) {
            if (effectiveSettlementType === "T1") {
              // T+1 Mode: Credit t1Balance (Hold) and release next day at 11:30 AM
              const newT1Balance = Number(wallet.t1Balance || 0) + netCredit;
              await prisma.$transaction([
                prisma.wallet.update({
                  where: { userId: txn.userId },
                  data: { t1Balance: newT1Balance },
                }),
                prisma.walletTransaction.create({
                  data: {
                    toUserId: txn.userId,
                    amount: netCredit,
                    type: "pg_payin_t1_hold",
                    description: `Payment Gateway Pay-in received (${cbCardDisplay || "CARD"}) (T+1 Settlement Pending) (Txn: ${txnId || lookupRef}, Mode: ${paymentMode}) - Gross: ₹${numAmt}, Rate T1: ${ratePercent}%, Fee: ₹${calcFee}, Net: ₹${netCredit} - Auto-releases next day at 11:30 AM`,
                    toBalanceAfter: Number(wallet.balance),
                    createdBy: txn.userId,
                    reference: String(lookupRef || txnId),
                  },
                }),
                prisma.settlementHold.create({
                  data: {
                    userId: txn.userId,
                    amount: netCredit,
                    reason: `PG T+1 Payin Hold for Order ${txn.clientRefId || txnId}`,
                    status: "active",
                    placedBy: txn.userId,
                  },
                }),
                prisma.notification.create({
                  data: {
                    userId: txn.userId,
                    title: "PG Payment Received (T+1 Settlement) ⏳",
                    message: `₹${netCredit} received via PG and placed on hold in T+1 balance (Gross: ₹${numAmt}, Fee: ₹${calcFee} at ${ratePercent}%). Will be credited to your main wallet next day at 11:30 AM.`,
                    type: "transaction",
                  },
                }),
              ]);
            } else {
              // T+0 Mode: Instant Settlement to main wallet
              const newBalance = Number(wallet.balance) + netCredit;
              await prisma.$transaction([
                prisma.wallet.update({
                  where: { userId: txn.userId },
                  data: { balance: newBalance },
                }),
                prisma.walletTransaction.create({
                  data: {
                    toUserId: txn.userId,
                    amount: netCredit,
                    type: "pg_payin_collection",
                    description: `Payment Gateway Pay-in received (${cbCardDisplay || "CARD"}) (T+0 Instant) (Txn: ${txnId || lookupRef}, Mode: ${paymentMode}) - Gross: ₹${numAmt}, Rate T0: ${ratePercent}%, Fee: ₹${calcFee}, Net: ₹${netCredit}`,
                    toBalanceAfter: newBalance,
                    createdBy: txn.userId,
                    reference: String(lookupRef || txnId),
                  },
                }),
                prisma.notification.create({
                  data: {
                    userId: txn.userId,
                    title: "PG Payment Credited 💳",
                    message: `₹${netCredit} credited to your wallet (Gross: ₹${numAmt}, Fee: ₹${calcFee} at ${ratePercent}%) for Order ${txn.clientRefId || txnId}.`,
                    type: "transaction",
                  },
                }),
              ]);
            }

          try {
            await distributeHierarchyMargin({
              serviceKey: "pg",
              amount: numAmt,
              retailerUserId: txn.userId,
              referenceId: String(lookupRef || txnId),
              network: paymentCardBrand,
              classification: paymentCardType || txnType,
              cardType: paymentMode,
            });
          } catch (hErr) {
            console.error("[PG Hierarchy Margin Error in callback]:", hErr);
          }
        }
      }
    }
  } else if (
    (mid !== undefined && tid !== undefined) ||
    deviceSerial !== undefined ||
    String(txnType || "").toUpperCase() === "SALE"
  ) {
    const { processPosWebhookPayload } = await import("../services/posService");
    const posRes = await processPosWebhookPayload(payload);
    return res.status(200).json(posRes);
  }

    // Always return HTTP 200 JSON to acknowledge callback receipt
    return res.status(200).json({
      success: true,
      message: "PG transaction callback processed and recorded successfully",
      txnId: txnId || lookupRef,
      status: isSuccess ? "PROCESSED" : "FAILED",
      receivedAt: new Date().toISOString(),
    });
  } catch (err: any) {
    console.error("[PG Callback Handler Error]", err);
    res.status(500).json({
      success: false,
      message: "Error processing PG webhook callback: " + (err.message || "Unknown error"),
    });
  }
}

// Mount callback route on router as well
router.post("/callback", handlePgCallback);

export default router;
