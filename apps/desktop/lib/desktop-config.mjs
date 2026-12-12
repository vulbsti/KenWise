import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export function xdgConfigDir(env = process.env, home = homedir()) {
  if (env.KENWISE_DESKTOP_CONFIG_DIR) return resolve(env.KENWISE_DESKTOP_CONFIG_DIR);
  const base = env.XDG_CONFIG_HOME || (process.platform === "darwin" ? join(home, "Library", "Application Support") : join(home, ".config"));
  return join(base, "kenwise");
}

export function xdgDataDir(env = process.env, home = homedir()) {
  if (env.EV_DATA_DIR) return resolve(env.EV_DATA_DIR);
  const base = env.XDG_DATA_HOME || (process.platform === "darwin" ? join(home, "Library", "Application Support") : join(home, ".local", "share"));
  return join(base, "kenwise");
}

export function resolveLocalEngineDataDir({ projectRoot, env = process.env, home = homedir() }) {
  if (env.EV_DATA_DIR) return resolve(projectRoot, env.EV_DATA_DIR);
  const packaged = env.KENWISE_USE_XDG === "1" || /^\/(?:opt|usr)\//.test(projectRoot);
  if (packaged) return xdgDataDir(env, home);
  return xdgDataDir(env, home);
}

export function parseConnectUri(raw) {
  const input = String(raw ?? "").trim();
  if (!input) return null;
  let parsed;
  try { parsed = new URL(input); } catch { return null; }
  if (parsed.protocol !== "kenwise:" || parsed.hostname !== "connect") return null;
  const serverUrl = parsed.searchParams.get("url")?.trim() ?? "";
  const code = parsed.searchParams.get("code")?.trim() ?? "";
  if (!serverUrl || !code) return null;
  let normalizedUrl;
  try {
    const u = new URL(serverUrl);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    normalizedUrl = u.origin + u.pathname.replace(/\/+$/, "");
  } catch {
    return null;
  }
  return { url: normalizedUrl, code };
}

export function defaultDesktopConfig() {
  return {
    version: 1,
    mode: "local",
    remote: {
      url: null,
      clientId: null,
      clientName: null,
      tokenEnc: null,
      tokenStorage: null,
      autoPairNode: true,
      nodeId: null,
      nodeTokenEnc: null,
      nodeTokenStorage: null,
      grantedFolders: [],
    },
    local: {
      keepRunningInBackground: false,
    },
  };
}

export function createDesktopConfigStore({ configPath = join(xdgConfigDir(), "desktop.json"), safeStorage = null } = {}) {
  function encryptSecret(plain) {
    if (!plain) return { enc: null, storage: null };
    if (safeStorage?.isEncryptionAvailable?.()) {
      const buf = safeStorage.encryptString(String(plain));
      return { enc: buf.toString("base64"), storage: "safeStorage" };
    }
    // Fallback when OS keyring is unavailable (e.g. headless Linux CI):
    // still stored only in 0o600 private config file, clearly tagged as file-private.
    return { enc: Buffer.from(String(plain), "utf8").toString("base64"), storage: "private-file" };
  }

  function decryptSecret(enc, storage) {
    if (!enc) return null;
    try {
      const buf = Buffer.from(String(enc), "base64");
      if (storage === "safeStorage") {
        if (!safeStorage?.isEncryptionAvailable?.()) return null;
        return safeStorage.decryptString(buf);
      }
      return buf.toString("utf8");
    } catch {
      return null;
    }
  }

  function load() {
    const base = defaultDesktopConfig();
    if (!existsSync(configPath)) return base;
    try {
      const parsed = JSON.parse(readFileSync(configPath, "utf8"));
      return {
        ...base,
        ...parsed,
        mode: parsed?.mode === "remote" ? "remote" : "local",
        remote: { ...base.remote, ...(parsed?.remote ?? {}) },
        local: { ...base.local, ...(parsed?.local ?? {}) },
      };
    } catch {
      return base;
    }
  }

  function save(config) {
    mkdirSync(dirname(configPath), { recursive: true, mode: 0o700 });
    const tmp = `${configPath}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, configPath);
    return config;
  }

  function setRemoteConnection({ url, clientId, clientName, token, autoPairNode = true, grantedFolders = null }) {
    const cfg = load();
    const secret = encryptSecret(token);
    cfg.mode = "remote";
    cfg.remote = {
      ...cfg.remote,
      url: String(url).trim().replace(/\/+$/, ""),
      clientId: clientId ?? null,
      clientName: clientName ?? null,
      tokenEnc: secret.enc,
      tokenStorage: secret.storage,
      autoPairNode: Boolean(autoPairNode),
      ...(Array.isArray(grantedFolders) ? { grantedFolders } : {}),
    };
    return save(cfg);
  }

  function setRemoteNode({ nodeId, token, enabled = true, grantedFolders = null }) {
    const cfg = load();
    if (token !== undefined) {
      const secret = encryptSecret(token);
      cfg.remote.nodeTokenEnc = secret.enc;
      cfg.remote.nodeTokenStorage = secret.storage;
    }
    if (nodeId !== undefined) cfg.remote.nodeId = nodeId;
    cfg.remote.autoPairNode = Boolean(enabled);
    if (Array.isArray(grantedFolders)) cfg.remote.grantedFolders = grantedFolders;
    return save(cfg);
  }

  function clearRemoteNode() {
    const cfg = load();
    cfg.remote.nodeId = null;
    cfg.remote.nodeTokenEnc = null;
    cfg.remote.nodeTokenStorage = null;
    return save(cfg);
  }

  function setMode(mode) {
    const cfg = load();
    cfg.mode = mode === "remote" ? "remote" : "local";
    return save(cfg);
  }

  function setBackgroundService(enabled) {
    const cfg = load();
    cfg.local.keepRunningInBackground = Boolean(enabled);
    return save(cfg);
  }

  function getRemoteToken() {
    const cfg = load();
    return decryptSecret(cfg.remote.tokenEnc, cfg.remote.tokenStorage);
  }

  function getNodeToken() {
    const cfg = load();
    return decryptSecret(cfg.remote.nodeTokenEnc, cfg.remote.nodeTokenStorage);
  }

  function publicView() {
    const cfg = load();
    return {
      configPath,
      mode: cfg.mode,
      encryptionAvailable: Boolean(safeStorage?.isEncryptionAvailable?.()),
      remote: {
        url: cfg.remote.url,
        clientId: cfg.remote.clientId,
        clientName: cfg.remote.clientName,
        hasToken: Boolean(cfg.remote.tokenEnc),
        tokenStorage: cfg.remote.tokenStorage,
        autoPairNode: Boolean(cfg.remote.autoPairNode),
        nodeId: cfg.remote.nodeId,
        hasNodeToken: Boolean(cfg.remote.nodeTokenEnc),
        grantedFolders: cfg.remote.grantedFolders ?? [],
      },
      local: {
        keepRunningInBackground: Boolean(cfg.local.keepRunningInBackground),
      },
    };
  }

  return {
    configPath,
    load,
    save,
    setMode,
    setRemoteConnection,
    setRemoteNode,
    clearRemoteNode,
    setBackgroundService,
    getRemoteToken,
    getNodeToken,
    publicView,
  };
}
