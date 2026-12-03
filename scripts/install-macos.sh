#!/usr/bin/env bash
set -euo pipefail

configure_zcode=1
if [[ "${1:-}" == "--no-zcode-config" ]]; then
  configure_zcode=0
elif [[ $# -gt 0 ]]; then
  printf 'Usage: %s [--no-zcode-config]\n' "$0" >&2
  exit 2
fi

if [[ "$(uname -s)" != "Darwin" ]]; then
  printf 'The bundled service installer currently supports macOS only.\n' >&2
  exit 1
fi

for command_name in node curl openssl launchctl lsof plutil; do
  if ! command -v "$command_name" >/dev/null 2>&1; then
    printf 'Missing required command: %s\n' "$command_name" >&2
    exit 1
  fi
done

repo_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
install_dir=${CODEX_BRIDGE_INSTALL_DIR:-"${HOME}/.local/share/zcode-codex-bridge"}
config_dir=${CODEX_BRIDGE_CONFIG_DIR:-"${HOME}/.config/zcode-codex-bridge"}
workspace_root=${CODEX_BRIDGE_WORKSPACE_ROOT:-"${HOME}/.zcode/workspace"}
default_cwd=${CODEX_BRIDGE_DEFAULT_CWD:-"${workspace_root}/default"}
allowed_roots=${CODEX_BRIDGE_ALLOWED_ROOTS:-"${workspace_root}"}
provider_config=${ZCODE_PROVIDER_CONFIG:-"${HOME}/.zcode/v2/provider_config.json"}
port=${CODEX_BRIDGE_PORT:-18744}
max_concurrency=${CODEX_BRIDGE_MAX_CONCURRENCY:-4}
sandbox_mode=${CODEX_BRIDGE_SANDBOX_MODE:-danger-full-access}
if [[ ! "$sandbox_mode" =~ ^(read-only|workspace-write|danger-full-access)$ ]]; then
  printf 'CODEX_BRIDGE_SANDBOX_MODE must be read-only, workspace-write, or danger-full-access.\n' >&2
  exit 1
fi
label=${CODEX_BRIDGE_LAUNCHD_LABEL:-io.github.zcode-codex-bridge}
if [[ ! "$label" =~ ^[A-Za-z0-9.-]+$ ]]; then
  printf 'CODEX_BRIDGE_LAUNCHD_LABEL contains unsupported characters.\n' >&2
  exit 1
fi
plist_path="${HOME}/Library/LaunchAgents/${label}.plist"
service_target="gui/$(id -u)/${label}"

codex_bin=${CODEX_BRIDGE_CODEX_BIN:-}
if [[ -z "$codex_bin" ]]; then
  codex_bin=$(command -v codex || true)
fi
if [[ -z "$codex_bin" ]]; then
  bundled_codex='/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex'
  if [[ -x "$bundled_codex" ]]; then codex_bin=$bundled_codex; fi
fi
if [[ -z "$codex_bin" || ! -x "$codex_bin" ]]; then
  printf 'Could not find an executable Codex CLI. Set CODEX_BRIDGE_CODEX_BIN.\n' >&2
  exit 1
fi

if ! [[ "$port" =~ ^[0-9]+$ ]] || (( port < 1 || port > 65535 )); then
  printf 'CODEX_BRIDGE_PORT must be an integer from 1 to 65535.\n' >&2
  exit 1
fi
if ! [[ "$max_concurrency" =~ ^[0-9]+$ ]] || (( max_concurrency < 1 || max_concurrency > 32 )); then
  printf 'CODEX_BRIDGE_MAX_CONCURRENCY must be an integer from 1 to 32.\n' >&2
  exit 1
fi

mkdir -p "$install_dir" "$config_dir" "$default_cwd" "${HOME}/Library/LaunchAgents"
key_file="${config_dir}/api-key"
if [[ ! -s "$key_file" ]]; then
  umask 077
  openssl rand -hex 32 > "$key_file"
fi
chmod 0600 "$key_file"
bridge_key=$(<"$key_file")
if [[ ! "$bridge_key" =~ ^[[:xdigit:]]{64}$ ]]; then
  printf 'Existing bridge API key must contain exactly 64 hexadecimal characters.\n' >&2
  exit 1
fi

own_service_loaded=0
service_pid=''
if service_state=$(launchctl print "$service_target" 2>/dev/null); then
  own_service_loaded=1
  service_pid=$(printf '%s\n' "$service_state" | awk '/^[[:space:]]*pid = [0-9]+/ { print $3; exit }')
fi
listener_pids=$(lsof -nP -tiTCP:"${port}" -sTCP:LISTEN 2>/dev/null || true)
for listener_pid in $listener_pids; do
  if [[ -z "$service_pid" || "$listener_pid" != "$service_pid" ]]; then
    printf 'Port %s is already in use by another process. Choose a different CODEX_BRIDGE_PORT.\n' "$port" >&2
    exit 1
  fi
done

backup_dir=$(mktemp -d "${TMPDIR:-/tmp}/zcode-codex-bridge-install.XXXXXX")
had_bridge=0
had_plist=0
if [[ -f "${install_dir}/bridge.mjs" ]]; then
  cp "${install_dir}/bridge.mjs" "${backup_dir}/bridge.mjs"
  had_bridge=1
fi
if [[ -f "$plist_path" ]]; then
  cp "$plist_path" "${backup_dir}/service.plist"
  had_plist=1
fi
rollback_pending=1
service_was_stopped=0
new_service_loaded=0
cleanup() {
  exit_code=$?
  trap - EXIT
  if (( exit_code != 0 && rollback_pending == 1 )); then
    if (( new_service_loaded == 1 )); then
      launchctl bootout "$service_target" >/dev/null 2>&1 || true
    fi
    if (( had_bridge == 1 )); then
      cp "${backup_dir}/bridge.mjs" "${install_dir}/bridge.mjs"
    else
      rm -f "${install_dir}/bridge.mjs"
    fi
    if (( had_plist == 1 )); then
      cp "${backup_dir}/service.plist" "$plist_path"
    else
      rm -f "$plist_path"
    fi
    if (( service_was_stopped == 1 && had_plist == 1 )); then
      restored=0
      for attempt in 1 2 3 4 5; do
        if launchctl bootstrap "gui/$(id -u)" "$plist_path"; then
          restored=1
          break
        fi
        sleep 2
      done
      if (( restored == 0 )); then
        printf 'Rollback restored the old files but could not reload the old service.\n' >&2
      fi
    fi
  fi
  rm -R "$backup_dir"
  exit "$exit_code"
}
trap cleanup EXIT

install -m 0644 "${repo_dir}/bridge.mjs" "${install_dir}/bridge.mjs"
touch "${config_dir}/bridge.log" "${config_dir}/bridge.err.log"
chmod 0600 "${config_dir}/bridge.log" "${config_dir}/bridge.err.log"

xml_escape() {
  printf '%s' "$1" | sed \
    -e 's/&/\&amp;/g' \
    -e 's/</\&lt;/g' \
    -e 's/>/\&gt;/g' \
    -e 's/"/\&quot;/g'
}

escaped_install=$(xml_escape "${install_dir}/bridge.mjs")
escaped_key=$(xml_escape "$key_file")
escaped_codex=$(xml_escape "$codex_bin")
escaped_cwd=$(xml_escape "$default_cwd")
escaped_roots=$(xml_escape "$allowed_roots")
escaped_stdout=$(xml_escape "${config_dir}/bridge.log")
escaped_stderr=$(xml_escape "${config_dir}/bridge.err.log")
escaped_path=$(xml_escape "$(dirname "$codex_bin"):/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin")

cat > "$plist_path" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${label}</string>
  <key>ProgramArguments</key>
  <array>
    <string>$(xml_escape "$(command -v node)")</string>
    <string>${escaped_install}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>CODEX_BRIDGE_API_KEY_FILE</key>
    <string>${escaped_key}</string>
    <key>CODEX_BRIDGE_CODEX_BIN</key>
    <string>${escaped_codex}</string>
    <key>CODEX_BRIDGE_DEFAULT_CWD</key>
    <string>${escaped_cwd}</string>
    <key>CODEX_BRIDGE_ALLOWED_ROOTS</key>
    <string>${escaped_roots}</string>
    <key>CODEX_BRIDGE_MAX_CONCURRENCY</key>
    <string>${max_concurrency}</string>
    <key>CODEX_BRIDGE_SANDBOX_MODE</key>
    <string>${sandbox_mode}</string>
    <key>CODEX_BRIDGE_TRANSPORT</key>
    <string>http</string>
    <key>CODEX_BRIDGE_PORT</key>
    <string>${port}</string>
    <key>PATH</key>
    <string>${escaped_path}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${escaped_stdout}</string>
  <key>StandardErrorPath</key>
  <string>${escaped_stderr}</string>
</dict>
</plist>
PLIST

plutil -lint "$plist_path" >/dev/null
if (( own_service_loaded == 1 )); then
  launchctl bootout "$service_target"
  service_was_stopped=1
fi

loaded=0
for attempt in 1 2 3 4 5; do
  if launchctl bootstrap "gui/$(id -u)" "$plist_path"; then
    loaded=1
    new_service_loaded=1
    break
  fi
  sleep 2
done
if (( loaded == 0 )); then
  printf 'Failed to load %s after five attempts.\n' "$label" >&2
  exit 1
fi

healthy=0
for attempt in 1 2 3 4 5 6 7 8 9 10; do
  if curl -fsS -H "Authorization: Bearer ${bridge_key}" \
    "http://127.0.0.1:${port}/healthz" >/dev/null; then
    healthy=1
    break
  fi
  sleep 1
done
if (( healthy == 0 )); then
  printf 'Bridge service loaded but the authenticated health check failed.\n' >&2
  exit 1
fi

rollback_pending=0

if (( configure_zcode == 1 )); then
  if [[ -f "$provider_config" ]]; then
    node "${repo_dir}/scripts/configure-zcode.mjs" \
      --config "$provider_config" \
      --key-file "$key_file" \
      --port "$port"
  else
    printf 'ZCode provider file not found at %s; service installed without provider update.\n' \
      "$provider_config" >&2
  fi
fi

printf 'ZCode Codex Bridge is healthy on http://127.0.0.1:%s/v1 (concurrency %s).\n' \
  "$port" "$max_concurrency"
