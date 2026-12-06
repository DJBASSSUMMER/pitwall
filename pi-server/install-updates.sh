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
systemctl daemon-reload
systemctl enable --now pitwall-update.timer
echo "Nightly updates are on. Checking now..."
/usr/local/bin/pitwall-update --force
