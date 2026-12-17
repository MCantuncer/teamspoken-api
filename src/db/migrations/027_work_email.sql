-- Work email.
--
-- The work profile gains an email that Work channels show on member cards. It starts as the
-- sign-in email; another address is kept only once a code sent to it has been typed back
-- (`work_email` holds confirmed addresses only). A code waits in `work_email_codes`: one per
-- person, hashed, for 15 minutes and 5 tries.

ALTER TABLE users ADD COLUMN work_email TEXT;

CREATE TABLE work_email_codes (
  user_id TEXT PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  tries INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;
