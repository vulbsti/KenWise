import { execFile } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { resolveNodeRuntime } from "../../engine/lib/runtime-resolver.mjs";

const SERVICE_NAME = "kenwise-engine.service";

function runSystemctl(args) {
  return new Promise((resolve) => {
    execFile("systemctl", ["--user", ...args], { timeout: 8_000 }, (error, stdout, stderr) => {
      resolve({
        ok: !error,
        stdout: String(stdout ?? "").trim(),
        stderr: String(stderr ?? "").trim(),
      });
    });
  });
}

export function unitFilePath(home = homedir()) {
  return join(home, ".config", "systemd", "user", SERVICE_NAME);
}

function quoteUnitArg(value) {
  const str = String(value ?? "");
  return /\s/.test(str) ? `"${str.replaceAll('"', '\\"')}"` : str;
}

export function resolveBackgroundServiceRuntime({
  nodeBin = null,
  projectRoot = null,
  electronExecPath = null,
  env = process.env,
  probe,
  existsSyncImpl,
  execPath,
  isElectronProcess,
} = {}) {
  if (nodeBin && nodeBin !== "node") {
    return { command: nodeBin, envPatch: {} };
  }
  return resolveNodeRuntime({
    projectRoot,
    electronExecPath,
    env,
    ...(probe ? { probe } : {}),
    ...(existsSyncImpl ? { existsSyncImpl } : {}),
    ...(execPath !== undefined ? { execPath } : {}),
    ...(isElectronProcess !== undefined ? { isElectronProcess } : {}),
  });
}

export function renderUserUnit({
  nodeBin = null,
  envPatch = {},
  engineEntry,
  dataDir,
  projectRoot,
  port = 4317,
  electronExecPath = null,
  env = process.env,
  probe,
  existsSyncImpl,
  execPath,
  isElectronProcess,
}) {
  const runtime = resolveBackgroundServiceRuntime({
    nodeBin,
    projectRoot,
    electronExecPath,
    env,
    probe,
    existsSyncImpl,
    execPath,
    isElectronProcess,
  });
  const mergedEnvPatch = { ...(runtime.envPatch ?? {}), ...(envPatch ?? {}) };
  const extraEnvLines = Object.entries(mergedEnvPatch)
    .filter(([, value]) => value !== undefined && value !== null && value !== "")
    .map(([key, value]) => `Environment=${key}=${value}`)
    .join("\n");
  return `[Unit]
Description=KenWise Personal Chief-of-Staff Engine
After=network-online.target

[Service]
Type=simple
WorkingDirectory=${projectRoot}
Environment=EV_HOST=127.0.0.1
Environment=EV_PORT=${port}
Environment=EV_DATA_DIR=${dataDir}
Environment=KENWISE_USE_XDG=1
${extraEnvLines ? `${extraEnvLines}\n` : ""}ExecStart=${quoteUnitArg(runtime.command)} ${quoteUnitArg(engineEntry)}
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
`;
}

export async function backgroundServiceStatus({ home = homedir() } = {}) {
  if (process.platform !== "linux") {
    return { supported: false, enabled: false, active: false, reason: "User background service toggle is currently implemented for Linux systemd." };
  }
  const unitPath = unitFilePath(home);
  const probe = await runSystemctl(["is-enabled", SERVICE_NAME]);
  if (!probe.ok && /Failed to connect to bus|System has not been booted with systemd|No such file/i.test(probe.stderr)) {
    return { supported: false, enabled: existsSync(unitPath), active: false, unitPath, reason: probe.stderr || "systemd --user is not available in this session" };
  }
  const active = await runSystemctl(["is-active", SERVICE_NAME]);
  return {
    supported: true,
    enabled: probe.ok && probe.stdout === "enabled",
    active: active.ok && active.stdout === "active",
    unitPath,
  };
}

export async function setBackgroundServiceEnabled(
  enabled,
  { nodeBin = null, envPatch = {}, engineEntry, dataDir, projectRoot, port = 4317, home = homedir(), electronExecPath = null, env = process.env, probe } = {}
) {
  if (process.platform !== "linux") {
    throw new Error("Background systemd service is only supported on Linux.");
  }
  const unitPath = unitFilePath(home);
  if (enabled) {
    mkdirSync(dirname(unitPath), { recursive: true, mode: 0o700 });
    writeFileSync(
      unitPath,
      renderUserUnit({ nodeBin, envPatch, engineEntry, dataDir, projectRoot, port, electronExecPath, env, probe }),
      { mode: 0o600 }
    );
    const reload = await runSystemctl(["daemon-reload"]);
    if (!reload.ok) throw new Error(reload.stderr || "systemctl --user daemon-reload failed");
    const start = await runSystemctl(["enable", "--now", SERVICE_NAME]);
    if (!start.ok) throw new Error(start.stderr || "systemctl --user enable --now failed");
  } else {
    await runSystemctl(["disable", "--now", SERVICE_NAME]);
    if (existsSync(unitPath)) rmSync(unitPath, { force: true });
    await runSystemctl(["daemon-reload"]);
  }
  return backgroundServiceStatus({ home });
}
