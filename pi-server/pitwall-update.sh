#!/bin/bash
# =====================================================================
#  pitwall-update: pull the latest Pitwall server from GitHub onto the Pi.
#  - Keeps your data (data/, .env) untouched
#  - Takes a backup first
#  - Rolls back automatically if the new version doesn't start
#  Run by hand:   sudo pitwall-update            (only if there's something new)
#                 sudo pitwall-update --force    (reinstall the latest anyway)
#  Runs nightly at about 3:30 AM via pitwall-update.timer.
# =====================================================================
set -uo pipefail
REPO="${PITWALL_REPO:-https://github.com/DJBASSSUMMER/pitwall.git}"
BRANCH="${PITWALL_BRANCH:-main}"
APP=/opt/pitwall
SRC=/var/lib/pitwall/src
PREV=/var/lib/pitwall/prev
LOG=/var/log/pitwall-update.log
PORT="$(sed -n 's/^Environment=PORT=\([0-9]*\).*/\1/p' /etc/systemd/system/pitwall.service 2>/dev/null | head -n1)"; PORT="${PORT:-3000}"

[ "$(id -u)" -eq 0 ] || { echo "Run with sudo: sudo pitwall-update"; exit 1; }
exec > >(tee -a "$LOG") 2>&1
log() { echo "[$(date '+%F %T')] $*"; }
mkdir -p /var/lib/pitwall

# ---- get the latest from GitHub ----
if [ -d "$SRC/.git" ]; then
  git -C "$SRC" fetch -q --depth 1 origin "$BRANCH" && git -C "$SRC" reset -q --hard "origin/$BRANCH" || { log "Couldn't reach GitHub - no changes made."; exit 1; }
else
  rm -rf "$SRC"; git clone -q --depth 1 -b "$BRANCH" "$REPO" "$SRC" || { log "Couldn't reach GitHub - no changes made."; exit 1; }
fi
[ -f "$SRC/pi-server/server.js" ] || { log "The repo has no pi-server/server.js - no changes made."; exit 1; }
NEW="$(git -C "$SRC" rev-parse --short HEAD)"
OLD="$(cat "$APP/.pitwall-version" 2>/dev/null || echo none)"
if [ "$NEW" = "$OLD" ] && [ "${1:-}" != "--force" ]; then log "Pitwall is up to date ($NEW)."; exit 0; fi
log "Updating Pitwall: $OLD -> $NEW  ($(git -C "$SRC" log -1 --format=%s))"

# ---- safety copies ----
[ -x /usr/local/bin/pitwall-backup ] && { /usr/local/bin/pitwall-backup >/dev/null 2>&1 && log "Backup taken." || log "WARN: backup didn't finish, continuing."; }
command -v rsync >/dev/null || apt-get install -y -qq rsync >/dev/null 2>&1
command -v rsync >/dev/null || { log "rsync is missing and couldn't be installed - no changes made."; exit 1; }
rm -rf "$PREV"; mkdir -p "$PREV"
rsync -a --exclude data --exclude .env --exclude node_modules "$APP"/ "$PREV"/ || { log "Couldn't make a safety copy - no changes made."; exit 1; }

# ---- install the new files (data/ and .env are never touched) ----
if ! rsync -a --delete --exclude data --exclude .env --exclude node_modules --exclude .pitwall-version "$SRC/pi-server"/ "$APP"/; then
  log "ERROR: copying the new files failed. Restoring the previous version."
  rsync -a --delete --exclude data --exclude .env --exclude node_modules --exclude .pitwall-version "$PREV"/ "$APP"/; chown -R pitwall:pitwall "$APP"; systemctl restart pitwall; exit 1
fi
if node -e "process.exit(Object.keys(require('$APP/package.json').dependencies||{}).length?0:1)" 2>/dev/null; then
  (cd "$APP" && npm install --omit=dev --no-audit --no-fund >/dev/null 2>&1) || log "WARN: npm install had problems."
fi
chown -R pitwall:pitwall "$APP"
systemctl restart pitwall

# ---- check it, roll back if it won't start ----
for _ in $(seq 1 20); do
  if curl -fs -o /dev/null --max-time 3 "http://127.0.0.1:$PORT/healthz"; then
    echo "$NEW" > "$APP/.pitwall-version"; chown pitwall:pitwall "$APP/.pitwall-version"
    install -m 755 "$SRC/pi-server/pitwall-update.sh" /usr/local/bin/pitwall-update 2>/dev/null || true   # keep this tool current too
    log "Done - Pitwall $NEW is running."; exit 0
  fi
  sleep 3
done
log "ERROR: the new version didn't start. Rolling back to $OLD."
journalctl -u pitwall -n 20 --no-pager | sed 's/^/    /'
rsync -a --delete --exclude data --exclude .env --exclude node_modules --exclude .pitwall-version "$PREV"/ "$APP"/
chown -R pitwall:pitwall "$APP"; systemctl restart pitwall
log "Rolled back. Pitwall is on the previous version."
exit 1
