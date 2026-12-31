/**
 * In-memory data store replacing SQLite (server/store.py) for the
 * stateless Node.js runtime. Data resets on container restart.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULTS,
  day,
  isValidCandle,
  nowMs,
  sessionTime,
  type Candle,
  type Params,
} from "./engine.ts";
import type { Instrument, Quote } from "./trading.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const catalogPath = path.join(__dirname, "catalog.json");

export const CATALOG: Instrument[] = JSON.parse(
  fs.readFileSync(catalogPath, "utf-8"),
);
export const CAT: Record<string, Instrument> = Object.fromEntries(
  CATALOG.map((item) => [item.id, item]),
);

const DEFAULT_WATCH_CANDIDATES = [
  "HDFCBANK",
  "ICICIBANK",
  "KOTAKBANK",
  "AXISBANK",
  "SBIN",
  "TCS",
  "INFY",
  "RELIANCE",
  "ITC",
  "BHARTIARTL",
  "LT",
  "MARUTI",
  "IDX_NIFTY50",
  "IDX_BANKNIFTY",
  "IDX_SENSEX",
];
export const DEFAULT_WATCH = DEFAULT_WATCH_CANDIDATES.filter((s) => s in CAT);

export interface Settings {
  params: Params;
  watch: string[];
  custom: Instrument[];
}

export interface WebPreferences {
  alerts: boolean;
  buy: boolean;
  sell: boolean;
  index: boolean;
  banner: boolean;
  history: boolean;
  paper: boolean;
  net_charges: boolean;
  leader_overtake: boolean;
  demo_alerts: boolean;
  full_alerts: boolean;
  entry_window: boolean;
  nifty_alignment: boolean;
}

export const WEB_DEFAULTS: WebPreferences = {
  alerts: true,
  buy: true,
  sell: true,
  index: true,
  banner: true,
  history: true,
  paper: true,
  net_charges: true,
  leader_overtake: false,
  demo_alerts: false,
  full_alerts: true,
  entry_window: false,
  nifty_alignment: false,
};

export interface AlertRow {
  symbol: string;
  day: string;
  side: string;
  ts: number;
  observed_at: number;
  price: number;
  strategy: string;
}

export interface PaperTrade {
  id: number;
  symbol: string;
  day: string;
  side: string;
  entry_ts: number;
  entry_price: number;
  exit_ts: number | null;
  exit_price: number | null;
  exit_reason: string | null;
  strategy: string;
  signal_close_ts: number | null;
  quantity: number;
  gross_pnl: number | null;
  charges: number | null;
  net_pnl: number | null;
  sl_touch_count?: number;
  mark_price?: number;
  mark_ts?: number;
  open_gross?: number | null;
  open_net?: number | null;
}

export interface TimerRow {
  day: string;
  tf: number;
  symbol: string;
  kind: string;
  side: string;
  start_ts: number;
  last_closed: number;
  observed_at: number;
  signature: string;
}

export interface LeaderRun {
  id: number;
  day: string;
  kind: string;
  leader: string;
  start_ts: number;
  end_ts: number | null;
  change_pct: number;
  updated_at: number;
  running?: boolean;
  until?: number | null;
  display_end?: number;
}

export interface LeaderEvent {
  id: number;
  day: string;
  kind: string;
  old_leader: string;
  new_leader: string;
  duration_ms: number;
  ts: number;
}

export interface ExternalRecord {
  date: string;
  ts?: number;
  fii?: number;
  dii?: number;
  price?: number;
  prev_close?: number | null;
  source?: string;
  fetched_at?: number;
  values?: Record<string, { price: number; pct: number; ts: number; index: string }>;
}

// In-memory tables
let currentSettings: Settings = {
  params: { ...DEFAULTS },
  watch: [...DEFAULT_WATCH],
  custom: [],
};
let currentPrefs: WebPreferences = { ...WEB_DEFAULTS };

// key: `${symbol}|${source}|${tf}|${ts}`
const candleMap = new Map<string, Candle & { symbol: string; source: string; tf: number; day: string }>();
// key: `${symbol}|${source}|${tf}|${date}`
const fetchedMap = new Map<string, number>();
// key: `${date}|${symbol}`
const quoteMap = new Map<string, Quote>();
// key: `${kind}|${date}`
const externalMap = new Map<string, ExternalRecord>();
// key: `${date}|${tf}`
const cprRefMap = new Map<string, string>();
const alertsList: AlertRow[] = [];
const papersList: PaperTrade[] = [];
const timerMap = new Map<string, TimerRow>();
const leaderRuns: LeaderRun[] = [];
const leaderEvents: LeaderEvent[] = [];
const backups: Array<{ filename: string; createdAt: number; payload: string }> = [];

export function init(): void {
  // No-op for in-memory store; default state is pre-initialized.
}

export function settings(): Settings {
  return {
    params: { ...DEFAULTS, ...currentSettings.params },
    watch: [...currentSettings.watch],
    custom: currentSettings.custom.map((c) => ({ ...c, groups: [...c.groups] })),
  };
}

export function saveSettings(s: Settings): void {
  currentSettings = {
    params: { ...DEFAULTS, ...s.params },
    watch: [...s.watch],
    custom: s.custom.map((c) => ({ ...c, groups: [...c.groups] })),
  };
}

export function webPreferences(): WebPreferences {
  return { ...WEB_DEFAULTS, ...currentPrefs };
}

export function saveWebPreferences(patch: unknown): WebPreferences {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    throw new Error("Invalid preference");
  }
  const entries = Object.entries(patch as Record<string, unknown>);
  if (!entries.length) throw new Error("Invalid preference");
  for (const [k, v] of entries) {
    if (!(k in WEB_DEFAULTS) || typeof v !== "boolean") {
      throw new Error("Invalid preference");
    }
  }
  currentPrefs = {
    ...currentPrefs,
    ...(patch as Partial<WebPreferences>),
  };
  return webPreferences();
}

export function allCatalog(s?: Settings): Record<string, Instrument> {
  const st = s ?? currentSettings;
  const out: Record<string, Instrument> = { ...CAT };
  for (const item of st.custom) out[item.id] = item;
  return out;
}

export function put(
  symbol: string,
  source: string,
  tf: number,
  cs: Candle[],
  fetchAt?: number,
): number {
  const valid = cs.filter(isValidCandle);
  if (!valid.length) return 0;
  const days = new Set<string>();
  for (const c of valid) {
    const d = day(c.ts);
    days.add(d);
    candleMap.set(`${symbol}|${source}|${tf}|${c.ts}`, {
      ...c,
      symbol,
      source,
      tf,
      day: d,
    });
  }
  const ts = fetchAt ?? nowMs();
  for (const d of days) fetchedMap.set(`${symbol}|${source}|${tf}|${d}`, ts);
  return valid.length;
}

export function candles(
  symbol: string,
  source: string,
  tf: number,
  dateStr: string,
): Candle[] {
  const out: Candle[] = [];
  for (const r of candleMap.values()) {
    if (r.symbol === symbol && r.source === source && r.tf === tf && r.day === dateStr) {
      out.push({ ts: r.ts, o: r.o, h: r.h, l: r.l, c: r.c, v: r.v });
    }
  }
  return out.sort((a, b) => a.ts - b.ts);
}

export function dayOptions(source: string, tf: number): string[] {
  const days = new Set<string>();
  for (const r of candleMap.values()) {
    if (r.source === source && r.tf === tf) days.add(r.day);
  }
  return [...days].sort((a, b) => b.localeCompare(a));
}

export function snapshot(
  source: string,
  tf: number,
  dateStr: string,
): [Record<string, Candle[]>, Record<string, number>] {
  const groups: Record<string, Candle[]> = {};
  const fetched: Record<string, number> = {};
  for (const r of candleMap.values()) {
    if (r.source === source && r.tf === tf && r.day === dateStr) {
      (groups[r.symbol] ??= []).push({
        ts: r.ts,
        o: r.o,
        h: r.h,
        l: r.l,
        c: r.c,
        v: r.v,
      });
    }
  }
  for (const arr of Object.values(groups)) arr.sort((a, b) => a.ts - b.ts);
  const suffix = `|${source}|${tf}|${dateStr}`;
  for (const [key, val] of fetchedMap.entries()) {
    if (key.endsWith(suffix)) {
      const sym = key.slice(0, key.length - suffix.length);
      fetched[sym] = val;
    }
  }
  return [groups, fetched];
}

export function quoteSnapshot(dateStr: string): Record<string, Quote> {
  const out: Record<string, Quote> = {};
  const prefix = `${dateStr}|`;
  for (const [key, val] of quoteMap.entries()) {
    if (key.startsWith(prefix)) {
      out[key.slice(prefix.length)] = val;
    }
  }
  return out;
}

export function external(
  kind: string,
  dateStr: string,
  earlier = false,
): ExternalRecord | null {
  if (!earlier) return externalMap.get(`${kind}|${dateStr}`) ?? null;
  let best: ExternalRecord | null = null;
  const prefix = `${kind}|`;
  for (const [key, val] of externalMap.entries()) {
    if (!key.startsWith(prefix)) continue;
    if (val.date <= dateStr && (!best || val.date > best.date)) best = val;
  }
  return best;
}

export function cprReference(dateStr: string, tf: number): string | null {
  return cprRefMap.get(`${dateStr}|${tf}`) ?? null;
}

export function active(): PaperTrade[] {
  return papersList.filter((t) => !t.exit_reason);
}

export function trades(dateStr: string): PaperTrade[] {
  return papersList
    .filter((t) => t.day === dateStr || !t.exit_reason)
    .sort((a, b) => b.entry_ts - a.entry_ts);
}

export function paperHistory(): PaperTrade[] {
  return [...papersList]
    .sort((a, b) => b.entry_ts - a.entry_ts)
    .slice(0, 3000);
}

export function combinedAlerts(dateStr?: string): AlertRow[] {
  const rows = dateStr
    ? alertsList.filter((a) => a.day === dateStr)
    : alertsList;
  return [...rows]
    .sort((a, b) => b.observed_at - a.observed_at)
    .slice(0, 3000);
}

export function paramSignature(p: Params): string {
  return JSON.stringify({
    atr: p.atr,
    dema: p.dema,
    min_atr: p.min_atr,
    orb: p.orb,
    vol_period: p.vol_period,
    vol_ratio: p.vol_ratio,
    vwap: p.vwap,
  });
}

export function timerRows(
  dateStr: string,
  tf: number,
): Record<string, TimerRow> {
  const out: Record<string, TimerRow> = {};
  for (const row of timerMap.values()) {
    if (row.day === dateStr && row.tf === tf) {
      out[`${row.symbol}|${row.kind}`] = row;
    }
  }
  return out;
}

export function freezeLeaders(n: number): void {
  for (const r of leaderRuns) {
    if (r.end_ts === null) {
      const end = sessionTime(r.day, 15, 15);
      if (n >= end) r.end_ts = end;
    }
  }
}

export function leaderSnapshot(
  dateStr: string,
  n: number,
): [Record<string, LeaderRun>, LeaderRun[], LeaderEvent[]] {
  freezeLeaders(n);
  const hist = leaderRuns
    .filter((r) => r.day === dateStr)
    .sort((a, b) => b.start_ts - a.start_ts || b.id - a.id)
    .map((r) => ({ ...r }));
  const current: Record<string, LeaderRun> = {};
  for (const r of hist) {
    if (!(r.kind in current)) current[r.kind] = r;
  }
  const events = leaderEvents
    .filter((e) => e.day === dateStr)
    .sort((a, b) => b.ts - a.ts)
    .slice(0, 200);
  return [current, hist, events];
}

export function backup(): { filename: string } {
  const d = new Date(nowMs());
  const pad = (n: number, len = 2) => String(n).padStart(len, "0");
  const stamp = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}-${pad(d.getUTCMilliseconds(), 3)}000`;
  const filename = `TradeDesk-${stamp}.json`;
  const payload = JSON.stringify({
    settings: currentSettings,
    preferences: currentPrefs,
    alerts: alertsList,
    papers: papersList,
    createdAt: d.toISOString(),
  });
  backups.push({ filename, createdAt: d.getTime(), payload });
  if (backups.length > 20) backups.shift();
  return { filename };
}
