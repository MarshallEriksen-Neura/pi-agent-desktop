#!/bin/sh
set -eu
script=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)/pi-weixin-upgrade.sh
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
HOME="$scratch/test home"
PATH="$scratch/bin:$PATH"
export HOME PATH
dir="$HOME/.config/systemd/user"
bin="$HOME/.local/bin/pi-weixin-service"
mkdir -p "$dir" "$scratch/bin" "$HOME/.local/bin"
unit="$dir/pi-weixin-service.service"
printf '%s\n' '# Managed by Pi Desktop (Weixin service)' > "$unit"
cat > "$scratch/bin/systemctl" <<'FAKE'
#!/bin/sh
set -eu
test "$1" = --user && test "$2" = --no-pager
shift 2
case "$1" in
  show)
    case "$3" in
      --property=FragmentPath) printf '%s\n' "$HOME/.config/systemd/user/$2" ;;
      --property=ActiveState) printf '%s\n' "${ACTIVE:-active}" ;;
      *) exit 1 ;;
    esac ;;
  restart)
    echo restart >> "$HOME/log"
    if [ "${FAIL:-}" = yes ]; then grep -q '0.1.0' "$HOME/.local/bin/pi-weixin-service"; fi ;;
  is-active|reset-failed) exit 0 ;;
  *) exit 1 ;;
esac
FAKE
# Git for Windows lacks flock. Simulate contention independently of the host.
printf '%s\n' '#!/bin/sh' 'test "${LOCKED:-no}" = no' > "$scratch/bin/flock"
chmod 700 "$scratch/bin/"*
cat > "$scratch/old" <<'FAKE'
#!/bin/sh
test "$3" = status || exit 1
printf '0.1.0:%s\n' "${RUNNING:-true}"
FAKE
cat > "$scratch/new" <<'FAKE'
#!/bin/sh
test "$1" = upgrade-probe || exit 1
test "${BUSY:-no}" = no || exit 1
read -r status
printf '%s:0.2.0\n' "$status"
FAKE
cp "$scratch/old" "$bin"
chmod 700 "$bin"
digest=$(sha256sum "$scratch/new" | cut -d' ' -f1)
update() {
  base64 "$scratch/new" | sh "$script" "${DIGEST:-$digest}:${OLD:-0.1.0}:${EXPECTED:-true}:0.2.0"
}
reject() {
  if update > "$scratch/reply" 2>/dev/null; then exit 1; fi
  grep -F '"ok":false' "$scratch/reply" >/dev/null
  cmp "$scratch/old" "$bin"
}
BUSY=yes reject
LOCKED=yes reject
OLD=0.0.9 reject
DIGEST=123 reject
RUNNING=false reject
ACTIVE=inactive RUNNING=false reject
test ! -e "$HOME/log"
FAIL=yes reject
test "$(wc -l < "$HOME/log")" -eq 2
test "$(update)" = '{"ok":true}'
cmp "$scratch/new" "$bin"
test "$(wc -l < "$HOME/log")" -eq 3
cp "$scratch/old" "$bin"
test "$(ACTIVE=inactive RUNNING=false EXPECTED=false update)" = '{"ok":true}'
cmp "$scratch/new" "$bin"
test "$(wc -l < "$HOME/log")" -eq 3
printf '%s\n' 'Weixin upgrade checks passed'
