-- Work profiles.
--
-- Work channels show a person's real name, and their role and time zone when they give them,
-- instead of their nickname. They fill it in once, on their first Work join (or when they make
-- a Work channel), and every Work channel uses it. Friends channels never see it. The profile
-- belongs to the account, so it lives on `users`; a NULL first name means none yet.

ALTER TABLE users ADD COLUMN work_first_name TEXT;
ALTER TABLE users ADD COLUMN work_last_name TEXT;
ALTER TABLE users ADD COLUMN work_role TEXT;
ALTER TABLE users ADD COLUMN work_time_zone TEXT;
