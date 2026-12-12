# TeamSpoken architecture

A voice, video, screen share and text platform for small groups of friends, used from a web browser. One instance hosts any number of
channels (one per friend group); a user can be in several.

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
               v                                   v   TCP 7881, TURN on 443)
   +-------------------- one EU VPS (Docker Compose) ----------------------+
   |  Caddy (TLS, :443)                                                    |
   |   ├─ app.example  -> web (static files)                               |
   |   ├─ app.example/api -> api (Fastify, :3000)                          |
   |   ├─ rtc.example  -> livekit (signal, :7880)                          |
   |   └─ turn.example -> livekit TURN (TLS taken off by Caddy, :5349)     |
   |  api  ── SQLite file (WAL)            livekit ── redis (optional)     |
   |   └─ receives LiveKit webhooks (who is in which voice room)           |
   +-----------------------------------------------------------------------+
```

- **web** (`teamspoken-web`): static single-page app. Talks to the API over
  HTTP and one WebSocket, and to LiveKit over WebRTC.
- **api** (`teamspoken-api`): accounts, channels, invites, rooms, chat history,
  live events, and LiveKit access tokens. It never touches media.
- **LiveKit server** (open source, self-hosted): the SFU that forwards audio,
  video and screen share. Built-in TURN on 443 for restrictive networks.

## Domain model

A user account belongs to the instance. Users join any number of **channels**
(like Discord servers), which the web app lists in a vertical dock on the left
for quick switching. A channel holds **rooms**; every room is always-on, with
its own chat history and its own voice call.

| Table | Purpose |
|---|---|
| `users` | id, nickname, avatar colour, created_at, `site_admin` (runs the instance: the Admin page). Channel roles are per channel |
| `sessions` | SHA-256 hash of the session token, user id, expiry |
| `users` login columns | `email` (as typed), `email_key` (lower-cased, unique), `email_verified_at`, `password_hash` (scrypt, `scrypt$N$r$p$salt$key`), `failed_logins`, `locked_until`; all `NULL` on accounts made before emails |
| `users` profile columns | `avatar_key` and `avatar_mime` (the photo in file storage, `NULL` = the portrait tile), `avatar_seed` (the portrait tile's light: 0 = drawn from the id, others = a "Shuffle" reroll). A photo is hidden from everyone but site admins while the account is on hold |
| `email_verifications` | SHA-256 hash of a "confirm your email" token, user id, the email it was sent to, expiry (24 h) |
| `password_resets` | SHA-256 hash of a "forgot password" token, user id, expiry (30 min) |
| `sign_in_links` | SHA-256 hash of a one-time sign-in token, user id, expiry; deleted when used |
| `channels` | id, name, initials (1 to 3 letters or digits, `NULL` = derived from the name), colour, icon_key and icon_mime (the icon in file storage, `NULL` = none), invite_policy (`admins` or `everyone`), slow_mode_seconds (0 = off), created_at |
| `channel_members` | channel id, user id, role (`owner`, `admin`, `manager` or `member`), position (that user's dock order), joined_at, `voice_muted` (a manager closed their mic in the channel's calls), `timed_out_until` (read and listen only until then). At most one owner per channel |
| `invites` | code, channel id, created_by, max_uses, uses, expires_at, revoked |
| `rooms` | id, channel id, name, position, chat_enabled, created_at |
| `messages` | id (ULID, sortable), room id, author id, body, created_at, edited_at, reply_to_id (the message it answers; `NULL` once that one is deleted), mentions (JSON list of the user ids the body names) |
| `message_reactions` | message id, user id, emoji, created_at. One row per person and emoji on a message |
| `files` | id, room id, uploader id, message id (`NULL` until sent), kind (`image` or `audio`), mime, size, width, height, duration_ms, storage key, created_at. The bytes live in an S3 bucket (Cloudflare R2), not in the database |
| `reports` | reporter, person reported, channel, message id and a copy of that message's text (`NULL` for a report on a person), reason (`harassment`, `hate`, `threat`, `sexual`, `child_safety`, `underage`, `spam`, `other`), created_at, resolved_at, outcome (`dismissed` or `actioned`), resolved_by. One open report per reporter and person |
| `banned_emails` | lower-cased email of an account removed for abuse; it cannot sign up or be added again |
| `upload_days` | user id, day (UTC), files and bytes uploaded that day, for the daily upload limits |

Deleting a channel deletes its memberships, rooms, messages, files and invites.
Files uploaded but never sent are removed after an hour.

Roles, per channel (each acts only on people ranked below them):

| Can | member | manager | admin | owner |
|---|---|---|---|---|
| read and write chat, join voice, list rooms and members, delete own messages | yes | yes | yes | yes |
| write when a room's chat is off | | yes | yes | yes |
| mute someone's mic in the channel's calls, stop their screen share, move them to another room's call | | yes | yes | yes |
| time someone out for 10 minutes, an hour or a day (read and listen only) | | yes | yes | yes |
| delete someone's message, kick someone | | yes | yes | yes |
| make someone a manager or an admin, or a member again | | | yes | yes |
| rename the channel, set its initials, colour and icon, its invite rule and slow mode | | | yes | yes |
| write without waiting when slow mode is on | | yes | yes | yes |
| create, rename, reorder and delete rooms; turn a room's chat off or on | | | yes | yes |
| create invites | when the channel lets everyone invite | same | yes | yes |
| list and revoke invites | | | yes | yes |
| hand ownership over, delete the channel | | | | yes |
| leave the channel | yes | yes | yes | no (hand ownership over or delete it first) |

A mute holds until a manager lifts it; a time-out ends on its own. Both are enforced by
LiveKit as well as the API: voice tokens leave out the microphone (mute) or publishing
altogether (time-out), and the person's live call gets the same permissions at once.

Site admins run the instance: on the Admin page (web `/admin`, from the profile menu)
they see every account, make others admins or step down (never the last one), make a
one-time sign-in link for someone locked out, and remove an account. The first account
of an instance is its admin; `pnpm make-admin <email or nickname>` on the server is the
way back if no admin can sign in. Removing an account hands each channel it owned to the
highest-ranked, longest-standing member left, and deletes a channel nobody else is in.

Anyone can sign up (nickname, email and password) and starts in no channel.
Every invite belongs to a channel: joining with it as a new user creates the
account and makes it a member of that channel in one step. After that, email and password
log in from any device; the nickname is only the name people see and can
change at any time. A signed-in user who opens another channel's invite just joins that
channel. Any signed-in user with a confirmed email can create a channel and
becomes its owner; invites need no confirmed email, since the person who sent
one vouches for whoever uses it.

## API (v1)

All routes are under `/api`. JSON in and out. Auth is an httpOnly, Secure,
SameSite=Lax cookie named `ts_session` (opaque random token; only its hash is
stored). "member", "manager", "admin" and "owner" below mean that role or higher in the
channel concerned; anyone else gets `404` for that channel and its rooms, as if
they did not exist.

| Method and path | Auth | What it does |
|---|---|---|
| `GET /api/health` | none | liveness check |
| `GET /api/invites/:code` | none | is this invite valid? returns `{ valid, channel }` with the channel's name |
| `POST /api/auth/sign-up` | none | `{ nickname, email, password }` → mails a confirmation link, creates the user in no channel, sets the cookie |
| `POST /api/auth/join` | none | `{ code, nickname, email, password }` → mails a confirmation link, creates the user, joins the invite's channel, sets the cookie |
| `POST /api/invites/:code/accept` | user | joins the invite's channel with the current account |
| `POST /api/auth/login` | none | `{ email, password }` → sets the cookie |
| `POST /api/auth/forgot-password` | none | `{ email }` → mails a reset link if that email has an account |
| `POST /api/auth/reset-password` | none | `{ token, password }` → sets the password, ends every session, signs this browser in |
| `POST /api/auth/verify-email` | none | `{ token }` → confirms the email the link was sent to |
| `POST /api/auth/sign-in` | none | `{ token }` from a one-time sign-in link → sets the cookie for that link's user |
| `POST /api/auth/logout` | user | ends the session |
| `GET /api/me` | user | `{ user, account: { email, emailVerified, hasPassword, siteAdmin } }` |
| `PUT /api/me/email` | user | `{ email, currentPassword? }` → adds or changes the email, mails a confirmation link |
| `POST /api/me/email/verify` | user | mails the confirmation link again |
| `PUT /api/me/password` | user | `{ currentPassword?, newPassword }` → sets or changes the password, ends the account's other sessions |
| `PATCH /api/me` | user | `{ nickname?, color?, avatarSeed? }` |
| `PUT /api/me/avatar` | user | the photo's bytes (PNG, JPEG or WebP, up to 512 KB) as the body, its type as `Content-Type` → `{ user }`; 403 `on_hold` |
| `DELETE /api/me/avatar` | user | back to the portrait tile → `{ user }` |
| `GET /api/users/:id/avatar` | shares a channel | the photo's bytes (address from `avatarUrl`); site admins too, also while on hold |
| `PUT /api/me/channels/order` | user | `{ channelIds }` → reorders my dock |
| `GET /api/channels` | user | my channels with my role, in my dock order |
| `POST /api/channels` | user, confirmed email | `{ name, initials?, color? }` → new channel (with a Lounge room) that I own; `403 email_unconfirmed` before the email is confirmed |
| `PATCH /api/channels/:id` | admin | `{ name?, initials?, color?, invitePolicy?, slowModeSeconds? }` |
| `PUT /api/channels/:id/icon` | admin | the image's bytes (PNG, JPEG or WebP, up to 512 KB) as the body, its type as `Content-Type` → `{ channel: MyChannel }` |
| `DELETE /api/channels/:id/icon` | admin | back to the colour tile → `{ channel: MyChannel }` |
| `GET /api/channels/:id/icon` | member | the icon's bytes (address from `iconUrl`) |
| `GET /api/invites/:code/icon` | none | the icon, for whoever holds a usable invite |
| `DELETE /api/channels/:id` | owner | deletes the channel and everything in it |
| `GET /api/channels/:id/members` | member | members with their role and online state |
| `PATCH /api/channels/:id/members/:userId` | admin | `{ role }`: `admin`, `manager` or `member` for someone ranked below you; `owner` (owner only) hands ownership over |
| `POST /api/channels/:id/members/:userId/mute` | manager | `{ muted }` → closes or opens their mic in the channel's calls |
| `POST /api/channels/:id/members/:userId/time-out` | manager | `{ minutes }`: 10, 60 or 1440; `null` ends it early |
| `POST /api/channels/:id/members/:userId/stop-share` | manager | ends their screen share; 409 `not_in_call` |
| `POST /api/channels/:id/members/:userId/move` | manager | `{ roomId }` → their app moves to that room's call; 409 `not_in_call` |
| `DELETE /api/channels/:id/members/:userId` | member / manager | yourself: leave; someone ranked below you: kick |
| `POST /api/channels/:id/members/:userId/ban` | admin | removes someone ranked below you and keeps them out: accepting any invite to the channel gives 403 `banned` |
| `GET /api/channels/:id/bans` | admin | `{ bans: [{ user, bannedBy, bannedAt }] }`, newest first |
| `DELETE /api/channels/:id/bans/:userId` | admin | lifts the ban; 404 when there was none |
| `GET /api/channels/:id/invites` | admin | usable invites |
| `POST /api/channels/:id/invites` | admin, or any member when `invitePolicy` is `everyone` | `{ maxUses?, expiresInHours? }` → `{ code, url }` |
| `DELETE /api/channels/:id/invites/:code` | admin | revokes an invite |
| `GET /api/channels/:id/rooms` | member | rooms plus who is in each voice call now |
| `POST /api/channels/:id/rooms` | admin | `{ name, voiceEnabled? }`; `voiceEnabled: false` makes a chat-only room |
| `PATCH /api/rooms/:id` | admin | `{ name?, chatEnabled?, voiceEnabled?, position? }`; voice off ends the room's call |
| `DELETE /api/rooms/:id` | admin | deletes the room and its messages, ends its call |
| `GET /api/rooms/:id/messages?before=<id>&limit=50` | member | newest first, cursor paging |
| `POST /api/rooms/:id/messages` | member | `{ body?, fileId?, replyToId? }` (body up to 4000 chars; at least one of the first two); `replyToId` is a message in the same room, else 400 `invalid_reply`; manager when the room's chat is off; 403 `timed_out` |
| `PATCH /api/messages/:id` | author | `{ body }` → `{ message }` with `editedAt` set; the same chat rules as posting; an unchanged body changes nothing |
| `PUT /api/messages/:id/reactions/:emoji` | member | adds your emoji (one emoji, URL-encoded) → `{ message }`; the same chat rules as posting; 400 `too_many_reactions` past 20 different emoji on a message |
| `DELETE /api/messages/:id/reactions/:emoji` | member | takes your emoji off → `{ message }` |
| `DELETE /api/messages/:id` | member / manager | your own message: deleted for good. Manager and up, someone ranked below you: removed, so it stays in place with `removedAt` set and no text, mentions, reactions or file (`message.updated`), and a copy of its text goes to site admins for 30 days. Its image or voice message is deleted from storage either way. A removed message cannot be edited, answered, reacted to, reported (409 `message_removed`) or deleted by its author |
| `GET /api/features` | user | `{ files, maxBytes: { image, audio } }`: whether images and voice messages are on |
| `POST /api/rooms/:id/files?width=&height=&durationMs=` | member | raw bytes with their `Content-Type` (WebP, JPEG, PNG or GIF up to 8 MB; WebM, Ogg or MP4 audio up to 3 MB) → `201 { file }`; same chat rules as posting; 10 a minute per session; 503 `files_off`, 413, 415, 429 `daily_limit`, 507 `user_storage_full` or `storage_full` (limits in DEPLOYMENT.md) |
| `GET /api/files/:id` | member | the file's bytes; a file not yet sent is visible only to its uploader; 300 a minute per session |
| `POST /api/rooms/:id/typing` | member | 204; tells the channel's other members (`typing.started`); same chat rules as posting; 20 per 10 s |
| `POST /api/rooms/:id/voice-token` | member | `{ token, url }` LiveKit JWT for that room, 6 h TTL; 403 `voice_disabled` in a chat-only room |
| `GET /api/admin/users` | site admin | every account: nickname, email, confirmed, joined, admin, channel count, online |
| `PATCH /api/admin/users/:id` | site admin | `{ siteAdmin }`; 409 `last_admin` |
| `POST /api/admin/users/:id/sign-in-link` | site admin | `{ url, expiresAt }`: one use, 15 minutes |
| `DELETE /api/admin/users/:id` | site admin | removes the account (not your own) and its messages |
| `GET /api/admin/reports` | site admin | `{ people: [{ user, reports }] }`: open reports grouped by the person reported, newest first; each look is logged |
| `GET /api/admin/removed-messages` | site admin | `{ messages }`: what managers and up removed in the last 30 days, with its text, newest first; each look is logged |
| `DELETE /api/admin/users/:id/avatar` | site admin | takes a reported photo down |
| `POST /api/admin/users/:id/hold` | site admin | `{ onHold }` → puts the account on hold or lifts it |
| `POST /api/admin/users/:id/dismiss-reports` | site admin | closes their open reports and lifts their hold |
| `POST /api/admin/users/:id/ban` | site admin | removes the account like `DELETE`, and bans its email |
| `POST /api/messages/:id/report` | member | `{ reason }` → reports the message's author (not yourself); 10 reports per 10 minutes |
| `POST /api/channels/:id/members/:userId/report` | member | `{ reason }` → reports a member of a channel you are both in |
| `POST /api/livekit/webhook` | LiveKit signature | participant joined/left → updates voice presence |
| `GET /api/ws` (WebSocket) | user cookie | server → client events below |

WebSocket events (`{ type, data }`). Channel events go only to the channel's
current members, looked up when the event is sent:

- `channel.created` (to its creator), `channel.updated`, `channel.deleted`
- `member.joined`, `member.updated`, `member.left`
- `room.created`, `room.updated`, `room.deleted`
- `message.created`, `message.updated`, `message.deleted`
- `typing.started` (`{ roomId, userId }`, not to the one typing; clients let it lapse after about 6 s)
- `voice.joined`, `voice.left` (`{ channelId, roomId, userId }`)
- `voice.moved`, `share.stopped` (`{ channelId, roomId, by }`, to the moderated person only)
- `account.updated` (`{ siteAdmin }`, to the user's own sockets)
- `dock.updated` (to the user's own sockets)
- `user.updated`, `presence.online`, `presence.offline` (to the user and
  everyone who shares a channel with them)

The first start with an empty database creates a channel "My channel" with a
"Lounge" room and prints a one-time invite for it to the log; whoever joins
with it becomes the channel's owner. (In general, whoever joins a channel that
has no members becomes its owner; only the seeded channel can be in that state.)

### Payload details (as implemented in teamspoken-api)

These fill in details the table above leaves open.

- Objects:
  - `User`: `{ id, nickname, color, createdAt }` (`color` is `#rrggbb`, times
    are ISO 8601 strings).
  - `Channel`: `{ id, name, initials, customInitials, color, iconUrl,
    invitePolicy, slowModeSeconds, createdAt }`. `iconUrl` is null without an
    icon; it changes with each upload. With slow mode on, a member below Manager
    who writes again in a room too soon gets `429 slow_mode` with `retryAfter`
    (seconds) beside `code` and `message`.
    `initials` is always set: 1 to 3 letters or digits, upper-cased, derived
    from the first two words of the name ("Game night" → "GN") unless set
    explicitly (`customInitials: true`). No emoji or symbols.
  - `MyChannel`: `Channel & { role }`, role `owner`, `admin` or `member`.
  - `Member`: `User & { role, joinedAt, voiceMuted, timedOutUntil, online }` (`timedOutUntil` is null unless a time-out is running).
  - `Room`: `{ id, channelId, name, position, chatEnabled, voiceEnabled, createdAt, voice: [userId] }`.
  - `Message`: `{ id, roomId, authorId, body, createdAt, editedAt, file }`
    (`editedAt` is `null` until edited; `file` is `null` or a `FileInfo`).
  - `FileInfo`: `{ id, kind, mime, size, width, height, durationMs }` (`kind` is
    `image` or `audio`; width and height for images, durationMs for audio).
  - `Invite`: `{ code, channelId, createdBy, maxUses, uses, expiresAt, createdAt, url }`
    (`createdBy` is `null` for the seeded owner invite).
- Responses:
  - `GET /api/health` → `{ ok: true }`.
  - `GET /api/invites/:code` → `{ valid: true, channel: { id, name, initials, color, iconUrl } }`
    or `{ valid: false, channel: null }` (expired, used up, revoked or unknown).
  - `POST /api/auth/sign-up` → `201 { user }`; `409 email_taken`; at most 5 per address an hour, and `SIGN_UPS_PER_DAY`
    new accounts (invites included) in any 24 hours, past which
    `429 sign_ups_full`; `SIGN_UPS_PER_DAY=0` closes it (`403 sign_up_closed`).
  - `POST /api/auth/join` → `201 { user, channel: MyChannel }`.
  - `POST /api/invites/:code/accept` → `201 { channel: MyChannel }` when
    joined; `200 { channel }` if already a member (no use is consumed);
    `400 invalid_invite` otherwise.
  - Passwords are 8 to 128 characters, kept as typed (not trimmed). Emails
    are trimmed, at most 254 characters, unique ignoring case
    (`409 email_taken`).
  - `POST /api/auth/login` → `{ user }`; `400 invalid_credentials` for an
    unknown email, an account with no password and a wrong password alike
    (each takes the same time); `429 account_locked` for 15 minutes after ten
    wrong passwords in a row for that account.
  - `POST /api/auth/forgot-password` → always `{ ok: true }`; at most one
    email per account a minute.
  - `POST /api/auth/reset-password` → `{ user }`; also confirms the email.
  - `POST /api/auth/verify-email` → `{ ok: true }`; `400 invalid_link` when
    unknown, expired, used, or for an address the account has since left.
  - `PUT /api/me/email` → `{ account }`; `currentPassword` is required once
    the account has a password (`400 wrong_password`). A new email starts
    unconfirmed.
  - `POST /api/me/email/verify` → `{ sent }` (`false` within a minute of the
    last one, or when already confirmed); `400 no_email`.
  - `PUT /api/me/password` → `{ ok: true }`; `currentPassword` is required
    once the account has one (`400 wrong_password`).
  - Reset and confirmation emails are sent in the background through Resend
    (`RESEND_API_KEY`); without the key they are written to the log.
  - `POST /api/auth/sign-in` → `{ user }`; `400 invalid_link` when the link is
    unknown, expired or already used (one answer for all three).
  - `POST /api/auth/logout` → `{ ok: true }`.
  - `PATCH /api/me` → `{ user }`; nickname 2 to 32 characters, trimmed,
    not unique (two people may share one); `color` any `#rrggbb`.
  - `PUT /api/me/channels/order` → `{ channels: [MyChannel] }`; `channelIds`
    must list each of my channels exactly once (`400 validation_error`
    otherwise). Channels I join or create later go to the end.
  - `GET /api/channels` → `{ channels: [MyChannel] }`, in dock order.
  - `POST /api/channels` → `201 { channel: MyChannel }`; name 1 to 50
    characters, trimmed; `color` defaults to a random avatar colour. The
    channel starts with one room, "Lounge".
  - `PATCH /api/channels/:id` → `{ channel: MyChannel }`; `initials: null`
    goes back to derived initials.
  - `DELETE /api/channels/:id` → `{ ok: true }`.
  - `GET /api/channels/:id/members` → `{ members: [Member] }`, by join time.
  - `PATCH /api/channels/:id/members/:userId` → `{ member }`. Changing your own
    role is `400 invalid_role_change`. `role: "owner"` makes the target the
    owner and the previous owner an admin.
  - `DELETE /api/channels/:id/members/:userId` → `{ ok: true }`. The owner
    leaving is `409 owner_cannot_leave`; an admin kicking an admin or the owner
    is `403`.
  - `GET /api/channels/:id/invites` → `{ invites: [Invite] }`, newest first,
    usable ones only.
  - `POST /api/channels/:id/invites` → `201 { code, url }`; `maxUses` 1 to 100
    (default 1), `expiresInHours` 1 to 720 (default 168). `url` is
    `PUBLIC_URL/invite/<code>`.
  - `DELETE /api/channels/:id/invites/:code` → `{ ok: true }`.
  - `GET /api/channels/:id/rooms` → `{ rooms: [Room] }`, ordered by `position`.
  - `POST /api/channels/:id/rooms` → `201 { room }`; name 1 to 50 characters,
    trimmed; added last.
  - `PATCH /api/rooms/:id` → `{ room }`. `position` moves the room to that
    index in its channel (clamped to the end) and renumbers the others 0..n-1.
  - `DELETE /api/rooms/:id` → `{ ok: true }`.
  - `GET /api/rooms/:id/messages` → `{ messages: [Message], hasMore }`,
    newest first; pass the last (oldest) message id as `before` for the next
    page. `limit` 1 to 100, default 50. Readable even when chat is off.
  - `POST /api/rooms/:id/messages` → `201 { message }` (body is trimmed);
    `403 chat_disabled` for members when the room's chat is off.
  - `POST /api/rooms/:id/voice-token` → `{ token, url }`; LiveKit room
    `room_<roomId>`, identity = user id, name = nickname.
- Errors: `{ error: { code, message } }` with codes such as
  `validation_error` (400), `invalid_invite` (400), `invalid_role_change`
  (400), `invalid_json` (400), `unauthorized` (401), `invalid_signature`
  (401), `forbidden` (403), `chat_disabled` (403), `forbidden_origin` (403),
  `not_found` (404), `invalid_credentials` (400), `wrong_password` (400),
  `no_email` (400), `account_locked` (429),
  `email_taken` (409), `owner_cannot_leave` (409),
  `unsupported_media_type` (415), `rate_limited` (429), `internal_error` (500).
- Every `POST`, `PUT`, `PATCH` and `DELETE` must send `Content-Type:
  application/json`, even with no body (an empty body is accepted).
- WebSocket event `data`:
  - `channel.created`: `MyChannel`; `channel.updated`: `Channel`;
    `channel.deleted`: `{ id }`.
  - `member.joined` / `member.updated`: `{ channelId, member: Member }`
    (sent to the joiner too); `member.left`: `{ channelId, userId, kicked }`,
    sent to the remaining members and to the user who left or was kicked, who
    gets nothing more from that channel afterwards.
  - `room.created` / `room.updated`: `Room` (with `chatEnabled`); moving a
    room sends `room.updated` for every room whose position changed;
    `room.deleted`: `{ id, channelId }`.
  - `message.*`: the full `Message` (`message.deleted` carries `{ id, roomId }`).
    A `Message` carries `replyTo` (`{ id, authorId, body, fileKind }`, the
    first 160 characters of the answered message, or `null`), `mentions`
    (ids of the channel members its body names as `<@userId>`) and
    `reactions` (`[{ emoji, userIds }]`, in the order each emoji was first
    used). An edit, a reaction added or removed, and the deletion of the
    message a reply answers each send `message.updated`.
  - `dock.updated`: `{ channelIds }` in the new order.
  - `user.updated`: `User`; `presence.online` / `presence.offline`:
    `{ userId }`. Initial online state comes from the members list.
  - The socket only accepts upgrades whose `Origin` is the `PUBLIC_URL` origin.
- Voice: kicking or leaving removes the user from that channel's voice
  presence (`voice.left`) and asks LiveKit to disconnect them; deleting a room
  or channel ends its LiveKit calls (both best effort). LiveKit tokens cannot
  be revoked, so a kicked user's token stays valid until it expires (at most
  6 h); the webhook ignores people who are no longer members, so they do not
  show up in presence, but LiveKit itself would still let them in.

## Media settings (as built in teamspoken-web)

- **Screen share, two modes**, the sharer's choice, switchable while sharing:
  - *Smooth* (games, video): `contentHint: "motion"`, `maintain-framerate`, up
    to 1080p60 at 8 Mbit/s. When the line or the machine cannot keep up, the
    picture gets smaller, never choppy.
  - *Crisp* (code, text): `contentHint: "detail"`, `maintain-resolution`, up to
    1440p15 at 4 Mbit/s. Frames are dropped, never sharpness.
  - Both capture the same thing (up to 1440p at 60 frames a second), so a change
    of mode needs no new pick of the screen. A 720p fallback layer goes out
    while someone needs it (1.5 Mbit/s at 30 frames in Smooth, 0.8 Mbit/s at 15
    in Crisp), and each viewer gets the layer for the real pixels of the stream
    on their screen.
  - Codec: H.264 where the device encodes it in hardware, otherwise VP8. VP9
    and AV1 are left out on purpose: for a shared screen LiveKit pins them to
    one mode of the encoder, so Crisp could not be told apart from Smooth.
  - Tab or system audio in stereo at 128 kbit/s on Chrome and Edge (Firefox and
    Safari cannot capture it). Each viewer sets its volume for themselves.
- **Noise suppression:** DeepFilterNet3 as WebAssembly in an AudioWorklet
  (48 kHz), on by default, served from the app's own files. The browser's
  `noiseSuppression` covers the wait for the model and is switched off once it
  runs, so one denoiser works on the voice; `echoCancellation` and
  `autoGainControl` stay on. A device that cannot keep up in real time, or a
  load that fails, falls back to the browser's own suppression. The model adds
  71 ms to the voice's way out.
- **Push-to-talk**, and deafen closes the mic as well as the speakers.
- **Voice codec:** Opus with in-band FEC and RED (LiveKit defaults).

The numbers live in teamspoken-web: `src/features/voice/screenShare.ts` and
`src/features/voice/noiseFilter.ts`.

## Network and hosting

Setup, step by step: [DEPLOYMENT.md](DEPLOYMENT.md). Media goes over UDP, with
WebRTC over TCP 7881 as the first fallback and LiveKit's TURN on port 443 as
the last: over UDP 443, then over TLS on TCP 443 for networks that only let
web traffic out.

- One EU VPS (Hetzner CX23 or similar, about €6 a month, 20 TB traffic).
- Ports: 80 and 443 TCP (HTTPS and TURN/TLS), 443 UDP (TURN/UDP),
  7881 TCP (WebRTC over TCP), 50000 to 60000 UDP (WebRTC).
- TURN/TLS shares TCP 443 with the website: Caddy, built with the layer4
  module, reads the name each connection asks for and hands the TURN name's
  connections to LiveKit with TLS taken off (`external_tls`). TURN has its own
  hostname and a certificate Caddy issues like the others. HTTP/3 is off,
  because UDP 443 is TURN's.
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
| LiveKit server | v1.14 | Docker Hub tags | open source SFU, built-in TURN, simulcast, SVC, AV1 |
| React | 19.x | npm | required by Liquid Glass |
| Vite | 8.x | npm | `@vitejs/plugin-react` 6 requires Vite 8 |
| Tailwind CSS | 4.x | npm | required by Liquid Glass |
| Liquid Glass UI | 3.2 | liquidglass.onemorethink.dev, GitHub LICENSE | MIT. Dependencies `@ui-sdk/*` (Apache-2.0, beta) and `three` (MIT). Install with `npx shadcn@4.24.1 add`, files copied verbatim |
| livekit-client | 2.x | npm | browser WebRTC client |

## Security

- Open sign-up is limited per address (5 an hour) and per server
  (`SIGN_UPS_PER_DAY`, 50 by default, 0 to close it). A new account can only
  create a channel (and so upload files or start calls of its own) once its
  email is confirmed. Invites belong to one channel and can expire, have a use
  limit and be revoked.
- Channel data (rooms, messages, members, voice tokens, events) is only served
  to that channel's members; others get 404.
- Safety without ID checks. There is no public channel list and no direct
  messages, so strangers cannot find or isolate anyone. Anyone can report a
  message or a person; only site admins see reports, and the only message text
  they see is the reported message (copied into the report, so deleting it
  does not hide it). `REPORTS_TO_HOLD` (3) different established people
  reporting an account within a day, or one child safety or underage report
  from an established account with no such report of its own dismissed, put it on hold: `users.held_at` is set, and the account
  can read and listen but not write, send files or speak (`403 on_hold`; voice
  tokens and live calls lose publishing) until an admin dismisses the reports
  or bans it. Site admins are never put on hold automatically. Accounts younger
  than `NEW_ACCOUNT_HOURS` (24) send at most 10 messages a minute
  (`429 new_account_slow_down`) and 5 files a day (`429 new_account_daily_limit`),
  and their reports do not count toward a hold. A ban removes the account and
  keeps its email out (`403 email_not_allowed`).
- Session tokens are 256-bit random values; only SHA-256 hashes are stored.
- Cookies are httpOnly, Secure and SameSite=Lax; state-changing requests
  require `Content-Type: application/json`, which blocks simple-form CSRF.
- LiveKit tokens are short-lived and scoped to one room.
- Rate limits on join, login, reset, email, sign-in, password and message
  endpoints (10 per 10 minutes per address on the auth ones), plus a 15-minute lock on an
  account after ten wrong passwords in a row, whatever addresses they come from.
- Passwords are hashed with scrypt (N = 2^15, r = 8, p = 1, 16-byte salt).
  Changing one ends every other session of the account.
- Reset and confirmation links are 256-bit, stored as hashes, one-time and
  spent by a POST from the page (a mail scanner or link preview only GETs).
  "Forgot password" answers the same for every email. A reset ends every
  session of the account. Changing the email needs the password, so a
  browser left signed in cannot redirect resets.
- The last way back in, for an account from before emails or while email is
  not set up, is a one-time sign-in link that only someone with the server's
  shell can make (`pnpm sign-in-link <nickname or email>`): 256-bit, stored as a hash,
  valid once and for 15 minutes.
- An email address is the only personal data collected; no phone numbers or IDs.
- Optional later: LiveKit end-to-end encryption with a shared group key.
