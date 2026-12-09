# TeamSpoken architecture

A private, invite-only voice, video, screen share and text platform for a small
group of friends (2 to 10 people), used from a web browser.

Priorities, in order:

1. HD screen share: maximum quality with a sensible performance balance.
2. Noise suppression at Discord level or better, with free components only.
3. A minimal, easy, good-looking UI (Liquid Glass design system).

Research behind these choices: `Voice chat rivals and best practices.md` in the
project files.

## System overview

```
            browser (React 19 + Liquid Glass + livekit-client)
               |  HTTPS /api, WSS /api/ws         |  WebRTC (UDP 50000-60000,
               v                                   v   TCP 7881, TURN 443/3478)
   +-------------------- one EU VPS (Docker Compose) ----------------------+
   |  Caddy (TLS, :443)                                                    |
   |   ├─ app.example  -> web (static files)                               |
   |   ├─ app.example/api -> api (Fastify, :3000)                          |
   |   ├─ rtc.example  -> livekit (signal, :7880)                          |
   |   └─ turn.example -> livekit TURN/TLS (passthrough)                   |
   |  api  ── SQLite file (WAL)            livekit ── redis (optional)     |
   |   └─ receives LiveKit webhooks (who is in which voice room)           |
   +-----------------------------------------------------------------------+
```

- **web** (`teamspoken-web`): static single-page app. Talks to the API over
  HTTP and one WebSocket, and to LiveKit over WebRTC.
- **api** (`teamspoken-api`): accounts, invites, rooms, chat history, live
  events, and LiveKit access tokens. It never touches media.
- **LiveKit server** (open source, self-hosted): the SFU that forwards audio,
  video and screen share. Built-in TURN on 443 for restrictive networks.

## Domain model

| Table | Purpose |
|---|---|
| `users` | id, nickname, avatar colour, role (`owner` or `member`), created_at |
| `sessions` | SHA-256 hash of the session token, user id, expiry |
| `invites` | code, created_by, max_uses, uses, expires_at, revoked |
| `rooms` | id, name, position, created_at. Every room is always-on: it has a voice call and a text chat, like a voice channel with its own chat |
| `messages` | id (ULID, sortable), room id, author id, body, created_at, edited_at |

One deployment is one friend group, so there is no "server" or "guild" layer.

## API (v1)

All routes are under `/api`. JSON in and out. Auth is an httpOnly, Secure,
SameSite=Lax cookie named `ts_session` (opaque random token; only its hash is
stored).

| Method and path | Auth | What it does |
|---|---|---|
| `GET /api/health` | none | liveness check |
| `GET /api/invites/:code` | none | is this invite valid? returns `{ valid, groupName }` |
| `POST /api/auth/join` | none | `{ code, nickname }` → creates the user, sets the cookie, returns `{ user }` |
| `POST /api/auth/logout` | user | ends the session |
| `GET /api/me` | user | `{ user }` |
| `PATCH /api/me` | user | `{ nickname?, color? }` |
| `GET /api/users` | user | everyone in the group |
| `POST /api/invites` | user | `{ maxUses?, expiresInHours? }` → `{ code, url }` |
| `GET /api/rooms` | user | rooms plus who is in each voice call now |
| `POST /api/rooms` | owner | `{ name }` |
| `PATCH /api/rooms/:id` / `DELETE /api/rooms/:id` | owner | rename / delete |
| `GET /api/rooms/:id/messages?before=<id>&limit=50` | user | newest first, cursor paging |
| `POST /api/rooms/:id/messages` | user | `{ body }` (1 to 4000 chars) |
| `POST /api/rooms/:id/voice-token` | user | `{ token, url }` LiveKit JWT for that room, 6 h TTL |
| `POST /api/livekit/webhook` | LiveKit signature | participant joined/left → updates voice presence |
| `GET /api/ws` (WebSocket) | user cookie | server → client events below |

WebSocket events (`{ type, data }`):

- `message.created`, `message.updated`, `message.deleted`
- `room.created`, `room.updated`, `room.deleted`
- `voice.joined`, `voice.left` (`{ roomId, userId }`)
- `user.updated`, `presence.online`, `presence.offline`

The first start with an empty database prints a one-time owner invite link to
the log.

### Payload details (as implemented in teamspoken-api)

These fill in details the table above leaves open; routes and event names are
unchanged.

- Objects:
  - `User`: `{ id, nickname, color, role, createdAt }` (`role` is `owner` or
    `member`, `color` is `#rrggbb`, times are ISO 8601 strings).
  - `Room`: `{ id, name, position, createdAt, voice: [userId] }`.
  - `Message`: `{ id, roomId, authorId, body, createdAt, editedAt }`
    (`editedAt` is `null` until edited).
- Responses:
  - `GET /api/health` → `{ ok: true }`.
  - `POST /api/auth/join` → `201 { user }`; the first user to join (via the
    owner invite) gets `role: "owner"`.
  - `POST /api/auth/logout` → `{ ok: true }`.
  - `PATCH /api/me` → `{ user }`; nickname 2 to 32 characters, trimmed,
    unique ignoring case; `color` any `#rrggbb`.
  - `GET /api/users` → `{ users: [User & { online: boolean }] }`.
  - `POST /api/invites` → `201 { code, url }`; `maxUses` 1 to 100 (default 1),
    `expiresInHours` 1 to 720 (default 168). `url` is `PUBLIC_URL/invite/<code>`.
  - `GET /api/rooms` → `{ rooms: [Room] }`, ordered by `position`.
  - `POST /api/rooms` → `201 { room }`; `PATCH /api/rooms/:id` `{ name }` →
    `{ room }`; `DELETE` → `{ ok: true }`. Name 1 to 50 characters, trimmed.
  - `GET /api/rooms/:id/messages` → `{ messages: [Message], hasMore }`,
    newest first; pass the last (oldest) message id as `before` for the next
    page. `limit` 1 to 100, default 50.
  - `POST /api/rooms/:id/messages` → `201 { message }` (body is trimmed).
  - `POST /api/rooms/:id/voice-token` → `{ token, url }`; LiveKit room
    `room_<roomId>`, identity = user id, name = nickname.
- Errors: `{ error: { code, message } }` with codes such as
  `validation_error` (400), `invalid_invite` (400), `invalid_json` (400),
  `unauthorized` (401), `invalid_signature` (401), `forbidden` (403),
  `forbidden_origin` (403), `not_found` (404), `nickname_taken` (409),
  `unsupported_media_type` (415), `rate_limited` (429), `internal_error` (500).
- Every `POST`, `PATCH` and `DELETE` must send `Content-Type:
  application/json`, even with no body (an empty body is accepted).
- WebSocket event `data`: `message.*` and `user.updated` carry the full
  object (`message.deleted` carries `{ id, roomId }`), `room.created` and
  `room.updated` carry a `Room`, `room.deleted` carries `{ id }`,
  `presence.online` / `presence.offline` carry `{ userId }`. The socket only
  accepts upgrades whose `Origin` is the `PUBLIC_URL` origin. Initial online
  state comes from `GET /api/users`.

## Media settings (planned, steps 2 and 3)

- **Screen share, two modes:**
  - *Smooth* (games, video): `contentHint: "motion"`, `maintain-framerate`,
    1080p60 at 8 to 12 Mbps, opt-in 1440p60. H.264 when hardware encode is
    available, otherwise AV1. A 720p30 fallback layer for weak viewers.
  - *Crisp* (code, text): `contentHint: "detail"`, `maintain-resolution`,
    AV1, 5 to 15 fps, 1.5 to 3 Mbps.
  - System or tab audio on Chrome and Edge (Firefox and Safari cannot capture it).
- **Noise suppression:** DeepFilterNet3 in an AudioWorklet (WASM SIMD, 48 kHz)
  by default, RNNoise as the fallback on slow devices. Browser
  `echoCancellation` on, browser `noiseSuppression` off when the ML filter
  runs, never two ML filters at once. Push-to-talk and a noise gate.
- **Voice codec:** Opus with in-band FEC and RED (LiveKit defaults).

## Network and hosting

- One EU VPS (Hetzner CX23 or similar, about €6 a month, 20 TB traffic).
- Ports: 80 and 443 TCP (HTTPS and TURN/TLS), 3478 UDP (TURN/UDP),
  7881 TCP (WebRTC over TCP), 50000 to 60000 UDP (WebRTC).
- TURN/TLS on 443 is the fallback for Turkish ISPs or carriers that throttle
  UDP or block unusual ports. TURN needs its own hostname and a real
  certificate. Generated with LiveKit's `livekit/generate` tool.
- Use a neutral domain and keep a spare. Do not proxy media through Cloudflare.

## Stack, with what was double-checked (December 2026)

| Choice | Version | Checked against | Why |
|---|---|---|---|
| Node.js | 22 LTS or 24 LTS | nodejs.org release notes | runs TypeScript directly (type stripping), so no build step for the API |
| TypeScript | 7.0 | TS 7.0 release post (July 2026) | stable native compiler, 10x faster. It has no programmatic API yet, so typescript-eslint is skipped |
| Biome | 2.x | npm | lint and format in one fast tool, does not need the TS API |
| Fastify | 5.x | npm | fast, schema-first, built-in `inject` for tests |
| @fastify/websocket | 11.x | npm | one WebSocket for live events |
| better-sqlite3 | 13.x | npm | synchronous, fast, zero-ops; WAL mode is plenty for 10 users |
| zod | 4.x | npm | request validation |
| livekit-server-sdk | 2.x | npm | access tokens and webhook verification |
| LiveKit server | v1.13 | Docker Hub tags | open source SFU, built-in TURN, simulcast, SVC, AV1 |
| React | 19.x | npm | required by Liquid Glass |
| Vite | 8.x | npm | `@vitejs/plugin-react` 6 requires Vite 8 |
| Tailwind CSS | 4.x | npm | required by Liquid Glass |
| Liquid Glass UI | 3.2 | liquidglass.onemorethink.dev, GitHub LICENSE | MIT. Dependencies `@ui-sdk/*` (Apache-2.0, beta) and `three` (MIT). Install with `npx shadcn@4.24.1 add`, files copied verbatim |
| livekit-client | 2.x | npm | browser WebRTC client |

## Security

- Invite-only sign-up; invites can expire, have a use limit and be revoked.
- Session tokens are 256-bit random values; only SHA-256 hashes are stored.
- Cookies are httpOnly, Secure and SameSite=Lax; state-changing requests
  require `Content-Type: application/json`, which blocks simple-form CSRF.
- LiveKit tokens are short-lived and scoped to one room.
- Rate limits on join and message endpoints.
- No phone numbers, emails or IDs are collected.
- Optional later: LiveKit end-to-end encryption with a shared group key.
