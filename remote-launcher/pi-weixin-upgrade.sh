#!/bin/sh
# Called via SSH with digest:installed-version:running:desktop-version and a base64 payload.
# Never change the unit, its enablement, the pairing, or workspace configuration.
set -eu
umask 077
unit=pi-weixin-service.service
path="$HOME/.config/systemd/user/$unit"
bin="$HOME/.local/bin/pi-weixin-service"
state="$HOME/.local/share/pi-weixin-service"
digest=${1%%:*}
versions=${1#*:}
error=serviceManager
running=false
swapped=false
tmp=
backup=
ctl() { systemctl --user --no-pager "$@"; }
cleanup() {
  if [ "$swapped" = true ]; then
    if mv -fT -- "$backup" "$bin"; then
      if [ "$running" = true ]; then
        ctl reset-failed "$unit" >/dev/null 2>&1 || true
        ctl restart "$unit" >/dev/null 2>&1 || true
      fi
    fi
  elif [ -n "$backup" ]; then
    rm -f -- "$backup"
  fi
  if [ -n "$tmp" ]; then rm -f -- "$tmp"; fi
  if [ -n "$error" ]; then printf '{"ok":false,"error":"%s"}\n' "$error"; fi
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
uid=$(id -u)
if [ -z "${XDG_RUNTIME_DIR:-}" ] && [ -S "/run/user/$uid/bus" ]; then
  XDG_RUNTIME_DIR="/run/user/$uid"
  export XDG_RUNTIME_DIR
fi
test -x "$bin" && test ! -L "$bin" || exit 1
test -f "$path" && test ! -L "$path" || exit 1
IFS= read -r marker < "$path"
test "$marker" = '# Managed by Pi Desktop (Weixin service)'
test "$(ctl show "$unit" --property=FragmentPath --value)" = "$path"
error=artifact
tmp=$(mktemp "$bin.new.XXXXXXXX")
base64 -d > "$tmp"
printf '%s  %s\n' "$digest" "$tmp" | sha256sum -c --status
chmod 700 "$tmp"
error=busy
# A second desktop may have completed the same update while we downloaded.
exec 9>>"$bin.update.lock"
flock -n 9
active=$(ctl show "$unit" --property=ActiveState --value)
case "$active" in
  active) running=true ;;
  inactive|failed) running=false ;;
  *) exit 1 ;;
esac
probe=$("$bin" --state-dir "$state" status | "$tmp" upgrade-probe)
test "$probe" = "$versions"
test "${versions#*:}" = "$running:${versions##*:}"
error=serviceManager
backup="$tmp.old"
ln -- "$bin" "$backup"
swapped=true
mv -fT -- "$tmp" "$bin"
if [ "$running" = true ]; then
  ctl restart "$unit" >/dev/null
  sleep 1
  ctl is-active --quiet "$unit"
fi
swapped=false
error=
printf '%s\n' '{"ok":true}'
