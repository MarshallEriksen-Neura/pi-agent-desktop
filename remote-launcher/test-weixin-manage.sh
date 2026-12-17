#!/bin/sh
# Exercise the manager against a fake systemd user service and worker in a temp home.
set -eu
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
script_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
manager="$script_dir/pi-weixin-manage.sh"
fixture="$scratch/test home"
PATH="$scratch/bin:$PATH"
export PATH
mkdir -p "$scratch/bin" "$fixture/.local/bin" "$fixture/.config/systemd/user"
unit="$fixture/.config/systemd/user/pi-weixin-service.service"

run_manager() {
  HOME="$fixture" sh "$manager" "$@"
}

cat > "$scratch/bin/uname" <<'FAKE'
#!/bin/sh
case "$1" in
  -s) printf '%s\n' "${TEST_OS:-Linux}" ;;
  -m) printf '%s\n' "${TEST_ARCH:-aarch64}" ;;
  *) exit 1 ;;
esac
FAKE
cat > "$scratch/bin/loginctl" <<'FAKE'
#!/bin/sh
test "$1" = show-user || exit 1
printf '%s\n' "${TEST_LINGER:-no}"
FAKE
cat > "$scratch/bin/systemctl" <<'FAKE'
#!/bin/sh
set -eu
test "$1" = --user && test "$2" = --no-pager
shift 2
test "${TEST_MANAGER:-yes}" = yes || exit 1
case "$1" in
  show-environment|daemon-reload) ;;
  show)
    if [ "${TEST_SHADOW_UNIT:-no}" = yes ]; then
      printf '%s\n' "$HOME/some-other-location.service"
    else
      printf '%s\n' "$HOME/.config/systemd/user/$2"
    fi
    ;;
  enable) touch "$HOME/enabled" ;;
  disable) rm -f "$HOME/enabled" ;;
  start)
    test "${TEST_START:-yes}" = yes || exit 1
    touch "$HOME/running"
    ;;
  stop) rm -f "$HOME/running" ;;
  is-active) test -f "$HOME/running" ;;
  is-enabled)
    if [ -f "$HOME/enabled" ]; then printf 'enabled\n'; else printf 'disabled\n'; fi
    ;;
  *) exit 1 ;;
esac
FAKE
cat > "$fixture/.local/bin/pi-weixin-service" <<'FAKE'
#!/bin/sh
set -eu
test "$1" = --state-dir
test "$2" = "$HOME/.local/share/pi-weixin-service"
case "$3" in
  status) printf '%s\n' '{"version":"0.1.0","phase":"idle"}' ;;
  configure) read -r input; printf '%s' "$input" > "$HOME/configuration" ;;
  answer-question)
    cat > "$HOME/question-reply"
    if [ "${TEST_STALE_ANSWER:-no}" = yes ]; then
      printf '%s\n' '{"ok":false,"error":"interactionStale"}'
      exit 1
    fi
    printf '%s\n' '{"ok":true}'
    ;;
  pair)
    printf '%s\n' '{"phase":"scan","qr":"https://example.test/qr"}'
    read -r pin
    test "$pin" = '01234'
    printf '%s\n' '{"phase":"connected"}'
    ;;
  *) exit 1 ;;
esac
FAKE
chmod 700 "$scratch/bin/uname" "$scratch/bin/loginctl" "$scratch/bin/systemctl" "$fixture/.local/bin/pi-weixin-service"

expect() {
  case $1 in
    *"$2"*) ;;
    *) printf 'Expected %s in %s\n' "$2" "$1" >&2; exit 1 ;;
  esac
}

expect "$(run_manager platform)" '"architecture":"aarch64"'
expect "$(TEST_OS=Darwin run_manager platform)" '"error":"unsupportedPlatform"'
expect "$(TEST_MANAGER=no run_manager status)" '"available":false'

printf 'externally configured\n' > "$unit"
expect "$(run_manager setup)" '"error":"serviceUnitConflict"'
test "$(cat "$unit")" = 'externally configured'
rm "$unit"
expect "$(TEST_SHADOW_UNIT=yes run_manager setup)" '"error":"serviceUnitConflict"'
test ! -e "$unit"

status=$(run_manager setup)
expect "$status" '"installed":true'
expect "$status" '"running":false'
expect "$status" '"service":{"version":"0.1.0","phase":"idle"}'
grep -F 'ExecStart="%h/.local/bin/pi-weixin-service"' "$unit" >/dev/null
expect "$(TEST_SHADOW_UNIT=yes run_manager stop)" '"error":"serviceUnitUnavailable"'

config='{"workspaces":[{"path":"/srv/project with space","label":"Project"}]}'
status=$(printf '%s\n' "$config" | run_manager configure)
expect "$status" '"error":null'
test "$(cat "$fixture/configuration")" = "$config"
pairing=$(printf '01234\n' | run_manager pair)
test "$pairing" = '{"phase":"scan","qr":"https://example.test/qr"}
{"phase":"connected"}'

expect "$(TEST_START=no run_manager start)" '"error":"serviceStartFailed"'
test ! -e "$fixture/enabled"
status=$(run_manager start)
expect "$status" '"running":true'
expect "$status" '"enabled":true'
expect "$status" '"bootEnabled":false'
expect "$(TEST_LINGER=yes run_manager status)" '"bootEnabled":true'
expect "$(run_manager pair)" '"error":"serviceRunning"'
reply='{"taskId":4,"revision":"test-revision","text":"Keep working\nand show the review"}'
status=$(printf '%s' "$reply" | run_manager answer-question)
expect "$status" '"running":true'
test "$(cat "$fixture/question-reply")" = "$reply"
expect "$(printf '%s' "$reply" | TEST_STALE_ANSWER=yes run_manager answer-question)" '"error":"interactionStale"'
status=$(TEST_LINGER=yes run_manager stop)
expect "$status" '"running":false'
expect "$status" '"enabled":false'
expect "$status" '"bootEnabled":false'
rm "$fixture/question-reply"
expect "$(printf '%s' "$reply" | run_manager answer-question)" '"error":"interactionStale"'
test ! -e "$fixture/question-reply"
printf 'Weixin systemd manager contract passed\n'
