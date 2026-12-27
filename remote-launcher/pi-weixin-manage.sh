#!/bin/sh
# Invoked over the existing SSH profile. Control commands print one JSON object.
# Pair reserves stdout for the worker's NDJSON protocol and forwards PINs on stdin.
set -eu
umask 077

if [ "$#" -ne 1 ]; then
  printf '%s\n' '{"error":"invalidAction"}'
  exit 0
fi

action=$1
if [ "$action" = platform ]; then
  if [ "$(uname -s)" != Linux ]; then
    printf '%s\n' '{"error":"unsupportedPlatform"}'
    exit 0
  fi
  case $(uname -m) in
    x86_64) architecture=x86_64 ;;
    aarch64|arm64) architecture=aarch64 ;;
    *) printf '%s\n' '{"error":"unsupportedPlatform"}'; exit 0 ;;
  esac
  printf '{"platform":"linux","architecture":"%s"}\n' "$architecture"
  exit 0
fi

case ${HOME:-} in
  /*) ;;
  *) printf '%s\n' '{"error":"invalidHome"}'; exit 0 ;;
esac

unit=pi-weixin-service.service
unit_dir="$HOME/.config/systemd/user"
unit_path="$unit_dir/$unit"
binary="$HOME/.local/bin/pi-weixin-service"
state_dir="$HOME/.local/share/pi-weixin-service"
marker='# Managed by Pi Desktop (Weixin service)'
entry_pending=
cleanup() {
  if [ -n "$entry_pending" ]; then
    rm -f -- "$entry_pending"
  fi
}
trap cleanup EXIT

# A non-interactive SSH session can lack systemd's usual runtime environment.
# The socket is still available if the SSH account has a running user manager.
uid=$(id -u)
if [ -z "${XDG_RUNTIME_DIR:-}" ] && [ -S "/run/user/$uid/bus" ]; then
  XDG_RUNTIME_DIR="/run/user/$uid"
  export XDG_RUNTIME_DIR
fi

ctl() {
  systemctl --user --no-pager "$@"
}

owns_unit() {
  [ -f "$unit_path" ] && [ ! -L "$unit_path" ] &&
    IFS= read -r first < "$unit_path" && [ "$first" = "$marker" ]
}

unit_is_loaded() {
  owns_unit &&
    [ "$(ctl show "$unit" --property=FragmentPath --value 2>/dev/null)" = "$unit_path" ]
}

write_status() {
  error="$1"
  available=false
  running=false
  installed=false
  enabled=false
  linger=false
  boot_enabled=false
  service=null

  if ctl show-environment >/dev/null 2>&1; then
    available=true
    if unit_is_loaded; then
      if ctl is-active --quiet "$unit" 2>/dev/null; then running=true; fi
      if [ "$(ctl is-enabled "$unit" 2>/dev/null)" = enabled ]; then enabled=true; fi
    fi
  fi
  if [ -x "$binary" ] && owns_unit; then
    installed=true
  fi
  if [ "$(loginctl show-user "$uid" --property=Linger --value 2>/dev/null)" = yes ]; then
    linger=true
  fi
  if [ "$enabled" = true ] && [ "$linger" = true ]; then boot_enabled=true; fi
  if [ -x "$binary" ]; then
    # The managed binary emits a single sanitized JSON object. Keep it structured so
    # shell quoting never touches identifiers, localized messages, or credentials.
    if payload=$("$binary" --state-dir "$state_dir" status 2>/dev/null); then
      case $payload in
        \{*\}) service=$payload ;;
      esac
    fi
  fi
  if [ "$error" = null ]; then
    if [ "$available" = false ]; then
      error='"userManagerUnavailable"'
    elif [ "$installed" = true ] && ! unit_is_loaded; then
      error='"serviceUnitUnavailable"'
    fi
  fi
  printf '{"available":%s,"running":%s,"installed":%s,"enabled":%s,"bootEnabled":%s,"linger":%s,"service":%s,"error":%s}\n' \
    "$available" "$running" "$installed" "$enabled" "$boot_enabled" "$linger" "$service" "$error"
}

setup() {
  if [ ! -x "$binary" ]; then
    write_status '"serviceNotInstalled"'
    return
  fi
  if ! ctl show-environment >/dev/null 2>&1; then
    write_status '"userManagerUnavailable"'
    return
  fi
  if { [ -e "$unit_path" ] || [ -L "$unit_path" ]; } && ! owns_unit; then
    write_status '"serviceUnitConflict"'
    return
  fi
  loaded_path=$(ctl show "$unit" --property=FragmentPath --value 2>/dev/null || true)
  if [ -n "$loaded_path" ] && [ "$loaded_path" != "$unit_path" ]; then
    write_status '"serviceUnitConflict"'
    return
  fi
  if ! mkdir -p -- "$unit_dir" "$state_dir"; then
    write_status '"serviceSetupFailed"'
    return
  fi
  if ! entry_pending=$(mktemp "$unit_dir/.pi-weixin-service.XXXXXXXX"); then
    write_status '"serviceSetupFailed"'
    return
  fi
  if ! cat > "$entry_pending" <<'UNIT'
# Managed by Pi Desktop (Weixin service)
[Unit]
Description=Pi Desktop Weixin service
StartLimitIntervalSec=60
StartLimitBurst=5

[Service]
Type=exec
UMask=0077
Environment="PATH=%h/.local/bin:%h/.cargo/bin:%h/bin:/usr/local/bin:/usr/bin:/bin"
ExecStart="%h/.local/bin/pi-weixin-service" --state-dir "%h/.local/share/pi-weixin-service" run
Restart=on-failure
RestartPreventExitStatus=3
RestartSec=5
TimeoutStopSec=15

[Install]
WantedBy=default.target
UNIT
  then
    write_status '"serviceSetupFailed"'
    return
  fi
  if ! cmp -s "$entry_pending" "$unit_path"; then
    if ! mv -f -- "$entry_pending" "$unit_path"; then
      write_status '"serviceSetupFailed"'
      return
    fi
    entry_pending=
  fi
  if ! ctl daemon-reload >/dev/null 2>&1 || ! unit_is_loaded; then
    write_status '"serviceSetupFailed"'
    return
  fi
  write_status null
}

case $action in
  setup) setup ;;
  status) write_status null ;;
  history|history-page|fork)
    if [ -x "$binary" ] && owns_unit; then
      exec "$binary" --state-dir "$state_dir" "$action"
    fi
    printf '%s\n' '{"ok":false,"error":"serviceNotInstalled"}'
    ;;
  answer-question)
    if [ ! -x "$binary" ] || ! unit_is_loaded || ! ctl is-active --quiet "$unit" 2>/dev/null; then
      printf '%s\n' '{"ok":false,"error":"interactionStale"}'
    elif reply=$("$binary" --state-dir "$state_dir" answer-question); then
      write_status null
    else
      printf '%s\n' "$reply"
    fi
    ;;
  start)
    if ! unit_is_loaded || [ ! -x "$binary" ]; then
      write_status '"serviceUnitUnavailable"'
    elif ! ctl enable "$unit" >/dev/null 2>&1; then
      write_status '"serviceStartFailed"'
    elif ! ctl start "$unit" >/dev/null 2>&1; then
      ctl disable "$unit" >/dev/null 2>&1 || true
      write_status '"serviceStartFailed"'
    else
      write_status null
    fi
    ;;
  stop)
    if ! unit_is_loaded; then
      write_status '"serviceUnitUnavailable"'
    else
      error=null
      ctl disable "$unit" >/dev/null 2>&1 || error='"serviceStopFailed"'
      ctl stop "$unit" >/dev/null 2>&1 || error='"serviceStopFailed"'
      write_status "$error"
    fi
    ;;
  configure|pair|unlink)
    if [ ! -x "$binary" ]; then
      write_status '"serviceNotInstalled"'
    elif ! unit_is_loaded; then
      write_status '"serviceUnitUnavailable"'
    elif ctl is-active --quiet "$unit" 2>/dev/null; then
      write_status '"serviceRunning"'
    elif [ "$action" = pair ]; then
      exec "$binary" --state-dir "$state_dir" pair
    elif "$binary" --state-dir "$state_dir" "$action" >/dev/null 2>&1; then
      write_status null
    else
      write_status '"workerCommandFailed"'
    fi
    ;;
  *) write_status '"invalidAction"' ;;
esac
