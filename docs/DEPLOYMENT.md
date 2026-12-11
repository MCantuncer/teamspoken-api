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

## 5. Send email

Speik mails two things: a link that confirms a new account's email, and the
"Forgot password" link. They go out through [Resend](https://resend.com) (free
up to 3,000 a month and 100 a day) from `no-reply@` your app domain. Until this
is set up, the API writes each email to its log instead
(`docker compose logs api | grep "Email not sent"`), which is fine for trying
things out.

1. Make a Resend account, then Domains → Add domain: your app domain
   (`speik.app`), region Ireland (eu-west-1). Leave click and open tracking
   off: click tracking would rewrite the links in these emails.
2. Add each DNS record Resend lists at your DNS host. At Cloudflare set each
   to "DNS only". Press Verify in Resend; it usually turns green in minutes.
3. API Keys → Create API key, permission "Sending access", that domain only.
4. Add it to `deploy/.env` on the server and restart the API:

   ```sh
   echo 'RESEND_API_KEY=re_...' >> deploy/.env
   cd deploy && docker compose up -d api
   ```

   `EMAIL_FROM` changes the sender (default `Speik <no-reply@APP_DOMAIN>`).
5. In the app, Settings → Email → Send again. `docker compose logs api | grep
   email` shows `email sent`, or `email failed` with Resend's reason.

## 6. Try a call

1. Create an invite in the app and open it on a second device, ideally on a
   different network (a phone on mobile data is a good test).
2. Join voice on both. You should hear each other and see the speaking ring.
3. Share a screen from the computer.

If joining voice fails, see [Troubleshooting](#troubleshooting).

## Update

### Automatically (recommended)

Turn it on once:

```sh
cd /opt/teamspoken/teamspoken-api/deploy
sudo ./autoupdate/install.sh
```

Every 10 minutes the server fetches `main` of both repos. When either has
moved, it runs `update.sh` (below), which waits until nobody is in voice, so a
merge goes live within minutes of the room emptying and no call is cut off.
The server pulls from GitHub; GitHub needs no key to the server.

- See what it did: `journalctl -u teamspoken-autoupdate -n 30`
- Turn it off: `sudo systemctl disable --now teamspoken-autoupdate.timer`
- A failed build leaves the running version as it was; the next merge to
  `main` is tried again.
- After a rollback (below) it stops updating until you run `sudo ./update.sh`
  with no commits, which goes back to `main`.

### By hand

```sh
cd /opt/teamspoken/teamspoken-api/deploy
sudo ./update.sh
```

It checks that nobody is in voice (and stops, or asks, if someone is), takes a
backup when backups are set up, moves both repos to the latest `main`, rebuilds
only what changed and waits for the API to answer. Git runs as the owner of the
repos, so `sudo` leaves no root-owned files behind. Restarting the API or the
web app costs a second of reconnecting; a LiveKit restart (a new version or
changed settings) ends calls in progress.

It ends by printing the way back, for example `sudo ./update.sh 1a2b3c4 5d6e7f8`:
the same script with the previous commits of the API and the web app. A
database change that went wrong is undone by restoring the backup taken just
before (below).

## Back up and restore

Everything worth keeping on the server is the SQLite database (in the `teamspoken_api-data`
volume) and `deploy/.env` (the LiveKit keys). `deploy/backup/backup.sh` copies
both every night at 04:00 Istanbul time, encrypts them with
[age](https://github.com/FiloSottile/age), keeps 14 days on the server in
`/var/backups/teamspoken` and, if set up, 60 days off-site. It also fails the
run when the disk is more than 80% full.

### Set it up once

1. **Tools:** `sudo apt install age rclone`
2. **Encryption key, made on your own computer, not the server:**
   `age-keygen -o teamspoken-backup.key`. Put that file in your password
   manager: without it no backup can be opened. It prints the public key
   (`age1...`), which is all the server gets.
3. **Off-site storage (optional, recommended):** a bucket at Cloudflare R2 (free
   up to 10 GB) or any storage rclone supports. On the server,
   `sudo rclone config` and add a remote, for example `r2` of type S3, provider
   Cloudflare, with the bucket's access key.
4. **Alert when a night is missed (optional, recommended):** a check at
   [Healthchecks.io](https://healthchecks.io) with period 1 day, grace 1 hour.
   Copy its ping URL.
5. **Add to `deploy/.env`:**

   ```sh
   BACKUP_AGE_RECIPIENT=age1...                  # the public key from step 2
   BACKUP_REMOTE=r2:teamspoken-backups           # remote:bucket from step 3
   BACKUP_PING_URL=https://hc-ping.com/...       # from step 4
   ```

6. **Install the timer and run it once:**

   ```sh
   sudo ./backup/install.sh
   sudo systemctl start teamspoken-backup
   journalctl -u teamspoken-backup -n 30    # "Wrote ..." and "Disk in use: ..%"
   ```

### Restore

On your own computer (or the new server), open a backup with the private key:

```sh
age -d -i teamspoken-backup.key teamspoken-2026-12-31T0100Z.tar.gz.age | tar -xz
# gives teamspoken.db and env
```

On a new server, put `env` in place as `deploy/.env` before the first
`./setup.sh`, so the same keys are used. Then stop the API, put the database
back and start again:

```sh
docker compose stop api
docker compose run --rm --user root -v "$PWD/teamspoken.db:/restore.db:ro" api \
  sh -c "cp /restore.db /app/data/teamspoken.db && rm -f /app/data/teamspoken.db-wal /app/data/teamspoken.db-shm && chown node:node /app/data/teamspoken.db"
docker compose start api
```

Practise this once before friends rely on it. The `teamspoken_caddy-data`
volume holds the certificates; losing it only means new ones are issued.

## Images and voice messages

Chat images and voice messages are kept in a Cloudflare R2 bucket, not on the
server. Until it is set up, the attach and record buttons stay hidden.

1. In the Cloudflare dashboard, open **R2 Object Storage** and create a bucket
   (for example `speik-files`, location automatic). Keep public access off: the
   API serves every file itself, only to members of its room.
2. Under **R2 Object Storage > API > Manage API tokens**, create an account API
   token with **Object Read & Write**, limited to that bucket. Copy the access
   key ID, the secret access key and the S3 endpoint
   (`https://<account id>.r2.cloudflarestorage.com`).
3. Add them to `deploy/.env`:

   ```sh
   FILES_S3_ENDPOINT=https://<account id>.r2.cloudflarestorage.com
   FILES_S3_BUCKET=speik-files
   FILES_S3_ACCESS_KEY_ID=...
   FILES_S3_SECRET_ACCESS_KEY=...
   ```

4. `docker compose up -d api` to restart the API with them.

Limits keep the bucket inside R2's free tier (10 GB stored, a million uploads
and ten million reads a month) even if an account is misused. Every one is
checked before the API talks to R2, so a refused upload costs nothing:

| Limit | Default | Setting |
|---|---|---|
| Size of one image / voice message | 8 MB / 3 MB | |
| Uploads per person per minute | 10 | |
| Uploads per person per day (UTC) | 100 files and 100 MB | `FILES_DAILY_UPLOADS`, `FILES_DAILY_MB` |
| Stored files per person | 500 MB | `FILES_USER_MAX_MB` |
| Stored files in all | 9000 MB | `FILES_MAX_TOTAL_MB` |
| File reads per person per minute | 300 | |

Files uploaded but never sent are deleted after an hour, and deleting a room
or channel deletes its files. Cloudflare has no spending cap for R2, so also
turn on a billing notification in the Cloudflare dashboard as a second
alarm. The nightly backup covers the database, not the bucket:
R2 keeps the files itself.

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

- **Someone forgot their password:** "Forgot password?" on the login page mails
  them a link. If email is not set up yet, or their account is from before
  emails and lost its session, make them a one-time sign-in link, from the
  `deploy` folder: `docker compose exec api node src/cli/sign-in-link.ts Alex`.
  It is valid once and for 15 minutes. Once in, they set a new password in
  Settings. This is also the owner's own way back in.

## Not included yet

- Uptime monitoring of the site itself (a free UptimeRobot check on
  `https://<app domain>/api/health` and `https://<rtc domain>` covers it).
