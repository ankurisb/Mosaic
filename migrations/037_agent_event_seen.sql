-- Event triggers in 'new_items' mode remember which records (by key) they have already seen, so a new record
-- (e.g. a new emergency work order in Maximo) fires the agent once. JSON array of keys; NULL = no baseline yet.
ALTER TABLE agents ADD COLUMN last_event_seen TEXT;
