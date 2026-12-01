-- Simulated ships (Admin dashboard → Simulator): the ingestor turns each row into AIS reports and
-- sends them through the same pipeline as real ships, so the map, zone alerts and AI watch can be
-- tested end to end. Simulated MMSIs start with 999 (no country uses that prefix).
CREATE TABLE simulations (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id         uuid NOT NULL,                  -- one scenario: the main ship and its escorts / partner
  role             text NOT NULL DEFAULT 'main' CHECK (role IN ('main', 'escort', 'partner')),
  mmsi             integer NOT NULL UNIQUE CHECK (mmsi BETWEEN 999000000 AND 999999999),
  name             text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 20),
  ship_type        smallint NOT NULL,
  from_lat         float8 NOT NULL CHECK (from_lat BETWEEN -85 AND 85),
  from_lon         float8 NOT NULL CHECK (from_lon BETWEEN -180 AND 180),
  to_lat           float8 NOT NULL CHECK (to_lat BETWEEN -85 AND 85),
  to_lon           float8 NOT NULL CHECK (to_lon BETWEEN -180 AND 180),
  speed_kn         real NOT NULL CHECK (speed_kn > 0 AND speed_kn <= 60),
  interval_s       smallint NOT NULL CHECK (interval_s BETWEEN 2 AND 120),
  scenario         text NOT NULL DEFAULT 'none' CHECK (scenario IN ('none', 'stop', 'dark', 'spoof', 'meet')),
  -- What happens on the way: 'stop' | 'dark' | 'spoof' after event_at_min minutes of sailing, for event_min minutes.
  event_kind       text NOT NULL DEFAULT 'none' CHECK (event_kind IN ('none', 'stop', 'dark', 'spoof')),
  event_at_min     real NOT NULL DEFAULT 0,
  event_min        real NOT NULL DEFAULT 0,
  started_at       timestamptz NOT NULL DEFAULT now(),
  finished_at      timestamptz,
  stopped_at       timestamptz,
  created_by       uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX simulations_active ON simulations (started_at) WHERE finished_at IS NULL AND stopped_at IS NULL;
CREATE INDEX simulations_group ON simulations (group_id);
