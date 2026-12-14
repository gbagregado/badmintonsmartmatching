-- Badminton Smart Matching — play profiles, private exclusion requests,
-- memberships and owner-planned sessions
--
-- Run after 001–005. Safe to re-run.
-- If you re-run 002, 003, 004 or 005 later, run this file again too.
--
-- • Play profile (players + join_requests): which games a player plays
--   (mixed / men's or women's doubles / both = all-rounder), their top
--   priority, friendly or competitive, and how their level was chosen
--   (letters, a category, the quiz, or set by the QM).
-- • Exclusions ("prefer not to play with") are requests: they carry a reason,
--   only the player and that club's QMs can see them, and the matchmaker uses
--   only those a QM approved. Players never learn who excluded them.
-- • Memberships: 6-month / 1-year members of the court. The owner or the
--   club's QMs record them; the apps show a member badge, the member entrance
--   price and member-only perks. The owner writes the membership offer the
--   player app shows to walk-ins.
-- • Session plans: the owner schedules a session for a club (open play,
--   members only, small tournament, clinic, ...), assigns a QM and sets its
--   fees; the QM starts it from the plan.

-- ═════════════════════════════ Play profile ═════════════════════════════
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['players', 'join_requests'] LOOP
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS game_types TEXT[]', t);   -- NULL = all-rounder
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS game_priority TEXT', t);
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS play_style TEXT', t);     -- NULL = either
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS level_source TEXT', t);
    EXECUTE format('ALTER TABLE %I DROP CONSTRAINT IF EXISTS %I', t, t || '_game_types_check');
    EXECUTE format($c$ALTER TABLE %I ADD CONSTRAINT %I CHECK (game_types IS NULL OR
                     (cardinality(game_types) BETWEEN 1 AND 2 AND game_types <@ ARRAY['mixed','same']::text[]))$c$,
                   t, t || '_game_types_check');
    EXECUTE format('ALTER TABLE %I DROP CONSTRAINT IF EXISTS %I', t, t || '_game_priority_check');
    EXECUTE format($c$ALTER TABLE %I ADD CONSTRAINT %I CHECK (game_priority IN ('mixed','same'))$c$, t, t || '_game_priority_check');
    EXECUTE format('ALTER TABLE %I DROP CONSTRAINT IF EXISTS %I', t, t || '_play_style_check');
    EXECUTE format($c$ALTER TABLE %I ADD CONSTRAINT %I CHECK (play_style IN ('friendly','competitive'))$c$, t, t || '_play_style_check');
    EXECUTE format('ALTER TABLE %I DROP CONSTRAINT IF EXISTS %I', t, t || '_level_source_check');
    EXECUTE format($c$ALTER TABLE %I ADD CONSTRAINT %I CHECK (level_source IN ('letters','category','quiz','qm'))$c$, t, t || '_level_source_check');
  END LOOP;
END $$;
COMMENT ON COLUMN players.game_types IS 'Games played: mixed and/or same (men''s or women''s doubles); NULL = all-rounder';

-- Player app: update my doubles side and play preferences after approval.
-- (The level stays with the queue master once approved.)
CREATE OR REPLACE FUNCTION public.set_my_play_profile(
  p_club_id UUID, p_device_id TEXT,
  p_plays_as TEXT, p_game_types TEXT[], p_game_priority TEXT, p_play_style TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE v_player UUID;
BEGIN
  SELECT player_id INTO v_player FROM player_devices
   WHERE club_id = p_club_id AND device_id = p_device_id;
  IF v_player IS NULL THEN RETURN FALSE; END IF;
  UPDATE players
     SET gender = p_plays_as,                 -- constraints reject anything invalid
         game_types = CASE WHEN cardinality(p_game_types) = 2 THEN NULL ELSE p_game_types END,
         game_priority = p_game_priority,
         play_style = p_play_style
   WHERE id = v_player AND club_id = p_club_id;
  RETURN FOUND;
END $$;
REVOKE ALL ON FUNCTION public.set_my_play_profile(UUID, TEXT, TEXT, TEXT[], TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.set_my_play_profile(UUID, TEXT, TEXT, TEXT[], TEXT, TEXT) TO anon, authenticated;

-- ═══════════════════════ Exclusion requests (private) ═══════════════════════
ALTER TABLE player_exclusions ADD COLUMN IF NOT EXISTS reason TEXT;
ALTER TABLE player_exclusions ADD COLUMN IF NOT EXISTS note TEXT;
-- Exclusions made before approval existed stay in effect ('approved'); new ones start 'pending'
ALTER TABLE player_exclusions ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'approved';
ALTER TABLE player_exclusions ALTER COLUMN status SET DEFAULT 'pending';
ALTER TABLE player_exclusions ADD COLUMN IF NOT EXISTS decided_at TIMESTAMPTZ;
ALTER TABLE player_exclusions ADD COLUMN IF NOT EXISTS decided_by UUID REFERENCES auth.users(id) ON DELETE SET NULL;
ALTER TABLE player_exclusions DROP CONSTRAINT IF EXISTS player_exclusions_status_check;
ALTER TABLE player_exclusions ADD CONSTRAINT player_exclusions_status_check
  CHECK (status IN ('pending', 'approved', 'declined'));
ALTER TABLE player_exclusions DROP CONSTRAINT IF EXISTS player_exclusions_reason_check;
ALTER TABLE player_exclusions ADD CONSTRAINT player_exclusions_reason_check
  CHECK (reason IN ('level', 'style', 'safety', 'other'));
ALTER TABLE player_exclusions DROP CONSTRAINT IF EXISTS player_exclusions_note_check;
ALTER TABLE player_exclusions ADD CONSTRAINT player_exclusions_note_check CHECK (char_length(note) <= 200);

-- Only the club's QMs read or decide them; players go through the functions below
DROP POLICY IF EXISTS "read player_exclusions" ON player_exclusions;
DROP POLICY IF EXISTS "add exclusions" ON player_exclusions;
DROP POLICY IF EXISTS "remove exclusions" ON player_exclusions;
DROP POLICY IF EXISTS "club qm manages exclusions" ON player_exclusions;
CREATE POLICY "club qm manages exclusions" ON player_exclusions FOR ALL TO authenticated
  USING (public.is_club_qm(public.player_club(player_id)))
  WITH CHECK (public.is_club_qm(public.player_club(player_id))
              AND public.player_club(player_id) = public.player_club(excluded_player_id));

-- The player behind this phone in this club (NULL if not linked)
CREATE OR REPLACE FUNCTION public.device_player(p_club_id UUID, p_device_id TEXT)
RETURNS UUID
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public
AS $$
  SELECT player_id FROM player_devices WHERE club_id = p_club_id AND device_id = p_device_id;
$$;
REVOKE ALL ON FUNCTION public.device_player(UUID, TEXT) FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.my_exclusions(p_club_id UUID, p_device_id TEXT)
RETURNS TABLE (excluded_player_id UUID, reason TEXT, note TEXT, status TEXT, created_at TIMESTAMPTZ)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public
AS $$
  SELECT e.excluded_player_id, e.reason, e.note, e.status, e.created_at
    FROM player_exclusions e
   WHERE e.player_id = public.device_player(p_club_id, p_device_id)
   ORDER BY e.created_at;
$$;
REVOKE ALL ON FUNCTION public.my_exclusions(UUID, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.my_exclusions(UUID, TEXT) TO anon, authenticated;

-- Ask (again) not to be matched with a player. Re-asking resets it to pending.
CREATE OR REPLACE FUNCTION public.request_exclusion(
  p_club_id UUID, p_device_id TEXT, p_excluded_id UUID, p_reason TEXT, p_note TEXT)
RETURNS TEXT
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE v_player UUID := public.device_player(p_club_id, p_device_id);
BEGIN
  IF v_player IS NULL THEN
    RAISE EXCEPTION 'This phone is not linked to a player in this club' USING ERRCODE = '42501';
  END IF;
  IF p_excluded_id = v_player OR public.player_club(p_excluded_id) IS DISTINCT FROM p_club_id THEN
    RAISE EXCEPTION 'Pick another player of this club' USING ERRCODE = '22023';
  END IF;
  IF (SELECT count(*) FROM player_exclusions WHERE player_id = v_player AND excluded_player_id <> p_excluded_id) >= 10 THEN
    RAISE EXCEPTION 'You can have up to 10 requests — remove one first' USING ERRCODE = '22023';
  END IF;
  INSERT INTO player_exclusions (player_id, excluded_player_id, reason, note, status)
  VALUES (v_player, p_excluded_id, p_reason, nullif(btrim(coalesce(p_note, '')), ''), 'pending')
  ON CONFLICT (player_id, excluded_player_id) DO UPDATE
    SET reason = EXCLUDED.reason, note = EXCLUDED.note, status = 'pending',
        decided_at = NULL, decided_by = NULL, created_at = NOW();
  RETURN 'pending';
END $$;
REVOKE ALL ON FUNCTION public.request_exclusion(UUID, TEXT, UUID, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.request_exclusion(UUID, TEXT, UUID, TEXT, TEXT) TO anon, authenticated;

CREATE OR REPLACE FUNCTION public.withdraw_exclusion(p_club_id UUID, p_device_id TEXT, p_excluded_id UUID)
RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  DELETE FROM player_exclusions
   WHERE player_id = public.device_player(p_club_id, p_device_id) AND excluded_player_id = p_excluded_id;
  RETURN FOUND;
END $$;
REVOKE ALL ON FUNCTION public.withdraw_exclusion(UUID, TEXT, UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.withdraw_exclusion(UUID, TEXT, UUID) TO anon, authenticated;

-- ═════════════════════════════ Memberships ═════════════════════════════
CREATE TABLE IF NOT EXISTS memberships (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  club_id UUID NOT NULL REFERENCES clubs(id) ON DELETE CASCADE,
  player_id UUID NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  plan TEXT NOT NULL CHECK (char_length(plan) BETWEEN 1 AND 40),   -- e.g. "6 months", "1 year"
  starts_on DATE NOT NULL DEFAULT CURRENT_DATE,
  ends_on DATE NOT NULL,
  amount_paid NUMERIC(10,2) CHECK (amount_paid >= 0),
  note TEXT CHECK (char_length(note) <= 200),
  created_by UUID DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (ends_on >= starts_on)
);
CREATE INDEX IF NOT EXISTS idx_memberships_club_player ON memberships(club_id, player_id, ends_on DESC);

ALTER TABLE memberships ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "owner and club qms read memberships" ON memberships;
DROP POLICY IF EXISTS "owner and club qms write memberships" ON memberships;
CREATE POLICY "owner and club qms read memberships" ON memberships FOR SELECT TO authenticated
  USING (public.is_badminton_owner() OR public.is_club_qm(club_id));
CREATE POLICY "owner and club qms write memberships" ON memberships FOR ALL TO authenticated
  USING (public.is_badminton_owner() OR public.is_club_qm(club_id))
  WITH CHECK ((public.is_badminton_owner() OR public.is_club_qm(club_id))
              AND public.player_club(player_id) = club_id);

-- Member badges for everyone (player app): who is a member today, and until when
CREATE OR REPLACE FUNCTION public.club_member_badges(p_club_id UUID)
RETURNS TABLE (player_id UUID, member_until DATE)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public
AS $$
  SELECT m.player_id, max(m.ends_on)
    FROM memberships m
   WHERE m.club_id = p_club_id AND CURRENT_DATE BETWEEN m.starts_on AND m.ends_on
   GROUP BY m.player_id;
$$;
REVOKE ALL ON FUNCTION public.club_member_badges(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.club_member_badges(UUID) TO anon, authenticated;

-- The phone's own membership (current, else the latest)
CREATE OR REPLACE FUNCTION public.my_membership(p_club_id UUID, p_device_id TEXT)
RETURNS TABLE (plan TEXT, starts_on DATE, ends_on DATE, active BOOLEAN)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public
AS $$
  SELECT m.plan, m.starts_on, m.ends_on, CURRENT_DATE BETWEEN m.starts_on AND m.ends_on
    FROM memberships m
   WHERE m.club_id = p_club_id AND m.player_id = public.device_player(p_club_id, p_device_id)
   ORDER BY (CURRENT_DATE BETWEEN m.starts_on AND m.ends_on) DESC, m.ends_on DESC
   LIMIT 1;
$$;
REVOKE ALL ON FUNCTION public.my_membership(UUID, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.my_membership(UUID, TEXT) TO anon, authenticated;

-- What the owner offers walk-ins (shown in the player app):
-- { "headline": "...", "perks": ["..."], "plans": [{"name": "6 months", "price": 3000}], "how_to_join": "..." }
ALTER TABLE clubs ADD COLUMN IF NOT EXISTS member_offer JSONB;

CREATE OR REPLACE FUNCTION public.club_member_offer(p_club_id UUID)
RETURNS JSONB
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public
AS $$
  SELECT member_offer FROM clubs WHERE id = p_club_id;
$$;
REVOKE ALL ON FUNCTION public.club_member_offer(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.club_member_offer(UUID) TO anon, authenticated;

-- ═══════════════════ Member prices, session kinds, session plans ═══════════════════
ALTER TABLE schedules ADD COLUMN IF NOT EXISTS member_entrance_fee NUMERIC(10,2)
  CHECK (member_entrance_fee >= 0);  -- NULL = members pay the normal entrance

CREATE TABLE IF NOT EXISTS session_plans (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  club_id UUID NOT NULL REFERENCES clubs(id) ON DELETE CASCADE,
  title TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 80),
  kind TEXT NOT NULL DEFAULT 'open' CHECK (kind IN ('open', 'members', 'tournament', 'clinic', 'other')),
  members_only BOOLEAN NOT NULL DEFAULT FALSE,
  auto_match BOOLEAN NOT NULL DEFAULT TRUE,   -- FALSE: the QM sets every game (tournaments, clinics)
  starts_at TIMESTAMPTZ NOT NULL,
  ends_at TIMESTAMPTZ,
  court_count INTEGER NOT NULL DEFAULT 4 CHECK (court_count BETWEEN 1 AND 20),
  entrance_fee NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (entrance_fee >= 0),
  member_entrance_fee NUMERIC(10,2) CHECK (member_entrance_fee >= 0),
  shuttle_cost NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (shuttle_cost >= 0),
  assigned_qm UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  notes TEXT CHECK (char_length(notes) <= 500),
  cancelled BOOLEAN NOT NULL DEFAULT FALSE,
  created_by UUID DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (ends_at IS NULL OR ends_at > starts_at)
);
CREATE INDEX IF NOT EXISTS idx_session_plans_club_starts ON session_plans(club_id, starts_at);

ALTER TABLE sessions ADD COLUMN IF NOT EXISTS plan_id UUID REFERENCES session_plans(id) ON DELETE SET NULL;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'open';
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS members_only BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS auto_match BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS member_entrance_fee NUMERIC(10,2) CHECK (member_entrance_fee >= 0);
ALTER TABLE sessions DROP CONSTRAINT IF EXISTS sessions_kind_check;
ALTER TABLE sessions ADD CONSTRAINT sessions_kind_check
  CHECK (kind IN ('open', 'members', 'tournament', 'clinic', 'other'));
CREATE UNIQUE INDEX IF NOT EXISTS uq_sessions_plan ON sessions(plan_id) WHERE plan_id IS NOT NULL;

ALTER TABLE session_plans ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "read session_plans" ON session_plans;
DROP POLICY IF EXISTS "owner writes session_plans" ON session_plans;
-- Public: the player app lists upcoming sessions (members-only ones too, as a reason to join)
CREATE POLICY "read session_plans" ON session_plans FOR SELECT TO anon, authenticated USING (true);
CREATE POLICY "owner writes session_plans" ON session_plans FOR ALL TO authenticated
  USING (public.is_badminton_owner())
  WITH CHECK (public.is_badminton_owner()
              AND (assigned_qm IS NULL
                   OR EXISTS (SELECT 1 FROM club_qms q WHERE q.club_id = session_plans.club_id
                                                         AND q.user_id = session_plans.assigned_qm)));

-- A session started from a plan is billed for the plan's booked hours
CREATE OR REPLACE FUNCTION public.sessions_rent_guard()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  privileged BOOLEAN := public.is_badminton_owner()
                        OR coalesce(auth.jwt() ->> 'role', '') NOT IN ('anon', 'authenticated');
  v_plan_hours NUMERIC;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NOT privileged THEN
      NEW.court_rate := coalesce((SELECT court_rate FROM clubs WHERE id = NEW.club_id), 0);
      NEW.court_hours := NULL;
    END IF;
  ELSIF NOT privileged THEN
    NEW.court_rate := OLD.court_rate;
    NEW.court_hours := OLD.court_hours;
    NEW.club_id := OLD.club_id;
    IF OLD.ended_at IS NOT NULL THEN
      NEW.ended_at := OLD.ended_at;
      NEW.ended_by := OLD.ended_by;
      NEW.started_at := OLD.started_at;
      NEW.court_count := OLD.court_count;
      NEW.schedule_id := OLD.schedule_id;
      NEW.plan_id := OLD.plan_id;
    END IF;
  END IF;
  IF NEW.ended_at IS NOT NULL AND NEW.court_hours IS NULL THEN
    SELECT round((extract(epoch FROM (p.ends_at - p.starts_at)) / 3600.0)::numeric, 2) INTO v_plan_hours
      FROM session_plans p WHERE p.id = NEW.plan_id AND p.ends_at IS NOT NULL;
    NEW.court_hours := coalesce(v_plan_hours,
      public.session_court_hours(NEW.started_at, NEW.ended_at, NEW.schedule_id));
  END IF;
  RETURN NEW;
END $$;

-- ══════════════════════ Walk-in → member: visit summary ══════════════════════
-- For the player app's "what membership would have saved you" banner.
CREATE OR REPLACE FUNCTION public.my_visit_summary(p_club_id UUID, p_device_id TEXT, p_days INTEGER DEFAULT 60)
RETURNS TABLE (sessions_attended BIGINT, entrance_paid NUMERIC, member_price NUMERIC, games_played BIGINT)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public
AS $$
  WITH me AS (SELECT public.device_player(p_club_id, p_device_id) AS pid),
  visits AS (
    SELECT s.id, s.entrance_fee, coalesce(s.member_entrance_fee, s.entrance_fee) AS member_fee
      FROM session_players sp JOIN sessions s ON s.id = sp.session_id, me
     WHERE sp.player_id = me.pid AND s.club_id = p_club_id
       AND s.started_at >= NOW() - make_interval(days => least(greatest(p_days, 1), 366))
  )
  SELECT
    (SELECT count(*) FROM visits),
    coalesce((SELECT sum(p.amount) FROM badminton_payments p, me
               WHERE p.player_id = me.pid AND p.type = 'charge' AND p.category = 'entrance'
                 AND p.session_id IN (SELECT id FROM visits)), 0),
    coalesce((SELECT sum(member_fee) FROM visits), 0),
    (SELECT count(*) FROM matches m, me
      WHERE m.club_id = p_club_id AND NOT m.is_active
        AND m.session_id IN (SELECT id FROM visits)
        AND (me.pid = ANY (m.team_a) OR me.pid = ANY (m.team_b)));
$$;
REVOKE ALL ON FUNCTION public.my_visit_summary(UUID, TEXT, INTEGER) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.my_visit_summary(UUID, TEXT, INTEGER) TO anon, authenticated;

-- ═══ Realtime: QM devices see memberships and plans change ═══
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['memberships', 'session_plans', 'player_exclusions'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = t
    ) THEN
      EXECUTE format('ALTER PUBLICATION supabase_realtime ADD TABLE public.%I', t);
    END IF;
  END LOOP;
END $$;
