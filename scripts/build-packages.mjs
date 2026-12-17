#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { probeNodeBinary } from "../apps/engine/lib/runtime-resolver.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const version = pkg.version || "0.1.0";
const arch = process.env.KENWISE_DEB_ARCH || (process.arch === "arm64" ? "arm64" : "amd64");
const distDir = join(root, "dist");
const args = new Set(process.argv.slice(2));
const buildServer = args.size === 0 || args.has("--server") || args.has("--all");
const buildDesktop = args.size === 0 || args.has("--desktop") || args.has("--all");
const buildAppImageFlag = args.has("--appimage") || args.has("--all");

function run(cmd, argv, opts = {}) {
  execFileSync(cmd, argv, { stdio: "inherit", ...opts });
}

function hasCommand(cmd) {
  try {
    execFileSync("sh", ["-c", 'command -v "$1" >/dev/null 2>&1', "_", cmd], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function writeFile(targetPath, content, mode = 0o644) {
  mkdirSync(dirname(targetPath), { recursive: true });
  writeFileSync(targetPath, content, "utf8");
  chmodSync(targetPath, mode);
}

function resolveBundleNodeSource() {
  if (process.env.KENWISE_SKIP_BUNDLE_NODE === "1") return null;
  const override = String(process.env.KENWISE_BUNDLE_NODE ?? "").trim();
  const candidate = override || (!process.versions?.electron ? process.execPath : "");
  if (!candidate || !existsSync(candidate)) {
    if (override) throw new Error(`KENWISE_BUNDLE_NODE does not exist: ${override}`);
    return null;
  }
  const realCandidate = realpathSync(candidate);
  const probed = probeNodeBinary(realCandidate);
  if (!probed.ok) {
    throw new Error(`Cannot bundle Node binary (${realCandidate}): ${probed.reason}`);
  }
  return realCandidate;
}

function bundleNodeRuntime(targetRoot) {
  const source = resolveBundleNodeSource();
  if (!source) return null;
  const dest = join(targetRoot, "runtime", process.platform === "win32" ? "node.exe" : "node");
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(source, dest);
  chmodSync(dest, 0o755);
  return dest;
}

function copyDesktopPayload(targetRoot, electronDist) {
  for (const name of ["main.mjs", "preload.cjs", "launch.mjs", "connect.html", "quick-capture.html", "package.json"]) {
    cpSync(join(root, "apps", "desktop", name), join(targetRoot, "apps", "desktop", name));
  }
  cpSync(join(root, "apps", "desktop", "lib"), join(targetRoot, "apps", "desktop", "lib"), { recursive: true });
  if (existsSync(join(root, "apps", "desktop", "assets"))) {
    cpSync(join(root, "apps", "desktop", "assets"), join(targetRoot, "apps", "desktop", "assets"), { recursive: true });
  }
  cpSync(electronDist, join(targetRoot, "electron"), { recursive: true, verbatimSymlinks: true });
}

let rendererBuilt = false;
function ensureRendererDist() {
  const rendererDist = join(root, "apps", "desktop", "renderer-dist");
  if (!rendererBuilt) {
    run("npm", ["--prefix", join(root, "apps", "desktop"), "run", "build"], { cwd: root });
    rendererBuilt = true;
  }
  return rendererDist;
}

function copyEnginePayload(targetRoot) {
  mkdirSync(targetRoot, { recursive: true });
  cpSync(join(root, "package.json"), join(targetRoot, "package.json"));
  if (existsSync(join(root, "package-lock.json"))) {
    cpSync(join(root, "package-lock.json"), join(targetRoot, "package-lock.json"));
  }
  cpSync(join(root, "bin"), join(targetRoot, "bin"), { recursive: true });
  chmodSync(join(targetRoot, "bin", "kenwise"), 0o755);

  cpSync(join(root, "apps", "engine"), join(targetRoot, "apps", "engine"), {
    recursive: true,
    filter: (src) => !src.includes(`${join("apps", "engine", "tests")}`),
  });
  chmodSync(join(targetRoot, "apps", "engine", "server.mjs"), 0o755);
  chmodSync(join(targetRoot, "apps", "engine", "node-client.mjs"), 0o755);

  const rendererDist = ensureRendererDist();
  cpSync(rendererDist, join(targetRoot, "apps", "desktop", "renderer-dist"), { recursive: true });
  if (existsSync(join(root, "apps", "worker"))) {
    cpSync(join(root, "apps", "worker"), join(targetRoot, "apps", "worker"), { recursive: true });
  }
  if (existsSync(join(root, "packages", "protocol"))) {
    cpSync(join(root, "packages", "protocol"), join(targetRoot, "packages", "protocol"), { recursive: true });
  }
  if (!existsSync(join(root, "node_modules"))) {
    throw new Error("Root node_modules missing. Run `npm install` before packaging.");
  }
  cpSync(join(root, "node_modules"), join(targetRoot, "node_modules"), { recursive: true, verbatimSymlinks: true });
}

function buildServerDeb() {
  const stage = join(distDir, "stage-server");
  rmSync(stage, { recursive: true, force: true });
  const appRoot = join(stage, "usr", "lib", "kenwise-server");
  copyEnginePayload(appRoot);
  const bundledNode = bundleNodeRuntime(appRoot);

  mkdirSync(join(stage, "usr", "bin"), { recursive: true });
  symlinkSync("/usr/lib/kenwise-server/bin/kenwise", join(stage, "usr", "bin", "kenwise-server"));

  writeFile(
    join(stage, "etc", "kenwise", "server.env"),
    `# KenWise Headless Server configuration
EV_HOST=127.0.0.1
EV_PORT=4317
EV_PLACE=cloud
KENWISE_USE_XDG=1
# Set EV_ALLOWED_ORIGINS when exposing behind a custom TLS reverse proxy (Tailscale *.ts.net works automatically with EV_PLACE=cloud).
# EV_ALLOWED_ORIGINS=https://kenwise.example.com
`,
    0o644
  );

  const serverExecNode = bundledNode ? "/usr/lib/kenwise-server/runtime/node" : "/usr/bin/env node";
  writeFile(
    join(stage, "lib", "systemd", "system", "kenwise-server.service"),
    `[Unit]
Description=KenWise Headless Personal Chief-of-Staff Engine
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=/usr/lib/kenwise-server
EnvironmentFile=-/etc/kenwise/server.env
Environment=EV_DATA_DIR=/var/lib/kenwise
ExecStart=${serverExecNode} /usr/lib/kenwise-server/apps/engine/server.mjs
Restart=on-failure
RestartSec=3
StateDirectory=kenwise
StateDirectoryMode=0700

[Install]
WantedBy=multi-user.target
`,
    0o644
  );

  writeFile(
    join(stage, "DEBIAN", "control"),
    `Package: kenwise-server
Version: ${version}
Section: utils
Priority: optional
Architecture: ${arch}
Maintainer: KenWise <dev@kenwise.local>
Depends: bash, git
Recommends: tailscale
Description: KenWise headless personal chief-of-staff engine and CLI
 Runs the decoupled KenWise Engine (Active Memory, Deep Archive, persistent
 specialists, ModelRelay, Scoped MCP Server, and paired node/client control
 plane) on a headless Linux server or VPS without GUI dependencies.
`,
    0o644
  );

  writeFile(join(stage, "DEBIAN", "conffiles"), "/etc/kenwise/server.env\n", 0o644);

  writeFile(
    join(stage, "DEBIAN", "postinst"),
    `#!/bin/sh
set -e
if command -v update-alternatives >/dev/null 2>&1; then
  update-alternatives --install /usr/bin/kenwise kenwise /usr/bin/kenwise-server 50
fi
if [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1; then
  systemctl daemon-reload || true
fi
`,
    0o755
  );

  writeFile(
    join(stage, "DEBIAN", "prerm"),
    `#!/bin/sh
set -e
if [ "$1" = "remove" ] && command -v update-alternatives >/dev/null 2>&1; then
  update-alternatives --remove kenwise /usr/bin/kenwise-server || true
fi
`,
    0o755
  );

  const outDeb = join(distDir, `kenwise-server_${version}_${arch}.deb`);
  run("dpkg-deb", ["--build", "--root-owner-group", stage, outDeb]);
  rmSync(stage, { recursive: true, force: true });
  console.log(`Built ${outDeb}`);
  return outDeb;
}

function buildDesktopDeb() {
  const electronDist = join(root, "apps", "desktop", "node_modules", "electron", "dist");
  if (!existsSync(join(electronDist, "electron"))) {
    throw new Error("Electron runtime missing. Run `npm --prefix apps/desktop install` before packaging desktop.");
  }

  const stage = join(distDir, "stage-desktop");
  rmSync(stage, { recursive: true, force: true });
  const optRoot = join(stage, "opt", "KenWise");
  copyEnginePayload(optRoot);
  bundleNodeRuntime(optRoot);
  copyDesktopPayload(optRoot, electronDist);

  const svgIcon = join(root, "apps", "desktop", "assets", "kenwise.svg");
  const pngIcon = join(root, "apps", "desktop", "assets", "kenwise.png");
  if (existsSync(svgIcon)) {
    const dest = join(stage, "usr", "share", "icons", "hicolor", "scalable", "apps", "kenwise.svg");
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(svgIcon, dest);
    chmodSync(dest, 0o644);
  }
  if (existsSync(pngIcon)) {
    const dest = join(stage, "usr", "share", "icons", "hicolor", "256x256", "apps", "kenwise.png");
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(pngIcon, dest);
    chmodSync(dest, 0o644);
  }

  writeFile(
    join(stage, "usr", "bin", "kenwise-desktop"),
    `#!/usr/bin/env bash
set -euo pipefail
APP_ROOT="/opt/KenWise"
ELECTRON="$APP_ROOT/electron/electron"
EXTRA_ARGS=()
if [ "\${KENWISE_ELECTRON_SANDBOX:-0}" != "1" ]; then
  SANDBOX="$APP_ROOT/electron/chrome-sandbox"
  if [ ! -u "$SANDBOX" ] || [ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null || echo 0)" = "1" ]; then
    EXTRA_ARGS+=(--no-sandbox)
  fi
fi
unset ELECTRON_RUN_AS_NODE
if [ -x "$APP_ROOT/runtime/node" ]; then
  export KENWISE_NODE_BIN="$APP_ROOT/runtime/node"
fi
export KENWISE_USE_XDG=1
exec "$ELECTRON" "$APP_ROOT/apps/desktop" "\${EXTRA_ARGS[@]}" "$@"
`,
    0o755
  );

  writeFile(
    join(stage, "usr", "share", "applications", "kenwise.desktop"),
    `[Desktop Entry]
Version=1.0
Name=KenWise
GenericName=Personal Chief-of-Staff
Comment=Personal Chief-of-Staff AI Assistant
Exec=/usr/bin/kenwise-desktop %u
Icon=kenwise
Terminal=false
Type=Application
Categories=Utility;
MimeType=x-scheme-handler/kenwise;
StartupWMClass=KenWise
StartupNotify=true
`,
    0o644
  );

  writeFile(
    join(stage, "DEBIAN", "control"),
    `Package: kenwise-desktop
Version: ${version}
Section: utils
Priority: optional
Architecture: ${arch}
Maintainer: KenWise <dev@kenwise.local>
Depends: bash, git, libgtk-3-0 | libgtk-3-0t64, libnss3, libasound2 | libasound2t64, libgbm1
Description: KenWise Desktop App (bundled Engine + Remote Client + Local PC Node)
 Batteries-included KenWise Desktop App. Runs the KenWise Engine locally out of
 the box using XDG user directories (~/.local/share/kenwise), or pairs with a
 remote kenwise-server via kenwise://connect and optionally runs a sandboxed
 local execution node.
`,
    0o644
  );

  writeFile(
    join(stage, "DEBIAN", "postinst"),
    `#!/bin/sh
set -e
if command -v update-alternatives >/dev/null 2>&1; then
  update-alternatives --install /usr/bin/kenwise kenwise /opt/KenWise/bin/kenwise 80
fi
if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database /usr/share/applications || true
fi
if command -v gtk-update-icon-cache >/dev/null 2>&1; then
  gtk-update-icon-cache -f -t /usr/share/icons/hicolor || true
fi
`,
    0o755
  );

  writeFile(
    join(stage, "DEBIAN", "prerm"),
    `#!/bin/sh
set -e
if [ "$1" = "remove" ] && command -v update-alternatives >/dev/null 2>&1; then
  update-alternatives --remove kenwise /opt/KenWise/bin/kenwise || true
fi
`,
    0o755
  );

  const outDeb = join(distDir, `kenwise-desktop_${version}_${arch}.deb`);
  run("dpkg-deb", ["--build", "--root-owner-group", stage, outDeb]);
  rmSync(stage, { recursive: true, force: true });
  console.log(`Built ${outDeb}`);
  return outDeb;
}

function buildAppImage() {
  const electronDist = join(root, "apps", "desktop", "node_modules", "electron", "dist");
  if (!existsSync(join(electronDist, "electron"))) {
    throw new Error("Electron runtime missing. Run `npm --prefix apps/desktop install` before packaging AppImage.");
  }

  const appDir = join(distDir, `KenWise-${version}-${arch}.AppDir`);
  rmSync(appDir, { recursive: true, force: true });
  const appRoot = join(appDir, "usr", "lib", "kenwise");
  copyEnginePayload(appRoot);
  bundleNodeRuntime(appRoot);
  copyDesktopPayload(appRoot, electronDist);

  mkdirSync(join(appDir, "usr", "bin"), { recursive: true });
  symlinkSync("../lib/kenwise/bin/kenwise", join(appDir, "usr", "bin", "kenwise"));

  const svgIcon = join(root, "apps", "desktop", "assets", "kenwise.svg");
  const pngIcon = join(root, "apps", "desktop", "assets", "kenwise.png");
  if (existsSync(svgIcon)) {
    cpSync(svgIcon, join(appDir, "kenwise.svg"));
    chmodSync(join(appDir, "kenwise.svg"), 0o644);
    const hicolorSvg = join(appDir, "usr", "share", "icons", "hicolor", "scalable", "apps", "kenwise.svg");
    mkdirSync(dirname(hicolorSvg), { recursive: true });
    cpSync(svgIcon, hicolorSvg);
    chmodSync(hicolorSvg, 0o644);
  }
  if (existsSync(pngIcon)) {
    cpSync(pngIcon, join(appDir, "kenwise.png"));
    chmodSync(join(appDir, "kenwise.png"), 0o644);
    cpSync(pngIcon, join(appDir, ".DirIcon"));
    chmodSync(join(appDir, ".DirIcon"), 0o644);
    const hicolorPng = join(appDir, "usr", "share", "icons", "hicolor", "256x256", "apps", "kenwise.png");
    mkdirSync(dirname(hicolorPng), { recursive: true });
    cpSync(pngIcon, hicolorPng);
    chmodSync(hicolorPng, 0o644);
  }

  const desktopEntry = `[Desktop Entry]
Version=1.0
Name=KenWise
GenericName=Personal Chief-of-Staff
Comment=Personal Chief-of-Staff AI Assistant
Exec=AppRun %u
Icon=kenwise
Terminal=false
Type=Application
Categories=Utility;
MimeType=x-scheme-handler/kenwise;
StartupWMClass=KenWise
StartupNotify=true
`;
  writeFile(join(appDir, "kenwise.desktop"), desktopEntry, 0o644);
  writeFile(join(appDir, "usr", "share", "applications", "kenwise.desktop"), desktopEntry, 0o644);

  writeFile(
    join(appDir, "AppRun"),
    `#!/usr/bin/env bash
set -euo pipefail
HERE="$(dirname "$(readlink -f "$0")")"
APP_ROOT="$HERE/usr/lib/kenwise"
ELECTRON="$APP_ROOT/electron/electron"
EXTRA_ARGS=()
if [ "\${KENWISE_ELECTRON_SANDBOX:-0}" != "1" ]; then
  SANDBOX="$APP_ROOT/electron/chrome-sandbox"
  if [ ! -u "$SANDBOX" ] || [ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null || echo 0)" = "1" ]; then
    EXTRA_ARGS+=(--no-sandbox)
  fi
fi
unset ELECTRON_RUN_AS_NODE
if [ -x "$APP_ROOT/runtime/node" ]; then
  export KENWISE_NODE_BIN="$APP_ROOT/runtime/node"
fi
export KENWISE_USE_XDG=1
exec "$ELECTRON" "$APP_ROOT/apps/desktop" "\${EXTRA_ARGS[@]}" "$@"
`,
    0o755
  );

  const outAppImage = join(distDir, `KenWise-${version}-${arch}.AppImage`);
  if (hasCommand("appimagetool")) {
    const appImageArch = arch === "arm64" ? "aarch64" : "x86_64";
    run("appimagetool", [appDir, outAppImage], { env: { ...process.env, ARCH: appImageArch } });
    console.log(`Built ${outAppImage}`);
    return outAppImage;
  }

  console.log(`Staged runnable AppDir at ${appDir} (appimagetool not found; install appimagetool to pack ${outAppImage})`);
  return appDir;
}

mkdirSync(distDir, { recursive: true });
if (buildServer) buildServerDeb();
if (buildDesktop) buildDesktopDeb();
if (buildAppImageFlag) buildAppImage();
