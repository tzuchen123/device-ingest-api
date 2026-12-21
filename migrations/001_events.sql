CREATE TABLE events (
  id          BIGSERIAL    PRIMARY KEY,
  device_id   TEXT         NOT NULL,
  type        TEXT         NOT NULL,
  ts          TIMESTAMPTZ  NOT NULL,   -- when it happened on the device
  payload     JSONB        NOT NULL DEFAULT '{}'::jsonb,
  received_at TIMESTAMPTZ  NOT NULL DEFAULT now()
);

-- "latest events for one device" is the only read path: newest first, id breaks ties
CREATE INDEX events_device_ts ON events (device_id, ts DESC, id DESC);
