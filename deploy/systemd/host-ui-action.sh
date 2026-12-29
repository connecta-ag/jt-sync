#!/bin/bash
# The web UI's root helper, one instance per connection of jt-sync-ui-action.socket (jt-sync-ui-action@.service).
# Reads one JSON request line from standard input (the socket), at most 256 KiB:
#   {"action":"start"|"stop","flow":FLOW,"operator":NAME}
#   {"action":"reactivate","flow":FLOW,"pairId":N,"operator":NAME}
#   {"action":"update-config","flow":FLOW,"operator":NAME,"configJson":TEXT}
#   {"action":"prepare-dry-run","flow":FLOW,"operator":NAME,"label":LABEL,"credentialSource":SOURCE,"configJson":TEXT,
#    "rule":RULE,"archived":MODE}                                              (rule and archived optional)
#   {"action":"activate-flow","flow":FLOW,"operator":NAME,"planSha256":HEX,"priorSyncOffConfirmed":BOOL,
#    "configJson":TEXT,"rule":RULE,"archived":MODE}       (all but planSha256 optional; true required to adopt pairs)
#   {"action":"cancel-draft"|"remove-flow","flow":FLOW,"operator":NAME}
#   {"action":"complete-adoption","flow":FLOW,"operator":NAME}
#   {"action":"set-credentials","flow":"shared"|FLOW,"operator":NAME,"provider":"jira","email":V,"apiToken":V}
#   {"action":"set-credentials","flow":"shared"|FLOW,"operator":NAME,"provider":"trello","apiKey":V,"apiToken":V}
#   {"action":"use-shared-credentials","flow":FLOW,"operator":NAME,"providers":["jira","trello"]}
# N: 1 to 999999999; NAME (optional): [A-Za-z0-9._@+-]{0,64}. Any other action, field or value is refused. Node
# parses the request; nothing of it is evaluated by the shell.
# Answers with newline-delimited JSON: {"type":"log","line":"..."} per output line, then one
# {"type":"done","ok":true|false,"exitCode":N,"message":"..."}. Holds the host operation lock for the whole action.
#   start          enables and starts the flow, then waits for a completed cycle; refused for an unactivated draft.
#   stop           stops and disables the flow.
#   reactivate     stops the flow if it runs, runs reactivate --pair N as the service user, starts it again if it ran.
#   update-config  TEXT is the complete config.json. Backs up the installed one, stops the flow if it runs, checks and
#                  installs the new one (restored when refused) and starts a flow that ran.
#   prepare-dry-run  a new flow, or again a stopped, never-started draft: writes the approved-flows.json entry (Jira
#                  site and ids from the configuration, LABEL, NAME, UTC time), copies the credentials of SOURCE
#                  (shared or another flow), installs the configuration stopped (refused: rolled back), then runs
#                  adopt-plan and the adoption dry run (GET requests only) and logs "planSha256 HEX".
#   activate-flow  refused unless the flow is stopped and disabled, the plan's SHA-256 is HEX and its Jira site, board
#                  and project are the configuration's. Applies the plan when it has pairs, then starts the flow.
#   cancel-draft   a registered, stopped draft that never ran: removed with its state, adoption files and entry.
#   complete-adoption  an adopted flow (a pair with adoption evidence, or one waiting in its adoption suspension or
#                  hold) with its adoption plan. Refused under a global pause, and under a flow pause other than the
#                  engine's own flow breaker ("Flow breaker: ..."). Stops the flow if running/enabled, lifts a flow
#                  breaker pause, runs adopt_flow apply with the flow's configured options, and restarts it if it ran.
#   remove-flow    a stopped, disabled flow: configuration, credentials and entry removed; state and backups stay.
#   set-credentials  V: one line of 1 to 1024 printable characters without spaces, quotes, #, $, backslash or
#                  backtick. Installed root:jt-sync-engine 640; running flows restart. For shared, every flow whose
#                  file had the previous shared fingerprint gets the new file.
#   use-shared-credentials  copies the shared file(s) into the flow; restarts it when it ran.
# Credential values are never logged: only flow names, counts and fingerprints.
# A closed connection never stops an action halfway: SIGPIPE is ignored and output to a gone client is dropped.
set -euo pipefail
. "$(dirname "$0")/host-lib.sh"
trap '' PIPE
# The helper's private temporary directories lie here.
UI_ACTION_TMP=/run
DONE=0
TMP=
action="" flow="" operator=""

# A JSON string from any text: backslash, quote and tab escaped, other control characters dropped.
json_str() {
  local s=$1
  s=${s//\\/\\\\}; s=${s//\"/\\\"}; s=${s//$'\t'/\\t}
  s=$(printf '%s' "$s" | LC_ALL=C tr -d '\000-\037\177')
  printf '"%s"' "$s"
}
emit() { printf '%s\n' "$1" 2>/dev/null || true; }
log() { emit "{\"type\":\"log\",\"line\":$(json_str "$1")}"; }
finish() {
  local code=$1 ok=false
  [ "$code" -ne 0 ] || ok=true
  DONE=1
  printf 'jt-sync-ui-action: %s %s by %s: exit %s (%s)\n' "${action:-?}" "${flow:-?}" "${operator:-unknown}" "$code" "$2" >&2
  emit "{\"type\":\"done\",\"ok\":$ok,\"exitCode\":$code,\"message\":$(json_str "$2")}"
  exit "$code"
}
# The library's refusals end the request with a done line.
die() { log "refused: $*"; finish 2 "refused: $*"; }
trap '[ -z "$TMP" ] || rm -rf -- "$TMP"; [ "$DONE" = 1 ] || { DONE=1; emit "{\"type\":\"done\",\"ok\":false,\"exitCode\":1,\"message\":\"helper ended without a result\"}"; }' EXIT
# Runs a command or function in a subshell with its output as log lines; returns its exit code. Inside it, a refusal
# is a plain line and an exit. Always call it where the result is tested.
run_logged() {
  local line
  ( die() { printf 'refused: %s\n' "$*" >&2; exit 1; }; "$@" ) 2>&1 | while IFS= read -r line || [ -n "$line" ]; do log "$line"; done
  return "${PIPESTATUS[0]}"
}

need_root
# One line, bounded: at most 262145 bytes (LC_ALL=C) within 10 seconds. Standard input is closed right after, so no
# child inherits the client socket.
payload=""
status=0
LC_ALL=C IFS= read -r -t 10 -n 262145 payload || status=$?
exec </dev/null
[ "$status" -le 1 ] || finish 2 "refused: no complete request within 10 seconds"
size=$(printf '%s' "$payload" | LC_ALL=C wc -c | tr -d ' ')
[ "$size" -le 262144 ] || finish 2 "refused: request larger than 256 KiB"
[ -n "$payload" ] || finish 2 "refused: empty request"
[ -n "$NODE" ] && [ -x "$NODE" ] || finish 2 "refused: the engine is not installed (no Node binary); run install.sh"
# shellcheck disable=SC2016
fields=$(printf '%s' "$payload" | "$NODE" -e '
  let s = ""; process.stdin.setEncoding("utf8").on("data", d => s += d).on("end", () => {
    const no = m => { process.stdout.write("refused: " + m + "\n"); process.exit(1); };
    let r; try { r = JSON.parse(s); } catch { no("request is not JSON"); }
    if (!r || typeof r !== "object" || Array.isArray(r)) no("request is not a JSON object");
    const allowed = {start: ["action", "flow", "operator"], stop: ["action", "flow", "operator"], reactivate: ["action", "flow", "pairId", "operator"],
      "update-config": ["action", "flow", "operator", "configJson"],
      "prepare-dry-run": ["action", "flow", "operator", "label", "credentialSource", "configJson", "rule", "archived"],
      "activate-flow": ["action", "flow", "operator", "planSha256", "priorSyncOffConfirmed", "configJson", "rule", "archived"],
      "cancel-draft": ["action", "flow", "operator"], "remove-flow": ["action", "flow", "operator"], "complete-adoption": ["action", "flow", "operator"],
      "set-credentials": ["action", "flow", "operator", "provider", "email", "apiKey", "apiToken"],
      "use-shared-credentials": ["action", "flow", "operator", "providers"]};
    if (typeof r.action !== "string" || !Object.hasOwn(allowed, r.action)) no("unknown action");
    if (Object.keys(r).some(k => !allowed[r.action].includes(k))) no("unknown field for " + r.action);
    const flowName = v => typeof v === "string" && /^[a-z0-9][a-z0-9-]{0,31}$/.test(v) && !["soak", "shared", "new"].includes(v);
    if (!(flowName(r.flow) || r.flow === "shared" && r.action === "set-credentials")) no("invalid flow name");
    const op = r.operator ?? "";
    if (typeof op !== "string" || !/^[A-Za-z0-9._@+-]{0,64}$/.test(op)) no("invalid operator");
    let pair = "";
    if (r.action === "reactivate") {
      pair = typeof r.pairId === "number" && Number.isSafeInteger(r.pairId) ? String(r.pairId) : typeof r.pairId === "string" ? r.pairId : "";
      if (!/^[1-9][0-9]{0,8}$/.test(pair)) no("pairId must be an integer from 1 to 999999999");
    }
    let c;
    if (r.action === "update-config" || r.action === "prepare-dry-run" || r.configJson !== undefined) {
      try { c = typeof r.configJson === "string" ? JSON.parse(r.configJson) : undefined; } catch { no("configJson is not JSON"); }
      if (!c || typeof c !== "object" || Array.isArray(c)) no("configJson must be a JSON object text");
      if (c.flow !== r.flow) no("configJson names another flow");
    }
    const oneLine = (v, max) => typeof v === "string" && !!v.trim() && v.length <= max && !/[\u0000-\u001f\u007f]/.test(v);
    let label = "", source = "", sha = "";
    if (r.rule !== undefined && !["trello-leads", "last-change-wins"].includes(r.rule)) no("rule must be trello-leads or last-change-wins");
    if (r.archived !== undefined && !["suspended", "skip"].includes(r.archived)) no("archived must be suspended or skip");
    if (r.action === "prepare-dry-run") {
      if (!oneLine(r.label, 80)) no("label must be one line of 1 to 80 characters");
      label = r.label.trim();
      source = r.credentialSource;
      if (!(source === "shared" || flowName(source)) || source === r.flow) no("credentialSource must be shared or another flow");
      const j = c.jira ?? {}, t = c.trello ?? {}, type = j.issueType ?? {};
      let site; try { site = new URL(j.site); } catch { no("configJson has no valid Jira site"); }
      if (typeof j.site !== "string" || /[\s\u0000-\u001f\u007f?#]/.test(j.site) || site.protocol !== "https:" || site.username || site.password || site.pathname !== "/"
        || j.site.replace(/\/$/, "").toLowerCase() !== site.origin.toLowerCase()) no("the Jira site must be an https origin without path or credentials");
      if (!/^[a-f0-9]{24}$/.test(t.boardId ?? "") || !/^[A-Za-z0-9]{8}$/.test(t.boardShortLink ?? "") || !/^\d{1,12}$/.test(j.projectId ?? "")
        || !/^[A-Z][A-Z0-9_]{0,19}$/.test(j.projectKey ?? "") || !/^\d{1,12}$/.test(type.id ?? "") || !oneLine(type.name, 60)) no("configJson has no valid board, project or issue type ids");
    }
    let prior = "";
    if (r.action === "activate-flow") {
      if (r.priorSyncOffConfirmed !== undefined && typeof r.priorSyncOffConfirmed !== "boolean") no("priorSyncOffConfirmed must be true or false");
      prior = r.priorSyncOffConfirmed === true ? "true" : "";
      sha = r.planSha256;
      if (typeof sha !== "string" || !/^[a-f0-9]{64}$/.test(sha)) no("planSha256 must be 64 lower-case hex digits");
    }
    // The values are checked here and written by a second Node below; only the provider names leave this step.
    const valueOk = v => typeof v === "string" && /^[\x21-\x7e]{1,1024}$/.test(v) && !/[#"\x27`$\\]/.test(v);
    let provider = "", providers = "";
    if (r.action === "set-credentials") {
      if (r.provider !== "jira" && r.provider !== "trello") no("provider must be jira or trello");
      const need = r.provider === "jira" ? ["email", "apiToken"] : ["apiKey", "apiToken"];
      if (["email", "apiKey"].some(k => !need.includes(k) && r[k] !== undefined)) no("unknown field for " + r.provider + " credentials");
      if (!need.every(k => valueOk(r[k]))) no("credential values must be one line of 1 to 1024 printable characters without spaces, quotes, #, $, backslash or backtick");
      if (r.provider === "jira" && !/^[^@]+@[^@]+\.[^@]+$/.test(r.email)) no("email must be an e-mail address");
      provider = r.provider;
    }
    if (r.action === "use-shared-credentials") {
      const list = r.providers ?? ["jira", "trello"];
      if (!Array.isArray(list) || !list.length || list.some(p => p !== "jira" && p !== "trello") || new Set(list).size !== list.length) no("providers must be a non-empty list of jira and trello");
      providers = ["jira", "trello"].filter(p => list.includes(p)).join(" ");
    }
    process.stdout.write([r.action, r.flow, pair, op || "unknown", label, source, r.rule ?? "", r.archived ?? "", sha, c ? "config" : "", prior, provider, providers, "end"].join("\n") + "\n");
  });' 2>&1) || finish 2 "$(printf '%s' "$fields" | head -n 1)"
{ IFS= read -r action; IFS= read -r flow; IFS= read -r pair; IFS= read -r operator; IFS= read -r label; IFS= read -r source
  IFS= read -r rule; IFS= read -r archived; IFS= read -r plan_sha; IFS= read -r has_config; IFS= read -r prior; IFS= read -r provider; IFS= read -r providers; IFS= read -r _; } <<EOF_FIELDS
$fields
EOF_FIELDS
# A new flow (prepare-dry-run) or a draft whose directory an earlier failure removed (cancel-draft) need no directory.
# set-credentials: "shared" names $SHARED.
case "$action" in
  prepare-dry-run|cancel-draft) need_flow_name "$flow" ;;
  set-credentials) [ "$flow" = shared ] || need_flow "$flow" ;;
  start|stop|reactivate|update-config|activate-flow|remove-flow|complete-adoption|use-shared-credentials) need_flow "$flow" ;;
  *) finish 2 "refused: unknown action" ;;
esac
case "$action" in update-config|prepare-dry-run|activate-flow|cancel-draft|remove-flow|set-credentials|use-shared-credentials)
  TMP=$(umask 077 && mktemp -d "$UI_ACTION_TMP/jt-sync-ui-action.XXXXXX") || finish 1 "cannot create a temporary directory in $UI_ACTION_TMP"
  chmod 700 "$TMP" || finish 1 "cannot set mode 700 on $TMP"
  if [ -n "$has_config" ]; then
    # The Jira site is stored as its origin, the form the registry and the engine compare.
    # shellcheck disable=SC2016
    printf '%s' "$payload" | (umask 077 && "$NODE" -e '
      let s = ""; process.stdin.setEncoding("utf8").on("data", d => s += d).on("end", () => {
        const config = JSON.parse(JSON.parse(s).configJson);
        try { const u = new URL(config.jira.site); if (u.protocol === "https:" && u.pathname === "/" && !u.username && !u.password && !u.search && !u.hash) config.jira.site = u.origin; } catch {}
        require("node:fs").writeFileSync(process.argv[1], JSON.stringify(config, null, 2) + "\n", {mode: 0o600, flag: "wx"});
      });' "$TMP/config.json") || finish 1 "cannot write the configuration into $TMP"
  fi
  if [ "$action" = set-credentials ]; then
    # The values reach Node on standard input (printf is a builtin: no argument list shows them); nothing prints them.
    # shellcheck disable=SC2016
    printf '%s' "$payload" | (umask 077 && "$NODE" -e '
      let s = ""; process.stdin.setEncoding("utf8").on("data", d => s += d).on("end", () => {
        const r = JSON.parse(s), v = r.provider === "jira" ? [["JIRA_EMAIL", r.email], ["JIRA_API_TOKEN", r.apiToken]] : [["TRELLO_API_KEY", r.apiKey], ["TRELLO_API_TOKEN", r.apiToken]];
        require("node:fs").writeFileSync(process.argv[1], v.map(([k, x]) => k + "=" + x + "\n").join(""), {mode: 0o600, flag: "wx"});
      });' "$TMP/$provider.env") || finish 1 "cannot write the credentials into $TMP"
  fi
  ;;
esac
payload=""
log "$action $flow${pair:+ pair $pair} requested by $operator"
with_host_lock
log "host lock held"

restore_config() { put_file "$TMP/config.backup" "$FLOWS/$flow/config.json" "root:$APP" 640; }
update_config() {
  local dir=$FLOWS/$flow was=0 code=0 again=""
  [ -f "$dir/config.json" ] || die "flow $flow has no configuration"
  (umask 077 && cat -- "$dir/config.json" >"$TMP/config.backup") || die "cannot back up $dir/config.json; nothing changed"
  log "installed configuration backed up"
  if flow_running "$flow"; then
    was=1; log "flow $flow runs: stopping it to install the configuration"
    run_logged stop_flow "$flow" || finish 1 "stop of flow $flow FAILED; configuration unchanged"
  else log "flow $flow is not running; it stays stopped"; fi
  run_logged add_flow "$flow" "$TMP/config.json" || code=$?
  if [ "$code" -ne 0 ]; then
    if [ -f "$dir/config.json" ] && cmp -s "$TMP/config.backup" "$dir/config.json"; then log "installed configuration unchanged"
    elif run_logged restore_config; then log "previous configuration restored"
    else finish 5 "configuration of flow $flow REFUSED and the previous configuration could NOT be restored; check $dir/config.json on the host"; fi
    if [ "$was" = 1 ]; then
      log "starting flow $flow again with its previous configuration"
      run_logged start_flow "$flow" || finish 4 "configuration of flow $flow REFUSED (previous one kept), and flow $flow did not start again"
      again=", flow $flow running again"
    fi
    finish "$code" "configuration of flow $flow REFUSED; previous configuration kept$again"
  fi
  if [ "$was" = 1 ]; then
    log "starting flow $flow with the new configuration"
    run_logged start_flow "$flow" || finish 4 "configuration of flow $flow installed, but flow $flow did not start again (or no cycle completed)"
    finish 0 "configuration of flow $flow installed, flow running again, first cycle complete"
  fi
  finish 0 "configuration of flow $flow installed; the flow stays stopped"
}
reactivate_pair() {
  [ -f "$FLOWS/$flow/config.json" ] || die "flow $flow has no configuration"
  as_flow "$flow" reactivate --pair "$pair"
}

# ---- Onboarding and removal ----------------------------------------------------------------------
# The registry (approved-flows.json): "has" exits 0 when FLOW is listed; "add" and "remove" write the new registry to
# OUT (a fresh 0600 file in $TMP) and print changed or absent. Another entry with the same board or project refuses.
# shellcheck disable=SC2016
REGISTRY_JS='
  const fs = require("node:fs"), [mode, file, flow, out, config, label, operator] = process.argv.slice(1);
  const no = m => { process.stdout.write(m + "\n"); process.exit(1); };
  let reg = {version: 1, flows: []};
  if (fs.existsSync(file)) { try { reg = JSON.parse(fs.readFileSync(file, "utf8")); } catch { no("the approved flows registry is not JSON"); } }
  if (!reg || reg.version !== 1 || !Array.isArray(reg.flows) || !reg.flows.every(e => e && typeof e === "object")) no("the approved flows registry is malformed");
  const present = reg.flows.some(e => e.flow === flow);
  if (mode === "has") process.exit(present ? 0 : 3);
  const write = flows => fs.writeFileSync(out, JSON.stringify({version: 1, flows}, null, 2) + "\n", {mode: 0o600, flag: "wx"});
  if (mode === "remove") {
    if (!present) { process.stdout.write("absent\n"); process.exit(0); }
    write(reg.flows.filter(e => e.flow !== flow)); process.stdout.write("changed\n"); process.exit(0);
  }
  const c = JSON.parse(fs.readFileSync(config, "utf8")), j = c.jira ?? {}, t = c.trello ?? {};
  const entry = {flow, label, jiraSite: j.site, boardId: t.boardId, boardShortLink: t.boardShortLink, projectId: j.projectId, projectKey: j.projectKey,
    issueType: {id: j.issueType?.id, name: j.issueType?.name}, approvedBy: operator, approvedAt: new Date().toISOString()};
  for (const e of reg.flows.filter(e => e.flow !== flow))
    for (const key of ["boardId", "boardShortLink", "projectId", "projectKey"])
      if (e[key] === entry[key]) no("flow " + e.flow + " is already approved for " + key + " " + entry[key]);
  write(present ? reg.flows.map(e => e.flow === flow ? entry : e) : [...reg.flows, entry]);
  process.stdout.write("changed\n");'
registry() { "$NODE" -e "$REGISTRY_JS" "$1" "$APPROVED_FLOWS" "$flow" "$TMP/approved-flows.json" "$TMP/config.json" "${label:-}" "$operator"; }
registry_has() { "$NODE" -e "$REGISTRY_JS" has "$APPROVED_FLOWS" "$flow" >/dev/null; }
put_registry() { put_file "$TMP/approved-flows.json" "$APPROVED_FLOWS" "root:$APP" 640; say "approved flows registry $PUT_RESULT: $APPROVED_FLOWS"; }

# The flow's state file, opened read-only by the service user: "unused" when it does not exist or records no cycle,
# pair, create intent or enablement. Any read error refuses.
# shellcheck disable=SC2016
STATE_JS='
  const fs = require("node:fs"), [file, flow] = process.argv.slice(1);
  if (!fs.existsSync(file)) { process.stdout.write("unused\n"); process.exit(0); }
  const db = new (require("node:sqlite").DatabaseSync)(file, {readOnly: true});
  const read = (sql, pick) => { try { return pick(db.prepare(sql).get(flow)); } catch (e) { if (/no such table/.test(e.message)) return 0; throw e; } };
  const cycles = read("SELECT value FROM cursors WHERE flow=? AND name=\x27completedCycles\x27", row => Number(JSON.parse(row?.value ?? "0")) || 0);
  const pairs = read("SELECT count(*) AS n FROM pairs WHERE flow=?", row => Number(row.n) || 0);
  const intents = read("SELECT count(*) AS n FROM create_intents WHERE flow=?", row => Number(row.n) || 0);
  const enabled = read("SELECT value FROM cursors WHERE flow=? AND name=\x27enabledAt\x27", row => row?.value ? 1 : 0);
  db.close();
  process.stdout.write(cycles || pairs || intents || enabled ? cycles + " completed cycles, " + pairs + " pairs\n" : "unused\n");'
state_unused() {
  local use
  use=$(as_user "$NODE" --no-warnings -e "$STATE_JS" "$STATE/$flow.sqlite" "$flow" 2>/dev/null) || { say "the state of flow $flow cannot be read"; return 1; }
  [ "$use" = unused ] || { say "flow $flow has run before ($use)"; return 1; }
}
# Pairs adopt-apply adopts or stores suspended, after the plan's Jira site, board and project were compared with the
# configuration's. Arguments: the plan copy and the configuration.
# shellcheck disable=SC2016
PLAN_JS='
  const fs = require("node:fs"), no = m => { process.stdout.write(m + "\n"); process.exit(1); };
  let p, c; try { p = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); c = JSON.parse(fs.readFileSync(process.argv[2], "utf8")); } catch { no("the adoption plan or configuration is not valid JSON"); }
  const origin = v => { try { return new URL(v).origin; } catch { return null; } };
  const site = origin(c?.jira?.site);
  if (!site || origin(p?.project?.url) !== site || !c.trello?.boardId || p.board?.id !== c.trello.boardId || !c.jira.projectId || p.project?.id !== c.jira.projectId)
    no("the adoption plan does not match the Jira site, board or project of the configuration");
  const n = [p.counts?.mutualPairs, p.counts?.repairablePairs];
  if (!n.every(x => Number.isSafeInteger(x) && x >= 0)) no("the adoption plan is incomplete");
  process.stdout.write(String(n[0] + n[1] + (c.adoption?.manualPairs ?? []).length));'
plan_file() { printf '%s' "$STATE/adoption/$flow/adoption-plan.json"; }
ADOPT=()
adopt_options() { ADOPT=(); [ -z "$rule" ] || ADOPT+=(--rule "$rule"); [ -z "$archived" ] || ADOPT+=(--archived "$archived"); }
source_dir() { case "$source" in shared) printf '%s' "$SHARED" ;; *) printf '%s' "$FLOWS/$source" ;; esac; }
# The draft's files: its directory, the credentials of the source (copied by root) and the registry.
install_draft() {
  local src file
  src=$(source_dir)
  ensure_dir "$FLOWS" "root:$APP" 750
  ensure_dir "$FLOWS/$flow" "root:$APP" 750
  for file in jira.env trello.env; do put_file "$src/$file" "$FLOWS/$flow/$file" "root:$APP" 640; done
  say "credentials of $source copied to $FLOWS/$flow (root:$APP 640)"
  put_registry
}
existed=0
rollback_draft() {
  local file
  if [ -f "$TMP/registry.backup" ]; then put_file "$TMP/registry.backup" "$APPROVED_FLOWS" "root:$APP" 640; else rm -f -- "$APPROVED_FLOWS" || die "cannot remove $APPROVED_FLOWS"; fi
  say "approved flows registry restored"
  if [ "$existed" = 0 ]; then rm -rf --one-file-system -- "${FLOWS:?}/$flow" || die "cannot remove $FLOWS/$flow"; say "removed $FLOWS/$flow"
  else
    for file in config.json jira.env trello.env; do
      if [ -f "$TMP/$file.backup" ]; then put_file "$TMP/$file.backup" "$FLOWS/$flow/$file" "root:$APP" 640; fi
    done
    say "previous draft files restored"
  fi
}
prepare_dry_run() {
  local dir=$FLOWS/$flow src code=0 sha out file
  if [ -e "$dir" ] || [ -L "$dir" ]; then
    existed=1
    need_flow "$flow"
    registry_has || die "flow $flow is installed and is not a web UI draft; choose another flow name"
    run_logged flow_quiet "$flow" || die "flow $flow runs or is enabled; only a stopped, never-started draft can be prepared again"
  fi
  run_logged state_unused || die "flow $flow has a state file with recorded sync activity; choose another flow name"
  if [ "$source" != shared ]; then
    [ -d "$FLOWS/$source" ] && [ ! -L "$FLOWS/$source" ] || die "credential source $source is not an installed flow"
  fi
  src=$(source_dir)
  run_logged credential_files_ok "$src" || die "credential source $source has no complete jira.env and trello.env"
  if [ -f "$APPROVED_FLOWS" ]; then (umask 077 && cat -- "$APPROVED_FLOWS" >"$TMP/registry.backup") || die "cannot back up $APPROVED_FLOWS"; fi
  for file in config.json jira.env trello.env; do
    if [ -f "$dir/$file" ]; then (umask 077 && cat -- "$dir/$file" >"$TMP/$file.backup") || die "cannot back up $dir/$file"; fi
  done
  out=$(registry add) || die "${out:-cannot build the approved flows registry}"
  log "registry entry for flow $flow approved by $operator"
  if ! run_logged install_draft; then
    run_logged rollback_draft || finish 5 "draft of flow $flow FAILED and could NOT be rolled back; check $APPROVED_FLOWS and $dir on the host"
    finish 1 "draft of flow $flow FAILED; nothing kept"
  fi
  log "installing the stopped configuration (checked with the installed release)"
  run_logged add_flow "$flow" "$TMP/config.json" || code=$?
  if [ "$code" -ne 0 ]; then
    run_logged rollback_draft || finish 5 "configuration of flow $flow REFUSED and the draft could NOT be rolled back; check $APPROVED_FLOWS and $dir on the host"
    finish "$code" "configuration of flow $flow REFUSED; registry and draft rolled back"
  fi
  log "adoption plan: GET requests only"
  run_logged adopt_flow "$flow" plan || finish 1 "adoption plan of flow $flow FAILED; the stopped draft stays (prepare again or discard it)"
  adopt_options
  log "adoption dry run: GET requests only, no state file"
  run_logged adopt_flow "$flow" dry-run ${ADOPT[@]+"${ADOPT[@]}"} || finish 1 "adoption dry run of flow $flow FAILED; the stopped draft stays (prepare again or discard it)"
  sha=$(as_user sha256sum -- "$(plan_file)") || finish 1 "cannot hash the adoption plan of flow $flow"
  sha=${sha%% *}
  log "planSha256 $sha"
  finish 0 "dry run of flow $flow ready (plan ${sha:0:12}); nothing was written to Jira or Trello"
}

activate_flow() {
  local dir=$FLOWS/$flow sha pairs code=0 effective
  [ -f "$dir/config.json" ] || die "flow $flow has no configuration; run the dry run first"
  run_logged flow_quiet "$flow" || die "flow $flow runs or is enabled; only a stopped flow is adopted and started"
  # One private copy is hashed and checked.
  (umask 077 && as_user cat -- "$(plan_file)" >"$TMP/plan.json") || die "flow $flow has no adoption plan; run the dry run first"
  sha=$(sha256sum <"$TMP/plan.json"); sha=${sha%% *}
  [ "$sha" = "$plan_sha" ] || die "the adoption plan of flow $flow changed since the dry run you reviewed (now ${sha:0:12}, reviewed ${plan_sha:0:12}); run the dry run again"
  log "adoption plan verified: planSha256 $sha"
  effective=$dir/config.json
  [ -z "$has_config" ] || effective=$TMP/config.json
  pairs=$("$NODE" -e "$PLAN_JS" "$TMP/plan.json" "$effective") || die "${pairs:-cannot read the adoption plan}; run the dry run again"
  if [ "$pairs" -gt 0 ]; then
    [ "$prior" = true ] || die "confirm that any previous sync tool for this board is switched off"
    log "$operator confirmed that any previous sync tool for this board is switched off"
  fi
  if [ -n "$has_config" ]; then
    (umask 077 && cat -- "$dir/config.json" >"$TMP/config.backup") || die "cannot back up $dir/config.json"
    log "installing the reviewed configuration (checked with the installed release)"
    run_logged add_flow "$flow" "$TMP/config.json" || code=$?
    if [ "$code" -ne 0 ]; then
      if cmp -s "$TMP/config.backup" "$dir/config.json"; then log "installed configuration unchanged"
      elif run_logged restore_config; then log "previous configuration restored"
      else finish 5 "configuration of flow $flow REFUSED and the previous one could NOT be restored; check $dir/config.json on the host"; fi
      finish "$code" "configuration of flow $flow REFUSED; nothing adopted or started"
    fi
  fi
  if [ "$pairs" -gt 0 ]; then
    adopt_options
    chgrp "$APP" "$TMP" && chmod 710 "$TMP"
    install -o root -g "$APP" -m 640 "$TMP/plan.json" "$TMP/verified-plan.json"
    log "applying the verified plan: $pairs pairs to adopt or store suspended"
    run_logged adopt_flow "$flow" apply --plan-file "$TMP/verified-plan.json" ${ADOPT[@]+"${ADOPT[@]}"} || finish 1 "adoption of flow $flow FAILED; the flow stays stopped (read the output, then activate again)"
  else log "the plan has no pairs to adopt or store suspended: adoption apply skipped"; fi
  log "starting flow $flow"
  run_logged start_flow "$flow" || code=$?
  [ "$code" -eq 0 ] || finish "$code" "flow $flow adopted but its start FAILED (or no cycle completed); read: journalctl -u jt-sync-engine@$flow.service"
  finish 0 "flow $flow live: plan ${sha:0:12} applied, first cycle complete"
}

# ---- Completing an adoption ------------------------------------------------------------------------
# The flow's state, opened read-only by the service user (root never opens a path in $STATE), as four lines: pairs
# with adoption evidence, pairs waiting for adoption (cards in the adoption suspension or with an adoption hold),
# 1 when the global pause is set (else 0), and the reason of the flow's own pause (empty when none). The suspension
# text is gate.ts adoptionSuspension.
# shellcheck disable=SC2016
ADOPTION_JS='
  const fs = require("node:fs"), [file, flow] = process.argv.slice(1), waitingReason = "Adoption in progress: footers not yet replaced";
  if (!fs.existsSync(file)) { process.stdout.write("0\n0\n0\n\nend\n"); process.exit(0); }
  const db = new (require("node:sqlite").DatabaseSync)(file, {readOnly: true});
  const rows = (sql, ...args) => { try { return db.prepare(sql).all(...args); } catch (e) { if (/no such table/.test(e.message)) return []; throw e; } };
  const adopted = rows("SELECT count(*) AS n FROM pair_evidence e JOIN pairs p ON p.id=e.pair_id WHERE p.flow=? AND e.established=?", flow, "adopted")[0]?.n ?? 0;
  const waiting = new Set([...rows("SELECT p.card_id AS id FROM suspended_pairs s JOIN pairs p ON p.id=s.pair_id WHERE p.flow=? AND s.reason=?", flow, waitingReason),
    ...rows("SELECT record_id AS id FROM held_fields WHERE provider=? AND field=?", "trello", "adoption")].map(r => r.id)).size;
  const pause = rows("SELECT flow, reason FROM flow_state WHERE paused=1 AND flow IN (?, ?)", "*", flow);
  const own = pause.find(r => r.flow === flow);
  db.close();
  process.stdout.write([Number(adopted) || 0, waiting, pause.some(r => r.flow === "*") ? 1 : 0, own ? String(own.reason ?? "paused").replace(/[\u0000-\u001f\u007f]+/g, " ") : "", "end"].join("\n") + "\n");'
# Ends the request with CODE and TEXT after starting the flow again when it ran before; 4 when that start failed.
start_again() {
  local code=$1 text=$2
  if [ "$was" = 1 ]; then
    log "starting flow $flow again"
    run_logged start_flow "$flow" || finish 4 "$text; flow $flow did NOT start again (or no cycle completed): start it on its page"
    text="$text; flow $flow running again, first cycle complete"
  fi
  finish "$code" "$text"
}
was=0
complete_adoption() {
  local sha info adopted waiting global reason breaker=0 code=0
  [ -f "$FLOWS/$flow/config.json" ] || die "flow $flow has no configuration"
  sha=$(as_user sha256sum -- "$(plan_file)" 2>/dev/null) || die "flow $flow has no adoption plan; it goes live through the onboarding wizard"
  sha=${sha%% *}
  info=$(as_user "$NODE" --no-warnings -e "$ADOPTION_JS" "$STATE/$flow.sqlite" "$flow" 2>/dev/null) || die "the state of flow $flow cannot be read"
  { IFS= read -r adopted; IFS= read -r waiting; IFS= read -r global; IFS= read -r reason; IFS= read -r _; } <<EOF_STATE
$info
EOF_STATE
  [[ "$adopted" =~ ^[0-9]+$ ]] && [[ "$waiting" =~ ^[0-9]+$ ]] && [[ "$global" =~ ^[01]$ ]] || die "the state of flow $flow cannot be read"
  [ "$adopted" -gt 0 ] || [ "$waiting" -gt 0 ] || die "flow $flow was never adopted (no adopted pair, none waiting); it goes live through the onboarding wizard"
  [ "$global" = 0 ] || die "the global pause is set; lift it with Resume all first (complete-adoption lifts only the flow breaker's own pause)"
  if [ -n "$reason" ]; then
    case "$reason" in
      "Flow breaker: "*) breaker=1 ;;
      *) die "flow $flow is paused ($reason); only a flow breaker pause is lifted here: check the cause, resume the flow, then complete the adoption" ;;
    esac
  fi
  log "adoption plan ${sha:0:12}: $adopted pairs adopted, $waiting waiting"
  if flow_running "$flow" || unit_enabled "jt-sync-engine@$flow.service"; then
    was=1; log "flow $flow runs: stopping it for the adoption"
    run_logged stop_flow "$flow" || finish 1 "stop of flow $flow FAILED; nothing adopted"
  else log "flow $flow is not running; it stays stopped after the adoption"; fi
  if [ "$breaker" = 1 ]; then
    log "lifting the flow breaker pause: $reason"
    run_logged as_flow "$flow" resume --flow "$flow" || start_again 1 "lifting the flow breaker pause of flow $flow FAILED; nothing adopted"
  fi
  log "applying the plan with the flow's configured adoption options"
  run_logged adopt_flow "$flow" apply || code=$?
  [ "$code" -eq 0 ] || start_again "$code" "adoption of flow $flow FAILED (read the output above)"
  start_again 0 "adoption of flow $flow completed (plan ${sha:0:12})"
}

# Writes the registry without the flow when it is listed.
unregister() {
  local out
  [ -f "$APPROVED_FLOWS" ] || { log "no approved flows registry: nothing to remove"; return 0; }
  out=$(registry remove) || { log "${out:-cannot read the approved flows registry}"; return 1; }
  if [ "$out" = absent ]; then log "flow $flow is not in the approved flows registry"; return 0; fi
  run_logged put_registry
}
cancel_draft() {
  registry_has || die "flow $flow is not a web UI draft (not in the approved flows registry)"
  if [ -e "$FLOWS/$flow" ] || [ -L "$FLOWS/$flow" ]; then need_flow "$flow"; fi
  run_logged flow_quiet "$flow" || die "flow $flow runs or is enabled; only a stopped, never-started draft can be discarded"
  run_logged state_unused || die "flow $flow is not a draft: it has recorded sync activity; remove it from its settings page instead (keeps its state)"
  run_logged remove_flow "$flow" purge || finish 1 "discarding flow $flow FAILED; its registry entry stays"
  unregister || finish 1 "flow $flow removed, but its registry entry could NOT be removed; check $APPROVED_FLOWS on the host"
  finish 0 "draft flow $flow discarded: configuration, credentials, adoption files and registry entry removed"
}
remove_installed_flow() {
  run_logged flow_quiet "$flow" || die "flow $flow runs or is enabled; stop it first"
  run_logged remove_flow "$flow" || finish 1 "removing flow $flow FAILED"
  unregister || finish 1 "flow $flow removed, but its registry entry could NOT be removed; check $APPROVED_FLOWS on the host"
  finish 0 "flow $flow removed; its state file, backups and adoption files stay on the host"
}

# ---- Credentials ---------------------------------------------------------------------------------
# The fingerprint of a credential file as the web UI computes it (fingerprint.ts). Empty when the file is missing or
# incomplete. Only the digest is printed.
# shellcheck disable=SC2016
FINGERPRINT_JS='
  const [provider, file] = process.argv.slice(1), names = provider === "jira" ? ["JIRA_EMAIL", "JIRA_API_TOKEN"] : ["TRELLO_API_KEY", "TRELLO_API_TOKEN"];
  let text; try { text = require("node:fs").readFileSync(file, "utf8"); } catch { process.exit(0); }
  const v = {};
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    let x = m[2];
    if ((x.startsWith("\"") && x.endsWith("\"")) || (x.startsWith("\x27") && x.endsWith("\x27"))) x = x.slice(1, -1); else x = x.replace(/\s+#.*$/, "");
    v[m[1]] = x;
  }
  if (names.some(n => !v[n])) process.exit(0);
  process.stdout.write(require("node:crypto").createHash("sha256").update(names.map(n => n + "=" + v[n] + "\n").join("")).digest("hex").slice(0, 12));'
fingerprint() { [ -f "$2" ] && [ ! -L "$2" ] || return 0; "$NODE" -e "$FINGERPRINT_JS" "$1" "$2" 2>/dev/null || true; }
cred_dir() { case "$1" in shared) printf '%s' "$SHARED" ;; *) printf '%s' "$FLOWS/$1" ;; esac; }
put_credentials() { put_file "$1" "$2" "root:$APP" 640; say "$PUT_RESULT: $2 (root:$APP 640)"; }
restart_one() { run_logged stop_flow "$1" && run_logged start_flow "$1"; }
# Installs the new file of $provider into one flow and restarts it when it ran.
# Returns 1 when the file could not be installed, 4 when the restart (or its first cycle) failed.
update_flow_credentials() {
  local target=$1 dir was=0
  dir=$(cred_dir "$target")
  if flow_running "$target"; then was=1; fi
  run_logged put_credentials "$TMP/$provider.env" "$dir/$provider.env" || { log "flow $target: $provider credentials NOT updated"; return 1; }
  log "flow $target: $provider credentials updated"
  [ "$was" = 1 ] || { log "flow $target is not running; it stays stopped"; return 0; }
  log "flow $target runs: restarting it with the new credentials"
  if restart_one "$target"; then log "flow $target: restarted, first cycle complete"; return 0; fi
  log "flow $target: restart FAILED (or no cycle completed)"; return 4
}
install_shared() { ensure_dir "$SHARED" "root:$APP" 750; put_credentials "$TMP/$provider.env" "$SHARED/$provider.env"; }
set_credentials() {
  local new old f affected="" failed="" code=0 count=0
  run_logged credential_content_ok "$TMP/$provider.env" || die "the $provider credentials do not pass the strict check; nothing changed"
  new=$(fingerprint "$provider" "$TMP/$provider.env")
  [ -n "$new" ] || die "the $provider credentials cannot be read back; nothing changed"
  if [ "$flow" != shared ]; then
    update_flow_credentials "$flow" || code=$?
    [ "$code" -ne 1 ] || finish 1 "$provider credentials of flow $flow NOT changed"
    [ "$code" -eq 0 ] || finish 4 "$provider credentials of flow $flow set ($new), but the flow did not start again (or no cycle completed)"
    finish 0 "$provider credentials of flow $flow set ($new)"
  fi
  old=$(fingerprint "$provider" "$SHARED/$provider.env")
  run_logged install_shared || finish 1 "shared $provider credentials NOT changed; no flow changed"
  log "shared $provider credentials: fingerprint ${old:-none} -> $new"
  [ -n "$old" ] || finish 0 "shared $provider credentials set ($new); there were none before, so no flow changed"
  [ "$old" != "$new" ] || finish 0 "shared $provider credentials unchanged ($new); no flow changed"
  for f in $(list_flows); do
    if [ "$(fingerprint "$provider" "$(cred_dir "$f")/$provider.env")" = "$old" ]; then affected="$affected $f"; fi
  done
  [ -n "$affected" ] || finish 0 "shared $provider credentials rotated ($old -> $new); no flow used the previous ones"
  log "flows with the previous shared $provider credentials:$affected"
  for f in $affected; do
    update_flow_credentials "$f" || failed="$failed $f"
    count=$((count + 1))
  done
  [ -z "$failed" ] || finish 4 "shared $provider credentials rotated ($old -> $new); FAILED for:$failed (read the output above)"
  finish 0 "shared $provider credentials rotated ($old -> $new) and fanned out to $count flows:$affected"
}
use_shared_credentials() {
  local p dir was=0 changed=""
  dir=$(cred_dir "$flow")
  for p in $providers; do run_logged credential_file_ok "$SHARED" "$p.env" || die "the shared $p credentials are missing or incomplete; nothing changed"; done
  if flow_running "$flow"; then was=1; fi
  for p in $providers; do
    if [ -f "$dir/$p.env" ] && cmp -s "$SHARED/$p.env" "$dir/$p.env"; then log "flow $flow already has the shared $p credentials"; continue; fi
    run_logged put_credentials "$SHARED/$p.env" "$dir/$p.env" || finish 1 "copying the shared $p credentials into flow $flow FAILED${changed:+ (already copied:$changed)}"
    log "flow $flow: shared $p credentials copied ($(fingerprint "$p" "$dir/$p.env"))"
    changed="$changed $p"
  done
  [ -n "$changed" ] || finish 0 "flow $flow already uses the shared credentials; nothing changed"
  [ "$was" = 1 ] || finish 0 "flow $flow now uses the shared credentials:$changed; it stays stopped"
  log "flow $flow runs: restarting it with the shared credentials"
  restart_one "$flow" || finish 4 "flow $flow uses the shared credentials:$changed, but did not start again (or no cycle completed)"
  finish 0 "flow $flow uses the shared credentials:$changed; restarted, first cycle complete"
}

code=0
case "$action" in
  set-credentials) set_credentials ;;
  use-shared-credentials) use_shared_credentials ;;
  prepare-dry-run) prepare_dry_run ;;
  activate-flow) activate_flow ;;
  cancel-draft) cancel_draft ;;
  remove-flow) remove_installed_flow ;;
  complete-adoption) complete_adoption ;;
  update-config) update_config ;;
  start)
    if ! as_user test -e "$STATE/$flow.sqlite" && as_user test -d "$STATE/adoption/$flow"; then
      die "flow $flow is an unactivated onboarding draft; complete activation in the onboarding wizard first"
    fi
    run_logged start_flow "$flow" || code=$?
    [ "$code" -eq 0 ] || finish "$code" "start of flow $flow FAILED"
    finish 0 "flow $flow started, first cycle complete"
    ;;
  stop)
    run_logged stop_flow "$flow" || code=$?
    [ "$code" -eq 0 ] || finish "$code" "stop of flow $flow FAILED"
    finish 0 "flow $flow stopped"
    ;;
  reactivate)
    was=0
    if flow_running "$flow"; then
      was=1; log "flow $flow runs: stopping it for the reactivation"
      run_logged stop_flow "$flow" || finish 1 "stop of flow $flow FAILED; pair $pair not reactivated"
    else log "flow $flow is not running; it stays stopped"; fi
    run_logged reactivate_pair || code=$?
    if [ "$was" = 1 ]; then
      log "starting flow $flow again"
      if ! run_logged start_flow "$flow"; then
        [ "$code" -ne 0 ] || finish 4 "pair $pair reactivated, but flow $flow did not start again (or no cycle completed)"
        finish 4 "reactivate of pair $pair FAILED and flow $flow did not start again"
      fi
    fi
    again=""; [ "$was" = 0 ] || again=", flow $flow running again"
    [ "$code" -eq 0 ] || finish "$code" "reactivate of pair $pair FAILED$again"
    finish 0 "pair $pair reactivated$again"
    ;;
esac
