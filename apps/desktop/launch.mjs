#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const desktopDir = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(desktopDir, "../..");
const electronCliBin = join(desktopDir, "node_modules", ".bin", process.platform === "win32" ? "electron.cmd" : "electron");
const electronDistBinary =
  process.platform === "darwin"
    ? join(desktopDir, "node_modules", "electron", "dist", "Electron.app", "Contents", "MacOS", "Electron")
    : process.platform === "win32"
      ? join(desktopDir, "node_modules", "electron", "dist", "electron.exe")
      : join(desktopDir, "node_modules", "electron", "dist", "electron");
const bundledElectronBin = join(projectRoot, "electron", "electron");

let launchBin = null;
let sandboxHelper = join(desktopDir, "node_modules", "electron", "dist", "chrome-sandbox");

if (existsSync(electronCliBin) && existsSync(electronDistBinary)) {
  launchBin = electronCliBin;
} else if (existsSync(bundledElectronBin)) {
  launchBin = bundledElectronBin;
  sandboxHelper = join(projectRoot, "electron", "chrome-sandbox");
} else if (existsSync(join(desktopDir, "node_modules", "electron", "install.js"))) {
  console.error("Electron package is installed, but its runtime binary was not downloaded (npm may have skipped postinstall scripts).");
  console.error("Run: env -u ELECTRON_SKIP_BINARY_DOWNLOAD node apps/desktop/node_modules/electron/install.js");
  process.exit(1);
} else {
  console.error("Electron is not installed yet. Run:");
  console.error("  npm --prefix apps/desktop install");
  console.error("  env -u ELECTRON_SKIP_BINARY_DOWNLOAD node apps/desktop/node_modules/electron/install.js");
  process.exit(1);
}

const rendererIndex = join(desktopDir, "renderer-dist", "index.html");
const viteBin = join(desktopDir, "node_modules", ".bin", process.platform === "win32" ? "vite.cmd" : "vite");
if (!existsSync(rendererIndex) && existsSync(viteBin)) {
  console.log("Building KenWise desktop UI...");
  const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
  const build = spawnSync(npmCmd, ["run", "build"], { cwd: desktopDir, stdio: "inherit" });
  if (build.status !== 0) {
    process.exit(build.status ?? 1);
  }
}

function needsLinuxNoSandbox() {
  if (process.platform !== "linux") return false;
  if (process.env.KENWISE_ELECTRON_SANDBOX === "1") return false;
  let suidOk = false;
  try {
    const st = statSync(sandboxHelper);
    suidOk = st.uid === 0 && (st.mode & 0o4000) !== 0;
  } catch {}
  if (suidOk) return false;
  try {
    const apparmor = readFileSync("/proc/sys/kernel/apparmor_restrict_unprivileged_userns", "utf8").trim();
    if (apparmor === "1") return true;
  } catch {}
  try {
    const unpriv = readFileSync("/proc/sys/kernel/unprivileged_userns_clone", "utf8").trim();
    if (unpriv === "0") return true;
  } catch {}
  return !suidOk;
}

const extra = process.argv.slice(2);
const args = [desktopDir, ...(needsLinuxNoSandbox() && !extra.includes("--no-sandbox") ? ["--no-sandbox"] : []), ...extra];
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(launchBin, args, { stdio: "inherit", env });
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    try { child.kill(signal); } catch {}
  });
}
child.on("exit", (code, signal) => {
  if (signal) process.exit(128 + (signal === "SIGINT" ? 2 : signal === "SIGTERM" ? 15 : 1));
  process.exit(code ?? 0);
});
