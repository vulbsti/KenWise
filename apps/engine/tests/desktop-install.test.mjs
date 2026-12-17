import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { installDesktopIntegration, uninstallDesktopIntegration } from "../../desktop/lib/desktop-install.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "kenwise-desktop-install-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("Linux desktop entry and icons install and uninstall cleanly in temp XDG dir", () => {
  withTempDir((tmp) => {
    const homeDir = join(tmp, "home");
    const xdgDataHome = join(tmp, "xdg-data");
    const binDir = join(homeDir, ".local", "bin");
    const calls = [];

    const result = installDesktopIntegration({
      kenwiseHome: root,
      binDir,
      homeDir,
      platform: "linux",
      env: { XDG_DATA_HOME: xdgDataHome },
      runCommand: (cmd, args) => {
        calls.push([cmd, args]);
        return { ok: true };
      },
    });

    assert.equal(result.installed, true);
    assert.equal(result.schemeRegistered, true);
    assert.equal(result.desktopFile, join(xdgDataHome, "applications", "kenwise.desktop"));
    assert.equal(result.iconPaths.length, 2);

    const svgPath = join(xdgDataHome, "icons", "hicolor", "scalable", "apps", "kenwise.svg");
    const pngPath = join(xdgDataHome, "icons", "hicolor", "256x256", "apps", "kenwise.png");
    assert.equal(existsSync(svgPath), true);
    assert.equal(existsSync(pngPath), true);
    assert.equal(existsSync(result.desktopFile), true);

    const desktopContent = readFileSync(result.desktopFile, "utf8");
    assert.match(desktopContent, /^Name=KenWise$/m);
    assert.match(desktopContent, /^GenericName=Personal Chief-of-Staff$/m);
    assert.match(desktopContent, /^Comment=Personal Chief-of-Staff AI Assistant$/m);
    assert.match(desktopContent, new RegExp(`^Exec=${binDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/kenwise desktop %u$`, "m"));
    assert.match(desktopContent, /^Icon=kenwise$/m);
    assert.match(desktopContent, /^Terminal=false$/m);
    assert.match(desktopContent, /^Type=Application$/m);
    assert.match(desktopContent, /^Categories=Utility;$/m);
    assert.match(desktopContent, /^MimeType=x-scheme-handler\/kenwise;$/m);
    assert.match(desktopContent, /^StartupWMClass=KenWise$/m);
    assert.match(desktopContent, /^StartupNotify=true$/m);

    assert.deepEqual(
      calls.map(([cmd]) => cmd),
      ["update-desktop-database", "gtk-update-icon-cache", "xdg-mime"]
    );

    // Best-effort helper failure must not throw or fail install
    const resilient = installDesktopIntegration({
      kenwiseHome: root,
      binDir,
      homeDir,
      platform: "linux",
      env: { XDG_DATA_HOME: xdgDataHome },
      runCommand: () => {
        throw new Error("missing binary");
      },
    });
    assert.equal(resilient.installed, true);
    assert.equal(resilient.schemeRegistered, false);

    const removed = uninstallDesktopIntegration({
      homeDir,
      platform: "linux",
      env: { XDG_DATA_HOME: xdgDataHome },
      runCommand: () => ({ ok: true }),
    });
    assert.equal(removed.uninstalled, true);
    assert.equal(removed.removed.length, 3);
    assert.equal(existsSync(result.desktopFile), false);
    assert.equal(existsSync(svgPath), false);
    assert.equal(existsSync(pngPath), false);
  });
});

test("macOS .app bundle installs and uninstalls cleanly in temp HOME", () => {
  withTempDir((tmp) => {
    const homeDir = join(tmp, "home");
    const binDir = join(homeDir, ".local", "bin");

    const result = installDesktopIntegration({
      kenwiseHome: root,
      binDir,
      homeDir,
      platform: "darwin",
      env: {},
      runCommand: () => ({ ok: true }),
    });

    const appDir = join(homeDir, "Applications", "KenWise.app");
    const plistPath = join(appDir, "Contents", "Info.plist");
    const launcherPath = join(appDir, "Contents", "MacOS", "KenWise");

    assert.equal(result.installed, true);
    assert.equal(result.desktopFile, appDir);
    assert.equal(existsSync(plistPath), true);
    assert.equal(existsSync(launcherPath), true);

    const plist = readFileSync(plistPath, "utf8");
    assert.match(plist, /<key>CFBundleURLSchemes<\/key>/);
    assert.match(plist, /<string>kenwise<\/string>/);
    assert.match(plist, /<key>CFBundleExecutable<\/key>\s*<string>KenWise<\/string>/);

    const launcher = readFileSync(launcherPath, "utf8");
    assert.match(launcher, new RegExp(`exec "${binDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/kenwise" desktop "\\$@"`));
    assert.notEqual(statSync(launcherPath).mode & 0o111, 0, "macOS launcher must be executable");

    const removed = uninstallDesktopIntegration({
      homeDir,
      platform: "darwin",
      env: {},
      runCommand: () => ({ ok: true }),
    });
    assert.equal(removed.uninstalled, true);
    assert.equal(existsSync(appDir), false);
  });
});

test("kenwise.png has valid PNG header and 256x256 dimensions, and kenwise.svg is valid", () => {
  const pngPath = join(root, "apps", "desktop", "assets", "kenwise.png");
  const svgPath = join(root, "apps", "desktop", "assets", "kenwise.svg");
  const png = readFileSync(pngPath);
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  assert.equal(png.subarray(0, 8).equals(signature), true, "PNG signature mismatch");
  assert.equal(png.subarray(12, 16).toString("ascii"), "IHDR", "First chunk must be IHDR");
  assert.equal(png.readUInt32BE(16), 256, "PNG width must be 256");
  assert.equal(png.readUInt32BE(20), 256, "PNG height must be 256");

  const svg = readFileSync(svgPath, "utf8");
  assert.match(svg, /^<svg\b/);
  assert.match(svg, /viewBox="0 0 256 256"/);
  assert.match(svg, /<\/svg>\s*$/);
});

test("bin/kenwise and install.sh pass bash syntax check", () => {
  execFileSync("bash", ["-n", join(root, "bin", "kenwise")], { stdio: "pipe" });
  execFileSync("bash", ["-n", join(root, "install.sh")], { stdio: "pipe" });
});
