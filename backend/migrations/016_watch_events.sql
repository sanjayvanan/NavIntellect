-- AI watch (docs/AI_WATCH.md): unusual ship behaviour found without anyone drawing a zone first.
-- Rules in the ingestor decide what is flagged; Gemini only explains an event when a user asks.
-- Kept apart from `alerts`, which are pushed to every user and tied to zones.
CREATE TABLE watch_events (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  type          text NOT NULL CHECK (type IN ('position_jump', 'dark_gap', 'dark_jump', 'loiter_at_sea', 'rendezvous')),
  mmsi          integer NOT NULL,
  other_mmsi    integer,                       -- the second ship of a rendezvous (lower MMSI is always `mmsi`)
  score         smallint NOT NULL CHECK (score BETWEEN 0 AND 100),
  geom          geography(Point, 4326),
  facts         jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(facts) = 'object'),
  reasons       jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(reasons) = 'array'),  -- [{ fact, points }]: how the score was made
  started_at    timestamptz NOT NULL,           -- when the behaviour began (AIS time)
  detected_at   timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  ended_at      timestamptz,                    -- NULL while it is still going on
  verdict       text CHECK (verdict IN ('useful', 'false_alarm')),
  verdict_note  text CHECK (char_length(verdict_note) <= 500),
  verdict_by    uuid REFERENCES users (id) ON DELETE SET NULL,
  verdict_at    timestamptz
);
-- One ongoing event per (type, ship, other ship): it is updated, never repeated.
CREATE UNIQUE INDEX watch_events_ongoing ON watch_events (type, mmsi, COALESCE(other_mmsi, 0)) WHERE ended_at IS NULL;
CREATE INDEX watch_events_detected ON watch_events (detected_at DESC);
CREATE INDEX watch_events_unreviewed ON watch_events (score DESC, detected_at DESC) WHERE verdict IS NULL;
CREATE INDEX watch_events_mmsi ON watch_events (mmsi);
CREATE INDEX watch_events_key ON watch_events (type, mmsi, other_mmsi, ended_at DESC);
