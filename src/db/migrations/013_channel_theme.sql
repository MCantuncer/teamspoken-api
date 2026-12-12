-- A channel's own theme: the name of one of the app's themes ("glacier"), which every member sees
-- while in the channel, or NULL: each person keeps the theme they picked.

ALTER TABLE channels ADD COLUMN theme TEXT;
