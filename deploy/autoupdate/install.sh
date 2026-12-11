#!/usr/bin/env bash
# Turns on automatic updates. Run once with sudo:  sudo ./autoupdate/install.sh
# Turn them off again with:  sudo systemctl disable --now teamspoken-autoupdate.timer
set -euo pipefail

[[ $EUID -eq 0 ]] || { echo "Run with sudo: sudo $0" >&2; exit 1; }
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
deploy_dir="$(dirname "$here")"

sed "s|@DEPLOY_DIR@|${deploy_dir}|g" "$here/teamspoken-autoupdate.service" >/etc/systemd/system/teamspoken-autoupdate.service
cp "$here/teamspoken-autoupdate.timer" /etc/systemd/system/teamspoken-autoupdate.timer
systemctl daemon-reload
systemctl enable --now teamspoken-autoupdate.timer
echo "Automatic updates are on: every 10 minutes, the server checks main and updates when nobody is in voice."
echo "See what it did:  journalctl -u teamspoken-autoupdate -n 30"
