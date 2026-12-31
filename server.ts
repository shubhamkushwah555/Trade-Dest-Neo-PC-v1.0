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
  return host === "localhost" || host === "127.0.0.1";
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

function setSessionCookie(req: Request, res: Response, value: string, maxAgeSec: number): void {
  const https = isHttps(req);
  const attrs = [
    `td_session=${encodeURIComponent(value)}`,
    "Path=/",
    "HttpOnly",
    `Max-Age=${maxAgeSec}`,
    https ? "SameSite=None" : "SameSite=Lax",
  ];
  if (https) attrs.push("Secure");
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

// Require authentication for remaining /api routes
app.use("/api", (req: Request, res: Response, next) => {
  if (!isAuthenticated(req)) {
    res.status(401).json({ error: "Sign in to TradeDesk Server" });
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

app.get("/api/native/snapshot", (_req: Request, res: Response) => {
  res.json(nativeApi.snapshot(workerStatus));
});

app.get("/api/web/demo", (_req: Request, res: Response) => {
  res.json(nativeApi.demoSnapshot());
});

app.get("/api/web/snapshot", (req: Request, res: Response) => {
  const selected =
    typeof req.query.date === "string" && req.query.date.length > 0
      ? req.query.date
      : null;
  if (selected && !isIsoDate(selected)) {
    res.status(400).json({ error: "Invalid date" });
    return;
  }
  res.json(nativeApi.snapshot(workerStatus, selected));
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

app.post("/api/web/broker", (req: Request, res: Response) => {
  if (!isLocalRequest(req)) {
    res.status(403).json({
      error: "Enter broker credentials on the PC at localhost only.",
    });
    return;
  }
  res.status(501).json({
    error:
      "Live Kotak Neo login is not enabled in the hosted Node.js runtime. Use Try Demo to preview the scanner.",
  });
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

app.use("/api", (_req: Request, res: Response) => {
  res.status(404).json({ error: "Not found" });
});

app.get("/{*splat}", (_req: Request, res: Response) => {
  res.sendFile(path.join(PUBLIC_DIR, "index.html"));
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Trade Desk Neo pluse server listening on http://0.0.0.0:${PORT}`);
});
