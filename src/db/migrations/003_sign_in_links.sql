-- One-time sign-in links: the way back into an account whose browser session is
-- gone (cleared cookies, a new device, a press of Sign out). There are no
-- passwords, so whoever runs the server makes a link for that person
-- (`pnpm sign-in-link <nickname>`). Only the token's hash is stored; a link
-- is deleted when it is used and is worthless once expired.

CREATE TABLE sign_in_links (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;

CREATE INDEX sign_in_links_user_id ON sign_in_links (user_id);
