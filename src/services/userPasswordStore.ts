import fs from "fs";
import path from "path";

const PASSWORDS_FILE = path.join(__dirname, "../../data/user_passwords.json");

let cachedPasswords: Record<string, string> = {};
let isLoaded = false;

function ensureDataDirectory() {
  const dir = path.dirname(PASSWORDS_FILE);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function loadPasswords(): Record<string, string> {
  if (isLoaded) return cachedPasswords;
  try {
    ensureDataDirectory();
    if (fs.existsSync(PASSWORDS_FILE)) {
      const raw = fs.readFileSync(PASSWORDS_FILE, "utf-8");
      cachedPasswords = JSON.parse(raw);
    } else {
      cachedPasswords = {};
      fs.writeFileSync(PASSWORDS_FILE, JSON.stringify(cachedPasswords, null, 2), "utf-8");
    }
    isLoaded = true;
  } catch (err) {
    console.warn("[PasswordStore] Error loading user passwords file:", err);
    cachedPasswords = {};
  }
  return cachedPasswords;
}

function persistPasswords(): void {
  try {
    ensureDataDirectory();
    fs.writeFileSync(PASSWORDS_FILE, JSON.stringify(cachedPasswords, null, 2), "utf-8");
  } catch (err) {
    console.error("[PasswordStore] Error saving user passwords file:", err);
  }
}

export function getUserVisiblePassword(userId: string): string | null {
  const store = loadPasswords();
  return store[userId] || null;
}

export function setUserVisiblePassword(userId: string, plainText: string): void {
  if (!userId || !plainText) return;
  loadPasswords();
  cachedPasswords[userId] = String(plainText).trim();
  persistPasswords();
}

export function getAllUserVisiblePasswords(): Record<string, string> {
  return { ...loadPasswords() };
}
