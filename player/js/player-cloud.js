/**
 * Player Cloud — Supabase queries scoped to the Player PWA
 *
 * Multi-club: after setClub(), every query and subscription is limited to
 * that club. A player has a separate players row (and device link) per club.
 */
const PlayerCloud = (() => {
  const SUPABASE_URL = 'https://uwlmcpcfgoiivzgvnhpa.supabase.co';
  const SUPABASE_KEY = 'sb_publishable_qJPyx2H5VluZlkWyXdUxyg_dctzZgGm';

  let sb = null;
  let clubId = null;

  function setClub(id) { clubId = id || null; }
  const scoped = q => q.eq('club_id', clubId);

  function init() {
    if (window.supabase?.createClient) {
      // Players never sign in; don't read or keep any auth session on this origin.
      sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY, {
        auth: { persistSession: false, autoRefreshToken: false, storageKey: 'bqm-player-auth' },
      });
    }
  }

  /** Connected and a club is chosen. */
  function ready() { return sb !== null && clubId !== null; }

  // ── Clubs ────────────────────────────────────────────────
  /**
   * Look up a club by its code. Returns { club } (null if no such code) or
   * { error } when the lookup itself failed (offline, server error).
   */
  async function findClub(code) {
    if (!sb) return { error: { message: 'No connection' } };
    const { data, error } = await sb.rpc('club_by_code', { p_code: String(code || '').trim().toUpperCase() });
    if (error) return { error };
    const row = Array.isArray(data) ? data[0] : data;
    return { club: row ? { id: row.id, name: row.name, code: row.code } : null };
  }

  // ── Identity ─────────────────────────────────────────────
  async function getLinkedPlayerId(deviceId) {
    if (!ready()) return null;
    const { data } = await scoped(sb.from('player_devices').select('player_id').eq('device_id', deviceId)).maybeSingle();
    return data?.player_id || null;
  }

  /** Is this phone still linked in the club? → { playerId } (null = not linked) or { error } if it couldn't check. */
  async function checkLink(deviceId) {
    if (!ready()) return { error: { message: 'No connection' } };
    const { data, error } = await scoped(sb.from('player_devices').select('player_id').eq('device_id', deviceId)).maybeSingle();
    if (error) return { error };
    return { playerId: data?.player_id || null };
  }

  // ── Feature detection ─────────────────────────────────────
  // Columns and functions from newer migrations may not exist yet. Callers
  // hide the feature instead of failing; each problem is logged once.
  const warned = new Set();
  function warnOnce(what, error) {
    if (warned.has(what)) return;
    warned.add(what);
    console.warn(`[PlayerCloud] ${what} unavailable:`, error?.message || error);
  }
  // PostgREST: function not found / column not in schema cache / undefined column or table
  const isMissing = error => !!error && ['PGRST202', 'PGRST204', 'PGRST200', '42883', '42703', '42P01', 'PGRST205'].includes(error.code);

  // ── Join Requests ─────────────────────────────────────────
  async function submitJoinRequest(deviceId, profile) {
    if (!ready()) return { error: 'Offline' };
    const row = {
      club_id: clubId,
      device_id: deviceId,
      display_name: profile.displayName,
      skill_level: profile.skillLevel,
      contact: profile.contact || null, // moved to a QM-only table by the database
      plays_as: playsAsForCloud(profile.playsAs),
      // weight stays on the phone (calories); no gender identity is asked or sent
      status: 'pending',
      type: 'registration',
    };
    const playProfile = {
      game_types: gameTypesForCloud(profile.gameTypes),
      game_priority: gamePriorityForCloud(profile),
      play_style: playStyleForCloud(profile.playStyle),
      level_source: ['letters', 'category', 'quiz'].includes(profile.levelSource) ? profile.levelSource : null,
    };
    let { data, error } = await sb.from('join_requests').insert({ ...row, ...playProfile }).select().single();
    if (isMissing(error)) {
      // Database without 006: sign up without the play profile
      warnOnce('join_requests play profile columns', error);
      ({ data, error } = await sb.from('join_requests').insert(row).select().single());
    }
    return { data, error };
  }

  /** ['mixed'] / ['same'] → as is; anything else (all-rounder, not answered) → null. */
  function gameTypesForCloud(v) {
    return Array.isArray(v) && v.length === 1 && ['mixed', 'same'].includes(v[0]) ? [v[0]] : null;
  }
  /** Top priority only means something for all-rounders. */
  function gamePriorityForCloud(p) {
    return !gameTypesForCloud(p?.gameTypes) && ['mixed', 'same'].includes(p?.gamePriority) ? p.gamePriority : null;
  }
  function playStyleForCloud(v) { return ['friendly', 'competitive'].includes(v) ? v : null; }

  /** 'M' / 'F' → the doubles side; 'either', 'undisclosed' or no answer → null (fits any slot). */
  function playsAsForCloud(v) { return v === 'M' || v === 'F' ? v : null; }

  /** Change this player's doubles side after approval (005_matching.sql). */
  async function setPlaysAs(deviceId, playsAs) {
    if (!ready()) return false;
    const { data, error } = await sb.rpc('set_my_plays_as', {
      p_club_id: clubId, p_device_id: deviceId, p_plays_as: playsAsForCloud(playsAs),
    });
    if (error) { console.warn('[PlayerCloud] setPlaysAs:', error.message); return false; }
    return !!data;
  }

  /**
   * Change this player's doubles side and play preferences after approval
   * (006). `fields` are cloud values: { playsAs, gameTypes, gamePriority, playStyle }.
   * Without 006 only the doubles side is saved. Returns { ok, full }.
   */
  async function setPlayProfile(deviceId, fields) {
    if (!ready()) return { ok: false };
    const { data, error } = await sb.rpc('set_my_play_profile', {
      p_club_id: clubId, p_device_id: deviceId,
      p_plays_as: fields.playsAs === 'M' || fields.playsAs === 'F' ? fields.playsAs : null,
      p_game_types: gameTypesForCloud(fields.gameTypes),
      p_game_priority: ['mixed', 'same'].includes(fields.gamePriority) && !gameTypesForCloud(fields.gameTypes) ? fields.gamePriority : null,
      p_play_style: playStyleForCloud(fields.playStyle),
    });
    if (isMissing(error)) {
      warnOnce('set_my_play_profile', error);
      return { ok: await setPlaysAs(deviceId, fields.playsAs), full: false };
    }
    if (error) { console.warn('[PlayerCloud] setPlayProfile:', error.message); return { ok: false }; }
    return { ok: !!data, full: true };
  }

  async function submitQueueRequest(deviceId, playerId, displayName, skillLevel) {
    if (!ready()) return { error: 'Offline' };
    // Remove any previous pending queue request from this device first
    await scoped(sb.from('join_requests')
      .delete()
      .eq('device_id', deviceId)
      .eq('type', 'queue_join')
      .eq('status', 'pending'));
    const { data, error } = await sb.from('join_requests').insert({
      club_id: clubId,
      device_id: deviceId,
      player_id: playerId,
      display_name: displayName,
      skill_level: skillLevel,
      status: 'pending',
      type: 'queue_join',
    }).select().single();
    return { data, error };
  }

  async function getMyRequest(deviceId) {
    if (!ready()) return null;
    const { data } = await scoped(sb.from('join_requests')
      .select('*')
      .eq('device_id', deviceId))
      .eq('type', 'registration')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    return data;
  }

  async function getMyQueueRequest(deviceId) {
    if (!ready()) return null;
    const { data } = await scoped(sb.from('join_requests')
      .select('*')
      .eq('device_id', deviceId))
      .eq('type', 'queue_join')
      .eq('status', 'pending')
      .limit(1)
      .maybeSingle();
    return data;
  }

  async function submitLeaveRequest(deviceId, playerId, displayName) {
    if (!ready()) return { error: 'Offline' };
    await scoped(sb.from('join_requests')
      .delete()
      .eq('device_id', deviceId)
      .eq('type', 'queue_leave')
      .eq('status', 'pending'));
    const { data, error } = await sb.from('join_requests').insert({
      club_id: clubId,
      device_id: deviceId,
      player_id: playerId,
      display_name: displayName,
      skill_level: '',
      status: 'pending',
      type: 'queue_leave',
    }).select().single();
    return { data, error };
  }

  // ── Match Requests ─────────────────────────────────────────
  async function createMatchRequest(requesterId, requesterDeviceId, teamA, teamB, inviteDeviceMap) {
    // teamA = [requesterId, partnerId], teamB = [opp1Id, opp2Id]
    // inviteDeviceMap = { playerId: deviceId } for notification
    if (!ready()) return { error: 'Offline' };
    const { data: req, error } = await sb.from('match_requests').insert({
      club_id: clubId,
      requester_id: requesterId,
      requester_device_id: requesterDeviceId,
      team_a: teamA,
      team_b: teamB,
      status: 'pending_accepts',
    }).select().single();
    if (error) return { error };

    // Create invites for non-requester players
    const invitees = [...teamA, ...teamB].filter(id => id !== requesterId);
    const inviteRows = invitees.map(pid => ({
      request_id: req.id,
      player_id: pid,
      device_id: inviteDeviceMap[pid] || null,
      status: 'pending',
    }));
    if (inviteRows.length) {
      const { error: invErr } = await sb.from('match_request_invites').insert(inviteRows);
      if (invErr) return { error: invErr };
    }
    return { data: req };
  }

  async function getMyMatchRequest(playerId) {
    if (!ready()) return null;
    const { data } = await sb.from('match_requests')
      .select('*, match_request_invites(*)')
      .eq('requester_id', playerId)
      .in('status', ['pending_accepts', 'ready'])
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    return data;
  }

  async function getMyInvites(playerId) {
    if (!ready()) return [];
    const { data } = await sb.from('match_request_invites')
      .select('*, match_requests(*)')
      .eq('player_id', playerId)
      .eq('status', 'pending');
    return data || [];
  }

  // PostgREST "function not found" — migration 002 not applied yet.
  const isMissingRpc = error => !!error && (error.code === 'PGRST202' || error.code === '42883');

  async function respondToInvite(inviteId, accept, deviceId) {
    if (!ready()) return { error: 'Offline' };
    // Preferred: server-side function updates the invite and the request status together.
    const { error: rpcError } = await sb.rpc('respond_to_invite', {
      p_invite_id: inviteId, p_accept: accept, p_device_id: deviceId,
    });
    if (!rpcError) return { ok: true };
    if (!isMissingRpc(rpcError)) return { error: rpcError };

    // Fallback for databases without migration 002.
    const status = accept ? 'accepted' : 'declined';
    const { error } = await sb.from('match_request_invites')
      .update({ status, responded_at: new Date().toISOString() })
      .eq('id', inviteId);
    if (error) return { error };

    // Check if all invites for this request are now accepted
    const { data: invite } = await sb.from('match_request_invites').select('request_id').eq('id', inviteId).maybeSingle();
    if (invite?.request_id) {
      if (!accept) {
        // One declined → whole request is rejected
        await sb.from('match_requests').update({ status: 'rejected' }).eq('id', invite.request_id);
      } else {
        // Check if all accepted
        const { data: allInvites } = await sb.from('match_request_invites').select('status').eq('request_id', invite.request_id);
        if (allInvites && allInvites.every(i => i.status === 'accepted')) {
          await sb.from('match_requests').update({ status: 'ready' }).eq('id', invite.request_id);
        }
      }
    }
    return { ok: true };
  }

  async function cancelMatchRequest(requestId, deviceId) {
    if (!ready()) return { error: 'Offline' };
    const { error } = await sb.rpc('cancel_match_request', { p_request_id: requestId, p_device_id: deviceId });
    if (!error) return { ok: true };
    if (!isMissingRpc(error)) return { error };
    const { error: updErr } = await sb.from('match_requests').update({ status: 'rejected' }).eq('id', requestId);
    return updErr ? { error: updErr } : { ok: true };
  }

  function subscribeInvites(playerId, callback) {
    if (!ready()) return null;
    return sb.channel('player-invites-' + playerId)
      .on('postgres_changes', {
        event: '*', schema: 'public', table: 'match_request_invites',
        filter: `player_id=eq.${playerId}`,
      }, callback)
      .subscribe();
  }

  function subscribeMatchRequest(requestId, callback) {
    if (!ready()) return null;
    return sb.channel('matchreq-' + requestId)
      .on('postgres_changes', {
        event: 'UPDATE', schema: 'public', table: 'match_requests',
        filter: `id=eq.${requestId}`,
      }, callback)
      .subscribe();
  }

  // ── Exclusion requests (private: only through functions, 006) ──
  /**
   * This phone's "prefer not to be matched with" requests:
   * { available, rows: [{ excluded_player_id, reason, note, status, created_at }] }.
   */
  async function getExclusions(deviceId) {
    if (!ready()) return { available: false, rows: [] };
    const { data, error } = await sb.rpc('my_exclusions', { p_club_id: clubId, p_device_id: deviceId });
    if (error) { warnOnce('my_exclusions', error); return { available: false, rows: [] }; }
    return { available: true, rows: Array.isArray(data) ? data : [] };
  }

  async function requestExclusion(deviceId, excludedId, reason, note) {
    if (!ready()) return { error: { message: 'No connection' } };
    const { data, error } = await sb.rpc('request_exclusion', {
      p_club_id: clubId, p_device_id: deviceId, p_excluded_id: excludedId,
      p_reason: reason, p_note: note ? String(note).slice(0, 200) : null,
    });
    return { data, error };
  }

  async function withdrawExclusion(deviceId, excludedId) {
    if (!ready()) return { error: { message: 'No connection' } };
    const { error } = await sb.rpc('withdraw_exclusion', {
      p_club_id: clubId, p_device_id: deviceId, p_excluded_id: excludedId,
    });
    return { error };
  }

  // ── Memberships (006) ──────────────────────────────────────
  const firstRow = data => (Array.isArray(data) ? data[0] : data) || null;

  /** { available, membership: { plan, starts_on, ends_on, active } | null } */
  async function getMyMembership(deviceId) {
    if (!ready()) return { available: false, membership: null };
    const { data, error } = await sb.rpc('my_membership', { p_club_id: clubId, p_device_id: deviceId });
    if (error) { warnOnce('my_membership', error); return { available: false, membership: null }; }
    return { available: true, membership: firstRow(data) };
  }

  /** Map player_id → member_until ('YYYY-MM-DD') for today's members; null if unavailable. */
  async function getMemberBadges() {
    if (!ready()) return null;
    const { data, error } = await sb.rpc('club_member_badges', { p_club_id: clubId });
    if (error) { warnOnce('club_member_badges', error); return null; }
    return new Map((data || []).map(r => [r.player_id, r.member_until]));
  }

  /** The owner's membership offer JSON, or null. */
  async function getMemberOffer() {
    if (!ready()) return null;
    const { data, error } = await sb.rpc('club_member_offer', { p_club_id: clubId });
    if (error) { warnOnce('club_member_offer', error); return null; }
    return data && typeof data === 'object' ? data : null;
  }

  /** { sessions_attended, entrance_paid, member_price, games_played } over the last p_days, or null. */
  async function getVisitSummary(deviceId, days = 60) {
    if (!ready()) return null;
    const { data, error } = await sb.rpc('my_visit_summary', { p_club_id: clubId, p_device_id: deviceId, p_days: days });
    if (error) { warnOnce('my_visit_summary', error); return null; }
    return firstRow(data);
  }

  // ── Player accounts (007) ──────────────────────────────────
  // Not Supabase Auth: a login ID + password that stores this phone's device
  // key and profile, so another phone can sign in and get both back.
  // Creating or signing in returns a secret token; only it can update the account.
  let _accounts = null; // Promise<boolean>, cached

  /** Does the database have player accounts? (A harmless probe: updates no row.) */
  function accountsSupported() {
    if (!sb) return Promise.resolve(false);
    if (!_accounts) {
      _accounts = sb.rpc('save_player_profile', { p_token: 'probe-no-such-token', p_profile: null })
        .then(({ error }) => {
          if (error) { warnOnce('player accounts', error); return false; }
          return true;
        }, () => false);
    }
    return _accounts;
  }

  /** → { login, token } or { error } */
  async function createAccount(login, password, deviceKey, profile) {
    if (!sb) return { error: { message: 'No connection' } };
    const { data, error } = await sb.rpc('create_player_account', {
      p_login: login, p_password: password, p_device_key: deviceKey, p_profile: profile,
    });
    if (error) return { error };
    const row = firstRow(data);
    if (!row?.login) return { error: { code: 'P0000', message: "Couldn't create your account. Please try again." } };
    return { login: row.login, token: row.token || null };
  }

  /** → { account: { device_key, profile, login, token } } — account null = wrong login or password — or { error } */
  async function signIn(login, password) {
    if (!sb) return { error: { message: 'No connection' } };
    const { data, error } = await sb.rpc('sign_in_player', { p_login: login, p_password: password });
    if (error) return { error };
    return { account: firstRow(data) };
  }

  /** Keep the account's copy of the profile up to date; errors are ignored. */
  async function saveAccountProfile(token, profile) {
    if (!sb || !token) return false;
    const { data, error } = await sb.rpc('save_player_profile', { p_token: token, p_profile: profile });
    if (error) { warnOnce('save_player_profile', error); return false; }
    return !!data;
  }

  // ── RSVPs (007) ───────────────────────────────────────────
  /** [{ player_id, name, is_member, status, list_position, rsvp_at }] or null if unavailable. */
  async function getRsvpList(planId) {
    if (!sb) return null;
    const { data, error } = await sb.rpc('plan_rsvp_list', { p_plan_id: planId });
    if (error) { warnOnce('plan_rsvp_list', error); return null; }
    return data || [];
  }

  /** Map plan_id → { status, list_position }, or null if unavailable. */
  async function getMyRsvps(deviceId) {
    if (!ready()) return null;
    const { data, error } = await sb.rpc('my_rsvps', { p_club_id: clubId, p_device_id: deviceId });
    if (error) { warnOnce('my_rsvps', error); return null; }
    return new Map((data || []).map(r => [r.plan_id, { status: r.status, list_position: r.list_position }]));
  }

  /** → { status: 'going' | 'waitlist' } or { error } (server messages are written for players) */
  async function rsvpSession(deviceId, planId) {
    if (!ready()) return { error: { message: 'No connection' } };
    const { data, error } = await sb.rpc('rsvp_session', { p_club_id: clubId, p_device_id: deviceId, p_plan_id: planId });
    return error ? { error } : { status: data };
  }

  async function cancelRsvp(deviceId, planId) {
    if (!ready()) return { error: { message: 'No connection' } };
    const { error } = await sb.rpc('cancel_rsvp', { p_club_id: clubId, p_device_id: deviceId, p_plan_id: planId });
    return { error };
  }

  // ── Sessions ──────────────────────────────────────────────
  /** Planned sessions from 12 h ago to 14 days ahead (not cancelled); null if unavailable. */
  async function getUpcomingSessions() {
    if (!ready()) return null;
    const now = Date.now();
    const { data, error } = await scoped(sb.from('session_plans')
      .select('*'))  // * : max_players / members_first (007) when present
      .eq('cancelled', false)
      .gte('starts_at', new Date(now - 12 * 3600000).toISOString())
      .lte('starts_at', new Date(now + 14 * 86400000).toISOString())
      .order('starts_at', { ascending: true })
      .limit(20);
    if (error) { warnOnce('session_plans', error); return null; }
    return data || [];
  }

  /** The club's open session (ended_at is null), or null. */
  async function getOpenSession() {
    if (!ready()) return null;
    const { data, error } = await scoped(sb.from('sessions').select('*'))
      .is('ended_at', null)
      .order('started_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) { warnOnce('sessions', error); return null; }
    return data || null;
  }

  // ── Device lookup (for invite notifications) ───────────────
  async function getPlayerDevices(playerIds) {
    if (!ready()) return {};
    const { data } = await scoped(sb.from('player_devices').select('player_id, device_id').in('player_id', playerIds));
    const map = {};
    for (const row of (data || [])) map[row.player_id] = row.device_id;
    return map;
  }

  // ── Settings ──────────────────────────────────────────────
  /** Currency code chosen by the queue master, or null if unavailable. */
  async function getCurrency() {
    if (!ready()) return null;
    const { data, error } = await scoped(sb.from('badminton_settings')
      .select('value').eq('key', 'currency')).maybeSingle();
    if (error || !data) return null;
    return typeof data.value === 'string' ? data.value : null;
  }

  // ── Player data ───────────────────────────────────────────
  async function getPlayer(playerId) {
    if (!ready()) return null;
    const { data } = await scoped(sb.from('players').select('*').eq('id', playerId)).maybeSingle();
    return data;
  }

  async function getAllPlayers() {
    if (!ready()) return [];
    const { data } = await scoped(sb.from('players').select('id,name,skill_level,rating'));
    return data || [];
  }

  // ── Queue ─────────────────────────────────────────────────
  async function getQueue() {
    if (!ready()) return [];
    const { data } = await scoped(sb.from('queue')
      .select('player_id, position, queued_at, games_played_today'))
      .order('position', { ascending: true });
    return data || [];
  }

  // ── Matches ───────────────────────────────────────────────
  async function getActiveMatches() {
    if (!ready()) return [];
    const { data } = await scoped(sb.from('matches')
      .select('*'))
      .eq('is_active', true);
    return data || [];
  }

  async function getPlayerMatches(playerId) {
    if (!ready()) return [];
    // matches where player is in team_a or team_b arrays
    const { data } = await scoped(sb.from('matches')
      .select('*'))
      .eq('is_active', false)
      .or(`team_a.cs.{"${playerId}"},team_b.cs.{"${playerId}"}`)
      .order('ended_at', { ascending: false })
      .limit(100);
    return data || [];
  }

  async function getRecentFinishedMatches(limit = 20) {
    if (!ready()) return [];
    const { data } = await scoped(sb.from('matches')
      .select('team_a, team_b, is_active, started_at, ended_at'))
      .eq('is_active', false)
      .order('ended_at', { ascending: false })
      .limit(limit);
    return data || [];
  }

  async function getCompletedMatchCount() {
    if (!ready()) return 0;
    const { count } = await scoped(sb.from('matches').select('*', { count: 'exact', head: true })).eq('is_active', false);
    return count || 0;
  }

  // ── Rating history ────────────────────────────────────────
  async function getRatingHistory(playerId) {
    if (!ready()) return [];
    const { data } = await sb.from('player_rating_history')
      .select('rating, recorded_at')
      .eq('player_id', playerId)
      .order('recorded_at', { ascending: true })
      .limit(50);
    return data || [];
  }

  // ── Realtime subscriptions ────────────────────────────────
  /** This club's inserts/updates; deletes can't be filtered by realtime, so any delete triggers a re-read. */
  function subscribeTable(table, callback) {
    if (!ready()) return null;
    const filter = `club_id=eq.${clubId}`;
    return sb.channel(`player-${table}-${clubId}`)
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table, filter }, callback)
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table, filter }, callback)
      .on('postgres_changes', { event: 'DELETE', schema: 'public', table }, callback)
      .subscribe();
  }

  function subscribeQueue(callback) { return subscribeTable('queue', callback); }
  function subscribeMatches(callback) { return subscribeTable('matches', callback); }

  function subscribeJoinRequest(deviceId, callback) {
    if (!ready()) return null;
    return sb.channel('player-request-' + deviceId)
      .on('postgres_changes', {
        event: 'UPDATE', schema: 'public', table: 'join_requests',
        filter: `device_id=eq.${deviceId}`,
      }, callback)
      .subscribe();
  }

  function subscribeQueueRequest(deviceId, callback) {
    if (!ready()) return null;
    return sb.channel('player-qrequest-' + deviceId)
      .on('postgres_changes', {
        event: '*', schema: 'public', table: 'join_requests',
        filter: `device_id=eq.${deviceId}`,
      }, callback)
      .subscribe();
  }

  return {
    init, ready, setClub, findClub,
    getLinkedPlayerId, checkLink,
    submitJoinRequest, getMyRequest, setPlaysAs, setPlayProfile, playsAsForCloud,
    gameTypesForCloud, gamePriorityForCloud, playStyleForCloud,
    submitQueueRequest, getMyQueueRequest, submitLeaveRequest,
    createMatchRequest, getMyMatchRequest, getMyInvites, respondToInvite,
    cancelMatchRequest, subscribeInvites, subscribeMatchRequest,
    getExclusions, requestExclusion, withdrawExclusion, getPlayerDevices,
    getMyMembership, getMemberBadges, getMemberOffer, getVisitSummary,
    getUpcomingSessions, getOpenSession,
    accountsSupported, createAccount, signIn, saveAccountProfile,
    getRsvpList, getMyRsvps, rsvpSession, cancelRsvp,
    getPlayer, getAllPlayers, getCurrency,
    getQueue, getActiveMatches, getPlayerMatches, getCompletedMatchCount, getRecentFinishedMatches,
    getRatingHistory,
    subscribeQueue, subscribeMatches, subscribeJoinRequest, subscribeQueueRequest,
  };
})();
