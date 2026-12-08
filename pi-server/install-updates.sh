#!/bin/bash
# One-time setup on the Pi: installs the pitwall-update command, a nightly
# update check (about 3:30 AM, after the 3:00 AM backup), then runs it once.
#   curl -fsSL https://raw.githubusercontent.com/DJBASSSUMMER/pitwall/main/pi-server/install-updates.sh | sudo bash
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "Run with sudo."; exit 1; }
apt-get install -y -qq git rsync curl >/dev/null
curl -fsSL "https://raw.githubusercontent.com/DJBASSSUMMER/pitwall/main/pi-server/pitwall-update.sh" -o /usr/local/bin/pitwall-update
chmod 755 /usr/local/bin/pitwall-update
cat > /etc/systemd/system/pitwall-update.service <<'EOF'
[Unit]
Description=Update Pitwall from GitHub
After=network-online.target
Wants=network-online.target
[Service]
Type=oneshot
ExecStart=/usr/local/bin/pitwall-update
EOF
cat > /etc/systemd/system/pitwall-update.timer <<'EOF'
[Unit]
Description=Check for Pitwall updates nightly
[Timer]
OnCalendar=*-*-* 03:30:00
RandomizedDelaySec=15min
Persistent=true
[Install]
WantedBy=timers.target
EOF
# "Update now" button (Stream Deck / owner tools): Pitwall drops data/update-request,
# systemd sees it and runs pitwall-update as root.
DATA_DIR="$(sed -n 's/^Environment=PITWALL_DATA=\(.*\)$/\1/p' /etc/systemd/system/pitwall.service 2>/dev/null | head -n1)"; DATA_DIR="${DATA_DIR:-/opt/pitwall/data}"
cat > /etc/systemd/system/pitwall-update-request.path <<UNIT
[Unit]
Description=Watch for a Pitwall "update now" request
[Path]
PathExists=$DATA_DIR/update-request
[Install]
WantedBy=multi-user.target
UNIT
cat > /etc/systemd/system/pitwall-update-request.service <<UNIT
[Unit]
Description=Run a requested Pitwall update
[Service]
Type=oneshot
ExecStartPre=/bin/rm -f $DATA_DIR/update-request
ExecStart=/usr/local/bin/pitwall-update
UNIT
# "Restart" button: Pitwall exits and systemd brings it straight back.
mkdir -p /etc/systemd/system/pitwall.service.d
cat > /etc/systemd/system/pitwall.service.d/restart.conf <<'UNIT'
[Service]
Restart=always
RestartSec=2
UNIT
systemctl daemon-reload
systemctl enable --now pitwall-update.timer
systemctl enable --now pitwall-update-request.path
echo "Nightly updates are on. Checking now..."
/usr/local/bin/pitwall-update --force
