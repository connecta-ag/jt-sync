#!/bin/bash
# Installs or upgrades JT Sync as systemd services from a local build (run "pnpm install && pnpm build" first,
# as your own user).
# Usage (root): sudo bash deploy/systemd/install.sh [options]
#   --node-bin PATH       Node 24+ binary the services run (default: the previously installed one, else command -v node);
#                         root-owned and outside home directories
#   --socket-group GROUP  group of the reverse proxy, allowed to connect to the UI socket (default: the previously
#                         installed one, else www-data; use nginx on RHEL/Fedora)
#   --public-url URL      public https:// origin of the UI, written to a new ui.env
#   --jira-site URL       https://your-org.atlassian.net, written to a new ui.env
#   --dist DIR            build output (default: dist/ in this repository)
# Idempotent. Releases go to /opt/jt-sync-engine/releases/<id> with the symlink current; enabled flows restart.
# Configuration (/etc/jt-sync-engine) and state (/var/lib/jt-sync-engine) are kept.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
. "$HERE/host-lib.sh"

node_bin="" socket_group="" public_url="" jira_site="" dist=$HERE/../../dist
while [ $# -gt 0 ]; do
  case "$1" in
    --node-bin) node_bin=${2:?--node-bin needs a path}; shift 2 ;;
    --socket-group) socket_group=${2:?--socket-group needs a group}; shift 2 ;;
    --public-url) public_url=${2:?--public-url needs a URL}; shift 2 ;;
    --jira-site) jira_site=${2:?--jira-site needs a URL}; shift 2 ;;
    --dist) dist=${2:?--dist needs a directory}; shift 2 ;;
    *) die "unknown option $1 (see the head of install.sh)" ;;
  esac
done
need_root
node_bin=${node_bin:-${NODE:-$(command -v node || true)}}
if [ -z "$socket_group" ]; then socket_group=$(sed -n 's/^SocketGroup=//p' "$UNIT_DIR/jt-sync-ui.socket" 2>/dev/null || true); fi
socket_group=${socket_group:-www-data}
[[ "$node_bin" =~ ^/[A-Za-z0-9._/+-]+$ ]] || die "no usable Node path (${node_bin:-none}); pass --node-bin /usr/bin/node"
[[ "$socket_group" =~ ^[a-z_][a-z0-9_-]*$ ]] || die "invalid socket group $socket_group"
for url in "$public_url" "$jira_site"; do
  [ -z "$url" ] || [[ "$url" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?/?$ ]] || die "$url is not an https:// origin"
done
# Validate the canonical Node binary and every ancestor directory BEFORE executing it as root (preflight runs node).
# The services also cannot see home directories (ProtectHome).
real_node=$(readlink -f "$node_bin")
[ -f "$real_node" ] && [ -x "$real_node" ] || die "$node_bin is not an executable file"
for path in "$node_bin" "$real_node"; do
  case "$path" in /home/*|/root/*|/run/user/*|/tmp/*) die "$path lies in a home or temporary directory; install Node system-wide and pass --node-bin" ;; esac
done
path=$real_node
while :; do
  mode=$(mode_of "$path")
  [ "$(stat -c '%u' "$path")" = 0 ] && [ $((8#$mode & 8#022)) -eq 0 ] || die "$path must be owned by root and not writable by group or others"
  [ "$path" = / ] && break
  path=$(dirname "$path")
done
node_bin=$real_node
bash "$HERE/preflight.sh" --node-bin "$node_bin" --socket-group "$socket_group" || die "preflight failed; nothing changed"
for file in sync/jt-sync.mjs ui/server.mjs ui/web/index.html; do
  [ -f "$dist/$file" ] || die "$dist/$file missing; run pnpm install && pnpm build first"
done
[ -z "$(find "$dist/sync" "$dist/ui" ! -type f ! -type d | head -n 1)" ] || die "links or special files in $dist"
for unit in $ALL_UNIT_FILES; do
  if [ -e "$UNIT_DIR/$unit" ] && ! ours_unit "$unit"; then die "$UNIT_DIR/$unit exists and is not managed by this installer"; fi
done
if [ -e "$WRAPPER" ] && ! ours_file "$WRAPPER"; then die "$WRAPPER exists and is not managed by this installer"; fi

with_host_lock
if getent passwd "$APP" >/dev/null; then
  case "$(getent passwd "$APP" | cut -d: -f7)" in */nologin|*/false) ;; *) die "user $APP exists with a login shell" ;; esac
  [ "$(id -u "$APP")" -lt 1000 ] || die "user $APP exists and is not a system user"
else
  ! getent group "$APP" >/dev/null || die "group $APP exists without the user"
  useradd --system --user-group --no-create-home --home-dir /nonexistent --shell "$(command -v nologin || echo /usr/sbin/nologin)" "$APP"
  say "created system user $APP (no login, no home)"
fi
as_user "$node_bin" -e 'require("node:sqlite")' 2>/dev/null || die "user $APP cannot run $node_bin"
ensure_dir "$BASE" root:root 755
ensure_dir "$BASE/releases" root:root 755
ensure_dir "$STATE" "$APP:$APP" 700
ensure_dir "$ETC" "root:$APP" 750
ensure_dir "$FLOWS" "root:$APP" 750
ensure_dir "$SHARED" "root:$APP" 750

tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
if [ ! -e "$APPROVED_FLOWS" ]; then
  printf '{"version": 1, "flows": []}\n' >"$tmp/approved-flows.json"
  put_file "$tmp/approved-flows.json" "$APPROVED_FLOWS" "root:$APP" 640
  say "created $APPROVED_FLOWS"
fi
if [ ! -e "$ETC/ui.env" ]; then
  cat >"$tmp/ui.env" <<ENV
# Environment of jt-sync-ui.service. After a change: systemctl restart jt-sync-ui.service
# Instance settings are set here: the service cannot write /etc/jt-sync-engine.
# Public https:// origin of the UI (required: changes from any other origin are refused)
JT_SYNC_PUBLIC_URL=$public_url
# https://your-org.atlassian.net
JT_SYNC_JIRA_SITE=$jira_site
# JT_SYNC_DEFAULT_TIMEZONE=UTC
# JT_SYNC_FOOTER_MARKER=jt-sync-v1
# JT_SYNC_ACCEPTED_FOOTER_MARKERS=
# proxy: the reverse proxy signs users in and sets X-Remote-User; requests without it are refused.
JT_SYNC_AUTH_MODE=proxy
# JT_SYNC_OPERATOR_HEADER=x-remote-user
ENV
  put_file "$tmp/ui.env" "$ETC/ui.env" root:root 600
  say "created $ETC/ui.env"
elif [ -n "$public_url$jira_site" ]; then say "kept the existing $ETC/ui.env: --public-url and --jira-site were not applied"; fi

# The release id is a hash of what the release holds.
mkdir "$tmp/release"
cp "$dist/sync/jt-sync.mjs" "$tmp/release/"
cp -R "$dist/ui" "$tmp/release/ui"
cp "$HERE/host-lib.sh" "$HERE/host-ui-action.sh" "$tmp/release/"
printf '%s\n' "$node_bin" >"$tmp/release/node-bin"
id=$(cd "$tmp/release" && find . -type f | LC_ALL=C sort | xargs -d '\n' sha256sum | sha256sum | cut -c1-12)
dest=$BASE/releases/$id
if [ ! -d "$dest" ]; then
  rm -rf "${BASE:?}/releases/.incoming-$id"
  cp -R "$tmp/release" "$BASE/releases/.incoming-$id"
  chown -R root:root "$BASE/releases/.incoming-$id"
  find "$BASE/releases/.incoming-$id" -type d -exec chmod 755 {} +
  find "$BASE/releases/.incoming-$id" -type f -exec chmod 644 {} +
  mv "$BASE/releases/.incoming-$id" "$dest"
  say "release copied: $dest"
fi

# No UI request or job runs while the release and the units change.
stop_ui
mkdir "$tmp/units"
for unit in $ALL_UNIT_FILES; do
  sed -e "s|__NODE_BIN__|$node_bin|g" -e "s|__SOCKET_GROUP__|$socket_group|g" "$HERE/units/$unit" >"$tmp/units/$unit"
  put_file "$tmp/units/$unit" "$UNIT_DIR/$unit" root:root 644
done
previous=$(readlink "$BASE/current" 2>/dev/null || true)
ln -sfn "releases/$id" "$BASE/current.new"
mv -T "$BASE/current.new" "$BASE/current"
say "current -> releases/$id"
cat >"$tmp/jt-sync" <<WRAP
#!/bin/sh
$MARK
# The engine CLI as the service user, e.g.: sudo jt-sync status --config $FLOWS/NAME/config.json
set -eu
node=\$(cat $BASE/current/node-bin)
if [ "\$(id -u)" -eq 0 ]; then
  cd /
  exec runuser -u $APP -- env JT_SYNC_APPROVED_FLOWS=$APPROVED_FLOWS "\$node" $BUNDLE "\$@"
fi
[ "\$(id -un)" = $APP ] || { echo "run with sudo" >&2; exit 1; }
exec env JT_SYNC_APPROVED_FLOWS=$APPROVED_FLOWS "\$node" $BUNDLE "\$@"
WRAP
put_file "$tmp/jt-sync" "$WRAPPER" root:root 755
systemctl daemon-reload
# shellcheck disable=SC2086
systemctl enable --quiet $UI_UNITS
systemctl start jt-sync-ui-action.socket jt-sync-ui.socket
systemctl restart jt-sync-ui.service
say "web UI started on /run/jt-sync-ui/api.sock (group $socket_group)"

# Every enabled or running flow restarts with the new release.
NODE=$node_bin
failed=""
for flow in $(list_flows); do
  if ! unit_enabled "jt-sync-engine@$flow.service" && flow_stopped "$flow"; then say "flow $flow: stopped, left as it is"; continue; fi
  since=$(date -u +%Y-%m-%dT%H:%M:%S)
  if systemctl restart "jt-sync-engine@$flow.service" && wait_cycle "$since" "$flow"; then say "flow $flow: restarted"
  else say "flow $flow: FAILED; read: journalctl -u jt-sync-engine@$flow.service -n 50"; failed="$failed $flow"; fi
done
# After a switch, keeps the new and the previous release.
if [ "$previous" != "releases/$id" ]; then
  for path in "$BASE/releases"/*; do
    name=releases/${path##*/}
    if [ "$name" != "releases/$id" ] && [ "$name" != "$previous" ] && [ -d "$path" ] && [ ! -L "$path" ]; then rm -rf -- "$path"; say "removed old release ${path##*/}"; fi
  done
fi
[ -z "$failed" ] || { say "release $id is current, but these flows failed:$failed"; exit 4; }
say "done: release $id"
if ! grep -Eq '^JT_SYNC_PUBLIC_URL=.+' "$ETC/ui.env" || ! grep -Eq '^JT_SYNC_JIRA_SITE=.+' "$ETC/ui.env"; then
  say "next: set JT_SYNC_PUBLIC_URL and JT_SYNC_JIRA_SITE in $ETC/ui.env, then: systemctl restart jt-sync-ui.service"
fi
say "next: point your reverse proxy at the socket (deploy/reverse-proxy/nginx.conf.example, proxy authentication mode)"
