/**
 * Upstream Common Server connector for switching from direct Broker API
 * to a central Trade Desk server (e.g. a VPS in Mumbai/India) later.
 * Validates URLs to prevent SSRF against private/loopback/metadata hosts,
 * and keeps upstream session passwords/cookies strictly in memory.
 */
import net from "node:net";

const TIMEOUT_MS = 8000;

let upstreamPassword: string = process.env.TRADEDESK_SERVER_PASSWORD ?? "";
let upstreamCookie: string | null = null;
let lastServerError: string | null = null;
let lastServerSync: number | null = null;
let cachedSnapshot: Record<string, unknown> | null = null;

function isPrivateOrLocalIp(host: string): boolean {
  const clean = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (
    clean === "localhost" ||
    clean === "0.0.0.0" ||
    clean === "::1" ||
    clean === "::" ||
    clean.endsWith(".local") ||
    clean.endsWith(".internal") ||
    clean.endsWith(".localhost")
  ) {
    return true;
  }

  const ver = net.isIP(clean);
  if (ver === 4) {
    const parts = clean.split(".").map(Number);
    const [a, b] = parts;
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true; // link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  } else if (ver === 6) {
    if (
      clean.startsWith("fc") ||
      clean.startsWith("fd") ||
      clean.startsWith("fe80") ||
      clean.startsWith("::ffff:127.") ||
      clean.startsWith("::ffff:10.") ||
      clean.startsWith("::ffff:169.254.") ||
      clean.startsWith("::ffff:192.168.")
    ) {
      return true;
    }
  }
  return false;
}

export function validateServerUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Enter a valid server URL (e.g. https://tradedesk.yourdomain.com)");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("Server URL must start with https:// or http://");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Do not include credentials inside the server URL");
  }
  if (isPrivateOrLocalIp(parsed.hostname)) {
    throw new Error("Private, local, or metadata host addresses are not allowed");
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
}

export function setUpstreamPassword(password: string): void {
  upstreamPassword = password;
  upstreamCookie = null;
}

export function clearUpstreamSession(): void {
  upstreamCookie = null;
  cachedSnapshot = null;
  lastServerError = null;
  lastServerSync = null;
}

export function hasUpstreamPassword(): boolean {
  return upstreamPassword.length > 0;
}

export function getUpstreamStatus() {
  return {
    connected: cachedSnapshot !== null && lastServerError === null,
    hasPassword: hasUpstreamPassword(),
    lastSync: lastServerSync,
    lastError: lastServerError,
  };
}

async function loginUpstream(baseUrl: string): Promise<boolean> {
  if (!upstreamPassword) return true;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(`${baseUrl}/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ password: upstreamPassword }),
      redirect: "error",
      signal: ctrl.signal,
    });
    if (!res.ok) {
      lastServerError = `Upstream server login failed (HTTP ${res.status})`;
      return false;
    }
    const setCookie = res.headers.get("set-cookie");
    if (setCookie) {
      upstreamCookie = setCookie.split(";")[0].trim();
    }
    return true;
  } catch (err) {
    lastServerError =
      err instanceof Error && err.name === "AbortError"
        ? "Upstream server login timed out"
        : "Cannot reach upstream server for login";
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchUpstreamSnapshot(
  rawBaseUrl: string,
  requestedDate?: string | null,
): Promise<{ ok: boolean; snapshot: Record<string, unknown> | null; error?: string }> {
  let baseUrl = "";
  try {
    baseUrl = validateServerUrl(rawBaseUrl);
  } catch (e) {
    lastServerError = (e as Error).message;
    return { ok: false, snapshot: null, error: lastServerError };
  }
  if (!baseUrl) {
    lastServerError = "Common Server URL is not configured yet";
    return { ok: false, snapshot: null, error: lastServerError };
  }

  const query =
    requestedDate && /^\d{4}-\d{2}-\d{2}$/.test(requestedDate)
      ? `?date=${encodeURIComponent(requestedDate)}`
      : "";
  const url = `${baseUrl}/api/web/snapshot${query}`;

  const attempt = async (): Promise<Response> => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    try {
      const headers: Record<string, string> = { Accept: "application/json" };
      if (upstreamCookie) headers.Cookie = upstreamCookie;
      return await fetch(url, {
        method: "GET",
        headers,
        redirect: "error",
        signal: ctrl.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  };

  try {
    let res = await attempt();
    if (res.status === 401 && upstreamPassword) {
      const loggedIn = await loginUpstream(baseUrl);
      if (!loggedIn) {
        return { ok: false, snapshot: cachedSnapshot, error: lastServerError ?? undefined };
      }
      res = await attempt();
    }
    if (!res.ok) {
      lastServerError = `Upstream server returned HTTP ${res.status}`;
      return { ok: false, snapshot: cachedSnapshot, error: lastServerError };
    }
    const parsed = await res.json();
    if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as { rows?: unknown }).rows)) {
      lastServerError = "Upstream server returned an invalid snapshot format";
      return { ok: false, snapshot: cachedSnapshot, error: lastServerError };
    }
    cachedSnapshot = parsed as Record<string, unknown>;
    lastServerSync = Date.now();
    lastServerError = null;
    return { ok: true, snapshot: cachedSnapshot };
  } catch (err) {
    lastServerError =
      err instanceof Error && err.name === "AbortError"
        ? "Upstream server request timed out"
        : "Cannot reach Common Server URL";
    return { ok: false, snapshot: cachedSnapshot, error: lastServerError };
  }
}
