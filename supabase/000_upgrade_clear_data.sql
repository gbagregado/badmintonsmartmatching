-- Badminton Smart Matching — upgrade to multi-club: clear old data
--
-- RUN THIS ONCE, ONLY when upgrading a database created by the single-club
-- version (before clubs existed). Then run 001_schema.sql and 002_security.sql.
-- A brand-new database does not need it.
--
-- DESTRUCTIVE: deletes every row in the badminton tables below (players,
-- matches, queue, payments, requests, ...). Export a backup from the queue
-- manager first (Settings → Export Backup) if you might need the data.
--
-- SHARED PROJECT: only the badminton tables named here are touched. TRUNCATE
-- is not CASCADE, so it fails instead of emptying any other app's table that
-- might reference these.

DO $$
BEGIN
  IF to_regclass('public.clubs') IS NOT NULL THEN
    RAISE EXCEPTION 'The clubs table already exists — this database is already multi-club. Nothing was deleted.';
  END IF;
END $$;

TRUNCATE TABLE
  match_request_invites,
  match_requests,
  player_exclusions,
  join_requests,
  player_devices,
  player_rating_history,
  badminton_payments,
  badminton_settings,
  queue,
  matches,
  courts,
  players
RESTART IDENTITY;
