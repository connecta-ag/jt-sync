#!/bin/bash
# Usage (root): sudo bash deploy/systemd/uninstall.sh [--purge]
# Stops and removes every unit, the releases and the jt-sync command. Configuration and credentials
# (/etc/jt-sync-engine), state and backups (/var/lib/jt-sync-engine) and the service user stay, unless --purge.
set -euo pipefail
. "$(dirname "$0")/host-lib.sh"
purge=0
case "${1:-}" in "") ;; --purge) purge=1 ;; *) die "usage: uninstall.sh [--purge]" ;; esac
[ $# -le 1 ] || die "usage: uninstall.sh [--purge]"
need_root
with_host_lock
# The web UI and its action jobs first, so no UI job starts a flow again.
stop_ui
flows=$(list_flows)
for flow in $flows; do stop_flow "$flow"; done
# Instances of flows whose directory is already gone.
left=$(systemctl list-units --all --no-legend --plain 'jt-sync-engine@*' 'jt-sync-engine-backup@*' 2>/dev/null | awk '{print $1}' | tr '\n' ' ' || true)
# shellcheck disable=SC2086
[ -z "$left" ] || stop_units $left
busy=$(user_processes)
[ -z "$busy" ] || die "processes of $APP still running (pids $busy); nothing removed"
for unit in $UI_UNITS; do
  if ours_unit "$unit"; then systemctl disable --quiet "$unit" || die "systemctl disable $unit failed; nothing removed"; fi
done
for unit in $ALL_UNIT_FILES; do
  if ours_unit "$unit"; then rm -f "${UNIT_DIR:?}/$unit"; say "removed $unit"
  elif [ -e "$UNIT_DIR/$unit" ]; then say "left $UNIT_DIR/$unit: not managed by this installer"; fi
done
systemctl daemon-reload
if ours_file "$WRAPPER"; then rm -f "$WRAPPER"; say "removed $WRAPPER"; fi
if [ -d "$BASE" ] && [ ! -L "$BASE" ] && [ "$(owner_of "$BASE")" = root:root ]; then rm -rf --one-file-system "$BASE"; say "removed $BASE"; fi
if [ "$purge" = 0 ]; then
  say "uninstall complete; kept $ETC, $STATE and user $APP (remove them with --purge). Flows are disabled: start them again after a reinstall."
  exit 0
fi
if [ -d "$STATE" ] && [ ! -L "$STATE" ]; then
  # No process of the service user runs (checked above). Taking $STATE to root first makes everything below it
  # unreachable for that user before root removes the tree. 00700 also clears set-id bits on directories.
  chown root:root "$STATE" && chmod 00700 "$STATE" || die "cannot take $STATE to root; nothing more removed"
  rm -rf --one-file-system "$STATE"; say "removed $STATE"
fi
if [ -d "$ETC" ] && [ ! -L "$ETC" ]; then rm -rf --one-file-system "$ETC"; say "removed $ETC"; fi
if getent passwd "$APP" >/dev/null; then userdel "$APP"; say "removed user $APP"; fi
if getent group "$APP" >/dev/null; then groupdel "$APP"; say "removed group $APP"; fi
say "purge complete"
