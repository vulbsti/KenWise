import { execFile, execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";

export const PLACES = ["local", "cloud"];

export function placeFromEnv(env = process.env) {
  const place = String(env.EV_PLACE ?? "local").trim().toLowerCase();
  if (!PLACES.includes(place)) throw Object.assign(new Error(`EV_PLACE must be local or cloud, not "${env.EV_PLACE}"`), { code: "INVALID_PLACE" });
  return place;
}

export const DEFAULT_HIDDEN = [
  ".env", ".ssh", ".gnupg", ".aws", ".azure", ".config/gcloud", ".kube", ".docker", ".netrc", ".npmrc", ".pypirc", ".git-credentials",
  ".config/gh", ".config/hub", ".password-store", ".local/share/keyrings", "Library/Keychains",
  ".mozilla", ".config/google-chrome", ".config/chromium", ".config/BraveSoftware", ".config/microsoft-edge", ".config/1Password", ".config/Bitwarden",
  "Library/Application Support/Google/Chrome", "Library/Application Support/Firefox", "Library/Application Support/BraveSoftware",
  "Library/Application Support/Microsoft Edge", "Library/Safari", "Library/Cookies", "Library/Group Containers/2BUA8C4S2C.com.1password",
  ".claude", ".claude.json", ".codex", ".config/opencode", ".local/share/opencode", ".openclaw", ".pi", ".t3", ".hermes",
  ".bash_history", ".zsh_history", ".python_history", ".node_repl_history", ".local/share/fish/fish_history"
];

const PROJECT_SECRETS = /^\.env(\..+)?$/;
const PROJECT_SECRETS_KEEP = /\.(example|sample|template|dist)$/;
const SCAN_SKIP = new Set([
  "node_modules", ".git", ".venv", "venv", "__pycache__", "dist", "build", ".next", "target",
  ".cache", ".npm", ".cargo", ".rustup", "Library", ".Trash", "snap"
]);

export const SCOPES = ["always", "goal", "work"];

const expandHome = (path, home) => path === "~" ? home : path.startsWith("~/") ? join(home, path.slice(2)) : path;
const inside = (root, path) => { const rel = relative(root, path); return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel)); };
const real = (path) => { try { return realpathSync(path); } catch { return null; } };

export function folderPath(input, { home = homedir() } = {}) {
  const text = String(input ?? "").trim();
  if (!text) throw Object.assign(new Error("A folder is required"), { code: "INVALID_FOLDER" });
  const path = resolve(expandHome(text, home));
  if (!isAbsolute(expandHome(text, home))) throw Object.assign(new Error(`Name the folder by its full path, such as ~/proj/site, not "${text}"`), { code: "INVALID_FOLDER" });
  const found = real(path);
  if (!found) throw Object.assign(new Error(`${path} does not exist`), { code: "NO_SUCH_FOLDER" });
  if (!lstatSync(found).isDirectory()) throw Object.assign(new Error(`${path} is a file, not a folder`), { code: "INVALID_FOLDER" });
  if (found === "/" ) throw Object.assign(new Error("The whole disk cannot be made writable"), { code: "INVALID_FOLDER" });
  return found;
}

export function fileSettings(saved) {
  const value = saved && typeof saved === "object" ? saved : {};
  const strings = (list) => Array.isArray(list) ? list.filter((item) => typeof item === "string" && item.trim()).map((item) => item.trim()) : [];
  return {
    readRoots: strings(value.readRoots),
    hidden: strings(value.hidden),
    grants: Array.isArray(value.grants) ? value.grants.filter((grant) => grant && typeof grant.path === "string" && SCOPES.includes(grant.scope)) : []
  };
}

export function newGrant({ path, scope = "always", workId = null, goal = null, source }) {
  if (!SCOPES.includes(scope)) throw Object.assign(new Error(`scope must be one of ${SCOPES.join(", ")}`), { code: "INVALID_SCOPE" });
  if (scope === "work" && !workId) throw Object.assign(new Error("A grant for one piece of work needs the work"), { code: "INVALID_SCOPE" });
  if (scope === "goal" && !goal) throw Object.assign(new Error("A grant for one goal needs a piece of work under that goal"), { code: "INVALID_SCOPE" });
  return { id: randomUUID(), path, scope, ...(workId ? { workId } : {}), ...(goal ? { goal } : {}), source, at: new Date().toISOString() };
}

export function goalOf(task) {
  const shared = task?.input?.sharedWorkspace;
  return shared ? String(shared).split("/")[0] : task?.taskId ?? null;
}

export function grantsFor(grants, task) {
  const goal = goalOf(task);
  return grants.filter((grant) => grant.scope === "always" || (grant.scope === "work" && grant.workId === task?.taskId) || (grant.scope === "goal" && grant.goal === goal));
}

const safeDev = (path) => { try { return lstatSync(path).dev; } catch { return null; } };

function projectSecrets(roots, { depth = 5, maxFiles = 200, maxDirs = 5_000, maxMs = 400, skipDirs = new Set() } = {}) {
  const found = [];
  const visited = new Set();
  const startedAt = Date.now();
  let scanned = 0;
  for (const root of roots) {
    if (found.length >= maxFiles || scanned >= maxDirs || Date.now() - startedAt >= maxMs) break;
    const rootCanonical = real(root) ?? root;
    const rootDev = safeDev(rootCanonical);
    const queue = [[root, 0]];
    for (let index = 0; index < queue.length; index++) {
      if (found.length >= maxFiles || scanned >= maxDirs || Date.now() - startedAt >= maxMs) break;
      const [dir, level] = queue[index];
      const canonical = real(dir) ?? dir;
      if (visited.has(canonical) || skipDirs.has(canonical)) continue;
      // Never cross filesystem boundaries (e.g. sshfs/gvfs/FUSE mounts under $HOME):
      // Docker bind mounts are non-recursive, and rootful runc cannot bind-mount inside user FUSE mounts.
      if (rootDev !== null && canonical !== rootCanonical) {
        const dirDev = safeDev(canonical);
        if (dirDev === null || dirDev !== rootDev) continue;
      }
      visited.add(canonical);
      scanned++;
      let entries;
      try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      for (const entry of entries) {
        if (found.length >= maxFiles) break;
        const path = join(dir, entry.name);
        if (PROJECT_SECRETS.test(entry.name) && !PROJECT_SECRETS_KEEP.test(entry.name)) {
          if (entry.isFile()) found.push(path);
          else if (entry.isSymbolicLink()) {
            const target = real(path);
            try { if (target && lstatSync(target).isFile()) found.push(target); } catch {}
          }
        } else if (entry.isDirectory() && level < depth && !SCAN_SKIP.has(entry.name)) {
          queue.push([path, level + 1]);
        }
      }
    }
  }
  return found;
}

export const START_FILES = [
  ".bashrc", ".bash_profile", ".bash_login", ".profile", ".zshrc", ".zprofile", ".zshenv", ".zlogin", ".config/fish",
  ".local/bin", "bin", ".config/autostart", ".config/systemd", "Library/LaunchAgents", ".ssh", ".gitconfig", ".config/git"
];

export function containerFiles({ place, settings, task, home = homedir(), privatePaths = [], programPaths = [], workFolder = null }) {
  const files = fileSettings(settings);
  const read = place === "local" ? [...new Set([home, ...files.readRoots.map((root) => real(resolve(expandHome(root, home))))].filter(Boolean))] : [];
  const granted = place === "local" ? grantsFor(files.grants, task).map((grant) => real(grant.path)).filter(Boolean) : [];
  if (place === "cloud" && workFolder) { mkdirSync(workFolder, { recursive: true }); granted.push(real(workFolder)); }
  const write = [...new Set(granted)];
  const seen = (path) => read.some((root) => inside(root, path)) || write.some((root) => inside(root, path));
  const hiddenDirs = [];
  const hiddenFiles = [];
  const hide = (path) => {
    const found = real(path);
    if (!found || !seen(found)) return;
    (lstatSync(found).isDirectory() ? hiddenDirs : hiddenFiles).push(found);
  };
  if (read.length) for (const name of [...DEFAULT_HIDDEN, ...files.hidden]) for (const root of read) hide(isAbsolute(expandHome(name, home)) ? expandHome(name, home) : join(root, name));
  for (const path of privatePaths) hide(path);
  const skipDirs = new Set(hiddenDirs);
  for (const path of projectSecrets([...write, ...read], { skipDirs })) hide(path);
  const uniqueHiddenDirs = [...new Set(hiddenDirs)];
  const uniqueHiddenFiles = [...new Set(hiddenFiles)].filter((file) => !uniqueHiddenDirs.some((dir) => inside(dir, file)));
  const writable = write.filter((path) => !uniqueHiddenDirs.some((dir) => inside(dir, path)));
  const readOnly = [...new Set([...programPaths, ...START_FILES.map((name) => join(home, name))].map(real).filter(Boolean))]
    .filter((path) => writable.some((root) => inside(root, path)) && !uniqueHiddenDirs.some((dir) => inside(dir, path)) && !uniqueHiddenFiles.includes(path));
  return { read: read.filter((path) => !writable.includes(path)), write: writable, readOnly, hiddenDirs: uniqueHiddenDirs, hiddenFiles: uniqueHiddenFiles };
}

export function mountArgs({ read = [], write = [], readOnly = [], hiddenDirs = [], hiddenFiles = [] } = {}, cli = "docker") {
  const podman = isPodman(cli);
  const field = (key, path) => {
    if (/[\0\r\n]/.test(path) || (podman && /[,"]/.test(path))) {
      throw Object.assign(new Error(`The agent cannot be started safely: the path ${JSON.stringify(path)} cannot be given to ${podman ? "podman" : "the container"} as written. Rename it, or take it out of the folders KenWise shows agents.`), { code: "UNSAFE_PATH" });
    }
    return podman ? `${key}=${path}` : `"${`${key}=${path}`.replaceAll('"', '""')}"`;
  };
  const bind = (path, readonly) => ["--mount", ["type=bind", field("src", path), field("dst", path), ...(readonly ? ["readonly"] : [])].join(",")];
  return [
    ...read.flatMap((path) => bind(path, true)),
    ...write.flatMap((path) => bind(path, false)),
    ...readOnly.flatMap((path) => bind(path, true)),
    ...hiddenDirs.flatMap((path) => ["--mount", ["type=tmpfs", field("dst", path), "tmpfs-mode=0555"].join(",")]),
    ...hiddenFiles.flatMap((path) => ["--mount", ["type=bind", "src=/dev/null", field("dst", path), "readonly"].join(",")])
  ];
}

export function filesNote({ place, contained = true, read = [], write = [] }, home = homedir()) {
  const show = (path) => path === home ? "~" : path.startsWith(`${home}/`) ? `~/${path.slice(home.length + 1)}` : path;
  if (!contained) return "You run directly on the person's machine, as them, with no container: nothing stops you reading or changing their files, so change files only in your workspace unless the brief says otherwise, and never touch their keys, credentials or KenWise's own files.";
  const lines = [];
  if (place === "local") lines.push(`You run in your own container: install and run whatever you need, it is yours. The person's files are visible at their real paths, read-only: ${read.map(show).join(", ")}. Some secret places (keys, browser profiles, credentials) are hidden.`);
  else lines.push("You run in your own container on a machine the person rents for this: install and run whatever you need.");
  lines.push(write.length ? `Besides your workspace and home, you may change files in: ${write.map(show).join(", ")}.` : "You may change files only in your workspace and home.");
  if (place === "local") lines.push("To change something in a folder you can only read, do not wait: copy what you need into your workspace and do the work there. In your answer say where the result belongs on the person's computer and what would change there, and list the changed copies under deliverables, so EV can ask them to apply it.");
  return lines.join(" ");
}

export function filesPicture({ place, contained = true, settings, home = homedir() }) {
  const files = fileSettings(settings);
  const show = (path) => path.startsWith(`${home}/`) ? `~/${path.slice(home.length + 1)}` : path;
  if (!contained) return "Agents run directly on this machine with no container (a testing setup): nothing limits what they read or change, and grants change nothing.";
  if (place === "cloud") return "KenWise runs on a cloud machine the person rents. Agents cannot see the person's own computer; they share one work folder on the machine and can change it.";
  const grants = files.grants.map((grant) => `${show(grant.path)} (${grant.scope === "always" ? "always" : grant.scope === "goal" ? `for the goal of work:${grant.workId ?? "?"}` : `for work:${grant.workId}`})`);
  return `KenWise runs on the person's own computer. Agents can read their files but change only their own workspace${grants.length ? ` and these folders: ${grants.join(", ")}` : ""}. Use grant when they let you change a folder; without a grant, agents work on a copy and the person is asked to apply it.`;
}

let foundCli = null;
let cachedDiscovery = null;
let probed = { at: 0, problem: null, cli: null, image: null, dockerHost: "" };

export const isPodman = (cli) => /(^|\/)podman$/.test(cli);

export function resetContainerDiscoveryCache() {
  foundCli = null;
  cachedDiscovery = null;
  probed = { at: 0, problem: null, cli: null, image: null, dockerHost: "" };
}

function normalizeDockerHost(raw) {
  const value = String(raw ?? "").trim();
  if (!value) return "";
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `unix://${value}`;
}

function extractUnixSocket(endpoint) {
  const value = String(endpoint ?? "").trim();
  return value.startsWith("unix://") ? value.slice("unix://".length) : null;
}

export function isRemoteDockerEndpoint(endpoint) {
  const value = String(endpoint ?? "").trim();
  if (!value) return false;
  if (/^ssh:\/\//i.test(value)) return true;
  if (/^(unix|npipe|fd):\/\//i.test(value)) return false;
  if (/^(tcp|https?):\/\//i.test(value)) {
    try {
      const parsed = new URL(value.replace(/^tcp:\/\//i, "http://"));
      const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
      return !(host === "localhost" || host === "::1" || /^127\./.test(host));
    } catch {
      return true;
    }
  }
  return false;
}

function withDockerHostEnv(baseEnv, hostEnv = {}) {
  const merged = { ...(baseEnv ?? {}), ...(hostEnv ?? {}) };
  if (hostEnv?.DOCKER_HOST) delete merged.DOCKER_CONTEXT;
  return merged;
}

function inspectDockerContext(env, execFileSyncImpl) {
  try {
    const raw = String(
      execFileSyncImpl("docker", ["context", "inspect"], {
        env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 5_000,
      }) ?? ""
    ).trim();
    if (!raw) return { installed: true, name: null, host: null };
    try {
      const parsed = JSON.parse(raw);
      const entry = Array.isArray(parsed) ? parsed[0] : parsed;
      const host = entry?.Endpoints?.docker?.Host ?? entry?.host ?? null;
      const name = entry?.Name ?? entry?.name ?? null;
      return { installed: true, name: name ? String(name) : null, host: host ? String(host) : null };
    } catch {
      const parts = raw.split(/\s+/);
      const host = parts.find((part) => /^[a-z][a-z0-9+.-]*:\/\//i.test(part)) ?? raw;
      return { installed: true, name: parts.length > 1 && parts[0] !== host ? parts[0] : null, host };
    }
  } catch (error) {
    if (error?.code === "ENOENT") return { installed: false, name: null, host: null };
    return { installed: true, name: null, host: null };
  }
}

function probeDaemonInfo(cli, probeEnv, execFileSyncImpl) {
  try {
    execFileSyncImpl(cli, ["info"], { env: probeEnv, stdio: "ignore", timeout: 10_000 });
    return { ok: true, enoent: false };
  } catch (error) {
    return { ok: false, enoent: error?.code === "ENOENT" };
  }
}

function localDockerSockets(env, home) {
  const list = [
    "/var/run/docker.sock",
    ...(env?.XDG_RUNTIME_DIR ? [join(env.XDG_RUNTIME_DIR, "docker.sock")] : []),
    join(home, ".docker", "desktop", "docker.sock"),
    join(home, ".colima", "default", "docker.sock"),
    join(home, ".orbstack", "run", "docker.sock"),
  ];
  return [...new Set(list)];
}

export function discoverContainerRuntime({
  env = process.env,
  home = homedir(),
  execFileSyncImpl = execFileSync,
  existsSyncImpl = existsSync,
} = {}) {
  const defaultCall =
    env === process.env &&
    home === homedir() &&
    execFileSyncImpl === execFileSync &&
    existsSyncImpl === existsSync &&
    !env.EV_CONTAINER_CLI &&
    !env.EV_CONTAINER_SOCKET;
  if (defaultCall && cachedDiscovery) return cachedDiscovery;

  const finalize = (result) => {
    if (defaultCall) cachedDiscovery = result;
    return result;
  };

  // 1. Explicit EV_CONTAINER_CLI (+ optional EV_CONTAINER_SOCKET / DOCKER_HOST)
  const explicitCli = String(env?.EV_CONTAINER_CLI ?? "").trim();
  if (explicitCli) {
    const explicitHost = env?.EV_CONTAINER_SOCKET
      ? normalizeDockerHost(env.EV_CONTAINER_SOCKET)
      : env?.DOCKER_HOST
        ? String(env.DOCKER_HOST).trim()
        : "";
    const hostEnv = explicitHost ? { DOCKER_HOST: explicitHost } : {};
    const probeEnv = withDockerHostEnv(env, hostEnv);
    const probedInfo = probeDaemonInfo(explicitCli, probeEnv, execFileSyncImpl);
    return finalize({
      cli: explicitCli,
      socket: extractUnixSocket(explicitHost),
      hostEnv,
      kind: isPodman(explicitCli) ? "podman" : "docker",
      available: probedInfo.ok,
      skippedRemoteContext: null,
      problem: probedInfo.ok
        ? null
        : probedInfo.enoent
          ? `${explicitCli} is not installed.`
          : `${explicitCli} is installed but not answering (is it running, and may your user use it?). Start it, then the work carries on.`,
    });
  }

  let dockerInstalled = null;
  let skippedRemoteContext = null;

  // 2. Active docker context / DOCKER_HOST — only if it points to a local daemon
  const envDockerHost = String(env?.DOCKER_HOST ?? "").trim();
  if (envDockerHost) {
    if (isRemoteDockerEndpoint(envDockerHost)) {
      skippedRemoteContext = envDockerHost;
    } else {
      const hostEnv = { DOCKER_HOST: envDockerHost };
      const res = probeDaemonInfo("docker", withDockerHostEnv(env, hostEnv), execFileSyncImpl);
      dockerInstalled = !res.enoent;
      if (res.ok) {
        return finalize({
          cli: "docker",
          socket: extractUnixSocket(envDockerHost),
          hostEnv,
          kind: "docker",
          available: true,
          skippedRemoteContext: null,
          problem: null,
        });
      }
    }
  } else {
    const ctx = inspectDockerContext(env, execFileSyncImpl);
    dockerInstalled = ctx.installed;
    if (ctx.installed) {
      if (ctx.host && isRemoteDockerEndpoint(ctx.host)) {
        skippedRemoteContext = ctx.name ? `${ctx.name} (${ctx.host})` : ctx.host;
      } else {
        const res = probeDaemonInfo("docker", env, execFileSyncImpl);
        if (res.ok) {
          return finalize({
            cli: "docker",
            socket: extractUnixSocket(ctx.host),
            hostEnv: {},
            kind: "docker",
            available: true,
            skippedRemoteContext: null,
            problem: null,
          });
        }
      }
    }
  }

  // 3. Probe known local Docker sockets in priority order
  if (dockerInstalled !== false) {
    for (const sock of localDockerSockets(env, home)) {
      if (!existsSyncImpl(sock)) continue;
      const host = `unix://${sock}`;
      const hostEnv = { DOCKER_HOST: host };
      const res = probeDaemonInfo("docker", withDockerHostEnv(env, hostEnv), execFileSyncImpl);
      if (res.enoent) {
        dockerInstalled = false;
        break;
      }
      dockerInstalled = true;
      if (res.ok) {
        return finalize({
          cli: "docker",
          socket: sock,
          hostEnv,
          kind: "docker",
          available: true,
          skippedRemoteContext,
          problem: null,
        });
      }
    }
  }

  // 4. Fallback to local Podman daemon
  const podmanRes = probeDaemonInfo("podman", env, execFileSyncImpl);
  if (podmanRes.ok) {
    return finalize({
      cli: "podman",
      socket: null,
      hostEnv: {},
      kind: "podman",
      available: true,
      skippedRemoteContext,
      problem: null,
    });
  }

  const podmanInstalled = !podmanRes.enoent;
  const fallbackCli = dockerInstalled ? "docker" : podmanInstalled ? "podman" : "docker";
  let problem;
  if (!dockerInstalled && !podmanInstalled) {
    problem =
      "No docker or podman is installed, and KenWise runs every agent in a container of its own. Install Docker Desktop, OrbStack or Colima on a Mac, Docker Engine or Podman on Linux, then run: kenwise update";
  } else if (skippedRemoteContext) {
    problem = `Skipped remote Docker context (${skippedRemoteContext}) and no local Docker or Podman daemon answered. Start a local Docker or Podman daemon, or set EV_CONTAINER_CLI explicitly.`;
  } else {
    problem = `${fallbackCli} is installed but not answering (is it running, and may your user use it?). Start it, then the work carries on.`;
  }

  return finalize({
    cli: fallbackCli,
    socket: null,
    hostEnv: {},
    kind: isPodman(fallbackCli) ? "podman" : "docker",
    available: false,
    skippedRemoteContext,
    problem,
  });
}

export function containerCli(env = process.env) {
  if (env.EV_CONTAINER_CLI) return env.EV_CONTAINER_CLI;
  if (env === process.env && foundCli) return foundCli;
  const discovered = discoverContainerRuntime({ env });
  if (discovered.available) {
    if (env === process.env) foundCli = discovered.cli;
    return discovered.cli;
  }
  for (const name of ["docker", "podman"]) {
    try {
      execFileSync(name, ["--version"], { stdio: "ignore" });
      if (env === process.env) foundCli = name;
      return name;
    } catch {}
  }
  return "docker";
}

export async function containerProblem(cli, image = process.env.EV_OPENCLAW_IMAGE || "ev-openclaw") {
  let effectiveCli = cli;
  let hostEnv = {};
  if (!process.env.EV_CONTAINER_CLI) {
    const discovered = discoverContainerRuntime();
    if (!effectiveCli) effectiveCli = discovered.cli;
    if (effectiveCli === discovered.cli) {
      hostEnv = discovered.hostEnv ?? {};
      if (!discovered.available && discovered.skippedRemoteContext) {
        probed = { at: Date.now(), problem: discovered.problem, cli: effectiveCli, image, dockerHost: hostEnv.DOCKER_HOST ?? "" };
        return discovered.problem;
      }
    }
  } else if (process.env.EV_CONTAINER_SOCKET) {
    hostEnv = { DOCKER_HOST: normalizeDockerHost(process.env.EV_CONTAINER_SOCKET) };
  }
  effectiveCli ||= containerCli();
  const execEnv = withDockerHostEnv(process.env, hostEnv);
  const dockerHost = execEnv.DOCKER_HOST ?? "";
  if (probed.cli === effectiveCli && probed.image === image && probed.dockerHost === dockerHost && Date.now() - probed.at < 60_000) {
    return probed.problem;
  }
  const problem = await new Promise((done) => {
    execFile(effectiveCli, ["info"], { env: execEnv, timeout: 15_000 }, (error) => {
      if (error) {
        if (error.code === "ENOENT") return done(`No docker or podman is installed, and KenWise runs every agent in a container of its own. Install Docker Desktop, OrbStack or Colima on a Mac, Docker Engine or Podman on Linux, then run: kenwise update`);
        return done(`${effectiveCli} is installed but not answering (is it running, and may your user use it?). Start it, then the work carries on.`);
      }
      if (!image) return done(null);
      execFile(effectiveCli, ["image", "inspect", image], { env: execEnv, timeout: 15_000 }, (inspectError) => {
        if (!inspectError) return done(null);
        done(`The agent container image (${image}) is not built yet. Run: kenwise update (or npm run openclaw:image).`);
      });
    });
  });
  probed = { at: Date.now(), problem, cli: effectiveCli, image, dockerHost };
  return problem;
}

export function createFiles({ store, place = placeFromEnv(), contained = true, home = homedir(), privatePaths = [], programPaths = [], workFolder = join(home, "work"), changed = () => {} }) {
  const settings = () => fileSettings(store.setting("files"));
  const save = (value) => store.saveSetting("files", value);
  const show = (path) => path === home ? "~" : path.startsWith(`${home}/`) ? `~/${path.slice(home.length + 1)}` : path;
  const refuse = (message, code = "NOT_GRANTABLE") => { throw Object.assign(new Error(message), { code }); };
  const api = {
    place,
    home,
    contained,
    settings,
    forTask: (task) => containerFiles({ place, settings: settings(), task, home, privatePaths, programPaths, workFolder: place === "cloud" ? workFolder : null }),
    note: (task) => filesNote({ place, contained, ...api.forTask(task) }, home),
    picture: () => filesPicture({ place, contained, settings: settings(), home }),
    view({ runtime = null } = {}) {
      const files = settings();
      return {
        place,
        home,
        contained,
        runtime,
        readRoots: place === "local" ? [home, ...files.readRoots] : [],
        defaultHidden: place === "local" ? DEFAULT_HIDDEN : [],
        hidden: files.hidden,
        workFolder: place === "cloud" ? workFolder : null,
        grants: place === "local" ? files.grants.map((grant) => ({ ...grant, shown: show(grant.path) })) : []
      };
    },
    grantsFrom(messageId) {
      return settings().grants.filter((grant) => grant.source === `message:${messageId}`).map((grant) => ({ id: grant.id, shown: show(grant.path), scope: grant.scope }));
    },
    check({ folder, scope = "always", task = null, fromWords = false }) {
      if (place === "cloud") refuse(`On a cloud machine every piece of work can already change ${show(workFolder)}; grants are for your own computer.`, "NOT_NEEDED");
      const path = folderPath(folder, { home });
      const hidden = DEFAULT_HIDDEN.concat(settings().hidden).map((name) => real(isAbsolute(expandHome(name, home)) ? expandHome(name, home) : join(home, name))).filter(Boolean);
      if (hidden.some((secret) => inside(secret, path))) refuse(`${show(path)} is one of the hidden secret places, so it cannot be made writable`, "HIDDEN_FOLDER");
      const own = [...privatePaths, ...programPaths].map(real).filter(Boolean);
      if (own.some((dir) => inside(dir, path))) refuse(`${show(path)} is part of KenWise itself, so agents cannot be given it`, "HIDDEN_FOLDER");
      if (fromWords) {
        const roots = [home, ...settings().readRoots].map(real).filter(Boolean);
        if (roots.includes(path) || own.some((dir) => inside(path, dir))) refuse(`${show(path)} is too wide to grant from a message: it holds KenWise itself or a whole place agents read. The person can allow it with their own click under Settings, Files.`, "TOO_WIDE");
      }
      newGrant({ path, scope, workId: task?.taskId ?? null, goal: scope === "goal" ? goalOf(task) : null, source: "check" });
      return show(path);
    },
    changed,
    grant({ folder, scope = "always", task = null, source, notify = true }) {
      api.check({ folder, scope, task, fromWords: source !== "settings" });
      const path = folderPath(folder, { home });
      const files = settings();
      const record = newGrant({ path, scope, workId: task?.taskId ?? null, goal: scope === "goal" ? goalOf(task) : null, source });
      const same = files.grants.find((grant) => grant.path === path && grant.scope === scope && (grant.workId ?? null) === (record.workId ?? null) && (grant.goal ?? null) === (record.goal ?? null));
      if (same) return { grant: same, added: false };
      save({ ...files, grants: [...files.grants, record] });
      if (notify) changed(record, "granted");
      return { grant: record, added: true };
    },
    revoke(id) {
      const files = settings();
      const grant = files.grants.find((item) => item.id === id);
      if (!grant) return null;
      save({ ...files, grants: files.grants.filter((item) => item.id !== id) });
      changed(grant, "revoked");
      return grant;
    },
    endWork(taskId) {
      const files = settings();
      const kept = files.grants.filter((grant) => !(grant.scope === "work" && grant.workId === taskId));
      if (kept.length !== files.grants.length) save({ ...files, grants: kept });
    },
    saveLists({ readRoots, hidden }) {
      const files = settings();
      const roots = readRoots === undefined ? files.readRoots : readRoots.map((root) => folderPath(root, { home }));
      save({ ...files, readRoots: roots, hidden: hidden === undefined ? files.hidden : fileSettings({ hidden }).hidden });
      return api.view();
    }
  };
  return api;
}
