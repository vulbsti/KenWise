import { app, BrowserWindow, shell } from "electron";
import { spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const desktopDir = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(desktopDir, "../..");
const engineEntry = join(projectRoot, "apps", "engine", "server.mjs");

let engineProcess = null;
let mainWindow = null;
let engineUrl = null;

function remoteEngineUrl() {
  const raw = process.env.KENWISE_ENGINE_URL?.trim();
  if (!raw) return null;
  const parsed = new URL(raw);
  const token = process.env.KENWISE_ENGINE_TOKEN?.trim();
  if (token && !parsed.searchParams.has("token")) parsed.searchParams.set("token", token);
  return parsed.toString();
}

function startLocalEngine() {
  return new Promise((resolveUrl, reject) => {
    const child = spawn(process.execPath, [engineEntry], {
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
  if (!engineUrl) return false;
  try {
    return new URL(targetUrl).origin === new URL(engineUrl).origin;
  } catch {
    return false;
  }
}

function createWindow(url) {
  const win = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 760,
    minHeight: 540,
    title: "KenWise",
    backgroundColor: "#0e1014",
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
    engineUrl = remoteEngineUrl() ?? await startLocalEngine();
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
