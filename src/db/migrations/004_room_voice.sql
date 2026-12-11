-- Chat-only rooms: a room with voice_enabled = 0 has its chat and no call.
-- Every room so far had both, so they keep voice.
ALTER TABLE rooms ADD COLUMN voice_enabled INTEGER NOT NULL DEFAULT 1 CHECK (voice_enabled IN (0, 1));
