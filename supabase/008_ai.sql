-- Badminton Smart Matching — AI Coach (members) and AI session summaries
--
-- Run after 001–007. Safe to re-run.
--
-- The AI itself runs on Cloudflare (Workers AI, functions/api/*). These
-- functions hand it only the numbers it needs, checked here:
-- • coach_input: a member's own games, for their weekly recap. Called with
--   the phone's device key, like the other player-app functions. Other
--   players appear by first name only; no contact details, no weight.
-- • session_summary_input: one session's turnout, games, courts and money,
--   for that club's queue masters and the owner only.
-- • session_ai_notes: the saved summary and social-media post, private to
--   that club's queue masters and the owner (sessions are publicly readable,
--   so the notes live in their own table).

-- ═══════════════════════════════ AI Coach ═══════════════════════════════
CREATE OR REPLACE FUNCTION public.coach_input(p_club_id UUID, p_device_id TEXT)
RETURNS JSONB
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_player UUID := public.device_player(p_club_id, p_device_id);
  v_tz TEXT := coalesce((SELECT time_zone FROM clubs WHERE id = p_club_id), 'Asia/Manila');
  v_today DATE := (NOW() AT TIME ZONE v_tz)::date;
  v_week DATE := date_trunc('week', NOW() AT TIME ZONE v_tz)::date;  -- Monday
  p players%ROWTYPE;
  v_rating_before INTEGER;
  result JSONB;
BEGIN
  IF v_player IS NULL THEN
    RAISE EXCEPTION 'Join the club first (your queue master approves you once)' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM memberships m
                  WHERE m.player_id = v_player AND m.club_id = p_club_id
                    AND v_today BETWEEN m.starts_on AND m.ends_on) THEN
    RAISE EXCEPTION 'AI Coach is a member perk' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO p FROM players WHERE id = v_player;

  -- Rating when this week started (last change before Monday, local time)
  SELECT h.rating INTO v_rating_before
    FROM player_rating_history h
   WHERE h.player_id = v_player AND h.recorded_at < (v_week::timestamp AT TIME ZONE v_tz)
   ORDER BY h.recorded_at DESC LIMIT 1;

  WITH g AS (
    SELECT m.*,
           (v_player = ANY (m.team_a)) AS on_a,
           CASE WHEN v_player = ANY (m.team_a) THEN m.winner = 'A' ELSE m.winner = 'B' END AS won,
           CASE WHEN v_player = ANY (m.team_a) THEN m.score_a ELSE m.score_b END AS pf,
           CASE WHEN v_player = ANY (m.team_a) THEN m.score_b ELSE m.score_a END AS pa,
           CASE WHEN v_player = ANY (m.team_a) THEN m.team_a ELSE m.team_b END AS my_team,
           CASE WHEN v_player = ANY (m.team_a) THEN m.team_b ELSE m.team_a END AS their_team,
           (m.ended_at AT TIME ZONE v_tz)::date AS d,
           extract(hour FROM m.started_at AT TIME ZONE v_tz)::int AS hr,
           extract(epoch FROM m.ended_at - m.started_at) / 60 AS mins
      FROM matches m
     WHERE m.club_id = p_club_id AND m.ended_at IS NOT NULL AND m.winner IS NOT NULL
       AND (v_player = ANY (m.team_a) OR v_player = ANY (m.team_b))
       AND m.ended_at > NOW() - interval '45 days'
  ),
  recent AS (SELECT * FROM g WHERE d > v_today - 30)
  SELECT jsonb_build_object(
    'player_id', v_player,
    'week_start', v_week,
    'player', jsonb_build_object(
      'first_name', split_part(p.name, ' ', 1),
      'level', p.skill_level, 'rating', p.rating, 'streak', p.streak,
      'career_games', p.matches_played, 'career_wins', p.wins,
      'play_style', p.play_style, 'game_types', p.game_types),
    'rating_change_this_week', CASE WHEN v_rating_before IS NULL THEN NULL ELSE p.rating - v_rating_before END,
    'this_week', (SELECT jsonb_build_object(
        'games', count(*), 'wins', count(*) FILTER (WHERE won),
        'points_for', coalesce(sum(pf), 0), 'points_against', coalesce(sum(pa), 0),
        'minutes_played', round(coalesce(sum(mins), 0)),
        'close_games', count(*) FILTER (WHERE abs(pf - pa) <= 3),
        'close_games_won', count(*) FILTER (WHERE abs(pf - pa) <= 3 AND won),
        'days_played', count(DISTINCT d))
      FROM g WHERE d >= v_week),
    'last_week', (SELECT jsonb_build_object('games', count(*), 'wins', count(*) FILTER (WHERE won))
      FROM g WHERE d >= v_week - 7 AND d < v_week),
    'last_30_days', (SELECT jsonb_build_object(
        'games', count(*), 'wins', count(*) FILTER (WHERE won),
        'close_games', count(*) FILTER (WHERE abs(pf - pa) <= 3),
        'close_games_won', count(*) FILTER (WHERE abs(pf - pa) <= 3 AND won),
        'avg_point_margin', round(coalesce(avg(pf - pa), 0)::numeric, 1))
      FROM recent),
    'best_hour_last_30_days', (SELECT jsonb_build_object('hour', lpad(hr::text, 2, '0') || ':00', 'games', n, 'wins', w)
      FROM (SELECT hr, count(*) n, count(*) FILTER (WHERE won) w FROM recent GROUP BY hr
             HAVING count(*) >= 3 ORDER BY count(*) FILTER (WHERE won)::numeric / count(*) DESC, count(*) DESC LIMIT 1) h),
    'partners_last_30_days', (SELECT coalesce(jsonb_agg(x), '[]'::jsonb) FROM (
        SELECT split_part(pl.name, ' ', 1) AS first_name, count(*) AS games, count(*) FILTER (WHERE r.won) AS wins
          FROM recent r CROSS JOIN LATERAL unnest(r.my_team) AS mate(id)
          JOIN players pl ON pl.id = mate.id
         WHERE mate.id <> v_player
         GROUP BY pl.id, pl.name ORDER BY count(*) DESC, count(*) FILTER (WHERE r.won) DESC LIMIT 3) x),
    'opponents_last_30_days', (SELECT coalesce(jsonb_agg(x), '[]'::jsonb) FROM (
        SELECT split_part(pl.name, ' ', 1) AS first_name, count(*) AS games, count(*) FILTER (WHERE r.won) AS my_wins
          FROM recent r CROSS JOIN LATERAL unnest(r.their_team) AS opp(id)
          JOIN players pl ON pl.id = opp.id
         GROUP BY pl.id, pl.name ORDER BY count(*) DESC LIMIT 3) x)
  ) INTO result;
  RETURN result;
END $$;
REVOKE ALL ON FUNCTION public.coach_input(UUID, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.coach_input(UUID, TEXT) TO anon, authenticated;

-- ═══════════════════════════════ Session summaries ═══════════════════════════════
CREATE TABLE IF NOT EXISTS session_ai_notes (
  session_id UUID PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  club_id UUID NOT NULL REFERENCES clubs(id) ON DELETE CASCADE,
  summary TEXT NOT NULL CHECK (char_length(summary) <= 4000),
  post TEXT CHECK (char_length(post) <= 2000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by UUID DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE SET NULL
);
ALTER TABLE session_ai_notes ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "owner and club qms read ai notes" ON session_ai_notes;
CREATE POLICY "owner and club qms read ai notes" ON session_ai_notes FOR SELECT TO authenticated
  USING (public.is_badminton_owner() OR public.is_club_qm(club_id));
-- Written only through save_session_summary below.

CREATE OR REPLACE FUNCTION public.session_summary_input(p_session_id UUID)
RETURNS JSONB
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  s sessions%ROWTYPE;
  v_tz TEXT;
  v_day DATE;
  v_minutes NUMERIC;
  result JSONB;
BEGIN
  SELECT * INTO s FROM sessions WHERE id = p_session_id;
  IF s.id IS NULL THEN
    RAISE EXCEPTION 'Session not found' USING ERRCODE = 'P0002';
  END IF;
  IF NOT (public.is_badminton_owner() OR public.is_club_qm(s.club_id)) THEN
    RAISE EXCEPTION 'Only this club''s queue masters and the owner can see this' USING ERRCODE = '42501';
  END IF;
  v_tz := coalesce((SELECT time_zone FROM clubs WHERE id = s.club_id), 'Asia/Manila');
  v_day := (s.started_at AT TIME ZONE v_tz)::date;
  v_minutes := extract(epoch FROM coalesce(s.ended_at, NOW()) - s.started_at) / 60;

  WITH att AS (
    SELECT DISTINCT x.player_id FROM (
      SELECT sp.player_id FROM session_players sp WHERE sp.session_id = s.id
      UNION
      SELECT unnest(m.team_a || m.team_b) FROM matches m WHERE m.session_id = s.id AND m.ended_at IS NOT NULL
    ) x
  ),
  mem AS (
    SELECT a.player_id,
           EXISTS (SELECT 1 FROM memberships ms
                    WHERE ms.player_id = a.player_id AND ms.club_id = s.club_id
                      AND v_day BETWEEN ms.starts_on AND ms.ends_on) AS is_member
      FROM att a
  ),
  games AS (
    SELECT m.*, extract(epoch FROM m.ended_at - m.started_at) / 60 AS mins,
           extract(hour FROM m.started_at AT TIME ZONE v_tz)::int AS hr
      FROM matches m WHERE m.session_id = s.id AND m.ended_at IS NOT NULL
  ),
  per_player AS (
    SELECT pid, count(*) AS games FROM games CROSS JOIN LATERAL unnest(games.team_a || games.team_b) AS pid GROUP BY pid
  ),
  visits AS (
    SELECT sp.player_id, count(DISTINCT sp.session_id) AS visits_60d
      FROM session_players sp JOIN sessions ss ON ss.id = sp.session_id
     WHERE ss.club_id = s.club_id
       AND ss.started_at > s.started_at - interval '60 days' AND ss.started_at <= s.started_at
     GROUP BY sp.player_id
  ),
  firsts AS (
    SELECT a.player_id FROM att a
     WHERE NOT EXISTS (SELECT 1 FROM session_players sp JOIN sessions ss ON ss.id = sp.session_id
                        WHERE sp.player_id = a.player_id AND ss.club_id = s.club_id AND ss.started_at < s.started_at)
  ),
  cash AS (
    SELECT coalesce(sum(amount) FILTER (WHERE type = 'charge' AND category = 'entrance'), 0) AS entrance,
           coalesce(sum(amount) FILTER (WHERE type = 'charge' AND category = 'shuttle'), 0) AS shuttle,
           coalesce(sum(amount) FILTER (WHERE type = 'payment'), 0) AS collected
      FROM badminton_payments WHERE session_id = s.id
  )
  SELECT jsonb_build_object(
    'session', jsonb_build_object(
      'name', s.name, 'kind', s.kind, 'members_only', s.members_only,
      'date', v_day, 'weekday', to_char(v_day, 'FMDay'),
      'start', to_char(s.started_at AT TIME ZONE v_tz, 'FMHH12:MI AM'),
      'end', CASE WHEN s.ended_at IS NULL THEN NULL ELSE to_char(s.ended_at AT TIME ZONE v_tz, 'FMHH12:MI AM') END,
      'minutes', round(v_minutes), 'courts', s.court_count,
      'entrance_fee', s.entrance_fee, 'member_entrance_fee', s.member_entrance_fee,
      'ended', s.ended_at IS NOT NULL),
    'turnout', jsonb_build_object(
      'players', (SELECT count(*) FROM att),
      'members', (SELECT count(*) FROM mem WHERE is_member),
      'walk_ins', (SELECT count(*) FROM mem WHERE NOT is_member),
      'first_timers', (SELECT count(*) FROM firsts)),
    'games', jsonb_build_object(
      'count', (SELECT count(*) FROM games),
      'avg_minutes', (SELECT round(avg(mins)::numeric, 1) FROM games),
      'longest_minutes', (SELECT round(max(mins)::numeric) FROM games),
      'close_games', (SELECT count(*) FROM games WHERE abs(score_a - score_b) <= 3),
      'avg_games_per_player', (SELECT round(avg(games)::numeric, 1) FROM per_player),
      'court_use_percent', (SELECT CASE WHEN v_minutes > 0 THEN round(100 * coalesce(sum(mins), 0) / (s.court_count * v_minutes)) END FROM games)),
    'games_by_hour', (SELECT coalesce(jsonb_object_agg(lpad(hr::text, 2, '0') || ':00', n), '{}'::jsonb)
      FROM (SELECT hr, count(*) AS n FROM games GROUP BY hr) h),
    'courts', (SELECT coalesce(jsonb_agg(jsonb_build_object('court', c.court, 'games', c.n, 'busy_minutes', round(c.busy)) ORDER BY c.court), '[]'::jsonb)
      FROM (SELECT coalesce(court_id, '?') AS court, count(*) AS n, sum(mins) AS busy FROM games GROUP BY 1) c),
    'money', (SELECT jsonb_build_object('entrance_charged', entrance, 'shuttle_charged', shuttle, 'collected', collected) FROM cash),
    'currency', coalesce((SELECT bs.value #>> '{}' FROM badminton_settings bs WHERE bs.club_id = s.club_id AND bs.key = 'currency'), 'PHP'),
    'court_rent', (SELECT r.rent FROM session_rentals r WHERE r.id = s.id),
    'most_games', (SELECT coalesce(jsonb_agg(x), '[]'::jsonb) FROM (
        SELECT split_part(pl.name, ' ', 1) AS first_name, pp.games
          FROM per_player pp JOIN players pl ON pl.id = pp.pid
         ORDER BY pp.games DESC LIMIT 3) x),
    'membership_candidates', (SELECT coalesce(jsonb_agg(x), '[]'::jsonb) FROM (
        SELECT split_part(pl.name, ' ', 1) AS first_name, v.visits_60d
          FROM mem JOIN visits v ON v.player_id = mem.player_id JOIN players pl ON pl.id = mem.player_id
         WHERE NOT mem.is_member AND v.visits_60d >= 3
         ORDER BY v.visits_60d DESC LIMIT 8) x),
    'rsvp', CASE WHEN s.plan_id IS NULL THEN NULL ELSE (
        SELECT jsonb_build_object('said_going', count(*),
                                  'came', count(*) FILTER (WHERE r.player_id IN (SELECT player_id FROM att)))
          FROM session_rsvps r WHERE r.plan_id = s.plan_id) END,
    'saved', (SELECT jsonb_build_object('summary', n.summary, 'post', n.post, 'created_at', n.created_at)
      FROM session_ai_notes n WHERE n.session_id = s.id)
  ) INTO result;
  RETURN result;
END $$;
REVOKE ALL ON FUNCTION public.session_summary_input(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.session_summary_input(UUID) TO authenticated;

CREATE OR REPLACE FUNCTION public.save_session_summary(p_session_id UUID, p_summary TEXT, p_post TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE v_club UUID;
BEGIN
  SELECT club_id INTO v_club FROM sessions WHERE id = p_session_id AND ended_at IS NOT NULL;
  IF v_club IS NULL THEN
    RAISE EXCEPTION 'Only a finished session gets a summary' USING ERRCODE = 'P0002';
  END IF;
  IF NOT (public.is_badminton_owner() OR public.is_club_qm(v_club)) THEN
    RAISE EXCEPTION 'Only this club''s queue masters and the owner can do this' USING ERRCODE = '42501';
  END IF;
  INSERT INTO session_ai_notes (session_id, club_id, summary, post)
  VALUES (p_session_id, v_club, left(p_summary, 4000), left(p_post, 2000))
  ON CONFLICT (session_id) DO UPDATE
    SET summary = EXCLUDED.summary, post = EXCLUDED.post, created_at = NOW(), created_by = auth.uid();
  RETURN TRUE;
END $$;
REVOKE ALL ON FUNCTION public.save_session_summary(UUID, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.save_session_summary(UUID, TEXT, TEXT) TO authenticated;
