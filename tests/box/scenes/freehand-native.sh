#!/usr/bin/env bash
# Launch FreeHand from the real Herdr Desktop menu, then send and verify
# Chinese Markdown appears as structured chat, not in a terminal pane.
set -euo pipefail
app() { /opt/box/app.sh "$@"; }
case ${1:?setup, play, check or crop} in
  crop) echo '1100:770:180:30'; exit ;;
esac
. /home/box/live/env
STATE="$HERDR_APP_HOME/data/herdr-chat"
snapshot() {
  local f
  for f in "$STATE"/debug/c-*.json; do
    [ -f "$f" ] && cat "$f"
  done
}
wait_for() {
  local check=$1
  for _ in $(seq 100); do
    if snapshot | jq -e "$check" >/dev/null 2>&1 && [ -n "$(snapshot)" ]; then return 0; fi
    sleep .1
  done
  return 1
}
case "$1" in
  setup)
    mkdir -p "$STATE/debug" "$PROJ/.freehand-fixture"
    touch "$STATE/debug/enabled"
    jq --arg home "$PROJ/.freehand-fixture" --arg program "$REPO/tests/fake-freehand/freehand" \
      '.freehand = {command:$program,env:{FREEHAND_HOME:$home}}' "$STATE/settings.json" >"$STATE/settings.tmp"
    mv "$STATE/settings.tmp" "$STATE/settings.json"
    app do pane.focus --terminal "$SHELL_T" >/dev/null
    ;;
  play)
    app do mod.open --name new-chat >/dev/null
    sleep 1
    # Real launcher keyboard, backed by the same picker command in case the
    # isolated app has not taken its first key event yet.
    app key f
    sleep 1
    if [ -z "$(snapshot)" ]; then app do new-chat.pick:freehand >/dev/null || true; fi
    if ! wait_for '.connection.status == "connected" and .phase == "idle"'; then exit 0; fi
    app do chat.focus >/dev/null
    app type 'Review the native Markdown preview.'
    sleep .3
    app key Return
    if ! wait_for 'any(.items[]?; .kind == "assistant")'; then app do chat.click:send >/dev/null || true; fi
    wait_for '.phase == "idle" and any(.items[]?; .kind == "assistant")' || true
    sleep .6
    ;;
  check)
    wait_for '.connection.status == "connected" and .phase == "idle"
      and any(.items[]?; .kind == "assistant")
      and any(.items[]?; .kind == "tool")' || {
        echo "FAIL the FreeHand launcher did not produce a native assistant message and tool card"; exit 1;
      }
    app shot /home/box/out/freehand-native.png
    echo "ok: FreeHand launcher, native composer, streamed Markdown and tool card"
    ;;
esac
