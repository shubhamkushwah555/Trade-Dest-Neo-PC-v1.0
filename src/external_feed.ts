/**
 * Optional NSE public snapshot fetcher ported from server/external_feed.py.
 * Supports all 23 official NSE Sectoral Indices (nseindia.com / nseindia.in).
 * Never fabricates data; gracefully falls back if NSE blocks or errors.
 */
import { day, IST_OFFSET_MS, nowMs } from "./engine.ts";
import * as store from "./store.ts";

const HOSTS = ["https://www.nseindia.com/", "https://www.nseindia.in/"];

function buildHeaders(home: string) {
  return {
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
    Accept: "application/json, text/plain, */*",
    "Accept-Language": "en-US,en;q=0.9",
    Referer: home,
  };
}

// Canonical 23 official NSE Sectoral Indices (matching NSE Heatmap Sectoral Indices(23))
export const SECTOR_INDEX_ALIASES: Record<string, string[]> = {
  "NIFTY AUTO": ["NIFTY AUTO"],
  "NIFTY BANK": ["NIFTY BANK"],
  "NIFTY FIN SERVICE": ["NIFTY FINANCIAL SERVICES", "NIFTY FIN SERVICE"],
  "NIFTY FINSRV25 50": [
    "NIFTY FINANCIAL SERVICES 25/50",
    "NIFTY FINSRV25 50",
    "NIFTY FINSRV2550",
  ],
  "NIFTY FMCG": ["NIFTY FMCG"],
  "NIFTY IT": ["NIFTY IT"],
  "NIFTY MEDIA": ["NIFTY MEDIA"],
  "NIFTY METAL": ["NIFTY METAL"],
  "NIFTY PHARMA": ["NIFTY PHARMA"],
  "NIFTY PSU BANK": ["NIFTY PSU BANK"],
  "NIFTY REALTY": ["NIFTY REALTY"],
  "NIFTY PVT BANK": ["NIFTY PRIVATE BANK", "NIFTY PVT BANK"],
  "NIFTY HEALTHCARE INDEX": ["NIFTY HEALTHCARE INDEX", "NIFTY HEALTHCARE"],
  "NIFTY CONSR DURBL": [
    "NIFTY CONSUMER DURABLES",
    "NIFTY CONSR DURBL",
    "NIFTY CONSR DURABLES",
  ],
  "NIFTY OIL AND GAS": ["NIFTY OIL & GAS", "NIFTY OIL AND GAS"],
  "NIFTY MIDSML HLTH": [
    "NIFTY MIDSMALL HEALTHCARE",
    "NIFTY MIDSML HLTH",
    "NIFTY MIDSML HEALTHCARE",
  ],
  "NIFTY CHEMICALS": ["NIFTY CHEMICALS"],
  "NIFTY500 HEALTH": ["NIFTY500 HEALTHCARE", "NIFTY500 HEALTH"],
  "NIFTY FINSEREXBNK": [
    "NIFTY FINANCIAL SERVICES EX-BANK",
    "NIFTY FINSEREXBNK",
    "NIFTY FIN SERV EX-BANK",
  ],
  "NIFTY MS FIN SERV": [
    "NIFTY MIDSMALL FINANCIAL SERVICES",
    "NIFTY MS FIN SERV",
    "NIFTY MIDSML FIN SERV",
  ],
  "NIFTY MS IT TELCM": [
    "NIFTY MIDSMALL IT & TELECOM",
    "NIFTY MS IT TELCM",
    "NIFTY MIDSMALL IT AND TELECOM",
  ],
  "NIFTY CEMENT": ["NIFTY CEMENT"],
  "NIFTY REITS REINV": [
    "NIFTY REITS & INVITS",
    "NIFTY REITS REINV",
    "NIFTY REITS AND INVITS",
  ],
};

const MONTHS: Record<string, number> = {
  JAN: 0,
  FEB: 1,
  MAR: 2,
  APR: 3,
  MAY: 4,
  JUN: 5,
  JUL: 6,
  AUG: 7,
  SEP: 8,
  OCT: 9,
  NOV: 10,
  DEC: 11,
};

function decimal(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const x = Number(String(value).trim().replace(/,/g, ""));
  return Number.isFinite(x) ? x : null;
}

function parseIstDateTime(raw: unknown): { date: string; ts: number } | null {
  const s = String(raw ?? "").trim();
  if (!s) return null;
  const m1 = s.match(
    /^(\d{1,2})-([A-Za-z]{3})-(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/,
  );
  if (m1) {
    const mo = MONTHS[m1[2].toUpperCase()];
    if (mo === undefined) return null;
    const d = Number(m1[1]);
    const y = Number(m1[3]);
    const h = Number(m1[4] ?? 0);
    const mi = Number(m1[5] ?? 0);
    const sec = Number(m1[6] ?? 0);
    const ts = Date.UTC(y, mo, d, h, mi, sec) - IST_OFFSET_MS;
    const date = `${String(y).padStart(4, "0")}-${String(mo + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    return { date, ts };
  }
  const m2 = s.match(
    /^(\d{4})-(\d{2})-(\d{2})(?:[T\s]+(\d{2}):(\d{2})(?::(\d{2}))?)?$/,
  );
  if (m2) {
    const y = Number(m2[1]);
    const mo = Number(m2[2]) - 1;
    const d = Number(m2[3]);
    const h = Number(m2[4] ?? 0);
    const mi = Number(m2[5] ?? 0);
    const sec = Number(m2[6] ?? 0);
    const ts = Date.UTC(y, mo, d, h, mi, sec) - IST_OFFSET_MS;
    return { date: `${m2[1]}-${m2[2]}-${m2[3]}`, ts };
  }
  return null;
}

function extractCookies(res: Response): string {
  const anyHeaders = res.headers as Headers & { getSetCookie?: () => string[] };
  const list =
    typeof anyHeaders.getSetCookie === "function"
      ? anyHeaders.getSetCookie()
      : res.headers.get("set-cookie")
        ? [res.headers.get("set-cookie")!]
        : [];
  return list.map((c) => c.split(";")[0]).filter(Boolean).join("; ");
}

async function fetchNseJson(apiPath: string): Promise<unknown> {
  let lastErr: Error & { status?: number } = new Error("NSE unavailable");
  for (const home of HOSTS) {
    try {
      const headers = buildHeaders(home);
      const homeRes = await fetch(home, {
        headers,
        signal: AbortSignal.timeout(7000),
      });
      const cookie = extractCookies(homeRes);
      const res = await fetch(home + apiPath, {
        headers: cookie ? { ...headers, Cookie: cookie } : headers,
        signal: AbortSignal.timeout(9000),
      });
      if (!res.ok) {
        const err = new Error(`NSE HTTP ${res.status}`) as Error & { status?: number };
        err.status = res.status;
        lastErr = err;
        continue;
      }
      return await res.json();
    } catch (e) {
      lastErr = e as Error & { status?: number };
    }
  }
  throw lastErr;
}

export interface SectorIndexRecord {
  price: number;
  pct: number;
  ts: number;
  index: string;
  open?: number | null;
  high?: number | null;
  low?: number | null;
  prev_close?: number | null;
}

export async function fetchAllIndices(): Promise<{
  ok: boolean;
  message: string;
  sectorCount: number;
}> {
  try {
    const obj = (await fetchNseJson("api/allIndices")) as {
      data?: Array<Record<string, unknown>>;
      timestamp?: string;
    };
    if (!obj || !Array.isArray(obj.data)) {
      return { ok: false, message: "NSE returned unexpected payload", sectorCount: 0 };
    }
    const aliasToKey = new Map<string, string>();
    for (const [key, aliases] of Object.entries(SECTOR_INDEX_ALIASES)) {
      aliasToKey.set(key.toUpperCase(), key);
      for (const a of aliases) aliasToKey.set(a.toUpperCase(), key);
    }

    const values: Record<string, SectorIndexRecord> = {};
    let dateStr: string | null = null;
    let latestTs = 0;

    for (const row of obj.data) {
      if (!row || typeof row !== "object") continue;
      const idxKey = String(row.index ?? "").trim().toUpperCase();
      const symKey = String(row.indexSymbol ?? "").trim().toUpperCase();
      const dt = parseIstDateTime(row.timestamp ?? obj.timestamp);

      if ((idxKey === "INDIA VIX" || symKey === "INDIA VIX") && dt) {
        const price = decimal(row.last);
        const prev = decimal(row.previousClose);
        if (price !== null && price > 0 && dt.date <= day(nowMs())) {
          store.putExternal("vix", {
            date: dt.date,
            price,
            prev_close: prev && prev > 0 ? prev : null,
            ts: dt.ts,
            source: "NSE snapshot",
            fetched_at: nowMs(),
          });
        }
      }

      const sectorKey = aliasToKey.get(idxKey) ?? aliasToKey.get(symKey);
      if (!sectorKey || !dt) continue;
      const last = decimal(row.last);
      const pct = decimal(row.percentChange);
      if (last === null || last <= 0 || pct === null) continue;
      if (dateStr && dt.date !== dateStr) continue;
      dateStr = dt.date;
      latestTs = Math.max(latestTs, dt.ts);
      values[sectorKey] = {
        price: last,
        pct,
        ts: dt.ts,
        index: String(row.index ?? sectorKey),
        open: decimal(row.open),
        high: decimal(row.high),
        low: decimal(row.low),
        prev_close: decimal(row.previousClose),
      };
    }

    const count = Object.keys(values).length;
    if (count > 0 && dateStr && dateStr <= day(nowMs())) {
      store.putExternal("sectors", {
        date: dateStr,
        ts: latestTs,
        values,
        source: "NSE sectoral indices",
        fetched_at: nowMs(),
      });
      return {
        ok: true,
        message: `Updated ${count}/23 official NSE sectoral indices`,
        sectorCount: count,
      };
    }
    return {
      ok: false,
      message: "NSE sectoral index snapshot unavailable",
      sectorCount: 0,
    };
  } catch (e) {
    const err = e as Error & { status?: number };
    const msg = err.status
      ? `NSE HTTP ${err.status}; fallback to sector averages`
      : "NSE unavailable; fallback to sector averages";
    return { ok: false, message: msg, sectorCount: 0 };
  }
}

export async function fetchCashFlow(): Promise<{ ok: boolean; message: string }> {
  try {
    const obj = await fetchNseJson("api/fiidiiTradeReact");
    if (!Array.isArray(obj)) {
      return { ok: false, message: "NSE FII/DII unavailable" };
    }
    const groups = new Map<string, store.ExternalRecord>();
    for (const r of obj as Array<Record<string, unknown>>) {
      if (!r || typeof r !== "object") continue;
      const dt = parseIstDateTime(r.date);
      const category = String(r.category ?? "").toUpperCase();
      const side = category.includes("DII")
        ? "dii"
        : category.includes("FII") || category.includes("FPI")
          ? "fii"
          : null;
      const net = decimal(r.netValue);
      if (dt && side && net !== null && dt.date <= day(nowMs())) {
        const rec = groups.get(dt.date) ?? {
          date: dt.date,
          source: "NSE (provisional)",
          fetched_at: nowMs(),
        };
        rec[side] = net;
        groups.set(dt.date, rec);
      }
    }
    if (!groups.size) {
      return { ok: false, message: "No dated FII/DII data in NSE response" };
    }
    for (const rec of groups.values()) store.putExternal("cash", rec);
    return { ok: true, message: "Updated FII/DII from NSE" };
  } catch (e) {
    const err = e as Error & { status?: number };
    return {
      ok: false,
      message: err.status ? `NSE HTTP ${err.status}` : "NSE unavailable",
    };
  }
}
