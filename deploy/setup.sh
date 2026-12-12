#!/usr/bin/env bash
# First-time setup on the server, and safe to run again after an update.
#
#   ./setup.sh app.example.com rtc.example.com turn.example.com
#
# Writes deploy/.env with fresh LiveKit keys (an existing .env is kept as it
# is), builds the images, starts everything and prints the first invite link.
# Guide: ../docs/DEPLOYMENT.md
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")"

say() { printf '%s\n' "$*"; }
fail() {
  printf 'Error: %s\n' "$*" >&2
  exit 1
}

valid_domain() {
  [[ "$1" =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$ ]]
}

random_hex() { od -An -N"$1" -tx1 /dev/urandom | tr -d ' \n'; }

# Reads one value from .env without running the file as a script.
env_value() { sed -n "s/^$1=//p" .env | tail -n 1; }

write_env() {
  local app_domain="$1" rtc_domain="$2" turn_domain="$3"
  (
    umask 077
    {
      say "# Written by setup.sh. Keep this file private: it holds the LiveKit secret."
      say "APP_DOMAIN=${app_domain}"
      say "RTC_DOMAIN=${rtc_domain}"
      say "TURN_DOMAIN=${turn_domain}"
      say "LIVEKIT_API_KEY=API$(random_hex 7)"
      say "LIVEKIT_API_SECRET=$(random_hex 32)"
      if [[ -n "${WEB_DIR:-}" ]]; then say "WEB_DIR=${WEB_DIR}"; fi
    } >.env
  )
}

# Warns when a name does not point at this server yet: certificates cannot be issued until it does.
check_dns() {
  local domain="$1" resolved own
  command -v getent >/dev/null || return 0
  resolved="$(getent ahostsv4 "$domain" | awk 'NR == 1 { print $1 }')" || true
  own="$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p')" || true
  if [[ -z "$resolved" ]]; then
    say "Warning: ${domain} does not resolve yet. Add an A record pointing at this server."
  elif [[ -n "$own" && "$resolved" != "$own" ]]; then
    say "Warning: ${domain} points at ${resolved}, but this server looks like ${own}."
  fi
}

latest_owner_invite() {
  awk '
    match($0, /https:\/\/[^" ]*\/invite\/[^" ]*/) { pending = substr($0, RSTART, RLENGTH) }
    /Server listening/ { current = pending; pending = "" }
    END { print (pending != "" ? pending : current) }
  '
}

if [[ -f .env ]]; then
  say "Using the existing deploy/.env (delete it to start over with new keys)."
  [[ $# -eq 0 ]] || say "The domains given on the command line are ignored: .env already has them."
else
  [[ $# -eq 3 ]] ||
    fail "usage: ./setup.sh <app-domain> <rtc-domain> <turn-domain>   e.g. ./setup.sh app.example.com rtc.example.com turn.example.com"
  for domain in "$@"; do
    valid_domain "$domain" || fail "'$domain' is not a domain name (lowercase, no https://, no path)."
  done
  [[ "$1" != "$2" && "$1" != "$3" && "$2" != "$3" ]] || fail "The three domains must be different names."
  write_env "$1" "$2" "$3"
  say "Wrote deploy/.env with new LiveKit keys."
fi

app_domain="$(env_value APP_DOMAIN)"
rtc_domain="$(env_value RTC_DOMAIN)"
turn_domain="$(env_value TURN_DOMAIN)"
web_dir="$(env_value WEB_DIR)"
web_dir="${web_dir:-../../teamspoken-web}"
[[ -n "$app_domain" && -n "$rtc_domain" ]] || fail "deploy/.env has no APP_DOMAIN or RTC_DOMAIN. Delete it and run setup again."
[[ -n "$turn_domain" ]] ||
  fail "deploy/.env has no TURN_DOMAIN. Add a line such as TURN_DOMAIN=turn.example.com (a third DNS name for this server) and run setup again."

command -v docker >/dev/null || fail "Docker is not installed. See https://docs.docker.com/engine/install/"
docker compose version >/dev/null 2>&1 || fail "The Docker Compose plugin is missing. See https://docs.docker.com/compose/install/linux/"
[[ -f "${web_dir}/Dockerfile" ]] ||
  fail "The web app was not found at ${web_dir}. Clone teamspoken-web next to teamspoken-api, or set WEB_DIR in deploy/.env."

check_dns "$app_domain"
check_dns "$rtc_domain"
check_dns "$turn_domain"

say "Building and starting (the first build takes a few minutes)..."
docker compose up -d --build --remove-orphans
# The Caddyfile is mounted, not built in, so a change to it needs a reload. Caddy skips a reload
# whose config is unchanged, and a real one keeps open connections (calls carry on).
docker compose exec -T caddy caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1 ||
  say "Warning: Caddy did not reload its config. Run: docker compose restart caddy"

say "Waiting for the API..."
healthy=""
for _ in $(seq 1 30); do
  if docker compose exec -T api node -e "fetch('http://127.0.0.1:3000/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" >/dev/null 2>&1; then
    healthy="yes"
    break
  fi
  sleep 2
done
[[ -n "$healthy" ]] || fail "The API did not come up. Look at: docker compose logs api"

say ""
say "TeamSpoken is running at https://${app_domain}"
# The API prints the owner invite on each start until someone has signed up. Take it from the
# latest start only, so an invite that was already used is never shown again.
invite="$(docker compose logs --no-log-prefix api 2>/dev/null | latest_owner_invite || true)"
if [[ -n "$invite" ]]; then
  say "Open this single-use link to become the owner of the first channel:"
  say "  ${invite}"
else
  say "Someone has already signed up, so there is no owner invite. Create invites inside the app."
fi
say ""
say "If the page does not load, check the firewall and DNS steps in docs/DEPLOYMENT.md."
