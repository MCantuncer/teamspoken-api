-- One-time meeting rooms.
--
-- A meeting gets a room of its own 30 minutes before it starts: a voice room in its channel that
-- only the meeting's owner and invited people may enter. Everyone else in the channel sees it,
-- and who is in it, but not its chat. The room closes after the end time once nobody is in its
-- call; a closed room stays in the database (its chat belongs to the meeting) but leaves the
-- channel's list. Cancelling the meeting deletes its room.

ALTER TABLE rooms ADD COLUMN meeting_id TEXT REFERENCES meetings (id) ON DELETE CASCADE;
ALTER TABLE rooms ADD COLUMN closed_at INTEGER;

CREATE UNIQUE INDEX rooms_meeting ON rooms (meeting_id) WHERE meeting_id IS NOT NULL;
