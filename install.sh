#!/bin/sh
# One-line installer for the `bridge` CLI (macOS / Linux; Git Bash on Windows).
#
#   curl -fsSL https://raw.githubusercontent.com/qwweerdf/AgentBridge/main/install.sh | sh
#   or from a local checkout: ./install.sh
#
# What it does:
#   1. finds Node.js >= 22.15; if missing (or too old), downloads the official
#      Node.js 22 binary into ~/.local/share/bridge/runtime/ — no sudo, no system changes
#   2. copies the bundled single-file CLI (bridge.mjs) to ~/.local/share/bridge/
#   3. creates the `bridge` launcher in ~/.local/bin/
#   4. adds ~/.local/bin to PATH in your shell rc file if it is not already there
#
# Overrides: BRIDGE_INSTALL_DIR, BRIDGE_BIN_DIR, BRIDGE_URL, BRIDGE_NODE_VERSION

set -eu

INSTALL_DIR="${BRIDGE_INSTALL_DIR:-$HOME/.local/share/bridge}"
BIN_DIR="${BRIDGE_BIN_DIR:-$HOME/.local/bin}"
REPO_URL="${BRIDGE_URL:-https://raw.githubusercontent.com/qwweerdf/AgentBridge/main/dist/bridge.mjs}"
NODE_VERSION="${BRIDGE_NODE_VERSION:-v22.22.0}"

fail() { echo "bridge install: $*" >&2; exit 1; }

node_ok() {
  "$1" -e '
const [maj, min] = process.versions.node.split(".").map(Number);
process.exit(maj > 22 || (maj === 22 && min >= 15) ? 0 : 1);
' >/dev/null 2>&1
}

download() { # url dest
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL "$1" -o "$2"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$2" "$1"
  else
    fail "need curl or wget to download $1"
  fi
}

mkdir -p "$INSTALL_DIR" "$BIN_DIR"

# --- 1. Node.js ---
NODE_CMD="node"
if command -v node >/dev/null 2>&1 && node_ok node; then
  : # system node is fine
else
  case "$(uname -s)" in
    Darwin) os="darwin" ;;
    Linux) os="linux" ;;
    *) fail "unsupported OS $(uname -s); on Windows use install.ps1" ;;
  esac
  case "$(uname -m)" in
    arm64|aarch64) arch="arm64" ;;
    x86_64|amd64) arch="x64" ;;
    *) fail "unsupported CPU architecture $(uname -m)" ;;
  esac
  node_dir="$INSTALL_DIR/runtime/node-$NODE_VERSION-$os-$arch"
  if [ ! -x "$node_dir/bin/node" ]; then
    echo "Node.js >= 22.15 not found — downloading Node.js $NODE_VERSION ($os-$arch)..."
    tarball="$INSTALL_DIR/runtime/node-$NODE_VERSION-$os-$arch.tar.gz"
    mkdir -p "$INSTALL_DIR/runtime"
    download "https://nodejs.org/dist/$NODE_VERSION/node-$NODE_VERSION-$os-$arch.tar.gz" "$tarball" \
      || fail "failed to download Node.js $NODE_VERSION"
    tar -xzf "$tarball" -C "$INSTALL_DIR/runtime" || fail "failed to extract Node.js"
    rm -f "$tarball"
  fi
  NODE_CMD="$node_dir/bin/node"
  node_ok "$NODE_CMD" || fail "downloaded Node.js at $NODE_CMD failed the version check"
fi

# --- 2. bridge.mjs ---
SRC="$(cd "$(dirname "$0")" 2>/dev/null && pwd)/dist/bridge.mjs"
if [ -f "$SRC" ]; then
  cp "$SRC" "$INSTALL_DIR/bridge.mjs"
else
  download "$REPO_URL" "$INSTALL_DIR/bridge.mjs" || fail "failed to download $REPO_URL"
fi

# --- 3. launcher ---
cat > "$BIN_DIR/bridge" <<EOF
#!/bin/sh
exec "$NODE_CMD" "$INSTALL_DIR/bridge.mjs" "\$@"
EOF
chmod +x "$BIN_DIR/bridge"

# --- 4. PATH ---
in_path=0
case ":$PATH:" in
  *":$BIN_DIR:"*) in_path=1 ;;
esac
if [ "$in_path" -eq 0 ]; then
  add_path_line="export PATH=\"$BIN_DIR:\$PATH\"  # added by bridge installer"
  # Only touch shell rc files for a real user install (not when BIN_DIR is overridden for testing)
  if [ "$BIN_DIR" = "$HOME/.local/bin" ] && [ -z "${BRIDGE_NO_RC:-}" ]; then
    found_rc=0
    for rc in "$HOME/.zshrc" "$HOME/.bashrc" "$HOME/.bash_profile"; do
      [ -f "$rc" ] || continue
      found_rc=1
      grep -qsF "$add_path_line" "$rc" || printf '\n%s\n' "$add_path_line" >> "$rc"
    done
    [ "$found_rc" -eq 1 ] || printf '%s\n' "$add_path_line" > "$HOME/.profile"
  fi
fi

echo "bridge installed: $BIN_DIR/bridge (node: $NODE_CMD)"
if [ "$in_path" -eq 0 ]; then
  echo "Open a new terminal (or run: export PATH=\"$BIN_DIR:\$PATH\") and try: bridge --help"
else
  echo "Try: bridge --help"
fi
