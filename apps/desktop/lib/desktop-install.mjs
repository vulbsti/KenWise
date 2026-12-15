#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MODULE_PATH = fileURLToPath(import.meta.url);
const DEFAULT_KENWISE_HOME = resolve(dirname(MODULE_PATH), "../../..");

function defaultRunCommand(cmd, args) {
  try {
    execFileSync(cmd, args, { stdio: "ignore", timeout: 10_000 });
    return { ok: true };
  } catch (error) {
    return { ok: false, error };
  }
}

function invokeBestEffort(runCommand, cmd, args) {
  try {
    const res = runCommand(cmd, args);
    if (res === false) return false;
    if (res && typeof res === "object" && "ok" in res) return Boolean(res.ok);
    return true;
  } catch {
    return false;
  }
}

function resolveXdgDataHome(homeDir, env) {
  const configured = env?.XDG_DATA_HOME?.trim();
  return configured ? resolve(configured) : join(homeDir, ".local", "share");
}

function formatDesktopExecPath(execPath) {
  if (/[\s"\\$`]/.test(execPath)) {
    return `"${execPath.replace(/(["\\$`])/g, "\\$1")}"`;
  }
  return execPath;
}

function renderLinuxDesktopEntry(execBin) {
  return `[Desktop Entry]
Version=1.0
Name=KenWise
GenericName=Personal Chief-of-Staff
Comment=Personal Chief-of-Staff AI Assistant
Exec=${formatDesktopExecPath(execBin)} desktop %u
Icon=kenwise
Terminal=false
Type=Application
Categories=Utility;
MimeType=x-scheme-handler/kenwise;
StartupWMClass=KenWise
StartupNotify=true
`;
}

function renderMacInfoPlist() {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key>
  <string>KenWise</string>
  <key>CFBundleDisplayName</key>
  <string>KenWise</string>
  <key>CFBundleIdentifier</key>
  <string>ai.kenwise.desktop</string>
  <key>CFBundleVersion</key>
  <string>0.1.0</string>
  <key>CFBundleShortVersionString</key>
  <string>0.1.0</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleExecutable</key>
  <string>KenWise</string>
  <key>LSMinimumSystemVersion</key>
  <string>12.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>CFBundleURLTypes</key>
  <array>
    <dict>
      <key>CFBundleURLName</key>
      <string>KenWise Connect</string>
      <key>CFBundleURLSchemes</key>
      <array>
        <string>kenwise</string>
      </array>
    </dict>
  </array>
</dict>
</plist>
`;
}

function renderMacLauncher(execBin) {
  const escaped = execBin.replace(/(["\\$`])/g, "\\$1");
  return `#!/usr/bin/env bash
set -euo pipefail
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$PATH"
exec "${escaped}" desktop "$@"
`;
}

export function installDesktopIntegration({
  kenwiseHome = DEFAULT_KENWISE_HOME,
  binDir,
  homeDir = homedir(),
  platform = process.platform,
  env = process.env,
  runCommand = defaultRunCommand,
} = {}) {
  const resolvedHome = resolve(homeDir);
  const resolvedKenwiseHome = resolve(kenwiseHome);
  const resolvedBinDir = resolve(binDir || env?.KENWISE_BIN_DIR || join(resolvedHome, ".local", "bin"));
  const execBin = join(resolvedBinDir, "kenwise");
  const assetsDir = join(resolvedKenwiseHome, "apps", "desktop", "assets");
  const svgSrc = join(assetsDir, "kenwise.svg");
  const pngSrc = join(assetsDir, "kenwise.png");

  if (platform === "linux") {
    const xdgDataHome = resolveXdgDataHome(resolvedHome, env);
    const appsDir = join(xdgDataHome, "applications");
    const hicolorDir = join(xdgDataHome, "icons", "hicolor");
    const svgDest = join(hicolorDir, "scalable", "apps", "kenwise.svg");
    const pngDest = join(hicolorDir, "256x256", "apps", "kenwise.png");
    const desktopFile = join(appsDir, "kenwise.desktop");

    const iconPaths = [];
    if (existsSync(svgSrc)) {
      mkdirSync(dirname(svgDest), { recursive: true });
      copyFileSync(svgSrc, svgDest);
      iconPaths.push(svgDest);
    }
    if (existsSync(pngSrc)) {
      mkdirSync(dirname(pngDest), { recursive: true });
      copyFileSync(pngSrc, pngDest);
      iconPaths.push(pngDest);
    }

    mkdirSync(appsDir, { recursive: true });
    writeFileSync(desktopFile, renderLinuxDesktopEntry(execBin), { mode: 0o644 });

    invokeBestEffort(runCommand, "update-desktop-database", [appsDir]);
    invokeBestEffort(runCommand, "gtk-update-icon-cache", ["-f", "-t", hicolorDir]);
    const schemeRegistered = invokeBestEffort(runCommand, "xdg-mime", [
      "default",
      "kenwise.desktop",
      "x-scheme-handler/kenwise",
    ]);

    return { installed: true, desktopFile, iconPaths, schemeRegistered };
  }

  if (platform === "darwin") {
    const appDir = join(resolvedHome, "Applications", "KenWise.app");
    const contentsDir = join(appDir, "Contents");
    const macOsDir = join(contentsDir, "MacOS");
    const resourcesDir = join(contentsDir, "Resources");
    const infoPlist = join(contentsDir, "Info.plist");
    const launcher = join(macOsDir, "KenWise");

    mkdirSync(macOsDir, { recursive: true });
    mkdirSync(resourcesDir, { recursive: true });

    const iconPaths = [];
    if (existsSync(pngSrc)) {
      const dest = join(resourcesDir, "kenwise.png");
      copyFileSync(pngSrc, dest);
      iconPaths.push(dest);
    }
    if (existsSync(svgSrc)) {
      const dest = join(resourcesDir, "kenwise.svg");
      copyFileSync(svgSrc, dest);
      iconPaths.push(dest);
    }

    writeFileSync(infoPlist, renderMacInfoPlist(), { mode: 0o644 });
    writeFileSync(launcher, renderMacLauncher(execBin), { mode: 0o755 });
    chmodSync(launcher, 0o755);

    const lsregister = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
    const schemeRegistered = invokeBestEffort(runCommand, lsregister, ["-f", appDir]);

    return { installed: true, desktopFile: appDir, iconPaths, schemeRegistered };
  }

  return { installed: false, desktopFile: null, iconPaths: [], schemeRegistered: false };
}

export function uninstallDesktopIntegration({
  homeDir = homedir(),
  platform = process.platform,
  env = process.env,
  runCommand = defaultRunCommand,
} = {}) {
  const resolvedHome = resolve(homeDir);
  const removed = [];

  if (platform === "linux") {
    const xdgDataHome = resolveXdgDataHome(resolvedHome, env);
    const appsDir = join(xdgDataHome, "applications");
    const hicolorDir = join(xdgDataHome, "icons", "hicolor");
    const targets = [
      join(appsDir, "kenwise.desktop"),
      join(hicolorDir, "scalable", "apps", "kenwise.svg"),
      join(hicolorDir, "256x256", "apps", "kenwise.png"),
    ];
    for (const target of targets) {
      if (existsSync(target)) {
        rmSync(target, { force: true });
        removed.push(target);
      }
    }
    if (existsSync(appsDir)) invokeBestEffort(runCommand, "update-desktop-database", [appsDir]);
    if (existsSync(hicolorDir)) invokeBestEffort(runCommand, "gtk-update-icon-cache", ["-f", "-t", hicolorDir]);
    return { uninstalled: true, removed };
  }

  if (platform === "darwin") {
    const appDir = join(resolvedHome, "Applications", "KenWise.app");
    if (existsSync(appDir)) {
      rmSync(appDir, { recursive: true, force: true });
      removed.push(appDir);
    }
    return { uninstalled: true, removed };
  }

  return { uninstalled: false, removed };
}

export function electronPlatformBinary(platform = process.platform) {
  if (platform === "darwin" || platform === "mas") return "Electron.app/Contents/MacOS/Electron";
  if (platform === "win32") return "electron.exe";
  return "electron";
}

function extractZipFallback(zipPath, distDir) {
  mkdirSync(distDir, { recursive: true });
  const extractors = [
    ["unzip", ["-oq", zipPath, "-d", distDir]],
    ["bsdtar", ["-xf", zipPath, "-C", distDir]],
    ["python3", ["-m", "zipfile", "-e", zipPath, distDir]],
  ];
  let lastError = null;
  for (const [cmd, args] of extractors) {
    try {
      execFileSync(cmd, args, { stdio: "ignore", timeout: 120_000 });
      return cmd;
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(`Could not extract Electron zip ${zipPath}: ${lastError?.message ?? "no unzip/bsdtar/python3 available"}`);
}

/**
 * Ensures the Electron runtime binary is downloaded and extracted under
 * `apps/desktop/node_modules/electron/dist/`. Handles both npm 11+ allowScripts
 * skipping postinstall AND the Node 26 `extract-zip` early-exit bug by falling
 * back to `@electron/get` + native unzip/python3 extraction.
 */
export async function ensureElectronBinary({
  kenwiseHome = DEFAULT_KENWISE_HOME,
  platform = process.platform,
  arch = process.arch,
} = {}) {
  const electronPkgDir = join(resolve(kenwiseHome), "apps", "desktop", "node_modules", "electron");
  if (!existsSync(join(electronPkgDir, "package.json"))) {
    throw new Error(`Electron npm package is not installed under ${electronPkgDir}. Run: npm --prefix apps/desktop install`);
  }
  const relBin = electronPlatformBinary(platform);
  const distDir = join(electronPkgDir, "dist");
  const binPath = join(distDir, relBin);
  const pathTxt = join(electronPkgDir, "path.txt");

  if (existsSync(binPath) && existsSync(pathTxt)) {
    return { ready: true, binPath, method: "existing" };
  }

  // 1. Try Electron's own install.js first (works on Node 22/24).
  const installScript = join(electronPkgDir, "install.js");
  if (existsSync(installScript)) {
    try {
      const env = { ...process.env };
      delete env.ELECTRON_SKIP_BINARY_DOWNLOAD;
      delete env.ELECTRON_RUN_AS_NODE;
      execFileSync(process.execPath, [installScript], { cwd: electronPkgDir, env, stdio: "inherit", timeout: 180_000 });
    } catch {
      // Fall through to @electron/get + system unzip fallback.
    }
  }
  if (existsSync(binPath) && existsSync(pathTxt)) {
    return { ready: true, binPath, method: "install.js" };
  }

  // 2. Fallback for Node 26 where extract-zip exits early without unpacking.
  const req = createRequire(join(electronPkgDir, "package.json"));
  const { version } = JSON.parse(readFileSync(join(electronPkgDir, "package.json"), "utf8"));
  const { downloadArtifact } = req("@electron/get");
  const checksumsPath = join(electronPkgDir, "checksums.json");
  const checksums = existsSync(checksumsPath) ? JSON.parse(readFileSync(checksumsPath, "utf8")) : undefined;
  const zipPath = await downloadArtifact({
    version,
    artifactName: "electron",
    platform,
    arch,
    checksums,
  });

  const extractor = extractZipFallback(zipPath, distDir);
  const bundledDts = join(distDir, "electron.d.ts");
  if (existsSync(bundledDts)) {
    try { renameSync(bundledDts, join(electronPkgDir, "electron.d.ts")); } catch {}
  }
  if (existsSync(binPath) && platform !== "win32") {
    try { chmodSync(binPath, 0o755); } catch {}
  }
  if (!existsSync(binPath)) {
    throw new Error(`Electron binary still missing at ${binPath} after extraction via ${extractor}`);
  }
  writeFileSync(pathTxt, relBin, "utf8");
  return { ready: true, binPath, method: `fallback:${extractor}` };
}

async function runCli(argv) {
  const [command, ...rest] = argv;
  const opts = {};
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === "--bin-dir" && rest[i + 1]) opts.binDir = rest[++i];
    else if (arg.startsWith("--bin-dir=")) opts.binDir = arg.slice("--bin-dir=".length);
    else if (arg === "--home-dir" && rest[i + 1]) opts.homeDir = rest[++i];
    else if (arg.startsWith("--home-dir=")) opts.homeDir = arg.slice("--home-dir=".length);
    else if (arg === "--kenwise-home" && rest[i + 1]) opts.kenwiseHome = rest[++i];
    else if (arg.startsWith("--kenwise-home=")) opts.kenwiseHome = arg.slice("--kenwise-home=".length);
    else {
      console.error(`Unknown option: ${arg}`);
      process.exit(1);
    }
  }

  if (command === "ensure-electron") {
    const res = await ensureElectronBinary(opts);
    console.log(`Electron runtime ready (${res.method}): ${res.binPath}`);
    return;
  }

  if (command === "install") {
    const result = installDesktopIntegration(opts);
    if (!result.installed) {
      console.error(`Desktop integration is not supported on platform: ${process.platform}`);
      process.exit(1);
    }
    console.log(`Installed desktop launcher: ${result.desktopFile}`);
    return;
  }

  if (command === "uninstall") {
    const result = uninstallDesktopIntegration(opts);
    if (!result.uninstalled) {
      console.error(`Desktop integration is not supported on platform: ${process.platform}`);
      process.exit(1);
    }
    console.log(result.removed.length ? `Removed ${result.removed.length} desktop integration file(s).` : "No desktop integration files found.");
    return;
  }

  console.error("Usage: node apps/desktop/lib/desktop-install.mjs <install|uninstall|ensure-electron> [--bin-dir <dir>] [--home-dir <dir>] [--kenwise-home <dir>]");
  process.exit(1);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(MODULE_PATH)) {
  runCli(process.argv.slice(2)).catch((error) => {
    console.error(error?.message ?? error);
    process.exit(1);
  });
}
