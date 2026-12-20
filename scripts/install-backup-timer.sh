#!/bin/bash
# Install the daily backup as a systemd user timer (03:00). No sudo.
# Persistent=true: a run missed while the server was off happens at the next boot.
set -euo pipefail

SCRIPT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/backup-encrypted.sh"
UNITS="$HOME/.config/systemd/user"
mkdir -p "$UNITS"

cat >"$UNITS/home-server-backup.service" <<EOF
[Unit]
Description=Encrypted backup of home-server data

[Service]
Type=oneshot
ExecStart=/bin/bash $SCRIPT
Nice=10
EOF

cat >"$UNITS/home-server-backup.timer" <<EOF
[Unit]
Description=Daily home-server backup

[Timer]
OnCalendar=*-*-* 03:00:00
Persistent=true

[Install]
WantedBy=timers.target
EOF

systemctl --user daemon-reload
systemctl --user enable --now home-server-backup.timer
systemctl --user list-timers home-server-backup.timer --no-pager
echo "Run now: systemctl --user start home-server-backup"
echo "Log:     journalctl --user -u home-server-backup"
