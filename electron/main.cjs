/**
 * Electron desktop wrapper for Trade Desk Neo Plus (Windows .exe).
 * - Starts the bundled Express + Kotak/Server backend locally on 127.0.0.1
 *   and stores non-secret app state in Windows userData (%APPDATA%).
 * - Or, if TRADEDESK_DESKTOP_URL (https://) is set, opens that live server directly.
 */
"use strict";

const { app, BrowserWindow, shell, dialog } = require("electron");
const { spawn } = require("node:child_process");
const net = require("node:net");
const path = require("node:path");
const http = require("node:http");

const APP_TITLE = "Trade Desk Neo Plus";
const ICON_PATH = path.join(__dirname, "icon.ico");
let mainWindow = null;
let serverProc = null;
let serverPort = null;
let quitting = false;

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
  process.exit(0);
}

app.on("second-instance", () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

function getRemoteDesktopUrl() {
  const raw = String(process.env.TRADEDESK_DESKTOP_URL || "").trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "https:") return parsed.toString();
  } catch {
    // ignore invalid URL
  }
  return null;
}

function findFreePort(preferred) {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", () => {
      const fallback = net.createServer();
      fallback.unref();
      fallback.on("error", reject);
      fallback.listen(0, "127.0.0.1", () => {
        const addr = fallback.address();
        const port = typeof addr === "object" && addr ? addr.port : preferred;
        fallback.close(() => resolve(port));
      });
    });
    srv.listen(preferred, "127.0.0.1", () => {
      srv.close(() => resolve(preferred));
    });
  });
}

function checkHealth(port) {
  return new Promise((resolve) => {
    const req = http.get(
      { host: "127.0.0.1", port, path: "/api/health", timeout: 1500 },
      (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      },
    );
    req.on("error", () => resolve(false));
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
  });
}

async function waitForServer(port, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await checkHealth(port)) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

function startLocalServer(port) {
  const appRoot = app.getAppPath();
  const tsxCli = path.join(appRoot, "node_modules", "tsx", "dist", "cli.mjs");
  const entry = path.join(appRoot, "server.ts");
  const dataDir = path.join(app.getPath("userData"), "data");

  const env = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: "1",
    PORT: String(port),
    HOST: "127.0.0.1",
    TRADEDESK_DATA_DIR: dataDir,
  };

  serverProc = spawn(process.execPath, [tsxCli, entry], {
    cwd: appRoot,
    env,
    stdio: "ignore",
    windowsHide: true,
  });

  serverProc.on("exit", () => {
    serverProc = null;
  });
}

function stopLocalServer() {
  if (!serverProc) return;
  try {
    serverProc.kill();
  } catch {
    // ignore
  }
  serverProc = null;
}

function createWindow(allowedOrigin) {
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 900,
    minHeight: 600,
    title: APP_TITLE,
    icon: ICON_PATH,
    backgroundColor: "#090D16",
    autoHideMenuBar: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(url);
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        void shell.openExternal(url);
      }
    } catch {
      // block invalid URLs
    }
    return { action: "deny" };
  });

  mainWindow.webContents.on("will-navigate", (event, url) => {
    try {
      const target = new URL(url);
      if (target.origin !== allowedOrigin) {
        event.preventDefault();
        if (target.protocol === "https:" || target.protocol === "http:") {
          void shell.openExternal(url);
        }
      }
    } catch {
      event.preventDefault();
    }
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

const SPLASH_HTML = `<!doctype html><html><head><meta charset="utf-8"><style>
body{margin:0;height:100vh;display:grid;place-items:center;background:#090D16;color:#F1F5F9;font-family:Segoe UI,Arial,sans-serif}
.box{text-align:center;display:grid;gap:12px}
h1{margin:0;font-size:22px;letter-spacing:.01em}
p{margin:0;color:#22D3EE;font-size:13px}
.bar{width:180px;height:3px;background:#1E2B44;border-radius:99px;overflow:hidden;margin:8px auto 0}
.bar i{display:block;width:45%;height:100%;background:#22D3EE;animation:s 1s infinite ease-in-out}
@keyframes s{0%{transform:translateX(-100%)}100%{transform:translateX(240%)}}
</style></head><body><div class="box"><h1>Trade Desk</h1><p>Neo Plus · Starting desktop server…</p><div class="bar"><i></i></div></div></body></html>`;

app.whenReady().then(async () => {
  const remoteUrl = getRemoteDesktopUrl();
  if (remoteUrl) {
    const origin = new URL(remoteUrl).origin;
    createWindow(origin);
    await mainWindow.loadURL(remoteUrl);
    return;
  }

  serverPort = await findFreePort(3000);
  const localOrigin = `http://127.0.0.1:${serverPort}`;
  createWindow(localOrigin);
  await mainWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(SPLASH_HTML)}`);

  startLocalServer(serverPort);
  const ready = await waitForServer(serverPort, 25000);
  if (quitting || !mainWindow) return;

  if (!ready) {
    dialog.showErrorBox(
      APP_TITLE,
      "Local desktop server could not start. Please restart the app and try again.",
    );
    app.quit();
    return;
  }

  await mainWindow.loadURL(localOrigin);
});

app.on("before-quit", () => {
  quitting = true;
  stopLocalServer();
});

app.on("window-all-closed", () => {
  stopLocalServer();
  if (process.platform !== "darwin") app.quit();
});
