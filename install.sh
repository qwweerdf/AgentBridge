#!/bin/sh
# One-line installer for the `bridge` CLI (macOS / Linux; Git Bash on Windows).
#
#   Local checkout:   ./install.sh
#   Remote:           curl -fsSL <install.sh url> | sh
#
# What it does:
#   1. checks Node.js >= 22.15
#   2. copies the bundled single-file CLI (dist/bridge.mjs) to ~/.local/share/bridge/
#   3. creates the `bridge` launcher in ~/.local/bin/
#   4. adds ~/.local/bin to PATH in your shell rc file if it is not already there
#
# Overrides: BRIDGE_INSTALL_DIR, BRIDGE_BIN_DIR, BRIDGE_URL (raw url of bridge.mjs)

set -eu

INSTALL_DIR="${BRIDGE_INSTALL_DIR:-$HOME/.local/share/bridge}"
BIN_DIR="${BRIDGE_BIN_DIR:-$HOME/.local/bin}"
REPO_URL="${BRIDGE_URL:-https://raw.githubusercontent.com/qwweerdf/AgentBridge/main/dist/bridge.mjs}"

fail() { echo "bridge install: $*" >&2; exit 1; }

command -v node >/dev/null 2>&1 || fail "Node.js not found. Install Node.js 22 LTS first: https://nodejs.org"
node -e '
const [maj, min] = process.versions.node.split(".").map(Number);
process.exit(maj > 22 || (maj === 22 && min >= 15) ? 0 : 1);
' || fail "Node.js >= 22.15 is required (found $(node -v))."

mkdir -p "$INSTALL_DIR" "$BIN_DIR"

# Where does bridge.mjs come from?
SRC="$(cd "$(dirname "$0")" 2>/dev/null && pwd)/dist/bridge.mjs"
if [ -f "$SRC" ]; then
  cp "$SRC" "$INSTALL_DIR/bridge.mjs"
else
  command -v curl >/dev/null 2>&1 || fail "curl not found"
  curl -fsSL "$REPO_URL" -o "$INSTALL_DIR/bridge.mjs" || fail "failed to download $REPO_URL"
fi

# Launcher
cat > "$BIN_DIR/bridge" <<EOF
#!/bin/sh
exec node "$INSTALL_DIR/bridge.mjs" "\$@"
EOF
chmod +x "$BIN_DIR/bridge"

# PATH
add_path_line="export PATH=\"$BIN_DIR:\$PATH\"  # added by bridge installer"
case ":$PATH:" in
  *":$BIN_DIR:"*) in_path=1 ;;
  *) in_path=0 ;;
esac
# Only touch shell rc files for a real user install (not when BIN_DIR is overridden for testing)
if [ "$in_path" -eq 0 ] && [ "$BIN_DIR" = "$HOME/.local/bin" ] && [ -z "${BRIDGE_NO_RC:-}" ]; then
  for rc in "$HOME/.zshrc" "$HOME/.bashrc" "$HOME/.bash_profile"; do
    [ -f "$rc" ] || continue
    grep -qsF "$add_path_line" "$rc" || printf '\n%s\n' "$add_path_line" >> "$rc"
  done
  [ -f "$HOME/.zshrc" ] || [ -f "$HOME/.bashrc" ] || [ -f "$HOME/.bash_profile" ] || \
    printf '%s\n' "$add_path_line" > "$HOME/.profile"
fi

echo "bridge installed: $BIN_DIR/bridge"
if [ "$in_path" -eq 0 ]; then
  echo "Open a new terminal (or run: export PATH=\"$BIN_DIR:\$PATH\") and try: bridge --help"
else
  echo "Try: bridge --help"
fi
