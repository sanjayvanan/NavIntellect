-- My fleet: the ships a user follows as their own (sidebar → My fleet). One row per user and ship,
-- so it stays tiny (the API caps it at 200 ships per user). No foreign key to vessels: a ship may be
-- added before it is first heard, and stays listed after its details are pruned (`name` is the
-- name it had when added or last seen in the list).
CREATE TABLE fleet_vessels (
  user_id   uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  mmsi      integer NOT NULL CHECK (mmsi > 0 AND mmsi <= 999999999),
  label     text CHECK (char_length(label) <= 60),
  notes     text CHECK (char_length(notes) <= 500),
  name      text,
  added_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, mmsi)
);
CREATE INDEX fleet_vessels_mmsi ON fleet_vessels (mmsi);
