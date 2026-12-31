/**
 * Snapshot & demo simulator contract ported from server/native_api.py.
 */
import {
  analyze,
  completeSession,
  day,
  dema,
  isWeekdayIst,
  isoDateWeekday,
  mins,
  nowMs,
  sessionTime,
  shiftDateDays,
  stopLoss,
  type AnalysisResult,
  type Candle,
  type Params,
} from "./engine.ts";
import * as store from "./store.ts";
import { pnl, ranks, type Instrument, type Quote } from "./trading.ts";

export interface WorkerState {
  mode: string;
  status: string;
  last_cycle: number | null;
  completed: number;
  total: number;
  errors: Record<string, string>;
  cpr_status?: string;
  cash_feed?: string;
  vix_feed?: string;
}

export interface SnapshotRow {
  instrument: Instrument;
  candles: Candle[];
  analysis: AnalysisResult;
  cpr: {
    pivot: number;
    bc: number;
    tc: number;
    width: number;
    date: string;
    direction: string;
  } | null;
  fresh: boolean;
  fetched_at: number | null;
  prev_close: number | null;
  quote_price: number | null;
  quote_ts: number | null;
  quote_source: string | null;
  open_interest: number | null;
  oi_change_pct: number | null;
}

export function snapshot(workerStatus: WorkerState, requestedDate?: string | null) {
  const now = nowMs();
  const s = store.settings();
  const p = s.params;
  const tf = p.timeframe;
  const today = day(now);
  const dates = store.dayOptions("kotak", tf);
  const isMarketNow = isWeekdayIst(now) && mins(now) >= 555 && mins(now) < 930;
  let targetDate =
    dates.includes(today) || !dates.length || isMarketNow ? today : dates[0];
  if (requestedDate) targetDate = requestedDate;

  const [groups, fetchMap] = store.snapshot("kotak", tf, targetDate);
  let prevDate = store.cprReference(targetDate, tf);
  if (!prevDate) {
    let candidate = shiftDateDays(targetDate, -1);
    let guard = 0;
    while (guard < 10 && [0, 6].includes(isoDateWeekday(candidate))) {
      candidate = shiftDateDays(candidate, -1);
      guard++;
    }
    if (dates.includes(candidate)) prevDate = candidate;
  }
  const prevGroups = prevDate ? store.snapshot("kotak", tf, prevDate)[0] : {};

  const catalog = store.allCatalog(s);
  const market = isWeekdayIst(now) && targetDate === today && mins(now) >= 555 && mins(now) < 930;
  const quotes = store.quoteSnapshot(targetDate);
  const cash = store.external("cash", targetDate, true);
  const vix = store.external("vix", targetDate, true);
  let sectors: Partial<store.ExternalRecord> = store.external("sectors", targetDate) ?? {};
  if (market && now - (sectors.ts ?? 0) > 600000) sectors = {};
  const timers = store.timerRows(targetDate, tf);
  const signature = store.paramSignature(p);

  const rows: SnapshotRow[] = [];
  for (const sym of Object.keys(catalog)) {
    const item = catalog[sym];
    const cs = (groups[sym] ?? []).filter((c) => c.ts + tf * 60000 <= now);
    const result = analyze(cs, p, item.index, now);
    const fresh = Boolean(
      market &&
        workerStatus.mode === "KOTAK" &&
        now - (result.closed_at ?? 0) <= tf * 60000 + 120000,
    );
    const timerSpecs: Array<["core" | "full", "triple" | "full", string | undefined]> = [
      ["core", "triple", result.triple],
      ["full", "full", result.signal],
    ];
    for (const [kind, key, sideVal] of timerSpecs) {
      const record = timers[`${sym}|${kind}`];
      const first = key === "triple" ? result.triple_start : result.full_start;
      const closed = result.closed_at ?? 0;
      if (
        sideVal &&
        ["UP", "DOWN", "BUY", "SELL"].includes(sideVal) &&
        first !== null &&
        first !== undefined
      ) {
        const valid = Boolean(
          record &&
            record.side === sideVal &&
            record.last_closed === closed &&
            record.signature === signature,
        );
        const start = valid ? record.start_ts : first;
        const limit = Math.min(
          sessionTime(targetDate, 15, 30),
          closed + tf * 60000 + 120000,
        );
        const live = Boolean(fresh && valid && now <= limit);
        const end = live
          ? Math.min(now, limit)
          : Math.min(now, limit, valid ? record.observed_at : closed);
        const timerObj = { start, end: Math.max(start, end), until: limit, running: live };
        if (key === "triple") result.triple_timer = timerObj;
        else result.full_timer = timerObj;
      }
    }

    const prev = prevDate
      ? completeSession(prevGroups[sym] ?? [], prevDate, tf)
      : [];
    let cpr: SnapshotRow["cpr"] = null;
    if (prev.length) {
      const high = Math.max(...prev.map((c) => c.h));
      const low = Math.min(...prev.map((c) => c.l));
      const close = prev[prev.length - 1].c;
      const pivot = (high + low + close) / 3;
      const bc = (high + low) / 2;
      const tc = 2 * pivot - bc;
      const [bottom, top] = bc <= tc ? [bc, tc] : [tc, bc];
      const width = ((top - bottom) / pivot) * 100;
      const lastClose = result.close ?? 0;
      cpr = {
        pivot,
        bc: bottom,
        tc: top,
        width,
        date: prevDate!,
        direction:
          lastClose > top
            ? "UP"
            : lastClose > 0 && lastClose < bottom
              ? "DOWN"
              : lastClose > 0
                ? "IN"
                : "WAIT",
      };
    }

    let quote: Quote = quotes[sym] ?? {};
    let quoteSource: string | null = quote.price ? "Kotak quote" : null;
    if (
      sym === "IDX_INDIAVIX" &&
      vix &&
      !cs.length &&
      (!quote.price || !quote.ts || (vix.ts ?? 0) >= quote.ts)
    ) {
      quote = vix;
      quoteSource = vix.source ?? "NSE snapshot";
    }
    rows.push({
      instrument: item,
      candles: cs,
      analysis: result,
      cpr,
      fresh,
      fetched_at: fetchMap[sym] ?? null,
      prev_close: quote.prev_close ?? null,
      quote_price: quote.price ?? null,
      quote_ts: quote.ts ?? null,
      quote_source: quoteSource,
      open_interest: quote.open_interest ?? null,
      oi_change_pct: quote.oi_change_pct ?? null,
    });
  }

  const [current, history, events] = store.leaderSnapshot(targetDate, now);
  for (const run of Object.values(current)) {
    const limit = sessionTime(targetDate, 15, 15);
    run.running = Boolean(
      market && workerStatus.mode === "KOTAK" && !run.end_ts && now < limit,
    );
    run.until = limit;
    run.display_end =
      run.end_ts ?? (run.running ? Math.min(now, limit) : run.updated_at);
  }

  const papers = store.trades(targetDate).map((t) => ({ ...t }));
  for (const t of papers) {
    if (t.exit_reason) continue;
    if (t.day === targetDate) {
      const bars = groups[t.symbol] ?? [];
      const last = bars[bars.length - 1];
      if (
        last &&
        last.ts >= (t.signal_close_ts ?? 0) &&
        last.ts + tf * 60000 <= now
      ) {
        const lines = dema(bars, p.sl_dema);
        const slLine = lines[lines.length - 1];
        if (slLine !== undefined && last.l <= slLine && slLine <= last.h) {
          t.sl_touch_count = 1;
        }
      }
    }
    const q =
      t.day !== targetDate
        ? store.quoteSnapshot(t.day)[t.symbol] ?? {}
        : quotes[t.symbol] ?? {};
    if (q.price && q.ts && day(q.ts) === t.day) {
      const [g, , n] = pnl(t.side, t.entry_price, q.price, t.quantity);
      t.mark_price = q.price;
      t.mark_ts = q.ts;
      t.open_gross = g;
      t.open_net = n;
    }
  }

  return {
    version: 1,
    date: targetDate,
    now,
    params: p,
    watch: s.watch,
    status: workerStatus,
    rows,
    fresh_count: rows.filter((r) => r.fresh).length,
    papers,
    catalog: Object.values(catalog),
    dates,
    alerts: store.combinedAlerts(targetDate),
    preferences: store.webPreferences(),
    cash_flow: cash,
    cpr_reference: prevDate,
    leaders: current,
    leader_history: history,
    leader_events: events,
    sector_indices: (sectors as store.ExternalRecord).values ?? {},
  };
}

export function patchParams(
  body: unknown,
  current: store.Settings,
  validate: (b: unknown, c: store.Settings) => store.Settings,
): store.Settings {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error("Unknown native scanner setting");
  }
  const obj = body as Record<string, unknown>;
  const keys = Object.keys(obj);
  const allowed = new Set(Object.keys(current.params));
  allowed.delete("paper");
  allowed.delete("poll_seconds");
  if (!keys.length || keys.some((k) => !allowed.has(k))) {
    throw new Error("Unknown native scanner setting");
  }
  return validate({ ...current, params: { ...current.params, ...obj } }, current);
}

export function patchWatch(
  body: unknown,
  current: store.Settings,
  validate: (b: unknown, c: store.Settings) => store.Settings,
): store.Settings {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error("Invalid watchlist edit");
  }
  const obj = body as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  if (keys.length !== 2 || keys[0] !== "action" || keys[1] !== "symbol") {
    throw new Error("Invalid watchlist edit");
  }
  const symbol = obj.symbol;
  const action = obj.action;
  if (
    typeof symbol !== "string" ||
    !/^[A-Z0-9&._-]{1,30}$/.test(symbol) ||
    (action !== "add" && action !== "remove")
  ) {
    throw new Error("Invalid watchlist symbol or action");
  }
  let watch = [...current.watch];
  const custom = [...current.custom];
  if (action === "add") {
    const cat = store.allCatalog(current);
    if (!(symbol in cat)) {
      custom.push({
        id: symbol,
        name: symbol,
        sector: "Custom",
        exchange: "nse_cm",
        neo: `${symbol}-EQ`,
        index: false,
        groups: [],
      });
    }
    if (!watch.includes(symbol)) watch.push(symbol);
  } else {
    watch = watch.filter((x) => x !== symbol);
  }
  return validate({ ...current, watch, custom }, current);
}

function createRng(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    random: next,
    uniform: (a: number, b: number) => a + (b - a) * next(),
    randint: (a: number, b: number) => Math.floor(a + next() * (b - a + 1)),
  };
}

export function demoSnapshot() {
  const s = store.settings();
  const p = s.params;
  const catalog = store.allCatalog(s);
  const items = Object.values(catalog);
  const now = nowMs();
  const dateStr = day(now);
  const begin = sessionTime(dateStr, 9, 15);
  const tf = p.timeframe * 60000;
  const barCount = Math.max(1, Math.floor(375 / p.timeframe));
  const end = begin + barCount * tf;
  const pref = store.webPreferences();

  const rows: SnapshotRow[] = [];
  const candidates: Array<[number, string, string, string, number, Candle[]]> = [];

  items.forEach((item, j) => {
    const rnd = createRng(1000 + j);
    let base = 100 + rnd.random() * 1800;
    if (item.id === "IDX_INDIAVIX") base = 14.3;
    else if (item.index) base = 23000 + rnd.random() * 40000;
    const trend = (rnd.random() - 0.5) * 0.0013;
    let last = base;
    const cs: Candle[] = [];
    for (let i = 0; i < barCount; i++) {
      const o = last;
      last = o * (1 + trend + rnd.uniform(-0.002, 0.002));
      const h = Math.max(o, last) * (1 + rnd.uniform(0.0001, 0.001));
      const l = Math.min(o, last) * (1 - rnd.uniform(0.0001, 0.001));
      cs.push({
        ts: begin + i * tf,
        o,
        h,
        l,
        c: last,
        v: item.index ? 0 : rnd.randint(7000, 100000),
      });
    }
    const a = analyze(cs, p, item.index, end);
    for (const [key, sideVal] of [
      ["triple", a.triple],
      ["full", a.signal],
    ] as const) {
      const start = key === "triple" ? a.triple_start : a.full_start;
      if (start && sideVal && ["UP", "DOWN", "BUY", "SELL"].includes(sideVal)) {
        const timerObj = {
          start: now - Math.max(0, end - start),
          end: now,
          until: null,
          running: true,
        };
        if (key === "triple") a.triple_timer = timerObj;
        else a.full_timer = timerObj;
      }
    }
    if (pref.demo_alerts && a.triple_series && a.signal_series) {
      for (let k = 0; k < cs.length; k++) {
        const c = cs[k];
        for (const [strategy, sigVal] of [
          ["3/3 CORE", a.triple_series[k]],
          ["6/6 FULL", a.signal_series[k]],
        ] as const) {
          const sideVal =
            sigVal === "UP" ? "BUY" : sigVal === "DOWN" ? "SELL" : sigVal;
          if (sideVal === "BUY" || sideVal === "SELL") {
            candidates.push([c.ts + tf, item.id, strategy, sideVal, c.c, cs]);
          }
        }
      }
    }
    rows.push({
      instrument: item,
      candles: cs,
      analysis: a,
      cpr: null,
      fresh: false,
      fetched_at: null,
      prev_close: base,
      quote_price: null,
      quote_ts: null,
      quote_source: null,
      open_interest: null,
      oi_change_pct: null,
    });
  });

  candidates.sort(
    (a, b) => a[0] - b[0] || a[1].localeCompare(b[1]) || a[2].localeCompare(b[2]),
  );

  const papers: store.PaperTrade[] = [];
  const alerts: store.AlertRow[] = [];
  const seen = new Set<string>();
  const available = new Map<string, number>();
  const counts: Record<string, number> = { BUY: 0, SELL: 0 };

  for (const [ts, symbol, strategy, sideVal, price, cs] of candidates) {
    const key = `${strategy}|${symbol}|${sideVal}`;
    const availKey = `${strategy}|${symbol}`;
    if (seen.has(key) || (available.get(availKey) ?? 0) > ts) continue;
    if (strategy === "3/3 CORE" && counts[sideVal] >= 5) continue;
    if (
      (sideVal === "BUY" && !pref.buy) ||
      (sideVal === "SELL" && !pref.sell) ||
      (catalog[symbol]?.index && !pref.index) ||
      (strategy === "6/6 FULL" && !pref.full_alerts)
    ) {
      continue;
    }
    seen.add(key);
    if (strategy === "3/3 CORE") counts[sideVal] += 1;
    const sl = stopLoss(cs, ts, sideVal === "BUY", p, end, true);
    available.set(availKey, sl ? sl.ts : end + 1);
    const [g, c, n] = pnl(sideVal, price, sl ? sl.price : null, p.quantity);
    papers.push({
      id: papers.length + 1,
      symbol,
      day: dateStr,
      strategy,
      side: sideVal,
      entry_ts: ts,
      entry_price: price,
      signal_close_ts: ts,
      quantity: p.quantity,
      exit_ts: sl ? sl.ts : null,
      exit_price: sl ? sl.price : null,
      exit_reason: sl ? sl.reason : null,
      gross_pnl: g,
      charges: c,
      net_pnl: n,
    });
    alerts.push({
      symbol,
      day: dateStr,
      strategy,
      side: sideVal,
      ts,
      observed_at: ts,
      price,
    });
  }

  const prices: Record<string, number> = {};
  const quotes: Record<string, Quote> = {};
  for (const r of rows) {
    if (r.analysis.close !== undefined) prices[r.instrument.id] = r.analysis.close;
    quotes[r.instrument.id] = { prev_close: r.prev_close };
  }
  const ranked = ranks(catalog, prices, quotes);
  const leaders: Record<string, store.LeaderRun> = {};
  let idx = 1;
  for (const [kind, [name, pct]] of Object.entries(ranked)) {
    leaders[kind] = {
      id: idx++,
      day: dateStr,
      kind,
      leader: name,
      change_pct: pct,
      start_ts: now,
      updated_at: now,
      end_ts: null,
      running: true,
      until: null,
      display_end: now,
    };
  }

  return {
    version: 1,
    date: dateStr,
    now,
    params: p,
    watch: s.watch,
    status: { mode: "DEMO", status: "SIMULATED DATA — preview only" },
    rows,
    fresh_count: 0,
    papers,
    alerts,
    catalog: items,
    dates: [],
    preferences: pref,
    demo: true,
    leaders,
    leader_history: [],
    leader_events: [],
  };
}
