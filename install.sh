#!/usr/bin/env bash
# Installs KenWise on macOS or Linux:
#
#   curl -fsSL https://raw.githubusercontent.com/vulbsti/KenWise/main/install.sh | bash
#
# It puts KenWise in ~/.kenwise (KENWISE_HOME), installs its dependencies, builds the
# container its agents run in (if docker or podman is running), and links the `kenwise`
# command into ~/.local/bin (KENWISE_BIN_DIR). It never uses sudo and installs
# nothing system-wide. Run it again to update. Options (after `bash -s --`):
#   --desktop         install the Electron desktop app, build UI, and add Applications menu entry
#   --server          explicit headless/server-only install (alias: --headless)
#   --no-image        skip building the agent container
#   --place cloud     this is a machine you rent for KenWise, not your own computer
#                     (agents get a shared work folder instead of a read-only view
#                     of your home; see docs/configuration.md). Default: local.
set -euo pipefail

main() {
  local repo=${KENWISE_REPO:-https://github.com/vulbsti/KenWise}
  local home=${KENWISE_HOME:-$HOME/.kenwise}
  local bin_dir=${KENWISE_BIN_DIR:-$HOME/.local/bin}
  local need_node=22.19.0 build_image=yes install_desktop="" place=""
  while [ $# -gt 0 ]; do
    case $1 in
      --no-image) build_image="" ;;
      --desktop) install_desktop=yes ;;
      --server|--headless) install_desktop="" ;;
      --place) place=${2:-}; shift ;;
      --place=*) place=${1#--place=} ;;
      *) fail "Unknown option: $1" ;;
    esac
    shift
  done
  case $place in ""|local|cloud) ;; *) fail "--place is local or cloud, not $place" ;; esac

  case $(uname -s) in
    Darwin) os=macos ;;
    Linux) os=linux ;;
    *) fail "KenWise supports macOS and Linux for now. On Windows, use WSL2." ;;
  esac

  say "Checking what KenWise needs"
  command -v git >/dev/null 2>&1 || fail "git is missing. $(hint git)"
  command -v node >/dev/null 2>&1 || fail "Node.js $need_node or newer is missing. $(hint node)"
  local have_node
  have_node=$(node -p 'process.versions.node')
  version_ge "$have_node" "$need_node" || fail "KenWise needs Node.js $need_node or newer; you have $have_node. $(hint node)"
  ok "Node.js $have_node"
  local container_cli="" runtime_ok=""
  if [ -n "${EV_CONTAINER_CLI:-}" ]; then
    container_cli=$EV_CONTAINER_CLI
  elif command -v docker >/dev/null 2>&1; then
    container_cli=docker
  elif command -v podman >/dev/null 2>&1; then
    container_cli=podman
  fi
  if [ -n "$container_cli" ] && "$container_cli" info >/dev/null 2>&1; then
    runtime_ok=yes; ok "$container_cli is running"
  else
    local why="No docker or podman is installed"
    [ -n "$container_cli" ] && why="$container_cli is installed but not running (or your user cannot use it)"
    warn "$why. KenWise's agents run in a container, so KenWise can talk but not do work until docker or podman runs. $(hint container)"
  fi

  if [ -d "$home/.git" ]; then
    say "Updating KenWise in $home"
    git -C "$home" pull --ff-only --quiet || fail "Could not update $home (local changes?). Fix it there, or move it away and run this again."
  elif [ -e "$home" ]; then
    fail "$home exists but is not an KenWise checkout. Move it away, or set KENWISE_HOME to another folder."
  else
    say "Downloading KenWise to $home"
    git clone --quiet --depth 1 "$repo" "$home"
  fi

  say "Installing KenWise's dependencies"
  (cd "$home" && npm ci --omit=dev --no-audit --no-fund --loglevel=error)
  if [ -n "$install_desktop" ]; then
    say "Installing Electron desktop dependencies"
    (cd "$home" && npm --prefix apps/desktop install --no-audit --no-fund --loglevel=error)
    if ! electron_binary_exists "$home"; then
      say "Downloading Electron runtime"
      (cd "$home" && node "$home/apps/desktop/lib/desktop-install.mjs" ensure-electron --kenwise-home "$home")
      if ! electron_binary_exists "$home"; then
        fail "Electron binary failed to download. Check network access and run: node $home/apps/desktop/lib/desktop-install.mjs ensure-electron"
      fi
    fi
    ok "Electron runtime ready"

    say "Building KenWise desktop UI"
    (cd "$home" && npm --prefix apps/desktop run build)
    [ -f "$home/apps/desktop/renderer-dist/index.html" ] || fail "Desktop UI build did not produce apps/desktop/renderer-dist/index.html"
    ok "Desktop UI built"
  fi

  if [ ! -f "$home/.env" ]; then
    cp "$home/.env.example" "$home/.env"
    chmod 600 "$home/.env"
    ok "Settings file created: $home/.env"
  fi
  if [ -n "$place" ]; then
    grep -v '^[[:space:]]*EV_PLACE[[:space:]]*=' "$home/.env" >"$home/.env.new" || true
    echo "EV_PLACE=$place" >>"$home/.env.new"
    mv "$home/.env.new" "$home/.env"
    chmod 600 "$home/.env"
    ok "KenWise runs here as: $place"
  fi

  if [ -n "$build_image" ] && [ -n "$runtime_ok" ]; then
    say "Building the agent container (a few minutes the first time)"
    (cd "$home" && "$container_cli" build --quiet -t "${EV_OPENCLAW_IMAGE:-ev-openclaw}" docker/openclaw >/dev/null)
    ok "Agent container built"
  fi

  mkdir -p "$bin_dir"
  ln -sf "$home/bin/kenwise" "$bin_dir/kenwise"
  ok "Linked the kenwise command into $bin_dir"

  if [ -n "$install_desktop" ]; then
    say "Installing desktop launcher & icons"
    node "$home/apps/desktop/lib/desktop-install.mjs" install --bin-dir "$bin_dir"
    ok "Desktop launcher and icons installed"
  fi

  echo
  if [ -n "$install_desktop" ]; then
    echo "KenWise Desktop is installed. Next:"
    if grep -q '^OPENCODE_API=$' "$home/.env"; then echo "  Put your model key in $home/.env (OPENCODE_API=...)."; fi
    echo "  Open KenWise from your Applications menu, or run: kenwise"
    echo "  (For headless engine mode, run: kenwise server)"
  else
    echo "KenWise is installed. Next:"
    if grep -q '^OPENCODE_API=$' "$home/.env"; then echo "  Put your model key in $home/.env (OPENCODE_API=...)."; fi
    echo "  Run: kenwise start   (or install the desktop app with: install.sh --desktop)"
  fi
  if [ -z "$runtime_ok" ]; then echo "  Then start docker or podman and run: kenwise update   (builds the agent container)"; fi
  if grep -q '^EV_PLACE=cloud' "$home/.env"; then
    echo
    echo "KenWise listens only on this machine. To reach it from your own devices:"
    echo "  Tailscale:  tailscale serve --bg 4317   (then open the address it prints, with ?token= from kenwise status)"
    echo "  SSH:        ssh -N -L 4317:127.0.0.1:4317 <this machine>   (then open the kenwise status link on your computer)"
    echo "  Other proxy: set EV_ALLOWED_ORIGINS=https://your-host in $home/.env and run: kenwise restart"
  fi
  case ":$PATH:" in
    *":$bin_dir:"*) ;;
    *) echo; echo "$bin_dir is not on your PATH. Add this line to your shell profile, then open a new terminal:"
       echo "  export PATH=\"$bin_dir:\$PATH\"" ;;
  esac
}

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }
ok() { printf '  \033[32m✓\033[0m %s\n' "$*"; }
warn() { printf '  \033[33m!\033[0m %s\n' "$*"; }
fail() { printf '\n\033[31mx\033[0m %s\n' "$*" >&2; exit 1; }

# True when the Electron binary for the current OS is downloaded and ready.
electron_binary_exists() {
  local base=$1
  [ -x "$base/apps/desktop/node_modules/electron/dist/electron" ] \
    || [ -d "$base/apps/desktop/node_modules/electron/dist/Electron.app" ] \
    || [ -x "$base/apps/desktop/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron" ]
}

# True when version $1 >= $2 (both x.y.z).
version_ge() { [ "$(printf '%s\n%s\n' "$2" "$1" | sort -t. -k1,1n -k2,2n -k3,3n | head -n 1)" = "$2" ]; }

hint() {
  case "$os:$1" in
    macos:git) echo "Install it with: xcode-select --install" ;;
    macos:node) echo "Install it with: brew install node (https://brew.sh), or from https://nodejs.org" ;;
    macos:container) echo "Install and start Docker Desktop, OrbStack or colima." ;;
    linux:git) echo "Install it with your package manager, e.g. sudo apt install git" ;;
    linux:node) echo "Install it from https://nodejs.org/en/download (nvm or fnm work too)." ;;
    linux:container) echo "Install Docker Engine (https://docs.docker.com/engine/install/) or Podman, and make sure your user can run it." ;;
  esac
}

main "$@"
