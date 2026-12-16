import fs from "fs";
import path from "path";

export interface SecuritySettings {
  twoFactorAuth: boolean;
  tpinSystem: boolean;
  ipWhitelisting: boolean;
  allowedIps: string[];
  strictWalletRules?: boolean; // When true: Main Wallet for (BBPS AB, Payout AB); QR Wallet for (BBPS QR, Payout QR, CC Bill)
  updatedAt?: string;
  updatedBy?: string;
}

const SETTINGS_FILE = path.join(__dirname, "../../data/security_settings.json");

const DEFAULT_SETTINGS: SecuritySettings = {
  twoFactorAuth: true,
  tpinSystem: true,
  ipWhitelisting: false,
  allowedIps: ["127.0.0.1", "::1"],
  strictWalletRules: true,
};

let cachedSettings: SecuritySettings = { ...DEFAULT_SETTINGS };
let isLoaded = false;

function ensureDataDirectory() {
  const dir = path.dirname(SETTINGS_FILE);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

export function loadSecuritySettings(): SecuritySettings {
  try {
    ensureDataDirectory();
    if (fs.existsSync(SETTINGS_FILE)) {
      const raw = fs.readFileSync(SETTINGS_FILE, "utf-8");
      const parsed = JSON.parse(raw);
      cachedSettings = {
        twoFactorAuth: typeof parsed.twoFactorAuth === "boolean" ? parsed.twoFactorAuth : DEFAULT_SETTINGS.twoFactorAuth,
        tpinSystem: typeof parsed.tpinSystem === "boolean" ? parsed.tpinSystem : DEFAULT_SETTINGS.tpinSystem,
        ipWhitelisting: typeof parsed.ipWhitelisting === "boolean" ? parsed.ipWhitelisting : DEFAULT_SETTINGS.ipWhitelisting,
        allowedIps: Array.isArray(parsed.allowedIps) ? parsed.allowedIps : DEFAULT_SETTINGS.allowedIps,
        strictWalletRules: typeof parsed.strictWalletRules === "boolean" ? parsed.strictWalletRules : true,
        updatedAt: parsed.updatedAt || new Date().toISOString(),
        updatedBy: parsed.updatedBy,
      };
    } else {
      cachedSettings = { ...DEFAULT_SETTINGS, updatedAt: new Date().toISOString() };
      fs.writeFileSync(SETTINGS_FILE, JSON.stringify(cachedSettings, null, 2), "utf-8");
    }
    isLoaded = true;
  } catch (err: any) {
    console.warn("[SecuritySettings] Failed to read security_settings.json, using defaults:", err.message);
    cachedSettings = { ...DEFAULT_SETTINGS };
  }
  return cachedSettings;
}

export function getSecuritySettings(): SecuritySettings {
  if (!isLoaded) {
    return loadSecuritySettings();
  }
  return cachedSettings;
}

export function updateSecuritySettings(
  updates: Partial<SecuritySettings>,
  updatedBy: string = "Admin"
): SecuritySettings {
  const current = getSecuritySettings();
  const next: SecuritySettings = {
    ...current,
    ...updates,
    updatedAt: new Date().toISOString(),
    updatedBy,
  };

  try {
    ensureDataDirectory();
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(next, null, 2), "utf-8");
    cachedSettings = next;
    isLoaded = true;
  } catch (err: any) {
    console.error("[SecuritySettings] Failed to persist security_settings.json:", err.message);
  }

  return cachedSettings;
}

export function addWhitelistedIp(ip: string, updatedBy: string = "Admin"): SecuritySettings {
  const cleanIp = ip.trim().replace(/^::ffff:/, "");
  if (!cleanIp) return getSecuritySettings();

  const current = getSecuritySettings();
  const existing = new Set(current.allowedIps.map((i) => i.trim().replace(/^::ffff:/, "")));
  existing.add(cleanIp);

  return updateSecuritySettings({ allowedIps: Array.from(existing) }, updatedBy);
}

export function removeWhitelistedIp(ip: string, updatedBy: string = "Admin"): SecuritySettings {
  const cleanIp = ip.trim().replace(/^::ffff:/, "");
  const current = getSecuritySettings();
  const filtered = current.allowedIps.filter((i) => i.trim().replace(/^::ffff:/, "") !== cleanIp);

  return updateSecuritySettings({ allowedIps: filtered }, updatedBy);
}
