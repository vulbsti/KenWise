import {
  app,
  BrowserWindow,
  clipboard,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  Notification,
  safeStorage,
  screen,
  shell,
  Tray,
} from "electron";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { hostname, platform } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createDesktopConfigStore, parseConnectUri, resolveLocalEngineDataDir } from "./lib/desktop-config.mjs";
import { backgroundServiceStatus, setBackgroundServiceEnabled } from "./lib/background-service.mjs";
import { createNodeClient } from "../engine/node-client.mjs";
import { resolveNodeRuntime } from "../engine/lib/runtime-resolver.mjs";

const desktopDir = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(desktopDir, "../..");
const engineEntry = join(projectRoot, "apps", "engine", "server.mjs");
const connectPageUrl = pathToFileURL(join(desktopDir, "connect.html")).toString();
const quickCapturePageUrl = pathToFileURL(join(desktopDir, "quick-capture.html")).toString();

let engineProcess = null;
let embeddedNodeClient = null;
let mainWindow = null;
let quickCaptureWindow = null;
let tray = null;
let engineUrl = null;
let engineMode = "local";
let engineConnected = false;
let pendingBadgeCount = 0;
let configStore = null;
let pendingConnectLink = null;
let isQuitting = false;

// Minimal crisp 16x16 PNG data URL for system tray icon (sky-blue KenWise orb)
const TRAY_ICON_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAXUlEQVR4nGNgGAU4gP//Gf4T474xYGFcBhBiAC7NYQ1/yI0g+P+fGMtgBnBhE2BggNFIhBgwGokIA/7/Jz4M/v+f+DD4///EAwYGhtFoZWBg+E+MBSQaR7IB5AAA6m8r2Q0W1V8AAAAASUVORK5CYII=";

function readEnvSetting(key, fallback) {
  if (process.env[key]) return process.env[key];
  const envPath = join(projectRoot, ".env");
  if (!existsSync(envPath)) return fallback;
  const line = readFileSync(envPath, "utf8").split(/\r?\n/).find((l) => new RegExp(`^\\s*${key}\\s*=`).test(l));
  if (!line) return fallback;
  return line.replace(/^\s*[^=]+=\s*/, "").replace(/^['"]|['"]$/g, "").trim() || fallback;
}

function localDataDir() {
  const configured = readEnvSetting("EV_DATA_DIR", "");
  if (configured) return resolve(projectRoot, configured);
  return resolveLocalEngineDataDir({ projectRoot, env: process.env });
}

async function existingLocalEngineUrl() {
  const host = readEnvSetting("EV_HOST", "127.0.0.1");
  const port = Number(readEnvSetting("EV_PORT", "4317")) || 4317;
  const dataDir = localDataDir();
  const tokenPath = join(dataDir, "api-token");
  if (!existsSync(tokenPath)) return null;
  try {
    const res = await fetch(`http://${host}:${port}/api/health`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return null;
    const token = readFileSync(tokenPath, "utf8").trim();
    return `http://${host}:${port}/${token ? `?token=${encodeURIComponent(token)}` : ""}`;
  } catch {
    return null;
  }
}

function envRemoteEngineUrl() {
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

function currentEngineToken() {
  if (!engineUrl) return null;
  try {
    const parsed = new URL(engineUrl);
    return parsed.searchParams.get("token");
  } catch {
    return null;
  }
}

function withTokenUrl(baseUrl, token) {
  const parsed = new URL(baseUrl);
  if (token) parsed.searchParams.set("token", token);
  return parsed.toString();
}

function startLocalEngine() {
  return new Promise((resolveUrl, reject) => {
    let runtime;
    try {
      runtime = resolveNodeRuntime({
        projectRoot,
        electronExecPath: process.execPath,
        env: process.env,
      });
    } catch (error) {
      reject(error);
      return;
    }
    const dataDir = localDataDir();
    const childEnv = {
      ...process.env,
      ...runtime.envPatch,
      EV_DATA_DIR: dataDir,
      KENWISE_USE_XDG: "1",
    };
    if (!runtime.envPatch?.ELECTRON_RUN_AS_NODE) {
      delete childEnv.ELECTRON_RUN_AS_NODE;
    }
    const child = spawn(runtime.command, [engineEntry], {
      cwd: projectRoot,
      env: childEnv,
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
      const match = output.match(/^(?:KenWise|EV):\s+(https?:\/\/\S+)/m);
      if (match && !settled) {
        settled = true;
        clearTimeout(timer);
        resolveUrl(match[1]);
      }
    };

    child.stdout.on("data", onChunk);
    child.stderr.on("data", (chunk) => { output += chunk.toString("utf8"); });
    child.once("error", (error) => {
      engineProcess = null;
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`KenWise engine failed to launch (${runtime.command}): ${error.message}`));
      }
    });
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

function stopSpawnedLocalEngine() {
  if (engineProcess && engineProcess.exitCode === null) {
    engineProcess.kill("SIGTERM");
    engineProcess = null;
  }
}

async function stopEmbeddedNode(reason = "switch") {
  if (!embeddedNodeClient) return;
  const current = embeddedNodeClient;
  embeddedNodeClient = null;
  await current.stop(reason).catch(() => {});
}

async function ensureEmbeddedLocalNode({ remoteOrigin, clientToken, grantedFolders = [] }) {
  await stopEmbeddedNode("restart");
  if (!remoteOrigin || !configStore) return null;

  const cfg = configStore.load();
  let nodeId = cfg.remote.nodeId;
  let nodeToken = configStore.getNodeToken();

  if (!nodeId || !nodeToken) {
    if (!clientToken) return null;
    const response = await fetch(`${remoteOrigin}/api/v1/nodes/pair`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${clientToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        name: `${hostname()} (Desktop)`,
        mode: "personal_sandbox",
        hostname: hostname(),
        platform: platform(),
      }),
      signal: AbortSignal.timeout(8_000),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error ?? `Node pairing failed (HTTP ${response.status})`);
    nodeId = body.node.nodeId;
    nodeToken = body.token;
    configStore.setRemoteNode({ nodeId, token: nodeToken, enabled: true, grantedFolders });
  }

  const client = createNodeClient({
    engineUrl: remoteOrigin,
    token: nodeToken,
    nodeId,
    mode: "personal_sandbox",
    grantedFolders,
    log: (msg) => console.log(`[desktop-node] ${msg}`),
    logError: (msg) => console.error(`[desktop-node] ${msg}`),
  });
  await client.start();
  embeddedNodeClient = client;
  return { nodeId, mode: client.mode };
}

function isEngineOrigin(targetUrl) {
  if (!engineUrl || !targetUrl) return false;
  try {
    return new URL(targetUrl).origin === new URL(engineUrl).origin;
  } catch {
    return false;
  }
}

function isConnectPage(targetUrl) {
  return Boolean(targetUrl && targetUrl.startsWith(connectPageUrl));
}

function isQuickCapturePage(targetUrl) {
  return Boolean(targetUrl && targetUrl.startsWith(quickCapturePageUrl));
}

function isAuthorizedSender(event) {
  const url = event.senderFrame?.url;
  return isEngineOrigin(url) || isConnectPage(url) || isQuickCapturePage(url);
}

function focusMainWindow(surface = null, id = null) {
  if (!mainWindow) {
    if (engineUrl && engineConnected) mainWindow = createWindow(engineUrl);
    else openConnectScreen();
  }
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  if (surface === "approval") {
    mainWindow.webContents.send("kenwise:focus-approval", id ?? "");
  } else if (surface) {
    mainWindow.webContents.send("kenwise:focus-surface", { surface, id });
  }
}

function openConnectScreen({ reason = null, detail = null, mode = null, url = null, code = null } = {}) {
  if (!mainWindow) mainWindow = createWindow(null);
  const target = new URL(connectPageUrl);
  if (reason) target.searchParams.set("reason", reason);
  if (detail) target.searchParams.set("detail", String(detail).slice(0, 300));
  if (mode) target.searchParams.set("mode", mode);
  if (url) target.searchParams.set("url", url);
  if (code) target.searchParams.set("code", code);
  void mainWindow.loadURL(target.toString());
}

function openQuickCaptureWindow() {
  if (quickCaptureWindow && !quickCaptureWindow.isDestroyed()) {
    if (quickCaptureWindow.isVisible()) {
      quickCaptureWindow.focus();
      return;
    }
    const cursor = screen.getCursorScreenPoint();
    const display = screen.getDisplayNearestPoint(cursor);
    const { x, y, width } = display.workArea;
    quickCaptureWindow.setPosition(Math.round(x + (width - 560) / 2), Math.round(y + 110));
    quickCaptureWindow.show();
    quickCaptureWindow.focus();
    return;
  }

  const cursor = screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(cursor);
  const { x, y, width } = display.workArea;

  quickCaptureWindow = new BrowserWindow({
    width: 560,
    height: 118,
    x: Math.round(x + (width - 560) / 2),
    y: Math.round(y + 110),
    frame: false,
    transparent: true,
    resizable: false,
    movable: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    show: false,
    title: "KenWise Quick Capture",
    webPreferences: {
      preload: join(desktopDir, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  quickCaptureWindow.on("blur", () => {
    if (quickCaptureWindow && !quickCaptureWindow.isDestroyed()) {
      quickCaptureWindow.hide();
    }
  });
  quickCaptureWindow.on("closed", () => {
    quickCaptureWindow = null;
  });

  quickCaptureWindow.once("ready-to-show", () => {
    quickCaptureWindow?.show();
    quickCaptureWindow?.focus();
  });
  void quickCaptureWindow.loadURL(quickCapturePageUrl);
}

function updateTray() {
  if (!tray) return;
  const origin = sanitizedEngineOrigin() ?? "Not connected";
  const modeLabel = engineMode === "remote" ? "Remote Engine" : "Local Engine";
  const badgeText = pendingBadgeCount > 0 ? ` (${pendingBadgeCount} pending)` : "";
  try {
    tray.setToolTip(`KenWise — ${modeLabel}${badgeText}`);
    if (process.platform === "darwin") {
      tray.setTitle(pendingBadgeCount > 0 ? `${pendingBadgeCount}` : "");
    }
    const menu = Menu.buildFromTemplate([
      { label: `KenWise · ${modeLabel}`, enabled: false },
      { label: `${engineConnected ? "Connected" : "Offline"}: ${origin}`, enabled: false },
      ...(pendingBadgeCount > 0
        ? [
            {
              label: `Pending Approvals & Cards (${pendingBadgeCount})`,
              click: () => focusMainWindow("approvals"),
            },
          ]
        : []),
      { type: "separator" },
      {
        label: "Quick Capture (Ctrl/Cmd+Shift+K)",
        click: () => openQuickCaptureWindow(),
      },
      {
        label: "Open KenWise",
        click: () => focusMainWindow(),
      },
      {
        label: "Switch / Connect Engine…",
        click: () => {
          focusMainWindow();
          openConnectScreen();
        },
      },
      { type: "separator" },
      {
        label: "Quit KenWise",
        click: () => {
          isQuitting = true;
          app.quit();
        },
      },
    ]);
    tray.setContextMenu(menu);
  } catch {
    // Headless / tray-less environments may reject tray updates.
  }
}

function loadAppIcon() {
  const pngPath = join(desktopDir, "assets", "kenwise.png");
  if (existsSync(pngPath)) {
    const img = nativeImage.createFromPath(pngPath);
    if (!img.isEmpty()) return img;
  }
  return nativeImage.createFromDataURL(TRAY_ICON_DATA_URL);
}

function setupTray() {
  if (tray) return;
  try {
    const icon = loadAppIcon().resize({ width: 22, height: 22 });
    tray = new Tray(icon);
    tray.on("click", () => focusMainWindow());
    updateTray();
  } catch (err) {
    console.warn(`[desktop] System tray unavailable: ${err?.message ?? err}`);
  }
}

function registerGlobalShortcuts() {
  try {
    globalShortcut.register("CommandOrControl+Shift+K", () => {
      openQuickCaptureWindow();
    });
  } catch (err) {
    console.warn(`[desktop] Global shortcut registration skipped: ${err?.message ?? err}`);
  }
}

async function testEngineHealth(rawUrl) {
  const clean = String(rawUrl ?? "").trim().replace(/\/+$/, "");
  let parsed;
  try { parsed = new URL(clean); } catch { return { ok: false, error: "Invalid URL" }; }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: "URL must start with http:// or https://" };
  }
  try {
    const res = await fetch(`${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}/api/health`, {
      signal: AbortSignal.timeout(5_000),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.ok) return { ok: false, error: body.error ?? `HTTP ${res.status}` };
    return { ok: true, version: body.version ?? "0.1.0", place: body.place ?? "unknown", origin: parsed.origin };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

async function connectToLocalEngine() {
  await stopEmbeddedNode("switch-local");
  const target = await existingLocalEngineUrl() ?? await startLocalEngine();
  engineMode = "local";
  engineUrl = target;
  engineConnected = true;
  configStore?.setMode("local");
  buildAppMenu();
  updateTray();
  if (!mainWindow) mainWindow = createWindow(target);
  else void mainWindow.loadURL(target);
  return { mode: engineMode, url: sanitizedEngineOrigin() };
}

async function connectToSavedRemoteEngine() {
  const envRemote = envRemoteEngineUrl();
  if (envRemote) {
    const health = await testEngineHealth(envRemote);
    if (!health.ok) throw new Error(`Remote engine unreachable: ${health.error}`);
    stopSpawnedLocalEngine();
    engineMode = "remote";
    engineUrl = envRemote;
    engineConnected = true;
    buildAppMenu();
    updateTray();
    if (!mainWindow) mainWindow = createWindow(envRemote);
    else void mainWindow.loadURL(envRemote);
    return { mode: engineMode, url: sanitizedEngineOrigin() };
  }

  const cfg = configStore.load();
  const remoteOrigin = cfg.remote.url;
  const token = configStore.getRemoteToken();
  if (!remoteOrigin || !token) {
    throw new Error("No saved remote engine credentials found. Pair with a one-time code.");
  }
  const health = await testEngineHealth(remoteOrigin);
  if (!health.ok) throw new Error(`Cannot reach ${remoteOrigin}: ${health.error}`);

  stopSpawnedLocalEngine();
  engineMode = "remote";
  engineUrl = withTokenUrl(remoteOrigin, token);
  engineConnected = true;

  if (cfg.remote.autoPairNode) {
    try {
      await ensureEmbeddedLocalNode({
        remoteOrigin,
        clientToken: token,
        grantedFolders: cfg.remote.grantedFolders ?? [],
      });
    } catch (error) {
      console.error(`[desktop-node] Auto-pair/start failed: ${error.message}`);
    }
  } else {
    await stopEmbeddedNode("disabled");
  }

  buildAppMenu();
  updateTray();
  if (!mainWindow) mainWindow = createWindow(engineUrl);
  else void mainWindow.loadURL(engineUrl);
  return { mode: engineMode, url: sanitizedEngineOrigin() };
}

async function pairAndConnectRemote({ url, code, connectUri, autoPairNode = true, grantedFolders = [] }) {
  let targetUrl = String(url ?? "").trim();
  let pairCode = String(code ?? "").trim();
  if (connectUri) {
    const parsed = parseConnectUri(connectUri);
    if (!parsed) throw new Error("Invalid kenwise://connect link");
    targetUrl = parsed.url;
    pairCode = parsed.code;
  }
  const cleanUrl = targetUrl.replace(/\/+$/, "");
  const health = await testEngineHealth(cleanUrl);
  if (!health.ok) throw new Error(`Could not reach ${cleanUrl}: ${health.error}`);

  const exchangeRes = await fetch(`${cleanUrl}/api/v1/clients/exchange`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      code: pairCode,
      name: `${hostname()} Desktop`,
      platform: platform(),
    }),
    signal: AbortSignal.timeout(8_000),
  });
  const body = await exchangeRes.json().catch(() => ({}));
  if (!exchangeRes.ok) {
    throw new Error(body.error ?? `Pairing failed (HTTP ${exchangeRes.status})`);
  }

  configStore.clearRemoteNode();
  configStore.setRemoteConnection({
    url: cleanUrl,
    clientId: body.client?.clientId ?? null,
    clientName: body.client?.name ?? null,
    token: body.token,
    autoPairNode: Boolean(autoPairNode),
    grantedFolders: Array.isArray(grantedFolders) ? grantedFolders : [],
  });

  return connectToSavedRemoteEngine();
}

function buildAppMenu() {
  const origin = sanitizedEngineOrigin() ?? "Not connected";
  const modeLabel = engineMode === "remote" ? "Remote Engine" : "Local Engine";
  const template = [
    ...(process.platform === "darwin" ? [{ role: "appMenu" }] : []),
    {
      label: "KenWise",
      submenu: [
        { label: `${modeLabel}: ${origin}`, enabled: false },
        ...(embeddedNodeClient ? [{ label: `Local PC Node: ${embeddedNodeClient.nodeId} (online)`, enabled: false }] : []),
        { type: "separator" },
        {
          label: "Quick Capture",
          accelerator: "CommandOrControl+Shift+K",
          click: () => openQuickCaptureWindow(),
        },
        {
          label: "Switch / Connect Engine…",
          click: () => openConnectScreen(),
        },
        {
          label: "Reconnect",
          accelerator: "CmdOrCtrl+R",
          click: () => {
            if (mainWindow && engineUrl) void mainWindow.loadURL(engineUrl);
            else openConnectScreen();
          },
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
  ipcMain.handle("kenwise:engine-status", async (event) => {
    if (!isAuthorizedSender(event)) return null;
    const bg = await backgroundServiceStatus().catch(() => ({ supported: false, enabled: false, active: false }));
    return {
      mode: engineMode,
      url: sanitizedEngineOrigin(),
      connected: Boolean(engineConnected && engineUrl),
      dataDir: localDataDir(),
      nodeActive: Boolean(embeddedNodeClient),
      nodeId: embeddedNodeClient?.nodeId ?? configStore?.load()?.remote?.nodeId ?? null,
      backgroundService: bg,
    };
  });

  ipcMain.handle("kenwise:desktop-config", (event) => {
    if (!isAuthorizedSender(event)) return null;
    return configStore?.publicView() ?? null;
  });

  ipcMain.handle("kenwise:open-connect", (event, opts = {}) => {
    if (!isAuthorizedSender(event)) return { ok: false };
    openConnectScreen(opts ?? {});
    return { ok: true };
  });

  ipcMain.handle("kenwise:test-engine", async (event, targetUrl) => {
    if (!isAuthorizedSender(event)) return { ok: false, error: "Unauthorized sender" };
    return testEngineHealth(targetUrl);
  });

  ipcMain.handle("kenwise:pair-remote", async (event, payload) => {
    if (!isAuthorizedSender(event)) throw new Error("Unauthorized sender");
    return pairAndConnectRemote(payload ?? {});
  });

  ipcMain.handle("kenwise:switch-local", async (event) => {
    if (!isAuthorizedSender(event)) throw new Error("Unauthorized sender");
    return connectToLocalEngine();
  });

  ipcMain.handle("kenwise:reconnect", async (event) => {
    if (!isAuthorizedSender(event)) throw new Error("Unauthorized sender");
    const cfg = configStore?.load();
    if (envRemoteEngineUrl() || cfg?.mode === "remote") {
      return connectToSavedRemoteEngine();
    }
    return connectToLocalEngine();
  });

  ipcMain.handle("kenwise:toggle-node", async (event, payload = {}) => {
    if (!isAuthorizedSender(event)) throw new Error("Unauthorized sender");
    const enabled = Boolean(payload.enabled);
    const grantedFolders = Array.isArray(payload.grantedFolders) ? payload.grantedFolders : configStore.load().remote.grantedFolders;
    configStore.setRemoteNode({ enabled, grantedFolders });
    if (engineMode === "remote" && enabled) {
      const cfg = configStore.load();
      await ensureEmbeddedLocalNode({
        remoteOrigin: cfg.remote.url,
        clientToken: configStore.getRemoteToken(),
        grantedFolders,
      });
    } else {
      await stopEmbeddedNode("disabled");
    }
    buildAppMenu();
    updateTray();
    return { nodeActive: Boolean(embeddedNodeClient), nodeId: embeddedNodeClient?.nodeId ?? null };
  });

  ipcMain.handle("kenwise:toggle-background-service", async (event, enabled) => {
    if (!isAuthorizedSender(event)) throw new Error("Unauthorized sender");
    const want = Boolean(enabled);
    const port = Number(readEnvSetting("EV_PORT", "4317")) || 4317;
    const status = await setBackgroundServiceEnabled(want, {
      electronExecPath: process.execPath,
      engineEntry,
      dataDir: localDataDir(),
      projectRoot,
      port,
    });
    configStore.setBackgroundService(Boolean(status.enabled));
    return status;
  });

  ipcMain.handle("kenwise:set-badge-count", (event, count) => {
    if (!isAuthorizedSender(event)) return;
    pendingBadgeCount = Math.max(0, Math.floor(Number(count) || 0));
    try { app.setBadgeCount?.(pendingBadgeCount); } catch {}
    updateTray();
  });

  ipcMain.handle("kenwise:open-quick-capture", (event) => {
    if (!isAuthorizedSender(event)) return;
    openQuickCaptureWindow();
  });

  ipcMain.handle("kenwise:close-quick-capture", (event) => {
    if (!isAuthorizedSender(event)) return;
    if (quickCaptureWindow && !quickCaptureWindow.isDestroyed()) {
      quickCaptureWindow.hide();
    }
  });

  ipcMain.handle("kenwise:submit-quick-capture", async (event, payload) => {
    if (!isAuthorizedSender(event)) return { ok: false, error: "Unauthorized sender" };
    const text = String(payload?.text ?? "").trim();
    const conversationId = String(payload?.conversationId ?? "default").trim() || "default";
    if (!text) return { ok: false, error: "Empty message" };

    // Forward to renderer if mounted on engine origin; otherwise POST directly to Engine
    if (mainWindow && !mainWindow.isDestroyed() && isEngineOrigin(mainWindow.webContents.getURL())) {
      mainWindow.webContents.send("kenwise:quick-capture-submit", { text, conversationId });
      return { ok: true, via: "renderer" };
    }
    const origin = sanitizedEngineOrigin();
    const token = currentEngineToken();
    if (!origin) return { ok: false, error: "Engine not connected" };
    const res = await fetch(`${origin}/api/assistant/messages`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ conversationId, clientMessageId: randomUUID(), text }),
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      return { ok: false, error: body.error ?? `HTTP ${res.status}` };
    }
    return { ok: true, via: "direct" };
  });

  ipcMain.handle("kenwise:notify-approval", (event, payload) => {
    if (!isEngineOrigin(event.senderFrame?.url)) return { shown: false };
    if (!Notification.isSupported()) return { shown: false };
    const approvalId = String(payload?.approvalId ?? "").slice(0, 128);
    const title = String(payload?.title ?? "Approval needed").trim().slice(0, 120) || "Approval needed";
    const body = String(payload?.summary ?? "Review this Tier 1 action in KenWise.").trim().slice(0, 300);
    const notification = new Notification({ title: `KenWise: ${title}`, body });
    notification.on("click", () => focusMainWindow("approval", approvalId));
    notification.show();
    return { shown: true };
  });

  ipcMain.handle("kenwise:notify-event", (event, payload) => {
    if (!isEngineOrigin(event.senderFrame?.url)) return { shown: false };
    if (!Notification.isSupported()) return { shown: false };
    // Only notify for proactive briefs / completed tasks when window is unfocused or hidden
    if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused() && mainWindow.isVisible()) {
      return { shown: false, reason: "focused" };
    }
    const kind = String(payload?.kind ?? "info");
    const id = String(payload?.id ?? "").slice(0, 128);
    const title = String(payload?.title ?? "KenWise update").trim().slice(0, 120) || "KenWise update";
    const body = String(payload?.body ?? "").trim().slice(0, 300);
    const notification = new Notification({ title: `KenWise: ${title}`, body });
    notification.on("click", () => {
      if (kind === "proactive_card") focusMainWindow("approvals", id);
      else if (kind === "task_completed") focusMainWindow("workforce", id);
      else focusMainWindow();
    });
    notification.show();
    return { shown: true };
  });
}

function createWindow(url) {
  const icon = loadAppIcon();
  const win = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 820,
    minHeight: 560,
    title: "KenWise",
    icon,
    backgroundColor: "#0b0d12",
    autoHideMenuBar: process.platform !== "darwin",
    webPreferences: {
      preload: join(desktopDir, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  win.webContents.setWindowOpenHandler(({ url: target }) => {
    if (!isEngineOrigin(target) && !isConnectPage(target)) void shell.openExternal(target);
    return { action: "deny" };
  });

  win.webContents.on("will-navigate", (event, target) => {
    if (!isEngineOrigin(target) && !isConnectPage(target)) {
      event.preventDefault();
      void shell.openExternal(target);
    }
  });

  win.webContents.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3 || isConnectPage(validatedURL)) return;
    engineConnected = false;
    updateTray();
    openConnectScreen({
      reason: "offline",
      mode: engineMode,
      detail: `Could not reach ${sanitizedEngineOrigin() ?? "KenWise Engine"} (${errorDescription || `code ${errorCode}`}).`,
    });
  });

  win.on("closed", () => { mainWindow = null; });
  if (url) void win.loadURL(url);
  return win;
}

function handleIncomingDeepLink(rawArg) {
  const link = parseConnectUri(rawArg);
  if (!link) return false;
  pendingConnectLink = link;
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    openConnectScreen({ mode: "remote", url: link.url, code: link.code });
    mainWindow.webContents.send("kenwise:connect-link", link);
  }
  return true;
}

for (const arg of process.argv.slice(1)) {
  if (arg.startsWith("kenwise://")) {
    pendingConnectLink = parseConnectUri(arg);
    break;
  }
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", (_event, argv) => {
    for (const arg of argv) {
      if (handleIncomingDeepLink(arg)) return;
    }
    focusMainWindow();
  });

  app.on("open-url", (event, url) => {
    event.preventDefault();
    handleIncomingDeepLink(url);
  });

  app.whenReady().then(async () => {
    try { app.setAsDefaultProtocolClient("kenwise"); } catch {}
    configStore = createDesktopConfigStore({ safeStorage });
    registerIpc();
    buildAppMenu();
    setupTray();
    registerGlobalShortcuts();

    if (pendingConnectLink) {
      openConnectScreen({ mode: "remote", url: pendingConnectLink.url, code: pendingConnectLink.code });
      return;
    }

    try {
      const cfg = configStore.load();
      if (envRemoteEngineUrl() || cfg.mode === "remote") {
        await connectToSavedRemoteEngine();
      } else {
        await connectToLocalEngine();
      }
    } catch (error) {
      console.error(error?.message ?? error);
      engineConnected = false;
      updateTray();
      openConnectScreen({
        reason: "offline",
        mode: envRemoteEngineUrl() || configStore.load().mode === "remote" ? "remote" : "local",
        detail: error?.message ?? "KenWise Engine failed to start or connect.",
      });
    }
  });

  app.on("activate", () => {
    focusMainWindow();
  });

  app.on("will-quit", () => {
    try { globalShortcut.unregisterAll(); } catch {}
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });

  app.on("before-quit", (event) => {
    stopSpawnedLocalEngine();
    if (quickCaptureWindow && !quickCaptureWindow.isDestroyed()) {
      quickCaptureWindow.destroy();
    }
    if (embeddedNodeClient && !isQuitting) {
      isQuitting = true;
      event.preventDefault();
      void stopEmbeddedNode("app-quit").finally(() => app.quit());
    }
  });
}
