-- Badminton Smart Matching — Supabase schema (tables, indexes, realtime)
--
-- Run in the Supabase SQL Editor, then run 002_security.sql.
-- Safe to re-run: every statement is idempotent.
--
-- MULTI-CLUB: every club has its own players, courts, queue, matches,
-- settings and payments. Rows carry club_id; queue masters are linked to
-- clubs in club_qms. Clubs and their queue masters are created by the
-- administrator (see the end of 002_security.sql).
--
-- UPGRADING from the single-club version: run 000_upgrade_clear_data.sql
-- first. Adding the required club_id column fails on tables that still hold
-- rows, so this file stops instead of leaving rows without a club.
--
-- SHARED PROJECT: this Supabase project also hosts another application
-- (tenants, reservations, payroll, a multi-tenant "settings" table, ...).
-- The badminton app therefore uses its own badminton_settings and
-- badminton_payments tables, and nothing here touches the other app's tables.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ═══ Clubs ═══
CREATE TABLE IF NOT EXISTS clubs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  -- What players type (or the QR carries): 4–12 capital letters / digits
  code TEXT NOT NULL UNIQUE CHECK (code ~ '^[A-Z0-9]{4,12}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Queue masters of each club (a QM may run several clubs, a club may have several QMs)
CREATE TABLE IF NOT EXISTS club_qms (
  club_id UUID NOT NULL REFERENCES clubs(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (club_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_club_qms_user ON club_qms(user_id);

-- ═══ Players (one row per player per club) ═══
CREATE TABLE IF NOT EXISTS players (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  club_id UUID NOT NULL REFERENCES clubs(id) ON DELETE CASCADE,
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

-- ═══ Courts (ids like "court-1" repeat across clubs) ═══
CREATE TABLE IF NOT EXISTS courts (
  club_id UUID NOT NULL REFERENCES clubs(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'available'
    CHECK (status IN ('available', 'in-use')),
  current_match_id UUID,
  PRIMARY KEY (club_id, id)
);

-- ═══ Queue ═══
CREATE TABLE IF NOT EXISTS queue (
  id SERIAL PRIMARY KEY,
  club_id UUID NOT NULL REFERENCES clubs(id) ON DELETE CASCADE,
  player_id UUID NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  queued_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  games_played_today INTEGER NOT NULL DEFAULT 0,
  UNIQUE(player_id)
);

-- ═══ Matches (active + history) ═══
-- court_id is the court's id within the club (no foreign key: court ids are
-- only unique per club, and history must survive removing a court).
CREATE TABLE IF NOT EXISTS matches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  club_id UUID NOT NULL REFERENCES clubs(id) ON DELETE CASCADE,
  court_id TEXT,
  team_a UUID[] NOT NULL,
  team_b UUID[] NOT NULL,
  score_a INTEGER NOT NULL DEFAULT 0,
  score_b INTEGER NOT NULL DEFAULT 0,
  winner TEXT CHECK (winner IN ('A', 'B')),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ended_at TIMESTAMPTZ
);

-- ═══ Settings (one row per club per key) ═══
-- Not named "settings": that table belongs to the other app in this project.
-- Missing keys fall back to the app's defaults.
CREATE TABLE IF NOT EXISTS badminton_settings (
  club_id UUID NOT NULL REFERENCES clubs(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  value JSONB NOT NULL,
  PRIMARY KEY (club_id, key)
);

-- ═══ Payments (shuttle charges + payments received) ═══
CREATE TABLE IF NOT EXISTS badminton_payments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  club_id UUID NOT NULL REFERENCES clubs(id) ON DELETE CASCADE,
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

-- ═══ Player app: device ↔ player link (one per club the phone joined) ═══
CREATE TABLE IF NOT EXISTS player_devices (
  club_id UUID NOT NULL REFERENCES clubs(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL,
  player_id UUID NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (club_id, device_id)
);

-- ═══ Player app: registration / join-queue / leave-queue requests ═══
CREATE TABLE IF NOT EXISTS join_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  club_id UUID NOT NULL REFERENCES clubs(id) ON DELETE CASCADE,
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
  club_id UUID NOT NULL REFERENCES clubs(id) ON DELETE CASCADE,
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

-- ═══ Upgrade tables created by the single-club version ═══
-- (no-ops on a new database). Needs empty tables: see 000_upgrade_clear_data.sql.
ALTER TABLE players            ADD COLUMN IF NOT EXISTS club_id UUID NOT NULL REFERENCES clubs(id) ON DELETE CASCADE;
ALTER TABLE courts             ADD COLUMN IF NOT EXISTS club_id UUID NOT NULL REFERENCES clubs(id) ON DELETE CASCADE;
ALTER TABLE queue              ADD COLUMN IF NOT EXISTS club_id UUID NOT NULL REFERENCES clubs(id) ON DELETE CASCADE;
ALTER TABLE matches            ADD COLUMN IF NOT EXISTS club_id UUID NOT NULL REFERENCES clubs(id) ON DELETE CASCADE;
ALTER TABLE badminton_settings ADD COLUMN IF NOT EXISTS club_id UUID NOT NULL REFERENCES clubs(id) ON DELETE CASCADE;
ALTER TABLE badminton_payments ADD COLUMN IF NOT EXISTS club_id UUID NOT NULL REFERENCES clubs(id) ON DELETE CASCADE;
ALTER TABLE player_devices     ADD COLUMN IF NOT EXISTS club_id UUID NOT NULL REFERENCES clubs(id) ON DELETE CASCADE;
ALTER TABLE join_requests      ADD COLUMN IF NOT EXISTS club_id UUID NOT NULL REFERENCES clubs(id) ON DELETE CASCADE;
ALTER TABLE match_requests     ADD COLUMN IF NOT EXISTS club_id UUID NOT NULL REFERENCES clubs(id) ON DELETE CASCADE;

-- The old matches → courts(id) foreign key can't stay once court ids repeat per club
ALTER TABLE matches DROP CONSTRAINT IF EXISTS matches_court_id_fkey;

-- Primary keys that now include the club
DO $$
DECLARE
  t TEXT; want TEXT[]; have TEXT[]; pk TEXT;
BEGIN
  FOR t, want IN VALUES
    ('courts',             ARRAY['club_id','id']),
    ('badminton_settings', ARRAY['club_id','key']),
    ('player_devices',     ARRAY['club_id','device_id'])
  LOOP
    SELECT c.conname, array_agg(a.attname::text ORDER BY k.ord)
      INTO pk, have
      FROM pg_constraint c
      CROSS JOIN LATERAL unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
     WHERE c.conrelid = format('public.%I', t)::regclass AND c.contype = 'p'
     GROUP BY c.conname;
    IF have IS DISTINCT FROM want THEN
      IF pk IS NOT NULL THEN
        EXECUTE format('ALTER TABLE public.%I DROP CONSTRAINT %I', t, pk);
      END IF;
      EXECUTE format('ALTER TABLE public.%I ADD PRIMARY KEY (%s)', t, array_to_string(want, ', '));
    END IF;
  END LOOP;
END $$;

-- ═══ Indexes ═══
DROP INDEX IF EXISTS idx_queue_position;
DROP INDEX IF EXISTS idx_matches_active;
DROP INDEX IF EXISTS idx_matches_ended;
DROP INDEX IF EXISTS idx_players_rating;
CREATE INDEX IF NOT EXISTS idx_players_club ON players(club_id, rating DESC);
CREATE INDEX IF NOT EXISTS idx_queue_club_position ON queue(club_id, position);
CREATE INDEX IF NOT EXISTS idx_matches_club_active ON matches(club_id) WHERE is_active = TRUE;
CREATE INDEX IF NOT EXISTS idx_matches_club_ended ON matches(club_id, ended_at DESC) WHERE is_active = FALSE;
CREATE INDEX IF NOT EXISTS idx_badminton_payments_club ON badminton_payments(club_id, created_at);
CREATE INDEX IF NOT EXISTS idx_badminton_payments_player ON badminton_payments(player_id);
CREATE INDEX IF NOT EXISTS idx_rating_history_player ON player_rating_history(player_id, recorded_at);
CREATE INDEX IF NOT EXISTS idx_player_devices_player ON player_devices(player_id);
CREATE INDEX IF NOT EXISTS idx_join_requests_device ON join_requests(device_id);
CREATE INDEX IF NOT EXISTS idx_join_requests_pending ON join_requests(club_id, type, created_at) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_match_requests_club ON match_requests(club_id, status);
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
