#!/usr/bin/env bash
# Installs the nightly backup timer. Run once with sudo:  sudo ./backup/install.sh
# Then check it with:  systemctl list-timers teamspoken-backup
set -euo pipefail

[[ $EUID -eq 0 ]] || { echo "Run with sudo: sudo $0" >&2; exit 1; }
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
deploy_dir="$(dirname "$here")"

sed "s|@DEPLOY_DIR@|${deploy_dir}|g" "$here/teamspoken-backup.service" >/etc/systemd/system/teamspoken-backup.service
cp "$here/teamspoken-backup.timer" /etc/systemd/system/teamspoken-backup.timer
systemctl daemon-reload
systemctl enable --now teamspoken-backup.timer
echo "Nightly backup installed. Next run:"
systemctl list-timers teamspoken-backup.timer --no-pager | sed -n 2p
echo "Run one now to check it: sudo systemctl start teamspoken-backup && journalctl -u teamspoken-backup -n 30"
