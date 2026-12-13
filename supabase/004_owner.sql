-- Badminton Smart Matching — court owner
--
-- Run after 001, 002 and 003. Safe to re-run.
-- If you re-run 002_security.sql or 003_sessions.sql later, run this file again too.
--
-- The court owner administers the system from the Owner page (/owner/):
--   • creates clubs and sets their club codes
--   • adds and removes each club's queue masters (by the email they signed up with)
--   • sets each club's court rate per hour
--   • sees every club's sessions and how much court rent each club owes
--
-- Court rent per session = courts × hours × rate.
--   • rate: the club's rate when the session started (the owner can change it per session)
--   • hours: worked out when the session ends: the schedule's booked hours
--     (e.g. 7–10 PM = 3), or for a session without times, the time it actually
--     ran rounded up to the next half hour. The owner can change it per session.
-- What a club owes = rent of its ended sessions − rent payments the owner recorded.
-- Like player balances, it carries over until it is paid.
--
-- First owner: create your login (Queue Manager → Settings → Create account,
-- or Supabase Dashboard → Authentication → Add user), then run once:
--
--   INSERT INTO badminton_owners (user_id)
--   SELECT id FROM auth.users WHERE email = 'owner@example.com'
--   ON CONFLICT DO NOTHING;

-- ═══ Owners ═══
CREATE TABLE IF NOT EXISTS badminton_owners (
  user_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE badminton_owners ENABLE ROW LEVEL SECURITY;
-- No policies: nobody reads or changes the list through the API.

CREATE OR REPLACE FUNCTION public.is_badminton_owner()
RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (SELECT 1 FROM badminton_owners WHERE user_id = auth.uid());
$$;
REVOKE ALL ON FUNCTION public.is_badminton_owner() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.is_badminton_owner() TO anon, authenticated;

-- ═══ Court rates ═══
ALTER TABLE clubs ADD COLUMN IF NOT EXISTS court_rate NUMERIC(10,2) NOT NULL DEFAULT 0
  CHECK (court_rate >= 0);

ALTER TABLE sessions ADD COLUMN IF NOT EXISTS court_rate NUMERIC(10,2) NOT NULL DEFAULT 0
  CHECK (court_rate >= 0);
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS court_hours NUMERIC(6,2)
  CHECK (court_hours >= 0);  -- NULL while the session is open

-- Hours a session is billed for (see the header).
CREATE OR REPLACE FUNCTION public.session_court_hours(p_started TIMESTAMPTZ, p_ended TIMESTAMPTZ, p_schedule UUID)
RETURNS NUMERIC
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public
AS $$
  SELECT coalesce(
    (SELECT round((extract(epoch FROM CASE
                     WHEN s.end_time > s.start_time THEN s.end_time - s.start_time
                     ELSE s.end_time - s.start_time + interval '24 hours'  -- past midnight
                   END) / 3600.0)::numeric, 2)
       FROM schedules s
      WHERE s.id = p_schedule AND s.start_time IS NOT NULL AND s.end_time IS NOT NULL
        AND s.end_time <> s.start_time),
    ceil(greatest(extract(epoch FROM (p_ended - p_started)), 0) / 1800.0) / 2.0
  )::numeric(6,2);
$$;
REVOKE ALL ON FUNCTION public.session_court_hours(TIMESTAMPTZ, TIMESTAMPTZ, UUID) FROM PUBLIC;

-- Queue masters can't set their own rent: the rate comes from the club, the
-- hours are worked out at the end, and an ended session can't be re-opened or
-- re-sized. The owner (and the SQL editor) can change anything.
CREATE OR REPLACE FUNCTION public.sessions_rent_guard()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  privileged BOOLEAN := public.is_badminton_owner()
                        OR coalesce(auth.jwt() ->> 'role', '') NOT IN ('anon', 'authenticated');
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
    END IF;
  END IF;
  -- NULL hours on an ended session = work them out (the owner can clear them to recompute)
  IF NEW.ended_at IS NOT NULL AND NEW.court_hours IS NULL THEN
    NEW.court_hours := public.session_court_hours(NEW.started_at, NEW.ended_at, NEW.schedule_id);
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_sessions_rent_guard ON sessions;
CREATE TRIGGER trg_sessions_rent_guard
  BEFORE INSERT OR UPDATE ON sessions
  FOR EACH ROW EXECUTE FUNCTION public.sessions_rent_guard();

-- Sessions that ended before this file was run
UPDATE sessions s
   SET court_rate = CASE WHEN s.court_rate = 0 THEN c.court_rate ELSE s.court_rate END,
       court_hours = public.session_court_hours(s.started_at, s.ended_at, s.schedule_id)
  FROM clubs c
 WHERE c.id = s.club_id AND s.ended_at IS NOT NULL AND s.court_hours IS NULL;

-- ═══ Rent payments (club → owner) ═══
CREATE TABLE IF NOT EXISTS club_rent_payments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  club_id UUID NOT NULL REFERENCES clubs(id) ON DELETE CASCADE,
  amount NUMERIC(10,2) NOT NULL CHECK (amount > 0),
  paid_on DATE NOT NULL DEFAULT CURRENT_DATE,
  note TEXT CHECK (char_length(note) <= 200),
  recorded_by UUID DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_club_rent_payments_club ON club_rent_payments(club_id, paid_on DESC);

-- ═══ Views (respect the caller's row-level security) ═══
-- One row per session with its rent; only clubs the caller can see (owner: all, QM: theirs).
CREATE OR REPLACE VIEW session_rentals
WITH (security_invoker = true) AS
SELECT
  ss.*,
  c.name AS club_name,
  c.code AS club_code,
  s.court_rate,
  s.court_hours,
  round(s.court_count * coalesce(s.court_hours, 0) * s.court_rate, 2) AS rent
FROM session_summaries ss
JOIN sessions s ON s.id = ss.id
JOIN clubs c ON c.id = ss.club_id;

CREATE OR REPLACE VIEW club_rent_balances
WITH (security_invoker = true) AS
SELECT
  c.id AS club_id, c.name, c.code, c.court_rate, c.created_at,
  coalesce((SELECT sum(round(s.court_count * s.court_hours * s.court_rate, 2)) FROM sessions s
             WHERE s.club_id = c.id AND s.ended_at IS NOT NULL), 0)          AS rent_charged,
  coalesce((SELECT sum(p.amount) FROM club_rent_payments p WHERE p.club_id = c.id), 0) AS rent_paid,
  (SELECT count(*) FROM sessions s WHERE s.club_id = c.id)                  AS session_count,
  (SELECT max(s.started_at) FROM sessions s WHERE s.club_id = c.id)         AS last_session_at,
  EXISTS (SELECT 1 FROM sessions s WHERE s.club_id = c.id AND s.ended_at IS NULL) AS session_open
FROM clubs c;

-- ═══ Owner RPCs (they read auth.users, which the API can't) ═══
-- Every club's queue masters with their emails. Empty for anyone but an owner.
CREATE OR REPLACE FUNCTION public.owner_club_qms()
RETURNS TABLE (club_id UUID, user_id UUID, email TEXT, added_at TIMESTAMPTZ)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public
AS $$
  SELECT q.club_id, q.user_id, u.email::text, q.created_at
    FROM club_qms q JOIN auth.users u ON u.id = q.user_id
   WHERE public.is_badminton_owner()
   ORDER BY u.email;
$$;
REVOKE ALL ON FUNCTION public.owner_club_qms() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.owner_club_qms() TO authenticated;

-- Make the account with this email a queue master of the club. The person
-- must have created their account first.
CREATE OR REPLACE FUNCTION public.owner_add_qm(p_club_id UUID, p_email TEXT)
RETURNS UUID
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE v_user UUID;
BEGIN
  IF NOT public.is_badminton_owner() THEN
    RAISE EXCEPTION 'Only the court owner can add queue masters' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM clubs WHERE id = p_club_id) THEN
    RAISE EXCEPTION 'Club not found' USING ERRCODE = 'P0002';
  END IF;
  SELECT id INTO v_user FROM auth.users WHERE lower(email) = lower(btrim(p_email)) LIMIT 1;
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'No account uses %. Ask them to create one first (Queue Manager → Settings → Create account).',
      btrim(p_email) USING ERRCODE = 'P0002';
  END IF;
  INSERT INTO club_qms (club_id, user_id) VALUES (p_club_id, v_user) ON CONFLICT DO NOTHING;
  RETURN v_user;
END $$;
REVOKE ALL ON FUNCTION public.owner_add_qm(UUID, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.owner_add_qm(UUID, TEXT) TO authenticated;

-- ═══ Access ═══
ALTER TABLE club_rent_payments ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "owner manages clubs" ON clubs;
DROP POLICY IF EXISTS "owner reads club_qms" ON club_qms;
DROP POLICY IF EXISTS "owner removes club_qms" ON club_qms;
DROP POLICY IF EXISTS "owner updates sessions" ON sessions;
DROP POLICY IF EXISTS "owner deletes sessions" ON sessions;
DROP POLICY IF EXISTS "owner and club qms read rent payments" ON club_rent_payments;
DROP POLICY IF EXISTS "owner writes rent payments" ON club_rent_payments;

CREATE POLICY "owner manages clubs" ON clubs FOR ALL TO authenticated
  USING (public.is_badminton_owner()) WITH CHECK (public.is_badminton_owner());

CREATE POLICY "owner reads club_qms" ON club_qms FOR SELECT TO authenticated
  USING (public.is_badminton_owner());
CREATE POLICY "owner removes club_qms" ON club_qms FOR DELETE TO authenticated
  USING (public.is_badminton_owner());

-- Fix a session's hours / rate, or delete a mistaken one
CREATE POLICY "owner updates sessions" ON sessions FOR UPDATE TO authenticated
  USING (public.is_badminton_owner()) WITH CHECK (public.is_badminton_owner());
CREATE POLICY "owner deletes sessions" ON sessions FOR DELETE TO authenticated
  USING (public.is_badminton_owner());

-- A club's QMs can see what they paid; only the owner records payments
CREATE POLICY "owner and club qms read rent payments" ON club_rent_payments FOR SELECT TO authenticated
  USING (public.is_badminton_owner() OR public.is_club_qm(club_id));
CREATE POLICY "owner writes rent payments" ON club_rent_payments FOR ALL TO authenticated
  USING (public.is_badminton_owner()) WITH CHECK (public.is_badminton_owner());
