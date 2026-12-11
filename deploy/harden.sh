#!/usr/bin/env bash
# Locks the server down. Run once, as root, after you can log in with your SSH
# key (it refuses to turn off passwords otherwise):
#
#   sudo ./harden.sh
#
# - SSH: keys only, no passwords; root may log in with a key only.
# - Firewall (ufw): only SSH and the ports TeamSpoken needs.
# - Security updates install themselves every night; when one needs a restart,
#   the server restarts at 02:00 UTC (05:00 in Istanbul), when nobody is in a call.
# Safe to run again.
set -euo pipefail

say() { printf '%s\n' "$*"; }
fail() {
  printf 'Error: %s\n' "$*" >&2
  exit 1
}

[[ $EUID -eq 0 ]] || fail "Run with sudo: sudo $0"
command -v apt-get >/dev/null || fail "This script is for Ubuntu or Debian."

# Whoever ran sudo must be able to get back in with a key before passwords go.
login_user="${SUDO_USER:-root}"
login_home="$(getent passwd "$login_user" | cut -d: -f6)"
keys_found=""
for file in "$login_home/.ssh/authorized_keys" /root/.ssh/authorized_keys; do
  if [[ -s "$file" ]] && grep -qE '^(ssh-|ecdsa-|sk-)' "$file"; then keys_found="$file"; fi
done
[[ -n "$keys_found" ]] ||
  fail "No SSH key found in ${login_home}/.ssh/authorized_keys or /root/.ssh/authorized_keys. Add yours first, or you could lock yourself out."

say "Installing ufw and unattended-upgrades..."
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq ufw unattended-upgrades >/dev/null

say "SSH: keys only..."
cat >/etc/ssh/sshd_config.d/50-teamspoken.conf <<'CONF'
# Written by teamspoken-api/deploy/harden.sh
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
MaxAuthTries 4
CONF
sshd -t || fail "The SSH settings did not pass sshd -t; nothing was reloaded. Remove /etc/ssh/sshd_config.d/50-teamspoken.conf and check."
systemctl reload ssh 2>/dev/null || systemctl reload sshd

say "Firewall..."
ufw allow OpenSSH >/dev/null
ufw allow 80/tcp >/dev/null              # certificates, redirect to HTTPS
ufw allow 443 >/dev/null                 # the app, signalling, TURN over TLS (tcp) and over UDP
ufw allow 7881/tcp >/dev/null            # calls when UDP is blocked
ufw allow 50000:60000/udp >/dev/null     # calls
ufw --force enable >/dev/null
ufw status verbose | sed -n '1,/^$/p'

say "Automatic security updates..."
cat >/etc/apt/apt.conf.d/52teamspoken-unattended <<'CONF'
// Written by teamspoken-api/deploy/harden.sh
Unattended-Upgrade::Automatic-Reboot "true";
Unattended-Upgrade::Automatic-Reboot-Time "02:00";
Unattended-Upgrade::Remove-Unused-Kernel-Packages "true";
CONF
cat >/etc/apt/apt.conf.d/20auto-upgrades <<'CONF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
CONF
systemctl enable --now unattended-upgrades >/dev/null 2>&1 || true

say ""
say "Done. Before closing this session, open a NEW terminal and check you can still log in:"
say "  ssh ${login_user}@<this server>"
