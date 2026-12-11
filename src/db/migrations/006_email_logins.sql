-- Logins: an account is logged in to from any device with its email and
-- password; the nickname is only the name people see and can change freely.
-- Accounts made before this have neither (NULL) until their owner adds them in
-- Settings; until then a sign-in link is their way back in.
-- Only an scrypt hash of the password is stored. Failed logins are counted per
-- account, so guessing one friend's password from many addresses still stops.

ALTER TABLE users ADD COLUMN email TEXT;
-- lower-cased email, enforces case-insensitive uniqueness
ALTER TABLE users ADD COLUMN email_key TEXT;
-- when the owner opened the confirmation link sent to `email`; NULL until then
ALTER TABLE users ADD COLUMN email_verified_at INTEGER;
ALTER TABLE users ADD COLUMN password_hash TEXT;
ALTER TABLE users ADD COLUMN failed_logins INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN locked_until INTEGER;

CREATE UNIQUE INDEX users_email_key ON users (email_key) WHERE email_key IS NOT NULL;

-- "Forgot password" links sent by email: one-time, short-lived, hash only.
CREATE TABLE password_resets (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;

CREATE INDEX password_resets_user_id ON password_resets (user_id);

-- "Confirm your email" links. Each names the address it was sent to, so a link
-- for an address the account has since changed from confirms nothing.
CREATE TABLE email_verifications (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  email_key TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;

CREATE INDEX email_verifications_user_id ON email_verifications (user_id);
