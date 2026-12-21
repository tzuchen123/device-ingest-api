-- Client-generated id for idempotent writes. Optional, so M1 clients keep working.
ALTER TABLE events ADD COLUMN event_id TEXT;

-- Uniqueness is per device: two devices may generate the same id (e.g. a counter).
-- Partial index: rows without an event_id are not deduplicated.
CREATE UNIQUE INDEX events_device_event_id ON events (device_id, event_id) WHERE event_id IS NOT NULL;
