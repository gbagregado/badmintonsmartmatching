-- Badminton Smart Matching — player accounts and RSVPs for planned sessions
--
-- Run after 001–006. Safe to re-run.
--
-- • Player accounts: a login ID (username or mobile number) and a password.
--   The player app identifies a phone by a random "device key"
--   (player_devices.device_id). The account keeps that key and the player's
--   profile, so signing in on a new phone restores both: every club the
--   player joined, their history, membership and balances.
--   These are NOT Supabase Auth users (the queue masters and owner are), so
--   players never need an email address.
--   The device key is not a secret (other tables show it), so it is never
--   enough on its own to change an account: creating an account or signing
--   in returns a secret token, and only that token can update the account.
--   Resetting a password cancels every token.
-- • RSVPs: players say "I'm going" to a session the owner planned. The plan
--   can have a player limit (the rest go on a waitlist, in order) and can let
--   members take the spots first.

-- ═══════════════════════════════ Player accounts ═══════════════════════════════
CREATE TABLE IF NOT EXISTS player_accounts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  login TEXT NOT NULL UNIQUE CHECK (login ~ '^[a-z0-9._+-]{3,40}$'),
  password_hash TEXT NOT NULL,
  device_key TEXT NOT NULL UNIQUE CHECK (char_length(device_key) BETWEEN 8 AND 100),
  profile JSONB CHECK (profile IS NULL OR pg_column_size(profile) <= 8000),
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_sign_in_at TIMESTAMPTZ
);
ALTER TABLE player_accounts ENABLE ROW LEVEL SECURITY;
-- No policies: only the functions below touch it (passwords are bcrypt hashes).

-- One token per signed-in phone; only its SHA-256 is stored.
CREATE TABLE IF NOT EXISTS player_account_tokens (
  token_hash TEXT PRIMARY KEY,
  account_id UUID NOT NULL REFERENCES player_accounts(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_player_account_tokens_account ON player_account_tokens(account_id, created_at);
ALTER TABLE player_account_tokens ENABLE ROW LEVEL SECURITY;
-- No policies: functions only.

-- Functions whose signature or result changed in this file: drop the old ones
DROP FUNCTION IF EXISTS public.create_player_account(TEXT, TEXT, TEXT, JSONB);
DROP FUNCTION IF EXISTS public.sign_in_player(TEXT, TEXT);
DROP FUNCTION IF EXISTS public.save_player_profile(TEXT, JSONB);

-- A new token for an account (keeps the 10 newest, so old phones drop off)
CREATE OR REPLACE FUNCTION public.issue_player_token(p_account_id UUID)
RETURNS TEXT
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE v_token TEXT := encode(gen_random_bytes(24), 'hex');
BEGIN
  INSERT INTO player_account_tokens (token_hash, account_id)
  VALUES (encode(digest(v_token, 'sha256'), 'hex'), p_account_id);
  DELETE FROM player_account_tokens
   WHERE account_id = p_account_id
     AND token_hash NOT IN (SELECT token_hash FROM player_account_tokens
                             WHERE account_id = p_account_id ORDER BY created_at DESC LIMIT 10);
  RETURN v_token;
END $$;
REVOKE ALL ON FUNCTION public.issue_player_token(UUID) FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.normalize_player_login(p_login TEXT)
RETURNS TEXT
LANGUAGE sql IMMUTABLE
AS $$
  -- "Ann.Cruz", " 0917 123 4567 " → "ann.cruz", "09171234567"
  SELECT lower(regexp_replace(btrim(coalesce(p_login, '')), '[\s()]', '', 'g'));
$$;

-- Create an account for this phone (its current device key and profile).
-- Returns the login and this phone's secret token.
CREATE OR REPLACE FUNCTION public.create_player_account(
  p_login TEXT, p_password TEXT, p_device_key TEXT, p_profile JSONB)
RETURNS TABLE (login TEXT, token TEXT)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_login TEXT := public.normalize_player_login(p_login);
  v_id UUID;
BEGIN
  IF v_login !~ '^[a-z0-9._+-]{3,40}$' THEN
    RAISE EXCEPTION 'Use 3–40 letters, numbers or . _ - + for your login ID' USING ERRCODE = '22023';
  END IF;
  IF char_length(coalesce(p_password, '')) NOT BETWEEN 6 AND 72 THEN
    RAISE EXCEPTION 'Use a password of at least 6 characters' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM player_accounts a WHERE a.login = v_login) THEN
    RAISE EXCEPTION 'That login ID is taken — try another, or sign in' USING ERRCODE = '23505';
  END IF;
  IF EXISTS (SELECT 1 FROM player_accounts a WHERE a.device_key = p_device_key) THEN
    RAISE EXCEPTION 'This phone already has an account — sign in instead' USING ERRCODE = '23505';
  END IF;
  BEGIN
    INSERT INTO player_accounts (login, password_hash, device_key, profile, last_sign_in_at)
    VALUES (v_login, crypt(p_password, gen_salt('bf')), p_device_key, p_profile, NOW())
    RETURNING id INTO v_id;
  EXCEPTION WHEN unique_violation THEN
    -- Someone took the same login (or this phone made an account) a moment ago
    RAISE EXCEPTION 'That login ID is taken — try another, or sign in' USING ERRCODE = '23505';
  END;
  RETURN QUERY SELECT v_login, public.issue_player_token(v_id);
END $$;
REVOKE ALL ON FUNCTION public.create_player_account(TEXT, TEXT, TEXT, JSONB) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.create_player_account(TEXT, TEXT, TEXT, JSONB) TO anon, authenticated;

-- Sign in: returns the account's device key, saved profile and a new token
-- for this phone. No row = wrong login ID or password (the same answer for
-- both). 5 wrong passwords lock the account for 15 minutes.
CREATE OR REPLACE FUNCTION public.sign_in_player(p_login TEXT, p_password TEXT)
RETURNS TABLE (device_key TEXT, profile JSONB, login TEXT, token TEXT)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE a player_accounts%ROWTYPE;
BEGIN
  SELECT * INTO a FROM player_accounts WHERE player_accounts.login = public.normalize_player_login(p_login);
  IF a.id IS NULL THEN
    RETURN;
  END IF;
  IF a.locked_until IS NOT NULL AND a.locked_until > NOW() THEN
    RAISE EXCEPTION 'Too many tries — wait 15 minutes, or ask your queue master to reset your password'
      USING ERRCODE = '28P01';
  END IF;
  IF a.password_hash <> crypt(coalesce(p_password, ''), a.password_hash) THEN
    UPDATE player_accounts
       SET failed_attempts = a.failed_attempts + 1,
           locked_until = CASE WHEN a.failed_attempts + 1 >= 5 THEN NOW() + interval '15 minutes' END
     WHERE id = a.id;
    -- The counter must survive the error below, so return no row instead of raising
    RETURN;
  END IF;
  UPDATE player_accounts SET failed_attempts = 0, locked_until = NULL, last_sign_in_at = NOW() WHERE id = a.id;
  RETURN QUERY SELECT a.device_key, a.profile, a.login, public.issue_player_token(a.id);
END $$;
REVOKE ALL ON FUNCTION public.sign_in_player(TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.sign_in_player(TEXT, TEXT) TO anon, authenticated;

-- Keep the saved profile up to date (name, level, preferences, contact).
-- Needs this phone's token; false = the token is no longer valid.
CREATE OR REPLACE FUNCTION public.save_player_profile(p_token TEXT, p_profile JSONB)
RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, extensions
AS $$
BEGIN
  UPDATE player_accounts a SET profile = p_profile
    FROM player_account_tokens t
   WHERE t.account_id = a.id
     AND t.token_hash = encode(digest(coalesce(p_token, ''), 'sha256'), 'hex');
  RETURN FOUND;
END $$;
REVOKE ALL ON FUNCTION public.save_player_profile(TEXT, JSONB) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.save_player_profile(TEXT, JSONB) TO anon, authenticated;

-- Forgotten password: a QM of one of the player's clubs, or the owner, sets a new one.
-- Every phone signed in to the account must sign in again. If the player's
-- phones belong to more than one account, all of them get the new password.
CREATE OR REPLACE FUNCTION public.reset_player_password(p_player_id UUID, p_new_password TEXT)
RETURNS TEXT
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE v_login TEXT;
BEGIN
  IF NOT (public.is_badminton_owner() OR public.is_club_qm(public.player_club(p_player_id))) THEN
    RAISE EXCEPTION 'Only this club''s queue master or the owner can reset passwords' USING ERRCODE = '42501';
  END IF;
  IF char_length(coalesce(p_new_password, '')) NOT BETWEEN 6 AND 72 THEN
    RAISE EXCEPTION 'Use a password of at least 6 characters' USING ERRCODE = '22023';
  END IF;
  WITH changed AS (
    UPDATE player_accounts a
       SET password_hash = crypt(p_new_password, gen_salt('bf')), failed_attempts = 0, locked_until = NULL
     WHERE a.device_key IN (SELECT d.device_id FROM player_devices d WHERE d.player_id = p_player_id)
    RETURNING a.id, a.login
  ), dropped AS (
    DELETE FROM player_account_tokens t USING changed c WHERE t.account_id = c.id
  )
  SELECT string_agg(c.login, ', ' ORDER BY c.login) INTO v_login FROM changed c;
  IF v_login IS NULL THEN
    RAISE EXCEPTION 'This player has no account on the app' USING ERRCODE = 'P0002';
  END IF;
  RETURN v_login;
END $$;
REVOKE ALL ON FUNCTION public.reset_player_password(UUID, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.reset_player_password(UUID, TEXT) TO authenticated;

-- Which players have an account (QM screen: "has app login")
CREATE OR REPLACE FUNCTION public.club_player_logins(p_club_id UUID)
RETURNS TABLE (player_id UUID, login TEXT)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public
AS $$
  SELECT d.player_id, a.login
    FROM player_devices d JOIN player_accounts a ON a.device_key = d.device_id
   WHERE d.club_id = p_club_id
     AND (public.is_badminton_owner() OR public.is_club_qm(p_club_id));
$$;
REVOKE ALL ON FUNCTION public.club_player_logins(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.club_player_logins(UUID) TO authenticated;

-- ═══════════════════════════════ RSVPs ═══════════════════════════════
-- Membership dates are the club's local dates. The database runs on UTC, so
-- an evening session would otherwise count as the next day.
ALTER TABLE clubs ADD COLUMN IF NOT EXISTS time_zone TEXT NOT NULL DEFAULT 'Asia/Manila';

CREATE OR REPLACE FUNCTION public.club_local_date(p_club_id UUID, p_at TIMESTAMPTZ)
RETURNS DATE
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public
AS $$
  SELECT (p_at AT TIME ZONE coalesce((SELECT time_zone FROM clubs WHERE id = p_club_id), 'Asia/Manila'))::date;
$$;
REVOKE ALL ON FUNCTION public.club_local_date(UUID, TIMESTAMPTZ) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.club_local_date(UUID, TIMESTAMPTZ) TO anon, authenticated;

ALTER TABLE session_plans ADD COLUMN IF NOT EXISTS max_players INTEGER CHECK (max_players BETWEEN 2 AND 200);
ALTER TABLE session_plans ADD COLUMN IF NOT EXISTS members_first BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS session_rsvps (
  plan_id UUID NOT NULL REFERENCES session_plans(id) ON DELETE CASCADE,
  player_id UUID NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  club_id UUID NOT NULL REFERENCES clubs(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (plan_id, player_id)
);
CREATE INDEX IF NOT EXISTS idx_session_rsvps_player ON session_rsvps(player_id);

ALTER TABLE session_rsvps ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "owner and club qms manage rsvps" ON session_rsvps;
-- The QM can add someone who phoned in, or remove a no-show
CREATE POLICY "owner and club qms manage rsvps" ON session_rsvps FOR ALL TO authenticated
  USING (public.is_badminton_owner() OR public.is_club_qm(club_id))
  WITH CHECK ((public.is_badminton_owner() OR public.is_club_qm(club_id))
              AND public.player_club(player_id) = club_id
              AND (SELECT p.club_id FROM session_plans p WHERE p.id = plan_id) = club_id);

-- Who's going, in order: within the limit = 'going', after it = 'waitlist'.
-- With members_first, members (on the session's date) come before walk-ins.
-- Public: names and member status are shown in the queue anyway.
CREATE OR REPLACE FUNCTION public.plan_rsvp_list(p_plan_id UUID)
RETURNS TABLE (player_id UUID, name TEXT, is_member BOOLEAN, status TEXT, list_position INTEGER, rsvp_at TIMESTAMPTZ)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public
AS $$
  WITH plan AS (SELECT * FROM session_plans WHERE id = p_plan_id),
  r AS (
    SELECT r.player_id, pl.name, r.created_at,
           EXISTS (SELECT 1 FROM memberships m, plan
                    WHERE m.player_id = r.player_id AND m.club_id = plan.club_id
                      AND public.club_local_date(plan.club_id, plan.starts_at)
                          BETWEEN m.starts_on AND m.ends_on) AS is_member
      FROM session_rsvps r JOIN players pl ON pl.id = r.player_id
     WHERE r.plan_id = p_plan_id
  ),
  ordered AS (
    SELECT r.*, row_number() OVER (
             ORDER BY CASE WHEN (SELECT members_first FROM plan) AND r.is_member THEN 0 ELSE 1 END, r.created_at
           )::int AS pos
      FROM r
  )
  SELECT o.player_id, o.name, o.is_member,
         CASE WHEN (SELECT max_players FROM plan) IS NULL OR o.pos <= (SELECT max_players FROM plan)
              THEN 'going' ELSE 'waitlist' END,
         o.pos, o.created_at
    FROM ordered o
   ORDER BY o.pos;
$$;
REVOKE ALL ON FUNCTION public.plan_rsvp_list(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.plan_rsvp_list(UUID) TO anon, authenticated;

-- "I'm going" from the player app. Returns 'going' or 'waitlist'.
CREATE OR REPLACE FUNCTION public.rsvp_session(p_club_id UUID, p_device_id TEXT, p_plan_id UUID)
RETURNS TEXT
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_player UUID := public.device_player(p_club_id, p_device_id);
  v_plan session_plans%ROWTYPE;
  v_status TEXT;
BEGIN
  IF v_player IS NULL THEN
    RAISE EXCEPTION 'Join the club first (your queue master approves you once)' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_plan FROM session_plans WHERE id = p_plan_id AND club_id = p_club_id;
  IF v_plan.id IS NULL OR v_plan.cancelled THEN
    RAISE EXCEPTION 'This session isn''t open for sign-ups' USING ERRCODE = 'P0002';
  END IF;
  IF EXISTS (SELECT 1 FROM sessions s WHERE s.plan_id = p_plan_id AND s.ended_at IS NOT NULL)
     OR coalesce(v_plan.ends_at, v_plan.starts_at + interval '4 hours') < NOW() THEN
    RAISE EXCEPTION 'This session has already finished' USING ERRCODE = 'P0002';
  END IF;
  IF v_plan.members_only AND NOT EXISTS (
       SELECT 1 FROM memberships m
        WHERE m.player_id = v_player AND m.club_id = p_club_id
          AND public.club_local_date(p_club_id, v_plan.starts_at) BETWEEN m.starts_on AND m.ends_on) THEN
    RAISE EXCEPTION 'This session is for members only' USING ERRCODE = '42501';
  END IF;
  INSERT INTO session_rsvps (plan_id, player_id, club_id) VALUES (p_plan_id, v_player, p_club_id)
  ON CONFLICT DO NOTHING;
  SELECT l.status INTO v_status FROM public.plan_rsvp_list(p_plan_id) l WHERE l.player_id = v_player;
  RETURN v_status;
END $$;
REVOKE ALL ON FUNCTION public.rsvp_session(UUID, TEXT, UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rsvp_session(UUID, TEXT, UUID) TO anon, authenticated;

CREATE OR REPLACE FUNCTION public.cancel_rsvp(p_club_id UUID, p_device_id TEXT, p_plan_id UUID)
RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  DELETE FROM session_rsvps
   WHERE plan_id = p_plan_id AND club_id = p_club_id
     AND player_id = public.device_player(p_club_id, p_device_id);
  RETURN FOUND;
END $$;
REVOKE ALL ON FUNCTION public.cancel_rsvp(UUID, TEXT, UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.cancel_rsvp(UUID, TEXT, UUID) TO anon, authenticated;

-- This phone's RSVPs in the club, with its place on each list
CREATE OR REPLACE FUNCTION public.my_rsvps(p_club_id UUID, p_device_id TEXT)
RETURNS TABLE (plan_id UUID, status TEXT, list_position INTEGER)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public
AS $$
  SELECT r.plan_id, l.status, l.list_position
    FROM session_rsvps r
    CROSS JOIN LATERAL public.plan_rsvp_list(r.plan_id) l
   WHERE r.club_id = p_club_id
     AND r.player_id = public.device_player(p_club_id, p_device_id)
     AND l.player_id = r.player_id;
$$;
REVOKE ALL ON FUNCTION public.my_rsvps(UUID, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.my_rsvps(UUID, TEXT) TO anon, authenticated;

-- Realtime: the QM's list updates as players sign up
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'session_rsvps'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.session_rsvps;
  END IF;
END $$;
