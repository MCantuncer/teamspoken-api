-- Answers to meeting invites: Going, Maybe or Declined (NULL: not answered yet).
--
-- Everyone in the channel sees each invited person's answer. A decline may carry a reason that
-- only the meeting's owner reads. Moving a meeting to another time clears the answers, since they
-- were given for the old time.

ALTER TABLE meeting_invites ADD COLUMN answer TEXT CHECK (answer IN ('going', 'maybe', 'declined'));
ALTER TABLE meeting_invites ADD COLUMN answered_at INTEGER;
ALTER TABLE meeting_invites ADD COLUMN decline_reason TEXT;
