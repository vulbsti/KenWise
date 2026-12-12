import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const PROBE_TIMEOUT_MS = 3_000;

export const BUILTIN_HARNESSES = Object.freeze([
  {
    id: "claude",
    name: "Claude Code",
    binary: "claude",
    versionArgs: ["--version"],
    authFiles: [".claude/.credentials.json", ".claude.json"],
    supportsBrainFallback: true,
  },
  {
    id: "codex",
    name: "OpenAI Codex CLI",
    binary: "codex",
    versionArgs: ["--version"],
    authFiles: [".codex/auth.json"],
    supportsBrainFallback: true,
  },
  {
    id: "gemini",
    name: "Gemini CLI",
    binary: "gemini",
    versionArgs: ["--version"],
    authFiles: [".gemini/oauth_creds.json", ".gemini/settings.json"],
    supportsBrainFallback: false,
  },
]);

function augmentedPathEnv(env, home) {
  const existing = String(env.PATH ?? "").split(":").filter(Boolean);
  const extras = [join(home, ".local", "bin"), join(home, ".npm-global", "bin"), "/usr/local/bin"];
  const merged = [...new Set([...existing, ...extras])];
  return { ...env, PATH: merged.join(":") };
}

function execProbe(binary, args, env) {
  return new Promise((resolve) => {
    execFile(binary, args, { env, timeout: PROBE_TIMEOUT_MS, maxBuffer: 64 * 1024 }, (error, stdout, stderr) => {
      if (error) return resolve({ available: false, version: null });
      const line = `${stdout ?? ""}\n${stderr ?? ""}`.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? "";
      resolve({ available: true, version: line.slice(0, 120) || "installed" });
    });
  });
}

function detectAuthHint(authFiles, home) {
  for (const rel of authFiles) {
    if (existsSync(join(home, rel))) return "Signed in locally";
  }
  return null;
}

const DEFAULT_SETTINGS = Object.freeze({
  enabled: {},
  preferredWorker: "auto",
  brainFallback: null,
});

function sanitizeSettings(raw) {
  const value = raw && typeof raw === "object" ? raw : {};
  const enabled = {};
  if (value.enabled && typeof value.enabled === "object") {
    for (const [k, v] of Object.entries(value.enabled)) {
      if (/^[a-z0-9_-]{1,32}$/.test(k)) enabled[k] = Boolean(v);
    }
  }
  const preferredWorker = typeof value.preferredWorker === "string" && /^[a-z0-9_-]{1,32}$/.test(value.preferredWorker)
    ? value.preferredWorker
    : "auto";
  const brainFallback = typeof value.brainFallback === "string" && ["claude", "codex"].includes(value.brainFallback)
    ? value.brainFallback
    : null;
  return { enabled, preferredWorker, brainFallback };
}

export class HarnessRegistry {
  constructor({ store = null, env = process.env, home = homedir(), definitions = BUILTIN_HARNESSES, probe = execProbe } = {}) {
    this.store = store;
    this.env = env;
    this.home = home;
    this.definitions = definitions;
    this.probe = probe;
    this.detected = new Map();
    this.scannedAt = null;
    this._settings = sanitizeSettings(store?.setting("harnesses"));
    this.scanned = this.scan();
  }

  async scan() {
    const probeEnv = augmentedPathEnv(this.env, this.home);
    await Promise.all(this.definitions.map(async (def) => {
      const override = this.env[`KENWISE_HARNESS_${def.id.toUpperCase()}_BIN`];
      const binary = override || def.binary;
      const result = await this.probe(binary, def.versionArgs ?? ["--version"], probeEnv);
      this.detected.set(def.id, {
        id: def.id,
        name: def.name,
        binary,
        available: Boolean(result.available),
        version: result.version ?? undefined,
        authHint: result.available ? detectAuthHint(def.authFiles ?? [], this.home) : null,
        supportsBrainFallback: Boolean(def.supportsBrainFallback),
      });
    }));
    this.scannedAt = new Date().toISOString();
    return this.list();
  }

  settings() {
    if (this.store) this._settings = sanitizeSettings(this.store.setting("harnesses"));
    return {
      enabled: { ...this._settings.enabled },
      preferredWorker: this._settings.preferredWorker,
      brainFallback: this._settings.brainFallback,
    };
  }

  update(patch = {}) {
    const current = this.settings();
    if (patch.enabled && typeof patch.enabled === "object") {
      for (const [id, val] of Object.entries(patch.enabled)) {
        if (this.definitions.some((d) => d.id === id)) current.enabled[id] = Boolean(val);
      }
    }
    if (typeof patch.preferredWorker === "string") {
      const allowed = new Set(["auto", "openclaw", ...this.definitions.map((d) => d.id)]);
      if (!allowed.has(patch.preferredWorker)) {
        throw Object.assign(new Error(`preferredWorker must be one of ${[...allowed].join(", ")}`), { statusCode: 400, code: "INVALID_HARNESS" });
      }
      current.preferredWorker = patch.preferredWorker;
    }
    if (patch.brainFallback !== undefined) {
      if (patch.brainFallback !== null && !["claude", "codex"].includes(patch.brainFallback)) {
        throw Object.assign(new Error("brainFallback must be null, 'claude', or 'codex'"), { statusCode: 400, code: "INVALID_HARNESS" });
      }
      current.brainFallback = patch.brainFallback;
    }
    this._settings = current;
    this.store?.saveSetting("harnesses", current);
    return this.view();
  }

  list() {
    const cfg = this.settings();
    return this.definitions.map((def) => {
      const found = this.detected.get(def.id) ?? {
        id: def.id,
        name: def.name,
        binary: def.binary,
        available: false,
        version: undefined,
        authHint: null,
        supportsBrainFallback: Boolean(def.supportsBrainFallback),
      };
      const enabled = Boolean(cfg.enabled[def.id]);
      return {
        id: found.id,
        name: found.name,
        binary: found.binary,
        available: found.available,
        ...(found.version ? { version: found.version } : {}),
        enabled,
        preferredForWorkers: cfg.preferredWorker === found.id,
        brainFallback: cfg.brainFallback === found.id,
        ...(found.authHint ? { authHint: found.authHint } : {}),
        supportsBrainFallback: found.supportsBrainFallback,
      };
    });
  }

  view() {
    const cfg = this.settings();
    return {
      harnesses: this.list(),
      preferredWorker: cfg.preferredWorker,
      brainFallback: cfg.brainFallback,
      scannedAt: this.scannedAt,
    };
  }

  /**
   * Selects a CLI harness for a worker task if explicitly preferred/requested
   * or enabled as fallback. Returns null to use OpenClaw (the default).
   */
  selectForWork(task, { containerAvailable = true } = {}) {
    const requested = task?.input?.metadata?.runner ?? null;
    if (requested === "openclaw") return null;
    const all = this.list();
    if (requested) {
      const match = all.find((h) => h.id === requested && h.available && h.enabled);
      if (match) return match;
    }
    const cfg = this.settings();
    if (cfg.preferredWorker === "openclaw") return null;
    if (cfg.preferredWorker !== "auto") {
      const preferred = all.find((h) => h.id === cfg.preferredWorker && h.available && h.enabled);
      if (preferred) return preferred;
    }
    // In auto mode, keep OpenClaw as default when container runtime is available;
    // fall back seamlessly to an enabled local CLI harness if no container runtime is available.
    if (!containerAvailable) {
      return all.find((h) => h.available && h.enabled) ?? null;
    }
    return null;
  }

  selectBrainFallback() {
    const envPick = String(this.env.EV_BRAIN_HARNESS ?? "").trim().toLowerCase();
    const all = this.list();
    if (envPick) {
      return all.find((h) => h.id === envPick && h.available && h.supportsBrainFallback) ?? null;
    }
    const cfg = this.settings();
    if (!cfg.brainFallback) return null;
    return all.find((h) => h.id === cfg.brainFallback && h.available && h.enabled && h.supportsBrainFallback) ?? null;
  }
}
