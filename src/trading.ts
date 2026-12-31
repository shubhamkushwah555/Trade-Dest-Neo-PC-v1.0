/**
 * Shared paper trade P&L calculations and heatmap leader ranking
 * ported from server/trading.py.
 */
import { sessionTime, type Params } from "./engine.ts";

export const STRATEGIES = ["3/3 CORE", "6/6 FULL"] as const;

export interface Instrument {
  id: string;
  name: string;
  sector: string;
  exchange: string;
  neo: string;
  index: boolean;
  groups: string[];
}

export interface Quote {
  price?: number;
  ts?: number;
  prev_close?: number | null;
  open_interest?: number;
  oi_change_pct?: number;
  source?: string;
  fetched_at?: number;
  date?: string;
}

export function cutoff(dateStr: string, p: Partial<Params>): number {
  const m = p.square_off ?? 899;
  return sessionTime(dateStr, Math.floor(m / 60), m % 60);
}

export function pnl(
  side: string,
  entry: number,
  exit: number | null | undefined,
  qty = 1,
): [number | null, number | null, number | null] {
  if (exit === null || exit === undefined) return [null, null, null];
  const [buy, sell] =
    side === "BUY" ? [entry * qty, exit * qty] : [exit * qty, entry * qty];
  const turnover = buy + sell;
  const brokerage = Math.min(20, buy * 0.0003) + Math.min(20, sell * 0.0003);
  const stt = sell * 0.00025;
  const txn = turnover * 0.0000297;
  const sebi = turnover * 0.000001;
  const stamp = buy * 0.00003;
  const gst = 0.18 * (brokerage + txn + sebi);
  const gross = Math.round((sell - buy) * 100) / 100;
  const charges = Math.round((brokerage + stt + txn + sebi + stamp + gst) * 100) / 100;
  return [gross, charges, Math.round((gross - charges) * 100) / 100];
}

export function ranks(
  catalog: Record<string, Instrument>,
  prices: Record<string, number>,
  quotes: Record<string, Quote>,
  official?: Record<string, { pct: number }>,
): Record<string, [string, number]> {
  const eq: Array<[string, string, number]> = [];
  for (const [sym, price] of Object.entries(prices)) {
    const item = catalog[sym];
    const prev = quotes[sym]?.prev_close;
    if (item && !item.index && prev && prev > 0 && price > 0) {
      eq.push([sym, item.sector, (price / prev - 1) * 100]);
    }
  }
  if (!eq.length) return {};

  const sectors: Record<string, number[]> = {};
  for (const [, sector, pct] of eq) {
    (sectors[sector] ??= []).push(pct);
  }
  eq.sort((a, b) => Math.abs(b[2]) - Math.abs(a[2]) || a[0].localeCompare(b[0]));
  const [stock, , sp] = eq[0];

  const sectorScores: Record<string, number> = {};
  for (const [k, vals] of Object.entries(sectors)) {
    sectorScores[k] = vals.reduce((acc, v) => acc + v, 0) / vals.length;
  }
  if (official) {
    for (const [k, v] of Object.entries(official)) {
      sectorScores[k] = v.pct;
    }
  }
  const rankedSectors = Object.entries(sectorScores).sort(
    (a, b) => Math.abs(b[1]) - Math.abs(a[1]) || a[0].localeCompare(b[0]),
  );
  const [sector, pct] = rankedSectors[0];
  return { stock: [stock, sp], sector: [sector, pct] };
}
