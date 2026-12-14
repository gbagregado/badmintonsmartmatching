/**
 * Supabase Cloud Layer
 * Wraps Supabase client for all CRUD + real-time subscriptions.
 *
 * Writes are row-level (insert / update / upsert / delete of the rows that
 * changed). Nothing here deletes a whole table except an explicit, confirmed
 * reset (pushAll with { prune: true }).
 *
 * Multi-club: every row belongs to a club (club_id). Nothing syncs until a
 * club is chosen with setClub(); every read, write, prune and realtime
 * subscription is then limited to that club. Writes require a signed-in
 * queue master of that club (supabase/002_security.sql).
 */
const Cloud = (() => {
  const SUPABASE_URL = 'https://uwlmcpcfgoiivzgvnhpa.supabase.co';
  const SUPABASE_KEY = 'sb_publishable_qJPyx2H5VluZlkWyXdUxyg_dctzZgGm';

  // The Supabase project is shared with another app that owns tables named
  // "settings" (and could add "payments"), so ours are prefixed.
  const T = { settings: 'badminton_settings', payments: 'badminton_payments' };

  let supabase = null;
  let connected = false;
  let club = null; // { id, name, code } — the club this device manages
  let currentUser = null;
  let _onChangeCallback = null;
  let _onRequestsCallback = null;
  let _onErrorCallback = null;
  let _onAuthCallback = null;
  let _onRsvpCallback = null;
  let _channel = null;
  let _channel2 = null;

  async function init() {
    try {
      if (typeof window.supabase !== 'undefined' && window.supabase.createClient) {
        supabase = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY, {
          // Own storage key so the QM session is never picked up by the player app
          // (both apps are served from the same origin).
          auth: { storageKey: 'bqm-queue-master-auth', persistSession: true },
        });
        supabase.auth.onAuthStateChange((_event, session) => {
          currentUser = session?.user || null;
          if (_onAuthCallback) _onAuthCallback(currentUser);
        });
        const { data } = await supabase.auth.getSession();
        currentUser = data?.session?.user || null;
        return await testConnection();
      }
      console.warn('[Cloud] Supabase client not loaded, using localStorage only');
    } catch (e) {
      console.warn('[Cloud] Init failed:', e.message);
    }
    return false;
  }

  async function testConnection() {
    if (!supabase) return false;
    try {
      // players always exists (unlike badminton_settings before 001_schema.sql is run)
      const { error } = await supabase.from('players').select('id').limit(1);
      if (error) throw error;
      connected = true;
      console.log('[Cloud] ✓ Connected to Supabase');
      return true;
    } catch (e) {
      connected = false;
      console.warn('[Cloud] ✗ Supabase unreachable, using localStorage:', e.message);
      return false;
    }
  }

  /** Reachable and a club is selected: club data can be read and written. */
  function isConnected() { return connected && supabase !== null && club !== null; }
  /** Reachable, whether or not a club is selected. */
  function isOnline() { return connected && supabase !== null; }

  function getClub() { return club; }
  /** Select the club to sync (or null). Drops the realtime channel of the previous club. */
  function setClub(next) {
    if ((next?.id || null) === (club?.id || null)) { club = next; return; }
    unsubscribe();
    club = next ? { id: next.id, name: next.name, code: next.code } : null;
  }

  // Every row this app writes carries the club; every query is limited to it.
  const withClub = row => ({ ...row, club_id: club.id });
  const scoped = q => q.eq('club_id', club.id);

  function onChange(callback) { _onChangeCallback = callback; }
  function onRequestsChange(callback) { _onRequestsCallback = callback; }
  function onError(callback) { _onErrorCallback = callback; }
  function onAuthChange(callback) { _onAuthCallback = callback; }
  function onRsvpChange(callback) { _onRsvpCallback = callback; }

  /** Table doesn't exist, or the API's schema cache doesn't know it yet. */
  function isMissingTable(error) {
    return !!error && (error.code === 'PGRST205' || error.code === '42P01'
      || /could not find the table|does not exist/i.test(error.message || ''));
  }

  const _missingTablesReported = new Set();
  /** Report a missing optional table once per session; returns true so syncs carry on. */
  function missingTable(table, error) {
    console.warn(`[Cloud] table "${table}" not available:`, error.message);
    if (!_missingTablesReported.has(table)) {
      _missingTablesReported.add(table);
      fail(`${table} table missing — run supabase/001_schema.sql`, error);
    }
    return true;
  }

  /** Report a failed write; returns false so callers can `return fail(...)`. */
  function fail(label, error) {
    console.error(`[Cloud] ${label}:`, error);
    if (_onErrorCallback) _onErrorCallback(label, error);
    return false;
  }

  // ── Auth (queue master) ──────────────────────────────
  function getUser() { return currentUser; }

  /** The signed-in queue master's access token (for the AI functions), or null. */
  async function getAccessToken() {
    if (!supabase || !currentUser) return null;
    const { data } = await supabase.auth.getSession();
    return data?.session?.access_token || null;
  }

  async function signIn(email, password) {
    if (!supabase) return { error: { message: 'Supabase not loaded' } };
    const { data, error } = await supabase.auth.signInWithPassword({ email, password });
    if (!error) currentUser = data.user;
    return { error };
  }

  /** New queue-master account. session is null when the project asks to confirm the email first. */
  async function signUp(email, password) {
    if (!supabase) return { error: { message: 'Supabase not loaded' } };
    const { data, error } = await supabase.auth.signUp({ email, password });
    if (!error && data.session) currentUser = data.user;
    return { error, session: data?.session || null };
  }

  async function signOut() {
    if (!supabase) return;
    await supabase.auth.signOut();
    currentUser = null;
  }

  /** Clubs the signed-in user is a queue master of (RLS returns only those). */
  async function getMyClubs() {
    if (!supabase || !currentUser) return [];
    // Through club_qms: the court owner can read every club, but runs only these
    const { data, error } = await supabase.from('club_qms')
      .select('clubs(id, name, code)').eq('user_id', currentUser.id);
    if (error) {
      if (isMissingTable(error)) missingTable('clubs', error);
      else console.error('[Cloud] getMyClubs:', error);
      return [];
    }
    return (data || []).map(r => r.clubs).filter(Boolean)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  // ── Upsert helper ────────────────────────────────────
  /**
   * Insert-or-update rows keyed by `key`. Uses a single ON CONFLICT upsert;
   * if the database reports no matching unique constraint (42P10 — seen on
   * the live settings table), falls back to update-then-insert per row.
   * @returns {Promise<{error: object|null}>}
   */
  async function upsertRows(table, rows, key) {
    if (rows.length === 0) return { error: null };
    const { error } = await supabase.from(table).upsert(rows, { onConflict: key });
    if (!error || error.code !== '42P10') return { error };

    console.warn(`[Cloud] ${table}: no unique constraint on "${key}" — using update/insert per row`);
    const keys = key.split(',');
    for (const row of rows) {
      let q = supabase.from(table).update(row);
      for (const k of keys) q = q.eq(k, row[k]);
      const { data, error: updErr } = await q.select(keys[0]);
      if (updErr) return { error: updErr };
      if (data && data.length) continue;
      const { error: insErr } = await supabase.from(table).insert(row);
      if (insErr) return { error: insErr };
    }
    return { error: null };
  }

  // ── Players ──────────────────────────────────────────
  async function getPlayers() {
    if (!isConnected()) return null;
    const { data, error } = await scoped(supabase
      .from('players')
      .select('*'))
      .order('rating', { ascending: false });
    if (error) { console.error('[Cloud] getPlayers:', error); return null; }
    return data.map(mapPlayerFromDB);
  }

  async function addPlayer(player) {
    if (!isConnected()) return null;
    const row = mapPlayerToDB(player);
    const { error } = await upsertRows('players', [row], 'id');
    if (error) { fail('addPlayer', error); return null; }
    return player;
  }

  async function updatePlayer(id, changes) {
    if (!isConnected()) return false;
    const row = {};
    if ('name' in changes) row.name = changes.name;
    if ('rating' in changes) row.rating = changes.rating;
    if ('skillLevel' in changes) row.skill_level = changes.skillLevel;
    if ('gender' in changes) row.gender = changes.gender || null;
    if ('gameTypes' in changes) row.game_types = changes.gameTypes || null;
    if ('gamePriority' in changes) row.game_priority = changes.gamePriority || null;
    if ('playStyle' in changes) row.play_style = changes.playStyle || null;
    if ('levelSource' in changes) row.level_source = changes.levelSource || null;
    if ('matchesPlayed' in changes) row.matches_played = changes.matchesPlayed;
    if ('wins' in changes) row.wins = changes.wins;
    if ('losses' in changes) row.losses = changes.losses;
    if ('totalPointsScored' in changes) row.total_points_scored = changes.totalPointsScored;
    if ('totalPointsLost' in changes) row.total_points_lost = changes.totalPointsLost;
    if ('streak' in changes) row.streak = changes.streak;
    if ('lastMatchAt' in changes) row.last_match_at = changes.lastMatchAt ? new Date(changes.lastMatchAt).toISOString() : null;
    if (Object.keys(row).length === 0) return true;
    const { error } = await scoped(supabase.from('players').update(row).eq('id', id));
    if (error) return fail('updatePlayer', error);
    return true;
  }

  async function removePlayer(id) {
    if (!isConnected()) return false;
    const { error } = await scoped(supabase.from('players').delete().eq('id', id));
    if (error) return fail('removePlayer', error);
    return true;
  }

  /** Upsert players. Columns not sent (e.g. balance) are left untouched. */
  async function upsertPlayerBatch(players) {
    if (!isConnected()) return false;
    if (players.length === 0) return true;
    const rows = players.map(mapPlayerToDB);
    const { error } = await upsertRows('players', rows, 'id');
    if (error) return fail('upsertPlayerBatch', error);
    return true;
  }

  // ── Courts ───────────────────────────────────────────
  async function getCourts() {
    if (!isConnected()) return null;
    const { data, error } = await scoped(supabase.from('courts').select('*'));
    if (error) { console.error('[Cloud] getCourts:', error); return null; }
    return data
      .map(c => ({ id: c.id, name: c.name, status: c.status, currentMatchId: c.current_match_id }))
      .sort((a, b) => courtNumber(a.id) - courtNumber(b.id));
  }

  function courtNumber(id) {
    const n = parseInt(String(id).replace(/\D/g, ''), 10);
    return isNaN(n) ? 0 : n;
  }

  /** Make the courts table match `courts`: upsert those, delete any others. */
  async function setCourts(courts) {
    if (!isConnected()) return false;
    const rows = courts.map(c => withClub({
      id: c.id,
      name: c.name,
      status: c.status,
      current_match_id: c.currentMatchId,
    }));
    if (rows.length) {
      const { error } = await upsertRows('courts', rows, 'club_id,id');
      if (error) return fail('setCourts', error);
    }
    return deleteMissing('courts', 'id', courts.map(c => c.id));
  }

  async function updateCourt(id, changes) {
    if (!isConnected()) return false;
    const row = {};
    if ('status' in changes) row.status = changes.status;
    if ('currentMatchId' in changes) row.current_match_id = changes.currentMatchId;
    const { error } = await scoped(supabase.from('courts').update(row).eq('id', id));
    if (error) return fail('updateCourt', error);
    return true;
  }

  // ── Queue ────────────────────────────────────────────
  async function getQueue() {
    if (!isConnected()) return null;
    const { data, error } = await scoped(supabase
      .from('queue')
      .select('player_id, queued_at, games_played_today'))
      .order('position');
    if (error) { console.error('[Cloud] getQueue:', error); return null; }
    return data.map(r => ({
      id: r.player_id,
      joinedAt: new Date(r.queued_at).getTime(),
      gamesPlayedToday: r.games_played_today || 0,
    }));
  }

  function queueRow(entry, position) {
    return {
      club_id: club.id,
      player_id: typeof entry === 'string' ? entry : entry.id,
      position,
      queued_at: entry.joinedAt ? new Date(entry.joinedAt).toISOString() : new Date().toISOString(),
      games_played_today: entry.gamesPlayedToday || 0,
    };
  }

  /**
   * Make the queue table match `queueEntries` (order = position).
   * Upserts first, then removes rows no longer present, so the table is never
   * empty in between (players watching the queue don't see it flash empty).
   */
  async function setQueue(queueEntries) {
    if (!isConnected()) return false;
    const rows = queueEntries.map((entry, i) => queueRow(entry, i));
    if (rows.length) {
      const { error } = await upsertRows('queue', rows, 'player_id');
      if (error) return fail('setQueue', error);
    }
    return deleteMissing('queue', 'player_id', rows.map(r => r.player_id));
  }

  /** Append one entry or an array of entries to the end of the queue (one round trip for positions). */
  async function enqueue(queueEntries) {
    if (!isConnected()) return false;
    const entries = Array.isArray(queueEntries) ? queueEntries : [queueEntries];
    if (entries.length === 0) return true;
    const { data, error: posErr } = await scoped(supabase.from('queue').select('position'))
      .order('position', { ascending: false }).limit(1);
    if (posErr) return fail('enqueue', posErr);
    const nextPos = data && data.length > 0 ? data[0].position + 1 : 0;
    const rows = entries.map((e, i) => queueRow(e, nextPos + i));
    const { error } = await upsertRows('queue', rows, 'player_id');
    if (error) return fail('enqueue', error);
    return true;
  }

  async function dequeue(playerIds) {
    if (!isConnected()) return false;
    const ids = Array.isArray(playerIds) ? playerIds : [playerIds];
    if (ids.length === 0) return true;
    const { error } = await scoped(supabase.from('queue').delete().in('player_id', ids));
    if (error) return fail('dequeue', error);
    return true;
  }

  async function clearQueue() {
    return deleteMissing('queue', 'player_id', []);
  }

  // ── Matches ──────────────────────────────────────────
  async function getActiveMatches() {
    if (!isConnected()) return null;
    const { data, error } = await scoped(supabase
      .from('matches')
      .select('*'))
      .eq('is_active', true)
      .order('started_at');
    if (error) { console.error('[Cloud] getActiveMatches:', error); return null; }
    return data.map(mapMatchFromDB);
  }

  async function getMatchHistory(limit = 50) {
    if (!isConnected()) return null;
    const { data, error } = await scoped(supabase
      .from('matches')
      .select('*'))
      .eq('is_active', false)
      .order('ended_at', { ascending: false })
      .limit(limit);
    if (error) { console.error('[Cloud] getMatchHistory:', error); return null; }
    return data.map(mapMatchFromDB);
  }

  async function createMatch(match) {
    if (!isConnected()) return null;
    const row = mapMatchToDB({ ...match, isActive: true });
    const { data, error } = await supabase.from('matches').insert(row).select().single();
    if (error) { fail('createMatch', error); return null; }
    return mapMatchFromDB(data);
  }

  async function finishMatch(id, scoreA, scoreB, winner, endedAt) {
    if (!isConnected()) return false;
    const { error } = await supabase.from('matches').update({
      score_a: scoreA,
      score_b: scoreB,
      winner,
      is_active: false,
      ended_at: new Date(endedAt || Date.now()).toISOString(),
    }).eq('id', id).eq('club_id', club.id);
    if (error) return fail('finishMatch', error);
    return true;
  }

  /** Remove an active match that was cancelled (never part of history). */
  async function deleteMatch(id) {
    if (!isConnected()) return false;
    const { error } = await scoped(supabase.from('matches').delete().eq('id', id).eq('is_active', true));
    if (error) return fail('deleteMatch', error);
    return true;
  }

  // ── Settings ─────────────────────────────────────────
  async function getSettings() {
    if (!isConnected()) return null;
    const { data, error } = await scoped(supabase.from(T.settings).select('key, value'));
    if (error) { console.error('[Cloud] getSettings:', error); return null; }
    const settings = {};
    for (const row of data) settings[row.key] = row.value;
    return settings;
  }

  async function updateSettings(changes) {
    if (!isConnected()) return false;
    const rows = [];
    for (const [key, value] of Object.entries(changes)) {
      // value is NOT NULL in the table; NaN/undefined would be sent as null
      if (value === null || value === undefined || (typeof value === 'number' && !Number.isFinite(value))) {
        console.warn(`[Cloud] updateSettings: skipping empty setting "${key}"`);
        continue;
      }
      rows.push(withClub({ key, value }));
    }
    if (rows.length === 0) return true;
    const { error } = await upsertRows(T.settings, rows, 'club_id,key');
    if (isMissingTable(error)) return missingTable(T.settings, error); // kept on this device
    if (error) return fail('updateSettings', error);
    return true;
  }

  // ── Payments ─────────────────────────────────────────
  async function getPayments() {
    if (!isConnected()) return null;
    const { data, error } = await scoped(supabase.from(T.payments).select('*')).order('created_at');
    if (error) {
      // Table not created yet (001_schema.sql not run) → keep local payments.
      console.warn('[Cloud] getPayments:', error.message);
      return null;
    }
    return data.map(mapPaymentFromDB);
  }

  function mapPaymentFromDB(r) {
    return {
      id: r.id,
      playerId: r.player_id,
      matchId: r.match_id,
      sessionId: r.session_id || null,
      amount: Number(r.amount),
      type: r.type,
      category: r.category || (r.type === 'payment' ? 'payment' : 'shuttle'),
      note: r.note,
      createdAt: new Date(r.created_at).getTime(),
    };
  }

  async function addPayments(payments) {
    if (!isConnected()) return false;
    if (payments.length === 0) return true;
    const rows = payments.map(p => withClub({
      id: p.id,
      player_id: p.playerId,
      match_id: p.matchId || null,
      amount: p.amount,
      type: p.type,
      note: p.note || null,
      created_at: new Date(p.createdAt).toISOString(),
      // Only sent when set, so the ledger still syncs before 003_sessions.sql is run
      ...(p.sessionId ? { session_id: p.sessionId } : {}),
      ...(p.category && p.category !== 'shuttle' && p.category !== 'payment' ? { category: p.category } : {}),
    }));
    const { error } = await upsertRows(T.payments, rows, 'id');
    if (isMissingTable(error)) return missingTable(T.payments, error); // ledger stays on this device
    if (error) return fail('addPayments', error);
    return true;
  }

  async function syncPlayerBalance(playerId, balance) {
    if (!isConnected()) return false;
    const { error } = await scoped(supabase.from('players')
      .update({ balance: Math.max(0, parseFloat(balance.toFixed(2))) })
      .eq('id', playerId));
    if (error) return fail('syncPlayerBalance', error);
    return true;
  }

  // ── Full Sync ────────────────────────────────────────
  async function pullAll() {
    if (!isConnected()) return null;
    const [players, courts, queue, activeMatches, matchHistory, settings, payments, sessionState] = await Promise.all([
      getPlayers(),
      getCourts(),
      getQueue(),
      getActiveMatches(),
      getMatchHistory(200),
      getSettings(),
      getPayments(),
      getSessionState(),
    ]);
    // Any failed read → don't overwrite local data with a partial snapshot
    if (!players || !courts || !queue || !activeMatches || !matchHistory) return null;
    const [exclusions, memberships, sessionPlans] = await Promise.all([
      getExclusionsMap(players.map(p => p.id)),
      getMemberships(),
      getSessionPlans(),
    ]);
    return {
      settings: settings || {},
      players,
      courts,
      queue,
      activeMatches,
      matches: matchHistory,
      payments, // null = no cloud payments table yet
      // undefined fields = no sessions tables yet (003_sessions.sql not run)
      schedules: sessionState?.schedules,
      session: sessionState ? sessionState.session : undefined,
      attendance: sessionState?.attendance,
      exclusions, // null = couldn't read them → keep local
      memberships,  // undefined = table missing (006 not run) → keep local
      sessionPlans,
    };
  }

  /**
   * Make the cloud match local data, one table at a time, stopping at the first error.
   * Rows are upserted; nothing is deleted unless `prune` is set (used only for
   * an explicit reset / import / demo load the queue master has confirmed).
   */
  async function pushAll(db, { prune = false } = {}) {
    if (!isConnected()) return false;
    try {
      const ok = (await upsertPlayerBatch(db.players))
        && (await pushSessionState(db))
        && (await upsertMatches([
          ...db.activeMatches.map(m => mapMatchToDB({ ...m, isActive: true })),
          ...db.matches.map(m => mapMatchToDB({ ...m, isActive: false })),
        ]))
        && (await setCourts(db.courts))
        && (await setQueue(db.queue))
        && (await updateSettings(db.settings))
        && (await addPayments(db.payments || []));
      if (!ok) return false;

      if (prune) {
        const matchIds = [...db.activeMatches, ...db.matches].map(m => m.id);
        const pruned = (await deleteMissing('matches', 'id', matchIds))
          && (await deleteMissing(T.payments, 'id', (db.payments || []).map(p => p.id)))
          && (await deleteMissing('sessions', 'id', db.session ? [db.session.id] : []))
          && (await deleteMissing('schedules', 'id', (db.schedules || []).map(s => s.id)))
          && (await deleteMissing('players', 'id', db.players.map(p => p.id)));
        if (!pruned) return false;
      }
      console.log('[Cloud] ✓ Full push complete');
      return true;
    } catch (e) {
      fail('pushAll', e);
      return false;
    }
  }

  /** Schedules and the open session (sessions must exist before matches/payments point at them). */
  async function pushSessionState(db) {
    for (const s of db.schedules || []) {
      if (!(await saveSchedule(s))) return false;
    }
    if (db.session) {
      const { error } = await upsertRows('sessions', [sessionToDB(db.session)], 'id');
      if (isMissingTable(error)) return missingTable('sessions', error);
      if (error) return fail('push session', error);
      if (!(await addAttendance(db.session.id, db.attendance || []))) return false;
    }
    return true;
  }

  async function upsertMatches(rows) {
    if (rows.length === 0) return true;
    const { error } = await upsertRows('matches', rows, 'id');
    if (error) return fail('upsertMatches', error);
    return true;
  }

  /** Delete rows of `table` whose `key` is not in `keep`. */
  async function deleteMissing(table, key, keep) {
    let q = scoped(supabase.from(table).delete());
    q = keep.length
      ? q.not(key, 'in', `(${keep.map(v => `"${v}"`).join(',')})`)
      : q.not(key, 'is', null);
    const { error } = await q;
    if (isMissingTable(error)) return missingTable(table, error); // nothing to delete
    if (error) return fail(`delete stale ${table}`, error);
    return true;
  }

  // ── Real-time Subscriptions ──────────────────────────
  function subscribe() {
    if (!isConnected() || _channel) return;
    const data = table => () => notify(table);
    const requests = () => { if (_onRequestsCallback) _onRequestsCallback(); };
    const filter = `club_id=eq.${club.id}`;

    let channel = supabase.channel(`badminton-${club.id}`);
    for (const table of ['players', 'courts', 'queue', 'matches']) {
      channel = channel
        .on('postgres_changes', { event: 'INSERT', schema: 'public', table, filter }, data(table))
        .on('postgres_changes', { event: 'UPDATE', schema: 'public', table, filter }, data(table))
        // Realtime can't filter DELETE events, so deletes from any club trigger
        // a (debounced) re-read of this club's data.
        .on('postgres_changes', { event: 'DELETE', schema: 'public', table }, data(table));
    }
    _channel = channel
      .on('postgres_changes', { event: '*', schema: 'public', table: 'sessions', filter }, data('sessions'))
      .on('postgres_changes', { event: '*', schema: 'public', table: 'schedules', filter }, data('schedules'))
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'session_players' }, data('session_players'))
      .on('postgres_changes', { event: '*', schema: 'public', table: 'join_requests', filter }, requests)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'match_requests', filter }, requests)
      .subscribe((status) => {
        console.log('[Cloud] Realtime:', status);
      });
    // Separate channel: these tables come with 006_members_and_play_profiles.sql,
    // and a channel naming a missing table would stop the main one.
    _channel2 = supabase.channel(`badminton-extra-${club.id}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'memberships', filter }, data('memberships'))
      .on('postgres_changes', { event: '*', schema: 'public', table: 'session_plans', filter }, data('session_plans'))
      .on('postgres_changes', { event: '*', schema: 'public', table: 'session_rsvps', filter }, () => {
        if (_onRsvpCallback) _onRsvpCallback();
      })
      // No club column; row-level security only delivers this club's rows to its QMs
      .on('postgres_changes', { event: '*', schema: 'public', table: 'player_exclusions' }, () => {
        notify('player_exclusions');
        requests();
      })
      .subscribe((status) => console.log('[Cloud] Realtime (extra):', status));
  }

  function unsubscribe() {
    if (_channel && supabase) supabase.removeChannel(_channel);
    if (_channel2 && supabase) supabase.removeChannel(_channel2);
    _channel = null;
    _channel2 = null;
  }

  function notify(table) {
    if (_onChangeCallback) _onChangeCallback(table);
  }

  // ── Mappers: DB ↔ JS ────────────────────────────────
  function mapPlayerFromDB(row) {
    return {
      id: row.id,
      name: row.name,
      gender: row.gender === 'M' || row.gender === 'F' ? row.gender : null,
      gameTypes: Array.isArray(row.game_types) && row.game_types.length === 1 ? row.game_types : null,
      gamePriority: row.game_priority || null,
      playStyle: row.play_style || null,
      levelSource: row.level_source || null,
      rating: row.rating,
      initialRating: row.initial_rating,
      skillLevel: row.skill_level,
      matchesPlayed: row.matches_played,
      wins: row.wins,
      losses: row.losses,
      totalPointsScored: row.total_points_scored,
      totalPointsLost: row.total_points_lost,
      streak: row.streak,
      lastMatchAt: row.last_match_at ? new Date(row.last_match_at).getTime() : null,
      createdAt: new Date(row.created_at).getTime(),
    };
  }

  function mapPlayerToDB(p) {
    return {
      club_id: club.id,
      id: p.id,
      name: p.name,
      rating: p.rating,
      initial_rating: p.initialRating,
      skill_level: p.skillLevel,
      matches_played: p.matchesPlayed,
      wins: p.wins,
      losses: p.losses,
      total_points_scored: p.totalPointsScored,
      total_points_lost: p.totalPointsLost,
      streak: p.streak,
      last_match_at: p.lastMatchAt ? new Date(p.lastMatchAt).toISOString() : null,
      created_at: new Date(p.createdAt || Date.now()).toISOString(),
      // Only sent once set, so clubs that haven't run 005_matching.sql keep syncing
      ...(p.gender ? { gender: p.gender } : {}),
      // 006 columns, also only once set
      ...(p.gameTypes ? { game_types: p.gameTypes } : {}),
      ...(p.gamePriority ? { game_priority: p.gamePriority } : {}),
      ...(p.playStyle ? { play_style: p.playStyle } : {}),
      ...(p.levelSource ? { level_source: p.levelSource } : {}),
    };
  }

  function mapMatchFromDB(row) {
    return {
      id: row.id,
      courtId: row.court_id,
      teamA: row.team_a,
      teamB: row.team_b,
      scoreA: row.score_a,
      scoreB: row.score_b,
      winner: row.winner,
      startedAt: new Date(row.started_at).getTime(),
      endedAt: row.ended_at ? new Date(row.ended_at).getTime() : null,
      sessionId: row.session_id || null,
    };
  }

  function mapMatchToDB(m) {
    return {
      club_id: club.id,
      id: m.id,
      court_id: m.courtId,
      team_a: m.teamA,
      team_b: m.teamB,
      score_a: m.scoreA || 0,
      score_b: m.scoreB || 0,
      winner: m.winner || null,
      is_active: m.isActive !== undefined ? m.isActive : !m.endedAt,
      started_at: new Date(m.startedAt).toISOString(),
      ended_at: m.endedAt ? new Date(m.endedAt).toISOString() : null,
      ...(m.sessionId ? { session_id: m.sessionId } : {}),
    };
  }

  // ── Schedules & sessions ─────────────────────────────────
  function mapScheduleFromDB(r) {
    return {
      id: r.id,
      name: r.name,
      dayOfWeek: r.day_of_week,
      startTime: r.start_time ? r.start_time.slice(0, 5) : null,
      endTime: r.end_time ? r.end_time.slice(0, 5) : null,
      courtCount: r.court_count,
      entranceFee: Number(r.entrance_fee),
      memberEntranceFee: r.member_entrance_fee == null ? null : Number(r.member_entrance_fee),
      shuttleCost: Number(r.shuttle_cost),
      active: r.active,
    };
  }

  function mapSessionFromDB(r) {
    return {
      id: r.id,
      scheduleId: r.schedule_id,
      name: r.name,
      courtCount: r.court_count,
      entranceFee: Number(r.entrance_fee),
      shuttleCost: Number(r.shuttle_cost),
      memberEntranceFee: r.member_entrance_fee == null ? null : Number(r.member_entrance_fee),
      planId: r.plan_id || null,
      kind: r.kind || 'open',
      membersOnly: !!r.members_only,
      autoMatch: r.auto_match !== false,
      startedAt: new Date(r.started_at).getTime(),
      endedAt: r.ended_at ? new Date(r.ended_at).getTime() : null,
      // session_summaries columns (reports)
      playerCount: r.player_count != null ? Number(r.player_count) : undefined,
      gameCount: r.game_count != null ? Number(r.game_count) : undefined,
      charged: r.charged != null ? Number(r.charged) : undefined,
      entranceCharged: r.entrance_charged != null ? Number(r.entrance_charged) : undefined,
      shuttleCharged: r.shuttle_charged != null ? Number(r.shuttle_charged) : undefined,
      collected: r.collected != null ? Number(r.collected) : undefined,
    };
  }

  /**
   * Schedules, the open session and its attendance. Returns null if the
   * sessions tables don't exist yet (003_sessions.sql not run).
   */
  async function getSessionState() {
    const [sch, open] = await Promise.all([
      scoped(supabase.from('schedules').select('*')).order('name'),
      scoped(supabase.from('sessions').select('*')).is('ended_at', null).limit(1),
    ]);
    if (sch.error || open.error) {
      const error = sch.error || open.error;
      if (isMissingTable(error)) missingTable('sessions', error);
      else console.error('[Cloud] getSessionState:', error);
      return null;
    }
    const session = open.data[0] ? mapSessionFromDB(open.data[0]) : null;
    let attendance = [];
    if (session) {
      const { data, error } = await supabase.from('session_players').select('player_id').eq('session_id', session.id);
      if (error) { console.error('[Cloud] attendance:', error); return null; }
      attendance = data.map(r => r.player_id);
    }
    return { schedules: sch.data.map(mapScheduleFromDB), session, attendance };
  }

  async function saveSchedule(s) {
    if (!isConnected()) return false;
    const { error } = await upsertRows('schedules', [withClub({
      id: s.id,
      name: s.name,
      day_of_week: s.dayOfWeek,
      start_time: s.startTime,
      end_time: s.endTime,
      court_count: s.courtCount,
      entrance_fee: s.entranceFee,
      shuttle_cost: s.shuttleCost,
      active: s.active,
      ...(s.memberEntranceFee != null ? { member_entrance_fee: s.memberEntranceFee } : {}),
    })], 'id');
    if (isMissingTable(error)) return missingTable('schedules', error);
    if (error) return fail('saveSchedule', error);
    return true;
  }

  /** Session row; the 006 columns only when they differ from the defaults (older databases). */
  function sessionToDB(s) {
    return withClub({
      id: s.id,
      schedule_id: s.scheduleId,
      name: s.name,
      court_count: s.courtCount,
      entrance_fee: s.entranceFee,
      shuttle_cost: s.shuttleCost,
      started_at: new Date(s.startedAt).toISOString(),
      ...(s.planId ? { plan_id: s.planId } : {}),
      ...(s.kind && s.kind !== 'open' ? { kind: s.kind } : {}),
      ...(s.membersOnly ? { members_only: true } : {}),
      ...(s.autoMatch === false ? { auto_match: false } : {}),
      ...(s.memberEntranceFee != null ? { member_entrance_fee: s.memberEntranceFee } : {}),
    });
  }

  async function startSession(s) {
    if (!isConnected()) return false;
    const { error } = await supabase.from('sessions').insert(sessionToDB(s));
    if (error) {
      if (error.code === '23505') return fail('startSession — another session is already open (another QM device?)', error);
      return fail('startSession', error);
    }
    return true;
  }

  async function endSession(id, endedAt) {
    if (!isConnected()) return false;
    const { error } = await scoped(supabase.from('sessions')
      .update({ ended_at: new Date(endedAt).toISOString(), ended_by: currentUser?.id || null })
      .eq('id', id));
    if (error) return fail('endSession', error);
    return true;
  }

  async function addAttendance(sessionId, playerIds) {
    if (!isConnected() || !playerIds.length) return true;
    const { error } = await supabase.from('session_players').upsert(
      playerIds.map(pid => ({ session_id: sessionId, player_id: pid })),
      { onConflict: 'session_id,player_id', ignoreDuplicates: true });
    if (isMissingTable(error)) return missingTable('session_players', error);
    if (error) return fail('addAttendance', error);
    return true;
  }

  /**
   * Past and current sessions with totals, newest first.
   * @param {{scheduleId?: string, from?: number, to?: number, limit?: number}} opts
   */
  async function listSessions({ scheduleId, from, to, limit = 100 } = {}) {
    if (!isConnected()) return null;
    let q = scoped(supabase.from('session_summaries').select('*'));
    if (scheduleId === 'none') q = q.is('schedule_id', null);
    else if (scheduleId) q = q.eq('schedule_id', scheduleId);
    if (from) q = q.gte('started_at', new Date(from).toISOString());
    if (to) q = q.lt('started_at', new Date(to).toISOString());
    const { data, error } = await q.order('started_at', { ascending: false }).limit(limit);
    if (error) {
      if (isMissingTable(error)) missingTable('sessions', error);
      else console.error('[Cloud] listSessions:', error);
      return null;
    }
    return data.map(mapSessionFromDB);
  }

  /** Everything recorded in one session, read straight from the cloud. */
  async function getSessionReport(sessionId) {
    if (!isConnected()) return null;
    const [summary, attendance, matches, payments] = await Promise.all([
      scoped(supabase.from('session_summaries').select('*')).eq('id', sessionId).maybeSingle(),
      supabase.from('session_players').select('player_id, joined_at').eq('session_id', sessionId).order('joined_at'),
      scoped(supabase.from('matches').select('*')).eq('session_id', sessionId).order('started_at'),
      scoped(supabase.from(T.payments).select('*')).eq('session_id', sessionId).order('created_at'),
    ]);
    const error = summary.error || attendance.error || matches.error || payments.error;
    if (error) { console.error('[Cloud] getSessionReport:', error); return null; }
    if (!summary.data) return null;
    const session = mapSessionFromDB(summary.data);
    // Court rent (supabase/004_owner.sql); left out if that isn't set up
    const rent = await supabase.from('session_rentals')
      .select('court_rate, court_hours, rent').eq('id', sessionId).maybeSingle();
    if (!rent.error && rent.data) {
      session.courtRate = Number(rent.data.court_rate) || 0;
      session.courtHours = rent.data.court_hours == null ? null : Number(rent.data.court_hours);
      session.rent = session.endedAt ? Number(rent.data.rent) || 0 : null;
    }
    return {
      session,
      attendance: attendance.data.map(r => ({ playerId: r.player_id, joinedAt: new Date(r.joined_at).getTime() })),
      matches: matches.data.map(mapMatchFromDB),
      payments: payments.data.map(mapPaymentFromDB),
    };
  }

  // ── Join Requests ─────────────────────────────────────────
  async function getJoinRequests(status = 'pending', type = 'registration') {
    if (!isConnected()) return [];
    const { data } = await scoped(supabase.from('join_requests')
      .select('*'))
      .eq('status', status)
      .eq('type', type)
      .order('created_at', { ascending: true });
    const rows = data || [];
    if (type !== 'registration' || !rows.length) return rows;
    // Contact numbers live in a table only this club's QMs can read (005_matching.sql)
    const { data: priv, error } = await scoped(supabase.from('join_request_private')
      .select('request_id, contact'))
      .in('request_id', rows.map(r => r.id));
    if (error) {
      if (!isMissingTable(error)) console.error('[Cloud] join_request_private:', error);
      return rows; // older database: contact is still on the request
    }
    const contact = new Map(priv.map(r => [r.request_id, r.contact]));
    return rows.map(r => ({ ...r, contact: contact.get(r.id) ?? r.contact ?? null }));
  }

  async function approveJoinRequest(requestId, playerId) {
    if (!isConnected()) return false;
    const { data: req, error } = await scoped(supabase.from('join_requests')
      .update({ status: 'approved', player_id: playerId })
      .eq('id', requestId))
      .select('device_id, type')
      .maybeSingle();
    if (error) return fail('approveJoinRequest', error);
    // Link device to player (registration only — queue requests are already linked)
    if (req?.device_id && req.type === 'registration') {
      const { error: linkErr } = await upsertRows('player_devices',
        [withClub({ device_id: req.device_id, player_id: playerId })], 'club_id,device_id');
      if (linkErr) return fail('link device', linkErr);
    }
    return true;
  }

  async function rejectJoinRequest(requestId) {
    if (!isConnected()) return false;
    const { error } = await scoped(supabase.from('join_requests')
      .update({ status: 'rejected' })
      .eq('id', requestId));
    if (error) return fail('rejectJoinRequest', error);
    return true;
  }

  async function saveRatingSnapshot(playerId, rating, matchId) {
    if (!isConnected()) return false;
    const { error } = await supabase.from('player_rating_history').insert({
      player_id: playerId, rating, match_id: matchId || null,
    });
    if (error) return fail('saveRatingSnapshot', error);
    return true;
  }

  // ── Match Requests ────────────────────────────────────────
  async function getMatchRequests(status = 'ready') {
    if (!isConnected()) return [];
    const { data } = await scoped(supabase.from('match_requests')
      .select('*, match_request_invites(*)'))
      .eq('status', status)
      .order('created_at', { ascending: true });
    return data || [];
  }

  async function approveMatchRequest(requestId) {
    if (!isConnected()) return false;
    const { error } = await scoped(supabase.from('match_requests').update({ status: 'approved' }).eq('id', requestId));
    if (error) return fail('approveMatchRequest', error);
    return true;
  }

  async function rejectMatchRequest(requestId) {
    if (!isConnected()) return false;
    const { error } = await scoped(supabase.from('match_requests').update({ status: 'rejected' }).eq('id', requestId));
    if (error) return fail('rejectMatchRequest', error);
    return true;
  }

  /** Exclusion lists of the given players (player ids are unique to one club). */
  /**
   * Exclusion requests of these players (QM only; 006_members_and_play_profiles.sql),
   * or null on error. Before 006 there is no status column: everything counts as approved.
   */
  async function getExclusionRows(playerIds) {
    if (!isConnected() || !playerIds?.length) return [];
    const rows = [];
    // Chunked: the ids go in the URL
    for (let i = 0; i < playerIds.length; i += 100) {
      const chunk = playerIds.slice(i, i + 100);
      let { data, error } = await supabase.from('player_exclusions')
        .select('player_id, excluded_player_id, reason, note, status, created_at')
        .in('player_id', chunk);
      if (error && /column/i.test(error.message || '')) {
        ({ data, error } = await supabase.from('player_exclusions')
          .select('player_id, excluded_player_id, created_at').in('player_id', chunk));
      }
      if (error) {
        if (!isMissingTable(error)) console.error('[Cloud] exclusions:', error);
        return null;
      }
      rows.push(...data.map(r => ({ status: 'approved', reason: null, note: null, ...r })));
    }
    return rows;
  }

  /** Approved "prefer not to play with" lists: { playerId: [excludedId] }, or null on error. */
  async function getExclusionsMap(playerIds) {
    const rows = await getExclusionRows(playerIds);
    if (!rows) return null;
    const map = {};
    for (const row of rows) {
      if (row.status !== 'approved') continue;
      (map[row.player_id] ||= []).push(row.excluded_player_id);
    }
    return map;
  }

  /** QM decision on an exclusion request: 'approved' | 'declined'. */
  async function decideExclusion(playerId, excludedId, status) {
    if (!isConnected()) return false;
    const { error } = await supabase.from('player_exclusions')
      .update({ status, decided_at: new Date().toISOString(), decided_by: currentUser?.id || null })
      .eq('player_id', playerId).eq('excluded_player_id', excludedId);
    if (error) return fail('decideExclusion', error);
    return true;
  }

  // ── Player accounts & RSVPs (007) ─────────────────────────
  /** Who's going to a planned session, in order (going first, then the waitlist), or null. */
  async function getPlanRsvps(planId) {
    if (!isConnected() || !planId) return null;
    const { data, error } = await supabase.rpc('plan_rsvp_list', { p_plan_id: planId });
    if (error) { console.warn('[Cloud] plan_rsvp_list:', error.message); return null; }
    return data.map(r => ({ playerId: r.player_id, name: r.name, isMember: r.is_member, status: r.status, position: r.list_position }));
  }

  /** { playerId: login } for players of this club who have an app account, or null. */
  async function getPlayerLogins() {
    if (!isConnected()) return null;
    const { data, error } = await supabase.rpc('club_player_logins', { p_club_id: club.id });
    if (error) { console.warn('[Cloud] club_player_logins:', error.message); return null; }
    return Object.fromEntries(data.map(r => [r.player_id, r.login]));
  }

  /** Set a new app password for a player (forgotten password). Returns { login } or { error }. */
  async function resetPlayerPassword(playerId, newPassword) {
    if (!isConnected()) return { error: { message: 'Offline' } };
    const { data, error } = await supabase.rpc('reset_player_password', { p_player_id: playerId, p_new_password: newPassword });
    return error ? { error } : { login: data };
  }

  // ── Memberships & session plans (006) ─────────────────────
  function mapMembershipFromDB(r) {
    return {
      id: r.id, playerId: r.player_id, plan: r.plan, startsOn: r.starts_on, endsOn: r.ends_on,
      amountPaid: r.amount_paid == null ? null : Number(r.amount_paid), note: r.note || null,
    };
  }

  /** This club's memberships, or undefined if the table doesn't exist yet. */
  async function getMemberships() {
    if (!isConnected()) return undefined;
    const { data, error } = await scoped(supabase.from('memberships').select('*')).order('ends_on', { ascending: false });
    if (error) {
      if (!isMissingTable(error)) console.error('[Cloud] memberships:', error);
      return undefined;
    }
    return data.map(mapMembershipFromDB);
  }

  async function addMembership(m) {
    if (!isConnected()) return false;
    const { error } = await supabase.from('memberships').insert(withClub({
      id: m.id, player_id: m.playerId, plan: m.plan, starts_on: m.startsOn, ends_on: m.endsOn,
      amount_paid: m.amountPaid, note: m.note,
    }));
    if (isMissingTable(error)) return missingTable('memberships', error);
    if (error) return fail('addMembership', error);
    return true;
  }

  function mapPlanFromDB(r) {
    return {
      id: r.id, title: r.title, kind: r.kind, membersOnly: !!r.members_only, autoMatch: r.auto_match !== false,
      startsAt: new Date(r.starts_at).getTime(), endsAt: r.ends_at ? new Date(r.ends_at).getTime() : null,
      courtCount: r.court_count, entranceFee: Number(r.entrance_fee),
      memberEntranceFee: r.member_entrance_fee == null ? null : Number(r.member_entrance_fee),
      shuttleCost: Number(r.shuttle_cost), assignedQm: r.assigned_qm || null, notes: r.notes || null,
      maxPlayers: r.max_players ?? null, membersFirst: !!r.members_first,
    };
  }

  /** The owner's planned sessions for this club from yesterday on (not cancelled), or undefined. */
  async function getSessionPlans() {
    if (!isConnected()) return undefined;
    const since = new Date(Date.now() - 24 * 3600000).toISOString();
    const { data, error } = await scoped(supabase.from('session_plans').select('*'))
      .eq('cancelled', false).gte('starts_at', since).order('starts_at').limit(50);
    if (error) {
      if (!isMissingTable(error)) console.error('[Cloud] session_plans:', error);
      return undefined;
    }
    // Leave out plans that already have a session
    const ids = data.map(r => r.id);
    let started = new Set();
    if (ids.length) {
      const { data: used } = await supabase.from('sessions').select('plan_id').in('plan_id', ids);
      started = new Set((used || []).map(r => r.plan_id));
    }
    return data.filter(r => !started.has(r.id)).map(mapPlanFromDB);
  }

  return {
    init, isConnected, isOnline, testConnection,
    getClub, setClub, getMyClubs,
    onChange, onRequestsChange, onError, onAuthChange, onRsvpChange, subscribe, unsubscribe,
    getUser, getAccessToken, signIn, signUp, signOut,
    getExclusionRows, decideExclusion, addMembership,
    getPlanRsvps, getPlayerLogins, resetPlayerPassword,
    getPlayers, addPlayer, updatePlayer, removePlayer, upsertPlayerBatch,
    getCourts, setCourts, updateCourt,
    getQueue, setQueue, enqueue, dequeue, clearQueue,
    getActiveMatches, getMatchHistory, createMatch, finishMatch, deleteMatch,
    getSettings, updateSettings,
    getPayments, addPayments, syncPlayerBalance,
    getJoinRequests, approveJoinRequest, rejectJoinRequest, saveRatingSnapshot,
    getMatchRequests, approveMatchRequest, rejectMatchRequest, getExclusionsMap,
    pullAll, pushAll,
    saveSchedule, startSession, endSession, addAttendance, listSessions, getSessionReport,
  };
})();
