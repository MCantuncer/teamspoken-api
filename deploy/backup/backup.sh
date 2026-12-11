#!/usr/bin/env bash
# Nightly backup: a consistent copy of the database plus deploy/.env, encrypted,
# kept on the server and copied off it. Run by teamspoken-backup.timer (see
# install.sh); safe to run by hand at any time.
#
# Settings, in deploy/.env:
#   BACKUP_AGE_RECIPIENT  age public key (age1...) that backups are encrypted to. Required.
#                         Its private key lives in a password manager, never on the server.
#   BACKUP_REMOTE         rclone destination for the off-site copy, e.g. r2:teamspoken-backups.
#                         Optional; without it backups stay on this server only.
#   BACKUP_PING_URL       Healthchecks.io ping URL. Optional; gets a ping on success, /fail
#                         with the log on any failure, so a missed or failed night alerts.
#   BACKUP_DISK_LIMIT     Percent of the disk in use that counts as a failure. Default 80.
#
# Keeps 14 days on the server (/var/backups/teamspoken) and 60 days off-site.
# Restore: docs/DEPLOYMENT.md, "Back up and restore".
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

BACKUP_DIR="${BACKUP_DIR:-/var/backups/teamspoken}"
LOCAL_DAYS=14
REMOTE_DAYS=60

env_value() { sed -n "s/^$1=//p" .env | tail -n 1; }

log="$(mktemp)"
work="$(mktemp -d)"
cleanup() { rm -rf "$work" "$log"; }
trap cleanup EXIT

if [[ ! -f .env ]]; then
  echo "Backup failed: deploy/.env not found. Run ./setup.sh first." >&2
  exit 1
fi
ping_url="$(env_value BACKUP_PING_URL)"
ping() {
  [[ -n "$ping_url" ]] || return 0
  curl -fsS -m 10 --retry 3 --data-binary "@$log" "${ping_url}$1" >/dev/null || true
}

fail() {
  printf 'Backup failed: %s\n' "$*" | tee -a "$log" >&2
  ping /fail
  exit 1
}

run() {
  # Runs one step, keeping its output for the failure ping.
  "$@" >>"$log" 2>&1
}

recipient="$(env_value BACKUP_AGE_RECIPIENT)"
remote="$(env_value BACKUP_REMOTE)"
disk_limit="$(env_value BACKUP_DISK_LIMIT)"
disk_limit="${disk_limit:-80}"

[[ "$recipient" == age1* ]] || fail "Set BACKUP_AGE_RECIPIENT in deploy/.env to an age public key (age1...)."
command -v age >/dev/null || fail "age is not installed (sudo apt install age)."
[[ -z "$remote" ]] || command -v rclone >/dev/null || fail "rclone is not installed (sudo apt install rclone)."

ping /start
stamp="$(date -u +%Y-%m-%dT%H%MZ)"
name="teamspoken-${stamp}"

# 1. A consistent copy while the API keeps running (SQLite's online backup).
run docker compose exec -T api node -e \
  "new (require('better-sqlite3'))(process.env.DATABASE_PATH).backup('/app/data/backup.db').then(() => console.log('Database copied'))" ||
  fail "The database copy failed. Is the api service running? (docker compose ps)"
run docker compose cp api:/app/data/backup.db "$work/teamspoken.db" || fail "Could not copy the database out of the api container."
run docker compose exec -T api rm -f /app/data/backup.db || true

# 2. Database and settings together, encrypted: the archive holds the LiveKit secret.
cp .env "$work/env"
tar -C "$work" -czf "$work/${name}.tar.gz" teamspoken.db env
mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"
age -r "$recipient" -o "$BACKUP_DIR/${name}.tar.gz.age" "$work/${name}.tar.gz" ||
  fail "Encryption failed. Check BACKUP_AGE_RECIPIENT."
printf 'Wrote %s (%s)\n' "$BACKUP_DIR/${name}.tar.gz.age" "$(du -h "$BACKUP_DIR/${name}.tar.gz.age" | cut -f1)" >>"$log"
find "$BACKUP_DIR" -name 'teamspoken-*.tar.gz.age' -mtime +"$LOCAL_DAYS" -delete

# 3. Off-site.
if [[ -n "$remote" ]]; then
  run rclone copy "$BACKUP_DIR/${name}.tar.gz.age" "$remote" || fail "Upload to ${remote} failed."
  run rclone delete --min-age "${REMOTE_DAYS}d" --include 'teamspoken-*.tar.gz.age' "$remote" ||
    printf 'Warning: could not prune old off-site copies.\n' >>"$log"
fi

# 4. Disk space: a full disk stops the database and the certificates.
used="$(df --output=pcent / | tail -n 1 | tr -dc '0-9')"
printf 'Disk in use: %s%%\n' "$used" >>"$log"
((used < disk_limit)) || fail "The disk is ${used}% full (limit ${disk_limit}%). Free space: docker system prune, old backups."

cat "$log"
ping ""
