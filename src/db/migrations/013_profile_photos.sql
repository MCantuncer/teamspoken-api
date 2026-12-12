-- Profile photos, and a reroll for the portrait tile.
--
-- `avatar_key` is the photo's object in file storage (NULL: the person shows their portrait tile).
-- Each upload gets a fresh key, so the photo's address changes with it and browsers may keep it.
-- `avatar_seed` picks the portrait tile's light: 0 is the one drawn from the account's id, any
-- other number a reroll the person chose with "Shuffle".

ALTER TABLE users ADD COLUMN avatar_key TEXT;
ALTER TABLE users ADD COLUMN avatar_mime TEXT;
ALTER TABLE users ADD COLUMN avatar_seed INTEGER NOT NULL DEFAULT 0
  CHECK (avatar_seed BETWEEN 0 AND 2147483647);
