#!/usr/bin/env bash
# Updates the server to the latest code, or to a given commit to roll back.
#
#   ./update.sh                     both repos to the latest main
#   ./update.sh <api-ref> <web-ref> both repos to these commits or tags (a rollback)
#   ./update.sh --force ...         go on even when people are in voice
#
# Run it with sudo once backups are set up (the backup writes as root). Git
# still runs as the owner of each repo, so the checkouts stay yours.
# Exit code 75 means "not now": people are in voice and nobody can be asked.
#
# In order: refuses (or asks) while anyone is in voice, takes a backup when
# backups are set up, moves both repos, then runs setup.sh, which rebuilds only
# what changed and waits for the API to answer. Prints how to go back.
# Restarting the API or the web app costs a second of reconnecting; restarting
# LiveKit (a new version or new settings) ends calls in progress.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")"

say() { printf '%s\n' "$*"; }
fail() {
  printf 'Error: %s\n' "$*" >&2
  exit 1
}

force=""
if [[ "${1:-}" == "--force" ]]; then
  force="yes"
  shift
fi
[[ $# -eq 0 || $# -eq 2 ]] || fail "usage: ./update.sh [--force] [<api-ref> <web-ref>]"
api_ref="${1:-}"
web_ref="${2:-}"

[[ -f .env ]] || fail "deploy/.env not found. This server was never set up: run ./setup.sh first."
env_value() { sed -n "s/^$1=//p" .env | tail -n 1; }

# Git as the owner of the repo, also under sudo, so no root-owned files end up in .git.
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

api_dir="$(cd .. && pwd)"
web_dir="$(env_value WEB_DIR)"
web_dir="$(cd "${web_dir:-../../teamspoken-web}" && pwd)" || fail "The web repository was not found."

# 1. Who is in voice right now? Asks LiveKit through the API container, which has the keys.
in_voice="$(docker compose exec -T api node --input-type=module -e "
  import { RoomServiceClient } from 'livekit-server-sdk'
  const host = process.env.LIVEKIT_URL.replace(/^ws(s?):\/\//, 'http\$1://')
  const rooms = await new RoomServiceClient(host, process.env.LIVEKIT_API_KEY, process.env.LIVEKIT_API_SECRET).listRooms()
  console.log(rooms.reduce((sum, room) => sum + room.numParticipants, 0))
" 2>/dev/null || echo "unknown")"
if [[ "$in_voice" != "0" && -z "$force" ]]; then
  if [[ "$in_voice" == "unknown" ]]; then
    say "Could not ask LiveKit who is in voice (is everything running? docker compose ps)."
  else
    say "${in_voice} people are in voice. An update that restarts LiveKit ends their calls."
  fi
  if [[ -t 0 ]]; then
    read -r -p "Update anyway? [y/N] " answer
    [[ "$answer" == [yY]* ]] || fail "Stopped. Nothing was changed."
  else
    printf 'Stopped. Nothing was changed. Run again later, or with --force.\n' >&2
    exit 75
  fi
fi

# 2. A backup first, when backups are set up.
if [[ -x backup/backup.sh && -n "$(env_value BACKUP_AGE_RECIPIENT)" ]]; then
  say "Backing up first..."
  backup/backup.sh >/dev/null || fail "The backup failed, so nothing was updated. See the message above."
  say "Backup done."
else
  say "Warning: no backup taken (backups are not set up; see docs/DEPLOYMENT.md)."
fi

# 3. Move both repos.
old_api="$(repo_git "$api_dir" rev-parse --short HEAD)"
old_web="$(repo_git "$web_dir" rev-parse --short HEAD)"
move() {
  local dir="$1" ref="$2"
  [[ -z "$(repo_git "$dir" status --porcelain --untracked-files=no)" ]] ||
    fail "$dir has local changes. Commit or discard them first (git -C $dir status)."
  repo_git "$dir" fetch -q origin
  if [[ -n "$ref" ]]; then
    repo_git "$dir" checkout -q --detach "$ref" || fail "$ref was not found in $dir."
  else
    repo_git "$dir" checkout -q main
    repo_git "$dir" merge -q --ff-only origin/main || fail "$dir could not fast-forward to origin/main."
  fi
}
move "$api_dir" "$api_ref"
move "$web_dir" "$web_ref"
new_api="$(repo_git "$api_dir" rev-parse --short HEAD)"
new_web="$(repo_git "$web_dir" rev-parse --short HEAD)"

if [[ "$old_api" == "$new_api" && "$old_web" == "$new_web" ]]; then
  say "Already up to date (api ${new_api}, web ${new_web})."
  exit 0
fi

# 4. Rebuild what changed and wait for the API (setup.sh keeps .env as it is).
say "Updating api ${old_api} -> ${new_api}, web ${old_web} -> ${new_web}..."
./setup.sh

say ""
say "Updated: api ${new_api}, web ${new_web}."
say "To go back: sudo ./update.sh ${old_api} ${old_web}"
