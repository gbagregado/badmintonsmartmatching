-- Badminton Smart Matching — Supabase schema (tables, indexes, realtime)
--
-- Run in the Supabase SQL Editor, then run 002_security.sql.
-- Safe to re-run on an existing database: every statement is idempotent
-- (CREATE ... IF NOT EXISTS / ADD COLUMN IF NOT EXISTS), so it also adds
-- anything an older database is missing.
--
-- Tables used only by the player app / request flow (join_requests,
-- player_devices, match_requests, match_request_invites, player_exclusions,
-- player_rating_history) were reconstructed from the app code. If your live
-- database already has them, compare column types — notably device_id
-- (text here) — before relying on this file to rebuild from scratch.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ═══ Players ═══
CREATE TABLE IF NOT EXISTS players (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  rating INTEGER NOT NULL DEFAULT 1200,
  initial_rating INTEGER NOT NULL DEFAULT 1200,
  skill_level TEXT NOT NULL DEFAULT 'C'
    CHECK (skill_level IN ('A+','A','B+','B','C+','C','D+','D','E+','E','F+','F','G')),
  matches_played INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  losses INTEGER NOT NULL DEFAULT 0,
  total_points_scored INTEGER NOT NULL DEFAULT 0,
  total_points_lost INTEGER NOT NULL DEFAULT 0,
  streak INTEGER NOT NULL DEFAULT 0,
  last_match_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- Amount owed for shuttles (kept in sync by the QM app; shown in the player app)
ALTER TABLE players ADD COLUMN IF NOT EXISTS balance NUMERIC(10,2) NOT NULL DEFAULT 0;

-- ═══ Courts ═══
CREATE TABLE IF NOT EXISTS courts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'available'
    CHECK (status IN ('available', 'in-use')),
  current_match_id UUID
);

-- ═══ Queue ═══
CREATE TABLE IF NOT EXISTS queue (
  id SERIAL PRIMARY KEY,
  player_id UUID NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  queued_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  games_played_today INTEGER NOT NULL DEFAULT 0,
  UNIQUE(player_id)
);

-- ═══ Matches (active + history) ═══
CREATE TABLE IF NOT EXISTS matches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  court_id TEXT REFERENCES courts(id) ON DELETE SET NULL,
  team_a UUID[] NOT NULL,
  team_b UUID[] NOT NULL,
  score_a INTEGER NOT NULL DEFAULT 0,
  score_b INTEGER NOT NULL DEFAULT 0,
  winner TEXT CHECK (winner IN ('A', 'B')),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ended_at TIMESTAMPTZ
);
-- Older databases created court_id without ON DELETE, which blocks removing a
-- court that has match history. Recreate the FK with ON DELETE SET NULL.
ALTER TABLE matches DROP CONSTRAINT IF EXISTS matches_court_id_fkey;
ALTER TABLE matches ADD CONSTRAINT matches_court_id_fkey
  FOREIGN KEY (court_id) REFERENCES courts(id) ON DELETE SET NULL;

-- ═══ Settings ═══
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL
);

-- Some live databases have a settings table without a unique key on "key",
-- which breaks ON CONFLICT (below, and in the app's saves). Add one if
-- missing, first removing duplicate keys (one row per key is kept).
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_index i
    JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
    WHERE i.indrelid = 'public.settings'::regclass
      AND i.indisunique AND i.indnkeyatts = 1 AND a.attname = 'key'
  ) THEN
    DELETE FROM public.settings a
      USING public.settings b
      WHERE a.key = b.key AND a.ctid < b.ctid;
    ALTER TABLE public.settings ADD CONSTRAINT settings_key_unique UNIQUE (key);
  END IF;
END $$;

INSERT INTO settings (key, value) VALUES
  ('courtCount', '4'),
  ('gameMode', '"doubles"'),
  ('defaultRating', '1200'),
  ('challengeFactor', '0.15'),
  ('maxPointsPerSet', '21'),
  ('shuttleCost', '5')
ON CONFLICT (key) DO NOTHING;

-- ═══ Payments (shuttle charges + payments received) ═══
CREATE TABLE IF NOT EXISTS payments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  player_id UUID NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  match_id UUID,
  amount NUMERIC(10,2) NOT NULL CHECK (amount >= 0),
  type TEXT NOT NULL CHECK (type IN ('charge', 'payment')),
  note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ═══ Rating history (one row per player per finished match) ═══
CREATE TABLE IF NOT EXISTS player_rating_history (
  id BIGSERIAL PRIMARY KEY,
  player_id UUID NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  rating INTEGER NOT NULL,
  match_id UUID,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ═══ Player app: device ↔ player link ═══
CREATE TABLE IF NOT EXISTS player_devices (
  device_id TEXT PRIMARY KEY,
  player_id UUID NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ═══ Player app: registration / join-queue / leave-queue requests ═══
CREATE TABLE IF NOT EXISTS join_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  device_id TEXT NOT NULL,
  player_id UUID REFERENCES players(id) ON DELETE SET NULL,
  display_name TEXT NOT NULL,
  skill_level TEXT,
  contact TEXT,
  gender TEXT,
  weight_kg NUMERIC,
  type TEXT NOT NULL DEFAULT 'registration'
    CHECK (type IN ('registration', 'queue_join', 'queue_leave')),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'rejected')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ═══ Player app: "request a set" (4 players ask to play together) ═══
CREATE TABLE IF NOT EXISTS match_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  requester_id UUID NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  requester_device_id TEXT,
  team_a UUID[] NOT NULL,
  team_b UUID[] NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending_accepts'
    CHECK (status IN ('pending_accepts', 'ready', 'approved', 'rejected')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS match_request_invites (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id UUID NOT NULL REFERENCES match_requests(id) ON DELETE CASCADE,
  player_id UUID NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  device_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'accepted', 'declined')),
  responded_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ═══ Player app: "prefer not to play with" ═══
CREATE TABLE IF NOT EXISTS player_exclusions (
  player_id UUID NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  excluded_player_id UUID NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (player_id, excluded_player_id)
);

-- ═══ Indexes ═══
CREATE INDEX IF NOT EXISTS idx_queue_position ON queue(position);
CREATE INDEX IF NOT EXISTS idx_matches_active ON matches(is_active) WHERE is_active = TRUE;
CREATE INDEX IF NOT EXISTS idx_matches_ended ON matches(ended_at DESC) WHERE is_active = FALSE;
CREATE INDEX IF NOT EXISTS idx_players_rating ON players(rating DESC);
CREATE INDEX IF NOT EXISTS idx_payments_player ON payments(player_id);
CREATE INDEX IF NOT EXISTS idx_rating_history_player ON player_rating_history(player_id, recorded_at);
CREATE INDEX IF NOT EXISTS idx_join_requests_device ON join_requests(device_id);
CREATE INDEX IF NOT EXISTS idx_join_requests_pending ON join_requests(type, created_at) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_invites_player ON match_request_invites(player_id) WHERE status = 'pending';

-- ═══ Realtime ═══
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['players','courts','queue','matches',
                           'join_requests','match_requests','match_request_invites'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = t
    ) THEN
      EXECUTE format('ALTER PUBLICATION supabase_realtime ADD TABLE public.%I', t);
    END IF;
  END LOOP;
END $$;

-- Row Level Security and policies: see 002_security.sql
