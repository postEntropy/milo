#!/usr/bin/env bash
set -euo pipefail

DEFAULT_REPO="https://github.com/postEntropy/milo.git"
DEFAULT_BRANCH="main"
MIN_NODE_MAJOR=22
MIN_NODE_MINOR=13

REPO_URL="${MILO_REPO_URL:-$DEFAULT_REPO}"
BRANCH="${MILO_BRANCH:-$DEFAULT_BRANCH}"
INSTALL_SERVICE="${MILO_SERVICE:-}"
IMPORT_ARCHIVE="${MILO_IMPORT_ARCHIVE:-}"

IS_WINDOWS=0
case "$(uname -s 2>/dev/null || echo "")" in
  MINGW*|MSYS*|CYGWIN*) IS_WINDOWS=1 ;;
esac

to_posix_path() {
  if [[ "$IS_WINDOWS" -eq 1 ]] && command -v cygpath >/dev/null 2>&1; then
    cygpath -u "$1"
  else
    printf '%s\n' "$1"
  fi
}

to_native_path() {
  if [[ "$IS_WINDOWS" -eq 1 ]] && command -v cygpath >/dev/null 2>&1; then
    cygpath -w "$1"
  else
    printf '%s\n' "$1"
  fi
}

if [[ "$IS_WINDOWS" -eq 1 ]]; then
  if [[ -n "${MILO_INSTALL_DIR:-}" ]]; then
    INSTALL_DIR="$(to_posix_path "$MILO_INSTALL_DIR")"
  elif [[ -n "${LOCALAPPDATA:-}" ]]; then
    INSTALL_DIR="$(to_posix_path "$LOCALAPPDATA")/milo"
  else
    INSTALL_DIR="${HOME}/.local/share/milo"
  fi
  if [[ -n "${MILO_BIN_DIR:-}" ]]; then
    BIN_DIR="$(to_posix_path "$MILO_BIN_DIR")"
  else
    BIN_DIR="${HOME}/.local/bin"
  fi
elif [[ "$(id -u)" -eq 0 ]]; then
  INSTALL_DIR="${MILO_INSTALL_DIR:-/opt/milo}"
  BIN_DIR="${MILO_BIN_DIR:-/usr/local/bin}"
else
  INSTALL_DIR="${MILO_INSTALL_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/milo}"
  BIN_DIR="${MILO_BIN_DIR:-$HOME/.local/bin}"
fi

usage() {
  cat <<'EOF'
Milo installer (clones or updates from GitHub and builds CLI + Web UI)

Usage:
  curl -fsSL https://raw.githubusercontent.com/postEntropy/milo/main/install.sh | bash
  curl -fsSL https://raw.githubusercontent.com/postEntropy/milo/main/install.sh | bash -s -- [options]

Options:
  --dir <path>      Install directory (default: ~/.local/share/milo, /opt/milo as root, or %LOCALAPPDATA%\milo on Windows)
  --bin-dir <path>  Executable directory (default: ~/.local/bin, or /usr/local/bin as root)
  --branch <ref>    Git branch to install/update (default: main)
  --repo <url>      Git repository URL (default: https://github.com/postEntropy/milo.git)
  --import <path>   Restore an exported backup archive (.tar.gz) instead of running fresh setup
  --service         Install and start milo serve as a background service without prompting
  --no-service      Skip the background service prompt
  -h, --help        Show this help

Environment variables:
  MILO_INSTALL_DIR, MILO_BIN_DIR, MILO_BRANCH, MILO_REPO_URL, MILO_IMPORT_ARCHIVE, MILO_SERVICE
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dir)
      [[ $# -ge 2 ]] || { echo "Error: --dir requires a value." >&2; exit 1; }
      INSTALL_DIR="$(to_posix_path "$2")"
      shift 2
      ;;
    --bin-dir)
      [[ $# -ge 2 ]] || { echo "Error: --bin-dir requires a value." >&2; exit 1; }
      BIN_DIR="$(to_posix_path "$2")"
      shift 2
      ;;
    --branch)
      [[ $# -ge 2 ]] || { echo "Error: --branch requires a value." >&2; exit 1; }
      BRANCH="$2"
      shift 2
      ;;
    --repo)
      [[ $# -ge 2 ]] || { echo "Error: --repo requires a value." >&2; exit 1; }
      REPO_URL="$2"
      shift 2
      ;;
    --import)
      [[ $# -ge 2 ]] || { echo "Error: --import requires a value." >&2; exit 1; }
      IMPORT_ARCHIVE="$2"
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
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

require_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "Error: '$1' is required but was not found on PATH." >&2
    exit 1
  fi
}

node_version_ok() {
  if ! command -v node >/dev/null 2>&1; then
    return 1
  fi
  local raw major minor
  raw="$(node -p "process.versions.node" 2>/dev/null | tr -d '\r' || true)"
  [[ -n "$raw" ]] || return 1
  major="${raw%%.*}"
  minor="${raw#*.}"
  minor="${minor%%.*}"
  (( major > MIN_NODE_MAJOR || (major == MIN_NODE_MAJOR && minor >= MIN_NODE_MINOR) ))
}

check_node_version() {
  local raw major minor
  raw="$(node -p "process.versions.node" | tr -d '\r')"
  major="${raw%%.*}"
  minor="${raw#*.}"
  minor="${minor%%.*}"
  if (( major < MIN_NODE_MAJOR || (major == MIN_NODE_MAJOR && minor < MIN_NODE_MINOR) )); then
    echo "Error: Node.js >= ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.0 is required (found ${raw})." >&2
    echo "Milo requires node:sqlite, which is built into Node.js 22.13+ and 24+." >&2
    exit 1
  fi
}

run_privileged() {
  if [[ "$(id -u)" -eq 0 ]]; then
    "$@"
  elif command -v sudo >/dev/null 2>&1; then
    sudo "$@"
  else
    echo "Error: root privileges or 'sudo' are required to install system packages." >&2
    exit 1
  fi
}

install_git() {
  echo "[0/5] Installing missing prerequisite: git..."
  local os_name
  os_name="$(uname -s 2>/dev/null || echo "")"
  if [[ "$IS_WINDOWS" -eq 1 ]]; then
    if command -v winget.exe >/dev/null 2>&1; then
      winget.exe install --id Git.Git --exact --accept-package-agreements --accept-source-agreements --silent
      return
    fi
    echo "Error: 'git' is required. Install Git for Windows (winget install Git.Git) and re-run." >&2
    exit 1
  elif [[ "$os_name" == "Darwin" ]]; then
    if command -v brew >/dev/null 2>&1; then
      brew install git
      return
    fi
    echo "Installing Xcode Command Line Tools (provides git)..."
    xcode-select --install || true
    echo "Complete the Xcode Command Line Tools prompt, then re-run this installer." >&2
    exit 1
  else
    if command -v apt-get >/dev/null 2>&1; then
      run_privileged apt-get update -qq
      run_privileged apt-get install -y git
    elif command -v dnf >/dev/null 2>&1; then
      run_privileged dnf install -y git
    elif command -v yum >/dev/null 2>&1; then
      run_privileged yum install -y git
    elif command -v pacman >/dev/null 2>&1; then
      run_privileged pacman -Sy --noconfirm git
    elif command -v apk >/dev/null 2>&1; then
      run_privileged apk add --no-cache git
    elif command -v zypper >/dev/null 2>&1; then
      run_privileged zypper --non-interactive install git
    else
      echo "Error: could not install 'git' automatically (unsupported package manager). Install git manually and re-run." >&2
      exit 1
    fi
  fi
}

install_node() {
  if command -v node >/dev/null 2>&1 && ! node_version_ok; then
    echo "[0/5] Upgrading Node.js to >= ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}..."
  else
    echo "[0/5] Installing missing prerequisite: Node.js (>= ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR})..."
  fi

  local os_name
  os_name="$(uname -s 2>/dev/null || echo "")"

  if [[ "$IS_WINDOWS" -eq 1 ]]; then
    if command -v winget.exe >/dev/null 2>&1; then
      if command -v node >/dev/null 2>&1; then
        winget.exe upgrade --id OpenJS.NodeJS.LTS --exact --accept-package-agreements --accept-source-agreements --silent || \
          winget.exe install --id OpenJS.NodeJS.LTS --exact --accept-package-agreements --accept-source-agreements --silent
      else
        winget.exe install --id OpenJS.NodeJS.LTS --exact --accept-package-agreements --accept-source-agreements --silent
      fi
      local win_node_dir
      win_node_dir="$(to_posix_path "${ProgramFiles:-C:\\Program Files}\\nodejs")"
      if [[ -d "$win_node_dir" ]]; then
        export PATH="${win_node_dir}:${PATH}"
      fi
      return
    fi
    echo "Error: Node.js >= ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR} is required. Install it (winget install OpenJS.NodeJS.LTS) and re-run." >&2
    exit 1
  fi

  if [[ "$os_name" == "Darwin" ]] && command -v brew >/dev/null 2>&1; then
    if brew list node >/dev/null 2>&1; then
      brew upgrade node || true
    else
      brew install node
    fi
    return
  fi

  local os_tag arch_raw arch_tag
  case "$os_name" in
    Linux) os_tag="linux" ;;
    Darwin) os_tag="darwin" ;;
    *)
      echo "Error: automatic Node.js installation is not supported on OS '${os_name}'." >&2
      exit 1
      ;;
  esac

  arch_raw="$(uname -m 2>/dev/null || echo "")"
  case "$arch_raw" in
    x86_64|amd64) arch_tag="x64" ;;
    aarch64|arm64) arch_tag="arm64" ;;
    armv7l) arch_tag="armv7l" ;;
    *)
      echo "Error: unsupported CPU architecture '${arch_raw}' for automatic Node.js install." >&2
      exit 1
      ;;
  esac

  require_cmd curl
  require_cmd tar

  local base_url="https://nodejs.org/dist/latest-v22.x"
  local tarball
  tarball="$(curl -fsSL "${base_url}/SHASUMS256.txt" | awk -v pat="node-v22\\.[0-9]+\\.[0-9]+-${os_tag}-${arch_tag}\\.tar\\.gz$" '$2 ~ pat { print $2; exit }')"
  if [[ -z "$tarball" ]]; then
    echo "Error: could not find a Node.js v22 archive for ${os_tag}-${arch_tag}." >&2
    exit 1
  fi

  local node_install_dir
  if [[ "$(id -u)" -eq 0 ]]; then
    node_install_dir="/usr/local/lib/nodejs/node-v22"
  else
    node_install_dir="${XDG_DATA_HOME:-$HOME/.local/share}/milo/node"
  fi

  local tmp_tar
  tmp_tar="$(mktemp)"
  curl -fsSL "${base_url}/${tarball}" -o "$tmp_tar"
  rm -rf "$node_install_dir"
  mkdir -p "$node_install_dir" "$BIN_DIR"
  tar -xzf "$tmp_tar" -C "$node_install_dir" --strip-components=1
  rm -f "$tmp_tar"

  export PATH="${node_install_dir}/bin:${PATH}"
  ln -sf "${node_install_dir}/bin/node" "${BIN_DIR}/node"
  ln -sf "${node_install_dir}/bin/npm" "${BIN_DIR}/npm"
  ln -sf "${node_install_dir}/bin/npx" "${BIN_DIR}/npx"
}

write_wrapper() {
  local name="$1"
  local target="$2"
  local node_bin="$3"
  local dest="${BIN_DIR}/${name}"
  cat >"$dest" <<EOF
#!/usr/bin/env sh
set -eu
if [ -x "${node_bin}" ]; then
  exec "${node_bin}" "${target}" "\$@"
fi
exec node "${target}" "\$@"
EOF
  chmod 0755 "$dest"

  if [[ "$IS_WINDOWS" -eq 1 ]]; then
    local node_win target_win cmd_dest
    node_win="$(to_native_path "$node_bin")"
    if [[ ! "$node_win" =~ \.exe$ && -f "${node_bin}.exe" ]]; then
      node_win="${node_win}.exe"
    fi
    target_win="$(to_native_path "$target")"
    cmd_dest="${BIN_DIR}/${name}.cmd"
    printf '@echo off\r\nif exist "%s" (\r\n  "%s" "%s" %%*\r\n) else (\r\n  node "%s" %%*\r\n)\r\n' \
      "$node_win" "$node_win" "$target_win" "$target_win" >"$cmd_dest"
  fi
}

if ! command -v git >/dev/null 2>&1; then
  install_git
fi
require_cmd git

if ! node_version_ok || ! command -v npm >/dev/null 2>&1; then
  install_node
fi
require_cmd node
require_cmd npm
check_node_version

NODE_BIN="$(command -v node)"
mkdir -p "$(dirname "$INSTALL_DIR")" "$BIN_DIR"

if [[ -d "${INSTALL_DIR}/.git" ]]; then
  echo "[1/5] Updating Milo in ${INSTALL_DIR} (branch: ${BRANCH})..."
  if [[ -n "$(git -C "$INSTALL_DIR" status --porcelain)" ]]; then
    echo "Error: ${INSTALL_DIR} has uncommitted local changes. Commit or stash them first." >&2
    exit 1
  fi
  git -C "$INSTALL_DIR" fetch origin "$BRANCH" --tags
  if git -C "$INSTALL_DIR" show-ref --verify --quiet "refs/heads/${BRANCH}"; then
    git -C "$INSTALL_DIR" checkout "$BRANCH"
  else
    git -C "$INSTALL_DIR" checkout -B "$BRANCH" "origin/${BRANCH}"
  fi
  git -C "$INSTALL_DIR" pull --ff-only origin "$BRANCH"
elif [[ -e "$INSTALL_DIR" && -n "$(ls -A "$INSTALL_DIR" 2>/dev/null || true)" ]]; then
  echo "Error: ${INSTALL_DIR} exists and is not a git repository." >&2
  exit 1
else
  echo "[1/5] Cloning Milo (${BRANCH}) into ${INSTALL_DIR}..."
  git clone --branch "$BRANCH" "$REPO_URL" "$INSTALL_DIR"
fi

# Keep devDependencies even if NODE_ENV=production is set in the shell.
export NODE_ENV=development

NATIVE_INSTALL_DIR="$(to_native_path "$INSTALL_DIR")"
NATIVE_WEB_DIR="$(to_native_path "${INSTALL_DIR}/web")"

echo "[2/5] Installing CLI dependencies..."
if [[ -f "${INSTALL_DIR}/package-lock.json" ]]; then
  npm --prefix "$NATIVE_INSTALL_DIR" ci --include=dev --no-audit --no-fund --loglevel=info
else
  npm --prefix "$NATIVE_INSTALL_DIR" install --include=dev --no-audit --no-fund --loglevel=info
fi

echo "[3/5] Building CLI..."
npm --prefix "$NATIVE_INSTALL_DIR" run build

echo "[4/5] Installing Web UI dependencies..."
if [[ -f "${INSTALL_DIR}/web/package-lock.json" ]]; then
  npm --prefix "$NATIVE_WEB_DIR" ci --include=dev --no-audit --no-fund --loglevel=info
else
  npm --prefix "$NATIVE_WEB_DIR" install --include=dev --no-audit --no-fund --loglevel=info
fi

echo "[5/5] Building Web UI..."
npm --prefix "$NATIVE_WEB_DIR" run build

write_wrapper "milo" "${INSTALL_DIR}/dist/bin/cli.js" "$NODE_BIN"
write_wrapper "milo-web" "${INSTALL_DIR}/dist/bin/web.js" "$NODE_BIN"
"${BIN_DIR}/milo" completions install >/dev/null 2>&1 || true

VERSION_STR="$("${BIN_DIR}/milo" --version | tr -d '\r')"
echo ""
echo "Installed Milo ${VERSION_STR}"
echo "  Source:  ${NATIVE_INSTALL_DIR}"
if [[ "$IS_WINDOWS" -eq 1 ]]; then
  echo "  Command: $(to_native_path "${BIN_DIR}/milo.cmd")"
  echo "  Web UI:  $(to_native_path "${BIN_DIR}/milo-web.cmd")"
else
  echo "  Command: ${BIN_DIR}/milo"
  echo "  Web UI:  ${BIN_DIR}/milo-web"
fi

HAS_TTY=0
if [[ -r /dev/tty ]] && (exec </dev/tty) 2>/dev/null; then
  HAS_TTY=1
fi

HAS_NODE_TTY=0
if [[ "$HAS_TTY" -eq 1 ]]; then
  if [[ "$IS_WINDOWS" -eq 1 ]]; then
    if "$NODE_BIN" -e "process.exit(process.stdin.isTTY ? 0 : 1)" </dev/tty 2>/dev/null; then
      HAS_NODE_TTY=1
    fi
  else
    HAS_NODE_TTY=1
  fi
fi

MILO_HOME_DIR="$(to_posix_path "${MILO_HOME:-$HOME/.milo}")"
CONFIG_FILE="${MILO_HOME_DIR}/config.yml"
if [[ -n "$IMPORT_ARCHIVE" ]]; then
  echo ""
  echo "Importing Milo installation from ${IMPORT_ARCHIVE}..."
  IMPORT_PATH="$(to_posix_path "$IMPORT_ARCHIVE")"
  if [[ "$HAS_TTY" -eq 1 ]]; then
    "${BIN_DIR}/milo" import "$IMPORT_PATH" </dev/tty
  else
    "${BIN_DIR}/milo" import "$IMPORT_PATH" --yes
  fi
elif [[ ! -f "$CONFIG_FILE" ]]; then
  if [[ "$HAS_NODE_TTY" -eq 1 ]]; then
    echo ""
    echo "No Milo config found at ${CONFIG_FILE}."
    echo "How would you like to set up Milo?"
    echo "  [1] Fresh install (run 'milo setup') [default]"
    echo "  [2] Import an existing installation ('milo import')"
    echo "  [3] Skip for now"
    while true; do
      printf "Choice [1]: "
      read -r setup_reply </dev/tty || setup_reply=""
      case "$setup_reply" in
        ""|1|[fF]|[fF][rR][eE][sS][hH])
          "${BIN_DIR}/milo" setup </dev/tty
          break
          ;;
        2|[iI]|[iI][mM][pP][oO][rR][tT])
          while true; do
            echo ""
            printf "Path to backup archive (.tar.gz, or Enter to go back): "
            read -r archive_reply </dev/tty || archive_reply=""
            archive_reply="${archive_reply#"${archive_reply%%[![:space:]]*}"}"
            archive_reply="${archive_reply%"${archive_reply##*[![:space:]]}"}"
            if [[ "$archive_reply" == \"*\" && "$archive_reply" == *\" && ${#archive_reply} -ge 2 ]]; then
              archive_reply="${archive_reply:1:${#archive_reply}-2}"
            elif [[ "$archive_reply" == \'*\' && "$archive_reply" == *\' && ${#archive_reply} -ge 2 ]]; then
              archive_reply="${archive_reply:1:${#archive_reply}-2}"
            fi
            if [[ -z "$archive_reply" ]]; then
              break
            fi
            if [[ "$archive_reply" == "~/"* ]]; then
              archive_reply="${HOME}/${archive_reply#\~/}"
            elif [[ "$archive_reply" == "~" ]]; then
              archive_reply="$HOME"
            fi
            archive_reply="$(to_posix_path "$archive_reply")"
            if "${BIN_DIR}/milo" import "$archive_reply" </dev/tty; then
              break 2
            fi
            echo "Could not import '${archive_reply}'. Check the path and try again, or press Enter to go back."
          done
          ;;
        3|[nN]|[nN][oO]|[sS]|[sS][kK][iI][pP])
          break
          ;;
        *)
          echo "Please enter 1, 2, or 3."
          ;;
      esac
    done
  elif [[ "$HAS_TTY" -eq 1 && "$IS_WINDOWS" -eq 1 ]]; then
    echo ""
    echo "No Milo config found at $(to_native_path "$CONFIG_FILE")."
    echo "Run 'milo setup' for a fresh setup, or 'milo import <archive.tar.gz>' to restore a backup."
  fi
fi

if [[ -z "$INSTALL_SERVICE" ]]; then
  if [[ "$HAS_TTY" -eq 1 ]]; then
    echo ""
    printf "Install and start 'milo serve' as a background service? [y/N] "
    read -r service_reply </dev/tty || service_reply=""
    case "$service_reply" in
      [yY]|[yY][eE][sS]) INSTALL_SERVICE=1 ;;
      *) INSTALL_SERVICE=0 ;;
    esac
  else
    INSTALL_SERVICE=0
  fi
fi

if [[ "$INSTALL_SERVICE" == "1" || "$INSTALL_SERVICE" == "true" ]]; then
  echo ""
  echo "Installing background service..."
  if [[ "$IS_WINDOWS" -eq 0 && "$(id -u)" -eq 0 ]]; then
    "${BIN_DIR}/milo" service install --system
  else
    "${BIN_DIR}/milo" service install
  fi
fi

case ":${PATH}:" in
  *":${BIN_DIR}:"*) ;;
  *)
    echo ""
    echo "Add ${BIN_DIR} to your PATH:"
    if [[ "$IS_WINDOWS" -eq 1 ]]; then
      NATIVE_BIN_DIR="$(to_native_path "$BIN_DIR")"
      echo "  Git Bash:   export PATH=\"${BIN_DIR}:\$PATH\""
      echo "  PowerShell: \$p=[Environment]::GetEnvironmentVariable('Path','User'); [Environment]::SetEnvironmentVariable('Path',\"${NATIVE_BIN_DIR};\$p\",'User')"
    else
      echo "  export PATH=\"${BIN_DIR}:\$PATH\""
    fi
    ;;
esac

echo ""
echo "Next steps:"
echo "  milo setup                 # configure provider, API key, and gateways"
if [[ "$INSTALL_SERVICE" == "1" || "$INSTALL_SERVICE" == "true" ]]; then
  echo "  milo service status        # check the background service"
  echo "  milo service logs -f       # follow service logs"
else
  echo "  milo serve                 # run bot gateways and web UI"
  echo "  milo service install       # or install milo serve as a background service"
fi
echo "  milo update                # pull new commits from GitHub and rebuild"
echo "  milo export / milo import  # back up or migrate ~/.milo"
