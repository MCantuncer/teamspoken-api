-- Nicknames are only the name people see, so two people may share one. SQLite cannot drop a
-- column's UNIQUE, so the table is rebuilt; nickname_key stays, indexed, for looking people up.
CREATE TABLE users_new (
  id TEXT PRIMARY KEY,
  nickname TEXT NOT NULL,
  -- lower-cased (Unicode-aware) nickname, for finding people by name; not unique
  nickname_key TEXT NOT NULL,
  color TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  email TEXT,
  email_key TEXT,
  email_verified_at INTEGER,
  password_hash TEXT,
  failed_logins INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER,
  site_admin INTEGER NOT NULL DEFAULT 0 CHECK (site_admin IN (0, 1))
) STRICT;

INSERT INTO users_new (
  id, nickname, nickname_key, color, created_at, email, email_key, email_verified_at,
  password_hash, failed_logins, locked_until, site_admin
)
SELECT
  id, nickname, nickname_key, color, created_at, email, email_key, email_verified_at,
  password_hash, failed_logins, locked_until, site_admin
FROM users;

DROP TABLE users;
ALTER TABLE users_new RENAME TO users;

CREATE UNIQUE INDEX users_email_key ON users (email_key) WHERE email_key IS NOT NULL;
CREATE INDEX users_nickname_key ON users (nickname_key);
