# teamspoken-api

Backend API for TeamSpoken, a private, invite-only voice, video, screen share and
text platform for small groups of friends. Users join channels (one per group,
listed in the web app's dock); each channel has rooms, and every room has its own
chat history and voice call. The API handles accounts, channels and their
members and roles, invites, rooms, chat history, live events over one WebSocket,
and LiveKit access tokens. Media
goes through a self-hosted [LiveKit](https://livekit.io) server, never through
this API.

Architecture, API contract and security model: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

Stack: Node 22 or 24 (runs TypeScript directly, no build step), Fastify 5,
SQLite (better-sqlite3, WAL), zod 4, livekit-server-sdk 2, Biome 2.

## Quick start

Needs Node 22.18 or newer and pnpm. On an older Node, `pnpm install` stops and
says so.

```sh
pnpm install
cp .env.example .env
pnpm dev
```

Chat works with that alone. Voice and screen share need a LiveKit server on your
machine too; see [LiveKit for local voice](#livekit-for-local-voice).

On the first start the API creates a channel "My channel" with a "Lounge" room
and the log prints a single-use invite link for it (`PUBLIC_URL/invite/<code>`).
Open it in the web app; whoever joins with it becomes the channel's owner. Until
someone signs up, every start prints the same link. After that, any user can
create more channels, and invites are made per channel.

Existing databases are migrated automatically on start (migration
`002_channels.sql`): the old group becomes one channel, "My channel", with
everyone keeping their role.

### Getting back into an account

People log in with their email and password, from any device, and "Forgot
password?" mails them a reset link (see "Send email" in docs/DEPLOYMENT.md; in
development the email is written to the API's log). Accounts made before
emails have neither until their owner adds them in Settings. For one of those
that lost its session, make a one-time sign-in link on the machine that runs
the API:

```sh
pnpm sign-in-link Alex
```

It prints `PUBLIC_URL/sign-in/<token>`, valid once and for 15 minutes. Open it
in the browser, or send it to the friend it is for. Being able to run the
command is the proof of ownership, so the owner can never be locked out. With
no nickname it lists who has an account.

## LiveKit for local voice

Either way LiveKit runs in dev mode on `ws://localhost:7880` with the key pair
`devkey` / `secret`, which is what `.env.example` already has, and sends its
webhooks to the API on port 3000 (that is how rooms show who is in voice).

**On your machine, without Docker** (the simplest on a Mac):

```sh
brew update && brew install livekit                 # macOS
# Linux: curl -sSL https://get.livekit.io | bash
# Windows: download the latest release from https://github.com/livekit/livekit/releases/latest
livekit-server --dev --config livekit.local.yaml
```

**With Docker** (Docker Desktop on Windows or macOS, Docker Engine on Linux):

```sh
docker compose -f docker-compose.dev.yml up -d
```

To try a call on one machine, open the web app in two browser profiles (or a
normal and a private window) and join with two invites. Browsers only allow the
microphone and screen capture on `localhost` or over HTTPS, so a call between
different machines needs the deployed setup.

## Environment

| Variable             | Default                 | Description                                                |
| -------------------- | ----------------------- | ---------------------------------------------------------- |
| `PORT`               | `3000`                  | HTTP port                                                  |
| `DATABASE_PATH`      | `./data/teamspoken.db`  | SQLite file (folder is created)                            |
| `PUBLIC_URL`         | `http://localhost:5173` | Web app URL: invite links and the allowed WebSocket origin |
| `LIVEKIT_URL`        | `ws://localhost:7880`   | LiveKit URL handed to browsers (`wss://…` in production)   |
| `LIVEKIT_API_KEY`    | required                | LiveKit API key (`devkey` in dev mode)                     |
| `LIVEKIT_API_SECRET` | required                | LiveKit API secret (`secret` in dev mode)                  |
| `COOKIE_SECURE`      | `true`                  | Set `false` only for plain-HTTP local development          |
| `HOST`               | `0.0.0.0`               | Listen address (optional)                                  |
| `TRUST_PROXY`        | `false`                 | `true` behind a reverse proxy such as Caddy (optional)     |
| `LOG_LEVEL`          | `info`                  | Pino log level (optional)                                  |

## Scripts

| Script                         | What it does                                   |
| ------------------------------ | ---------------------------------------------- |
| `pnpm dev`                     | Run with file watching, loads `.env`           |
| `pnpm start`                   | Run once, loads `.env` if present              |
| `pnpm sign-in-link <nickname>` | Print a one-time sign-in link for that account |
| `pnpm test`                    | Tests (node:test, in-memory database)          |
| `pnpm typecheck`               | `tsc --noEmit`                                 |
| `pnpm lint`                    | Biome lint and format check                    |
| `pnpm format`                  | Biome fix and format                           |

## Layout

```
src/config.ts       env validation
src/app.ts          buildApp(): plugins, CSRF check, error handling, routes
src/server.ts       entry point
src/cli/            commands run on the server (sign-in-link)
src/db/             SQLite, migrations (*.sql), data access
src/auth/           sessions, guards (channel membership and roles), nickname and colour rules
src/channels/       membership changes shared by routes (join, leave, kick)
src/routes/         HTTP and WebSocket routes under /api
src/realtime/       WebSocket hub and event types
src/livekit/        tokens, webhook handling, voice presence, server API calls
```

## Deployment

One Linux server with Docker Compose runs everything: Caddy (HTTPS), this API,
the web app and LiveKit. Guide: [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

```sh
cd deploy && ./setup.sh app.example.com rtc.example.com turn.example.com
sudo ./autoupdate/install.sh  # later releases go live by themselves when nobody is in voice
sudo ./update.sh              # or by hand: backup, pull, rebuild, health check
```

`Dockerfile` builds the API image on its own (Node 24, production dependencies
only, runs as the `node` user, database in the `/app/data` volume).
