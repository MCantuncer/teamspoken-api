-- Tasks meet chat and meetings.
--
-- An item made from a message keeps it (`source_message_id`) and its room (`source_room_id`), so
-- the message shows the item's live status and the item links back. An item made in a meeting's
-- room, or put on a meeting, names the meeting (`meeting_id`): its tasks show on the meeting.

ALTER TABLE task_items ADD COLUMN source_message_id TEXT REFERENCES messages (id) ON DELETE SET NULL;
ALTER TABLE task_items ADD COLUMN source_room_id TEXT REFERENCES rooms (id) ON DELETE SET NULL;
ALTER TABLE task_items ADD COLUMN meeting_id TEXT REFERENCES meetings (id) ON DELETE SET NULL;

CREATE INDEX task_items_source_room ON task_items (source_room_id) WHERE source_room_id IS NOT NULL;
CREATE INDEX task_items_meeting ON task_items (meeting_id) WHERE meeting_id IS NOT NULL;
CREATE INDEX task_items_due ON task_items (assignee_id, due_on) WHERE due_on IS NOT NULL;
