/**
 * Storage Layer - localStorage wrapper with structured data management
 * Acts as a lightweight database for the badminton queue app.
 *
 * Every mutation updates localStorage first, then sends the matching
 * row-level write to Supabase (if connected). There is no "push everything"
 * on save: that used to wipe and re-insert all tables, which raced with other
 * devices and with realtime pulls.
 */
const DB = (() => {
  // Local copy of the data. Each club gets its own copy; without a club
  // (not signed in) the device works locally under the base key.
  const BASE_KEY = 'badminton_queue_db';
  let STORAGE_KEY = BASE_KEY;

  /** Switch the local copy to `clubId` (null = this device only, no club). */
  function useClub(clubId) {
    STORAGE_KEY = clubId ? `${BASE_KEY}:${clubId}` : BASE_KEY;
  }

  const DEFAULT_DATA = {
    settings: {
      courtCount: 4,
      gameMode: 'doubles', // 'singles' or 'doubles'
      // Doubles line-ups by gender (players with no gender set fit anywhere):
      //   'prefer-mixed' — mixed (MF v MF) when possible, else MM v MM / FF v FF; never uneven
      //   'mixed'        — mixed only
      //   'same'         — men's or women's doubles only
      //   'any'          — ignore gender
      doublesFormat: 'prefer-mixed',
      defaultRating: 1200,
      challengeFactor: 0.15, // 0 = strict team balance, higher = balance matters less vs. wait time & variety
      maxPointsPerSet: 21,   // used to sanity-check entered scores
      shuttleCost: 5.00,     // charged to each player per finished match
      currency: 'PHP',       // ISO 4217 code, see js/money.js
    },
    players: [],
    courts: [],
    queue: [],       // { id, joinedAt, gamesPlayedToday } in queue order
    matches: [],     // match history (newest first)
    activeMatches: [],
    payments: [],    // { id, playerId, matchId, sessionId, amount, type: 'charge'|'payment',
                     //   category: 'shuttle'|'entrance'|'payment'|'other', createdAt, note }
    matchAnalyses: [], // local-only log of match analyses
    schedules: [],   // { id, name, dayOfWeek, startTime, endTime, courtCount, entranceFee, shuttleCost, active }
    exclusions: {},  // { playerId: [playerId, ...] } approved "prefer not to play with" (read from the cloud)
    memberships: [], // { id, playerId, plan, startsOn, endsOn, amountPaid, note } (YYYY-MM-DD dates)
    sessionPlans: [], // sessions the owner planned for this club (read from the cloud)
    session: null,   // the open session: { id, scheduleId, name, courtCount, entranceFee, shuttleCost, startedAt }
    attendance: [],  // player ids who joined the open session (entrance charged once each)
  };

  /** Default settings, overridden only by values that are actually set (null/NaN from old saves are ignored). */
  function mergeSettings(saved) {
    const settings = structuredClone(DEFAULT_DATA).settings;
    for (const [key, value] of Object.entries(saved || {})) {
      if (value === null || value === undefined || (typeof value === 'number' && !Number.isFinite(value))) continue;
      settings[key] = value;
    }
    return settings;
  }

  function load() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return structuredClone(DEFAULT_DATA);
      const data = JSON.parse(raw);
      // Merge with defaults for forward-compatibility
      return {
        ...structuredClone(DEFAULT_DATA),
        ...data,
        settings: mergeSettings(data.settings),
      };
    } catch {
      return structuredClone(DEFAULT_DATA);
    }
  }

  function save(data) {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
  }

  let _localOnly = false;

  /** Run `fn` with cloud writes suspended (bulk local changes, e.g. seeding, followed by Cloud.pushAll). */
  function localOnly(fn) {
    _localOnly = true;
    try { return fn(); } finally { _localOnly = false; }
  }

  /** Fire-and-forget cloud write; failures are reported through Cloud.onError. */
  function cloud(fn) {
    if (_localOnly || typeof Cloud === 'undefined' || !Cloud.isConnected()) return;
    Promise.resolve().then(fn).catch(e => console.error('[DB] cloud write failed:', e));
  }

  // Pull from cloud and replace local (cloud wins)
  async function syncFromCloud() {
    if (typeof Cloud === 'undefined' || !Cloud.isConnected()) return false;
    const remote = await Cloud.pullAll();
    if (!remote) return false;
    const local = load();
    // A pull can land between our own row writes (e.g. match inserted, court not
    // yet updated). Derive court status from active matches so a court with a
    // live match is never shown as available.
    for (const court of remote.courts) {
      const live = remote.activeMatches.find(m => m.courtId === court.id);
      court.status = live ? 'in-use' : 'available';
      court.currentMatchId = live ? live.id : null;
    }
    const merged = {
      ...structuredClone(DEFAULT_DATA),
      settings: mergeSettings(remote.settings),
      players: remote.players,
      courts: remote.courts,
      queue: remote.queue,
      activeMatches: remote.activeMatches,
      matches: remote.matches,
      // null = the cloud has no payments table yet → keep local ledger
      payments: remote.payments ?? local.payments,
      matchAnalyses: local.matchAnalyses || [], // analyses are local-only
      // undefined = the cloud has no sessions tables yet (003_sessions.sql) → keep local
      schedules: remote.schedules ?? local.schedules,
      session: remote.session !== undefined ? remote.session : local.session,
      attendance: remote.attendance ?? local.attendance,
      exclusions: remote.exclusions ?? local.exclusions ?? {},
      // undefined = no such table yet (006 not run) → keep local
      memberships: remote.memberships ?? local.memberships ?? [],
      sessionPlans: remote.sessionPlans ?? local.sessionPlans ?? [],
    };
    save(merged);
    return true;
  }

  function get() {
    return load();
  }

  /** Local-only bulk update (used by seeding). Call Cloud.pushAll afterwards to sync. */
  function update(fn) {
    const data = load();
    fn(data);
    save(data);
    return data;
  }

  // ── Players ──────────────────────────────────────────
  // Official badminton levels: A+ (highest) down to G (lowest)
  const LEVELS = ['A+','A','B+','B','C+','C','D+','D','E+','E','F+','F','G'];
  const LEVEL_RATINGS = {
    'A+': 2000, 'A': 1850, 'B+': 1700, 'B': 1550,
    'C+': 1400, 'C': 1250, 'D+': 1100, 'D': 950,
    'E+': 800,  'E': 700,  'F+': 600,  'F': 500, 'G': 400,
  };

  /** 'M' | 'F' | null from anything a player or QM might enter ("Male", "f", ...). */
  function normalizeGender(g) {
    const v = String(g || '').trim().toLowerCase();
    if (v === 'm' || v === 'male' || v === 'man') return 'M';
    if (v === 'f' || v === 'female' || v === 'woman') return 'F';
    return null;
  }

  const GAME_TYPES = ['mixed', 'same'];
  /** ['mixed'] / ['same'] → as is; both, empty or invalid → null (all-rounder). */
  function normalizeGameTypes(v) {
    const list = [...new Set((Array.isArray(v) ? v : []).filter(t => GAME_TYPES.includes(t)))];
    return list.length === 1 ? list : null;
  }
  const normalizePriority = v => (GAME_TYPES.includes(v) ? v : null);
  const normalizeStyle = v => (v === 'friendly' || v === 'competitive' ? v : null);

  /**
   * @param {object} [extra] play profile: { gameTypes, gamePriority, playStyle, levelSource }
   */
  function newPlayer(name, skillLevel, defaultRating = 1200, gender = null, extra = {}) {
    const rating = LEVEL_RATINGS[skillLevel] ?? defaultRating;
    const gameTypes = normalizeGameTypes(extra.gameTypes);
    return {
      id: crypto.randomUUID(),
      name: name.trim(),
      gender: normalizeGender(gender),
      gameTypes,
      gamePriority: gameTypes ? null : normalizePriority(extra.gamePriority),
      playStyle: normalizeStyle(extra.playStyle),
      levelSource: extra.levelSource || null,
      rating,
      initialRating: rating,
      skillLevel,
      matchesPlayed: 0,
      wins: 0,
      losses: 0,
      totalPointsScored: 0,
      totalPointsLost: 0,
      streak: 0, // positive = win streak, negative = loss streak
      createdAt: Date.now(),
      lastMatchAt: null,
    };
  }

  /** @returns the new player object */
  function addPlayer(name, skillLevel, gender = null, extra = {}) {
    let player;
    update(db => {
      player = newPlayer(name, skillLevel, db.settings.defaultRating, gender, extra);
      db.players.push(player);
    });
    cloud(() => Cloud.addPlayer(player));
    return player;
  }

  function isPlaying(db, playerId) {
    return db.activeMatches.some(m => m.teamA.includes(playerId) || m.teamB.includes(playerId));
  }

  /** @returns {boolean} false if the player is in an active match (not removed) */
  function removePlayer(playerId) {
    const db = load();
    if (isPlaying(db, playerId)) return false;
    db.players = db.players.filter(p => p.id !== playerId);
    db.queue = db.queue.filter(q => q.id !== playerId);
    save(db);
    cloud(() => Cloud.removePlayer(playerId)); // queue row cascades
    return true;
  }

  function getPlayer(playerId) {
    return load().players.find(p => p.id === playerId);
  }

  function updatePlayer(playerId, changes) {
    const db = update(d => {
      const idx = d.players.findIndex(p => p.id === playerId);
      if (idx !== -1) Object.assign(d.players[idx], changes);
    });
    cloud(() => Cloud.updatePlayer(playerId, changes));
    return db;
  }

  // ── Games played today ───────────────────────────────
  function startOfToday() {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  }

  /**
   * Finished matches that include the player, counted from the start of the
   * open session (or of today when no session is open). Derived from history,
   * so it never resets mid-session — not even past midnight.
   */
  function gamesToday(db, playerId) {
    const since = db.session?.startedAt || startOfToday();
    let n = 0;
    for (const m of db.matches) {
      if ((m.endedAt || 0) < since) continue;
      if (m.teamA.includes(playerId) || m.teamB.includes(playerId)) n++;
    }
    return n;
  }

  // ── Queue ────────────────────────────────────────────
  function enqueue(playerId) {
    return enqueueMany([playerId])[0] || null;
  }

  /** Add players to the back of the queue in order (skips anyone already queued). */
  function enqueueMany(playerIds) {
    const added = [];
    update(db => {
      for (const id of playerIds) {
        if (db.queue.some(q => q.id === id)) continue;
        const entry = { id, joinedAt: Date.now(), gamesPlayedToday: gamesToday(db, id) };
        db.queue.push(entry);
        added.push(entry);
      }
    });
    if (added.length) cloud(() => Cloud.enqueue(added));
    markAttended(added.map(e => e.id));
    return added;
  }

  function dequeue(playerId) {
    update(db => { db.queue = db.queue.filter(q => q.id !== playerId); });
    cloud(() => Cloud.dequeue(playerId));
  }

  function clearQueue() {
    update(db => { db.queue = []; });
    cloud(() => Cloud.clearQueue());
  }

  function reorderQueue(newOrder) {
    update(db => { db.queue = newOrder; });
    cloud(() => Cloud.setQueue(newOrder));
  }

  // ── Courts ───────────────────────────────────────────
  /**
   * Resize the court list, keeping existing courts (and their live matches).
   * @returns {{ok: boolean, reason?: string}}
   */
  function initCourts(count) {
    const db = load();
    const dropped = db.courts.slice(count).filter(c => c.status === 'in-use');
    if (dropped.length) {
      return { ok: false, reason: `${dropped.map(c => c.name).join(', ')} still has a match in progress` };
    }
    db.settings.courtCount = count;
    const courts = [];
    for (let i = 0; i < count; i++) {
      const id = `court-${i + 1}`;
      courts.push(db.courts.find(c => c.id === id) || {
        id,
        name: `Court ${i + 1}`,
        status: 'available', // 'available' | 'in-use'
        currentMatchId: null,
      });
    }
    db.courts = courts;
    save(db);
    cloud(async () => {
      await Cloud.setCourts(courts);
      await Cloud.updateSettings({ courtCount: count });
    });
    return { ok: true };
  }

  function getAvailableCourts() {
    return load().courts.filter(c => c.status === 'available');
  }

  // ── Matches ──────────────────────────────────────────
  function createMatch(courtId, teamA, teamB) {
    const db = load();
    const court = db.courts.find(c => c.id === courtId);
    if (!court || court.status !== 'available') return null;
    const match = {
      id: crypto.randomUUID(),
      courtId,
      sessionId: db.session?.id || null,
      teamA, // array of player IDs
      teamB, // array of player IDs
      scoreA: 0,
      scoreB: 0,
      startedAt: Date.now(),
      endedAt: null,
      winner: null, // 'A' or 'B'
    };
    db.activeMatches.push(match);
    court.status = 'in-use';
    court.currentMatchId = match.id;
    const allPlayers = [...teamA, ...teamB];
    db.queue = db.queue.filter(q => !allPlayers.includes(q.id));
    save(db);

    cloud(async () => {
      if (!(await Cloud.createMatch(match))) return;
      await Cloud.updateCourt(courtId, { status: 'in-use', currentMatchId: match.id });
      await Cloud.dequeue(allPlayers);
    });
    markAttended(allPlayers); // put on court straight from the bench
    return match;
  }

  /** @returns the finished match, or null if not found */
  function finishMatch(matchId, scoreA, scoreB) {
    const db = load();
    const idx = db.activeMatches.findIndex(m => m.id === matchId);
    if (idx === -1) return null;

    const match = db.activeMatches[idx];
    const now = Date.now();
    match.scoreA = scoreA;
    match.scoreB = scoreB;
    match.endedAt = now;
    match.winner = scoreA > scoreB ? 'A' : 'B';

    const winners = match.winner === 'A' ? match.teamA : match.teamB;
    const losers = match.winner === 'A' ? match.teamB : match.teamA;
    const winScore = Math.max(scoreA, scoreB);
    const loseScore = Math.min(scoreA, scoreB);
    const ratingChange = eloChange(
      avg(winners.map(id => db.players.find(p => p.id === id)?.rating || 1200)),
      avg(losers.map(id => db.players.find(p => p.id === id)?.rating || 1200)),
    );

    const changed = [];
    for (const pid of winners) {
      const p = db.players.find(pl => pl.id === pid);
      if (!p) continue;
      p.matchesPlayed++;
      p.wins++;
      p.totalPointsScored += winScore;
      p.totalPointsLost += loseScore;
      p.rating += ratingChange;
      p.streak = p.streak >= 0 ? p.streak + 1 : 1;
      p.lastMatchAt = now;
      changed.push(p);
    }
    for (const pid of losers) {
      const p = db.players.find(pl => pl.id === pid);
      if (!p) continue;
      p.matchesPlayed++;
      p.losses++;
      p.totalPointsScored += loseScore;
      p.totalPointsLost += winScore;
      p.rating -= ratingChange;
      p.streak = p.streak <= 0 ? p.streak - 1 : -1;
      p.lastMatchAt = now;
      changed.push(p);
    }

    db.matches.unshift(match);
    db.activeMatches.splice(idx, 1);

    const court = db.courts.find(c => c.id === match.courtId);
    if (court) {
      court.status = 'available';
      court.currentMatchId = null;
    }
    save(db);

    cloud(async () => {
      if (!(await Cloud.finishMatch(matchId, scoreA, scoreB, match.winner, now))) return;
      await Cloud.upsertPlayerBatch(changed);
      if (court) await Cloud.updateCourt(court.id, { status: 'available', currentMatchId: null });
      await Promise.all(changed.map(p => Cloud.saveRatingSnapshot(p.id, p.rating, matchId)));
    });
    return match;
  }

  /**
   * End an active match without a result: frees the court, records nothing
   * (no history, ratings or fees) and puts the players back in the queue.
   * @returns {boolean} false if the match isn't active
   */
  function cancelMatch(matchId) {
    const db = load();
    const match = db.activeMatches.find(m => m.id === matchId);
    if (!match) return false;
    db.activeMatches = db.activeMatches.filter(m => m.id !== matchId);
    const court = db.courts.find(c => c.id === match.courtId);
    if (court && court.currentMatchId === matchId) {
      court.status = 'available';
      court.currentMatchId = null;
    }
    save(db);

    cloud(async () => {
      if (!(await Cloud.deleteMatch(matchId))) return;
      if (court) await Cloud.updateCourt(court.id, { status: 'available', currentMatchId: null });
    });
    enqueueMany([...match.teamA, ...match.teamB]);
    return true;
  }

  /** Points the winners gain (and the losers lose), standard ELO with K = 32. */
  function eloChange(avgWinnerRating, avgLoserRating, kFactor = 32) {
    const expectedWin = 1 / (1 + Math.pow(10, (avgLoserRating - avgWinnerRating) / 400));
    return Math.round(kFactor * (1 - expectedWin));
  }

  // ── Export / Import ──────────────────────────────────
  function exportData() {
    return JSON.stringify(load(), null, 2);
  }

  /** Local only — the caller decides whether to push the imported data to the cloud. */
  function importData(jsonStr) {
    try {
      const data = JSON.parse(jsonStr);
      if (!data || typeof data !== 'object' || !Array.isArray(data.players)) return false;
      for (const key of ['courts', 'queue', 'matches', 'activeMatches', 'payments']) {
        if (key in data && !Array.isArray(data[key])) return false;
      }
      save({
        ...structuredClone(DEFAULT_DATA),
        ...data,
        settings: mergeSettings(data.settings),
      });
      return true;
    } catch {
      return false;
    }
  }

  /** Local only — the caller decides whether to push the reset to the cloud. */
  function resetAll() {
    save(structuredClone(DEFAULT_DATA));
  }

  // ── Settings ─────────────────────────────────────────
  function updateSettings(changes) {
    const db = update(d => { Object.assign(d.settings, changes); });
    cloud(() => Cloud.updateSettings(changes));
    return db;
  }

  // helpers
  function avg(arr) { return arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0; }

  // ── Payments ─────────────────────────────────────────
  function addPaymentEntries(entries) {
    const db = update(d => { d.payments.push(...entries); });
    const playerIds = [...new Set(entries.map(e => e.playerId))];
    cloud(async () => {
      if (!(await Cloud.addPayments(entries))) return;
      await Promise.all(playerIds.map(pid => Cloud.syncPlayerBalance(pid, getPlayerBalance(pid, db))));
    });
  }

  function chargeMatch(matchId) {
    const db = load();
    const match = db.matches.find(m => m.id === matchId) || db.activeMatches.find(m => m.id === matchId);
    if (!match) return;
    // The session's shuttle cost if the match belongs to one, else the default
    const session = match.sessionId && db.session?.id === match.sessionId ? db.session : null;
    const cost = Number(session ? session.shuttleCost : db.settings.shuttleCost) || 0;
    if (cost <= 0) return;
    addPaymentEntries([...match.teamA, ...match.teamB].map(pid => ({
      id: crypto.randomUUID(),
      playerId: pid,
      matchId: match.id,
      sessionId: match.sessionId || null,
      amount: cost,
      type: 'charge',
      category: 'shuttle',
      createdAt: Date.now(),
      note: 'Shuttle fee',
    })));
  }

  function recordPayment(playerId, amount, note) {
    addPaymentEntries([{
      id: crypto.randomUUID(),
      playerId,
      matchId: null,
      sessionId: load().session?.id || null,
      amount,
      type: 'payment',
      category: 'payment',
      createdAt: Date.now(),
      note: note || 'Payment received',
    }]);
  }

  // ── Schedules & sessions ─────────────────────────────
  /** Create or update a schedule. @returns the saved schedule */
  function saveSchedule(input) {
    const schedule = {
      id: input.id || crypto.randomUUID(),
      name: String(input.name).trim(),
      dayOfWeek: input.dayOfWeek ?? null,
      startTime: input.startTime || null,
      endTime: input.endTime || null,
      courtCount: input.courtCount,
      entranceFee: input.entranceFee,
      memberEntranceFee: input.memberEntranceFee ?? null, // null = members pay the normal entrance
      shuttleCost: input.shuttleCost,
      active: input.active !== false,
    };
    update(db => {
      const i = db.schedules.findIndex(s => s.id === schedule.id);
      if (i >= 0) db.schedules[i] = schedule; else db.schedules.push(schedule);
    });
    cloud(() => Cloud.saveSchedule(schedule));
    return schedule;
  }

  /** Archive a schedule: hidden from "Start session", its past sessions stay. */
  function archiveSchedule(id) {
    const schedule = load().schedules.find(s => s.id === id);
    if (!schedule) return;
    saveSchedule({ ...schedule, active: false });
  }

  /**
   * Open a session. Its courts and fees are copied from the schedule (or the
   * values given), so editing the schedule later never changes this session.
   * @returns {{ok: boolean, reason?: string, session?: object}}
   */
  const SESSION_KINDS = ['open', 'members', 'tournament', 'clinic', 'other'];

  function startSession({
    scheduleId = null, planId = null, name, courtCount, entranceFee = 0, shuttleCost = 0,
    memberEntranceFee = null, kind = 'open', membersOnly = false, autoMatch = true,
  }) {
    const db = load();
    if (db.session) return { ok: false, reason: `${db.session.name} is still running — end it first` };
    const courts = initCourts(courtCount);
    if (!courts.ok) return courts;
    const session = {
      id: crypto.randomUUID(),
      scheduleId,
      name: String(name).trim(),
      courtCount,
      entranceFee: Number(entranceFee) || 0,
      memberEntranceFee: memberEntranceFee == null || memberEntranceFee === '' ? null : Math.max(0, Number(memberEntranceFee) || 0),
      shuttleCost: Number(shuttleCost) || 0,
      planId,
      kind: SESSION_KINDS.includes(kind) ? kind : 'open',
      membersOnly: !!membersOnly,
      autoMatch: autoMatch !== false,
      startedAt: Date.now(),
    };
    update(d => { d.session = session; d.attendance = []; });
    cloud(() => Cloud.startSession(session));
    return { ok: true, session };
  }

  /**
   * Close the open session and clear the queue. Refuses while a match is on court.
   * @returns {{ok: boolean, reason?: string, session?: object}}
   */
  function endSession() {
    const db = load();
    if (!db.session) return { ok: false, reason: 'No session is running' };
    if (db.activeMatches.length) {
      return { ok: false, reason: `${db.activeMatches.length} match${db.activeMatches.length > 1 ? 'es are' : ' is'} still on court — enter the scores or cancel first` };
    }
    const session = { ...db.session, endedAt: Date.now() };
    update(d => { d.session = null; d.attendance = []; d.queue = []; });
    cloud(async () => {
      await Cloud.endSession(session.id, session.endedAt);
      await Cloud.clearQueue();
    });
    return { ok: true, session };
  }

  /**
   * Record players as present in the open session; the first time a player
   * shows up, charge the session's entrance fee.
   */
  function markAttended(playerIds) {
    const db = load();
    if (!db.session || !playerIds.length) return;
    const fresh = [...new Set(playerIds)].filter(id => !db.attendance.includes(id));
    if (!fresh.length) return;
    const session = db.session;
    update(d => { d.attendance.push(...fresh); });
    cloud(() => Cloud.addAttendance(session.id, fresh));
    const charges = fresh.map(pid => {
      const member = isMember(db, pid);
      const fee = member && session.memberEntranceFee != null
        ? Number(session.memberEntranceFee) || 0
        : Number(session.entranceFee) || 0;
      return fee > 0 ? {
        id: crypto.randomUUID(),
        playerId: pid,
        matchId: null,
        sessionId: session.id,
        amount: fee,
        type: 'charge',
        category: 'entrance',
        createdAt: Date.now(),
        note: `Entrance${member && session.memberEntranceFee != null ? ' (member)' : ''} — ${session.name}`,
      } : null;
    }).filter(Boolean);
    if (charges.length) addPaymentEntries(charges);
  }

  // ── Memberships ──────────────────────────────────────
  /** Local YYYY-MM-DD */
  function isoDate(t = Date.now()) {
    const d = new Date(t);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  /** The player's membership that covers `onDate` (YYYY-MM-DD, default today), or null. */
  function activeMembership(db, playerId, onDate = isoDate()) {
    let best = null;
    for (const m of db.memberships || []) {
      if (m.playerId !== playerId || m.startsOn > onDate || m.endsOn < onDate) continue;
      if (!best || m.endsOn > best.endsOn) best = m;
    }
    return best;
  }
  const isMember = (db, playerId, onDate) => !!activeMembership(db, playerId, onDate);

  /** Record a membership (QM at the desk; the owner does it from the Owner page). */
  function addMembership({ playerId, plan, startsOn, endsOn, amountPaid = null, note = null }) {
    if (!playerId || !plan || !startsOn || !endsOn || endsOn < startsOn) {
      return { ok: false, reason: 'Enter the plan and valid start and end dates' };
    }
    const m = {
      id: crypto.randomUUID(), playerId, plan: String(plan).trim().slice(0, 40), startsOn, endsOn,
      amountPaid: amountPaid == null || amountPaid === '' ? null : Math.max(0, Number(amountPaid) || 0),
      note: note ? String(note).trim().slice(0, 200) : null,
    };
    update(db => { (db.memberships ||= []).push(m); });
    cloud(() => Cloud.addMembership(m));
    return { ok: true, membership: m };
  }

  function getPlayerBalance(playerId, db) {
    let balance = 0;
    for (const p of db.payments) {
      if (p.playerId !== playerId) continue;
      if (p.type === 'charge') balance += p.amount;
      else if (p.type === 'payment') balance -= p.amount;
    }
    return balance; // positive = owes money, negative = overpaid
  }

  function saveMatchAnalysis(entry) {
    return update(db => {
      if (!db.matchAnalyses) db.matchAnalyses = [];
      db.matchAnalyses.unshift(entry); // newest first
      db.matchAnalyses.length = Math.min(db.matchAnalyses.length, 500);
    });
  }

  function clearPlayerBalance(playerId) {
    const balance = getPlayerBalance(playerId, load());
    if (balance <= 0) return;
    addPaymentEntries([{
      id: crypto.randomUUID(),
      playerId,
      matchId: null,
      sessionId: load().session?.id || null,
      amount: balance,
      type: 'payment',
      category: 'payment',
      createdAt: Date.now(),
      note: 'Settled full balance',
    }]);
  }

  return {
    useClub,
    get, update, save, localOnly,
    addPlayer, removePlayer, getPlayer, updatePlayer, isPlaying,
    enqueue, enqueueMany, dequeue, clearQueue, reorderQueue, gamesToday,
    initCourts, getAvailableCourts,
    createMatch, finishMatch, cancelMatch, eloChange,
    exportData, importData, resetAll,
    updateSettings, syncFromCloud,
    chargeMatch, recordPayment, getPlayerBalance, clearPlayerBalance,
    saveSchedule, archiveSchedule, startSession, endSession,
    activeMembership, isMember, addMembership, isoDate,
    normalizeGameTypes, SESSION_KINDS,
    saveMatchAnalysis,
    LEVELS, LEVEL_RATINGS, normalizeGender, newPlayer,
  };
})();
