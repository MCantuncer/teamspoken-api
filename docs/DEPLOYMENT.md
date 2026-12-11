# Deployment

Everything runs on one Linux server with Docker Compose: HTTPS, the API, the
web app and the LiveKit media server. About 15 minutes from an empty server to
the first call.

```
browser ── https://app.example.com ──> Caddy ──> web  (static app)
                                         ├─ /api ─> api  (accounts, chat, live events)
        ── wss://rtc.example.com ─────> Caddy ──> LiveKit signalling
        ── WebRTC media (UDP, or TCP 7881) ─────> LiveKit, directly
        ── TURN, when a network blocks those:
             turn.example.com, TLS on TCP 443 ─> Caddy ──> LiveKit TURN
             UDP 443 ──────────────────────────────────> LiveKit TURN
```

Files: [`deploy/docker-compose.yml`](../deploy/docker-compose.yml),
[`deploy/Caddyfile`](../deploy/Caddyfile), [`deploy/setup.sh`](../deploy/setup.sh).
The web app's image is built from the `Dockerfile` in `teamspoken-web`.

## 1. What you need

- **A server**: Ubuntu 24.04 with a public IPv4 address. 2 vCPU and 4 GB of RAM
  are plenty for ten people. Pick a location close to the group.
- **Docker** with the Compose plugin:
  [docs.docker.com/engine/install/ubuntu](https://docs.docker.com/engine/install/ubuntu/).
- **Three DNS names** pointing at the server (three `A` records, same address),
  for example `app.example.com`, `rtc.example.com` and `turn.example.com`. Do
  not put a proxy or CDN in front of them (at Cloudflare: "DNS only"): media
  must reach the server directly.

## 2. Open the firewall

| Port            | Protocol | For                                                  |
| --------------- | -------- | ---------------------------------------------------- |
| 22              | TCP      | SSH                                                  |
| 80              | TCP      | Certificate issuance and the redirect to HTTPS       |
| 443             | TCP      | The app, the API, LiveKit signalling, TURN over TLS  |
| 443             | UDP      | TURN over UDP                                        |
| 7881            | TCP      | Calls when a network blocks UDP                      |
| 50000 to 60000  | UDP      | Calls (audio, video, screen share)                   |

With `ufw` on the server (allow SSH first, or you lock yourself out):

```sh
sudo ufw allow OpenSSH
sudo ufw allow 80/tcp
sudo ufw allow 443
sudo ufw allow 7881/tcp
sudo ufw allow 50000:60000/udp
sudo ufw enable
```

If the provider has its own firewall in front of the server, open the same
ports there.

## 3. Install

Run this as a user that may use Docker (root, or a member of the `docker`
group):

```sh
sudo mkdir -p /opt/teamspoken && sudo chown "$USER" /opt/teamspoken && cd /opt/teamspoken
git clone https://github.com/MCantuncer/teamspoken-api.git
git clone https://github.com/MCantuncer/teamspoken-web.git
cd teamspoken-api/deploy
./setup.sh app.example.com rtc.example.com turn.example.com
```

`setup.sh` writes `deploy/.env` with freshly generated LiveKit keys, builds the
two images, starts everything and prints a single-use invite link. Open it:
whoever joins with it owns the first channel. Certificates are issued on the
first start and renewed automatically.

## 4. Lock the server down

Once you can log in with your SSH key (the provider adds it when you create the
server), run this once:

```sh
cd /opt/teamspoken/teamspoken-api/deploy
sudo ./harden.sh
```

It turns off password logins for SSH (it refuses to if it finds no SSH key, so
you can't lock yourself out), sets up the firewall from step 2, and makes
Ubuntu install security updates every night, restarting at 05:00 Istanbul time
when an update needs it. Keep your current session open and check that a new
`ssh` login still works before you close it.

The firewall also covers Docker: the API and web containers only listen on the
server itself, and Caddy and LiveKit use the host's network, so `ufw`'s rules
apply to them.

## 5. Try a call

1. Create an invite in the app and open it on a second device, ideally on a
   different network (a phone on mobile data is a good test).
2. Join voice on both. You should hear each other and see the speaking ring.
3. Share a screen from the computer.

If joining voice fails, see [Troubleshooting](#troubleshooting).

## Update

```sh
cd /opt/teamspoken/teamspoken-web && git pull
cd /opt/teamspoken/teamspoken-api && git pull
cd deploy && ./setup.sh
```

Running `setup.sh` again keeps `.env`, rebuilds what changed and restarts only
those services. A LiveKit restart (a new version or changed settings) ends
calls in progress, so update when nobody is talking.

## Back up and restore

All data is one SQLite database in the `teamspoken_api-data` volume. This takes
a consistent copy while the server is running:

```sh
cd /opt/teamspoken/teamspoken-api/deploy
docker compose exec api node -e "new (require('better-sqlite3'))(process.env.DATABASE_PATH).backup('/app/data/backup.db').then(() => console.log('Backup written'))"
docker compose cp api:/app/data/backup.db "./teamspoken-$(date +%F).db"
```

Keep the copy somewhere else. To restore, stop the API, put the file back as
the database and start again:

```sh
docker compose stop api
docker compose run --rm --user root -v "$PWD/teamspoken-2026-12-31.db:/restore.db:ro" api \
  sh -c "cp /restore.db /app/data/teamspoken.db && rm -f /app/data/teamspoken.db-wal /app/data/teamspoken.db-shm && chown node:node /app/data/teamspoken.db"
docker compose start api
```

Also keep a copy of `deploy/.env`. The `teamspoken_caddy-data` volume holds the
certificates; losing it only means new ones are issued.

## Logs

```sh
docker compose ps                 # is everything up?
docker compose logs -f api        # or caddy, web, livekit
```

## Troubleshooting

- **The page does not load or shows a certificate error.** Check that all three names
  resolve to the server (`getent hosts app.example.com`) and that ports 80 and
  443 are open. `docker compose logs caddy` shows "certificate obtained
  successfully" for each name once it works.
- **"Couldn't join voice".** `docker compose logs livekit` should show the
  server starting without errors. `https://rtc.example.com` should answer `OK`
  in a browser. If it does and joining still fails, compare `LIVEKIT_API_KEY` in
  `deploy/.env` with what the `livekit` container started with (recreate it with
  `docker compose up -d --force-recreate livekit`).
- **One person can't join from a strict network (office, school, some mobile
  carriers).** That network blocks UDP and port 7881, so the call needs TURN
  on 443. `docker compose logs livekit | grep -i turn` should show TURN
  starting on UDP 443 and TCP 5349, and `docker compose logs caddy` a
  certificate for the TURN name. Port 5349 must stay closed in the firewall:
  only Caddy uses it, from the server itself.
- **Joined, but nobody hears anything.** Media is blocked: open UDP 50000 to
  60000 and TCP 7881 in every firewall in front of the server. The line
  "starting LiveKit server" in LiveKit's log shows the address it offers to
  browsers (`nodeIP`); it must be the server's public address.
- **Who is in a call does not show up in the sidebar.** LiveKit reports that to
  the API on `127.0.0.1:3000`. `docker compose logs api | grep livekit/webhook`
  should show those requests answered with status 200. A 401 means the two
  services were started with different keys: run `./setup.sh` again.

- **Someone lost their session** (cleared cookies, a new device, signed out).
  Accounts have no password, so make them a one-time sign-in link, from the
  `deploy` folder: `docker compose exec api node src/cli/sign-in-link.ts Alex`.
  It is valid once and for 15 minutes. This is also the owner's own way back in.

## Not included yet

- Monitoring and off-site backups on a schedule.
