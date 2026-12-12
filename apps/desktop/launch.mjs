#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const desktopDir = dirname(fileURLToPath(import.meta.url));
const electronBin = join(desktopDir, "node_modules", ".bin", process.platform === "win32" ? "electron.cmd" : "electron");

if (!existsSync(electronBin)) {
  console.error("Electron is not installed yet. Run: npm --prefix apps/desktop install");
  process.exit(1);
}

function needsLinuxNoSandbox() {
  if (process.platform !== "linux") return false;
  if (process.env.KENWISE_ELECTRON_SANDBOX === "1") return false;
  const sandboxHelper = join(desktopDir, "node_modules", "electron", "dist", "chrome-sandbox");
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
const child = spawn(electronBin, args, { stdio: "inherit", env });
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    try { child.kill(signal); } catch {}
  });
}
child.on("exit", (code, signal) => {
  if (signal) process.exit(128 + (signal === "SIGINT" ? 2 : signal === "SIGTERM" ? 15 : 1));
  process.exit(code ?? 0);
});
