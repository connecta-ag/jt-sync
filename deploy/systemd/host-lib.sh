#!/bin/bash
# Shared names and helpers of the systemd deployment; sourced by install.sh, uninstall.sh, preflight.sh and
# host-ui-action.sh, never run alone. Every path and unit name they touch is listed here.
# Functions check their own commands: errexit is off wherever a caller tests their result.
# shellcheck shell=bash disable=SC2034
set -euo pipefail

APP=jt-sync-engine
BASE=/opt/jt-sync-engine
STATE=/var/lib/jt-sync-engine
ETC=/etc/jt-sync-engine
UNIT_DIR=/etc/systemd/system
WRAPPER=/usr/local/bin/jt-sync
# The action socket stops first, so no new UI job starts while the rest stops.
UI_ACTION_UNITS="jt-sync-ui-action.socket"
UI_UNITS="$UI_ACTION_UNITS jt-sync-ui.socket jt-sync-ui.service"
UI_TEMPLATES="jt-sync-ui-action@.service"
FLOW_TEMPLATES="jt-sync-engine@.service jt-sync-engine-backup@.service jt-sync-engine-backup@.timer"
ALL_UNIT_FILES="$UI_UNITS $UI_TEMPLATES $FLOW_TEMPLATES"
MARK="# Managed by jt-sync-engine install.sh"
# The Node binary chosen at install time, recorded in the release.
NODE=$(cat "$BASE/current/node-bin" 2>/dev/null || true)
BUNDLE=$BASE/current/jt-sync.mjs
# The approved flows (root:jt-sync-engine 640). Every engine command names it, so a missing file approves nothing.
APPROVED_FLOWS=$ETC/approved-flows.json
# Default credentials of a new flow (jira.env, trello.env; root:jt-sync-engine 640).
SHARED=$ETC/shared
# Flows: one directory each under $FLOWS, one state file $STATE/<flow>.sqlite, one instance of each template.
FLOWS=$ETC/flows
STOP_WAIT_SECONDS=90
# One host operation at a time: UI jobs, install.sh and uninstall.sh.
HOST_LOCK=/run/jt-sync-engine-ops.lock
HOST_LOCK_WAIT_SECONDS=300

say() { printf '%s\n' "$*"; }
die() { printf 'refused: %s\n' "$*" >&2; exit 1; }
need_root() { [ "$(id -u)" -eq 0 ] || die "run as root (sudo bash $0 ...)"; }
# Takes the host operation lock for the rest of this script (fd 9). Root only (0600).
# Never inherited by the service user: as_config and as_user close fd 9 first.
with_host_lock() {
  (umask 077 && : >>"$HOST_LOCK") || die "cannot create the host lock $HOST_LOCK"
  exec 9>>"$HOST_LOCK" || die "cannot open the host lock $HOST_LOCK"
  flock -w "$HOST_LOCK_WAIT_SECONDS" 9 || die "another host operation (a web UI job, install.sh or uninstall.sh) still runs after $HOST_LOCK_WAIT_SECONDS seconds; try again when it is done"
}
owner_of() { stat -c '%U:%G' "$1"; }
mode_of() { stat -c '%a' "$1"; }
ours_file() { [ -f "$1" ] && grep -qxF "$MARK" "$1"; }
ours_unit() { ours_file "$UNIT_DIR/$1"; }
unit_state() { systemctl is-active "$1" 2>/dev/null || true; }
# enabled or enabled-runtime, compared by the printed state (the exit status is also 0 for static and indirect units).
unit_enabled() { case "$(systemctl is-enabled "$1" 2>/dev/null || true)" in enabled|enabled-runtime) return 0 ;; *) return 1 ;; esac; }
# Running instances of the action template (one per UI request): listed by pattern, they have no fixed names.
ui_action_jobs() { systemctl list-units --type=service --state=active,activating,deactivating,reloading --no-legend --plain 'jt-sync-ui-action@*.service' 2>/dev/null | awk '{print $1}' | tr '\n' ' ' || true; }
# Process ids of the service user.
user_processes() { getent passwd "$APP" >/dev/null || return 0; pgrep -u "$APP" | tr '\n' ' ' || true; }
# Stops the named units and waits until none is active or activating. Exits loudly otherwise.
stop_units() {
  local unit failed="" busy="" state waited=0
  for unit in "$@"; do
    if [ -f "$UNIT_DIR/$unit" ] || [ "$(unit_state "$unit")" != inactive ]; then
      systemctl stop "$unit" || failed="$failed $unit"
    fi
  done
  while :; do
    busy=""
    for unit in "$@"; do
      state=$(unit_state "$unit")
      case "$state" in inactive|failed|unknown|"") ;; *) busy="$busy $unit($state)" ;; esac
    done
    if [ -z "$busy" ] || [ "$waited" -ge "$STOP_WAIT_SECONDS" ]; then break; fi
    sleep 3; waited=$((waited + 3))
  done
  [ -z "$failed" ] || die "systemctl stop failed for:$failed; nothing removed or changed"
  [ -z "$busy" ] || die "still running after $STOP_WAIT_SECONDS seconds:$busy; nothing removed or changed"
}
# The sockets first (no new request or UI job), the UI service, then every action instance still running.
stop_ui() {
  local jobs
  # shellcheck disable=SC2086
  stop_units $UI_UNITS
  jobs=$(ui_action_jobs)
  # shellcheck disable=SC2086
  [ -z "$jobs" ] || stop_units $jobs
}
# A file written through a temporary sibling and a rename, so a failed copy never leaves a truncated target.
# Sets PUT_RESULT to changed or unchanged; any failure exits.
put_file() {
  local source=$1 target=$2 owner=$3 mode=$4
  PUT_RESULT=""
  [ -f "$source" ] || die "missing source file $source"
  [ ! -L "$target" ] || die "$target is a symbolic link"
  if [ -e "$target" ] && [ "$(owner_of "$target")" != "$owner" ]; then die "$target exists with owner $(owner_of "$target")"; fi
  if [ -f "$target" ] && cmp -s "$source" "$target"; then
    chmod "$mode" "$target" || die "cannot set mode $mode on $target"
    PUT_RESULT=unchanged; return 0
  fi
  install -o "${owner%:*}" -g "${owner#*:}" -m "$mode" "$source" "$target.new" || { rm -f "$target.new"; die "copy failed: $target"; }
  mv -f "$target.new" "$target" || die "rename failed: $target"
  PUT_RESULT=changed
}
# Creates a directory with owner and mode, or accepts it when the owner is the expected one.
# Root boundary: only for paths whose parent only root can write. Inside $STATE the service user does the work.
ensure_dir() {
  local path=$1 owner=$2 mode=$3
  if [ -L "$path" ] || { [ -e "$path" ] && [ ! -d "$path" ]; }; then die "$path exists and is not a directory"; fi
  if [ -d "$path" ]; then
    [ "$(owner_of "$path")" = "$owner" ] || die "$path exists with owner $(owner_of "$path"), expected $owner"
    [ "$(mode_of "$path")" = "$mode" ] || { chmod "$mode" "$path" || die "cannot set mode $mode on $path"; say "mode $mode set on $path"; }
  else
    install -d -o "${owner%:*}" -g "${owner#*:}" -m "$mode" "$path" || die "cannot create $path"
    say "created $path ($owner $mode)"
  fi
}

# --- Running as the service user ----------------------------------------------------------------
# The engine CLI with a given configuration file. Runs from / so the caller's working directory never matters.
as_config() { local config=$1; shift; (cd / && exec 9>&- && exec runuser -u "$APP" -- env JT_SYNC_APPROVED_FLOWS="$APPROVED_FLOWS" "$NODE" "$BUNDLE" "$@" --config "$config"); }
as_flow() { local flow=$1; shift; as_config "$FLOWS/$flow/config.json" "$@"; }
# A plain command as the service user. Root boundary: every path inside $STATE (which the service user can write
# and therefore redirect with links) is read, written or deleted only through this.
as_user() { (cd / && exec 9>&- && exec runuser -u "$APP" -- "$@"); }

# --- Credentials ---------------------------------------------------------------------------------
# Both files of a directory: regular, root:jt-sync-engine 640, each variable assigned exactly once and without an
# inline comment (the runtime would silently strip it). Values are never read into the shell or printed.
credential_files_ok() { local file; for file in jira.env trello.env; do credential_file_ok "$1" "$file" || return 1; done; }
credential_file_ok() {
  local dir=$1 file=$2
  [ -f "$dir/$file" ] && [ ! -L "$dir/$file" ] || { say "missing: $dir/$file"; return 1; }
  [ "$(owner_of "$dir/$file")" = "root:$APP" ] && [ "$(mode_of "$dir/$file")" = 640 ] || { say "wrong owner or mode (need root:$APP 640): $dir/$file"; return 1; }
  credential_content_ok "$dir/$file"
}
# The variables of one credential file (named jira.env or trello.env), without the owner and mode check.
credential_content_ok() {
  local path=$1 names name assign
  case "${path##*/}" in jira.env) names="JIRA_EMAIL JIRA_API_TOKEN" ;; trello.env) names="TRELLO_API_KEY TRELLO_API_TOKEN" ;; *) say "not a credential file: $path"; return 1 ;; esac
  for name in $names; do
    assign="^[[:space:]]*(export[[:space:]]+)?${name}[[:space:]]*="
    grep -Eq "${assign}[[:space:]]*[^[:space:]]" "$path" || { say "variable $name missing in $path"; return 1; }
    [ "$(grep -Ec "$assign" "$path")" = 1 ] || { say "variable $name is assigned more than once in $path"; return 1; }
    if grep -Eq "${assign}.*[[:space:]]#" "$path"; then say "inline comment after $name in $path: put the value alone on its line"; return 1; fi
  done
}

# --- Flows ---------------------------------------------------------------------------------------
# Lower-case letters, digits and dashes, starting with a letter or digit, at most 32 characters; not soak, shared or new.
valid_flow() {
  case "$1" in ""|-*|*[!a-z0-9-]*) return 1 ;; esac
  [ "${#1}" -le 32 ] && [ "$1" != soak ] && [ "$1" != shared ] && [ "$1" != new ]
}
need_flow_name() { valid_flow "${1:-}" || die "flow name must match ^[a-z0-9][a-z0-9-]*\$ (at most 32 characters) and must not be soak, shared or new"; }
# An installed flow: its directory exists, is a real directory and belongs to root and the service group.
need_flow() {
  need_flow_name "$1"
  [ -d "$FLOWS/$1" ] && [ ! -L "$FLOWS/$1" ] || die "flow $1 is not added (no $FLOWS/$1)"
  [ "$(owner_of "$FLOWS/$1")" = "root:$APP" ] || die "$FLOWS/$1 has owner $(owner_of "$FLOWS/$1"), expected root:$APP"
}
list_flows() {
  local dir name
  [ -d "$FLOWS" ] && [ ! -L "$FLOWS" ] || return 0
  for dir in "$FLOWS"/*; do
    name=${dir##*/}
    if [ -d "$dir" ] && [ ! -L "$dir" ] && valid_flow "$name"; then printf '%s\n' "$name"; fi
  done
}
# The units of one flow, timer first and the engine last.
flow_units() { printf '%s ' "jt-sync-engine-backup@$1.timer" "jt-sync-engine-backup@$1.service" "jt-sync-engine@$1.service"; }
# Process ids of the service user that run with the configuration of this flow.
flow_processes() { getent passwd "$APP" >/dev/null || return 0; pgrep -u "$APP" -f "$FLOWS/$1/config[.]json" | tr '\n' ' ' || true; }
# The engine instance of the flow is not running and no process of the service user uses its configuration.
flow_stopped() {
  case "$(unit_state "jt-sync-engine@$1.service")" in inactive|failed|unknown|"") ;; *) return 1 ;; esac
  [ -z "$(flow_processes "$1")" ]
}
flow_running() { ! flow_stopped "$1"; }
# Every unit of the flow is stopped and disabled and no process of the service user uses its configuration.
flow_quiet() {
  local unit
  for unit in $(flow_units "$1"); do
    case "$(unit_state "$unit")" in inactive|failed|unknown|"") ;; *) say "flow $1: $unit is $(unit_state "$unit")"; return 1 ;; esac
    if unit_enabled "$unit"; then say "flow $1: $unit is enabled"; return 1; fi
  done
  [ -z "$(flow_processes "$1")" ] || { say "flow $1: processes use its configuration"; return 1; }
}
# Waits until the flow has completed a cycle that started after the given ISO time.
wait_cycle() {
  local since=$1 flow=$2 json result _
  for _ in $(seq 1 24); do
    json=$(as_flow "$flow" status --json 2>/dev/null || true)
    result=$(printf '%s' "$json" | "$NODE" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const since=Date.parse(process.argv[1].endsWith("Z")?process.argv[1]:process.argv[1]+"Z");const d=JSON.parse(s);const c=[d.lastCompletedCycle,d.lastCycle].find(x=>x&&x.status==="complete"&&Date.parse(x.startedAt)>=since);process.stdout.write(c?c.finishedAt:"")}catch{}})' "$since" || true)
    [ -n "$result" ] && { say "first cycle complete at $result (flow $flow)"; return 0; }
    sleep 5
  done
  say "no completed cycle within 120 seconds; read: journalctl -u jt-sync-engine@$flow.service -n 50"
  return 1
}
# The engine is installed: the service user, a current release and the three flow templates.
need_installed() {
  local unit file
  getent passwd "$APP" >/dev/null || die "the engine is not installed (no user $APP); run install.sh first"
  [ -n "$NODE" ] && [ -x "$NODE" ] || die "no usable Node binary recorded in $BASE/current/node-bin; run install.sh again"
  for file in "$BUNDLE" "$BASE/current/ui/server.mjs"; do [ -f "$file" ] || die "release incomplete: $file missing; run install.sh again"; done
  for unit in $FLOW_TEMPLATES; do ours_unit "$unit" || die "unit template $unit missing; run install.sh again"; done
}
# check-config of a configuration file, run as the service user. Prints the ten fields in a fixed order, one per
# line, and fails unless the output is one JSON object with exactly these keys, each a string (dryRun and soak:
# booleans) without control characters.
CONFIG_FIELDS="flow projectKey projectId boardShortLink boardId stateFile jiraCredentials trelloCredentials dryRun soak"
config_fields() {
  local json
  # Only standard output is parsed; on a refusal the engine's message (standard error) is shown instead.
  if ! json=$(as_config "$1" check-config 2>/dev/null); then as_config "$1" check-config 2>&1 >/dev/null | head -n 3 || true; return 1; fi
  # shellcheck disable=SC2016,SC2086
  printf '%s' "$json" | "$NODE" -e '
    let s = ""; process.stdin.on("data", d => s += d).on("end", () => {
      const keys = process.argv.slice(1), flags = ["dryRun", "soak"];
      let o; try { o = JSON.parse(s); } catch { o = null; }
      const bad = !o || typeof o !== "object" || Array.isArray(o) || Object.keys(o).sort().join() !== [...keys].sort().join()
        || keys.some(k => flags.includes(k) ? typeof o[k] !== "boolean" : typeof o[k] !== "string" || !o[k] || /[\u0000-\u001f\u007f]/.test(o[k]));
      if (bad) { process.stdout.write("check-config output is not the expected record\n"); process.exit(1); }
      process.stdout.write(keys.map(k => String(o[k])).join("\n") + "\n");
    });' $CONFIG_FIELDS
}
# Checks a flow configuration file with the installed release: its flow, state file and credential files must be
# exactly those of FLOW, and it has no soak section. Sets CFG_BOARD, CFG_PROJECT, CFG_KEY, CFG_SHORT, CFG_DRY.
check_flow_config() {
  local flow=$1 file=$2 out c_flow c_state c_jira c_trello c_soak
  out=$(config_fields "$file") || { say "the installed release refuses the configuration: $out"; return 1; }
  { IFS= read -r c_flow; IFS= read -r CFG_KEY; IFS= read -r CFG_PROJECT; IFS= read -r CFG_SHORT; IFS= read -r CFG_BOARD
    IFS= read -r c_state; IFS= read -r c_jira; IFS= read -r c_trello; IFS= read -r CFG_DRY; IFS= read -r c_soak; } <<EOF_FIELDS
$out
EOF_FIELDS
  [ "$c_flow" = "$flow" ] || { say "the configuration names flow $c_flow, not $flow"; return 1; }
  [ "$c_state" = "$STATE/$flow.sqlite" ] || { say "the configuration must have the state file $STATE/$flow.sqlite"; return 1; }
  [ "$c_jira" = "$FLOWS/$flow/jira.env" ] || { say "the configuration must have the Jira credentials $FLOWS/$flow/jira.env"; return 1; }
  [ "$c_trello" = "$FLOWS/$flow/trello.env" ] || { say "the configuration must have the Trello credentials $FLOWS/$flow/trello.env"; return 1; }
  [ "$c_soak" = false ] || { say "the configuration of a flow must have no soak section"; return 1; }
}
# Checks a copy of SOURCE (a root-owned temporary file) and installs it as the flow's config.json. Starts nothing.
# Exit 3: installed, but the credential files are incomplete.
add_flow() {
  local flow=$1 source=$2 dir check board project short key dry other fields o_board o_project
  need_flow_name "$flow"
  need_installed
  dir=$FLOWS/$flow
  ensure_dir "$FLOWS" "root:$APP" 750
  ensure_dir "$dir" "root:$APP" 750
  # The private copy is what gets checked and installed.
  check=$dir/config.json.check
  rm -f "$check"
  install -o root -g "$APP" -m 640 "$source" "$check" || { rm -f "$check"; die "copy failed: $check; nothing changed"; }
  check_flow_config "$flow" "$check" || { rm -f "$check"; die "configuration refused; nothing changed"; }
  board=$CFG_BOARD project=$CFG_PROJECT short=$CFG_SHORT key=$CFG_KEY dry=$CFG_DRY
  # Never two engines on one board or one project.
  for other in $(list_flows); do
    [ "$other" != "$flow" ] || continue
    # A flow directory without a configuration cannot run; nothing to compare.
    [ -f "$FLOWS/$other/config.json" ] || continue
    fields=$(config_fields "$FLOWS/$other/config.json") || { rm -f "$check"; die "cannot check the configuration of flow $other: $fields"; }
    o_project=$(printf '%s\n' "$fields" | sed -n 3p); o_board=$(printf '%s\n' "$fields" | sed -n 5p)
    if [ "$o_board" = "$board" ] || [ "$o_project" = "$project" ]; then
      rm -f "$check"; die "flow $other already keeps board $board or project $project in step"
    fi
  done
  if [ -f "$dir/config.json" ] && ! cmp -s "$check" "$dir/config.json" && ! flow_stopped "$flow"; then
    rm -f "$check"; die "flow $flow runs with another configuration; stop it first"
  fi
  put_file "$check" "$dir/config.json" "root:$APP" 640
  rm -f "$check"
  say "configuration $PUT_RESULT: $dir/config.json (project $key, board $short, dry run $dry)"
  if ! credential_files_ok "$dir"; then say "flow $flow is not startable yet: credentials incomplete in $dir"; exit 3; fi
  say "flow $flow added; nothing enabled or started"
}
# Enables and starts the engine and its daily backup timer, then waits for a completed cycle (exit 4 if none).
start_flow() {
  local flow=$1 since
  need_flow "$flow"
  need_installed
  [ -f "$FLOWS/$flow/config.json" ] || die "flow $flow has no configuration"
  credential_files_ok "$FLOWS/$flow" || die "credentials incomplete for flow $flow; nothing started"
  # A newer release may have changed the rules: the installed configuration must still pass.
  check_flow_config "$flow" "$FLOWS/$flow/config.json" || die "flow $flow not started"
  since=$(date -u +%Y-%m-%dT%H:%M:%S) || die "cannot read the clock; nothing started"
  systemctl enable --quiet "jt-sync-engine@$flow.service" "jt-sync-engine-backup@$flow.timer" || die "systemctl enable failed for flow $flow"
  systemctl start "jt-sync-engine@$flow.service" "jt-sync-engine-backup@$flow.timer" || die "systemctl start failed for flow $flow"
  say "jt-sync-engine@$flow.service and jt-sync-engine-backup@$flow.timer enabled and started"
  wait_cycle "$since" "$flow" || exit 4
}
# Stops the backup timer, the backup service and the engine instance, then disables them. Removes nothing.
stop_flow() {
  local flow=$1 busy
  need_flow_name "$flow"
  # shellcheck disable=SC2046
  stop_units $(flow_units "$flow")
  busy=$(flow_processes "$flow")
  [ -z "$busy" ] || die "processes of flow $flow still running (pids $busy)"
  # Persistent and runtime enablement: either would let it start again.
  { systemctl disable --quiet "jt-sync-engine@$flow.service" "jt-sync-engine-backup@$flow.timer" \
    && systemctl disable --runtime --quiet "jt-sync-engine@$flow.service" "jt-sync-engine-backup@$flow.timer"; } \
    || die "systemctl disable failed for flow $flow; it is stopped but would start again at boot"
  say "flow $flow stopped and disabled"
}
# Stops the flow and deletes its configuration and credentials. With "purge" also its state, backups and adoption files.
remove_flow() {
  local flow=$1 purge=${2:-} dir
  need_flow_name "$flow"
  stop_flow "$flow"
  dir=$FLOWS/$flow
  if [ -e "$dir" ] || [ -L "$dir" ]; then
    [ -d "$dir" ] && [ ! -L "$dir" ] && [ "$(owner_of "$dir")" = "root:$APP" ] || die "$dir has an unexpected owner or type; left as it is"
    rm -rf --one-file-system "$dir" || die "cannot remove $dir"
    say "removed $dir (configuration and credentials)"
  else say "$dir already absent"; fi
  if [ "$purge" != purge ]; then say "kept: $STATE/$flow.sqlite, its backups in $STATE/backups and $STATE/adoption/$flow"; return 0; fi
  # Deleted as the service user; find -P never follows a link. A flow name holds no dot, so $flow.sqlite* names
  # only this flow's state, journals and locks.
  local d='[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]' t='[0-9][0-9][0-9][0-9][0-9][0-9]'
  as_user find -P "$STATE" -mindepth 1 -maxdepth 1 -type f -name "$flow.sqlite*" -print -delete || die "cannot delete the state of flow $flow"
  if as_user test -d "$STATE/backups"; then
    as_user find -P "$STATE/backups" -mindepth 1 -maxdepth 1 -type f \( -name "$flow-${d}T${t}Z.sqlite" -o -name "$flow-${d}T${t}Z.sqlite.partial" \) -print -delete || die "cannot delete the backups of flow $flow"
  fi
  if as_user test -d "$STATE/adoption"; then
    as_user find -P "$STATE/adoption" -mindepth 1 -maxdepth 1 -type d -name "$flow" -prune -exec rm -rf -- {} + || die "cannot delete the adoption files of flow $flow"
  fi
  say "flow $flow removed with its state, backups and adoption files"
}
# adopt_flow FLOW plan|dry-run|apply [--rule R] [--archived M]: runs as the service user. The plan, the report and
# each command's output stay in $STATE/adoption/FLOW (the web UI reads them).
adopt_flow() {
  local flow=$1 action=$2 dir plan file code=0
  shift 2
  need_flow "$flow"
  need_installed
  [ -f "$FLOWS/$flow/config.json" ] || die "flow $flow has no configuration"
  credential_files_ok "$FLOWS/$flow" || die "credentials incomplete for flow $flow"
  dir=$STATE/adoption/$flow
  (umask 077; as_user mkdir -p -- "$dir") || die "cannot create $dir as $APP"
  as_user chmod 700 "$STATE/adoption" "$dir" || die "cannot set mode 700 on $dir as $APP"
  plan=$dir/adoption-plan.json
  file=$(umask 077; as_user mktemp "$dir/$action-$(date -u +%Y%m%dT%H%M%SZ).XXXXXX") || die "cannot create an output file in $dir"
  case "$action" in
    plan) set -- adopt-plan --out "$dir" ;;
    dry-run) set -- adopt-apply --plan "$plan" --dry-run "$@" ;;
    apply)
      # A running or enabled instance could start writing in the middle of the import.
      if ! flow_stopped "$flow" || unit_enabled "jt-sync-engine@$flow.service"; then die "flow $flow runs or is enabled; stop it first"; fi
      if [ "${1:-}" = "--plan-file" ]; then plan=${2:?--plan-file needs a path}; shift 2; fi
      set -- adopt-apply --plan "$plan" "$@" ;;
    *) die "unknown adoption step $action" ;;
  esac
  # The exit code is the engine's, not tee's.
  (set -o pipefail; as_flow "$flow" "$@" 2>&1 | as_user tee -a "$file") || code=$?
  say "output kept in $file"
  return "$code"
}
