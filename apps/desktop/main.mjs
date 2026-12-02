import { app, BrowserWindow, clipboard, ipcMain, Menu, Notification, shell } from "electron";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const desktopDir = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(desktopDir, "../..");
const engineEntry = join(projectRoot, "apps", "engine", "server.mjs");

let engineProcess = null;
let mainWindow = null;
let engineUrl = null;
let engineMode = "local";

function readEnvSetting(key, fallback) {
  if (process.env[key]) return process.env[key];
  const envPath = join(projectRoot, ".env");
  if (!existsSync(envPath)) return fallback;
  const line = readFileSync(envPath, "utf8").split(/\r?\n/).find((l) => new RegExp(`^\\s*${key}\\s*=`).test(l));
  if (!line) return fallback;
  return line.replace(/^\s*[^=]+=\s*/, "").replace(/^['"]|['"]$/g, "").trim() || fallback;
}

async function existingLocalEngineUrl() {
  const host = readEnvSetting("EV_HOST", "127.0.0.1");
  const port = Number(readEnvSetting("EV_PORT", "4317")) || 4317;
  const rawData = readEnvSetting("EV_DATA_DIR", join(projectRoot, "data"));
  const dataDir = resolve(projectRoot, rawData);
  const tokenPath = join(dataDir, "api-token");
  if (!existsSync(tokenPath)) return null;
  try {
    const res = await fetch(`http://${host}:${port}/api/health`, { signal: AbortSignal.timeout(1200) });
    if (!res.ok) return null;
    const token = readFileSync(tokenPath, "utf8").trim();
    return `http://${host}:${port}/${token ? `?token=${encodeURIComponent(token)}` : ""}`;
  } catch {
    return null;
  }
}

function remoteEngineUrl() {
  const raw = process.env.KENWISE_ENGINE_URL?.trim();
  if (!raw) return null;
  const parsed = new URL(raw);
  const token = process.env.KENWISE_ENGINE_TOKEN?.trim();
  if (token && !parsed.searchParams.has("token")) parsed.searchParams.set("token", token);
  return parsed.toString();
}

function sanitizedEngineOrigin() {
  if (!engineUrl) return null;
  try {
    return new URL(engineUrl).origin;
  } catch {
    return null;
  }
}

function startLocalEngine() {
  return new Promise((resolveUrl, reject) => {
    const nodeBin = process.env.KENWISE_NODE_BIN || "node";
    const child = spawn(nodeBin, [engineEntry], {
      cwd: projectRoot,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    engineProcess = child;

    let settled = false;
    let output = "";
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`KenWise engine did not start in time.\n${output.slice(-1500)}`));
    }, 15_000);

    const onChunk = (chunk) => {
      const text = chunk.toString("utf8");
      output += text;
      const match = output.match(/^EV:\s+(https?:\/\/\S+)/m);
      if (match && !settled) {
        settled = true;
        clearTimeout(timer);
        resolveUrl(match[1]);
      }
    };

    child.stdout.on("data", onChunk);
    child.stderr.on("data", (chunk) => { output += chunk.toString("utf8"); });
    child.once("exit", (code) => {
      engineProcess = null;
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`KenWise engine exited with code ${code}.\n${output.slice(-1500)}`));
      }
    });
  });
}

function isEngineOrigin(targetUrl) {
  if (!engineUrl || !targetUrl) return false;
  try {
    return new URL(targetUrl).origin === new URL(engineUrl).origin;
  } catch {
    return false;
  }
}

function buildAppMenu() {
  const origin = sanitizedEngineOrigin() ?? "Not connected";
  const modeLabel = engineMode === "remote" ? "Remote Engine" : "Local Engine";
  const template = [
    ...(process.platform === "darwin" ? [{ role: "appMenu" }] : []),
    {
      label: "Engine",
      submenu: [
        { label: `${modeLabel}: ${origin}`, enabled: false },
        { type: "separator" },
        {
          label: "Reconnect",
          accelerator: "CmdOrCtrl+R",
          click: () => { if (mainWindow && engineUrl) void mainWindow.loadURL(engineUrl); },
        },
        {
          label: "Copy Engine Address",
          enabled: Boolean(sanitizedEngineOrigin()),
          click: () => { const addr = sanitizedEngineOrigin(); if (addr) clipboard.writeText(addr); },
        },
      ],
    },
    { role: "editMenu" },
    { role: "viewMenu" },
    { role: "windowMenu" },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function registerIpc() {
  ipcMain.handle("kenwise:engine-status", (event) => {
    if (!isEngineOrigin(event.senderFrame?.url)) return null;
    return {
      mode: engineMode,
      url: sanitizedEngineOrigin(),
      connected: Boolean(engineUrl),
    };
  });

  ipcMain.handle("kenwise:notify-approval", (event, payload) => {
    if (!isEngineOrigin(event.senderFrame?.url)) return { shown: false };
    if (!Notification.isSupported()) return { shown: false };
    const approvalId = String(payload?.approvalId ?? "").slice(0, 128);
    const title = String(payload?.title ?? "Approval needed").trim().slice(0, 120) || "Approval needed";
    const body = String(payload?.summary ?? "Review this Tier 1 action in KenWise.").trim().slice(0, 300);
    const notification = new Notification({ title: `KenWise: ${title}`, body });
    notification.on("click", () => {
      if (mainWindow) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
        mainWindow.webContents.send("kenwise:focus-approval", approvalId);
      }
    });
    notification.show();
    return { shown: true };
  });
}

function createWindow(url) {
  const win = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 760,
    minHeight: 540,
    title: "KenWise",
    backgroundColor: "#0e1014",
    autoHideMenuBar: process.platform !== "darwin",
    webPreferences: {
      preload: join(desktopDir, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  win.webContents.setWindowOpenHandler(({ url: target }) => {
    if (!isEngineOrigin(target)) void shell.openExternal(target);
    return { action: "deny" };
  });

  win.webContents.on("will-navigate", (event, target) => {
    if (!isEngineOrigin(target)) {
      event.preventDefault();
      void shell.openExternal(target);
    }
  });

  win.on("closed", () => { mainWindow = null; });
  void win.loadURL(url);
  return win;
}

app.whenReady().then(async () => {
  try {
    const remote = remoteEngineUrl();
    engineMode = remote ? "remote" : "local";
    engineUrl = remote ?? await existingLocalEngineUrl() ?? await startLocalEngine();
    registerIpc();
    buildAppMenu();
    mainWindow = createWindow(engineUrl);
  } catch (error) {
    console.error(error?.message ?? error);
    app.quit();
  }
});

app.on("activate", () => {
  if (!mainWindow && engineUrl) mainWindow = createWindow(engineUrl);
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", () => {
  if (engineProcess && engineProcess.exitCode === null) {
    engineProcess.kill("SIGTERM");
  }
});
