/**
 * Encrypted local storage for non-OTP Kotak Neo login fields requested by the user:
 * API Key (Consumer Token), UCC, and Mobile Number.
 *
 * Security guarantees:
 * - TOTP and MPIN are NEVER stored anywhere.
 * - Payload is encrypted at rest with AES-256-GCM using a per-install random key.
 * - Raw Consumer Token is never returned over HTTP; only masked suffix is exposed.
 * - Files are strictly confined to DATA_DIR with 0600 permissions.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(
  process.env.TRADEDESK_DATA_DIR?.trim() || path.join(__dirname, "..", "data"),
);
const KEY_FILE = path.resolve(DATA_DIR, ".profile.key");
const PROFILE_FILE = path.resolve(DATA_DIR, "broker-profile.enc");

export interface SavedBrokerSecret {
  token: string;
  ucc: string;
  mobile: string;
  savedAt: number;
}

export interface SavedBrokerPublic {
  saved: boolean;
  ucc: string;
  mobile: string;
  tokenMasked: string;
  savedAt: number | null;
}

function assertSafePath(target: string): void {
  if (!target.startsWith(DATA_DIR + path.sep)) {
    throw new Error("Invalid storage path");
  }
}

function getOrCreateKey(): Buffer {
  assertSafePath(KEY_FILE);
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (fs.existsSync(KEY_FILE)) {
    const existing = fs.readFileSync(KEY_FILE);
    if (existing.length === 32) return existing;
  }
  const key = crypto.randomBytes(32);
  fs.writeFileSync(KEY_FILE, key, { mode: 0o600 });
  return key;
}

function maskToken(token: string): string {
  const t = token.trim();
  if (!t) return "";
  if (t.length <= 6) return "••••••";
  return `••••••${t.slice(-4)}`;
}

export function saveBrokerProfile(data: {
  token: string;
  ucc: string;
  mobile: string;
}): SavedBrokerPublic {
  const key = getOrCreateKey();
  assertSafePath(PROFILE_FILE);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const record: SavedBrokerSecret = {
    token: data.token.trim(),
    ucc: data.ucc.trim().toUpperCase(),
    mobile: data.mobile.trim(),
    savedAt: Date.now(),
  };
  const encrypted = Buffer.concat([
    cipher.update(JSON.stringify(record), "utf-8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  const payload = JSON.stringify({
    v: 1,
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    data: encrypted.toString("base64"),
  });
  fs.writeFileSync(PROFILE_FILE, payload, { encoding: "utf-8", mode: 0o600 });
  return {
    saved: true,
    ucc: record.ucc,
    mobile: record.mobile,
    tokenMasked: maskToken(record.token),
    savedAt: record.savedAt,
  };
}

export function loadBrokerSecret(): SavedBrokerSecret | null {
  try {
    assertSafePath(PROFILE_FILE);
    assertSafePath(KEY_FILE);
    if (!fs.existsSync(PROFILE_FILE) || !fs.existsSync(KEY_FILE)) return null;
    const key = fs.readFileSync(KEY_FILE);
    if (key.length !== 32) return null;
    const raw = JSON.parse(fs.readFileSync(PROFILE_FILE, "utf-8"));
    if (!raw || raw.v !== 1 || !raw.iv || !raw.tag || !raw.data) return null;
    const decipher = crypto.createDecipheriv(
      "aes-256-gcm",
      key,
      Buffer.from(raw.iv, "base64"),
    );
    decipher.setAuthTag(Buffer.from(raw.tag, "base64"));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(raw.data, "base64")),
      decipher.final(),
    ]).toString("utf-8");
    const parsed = JSON.parse(decrypted) as SavedBrokerSecret;
    if (!parsed?.token || !parsed?.ucc || !parsed?.mobile) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function getBrokerProfilePublic(): SavedBrokerPublic {
  const secret = loadBrokerSecret();
  if (!secret) {
    return {
      saved: false,
      ucc: "",
      mobile: "",
      tokenMasked: "",
      savedAt: null,
    };
  }
  return {
    saved: true,
    ucc: secret.ucc,
    mobile: secret.mobile,
    tokenMasked: maskToken(secret.token),
    savedAt: secret.savedAt ?? null,
  };
}

export function clearBrokerProfile(): void {
  try {
    assertSafePath(PROFILE_FILE);
    if (fs.existsSync(PROFILE_FILE)) fs.unlinkSync(PROFILE_FILE);
  } catch {
    // ignore unlink failure
  }
}
