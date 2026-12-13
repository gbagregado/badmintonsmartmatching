-- Badminton Smart Matching — schedules & sessions
--
-- Run after 001_schema.sql and 002_security.sql. Safe to re-run.
-- If you re-run 002_security.sql later, run this file (and 004) again too: it
-- tightens two of 002's policies (matches, payments) to check the session.
--
-- • schedule: a recurring queueing slot a club runs ("Monday Night,
--   7–10 PM, 4 courts, ₱100 entrance, ₱30 shuttle per game").
-- • session: one actual run of a schedule (or an ad-hoc one), from
--   "Start session" to "End session". Matches and payments made while it is
--   open are tagged with it, so every night can be reviewed on its own.
-- • session_players: who attended a session (entrance is charged once each).
--
-- Balances still carry over: a player's balance is all their charges minus
-- all their payments, across sessions.

-- ═══ Schedules ═══
CREATE TABLE IF NOT EXISTS schedules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  club_id UUID NOT NULL REFERENCES clubs(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 60),
  day_of_week SMALLINT CHECK (day_of_week BETWEEN 0 AND 6),  -- 0 = Sunday; NULL = any day
  start_time TIME,
  end_time TIME,
  court_count INTEGER NOT NULL DEFAULT 4 CHECK (court_count BETWEEN 1 AND 20),
  entrance_fee NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (entrance_fee >= 0),
  shuttle_cost NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (shuttle_cost >= 0),
  active BOOLEAN NOT NULL DEFAULT TRUE,  -- archived schedules keep their history
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_schedules_club ON schedules(club_id) WHERE active;

-- ═══ Sessions ═══
CREATE TABLE IF NOT EXISTS sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  club_id UUID NOT NULL REFERENCES clubs(id) ON DELETE CASCADE,
  schedule_id UUID REFERENCES schedules(id) ON DELETE SET NULL,
  name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  -- Fees and courts are copied from the schedule at start, so later schedule
  -- edits never change what a past session charged.
  court_count INTEGER NOT NULL CHECK (court_count BETWEEN 1 AND 20),
  entrance_fee NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (entrance_fee >= 0),
  shuttle_cost NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (shuttle_cost >= 0),
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ended_at TIMESTAMPTZ,
  started_by UUID DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE SET NULL,
  ended_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  notes TEXT,
  CHECK (ended_at IS NULL OR ended_at >= started_at)
);
-- At most one open session per club
CREATE UNIQUE INDEX IF NOT EXISTS uq_sessions_one_open ON sessions(club_id) WHERE ended_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_sessions_club_started ON sessions(club_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_schedule ON sessions(schedule_id, started_at DESC);

-- ═══ Attendance ═══
CREATE TABLE IF NOT EXISTS session_players (
  session_id UUID NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  player_id UUID NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (session_id, player_id)
);
CREATE INDEX IF NOT EXISTS idx_session_players_player ON session_players(player_id);

-- ═══ Tag matches and payments with their session ═══
ALTER TABLE matches ADD COLUMN IF NOT EXISTS session_id UUID REFERENCES sessions(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_matches_session ON matches(session_id);

ALTER TABLE badminton_payments ADD COLUMN IF NOT EXISTS session_id UUID REFERENCES sessions(id) ON DELETE SET NULL;
-- What a line is for: shuttle fee, entrance fee, money received, or other
ALTER TABLE badminton_payments ADD COLUMN IF NOT EXISTS category TEXT;
UPDATE badminton_payments SET category = CASE WHEN type = 'payment' THEN 'payment' ELSE 'shuttle' END
 WHERE category IS NULL;
ALTER TABLE badminton_payments ALTER COLUMN category SET DEFAULT 'shuttle';
ALTER TABLE badminton_payments ALTER COLUMN category SET NOT NULL;
ALTER TABLE badminton_payments DROP CONSTRAINT IF EXISTS badminton_payments_category_check;
ALTER TABLE badminton_payments ADD CONSTRAINT badminton_payments_category_check
  CHECK (category IN ('shuttle', 'entrance', 'payment', 'other'));
-- Which queue master recorded the line (for tracing mistakes)
ALTER TABLE badminton_payments ADD COLUMN IF NOT EXISTS recorded_by UUID DEFAULT auth.uid()
  REFERENCES auth.users(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_badminton_payments_session ON badminton_payments(session_id);

-- ═══ Session totals (respects the caller's row-level security) ═══
CREATE OR REPLACE VIEW session_summaries
WITH (security_invoker = true) AS
SELECT
  s.id, s.club_id, s.schedule_id, s.name, s.started_at, s.ended_at,
  s.court_count, s.entrance_fee, s.shuttle_cost,
  (SELECT count(*) FROM session_players sp WHERE sp.session_id = s.id)                         AS player_count,
  (SELECT count(*) FROM matches m WHERE m.session_id = s.id AND NOT m.is_active)               AS game_count,
  (SELECT coalesce(sum(p.amount), 0) FROM badminton_payments p
     WHERE p.session_id = s.id AND p.type = 'charge')                                          AS charged,
  (SELECT coalesce(sum(p.amount), 0) FROM badminton_payments p
     WHERE p.session_id = s.id AND p.type = 'charge' AND p.category = 'entrance')              AS entrance_charged,
  (SELECT coalesce(sum(p.amount), 0) FROM badminton_payments p
     WHERE p.session_id = s.id AND p.type = 'charge' AND p.category = 'shuttle')               AS shuttle_charged,
  (SELECT coalesce(sum(p.amount), 0) FROM badminton_payments p
     WHERE p.session_id = s.id AND p.type = 'payment')                                         AS collected
FROM sessions s;

-- ═══ Access ═══
ALTER TABLE schedules        ENABLE ROW LEVEL SECURITY;
ALTER TABLE sessions         ENABLE ROW LEVEL SECURITY;
ALTER TABLE session_players  ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "read schedules" ON schedules;
DROP POLICY IF EXISTS "club qm writes schedules" ON schedules;
DROP POLICY IF EXISTS "read sessions" ON sessions;
DROP POLICY IF EXISTS "club qm writes sessions" ON sessions;
DROP POLICY IF EXISTS "read session_players" ON session_players;
DROP POLICY IF EXISTS "club qm writes session_players" ON session_players;

-- Public read like the rest of the session data (the player app can show the session name)
CREATE POLICY "read schedules" ON schedules FOR SELECT TO anon, authenticated USING (true);
CREATE POLICY "club qm writes schedules" ON schedules FOR ALL TO authenticated
  USING (public.is_club_qm(club_id)) WITH CHECK (public.is_club_qm(club_id));

DROP POLICY IF EXISTS "club qm adds sessions" ON sessions;
DROP POLICY IF EXISTS "club qm updates sessions" ON sessions;
DROP POLICY IF EXISTS "club qm deletes open sessions" ON sessions;

CREATE POLICY "read sessions" ON sessions FOR SELECT TO anon, authenticated USING (true);
CREATE POLICY "club qm adds sessions" ON sessions FOR INSERT TO authenticated
  WITH CHECK (
    public.is_club_qm(club_id)
    AND (schedule_id IS NULL OR schedule_id IN (SELECT id FROM schedules WHERE club_id = sessions.club_id))
  );
CREATE POLICY "club qm updates sessions" ON sessions FOR UPDATE TO authenticated
  USING (public.is_club_qm(club_id))
  WITH CHECK (
    public.is_club_qm(club_id)
    AND (schedule_id IS NULL OR schedule_id IN (SELECT id FROM schedules WHERE club_id = sessions.club_id))
  );
-- Ended sessions are the record the court owner bills from: a QM can't delete
-- them (not even with "Reset → clear cloud data"), only the open one.
CREATE POLICY "club qm deletes open sessions" ON sessions FOR DELETE TO authenticated
  USING (public.is_club_qm(club_id) AND ended_at IS NULL);

CREATE OR REPLACE FUNCTION public.session_club(p_session_id UUID)
RETURNS UUID
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public
AS $$
  SELECT club_id FROM sessions WHERE id = p_session_id;
$$;
REVOKE ALL ON FUNCTION public.session_club(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.session_club(UUID) TO anon, authenticated;

CREATE POLICY "read session_players" ON session_players FOR SELECT TO anon, authenticated USING (true);
CREATE POLICY "club qm writes session_players" ON session_players FOR ALL TO authenticated
  USING (public.is_club_qm(public.session_club(session_id)))
  WITH CHECK (
    public.is_club_qm(public.session_club(session_id))
    AND public.player_club(player_id) = public.session_club(session_id)
  );

-- Matches / payments may only point at a session of their own club
DROP POLICY IF EXISTS "club qm writes matches" ON matches;
CREATE POLICY "club qm writes matches" ON matches FOR ALL TO authenticated
  USING (public.is_club_qm(club_id))
  WITH CHECK (public.is_club_qm(club_id)
              AND (session_id IS NULL OR public.session_club(session_id) = club_id));
DROP POLICY IF EXISTS "club qm payments" ON badminton_payments;
CREATE POLICY "club qm payments" ON badminton_payments FOR ALL TO authenticated
  USING (public.is_club_qm(club_id))
  WITH CHECK (public.is_club_qm(club_id)
              AND public.player_club(player_id) = club_id
              AND (session_id IS NULL OR public.session_club(session_id) = club_id));

-- ═══ Realtime (other QM devices see a session start/end) ═══
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['sessions', 'session_players', 'schedules'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = t
    ) THEN
      EXECUTE format('ALTER PUBLICATION supabase_realtime ADD TABLE public.%I', t);
    END IF;
  END LOOP;
END $$;
