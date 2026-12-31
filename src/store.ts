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
  values?: Record<
    string,
    {
      price: number;
      pct: number;
      ts: number;
      index: string;
      open?: number | null;
      high?: number | null;
      low?: number | null;
      prev_close?: number | null;
    }
  >;
}

export type FeedMode = "BROKER_API";

export interface FeedConfig {
  mode: FeedMode;
}

const DATA_DIR = path.resolve(
  process.env.TRADEDESK_DATA_DIR?.trim() || path.join(__dirname, "..", "data"),
);
const STATE_FILE = path.resolve(DATA_DIR, "state.json");

// In-memory tables (persisted to data/state.json without any broker secrets/passwords)
let currentSettings: Settings = {
  params: { ...DEFAULTS },
  watch: [...DEFAULT_WATCH],
  custom: [],
};
let currentPrefs: WebPreferences = { ...WEB_DEFAULTS };
let currentFeedConfig: FeedConfig = {
  mode: "BROKER_API",
};
let persistTimer: NodeJS.Timeout | null = null;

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
let nextLeaderId = 1;
let nextLeaderEventId = 1;
const backups: Array<{ filename: string; createdAt: number; payload: string }> = [];

const MAX_RETENTION_DAYS = 30;

function cutoffDateIso(refMs = nowMs()): string {
  const d = new Date(refMs + 5.5 * 3600 * 1000);
  d.setUTCDate(d.getUTCDate() - (MAX_RETENTION_DAYS - 1));
  return d.toISOString().slice(0, 10);
}

export function pruneOlderThan30Days(refMs = nowMs()): number {
  const cutoff = cutoffDateIso(refMs);
  let removed = 0;

  for (const [k, r] of candleMap.entries()) {
    if (r.day < cutoff) {
      candleMap.delete(k);
      removed++;
    }
  }
  for (const k of fetchedMap.keys()) {
    const parts = k.split("|");
    const d = parts[parts.length - 1];
    if (/^\d{4}-\d{2}-\d{2}$/.test(d) && d < cutoff) {
      fetchedMap.delete(k);
      removed++;
    }
  }
  for (const k of quoteMap.keys()) {
    const d = k.split("|")[0];
    if (/^\d{4}-\d{2}-\d{2}$/.test(d) && d < cutoff) {
      quoteMap.delete(k);
      removed++;
    }
  }
  for (const [k, v] of externalMap.entries()) {
    if (v.date < cutoff) {
      externalMap.delete(k);
      removed++;
    }
  }
  for (let i = alertsList.length - 1; i >= 0; i--) {
    if (alertsList[i].day < cutoff) {
      alertsList.splice(i, 1);
      removed++;
    }
  }
  for (let i = papersList.length - 1; i >= 0; i--) {
    if (papersList[i].day < cutoff && papersList[i].exit_reason) {
      papersList.splice(i, 1);
      removed++;
    }
  }
  for (let i = leaderRuns.length - 1; i >= 0; i--) {
    if (leaderRuns[i].day < cutoff) {
      leaderRuns.splice(i, 1);
      removed++;
    }
  }
  for (let i = leaderEvents.length - 1; i >= 0; i--) {
    if (leaderEvents[i].day < cutoff) {
      leaderEvents.splice(i, 1);
      removed++;
    }
  }
  if (removed > 0) schedulePersist();
  return removed;
}

export function retentionInfo() {
  const days = new Set<string>();
  for (const r of candleMap.values()) days.add(r.day);
  for (const k of quoteMap.keys()) {
    const d = k.split("|")[0];
    if (/^\d{4}-\d{2}-\d{2}$/.test(d)) days.add(d);
  }
  const sorted = [...days].sort();
  return {
    maxDays: MAX_RETENTION_DAYS,
    daysSaved: sorted.length,
    earliestDate: sorted[0] ?? null,
    latestDate: sorted[sorted.length - 1] ?? null,
    candleCount: candleMap.size,
    quoteCount: quoteMap.size,
    cutoffDate: cutoffDateIso(),
  };
}

function writeStateFile(): void {
  try {
    if (!STATE_FILE.startsWith(DATA_DIR + path.sep)) return;
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmpFile = path.resolve(DATA_DIR, "state.json.tmp");
    if (!tmpFile.startsWith(DATA_DIR + path.sep)) return;
    const cutoff = cutoffDateIso();
    const compactCandles: Array<[string, string, number, number, number, number, number, number, number]> = [];
    for (const r of candleMap.values()) {
      if (r.day >= cutoff) {
        compactCandles.push([r.symbol, r.source, r.tf, r.ts, r.o, r.h, r.l, r.c, r.v]);
      }
    }
    const quotesArr: Array<[string, Quote]> = [];
    for (const [k, v] of quoteMap.entries()) {
      if (k.split("|")[0] >= cutoff) quotesArr.push([k, v]);
    }
    const extArr: Array<[string, ExternalRecord]> = [];
    for (const [k, v] of externalMap.entries()) {
      if (v.date >= cutoff) extArr.push([k, v]);
    }
    const payload = JSON.stringify({
      settings: currentSettings,
      preferences: currentPrefs,
      feedConfig: currentFeedConfig,
      candles: compactCandles,
      quotes: quotesArr,
      external: extArr,
      alerts: alertsList.slice(-1000),
      papers: papersList.slice(-1000),
      leaderRuns: leaderRuns.slice(-500),
      leaderEvents: leaderEvents.slice(-500),
    });
    fs.writeFileSync(tmpFile, payload, "utf-8");
    fs.renameSync(tmpFile, STATE_FILE);
  } catch {
    // Graceful fallback to in-memory operation on read-only filesystems
  }
}

function schedulePersist(): void {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    writeStateFile();
  }, 800);
  persistTimer.unref();
}

export function init(): void {
  try {
    if (!STATE_FILE.startsWith(DATA_DIR + path.sep)) return;
    if (!fs.existsSync(STATE_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, "utf-8"));
    if (raw && typeof raw === "object") {
      if (raw.settings && typeof raw.settings === "object") {
        currentSettings = {
          params: { ...DEFAULTS, ...(raw.settings.params ?? {}) },
          watch: Array.isArray(raw.settings.watch) ? raw.settings.watch : [...DEFAULT_WATCH],
          custom: Array.isArray(raw.settings.custom) ? raw.settings.custom : [],
        };
      }
      if (raw.preferences && typeof raw.preferences === "object") {
        currentPrefs = { ...WEB_DEFAULTS, ...raw.preferences };
      }
      currentFeedConfig = { mode: "BROKER_API" };
      if (Array.isArray(raw.candles)) {
        for (const row of raw.candles) {
          if (!Array.isArray(row) || row.length < 9) continue;
          const [symbol, source, tf, ts, o, h, l, c, v] = row;
          const candle: Candle = { ts: Number(ts), o: Number(o), h: Number(h), l: Number(l), c: Number(c), v: Number(v) };
          if (!isValidCandle(candle)) continue;
          const d = day(candle.ts);
          candleMap.set(`${symbol}|${source}|${tf}|${candle.ts}`, {
            ...candle,
            symbol: String(symbol),
            source: String(source),
            tf: Number(tf),
            day: d,
          });
        }
      }
      if (Array.isArray(raw.quotes)) {
        for (const entry of raw.quotes) {
          if (Array.isArray(entry) && entry.length === 2 && typeof entry[0] === "string" && entry[1]) {
            quoteMap.set(entry[0], entry[1] as Quote);
          }
        }
      }
      if (Array.isArray(raw.external)) {
        for (const entry of raw.external) {
          if (Array.isArray(entry) && entry.length === 2 && typeof entry[0] === "string" && entry[1]) {
            externalMap.set(entry[0], entry[1] as ExternalRecord);
          }
        }
      }
      if (Array.isArray(raw.alerts)) {
        alertsList.splice(0, alertsList.length, ...raw.alerts);
      }
      if (Array.isArray(raw.papers)) {
        papersList.splice(0, papersList.length, ...raw.papers);
      }
      if (Array.isArray(raw.leaderRuns)) {
        leaderRuns.splice(0, leaderRuns.length, ...raw.leaderRuns);
        nextLeaderId =
          leaderRuns.reduce((m, r) => Math.max(m, Number(r.id) || 0), 0) + 1;
      }
      if (Array.isArray(raw.leaderEvents)) {
        leaderEvents.splice(0, leaderEvents.length, ...raw.leaderEvents);
        nextLeaderEventId =
          leaderEvents.reduce((m, e) => Math.max(m, Number(e.id) || 0), 0) + 1;
      }
    }
  } catch {
    // Keep clean defaults if state file cannot be read
  }
  pruneOlderThan30Days();
}

export function feedConfig(): FeedConfig {
  return { ...currentFeedConfig };
}

export function saveFeedConfig(_next: Partial<FeedConfig>): FeedConfig {
  currentFeedConfig = { mode: "BROKER_API" };
  schedulePersist();
  return feedConfig();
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
  schedulePersist();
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
  schedulePersist();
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
  schedulePersist();
  return valid.length;
}

export function putQuote(dateStr: string, symbol: string, quote: Quote): void {
  const key = `${dateStr}|${symbol}`;
  const prev = quoteMap.get(key) ?? {};
  quoteMap.set(key, { ...prev, ...quote });
  schedulePersist();
}

export function updatePaperQty(id: number, qty: number): PaperTrade | null {
  const t = papersList.find((p) => p.id === id);
  if (!t || !Number.isInteger(qty) || qty < 1 || qty > 100000) return null;
  t.quantity = qty;
  schedulePersist();
  return { ...t };
}

export function deletePaper(id: number): boolean {
  const idx = papersList.findIndex((p) => p.id === id);
  if (idx === -1) return false;
  papersList.splice(idx, 1);
  schedulePersist();
  return true;
}

export function deleteAlert(symbol: string, ts: number): boolean {
  const idx = alertsList.findIndex((a) => a.symbol === symbol && a.ts === ts);
  if (idx === -1) return false;
  alertsList.splice(idx, 1);
  schedulePersist();
  return true;
}

export function clearAlerts(): void {
  alertsList.length = 0;
  schedulePersist();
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

export function putExternal(kind: string, record: ExternalRecord): void {
  const key = `${kind}|${record.date}`;
  const before = externalMap.get(key);
  if (kind === "vix" && before?.ts && (record.ts ?? 0) < before.ts) return;
  externalMap.set(key, { ...(before ?? {}), ...record });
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

export function observeLeaders(
  dateStr: string,
  ranksMap: Record<string, [string, number]>,
  n: number,
  notify = false,
): void {
  const m = (() => {
    const d = new Date(n + 5.5 * 3600 * 1000);
    return d.getUTCHours() * 60 + d.getUTCMinutes();
  })();
  const wd = new Date(n + 5.5 * 3600 * 1000).getUTCDay();
  if (day(n) !== dateStr || m < 555 || m >= 915 || wd === 0 || wd === 6) return;
  for (const [kind, [name, pct]] of Object.entries(ranksMap)) {
    const old = leaderRuns.find(
      (r) => r.day === dateStr && r.kind === kind && r.end_ts === null,
    );
    if (old && n < old.updated_at) continue;
    if (old && old.leader === name) {
      old.updated_at = n;
      old.change_pct = pct;
      continue;
    }
    if (old) {
      old.end_ts = n;
      const duration = n - old.start_ts;
      if (notify && duration >= 60000) {
        leaderEvents.push({
          id: nextLeaderEventId++,
          day: dateStr,
          kind,
          old_leader: old.leader,
          new_leader: name,
          duration_ms: duration,
          ts: n,
        });
      }
    }
    leaderRuns.push({
      id: nextLeaderId++,
      day: dateStr,
      kind,
      leader: name,
      start_ts: n,
      end_ts: null,
      change_pct: pct,
      updated_at: n,
    });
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
