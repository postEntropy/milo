#!/usr/bin/env bash
set -euo pipefail

DEFAULT_REPO="https://github.com/postEntropy/milo.git"
DEFAULT_BRANCH="main"

REPO_URL="${MILO_REPO_URL:-$DEFAULT_REPO}"
BRANCH="${MILO_BRANCH:-$DEFAULT_BRANCH}"
INSTALL_SERVICE="${MILO_SERVICE:-}"

if [[ "$(id -u)" -eq 0 ]]; then
  INSTALL_DIR="${MILO_INSTALL_DIR:-/opt/milo}"
  BIN_DIR="${MILO_BIN_DIR:-/usr/local/bin}"
else
  INSTALL_DIR="${MILO_INSTALL_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/milo}"
  BIN_DIR="${MILO_BIN_DIR:-$HOME/.local/bin}"
fi

usage() {
  cat <<'EOF'
Milo Blood installer (clones or updates from GitHub and builds the native binary)

Usage:
  install-blood.sh [--branch <ref>] [--service | --no-service] [--help]

Environment variables:
  MILO_REPO_URL     Git repository URL (default: https://github.com/postEntropy/milo.git)
  MILO_BRANCH       Branch or ref to install (default: main)
  MILO_INSTALL_DIR  Checkout and binary directory (default: ~/.local/share/milo, /opt/milo as root)
  MILO_BIN_DIR      Symlink directory on PATH (default: ~/.local/bin, /usr/local/bin as root)
  MILO_SERVICE      Set to 1 to install/enable milo-blood.service, 0 to skip
  BLOOD_TOOLCHAIN   Blood toolchain selector (default: local)
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --branch)
      if [[ $# -lt 2 || -z "$2" ]]; then
        echo "error: --branch requires a value" >&2
        exit 2
      fi
      BRANCH="$2"
      shift 2
      ;;
    --service)
      INSTALL_SERVICE=1
      shift
      ;;
    --no-service)
      INSTALL_SERVICE=0
      shift
      ;;
    --help|-h)
      usage
      exit 0
      ;;
    *)
      echo "error: unknown option '$1'" >&2
      usage >&2
      exit 2
      ;;
  esac
done

require_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "error: required command '$1' was not found on PATH" >&2
    if [[ "$1" == "blood" ]]; then
      echo "Install the Blood toolchain first (see https://github.com/postEntropy/milo/blob/main/blood/README.md)." >&2
    fi
    exit 1
  fi
}

require_cmd git
require_cmd blood

BLOOD_TOOLCHAIN="${BLOOD_TOOLCHAIN:-local}"
export BLOOD_TOOLCHAIN

if [[ -d "$INSTALL_DIR/.git" ]]; then
  if [[ -n "$(git -C "$INSTALL_DIR" status --porcelain)" ]]; then
    echo "error: '$INSTALL_DIR' has uncommitted local changes; commit or stash them before updating." >&2
    exit 1
  fi
  echo "Updating Milo in $INSTALL_DIR ($BRANCH)..."
  git -C "$INSTALL_DIR" fetch origin "$BRANCH"
  git -C "$INSTALL_DIR" checkout "$BRANCH"
  git -C "$INSTALL_DIR" merge --ff-only "origin/$BRANCH"
elif [[ -e "$INSTALL_DIR" ]]; then
  echo "error: '$INSTALL_DIR' exists and is not a git repository." >&2
  exit 1
else
  echo "Cloning Milo into $INSTALL_DIR ($BRANCH)..."
  mkdir -p "$(dirname "$INSTALL_DIR")"
  git clone --branch "$BRANCH" --single-branch "$REPO_URL" "$INSTALL_DIR"
fi

echo "Building native Blood binary (BLOOD_TOOLCHAIN=$BLOOD_TOOLCHAIN)..."
(cd "$INSTALL_DIR/blood" && blood build --release)

BUILT_BIN="$INSTALL_DIR/blood/milo_blood"
if [[ ! -f "$BUILT_BIN" ]]; then
  echo "error: expected built binary at '$BUILT_BIN' but it was not found." >&2
  exit 1
fi

mkdir -p "$BIN_DIR" "$INSTALL_DIR/blood"

TMP_PREV=""
TMP_NEW=""
cleanup() {
  [[ -n "$TMP_PREV" ]] && rm -f "$TMP_PREV"
  [[ -n "$TMP_NEW" ]] && rm -f "$TMP_NEW"
}
trap cleanup EXIT

if [[ -f "$INSTALL_DIR/milo" && ! -L "$INSTALL_DIR/milo" ]]; then
  TMP_PREV="$(mktemp "$INSTALL_DIR/milo.prev.XXXXXX")"
  cp -p "$INSTALL_DIR/milo" "$TMP_PREV"
  mv -f "$TMP_PREV" "$INSTALL_DIR/milo.prev"
  TMP_PREV=""
fi

TMP_NEW="$(mktemp "$INSTALL_DIR/milo.new.XXXXXX")"
install -m 755 "$BUILT_BIN" "$TMP_NEW"
mv -f "$TMP_NEW" "$INSTALL_DIR/milo"
TMP_NEW=""

ln -sfn "$INSTALL_DIR/milo" "$INSTALL_DIR/blood/milo-blood"
ln -sfn "$INSTALL_DIR/milo" "$BIN_DIR/milo"
ln -sfn "$INSTALL_DIR/milo" "$BIN_DIR/milo-blood"

if command -v systemctl >/dev/null 2>&1; then
  if [[ "$INSTALL_SERVICE" == "1" ]]; then
    echo "Installing and starting milo-blood.service..."
    "$BIN_DIR/milo" service install
  elif systemctl --user is-active --quiet milo-blood.service 2>/dev/null; then
    echo "Restarting running milo-blood.service..."
    systemctl --user try-restart milo-blood.service
  fi
fi

echo ""
echo "Milo Blood installed successfully:"
echo "  Binary:   $INSTALL_DIR/milo"
echo "  Commands: $BIN_DIR/milo, $BIN_DIR/milo-blood"
echo "  Next:     milo setup   (or: milo serve --allow-lan --port 7717)"
if [[ ":$PATH:" != *":$BIN_DIR:"* ]]; then
  echo "  Note:     add '$BIN_DIR' to your PATH to invoke 'milo' directly."
fi
