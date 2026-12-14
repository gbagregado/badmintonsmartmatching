-- Badminton Smart Matching — doubles slot (mixed / men's / women's) and sign-up privacy
--
-- Run after 001–004. Safe to re-run.
-- If you re-run 002_security.sql later, run this file again too.
--
-- players.gender — the side a player plays on in doubles: 'M' (men's side),
--   'F' (women's side) or NULL ("either" or "prefer not to say" — stored the
--   same, so nobody can tell them apart; fits any slot). The matchmaker uses it
--   with the queue manager's "Doubles format" setting. It is NOT a gender
--   identity, and the app no longer asks for one.
-- join_requests.plays_as — the same answer on a sign-up.
--
-- Privacy: sign-ups are readable with the public key (the player app polls
-- them), so they must not carry personal details:
--   • contact numbers go to join_request_private, readable only by that
--     club's queue masters
--   • gender identity and weight are no longer stored at all (weight stays on
--     the player's phone for the calorie estimate)
-- A trigger enforces this for every sign-up, including from player apps that
-- haven't updated yet.

-- ═══ Columns ═══
ALTER TABLE players ADD COLUMN IF NOT EXISTS gender TEXT;
ALTER TABLE players DROP CONSTRAINT IF EXISTS players_gender_check;
ALTER TABLE players ADD CONSTRAINT players_gender_check CHECK (gender IN ('M', 'F'));
COMMENT ON COLUMN players.gender IS 'Doubles side: M = men''s, F = women''s, NULL = either / not said';

ALTER TABLE join_requests ADD COLUMN IF NOT EXISTS plays_as TEXT;
ALTER TABLE join_requests DROP CONSTRAINT IF EXISTS join_requests_plays_as_check;
ALTER TABLE join_requests ADD CONSTRAINT join_requests_plays_as_check CHECK (plays_as IN ('M', 'F'));

-- ═══ Contact numbers: queue masters only ═══
CREATE TABLE IF NOT EXISTS join_request_private (
  request_id UUID PRIMARY KEY
    REFERENCES join_requests(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  club_id UUID NOT NULL REFERENCES clubs(id) ON DELETE CASCADE,
  contact TEXT CHECK (char_length(contact) <= 60)
);
ALTER TABLE join_request_private ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "club qm reads join_request_private" ON join_request_private;
DROP POLICY IF EXISTS "club qm deletes join_request_private" ON join_request_private;
CREATE POLICY "club qm reads join_request_private" ON join_request_private FOR SELECT TO authenticated
  USING (public.is_club_qm(club_id));
CREATE POLICY "club qm deletes join_request_private" ON join_request_private FOR DELETE TO authenticated
  USING (public.is_club_qm(club_id));
-- No insert policy: rows are written only by the trigger below.

-- Old player apps send "Male"/"Female"/...: keep only the doubles side.
CREATE OR REPLACE FUNCTION public.plays_as_from_gender(p_gender TEXT)
RETURNS TEXT
LANGUAGE sql IMMUTABLE
AS $$
  SELECT CASE lower(btrim(coalesce(p_gender, '')))
           WHEN 'male' THEN 'M' WHEN 'm' THEN 'M'
           WHEN 'female' THEN 'F' WHEN 'f' THEN 'F'
         END;
$$;

CREATE OR REPLACE FUNCTION public.join_requests_privacy()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.plays_as IS NULL THEN
    NEW.plays_as := public.plays_as_from_gender(NEW.gender);
  END IF;
  IF nullif(btrim(coalesce(NEW.contact, '')), '') IS NOT NULL THEN
    INSERT INTO join_request_private (request_id, club_id, contact)
    VALUES (NEW.id, NEW.club_id, left(btrim(NEW.contact), 60))
    ON CONFLICT (request_id) DO UPDATE SET contact = EXCLUDED.contact;
  END IF;
  NEW.contact := NULL;
  NEW.gender := NULL;
  NEW.weight_kg := NULL;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_join_requests_privacy ON join_requests;
CREATE TRIGGER trg_join_requests_privacy
  BEFORE INSERT OR UPDATE ON join_requests
  FOR EACH ROW EXECUTE FUNCTION public.join_requests_privacy();

-- ═══ Existing data ═══
-- 1. Players approved before this: their doubles side from their latest sign-up
UPDATE players p
   SET gender = j.plays_as
  FROM (
    SELECT DISTINCT ON (player_id) player_id,
           coalesce(plays_as, public.plays_as_from_gender(gender)) AS plays_as
      FROM join_requests
     WHERE player_id IS NOT NULL AND type = 'registration' AND status = 'approved'
     ORDER BY player_id, created_at DESC
  ) j
 WHERE j.player_id = p.id AND p.gender IS NULL AND j.plays_as IS NOT NULL;

-- 2. Move contacts out and wipe gender identity / weight from every sign-up
--    (the UPDATE fires the trigger, which does both)
UPDATE join_requests
   SET contact = contact
 WHERE contact IS NOT NULL OR gender IS NOT NULL OR weight_kg IS NOT NULL;

-- ═══ Player app: change my doubles side after approval ═══
-- Identifies the player by the phone's device id, like the other player RPCs.
CREATE OR REPLACE FUNCTION public.set_my_plays_as(p_club_id UUID, p_device_id TEXT, p_plays_as TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE v_player UUID;
BEGIN
  IF p_plays_as IS NOT NULL AND p_plays_as NOT IN ('M', 'F') THEN
    RAISE EXCEPTION 'plays_as must be M, F or null' USING ERRCODE = '22023';
  END IF;
  SELECT player_id INTO v_player FROM player_devices
   WHERE club_id = p_club_id AND device_id = p_device_id;
  IF v_player IS NULL THEN RETURN FALSE; END IF;
  UPDATE players SET gender = p_plays_as WHERE id = v_player AND club_id = p_club_id;
  RETURN FOUND;
END $$;
REVOKE ALL ON FUNCTION public.set_my_plays_as(UUID, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.set_my_plays_as(UUID, TEXT, TEXT) TO anon, authenticated;
