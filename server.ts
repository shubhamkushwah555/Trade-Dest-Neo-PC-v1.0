/**
 * Express server ported from server/server.py for Node.js 22 runtime.
 * Serves the Trade Desk Neo pluse frontend and full API contract on port 3000.
 */
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express, { type Request, type Response } from "express";
import {
  DEFAULTS,
  analyze,
  day,
  dema,
  isIsoDate,
  mins,
  nowMs,
  vwap,
  type Params,
} from "./src/engine.ts";
import {
  clearBrokerProfile,
  getBrokerProfilePublic,
  loadBrokerSecret,
  saveBrokerProfile,
} from "./src/broker_profile.ts";
import { fetchAllIndices, fetchCashFlow } from "./src/external_feed.ts";
import {
  disconnectKotak,
  fetchKotakHistorical,
  fetchKotakQuotes,
  getKotakStatus,
  isKotakConnected,
  loginKotak,
  parseKotakQuoteRow,
  validateCredentials,
} from "./src/kotak_broker.ts";
import * as nativeApi from "./src/native_api.ts";
import * as store from "./src/store.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT ?? process.env.TRADEDESK_PORT ?? 3000);
const PUBLIC_DIR = path.join(__dirname, "public");
const SERVER_PASSWORD = process.env.TRADEDESK_PASSWORD ?? "";

store.init();

const sessions = new Map<string, number>();
let failures: number[] = [];

const workerStatus: nativeApi.WorkerState = {
  mode: "OFFLINE",
  status: "Offline; no broker session",
  last_cycle: null,
  completed: 0,
  total: 0,
  errors: {},
  cpr_status: "Waiting for previous-session collection",
  cash_feed: "Awaiting NSE",
  vix_feed: "Awaiting NSE",
};

function parseCookies(header?: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) out[key] = decodeURIComponent(val);
  }
  return out;
}

function isHttps(req: Request): boolean {
  const proto = String(req.headers["x-forwarded-proto"] ?? "").toLowerCase();
  return req.secure || proto === "https";
}

function isLocalRequest(req: Request): boolean {
  const host = String(req.headers.host ?? "").toLowerCase().split(":")[0];
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
}

function isAuthenticated(req: Request): boolean {
  const cookies = parseCookies(req.headers.cookie);
  const sid = cookies.td_session;
  if (sid === "signed_out") return false;
  if (sid && (sessions.get(sid) ?? 0) > Date.now()) return true;
  // When TRADEDESK_PASSWORD is not configured (e.g. preview environment),
  // allow direct access so users are not blocked by a console-only password.
  return SERVER_PASSWORD.length === 0;
}

function isSameOrigin(req: Request): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const originHost = new URL(origin).host.toLowerCase();
    const fwdHost = String(req.headers["x-forwarded-host"] ?? "").split(",")[0].trim().toLowerCase();
    const host = String(req.headers.host ?? "").trim().toLowerCase();
    return originHost === fwdHost || originHost === host;
  } catch {
    return false;
  }
}

let backfillStatus = {
  running: false,
  lastRun: null as number | null,
  barsSaved: 0,
  message: "Waiting for broker session",
};

function feedMeta() {
  return {
    mode: "BROKER_API" as const,
    kotak: getKotakStatus(),
    profile: getBrokerProfilePublic(),
    retention: store.retentionInfo(),
    backfill: { ...backfillStatus },
  };
}

function setSessionCookie(req: Request, res: Response, value: string, maxAgeSec: number): void {
  const https = isHttps(req);
  const attrs = [
    `td_session=${encodeURIComponent(value)}`,
    "Path=/",
    "HttpOnly",
    `Max-Age=${maxAgeSec}`,
    https ? "SameSite=None" : "SameSite=Lax",
  ];
  if (https) {
    attrs.push("Secure");
    attrs.push("Partitioned");
  }
  res.setHeader("Set-Cookie", attrs.join("; "));
}

function validateSettings(body: unknown, current: store.Settings): store.Settings {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error("Settings must be an object");
  }
  const obj = body as Record<string, unknown>;
  const rawParams = obj.params;
  if (!rawParams || typeof rawParams !== "object" || Array.isArray(rawParams)) {
    throw new Error("Unknown params");
  }
  for (const k of Object.keys(rawParams as Record<string, unknown>)) {
    if (!(k in DEFAULTS)) throw new Error("Unknown params");
  }
  const p: Params = {
    ...current.params,
    ...(rawParams as Partial<Params>),
  };

  const intRanges: Array<[keyof Params, number, number]> = [
    ["vwap", 1, 200],
    ["dema", 1, 200],
    ["atr", 2, 100],
    ["vol_period", 1, 200],
    ["sl_dema", 1, 200],
    ["poll_seconds", 60, 1800],
    ["orb", 5, 60],
    ["square_off", 570, 929],
    ["quantity", 1, 100000],
  ];
  for (const [k, low, high] of intRanges) {
    const v = p[k];
    if (typeof v !== "number" || !Number.isInteger(v) || v < low || v > high) {
      throw new Error(`${k} outside allowed range`);
    }
  }

  const floatRanges: Array<[keyof Params, number, number]> = [
    ["min_atr", 0, 100],
    ["vol_ratio", 0.01, 100],
    ["sl_body", 5, 100],
  ];
  for (const [k, low, high] of floatRanges) {
    const v = p[k];
    if (typeof v !== "number" || !Number.isFinite(v) || v < low || v > high) {
      throw new Error(`${k} outside allowed range`);
    }
  }

  if (
    typeof p.paper !== "boolean" ||
    !Number.isInteger(p.timeframe) ||
    ![1, 3, 5, 15].includes(p.timeframe) ||
    p.orb % p.timeframe !== 0
  ) {
    throw new Error("ORB must be a multiple of timeframe (1, 3, 5 or 15 min)");
  }

  const customRaw = obj.custom ?? [];
  if (!Array.isArray(customRaw) || customRaw.length > 100) {
    throw new Error("Custom ticker limit is 100");
  }
  const known = new Set(Object.keys(store.CAT));
  const cleaned: store.Settings["custom"] = [];
  for (const x of customRaw) {
    const sym =
      x && typeof x === "object" && typeof (x as { id?: unknown }).id === "string"
        ? (x as { id: string }).id.trim().toUpperCase()
        : "";
    if (!/^[A-Z0-9&._-]{1,30}$/.test(sym) || known.has(sym)) {
      throw new Error("Invalid or duplicate custom ticker");
    }
    known.add(sym);
    cleaned.push({
      id: sym,
      name: sym,
      sector: "Custom",
      exchange: "nse_cm",
      neo: `${sym}-EQ`,
      index: false,
      groups: [],
    });
  }

  const watchRaw = obj.watch;
  if (
    !Array.isArray(watchRaw) ||
    watchRaw.length > known.size ||
    watchRaw.some((s) => typeof s !== "string" || !known.has(s)) ||
    new Set(watchRaw).size !== watchRaw.length
  ) {
    throw new Error("Select valid instruments without duplicates");
  }

  if (
    store.active().length > 0 &&
    (JSON.stringify(p) !== JSON.stringify(current.params) ||
      JSON.stringify(cleaned) !== JSON.stringify(current.custom))
  ) {
    throw new Error(
      "Wait until open paper positions are closed before changing params/custom tickers",
    );
  }

  return { params: p, watch: watchRaw as string[], custom: cleaned };
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "200kb" }));

// Security headers compatible with iframe embedding in preview environments.
app.use((_req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  next();
});

// Static assets (original HTML, JS, CSS, bundled fonts)
app.use(express.static(PUBLIC_DIR, { index: "index.html", etag: false }));

app.get("/api/health", (req: Request, res: Response) => {
  res.json({ ok: true, authenticated: isAuthenticated(req) });
});

app.post("/api/login", (req: Request, res: Response) => {
  const attempt =
    req.body && typeof req.body === "object" ? req.body.password : undefined;
  const now = Date.now();
  failures = failures.filter((t) => now - t < 60000);
  if (failures.length >= 8) {
    res.status(429).json({ error: "Too many attempts; wait 60 seconds" });
    return;
  }
  if (SERVER_PASSWORD.length > 0) {
    if (typeof attempt !== "string" || !safeEqual(attempt, SERVER_PASSWORD)) {
      failures.push(now);
      res.status(401).json({ error: "Incorrect server password" });
      return;
    }
  }
  for (const [k, exp] of sessions.entries()) {
    if (exp <= now) sessions.delete(k);
  }
  const sid = crypto.randomBytes(32).toString("base64url");
  sessions.set(sid, now + 43200 * 1000);
  setSessionCookie(req, res, sid, 43200);
  res.json({ ok: true });
});

// Require authentication and same-origin for mutating /api routes
app.use("/api", (req: Request, res: Response, next) => {
  if (!isAuthenticated(req)) {
    res.status(401).json({ error: "Sign in to TradeDesk Server" });
    return;
  }
  if (req.method !== "GET" && req.method !== "HEAD" && !isSameOrigin(req)) {
    res.status(403).json({ error: "Cross-origin request blocked" });
    return;
  }
  next();
});

app.post("/api/logout", (req: Request, res: Response) => {
  const cookies = parseCookies(req.headers.cookie);
  if (cookies.td_session) sessions.delete(cookies.td_session);
  setSessionCookie(req, res, "signed_out", 43200);
  res.json({ ok: true });
});

async function buildSnapshot(selectedDate: string | null) {
  if (isKotakConnected()) {
    workerStatus.mode = "KOTAK";
    const ks = getKotakStatus();
    workerStatus.status = `Kotak Neo connected (${ks.uccMasked ?? "session"})`;
  } else {
    workerStatus.mode = "OFFLINE";
    workerStatus.status = "Offline; connect Kotak Neo API";
  }
  return {
    ...nativeApi.snapshot(workerStatus, selectedDate),
    feed_config: feedMeta(),
  };
}

app.get("/api/native/snapshot", async (_req: Request, res: Response) => {
  res.json(await buildSnapshot(null));
});

app.get("/api/web/demo", (_req: Request, res: Response) => {
  res.json({ ...nativeApi.demoSnapshot(), feed_config: feedMeta() });
});

app.get("/api/web/snapshot", async (req: Request, res: Response) => {
  const selected =
    typeof req.query.date === "string" && req.query.date.length > 0
      ? req.query.date
      : null;
  if (selected && !isIsoDate(selected)) {
    res.status(400).json({ error: "Invalid date" });
    return;
  }
  res.json(await buildSnapshot(selected));
});

app.get("/api/web/history", (_req: Request, res: Response) => {
  res.json({ alerts: store.combinedAlerts(), papers: store.paperHistory() });
});

app.get("/api/settings", (_req: Request, res: Response) => {
  const s = store.settings();
  res.json({ ...s, catalog: Object.values(store.allCatalog(s)) });
});

app.get("/api/status", (_req: Request, res: Response) => {
  res.json({ ...workerStatus, now: nowMs() });
});

app.get("/api/scan", (req: Request, res: Response) => {
  const s = store.settings();
  const p = s.params;
  const source = typeof req.query.source === "string" ? req.query.source : "kotak";
  if (source !== "kotak" && source !== "import") {
    res.status(400).json({ error: "Invalid source" });
    return;
  }
  const today = day(nowMs());
  const dates = store.dayOptions(source, p.timeframe);
  const dateStr =
    typeof req.query.date === "string" && req.query.date
      ? req.query.date
      : source === "kotak"
        ? today
        : dates[0] ?? today;
  if (!isIsoDate(dateStr)) {
    res.status(400).json({ error: "Invalid date" });
    return;
  }
  const [groups, fetchMap] = store.snapshot(source, p.timeframe, dateStr);
  const cat = store.allCatalog(s);
  const watch = source === "kotak" ? s.watch : Object.keys(groups).sort();
  const now = nowMs();
  const results = watch.map((symbol) => {
    const item = cat[symbol] ?? {
      id: symbol,
      name: symbol,
      index: false,
      sector: "Imported",
      exchange: "nse_cm",
      neo: symbol,
      groups: [],
    };
    const r = analyze(groups[symbol] ?? [], p, item.index, now);
    const age = now - (r.closed_at ?? 0);
    return {
      ...r,
      symbol,
      name: item.name,
      sector: item.sector,
      fetched_at: fetchMap[symbol] ?? null,
      source,
      fresh:
        source === "kotak" &&
        dateStr === today &&
        mins(now) >= 555 &&
        mins(now) < 930 &&
        age <= p.timeframe * 60000 + 120000 &&
        workerStatus.mode === "KOTAK",
    };
  });
  res.json({
    results,
    date: dateStr,
    dates,
    params: p,
    source,
    papers: source === "kotak" ? store.trades(dateStr) : [],
    status: workerStatus,
    now,
  });
});

app.get("/api/candles", (req: Request, res: Response) => {
  const symbol = typeof req.query.symbol === "string" ? req.query.symbol : "";
  const dateStr = typeof req.query.date === "string" ? req.query.date : "";
  const source = typeof req.query.source === "string" ? req.query.source : "kotak";
  if ((source !== "kotak" && source !== "import") || !isIsoDate(dateStr)) {
    res.status(400).json({ error: "Invalid request" });
    return;
  }
  const s = store.settings();
  const p = s.params;
  const tf = p.timeframe;
  const now = nowMs();
  const cs = store
    .candles(symbol, source, tf, dateStr)
    .filter((c) => c.ts + tf * 60000 <= now);
  const item = store.allCatalog(s)[symbol];
  const isIndex = item?.index ?? false;
  const a = analyze(cs, p, isIndex, now);
  res.json({
    candles: cs,
    vwap: vwap(cs, p.vwap, isIndex),
    dema: dema(cs, p.dema),
    orb_high: a.orb_high ?? null,
    orb_low: a.orb_low ?? null,
  });
});

app.post("/api/web/params", (req: Request, res: Response) => {
  try {
    const patch = req.body;
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
      throw new Error("Invalid parameters");
    }
    const keys = Object.keys(patch as Record<string, unknown>);
    const allowed = new Set(Object.keys(DEFAULTS));
    allowed.delete("paper");
    if (!keys.length || keys.some((k) => !allowed.has(k))) {
      throw new Error("Invalid parameters");
    }
    const current = store.settings();
    const s = validateSettings(
      { ...current, params: { ...current.params, ...patch } },
      current,
    );
    store.saveSettings(s);
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: (e as Error).message.slice(0, 150) });
  }
});

app.post("/api/web/preferences", (req: Request, res: Response) => {
  try {
    res.json(store.saveWebPreferences(req.body));
  } catch (e) {
    res.status(400).json({ error: (e as Error).message.slice(0, 150) });
  }
});

app.get("/api/web/broker/profile", (_req: Request, res: Response) => {
  res.json(getBrokerProfilePublic());
});

app.post("/api/web/broker/clear-profile", (_req: Request, res: Response) => {
  clearBrokerProfile();
  res.json({ ok: true, message: "Saved API Key, UCC & Mobile cleared", feed_config: feedMeta() });
});

app.post("/api/web/broker", async (req: Request, res: Response) => {
  if (!isLocalRequest(req) && !isHttps(req)) {
    res.status(403).json({
      error: "Broker credentials require HTTPS or localhost.",
    });
    return;
  }
  try {
    const raw = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
    const saved = loadBrokerSecret();
    const tokenInput = typeof raw.token === "string" && raw.token.trim() ? raw.token.trim() : saved?.token ?? "";
    const uccInput = typeof raw.ucc === "string" && raw.ucc.trim() ? raw.ucc.trim() : saved?.ucc ?? "";
    const mobileInput = typeof raw.mobile === "string" && raw.mobile.trim() ? raw.mobile.trim() : saved?.mobile ?? "";
    const remember = raw.remember !== false;

    const creds = validateCredentials({
      token: tokenInput,
      ucc: uccInput,
      mobile: mobileInput,
      totp: raw.totp,
      mpin: raw.mpin,
    });
    const result = await loginKotak(creds);
    if (!result.ok) {
      res.status(502).json({
        error: result.message,
        feed_config: feedMeta(),
      });
      return;
    }
    if (remember) {
      saveBrokerProfile({ token: creds.token, ucc: creds.ucc, mobile: creds.mobile });
    }
    workerStatus.mode = "KOTAK";
    workerStatus.status = `Kotak Neo connected (${result.status.uccMasked ?? "session"})`;
    workerStatus.last_cycle = nowMs();
    void pollBrokerIfConnected().catch(() => undefined);
    void runHistoricalBackfill(2).catch(() => undefined);
    res.json({
      ok: true,
      message: result.message,
      feed_config: feedMeta(),
    });
  } catch (e) {
    res.status(400).json({ error: (e as Error).message.slice(0, 150) });
  }
});

app.post("/api/web/broker/disconnect", (_req: Request, res: Response) => {
  disconnectKotak();
  workerStatus.mode = "OFFLINE";
  workerStatus.status = "Kotak session disconnected";
  res.json({ ok: true, feed_config: feedMeta() });
});

app.post("/api/web/backfill-history", async (_req: Request, res: Response) => {
  if (!isKotakConnected()) {
    res.status(400).json({ error: "Connect Kotak Neo API first to backfill historical data." });
    return;
  }
  const summary = await runHistoricalBackfill(2);
  res.json({ ok: true, ...summary, feed_config: feedMeta() });
});

app.post("/api/web/paper/qty", (req: Request, res: Response) => {
  const id = Number(req.body?.id);
  const qty = Number(req.body?.quantity);
  const updated = store.updatePaperQty(id, qty);
  if (!updated) {
    res.status(400).json({ error: "Invalid trade ID or quantity (1–100000)" });
    return;
  }
  res.json({ ok: true, paper: updated });
});

app.post("/api/web/paper/delete", (req: Request, res: Response) => {
  const id = Number(req.body?.id);
  res.json({ ok: store.deletePaper(id) });
});

app.post("/api/web/alert/delete", (req: Request, res: Response) => {
  const symbol = typeof req.body?.symbol === "string" ? req.body.symbol : "";
  const ts = Number(req.body?.ts);
  res.json({ ok: store.deleteAlert(symbol, ts) });
});

app.post("/api/web/alerts/clear", (_req: Request, res: Response) => {
  store.clearAlerts();
  res.json({ ok: true });
});

app.post("/api/native/watch", (req: Request, res: Response) => {
  try {
    const s = nativeApi.patchWatch(req.body, store.settings(), validateSettings);
    store.saveSettings(s);
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: (e as Error).message.slice(0, 150) });
  }
});

app.post("/api/native/params", (req: Request, res: Response) => {
  try {
    const s = nativeApi.patchParams(req.body, store.settings(), validateSettings);
    store.saveSettings(s);
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: (e as Error).message.slice(0, 150) });
  }
});

app.post("/api/settings", (req: Request, res: Response) => {
  try {
    const s = validateSettings(req.body, store.settings());
    store.saveSettings(s);
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: (e as Error).message.slice(0, 150) });
  }
});

app.post("/api/backup", (_req: Request, res: Response) => {
  const result = store.backup();
  res.json({ ok: true, filename: result.filename });
});

let nsePolling = false;
async function pollNseFeeds(): Promise<{ ok: boolean; message: string; sectorCount: number }> {
  if (nsePolling) {
    return { ok: false, message: "NSE refresh already in progress", sectorCount: 0 };
  }
  nsePolling = true;
  try {
    const idx = await fetchAllIndices();
    workerStatus.vix_feed = idx.ok ? "Updated from NSE" : idx.message;
    if (idx.ok) {
      const today = day(nowMs());
      const sec = store.external("sectors", today);
      if (sec?.values) {
        const entries = Object.entries(sec.values).sort(
          (a, b) => Math.abs(b[1].pct) - Math.abs(a[1].pct),
        );
        if (entries.length) {
          store.observeLeaders(
            today,
            { sector: [entries[0][0], entries[0][1].pct] },
            nowMs(),
            store.webPreferences().leader_overtake,
          );
        }
      }
    }
    const cash = await fetchCashFlow();
    workerStatus.cash_feed = cash.message;
    return idx;
  } finally {
    nsePolling = false;
  }
}

app.post("/api/web/refresh-nse", async (_req: Request, res: Response) => {
  const result = await pollNseFeeds();
  res.json(result);
});

app.use("/api", (_req: Request, res: Response) => {
  res.status(404).json({ error: "Not found" });
});

app.get("/{*splat}", (_req: Request, res: Response) => {
  res.sendFile(path.join(PUBLIC_DIR, "index.html"));
});

function lastTradingDays(minTradingDays: number): [string, string] {
  const nowIst = new Date(nowMs() + 5.5 * 3600 * 1000);
  const toDate = nowIst.toISOString().slice(0, 10);
  let tradingCount = 0;
  const cursor = new Date(nowIst.getTime());
  while (tradingCount < minTradingDays) {
    cursor.setUTCDate(cursor.getUTCDate() - 1);
    const wd = cursor.getUTCDay();
    if (wd !== 0 && wd !== 6) tradingCount++;
  }
  const fromDate = cursor.toISOString().slice(0, 10);
  return [fromDate, toDate];
}

async function runHistoricalBackfill(minTradingDays = 2): Promise<{ barsSaved: number; message: string }> {
  if (backfillStatus.running) {
    return { barsSaved: 0, message: "Historical backfill already running" };
  }
  if (!isKotakConnected()) {
    return { barsSaved: 0, message: "Kotak not connected" };
  }
  backfillStatus = {
    running: true,
    lastRun: backfillStatus.lastRun,
    barsSaved: 0,
    message: `Fetching last ${minTradingDays} trading days in background…`,
  };
  let saved = 0;
  try {
    const s = store.settings();
    const cat = store.allCatalog(s);
    const tf = s.params.timeframe;
    const [fromDate, toDate] = lastTradingDays(minTradingDays);
    const targets = s.watch.slice(0, 30).map((id) => cat[id]).filter(Boolean);
    for (const item of targets) {
      if (!isKotakConnected()) break;
      const bars = await fetchKotakHistorical(item.exchange, item.neo, tf, fromDate, toDate);
      if (bars.length) {
        saved += store.put(item.id, "kotak", tf, bars, nowMs());
      }
      await new Promise((r) => setTimeout(r, 120));
    }
    store.pruneOlderThan30Days();
    const msg =
      saved > 0
        ? `Saved ${saved} historical candles (${fromDate} to ${toDate})`
        : `Historical endpoint returned 0 bars for ${fromDate}–${toDate}; live data will keep saving up to 30 days`;
    backfillStatus = { running: false, lastRun: nowMs(), barsSaved: saved, message: msg };
    return { barsSaved: saved, message: msg };
  } catch {
    const msg = "Historical backfill skipped; live data continues saving";
    backfillStatus = { running: false, lastRun: nowMs(), barsSaved: saved, message: msg };
    return { barsSaved: saved, message: msg };
  }
}

let brokerPolling = false;
async function pollBrokerIfConnected(): Promise<void> {
  if (brokerPolling || !isKotakConnected()) {
    return;
  }
  brokerPolling = true;
  try {
    const s = store.settings();
    const cat = store.allCatalog(s);
    const tf = s.params.timeframe;
    const today = day(nowMs());
    const watchItems = s.watch.slice(0, 50).map((id) => cat[id]).filter(Boolean);
    const neoSyms = watchItems.map((item) => `${item.exchange}|${item.neo}`);
    const byNeo = new Map(watchItems.map((item) => [item.neo.toUpperCase(), item.id]));
    const res = await fetchKotakQuotes(neoSyms);
    if (res.ok) {
      const tsNow = nowMs();
      const bucketMs = tf * 60000;
      const bucketTs = Math.floor(tsNow / bucketMs) * bucketMs;
      let stored = 0;
      for (const rawQ of res.quotes) {
        const parsed = parseKotakQuoteRow(rawQ);
        if (!parsed) continue;
        const id = byNeo.get(parsed.neoSymbol.toUpperCase()) ?? byNeo.get(`${parsed.neoSymbol.toUpperCase()}-EQ`);
        if (!id) continue;
        store.putQuote(today, id, {
          price: parsed.ltp,
          prev_close: parsed.prevClose ?? undefined,
          ts: tsNow,
        });
        // Also accumulate intraday candle bar into 30-day rolling store
        store.put(
          id,
          "kotak",
          tf,
          [
            {
              ts: bucketTs,
              o: parsed.open ?? parsed.ltp,
              h: parsed.high ?? parsed.ltp,
              l: parsed.low ?? parsed.ltp,
              c: parsed.ltp,
              v: parsed.volume,
            },
          ],
          tsNow,
        );
        stored++;
      }
      workerStatus.completed = stored || res.quotes.length;
      workerStatus.total = neoSyms.length;
      workerStatus.last_cycle = tsNow;
      store.pruneOlderThan30Days();
    } else if (!isKotakConnected()) {
      workerStatus.mode = "OFFLINE";
      workerStatus.status = res.error ?? "Kotak session expired";
    }
  } finally {
    brokerPolling = false;
  }
}

const HOST = process.env.HOST?.trim() || "0.0.0.0";

app.listen(PORT, HOST, () => {
  console.log(`Trade Desk Neo Plus server listening on http://${HOST}:${PORT}`);
  // Non-blocking initial NSE snapshot attempt; silently falls back if unavailable.
  void pollNseFeeds().catch(() => undefined);
  setInterval(() => {
    void pollNseFeeds().catch(() => undefined);
  }, 5 * 60 * 1000).unref();
  setInterval(() => {
    void pollBrokerIfConnected().catch(() => undefined);
  }, 60 * 1000).unref();
  // Daily 30-day retention auto-cleanup
  setInterval(() => {
    store.pruneOlderThan30Days();
  }, 6 * 60 * 60 * 1000).unref();
});
