#!/bin/bash
# Usage: bash preflight.sh [--node-bin PATH] [--socket-group GROUP] [--jira-site https://your-org.atlassian.net]
# Read-only check of a Linux server before install.sh. Changes nothing; root is not needed.
set -euo pipefail

node_bin="" socket_group="" jira_site=""
while [ $# -gt 0 ]; do
  case "$1" in
    --node-bin) node_bin=${2:?--node-bin needs a path}; shift 2 ;;
    --socket-group) socket_group=${2:?--socket-group needs a group}; shift 2 ;;
    --jira-site) jira_site=${2:?--jira-site needs a URL}; shift 2 ;;
    *) echo "usage: preflight.sh [--node-bin PATH] [--socket-group GROUP] [--jira-site URL]" >&2; exit 2 ;;
  esac
done
node_bin=${node_bin:-$(command -v node || true)}
problems=0
ok() { printf 'ok    %s\n' "$*"; }
bad() { printf 'FAIL  %s\n' "$*"; problems=$((problems + 1)); }

if [ "$(uname -s)" = Linux ]; then ok "Linux $(uname -m)"; else bad "$(uname -s) is not Linux"; fi
version=$(systemctl --version 2>/dev/null | awk 'NR==1{print $2}' | sed 's/[^0-9].*//' || true)
if [ "${version:-0}" -ge 245 ]; then ok "systemd $version"; else bad "systemd 245 or newer needed (found ${version:-none})"; fi
if [ -d /run/systemd/system ]; then ok "systemd is the init system"; else bad "systemd is not running as the init system"; fi
if [ -n "$node_bin" ] && "$node_bin" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)' 2>/dev/null; then
  ok "Node $("$node_bin" --version) at $node_bin"
else bad "Node 24 or newer needed (checked: ${node_bin:-no node on PATH}); pass --node-bin"; fi
for tool in flock install mktemp sha256sum runuser getent useradd pgrep cmp stat journalctl; do
  command -v "$tool" >/dev/null || bad "tool missing: $tool"
done
for path in /opt /var/lib; do
  free=$(df -Pk "$path" 2>/dev/null | awk 'NR==2{print $4}' || true)
  if [ "${free:-0}" -ge 524288 ]; then ok "free on $path: $((free / 1024)) MB"; else bad "less than 512 MB free on $path"; fi
done
if [ -n "$socket_group" ]; then
  if getent group "$socket_group" >/dev/null; then ok "reverse proxy group $socket_group"; else bad "group $socket_group does not exist (install the reverse proxy, or pass --socket-group nginx)"; fi
fi
if [ -n "$jira_site" ] && [ -n "$node_bin" ]; then
  if "$node_bin" -e 'const u = new URL(process.argv[1]); if (u.protocol !== "https:") process.exit(1);
    fetch(u.origin + "/status", {signal: AbortSignal.timeout(15000), redirect: "manual"}).then(() => process.exit(0), () => process.exit(1));' "$jira_site" 2>/dev/null
  then ok "HTTPS answer from $jira_site"; else bad "no HTTPS answer from $jira_site"; fi
fi
if [ "$problems" -eq 0 ]; then echo "preflight: OK, nothing changed"; exit 0; fi
echo "preflight: $problems problem(s), nothing changed"
exit 1
