/**
 * Server-side Kotak Neo API v2 connector.
 * Keeps all broker credentials and session tokens strictly in server RAM —
 * never written to disk, database, browser storage, or API responses.
 */
export interface KotakCredentials {
  token: string;
  ucc: string;
  mobile: string;
  totp: string;
  mpin: string;
}

interface KotakSession {
  tradingToken: string;
  tradingSid: string;
  baseUrl: string;
  uccMasked: string;
  connectedAt: number;
}

export interface KotakStatus {
  connected: boolean;
  uccMasked: string | null;
  connectedAt: number | null;
  lastError: string | null;
  lastSync: number | null;
}

const LOGIN_URL = "https://mis.kotaksecurities.com/login/1.0/tradeApiLogin";
const VALIDATE_URL = "https://mis.kotaksecurities.com/login/1.0/tradeApiValidate";
const NEO_FIN_KEY = "neotradeapi";
const TIMEOUT_MS = 10000;

let activeSession: KotakSession | null = null;
let lastError: string | null = null;
let lastSync: number | null = null;

function isAllowedKotakHost(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== "https:") return false;
    const host = u.hostname.toLowerCase();
    return (
      host === "kotaksecurities.com" ||
      host.endsWith(".kotaksecurities.com") ||
      host === "kotakneo.com" ||
      host.endsWith(".kotakneo.com")
    );
  } catch {
    return false;
  }
}

function normalizeMobile(raw: string): string {
  const digits = raw.replace(/\D/g, "");
  if (digits.length === 10) return `+91${digits}`;
  if (digits.length === 12 && digits.startsWith("91")) return `+${digits}`;
  throw new Error("Enter a valid 10-digit Indian mobile number");
}

function maskUcc(ucc: string): string {
  const trimmed = ucc.trim();
  if (trimmed.length <= 2) return "***";
  return `${trimmed[0]}${"*".repeat(Math.min(4, trimmed.length - 2))}${trimmed.at(-1)}`;
}

export function validateCredentials(raw: unknown): KotakCredentials {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Broker credentials are required");
  }
  const obj = raw as Record<string, unknown>;
  const token = typeof obj.token === "string" ? obj.token.trim() : "";
  const ucc = typeof obj.ucc === "string" ? obj.ucc.trim().toUpperCase() : "";
  const mobileRaw = typeof obj.mobile === "string" ? obj.mobile.trim() : "";
  const totp = typeof obj.totp === "string" ? obj.totp.trim() : "";
  const mpin = typeof obj.mpin === "string" ? obj.mpin.trim() : "";

  if (token.length < 10 || token.length > 4096) {
    throw new Error("Enter a valid Kotak Consumer Token");
  }
  if (!/^[A-Z0-9_-]{3,24}$/.test(ucc)) {
    throw new Error("Enter a valid Unique Client Code (UCC)");
  }
  const mobile = normalizeMobile(mobileRaw);
  if (!/^\d{6}$/.test(totp)) {
    throw new Error("TOTP must be a 6-digit number");
  }
  if (!/^\d{6}$/.test(mpin)) {
    throw new Error("MPIN must be a 6-digit number");
  }
  return { token, ucc, mobile, totp, mpin };
}

async function postJson(
  url: string,
  headers: Record<string, string>,
  body: Record<string, string>,
): Promise<{ status: number; data: Record<string, unknown> }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "neo-fin-key": NEO_FIN_KEY,
        ...headers,
      },
      body: JSON.stringify(body),
      redirect: "error",
      signal: ctrl.signal,
    });
    let data: Record<string, unknown> = {};
    try {
      const parsed = await res.json();
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        data = parsed as Record<string, unknown>;
      }
    } catch {
      // ignore non-JSON error body
    }
    return { status: res.status, data };
  } finally {
    clearTimeout(timer);
  }
}

function extractNestedString(
  obj: Record<string, unknown>,
  keys: string[],
): string {
  const sources: Array<Record<string, unknown>> = [obj];
  if (obj.data && typeof obj.data === "object" && !Array.isArray(obj.data)) {
    sources.push(obj.data as Record<string, unknown>);
  }
  if (Array.isArray(obj.error) && obj.error[0] && typeof obj.error[0] === "object") {
    sources.push(obj.error[0] as Record<string, unknown>);
  }
  for (const src of sources) {
    for (const k of keys) {
      const v = src[k];
      if (typeof v === "string" && v.trim()) return v.trim();
    }
  }
  return "";
}

export async function loginKotak(
  creds: KotakCredentials,
): Promise<{ ok: boolean; status: KotakStatus; message: string }> {
  try {
    // Step 1: tradeApiLogin (TOTP)
    const step1 = await postJson(
      LOGIN_URL,
      { Authorization: creds.token },
      {
        mobileNumber: creds.mobile,
        ucc: creds.ucc,
        totp: creds.totp,
      },
    );

    if (step1.status < 200 || step1.status >= 300) {
      const msg =
        extractNestedString(step1.data, ["message", "errMsg", "error"]) ||
        `Kotak login rejected (HTTP ${step1.status})`;
      lastError = msg.slice(0, 140);
      return { ok: false, status: getKotakStatus(), message: lastError };
    }

    const viewToken = extractNestedString(step1.data, ["token", "viewToken"]);
    const viewSid = extractNestedString(step1.data, ["sid", "Sid"]);
    if (!viewToken || !viewSid) {
      lastError = "Kotak login response missing pre-auth token";
      return { ok: false, status: getKotakStatus(), message: lastError };
    }

    // Step 2: tradeApiValidate (MPIN)
    // Kotak Neo v2 requires Authorization (consumer token), Auth (view token), and Sid (view sid).
    const step2 = await postJson(
      VALIDATE_URL,
      {
        Authorization: creds.token,
        Auth: viewToken,
        Sid: viewSid,
      },
      { mpin: creds.mpin },
    );

    if (step2.status < 200 || step2.status >= 300) {
      const msg =
        extractNestedString(step2.data, ["message", "errMsg", "error", "errorMessage"]) ||
        `Kotak MPIN validation rejected (HTTP ${step2.status})`;
      lastError = msg.slice(0, 140);
      return { ok: false, status: getKotakStatus(), message: lastError };
    }

    const tradingToken = extractNestedString(step2.data, ["token", "TRADING_TOKEN"]);
    const tradingSid = extractNestedString(step2.data, ["sid", "Sid", "TRADING_SID"]);
    const rawBaseUrl =
      extractNestedString(step2.data, ["baseUrl", "BASE_URL"]) ||
      "https://gw-napi.kotaksecurities.com";

    if (!tradingToken || !tradingSid) {
      lastError = "Kotak MPIN response missing trading session token";
      return { ok: false, status: getKotakStatus(), message: lastError };
    }

    if (!isAllowedKotakHost(rawBaseUrl)) {
      lastError = "Kotak returned an unrecognized gateway URL";
      return { ok: false, status: getKotakStatus(), message: lastError };
    }

    activeSession = {
      tradingToken,
      tradingSid,
      baseUrl: rawBaseUrl.replace(/\/+$/, ""),
      uccMasked: maskUcc(creds.ucc),
      connectedAt: Date.now(),
    };
    lastError = null;
    lastSync = Date.now();
    return {
      ok: true,
      status: getKotakStatus(),
      message: `Connected to Kotak Neo (${activeSession.uccMasked})`,
    };
  } catch (err) {
    const msg =
      err instanceof Error && err.name === "AbortError"
        ? "Kotak API request timed out"
        : "Unable to reach Kotak Neo API from this server";
    lastError = msg;
    return { ok: false, status: getKotakStatus(), message: msg };
  }
}

export function disconnectKotak(): void {
  activeSession = null;
  lastError = null;
  lastSync = null;
}

export function isKotakConnected(): boolean {
  return activeSession !== null;
}

export function getKotakStatus(): KotakStatus {
  return {
    connected: activeSession !== null,
    uccMasked: activeSession?.uccMasked ?? null,
    connectedAt: activeSession?.connectedAt ?? null,
    lastError,
    lastSync,
  };
}

/**
 * Queries Kotak Neo quotes endpoint for a small batch of neo symbols.
 * Safe no-op if no active session is present.
 */
export async function fetchKotakQuotes(
  neoSymbols: string[],
): Promise<{ ok: boolean; quotes: Array<Record<string, unknown>>; error?: string }> {
  if (!activeSession || !neoSymbols.length) {
    return { ok: false, quotes: [], error: "No active Kotak session" };
  }
  const safeSyms = neoSymbols
    .slice(0, 50)
    .map((s) => s.trim())
    .filter((s) => /^[a-z0-9_|&.-]+$/i.test(s));
  if (!safeSyms.length) return { ok: false, quotes: [], error: "No valid symbols" };

  const query = safeSyms.map((s) => encodeURIComponent(s)).join(",");
  const url = `${activeSession.baseUrl}/script-details/1.0/quotes/neosymbol/${query}/all`;
  if (!isAllowedKotakHost(url)) {
    return { ok: false, quotes: [], error: "Blocked gateway URL" };
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: "GET",
      headers: {
        Auth: activeSession.tradingToken,
        Sid: activeSession.tradingSid,
        Accept: "application/json",
        "neo-fin-key": NEO_FIN_KEY,
      },
      redirect: "error",
      signal: ctrl.signal,
    });
    if (res.status === 401 || res.status === 403) {
      lastError = "Kotak session expired; please sign in again";
      activeSession = null;
      return { ok: false, quotes: [], error: lastError };
    }
    if (!res.ok) {
      return { ok: false, quotes: [], error: `Kotak quotes HTTP ${res.status}` };
    }
    const data = await res.json();
    const list = Array.isArray(data)
      ? data
      : Array.isArray((data as { data?: unknown })?.data)
        ? ((data as { data: unknown[] }).data as Array<Record<string, unknown>>)
        : [];
    lastSync = Date.now();
    lastError = null;
    return { ok: true, quotes: list as Array<Record<string, unknown>> };
  } catch (err) {
    const msg =
      err instanceof Error && err.name === "AbortError"
        ? "Kotak quotes request timed out"
        : "Kotak quotes fetch failed";
    lastError = msg;
    return { ok: false, quotes: [], error: msg };
  } finally {
    clearTimeout(timer);
  }
}
