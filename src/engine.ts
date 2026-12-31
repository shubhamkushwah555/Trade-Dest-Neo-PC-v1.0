/**
 * Closed-candle scanner engine ported from server/engine.py.
 */

export const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;

export interface Params {
  timeframe: number;
  orb: number;
  vwap: number;
  dema: number;
  atr: number;
  min_atr: number;
  vol_period: number;
  vol_ratio: number;
  sl_dema: number;
  sl_body: number;
  poll_seconds: number;
  paper: boolean;
  square_off: number;
  quantity: number;
}

export const DEFAULTS: Params = {
  timeframe: 5,
  orb: 15,
  vwap: 30,
  dema: 30,
  atr: 14,
  min_atr: 0.1,
  vol_period: 20,
  vol_ratio: 1.0,
  sl_dema: 30,
  sl_body: 30,
  poll_seconds: 300,
  paper: true,
  square_off: 899,
  quantity: 1,
};

export interface Candle {
  ts: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

export function isValidCandle(c: Candle): boolean {
  return (
    c.ts > 0 &&
    Number.isFinite(c.o) &&
    Number.isFinite(c.h) &&
    Number.isFinite(c.l) &&
    Number.isFinite(c.c) &&
    Number.isFinite(c.v) &&
    c.l > 0 &&
    c.l <= Math.min(c.o, c.c) &&
    Math.min(c.o, c.c) <= Math.max(c.o, c.c) &&
    Math.max(c.o, c.c) <= c.h &&
    c.v >= 0
  );
}

export function nowMs(): number {
  return Date.now();
}

function istDateParts(ts: number): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  weekday: number; // 0=Sun..6=Sat in JS, helper converts if needed
} {
  const d = new Date(ts + IST_OFFSET_MS);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    second: d.getUTCSeconds(),
    weekday: d.getUTCDay(),
  };
}

export function day(ts: number): string {
  const p = istDateParts(ts);
  return (
    String(p.year).padStart(4, "0") +
    "-" +
    String(p.month).padStart(2, "0") +
    "-" +
    String(p.day).padStart(2, "0")
  );
}

export function mins(ts: number): number {
  const p = istDateParts(ts);
  return p.hour * 60 + p.minute;
}

export function isWeekdayIst(ts: number): boolean {
  const wd = istDateParts(ts).weekday;
  return wd >= 1 && wd <= 5;
}

export function timeLabel(ts: number | null | undefined): string | null {
  if (!ts) return null;
  const p = istDateParts(ts);
  return (
    String(p.hour).padStart(2, "0") +
    ":" +
    String(p.minute).padStart(2, "0") +
    ":" +
    String(p.second).padStart(2, "0")
  );
}

export function formatTimeHm(ts: number): string {
  const p = istDateParts(ts);
  return (
    String(p.hour).padStart(2, "0") + ":" + String(p.minute).padStart(2, "0")
  );
}

export function sessionTime(dateStr: string, h: number, m: number): number {
  const [y, mo, d] = dateStr.split("-").map(Number);
  return Date.UTC(y, mo - 1, d, h, m, 0, 0) - IST_OFFSET_MS;
}

export function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, mo, d] = value.split("-").map(Number);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() + 1 === mo &&
    dt.getUTCDate() === d
  );
}

export function shiftDateDays(dateStr: string, deltaDays: number): string {
  const [y, mo, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, mo - 1, d + deltaDays));
  return (
    String(dt.getUTCFullYear()).padStart(4, "0") +
    "-" +
    String(dt.getUTCMonth() + 1).padStart(2, "0") +
    "-" +
    String(dt.getUTCDate()).padStart(2, "0")
  );
}

export function isoDateWeekday(dateStr: string): number {
  // 0=Sun..6=Sat
  const [y, mo, d] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(y, mo - 1, d)).getUTCDay();
}

export function ema(values: number[], p: number): number[] {
  if (!values.length) return [];
  const k = 2 / (p + 1);
  let e = values[0];
  const out = [e];
  for (let i = 1; i < values.length; i++) {
    e += (values[i] - e) * k;
    out.push(e);
  }
  return out;
}

export function dema(candles: Candle[], p: number): number[] {
  const a = ema(
    candles.map((c) => c.c),
    p,
  );
  const b = ema(a, p);
  return a.map((x, i) => 2 * x - b[i]);
}

export function vwap(
  cs: Candle[],
  p: number,
  isIndex = false,
): Array<number | null> {
  const out: Array<number | null> = [];
  for (let i = 0; i < cs.length; i++) {
    const start = Math.max(0, i - p + 1);
    const window = cs.slice(start, i + 1);
    let vol = 0;
    for (const b of window) vol += b.v;
    if (i < Math.min(p - 1, 2)) {
      out.push(null);
    } else if (vol > 0) {
      let pv = 0;
      for (const b of window) pv += ((b.h + b.l + b.c) / 3) * b.v;
      out.push(pv / vol);
    } else if (isIndex) {
      let tp = 0;
      for (const b of window) tp += (b.h + b.l + b.c) / 3;
      out.push(tp / window.length);
    } else {
      out.push(null);
    }
  }
  return out;
}

export function atr(cs: Candle[], p: number): Array<number | null> {
  const out: Array<number | null> = new Array(cs.length).fill(null);
  if (cs.length < p) return out;
  const tr: number[] = [cs[0].h - cs[0].l];
  for (let i = 1; i < cs.length; i++) {
    const c = cs[i];
    const prev = cs[i - 1];
    tr.push(
      Math.max(c.h - c.l, Math.abs(c.h - prev.c), Math.abs(c.l - prev.c)),
    );
  }
  let a = 0;
  for (let i = 0; i < p; i++) a += tr[i];
  a /= p;
  out[p - 1] = a;
  for (let i = p; i < cs.length; i++) {
    a = (a * (p - 1) + tr[i]) / p;
    out[i] = a;
  }
  return out;
}

export function side(
  line: number | null | undefined,
  c: Candle,
): "UP" | "DOWN" | "WAIT" {
  if (line !== null && line !== undefined && line < c.l) return "UP";
  if (line !== null && line !== undefined && line > c.h) return "DOWN";
  return "WAIT";
}

export function zone(pct: number): string {
  if (pct < 1.5) return "LOW";
  if (pct < 2.5) return "MEDIUM";
  if (pct <= 4) return "EXCELLENT";
  return "HIGH";
}

export function completeSession(
  candles: Candle[],
  dateStr: string,
  tf: number,
): Candle[] {
  const start = sessionTime(dateStr, 9, 15);
  const step = tf * 60000;
  const expected: number[] = [];
  for (let t = start; t < start + 375 * 60000; t += step) expected.push(t);
  const expectedSet = new Set(expected);
  const actual = new Map<number, Candle>();
  for (const c of candles) {
    if (isValidCandle(c) && expectedSet.has(c.ts)) actual.set(c.ts, c);
  }
  if (expected.every((t) => actual.has(t))) {
    return expected.map((t) => actual.get(t)!);
  }
  return [];
}

export interface TimerView {
  start: number;
  end: number;
  until: number | null;
  running: boolean;
}

export interface AnalysisResult {
  date?: string;
  ts?: number;
  closed_at?: number;
  close?: number;
  orb_high?: number | null;
  orb_low?: number | null;
  orb?: string;
  orb_time?: number | null;
  orb_first_time?: number | null;
  orb_first_direction?: string | null;
  orb_side?: string;
  orb_count?: number;
  orb_locked?: boolean;
  vwap?: number | null;
  vwap_side?: string;
  dema?: number | null;
  dema_side?: string;
  atr?: number | null;
  atr_pct?: number | null;
  atr_zone?: string;
  volume?: number;
  volume_ratio?: number | null;
  volume_pass?: boolean;
  volume_status?: string;
  vwap_proxy?: boolean;
  bull_checks?: boolean[];
  bear_checks?: boolean[];
  signal: string;
  bull_score?: number;
  bear_score?: number;
  reason: string;
  triple?: string;
  triple_start?: number | null;
  triple_streak_bars?: number;
  full_start?: number | null;
  full_streak_bars?: number;
  vwap_start?: number | null;
  dema_start?: number | null;
  vwap_duration_min?: number;
  dema_duration_min?: number;
  vwap_series?: Array<number | null>;
  dema_series?: number[];
  triple_series?: string[];
  signal_series?: string[];
  triple_timer?: TimerView;
  full_timer?: TimerView;
  symbol?: string;
  name?: string;
  sector?: string;
  fetched_at?: number | null;
  source?: string;
  fresh?: boolean;
}

export function analyze(
  candles: Candle[],
  params: Params,
  isIndex = false,
  asof?: number,
): AnalysisResult {
  const now = asof === undefined ? nowMs() : asof;
  const tf = params.timeframe * 60000;
  const map = new Map<number, Candle>();
  for (const c of candles) {
    const m = mins(c.ts);
    if (isValidCandle(c) && c.ts + tf <= now && m >= 555 && m < 930) {
      map.set(c.ts, c);
    }
  }
  const all = [...map.values()].sort((a, b) => a.ts - b.ts);
  if (!all.length) return { signal: "NO DATA", reason: "No completed candle" };

  const targetDate = day(all[all.length - 1].ts);
  const cs = all.filter((c) => day(c.ts) === targetDate);
  const begin = sessionTime(targetDate, 9, 15);
  const end = begin + params.orb * 60000;
  const expected: number[] = [];
  for (let t = begin; t < end; t += tf) expected.push(t);
  const actual = new Set(
    cs.filter((c) => c.ts >= begin && c.ts < end).map((c) => c.ts),
  );
  const goodOrb = expected.every((t) => actual.has(t)) && now >= end;
  const orbBars = cs.filter((c) => c.ts >= begin && c.ts < end);
  const hi = goodOrb ? Math.max(...orbBars.map((c) => c.h)) : null;
  const lo = goodOrb ? Math.min(...orbBars.map((c) => c.l)) : null;

  const vw = vwap(cs, params.vwap, isIndex);
  const de = dema(cs, params.dema);
  const at = atr(cs, params.atr);
  const lastIdx = cs.length - 1;
  const last = cs[lastIdx];

  let breaktime: number | null = null;
  let direction = "WAIT";
  let outside = false;
  let reentries = 0;
  let firstTime: number | null = null;
  let firstDirection: string | null = null;

  const p = params.vol_period;
  const checks: Array<[boolean[], boolean[]]> = [];
  const triples: string[] = [];
  const fulls: string[] = [];
  const ratios: Array<number | null> = [];
  const statuses: string[] = [];
  const aps: Array<number | null> = [];
  const orbSides: string[] = [];

  for (let j = 0; j < cs.length; j++) {
    const b = cs[j];
    const bull = Boolean(
      goodOrb && hi !== null && b.ts >= end && b.c > b.o && b.o > hi,
    );
    const bear = Boolean(
      goodOrb && lo !== null && b.ts >= end && b.c < b.o && b.o < lo,
    );
    const d = bull ? "UP" : bear ? "DOWN" : "WAIT";
    orbSides.push(d);
    if (d !== "WAIT") {
      if (firstTime === null) {
        firstTime = b.ts + tf;
        firstDirection = d;
      }
      if (direction !== d) {
        breaktime = b.ts + tf;
        direction = d;
      }
      outside = true;
    } else if (
      goodOrb &&
      hi !== null &&
      lo !== null &&
      b.ts >= end &&
      lo <= b.c &&
      b.c <= hi &&
      outside
    ) {
      reentries += 1;
      outside = false;
    }
    const prior = cs.slice(Math.max(0, j - p), j);
    const avg = prior.length
      ? prior.reduce((acc, x) => acc + x.v, 0) / prior.length
      : 0;
    const auto = isIndex && b.v === 0;
    const ratio = auto
      ? 1.0
      : prior.length >= p && avg > 0
        ? b.v / avg
        : null;
    const vol =
      auto || (b.v > 0 && ratio !== null && ratio >= params.vol_ratio);
    const status = auto
      ? "INDEX AUTO"
      : b.v === 0
        ? "DATA UNAVAILABLE"
        : prior.length < p
          ? "WARMING UP"
          : avg <= 0
            ? "DATA UNAVAILABLE"
            : vol
              ? "PASS"
              : "FAIL";
    const ap = at[j] !== null ? (100 * (at[j] as number)) / b.c : null;
    const goodAtr = ap !== null && ap >= params.min_atr;
    const vs = side(vw[j], b);
    const ds = side(de[j], b);
    const bc = [bull, bull && vol, vol, vs === "UP", ds === "UP", goodAtr];
    const sc = [bear, bear && vol, vol, vs === "DOWN", ds === "DOWN", goodAtr];
    checks.push([bc, sc]);
    ratios.push(ratio);
    statuses.push(status);
    aps.push(ap);
    triples.push(
      bull && vs === "UP" && ds === "UP"
        ? "UP"
        : bear && vs === "DOWN" && ds === "DOWN"
          ? "DOWN"
          : "WAIT",
    );
    fulls.push(bc.every(Boolean) ? "BUY" : sc.every(Boolean) ? "SELL" : "WAIT");
  }

  const streak = (values: string[]): [number | null, number] => {
    if (values[lastIdx] === "WAIT") return [null, 0];
    let j = lastIdx;
    while (
      j > 0 &&
      values[j - 1] === values[lastIdx] &&
      cs[j].ts - cs[j - 1].ts === tf
    ) {
      j -= 1;
    }
    return [cs[j].ts + tf, lastIdx - j + 1];
  };

  const vs = side(vw[lastIdx], last);
  const ds = side(de[lastIdx], last);
  const [triStart, triBars] = streak(triples);
  const [fullStart, fullBars] = streak(fulls);
  const [vwStart, vwBars] = streak(vw.map((v, idx) => side(v, cs[idx])));
  const [deStart, deBars] = streak(de.map((v, idx) => side(v, cs[idx])));
  const [bc, sc] = checks[lastIdx];
  const ap = aps[lastIdx];

  return {
    date: targetDate,
    ts: last.ts,
    closed_at: last.ts + tf,
    close: last.c,
    orb_high: hi,
    orb_low: lo,
    orb: direction,
    orb_time: breaktime,
    orb_first_time: firstTime,
    orb_first_direction: firstDirection,
    orb_side: orbSides[lastIdx],
    orb_count: reentries,
    orb_locked: goodOrb,
    vwap: vw[lastIdx],
    vwap_side: vs,
    dema: de[lastIdx],
    dema_side: ds,
    atr: at[lastIdx],
    atr_pct: ap,
    atr_zone: ap !== null ? zone(ap) : "WAIT",
    volume: last.v,
    volume_ratio: ratios[lastIdx],
    volume_pass: bc[2],
    volume_status: statuses[lastIdx],
    vwap_proxy:
      isIndex &&
      cs.slice(Math.max(0, lastIdx - params.vwap + 1)).every((b) => b.v === 0),
    bull_checks: bc,
    bear_checks: sc,
    signal: fulls[lastIdx],
    bull_score: bc.filter(Boolean).length,
    bear_score: sc.filter(Boolean).length,
    reason: !goodOrb ? "Opening range incomplete" : "Completed candle",
    triple: triples[lastIdx],
    triple_start: triStart,
    triple_streak_bars: triBars,
    full_start: fullStart,
    full_streak_bars: fullBars,
    vwap_start: vwStart,
    dema_start: deStart,
    vwap_duration_min: vwBars * params.timeframe,
    dema_duration_min: deBars * params.timeframe,
    vwap_series: vw,
    dema_series: de,
    triple_series: triples,
    signal_series: fulls,
  };
}

export function stopLoss(
  cs: Candle[],
  entryTs: number,
  isBuy: boolean,
  params: Params,
  asof: number,
  includeEntryBoundary = false,
): { price: number; ts: number; reason: string } | null {
  const tf = params.timeframe * 60000;
  const bars = cs.filter((c) => c.ts + tf <= asof).sort((a, b) => a.ts - b.ts);
  const lines = dema(bars, params.sl_dema);
  let prior: number | null = null;
  for (let i = 0; i < bars.length; i++) {
    const c = bars[i];
    const d = lines[i];
    if (c.ts < entryTs || (c.ts === entryTs && !includeEntryBoundary)) continue;
    if (d === undefined || d === null || !(c.l <= d && d <= c.h)) {
      prior = null;
      continue;
    }
    const low = Math.min(c.o, c.c);
    const high = Math.max(c.o, c.c);
    const body = high - low;
    if (prior !== null && c.ts - prior === tf && body > 1e-9) {
      const fraction =
        (isBuy ? Math.min(high, d) - low : high - Math.max(low, d)) / body;
      if ((isBuy ? c.c < d : c.c > d) && fraction >= params.sl_body / 100) {
        return { price: c.c, ts: c.ts + tf, reason: "DEMA SL" };
      }
    }
    prior = c.ts;
  }
  return null;
}
