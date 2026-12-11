#!/usr/bin/env bash
# Run by the teamspoken-autoupdate timer every 10 minutes (see install.sh).
# When main has moved in either repo, runs update.sh, which waits until nobody
# is in voice and takes a backup first. Does nothing while a rollback is in
# place (a repo checked out at a given commit): run ./update.sh by hand to
# return to main, and the automatic updates carry on from there.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

say() { printf '%s\n' "$*"; }
env_value() { sed -n "s/^$1=//p" .env | tail -n 1; }

[[ -f .env ]] || { say "deploy/.env not found: run ./setup.sh first."; exit 1; }
api_dir="$(cd .. && pwd)"
web_dir="$(env_value WEB_DIR)"
web_dir="$(cd "${web_dir:-../../teamspoken-web}" && pwd)"

# Git as the owner of the repo, so no root-owned files end up in .git.
repo_git() {
  local dir="$1"
  shift
  if [[ $EUID -eq 0 && "$(stat -c %u "$dir")" != "0" ]]; then
    local owner
    owner="$(stat -c %U "$dir")"
    HOME="$(getent passwd "$owner" | cut -d: -f6)" runuser -u "$owner" -- git -C "$dir" "$@"
  else
    git -C "$dir" "$@"
  fi
}

behind=""
for dir in "$api_dir" "$web_dir"; do
  if ! repo_git "$dir" symbolic-ref -q HEAD >/dev/null; then
    say "$(basename "$dir") is pinned at $(repo_git "$dir" rev-parse --short HEAD) (a rollback), so no automatic update."
    exit 0
  fi
  repo_git "$dir" fetch -q origin main
  [[ "$(repo_git "$dir" rev-parse HEAD)" == "$(repo_git "$dir" rev-parse FETCH_HEAD)" ]] || behind="yes"
done
[[ -n "$behind" ]] || exit 0

status=0
./update.sh </dev/null || status=$?
if [[ $status -eq 75 ]]; then
  say "Waiting: will try again in 10 minutes."
  exit 0
fi
exit "$status"
