import { execFileSync } from "node:child_process";
import { accessSync, constants as fsConstants, existsSync } from "node:fs";
import { join } from "node:path";

export const MIN_NODE_VERSION = Object.freeze([22, 16, 0]);

const PROBE_SCRIPT =
  'let sqlite=false;try{const m=require("node:sqlite");sqlite=typeof m.DatabaseSync==="function";}catch{}process.stdout.write(JSON.stringify({version:process.versions.node||"",sqlite}));';

export function parseNodeVersion(raw) {
  const match = String(raw ?? "").trim().match(/^v?(\d+)\.(\d+)\.(\d+)/);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  };
}

export function meetsMinimumNodeVersion(raw, min = MIN_NODE_VERSION) {
  const parsed = parseNodeVersion(raw);
  if (!parsed) return false;
  if (parsed.major !== min[0]) return parsed.major > min[0];
  if (parsed.minor !== min[1]) return parsed.minor > min[1];
  return parsed.patch >= min[2];
}

function isExecutableFile(filePath, platform = process.platform) {
  if (!filePath || !existsSync(filePath)) return false;
  if (platform === "win32") return true;
  try {
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function looksLikeElectron(binPath) {
  if (!binPath) return false;
  return /(^|[\\/])electron(\.exe)?$/i.test(binPath) || binPath.includes("Electron.app");
}

function validateProbeResult(rawResult) {
  if (!rawResult || typeof rawResult !== "object") {
    return { ok: false, version: null, hasSqlite: false, reason: "probe returned no result" };
  }
  const version = rawResult.version ? String(rawResult.version) : null;
  const hasSqlite = Boolean(rawResult.hasSqlite ?? rawResult.sqlite);
  if (rawResult.ok === false) {
    return { ok: false, version, hasSqlite, reason: rawResult.reason || "probe failed" };
  }
  if (!meetsMinimumNodeVersion(version)) {
    const minStr = MIN_NODE_VERSION.join(".");
    return {
      ok: false,
      version,
      hasSqlite,
      reason: version
        ? `Node ${version} is older than required >= ${minStr}${hasSqlite ? "" : " and lacks node:sqlite"}`
        : "could not determine Node.js version",
    };
  }
  if (!hasSqlite) {
    return {
      ok: false,
      version,
      hasSqlite: false,
      reason: `Node ${version} lacks built-in node:sqlite`,
    };
  }
  return { ok: true, version, hasSqlite: true, reason: null };
}

export function probeNodeBinary(
  binPath,
  extraEnv = {},
  { execFileSyncImpl = execFileSync, platform = process.platform, timeout = 5_000 } = {}
) {
  if (!binPath || typeof binPath !== "string") {
    return { ok: false, version: null, hasSqlite: false, reason: "empty binary path" };
  }
  const hasPathSep = binPath.includes("/") || binPath.includes("\\");
  if (hasPathSep && execFileSyncImpl === execFileSync && !isExecutableFile(binPath, platform)) {
    return { ok: false, version: null, hasSqlite: false, reason: "binary not found or not executable" };
  }
  const env = { ...process.env, ...extraEnv };
  if (!extraEnv || !Object.prototype.hasOwnProperty.call(extraEnv, "ELECTRON_RUN_AS_NODE")) {
    delete env.ELECTRON_RUN_AS_NODE;
  }
  try {
    const stdout = execFileSyncImpl(binPath, ["-e", PROBE_SCRIPT], {
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout,
    });
    const parsed = JSON.parse(String(stdout ?? "").trim());
    return validateProbeResult({ ok: true, version: parsed.version, hasSqlite: parsed.sqlite });
  } catch (error) {
    return {
      ok: false,
      version: null,
      hasSqlite: false,
      reason: error?.code === "ENOENT" ? "binary not found" : (error?.message || "probe execution failed"),
    };
  }
}

export function resolveNodeRuntime({
  projectRoot = null,
  electronExecPath = null,
  env = process.env,
  probe = probeNodeBinary,
  existsSyncImpl = null,
  execPath = process.execPath,
  isElectronProcess = Boolean(process.versions?.electron),
  platform = process.platform,
} = {}) {
  const pathExists = existsSyncImpl ?? ((p) => isExecutableFile(p, platform));
  const candidates = [];
  const seen = new Set();

  const pushCandidate = (command, envPatch, source) => {
    if (!command) return;
    const key = `${command}\0${envPatch.ELECTRON_RUN_AS_NODE ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ command, envPatch, source });
  };

  // 1. Explicit KENWISE_NODE_BIN override
  const explicitBin = String(env?.KENWISE_NODE_BIN ?? "").trim();
  if (explicitBin) {
    pushCandidate(explicitBin, {}, "env");
  }

  // 2. Bundled runtime/node (or runtime/node.exe on win32)
  if (projectRoot) {
    const bundledNode = join(projectRoot, "runtime", platform === "win32" ? "node.exe" : "node");
    if (pathExists(bundledNode)) {
      pushCandidate(bundledNode, {}, "bundled-node");
    }
  }

  // 3. Bundled Electron binary launched with ELECTRON_RUN_AS_NODE=1
  const electronCandidates = [];
  if (electronExecPath) electronCandidates.push({ path: electronExecPath, explicit: true });
  else if (isElectronProcess && execPath) electronCandidates.push({ path: execPath, explicit: true });
  if (projectRoot) {
    electronCandidates.push({
      path: join(projectRoot, "electron", platform === "win32" ? "electron.exe" : "electron"),
      explicit: false,
    });
    if (platform === "darwin") {
      electronCandidates.push({
        path: join(projectRoot, "electron", "Electron.app", "Contents", "MacOS", "Electron"),
        explicit: false,
      });
    }
    const devElectron =
      platform === "darwin"
        ? join(projectRoot, "apps", "desktop", "node_modules", "electron", "dist", "Electron.app", "Contents", "MacOS", "Electron")
        : platform === "win32"
          ? join(projectRoot, "apps", "desktop", "node_modules", "electron", "dist", "electron.exe")
          : join(projectRoot, "apps", "desktop", "node_modules", "electron", "dist", "electron");
    electronCandidates.push({ path: devElectron, explicit: false });
  }
  for (const item of electronCandidates) {
    if (item.explicit || pathExists(item.path)) {
      pushCandidate(item.path, { ELECTRON_RUN_AS_NODE: "1" }, "bundled-electron");
    }
  }

  // 4. Current process.execPath (only when running under standalone Node, not Electron)
  if (execPath && !isElectronProcess && !looksLikeElectron(execPath)) {
    pushCandidate(execPath, {}, "current-process");
  }

  // 5. System `node` on PATH
  pushCandidate(platform === "win32" ? "node.exe" : "node", {}, "system-path");

  const attempts = [];
  for (const candidate of candidates) {
    const res = validateProbeResult(probe(candidate.command, candidate.envPatch));
    if (res.ok) {
      return {
        command: candidate.command,
        envPatch: { ...candidate.envPatch },
        version: res.version,
        source: candidate.source,
      };
    }
    attempts.push(`${candidate.source}(${candidate.command}): ${res.reason}`);
  }

  const minStr = MIN_NODE_VERSION.join(".");
  const error = new Error(
    `No compatible Node.js runtime (>= ${minStr} with node:sqlite) found. Tried: ${attempts.join("; ")}`
  );
  error.code = "NODE_RUNTIME_UNSUPPORTED";
  error.attempts = attempts;
  throw error;
}
