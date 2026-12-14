/**
 * Main Application Logic – ties UI, storage, and matchmaker together
 */
const App = (() => {
  // ── State ────────────────────────────────────────────
  let currentTab = 'dashboard';
  let currentHistoryView = 'results';
  let _sessionReport = null; // the report open in the Sessions tab

  // ── Initialization ───────────────────────────────────
  async function init() {
    bindEvents();

    if (typeof Cloud !== 'undefined') {
      Cloud.onError(reportCloudError);
      Cloud.onAuthChange(user => {
        // Signed out (here or because the session ended): stop syncing the club
        if (!user && Cloud.getClub()) activateClub(null);
        updateSyncBadge();
        renderAuth();
      });
      Cloud.onRsvpChange(() => loadRsvps());
      // Coalesce bursts of realtime events (one finished match = several row changes)
      let pullTimer = null;
      Cloud.onChange((table) => {
        console.log(`[App] Real-time update on: ${table}`);
        if (_syncHold) { _pullPending = true; return; }
        clearTimeout(pullTimer);
        pullTimer = setTimeout(async () => {
          if (await DB.syncFromCloud()) render();
        }, 300);
      });
      let reqTimer = null;
      Cloud.onRequestsChange(() => {
        clearTimeout(reqTimer);
        reqTimer = setTimeout(refreshAllRequests, 300);
      });

      // Wait for the real connection test (no fixed timeout)
      if (await Cloud.init()) {
        await loadClubs();
      } else {
        // Offline: keep working on the last club's local copy until the cloud is back
        await activateClub(savedClub());
        scheduleReconnect();
      }
    }
    renderAuth();
    switchTab('dashboard');
  }

  // ── Clubs ────────────────────────────────────────────
  const CLUB_KEY = 'bqm-club';
  let _myClubs = [];

  function savedClub() {
    try {
      const c = JSON.parse(localStorage.getItem(CLUB_KEY) || 'null');
      return c && c.id && c.code ? c : null;
    } catch { return null; }
  }

  /** Load the signed-in QM's clubs and open the last used one (or the first). */
  async function loadClubs() {
    _myClubs = Cloud.getUser() ? await Cloud.getMyClubs() : [];
    const saved = savedClub();
    const club = _myClubs.find(c => c.id === saved?.id) || _myClubs[0] || null;
    await activateClub(club);
    return _myClubs;
  }

  /**
   * Switch this device to `club` (null = no club: local data only).
   * Each club has its own local copy, so switching never mixes data.
   */
  async function activateClub(club) {
    Cloud.setClub(club);
    DB.useClub(club?.id || null);
    if (club) localStorage.setItem(CLUB_KEY, JSON.stringify({ id: club.id, name: club.name, code: club.code }));

    let pullFailed = false;
    if (Cloud.isConnected()) {
      const pulled = await DB.syncFromCloud();
      if (pulled) console.log(`[App] Loaded ${club.name} from Supabase`);
      else pullFailed = true;
      Cloud.subscribe();
      refreshAllRequests();
    } else {
      clearRequestsPanels();
    }

    const db = DB.get();
    // A new club (or device) starts with its court count; demo data is never
    // loaded automatically. Skipped if the cloud read failed, so courts the
    // cloud already has are never replaced by an empty local copy.
    if (db.courts.length === 0 && !pullFailed) DB.initCourts(db.settings.courtCount);
    updateClubUI();
    updateSyncBadge();
    renderAuth();
    render();
  }

  async function switchClub(clubId) {
    const club = _myClubs.find(c => c.id === clubId);
    if (!club || club.id === Cloud.getClub()?.id) return;
    await activateClub(club);
    toast(`Switched to ${club.name}`, 'success');
  }

  function updateClubUI() {
    const club = typeof Cloud !== 'undefined' ? Cloud.getClub() : null;
    const nameEl = document.getElementById('club-name');
    if (nameEl) nameEl.textContent = club ? `${club.name} · code ${club.code}` : 'Smart court allocation & matchmaking';

    const wrap = document.getElementById('club-picker');
    const select = document.getElementById('club-select');
    if (wrap && select) {
      wrap.style.display = _myClubs.length > 1 ? '' : 'none';
      select.innerHTML = _myClubs
        .map(c => `<option value="${esc(c.id)}">${esc(c.name)} (${esc(c.code)})</option>`).join('');
      if (club) select.value = club.id;
    }
  }

  function clearRequestsPanels() {
    _joinRequests = new Map();
    _matchRequests = new Map();
    const list = document.getElementById('join-requests-list');
    if (list) list.innerHTML = '';
    const mlist = document.getElementById('match-requests-list');
    if (mlist) mlist.innerHTML = '';
    const mpanel = document.getElementById('match-requests-panel');
    if (mpanel) mpanel.style.display = 'none';
    const badge = document.getElementById('requests-badge');
    if (badge) badge.style.display = 'none';
  }

  // While a reset / import / demo load waits for the "replace cloud data?"
  // answer, realtime pulls are held back so they can't overwrite the new local
  // data (and get pushed back to the cloud). One pull runs afterwards.
  let _syncHold = false;
  let _pullPending = false;

  async function withSyncHold(fn) {
    _syncHold = true;
    try {
      return await fn();
    } finally {
      _syncHold = false;
      if (_pullPending) {
        _pullPending = false;
        if (await DB.syncFromCloud()) render();
      }
    }
  }

  let _reconnectTimer = null;
  function scheduleReconnect() {
    if (_reconnectTimer) return;
    _reconnectTimer = setInterval(async () => {
      if (!(await Cloud.testConnection())) return;
      clearInterval(_reconnectTimer);
      _reconnectTimer = null;
      await loadClubs();
      toast('Reconnected to cloud', 'success');
    }, 30000);
  }

  function refreshAllRequests() {
    refreshJoinRequests();
    refreshMatchRequests();
  }

  let _lastCloudErrorToast = 0;
  function reportCloudError(label, error) {
    const now = Date.now();
    if (now - _lastCloudErrorToast < 5000) return; // don't spam on a burst of failures
    _lastCloudErrorToast = now;
    const denied = error?.code === '42501' || /row-level security|permission/i.test(error?.message || '');
    toast(denied
      ? 'Cloud rejected the change — sign in as queue master (Settings)'
      : `Cloud sync failed (${label}): ${error?.message || error?.code || 'unknown error'} — saved on this device only`, 'error');
  }

  function updateSyncBadge() {
    const badge = document.getElementById('sync-badge');
    if (!badge) return;
    const online = typeof Cloud !== 'undefined' && Cloud.isOnline();
    const user = online ? Cloud.getUser() : null;
    if (online && Cloud.isConnected()) {
      badge.className = 'sync-badge online';
      badge.textContent = '☁️ Synced';
      badge.title = `${Cloud.getClub().name} — signed in as ${user?.email || '?'}`;
    } else if (online) {
      badge.className = 'sync-badge offline';
      badge.textContent = user ? '⚠️ No club' : '💾 Local · sign in';
      badge.title = user
        ? 'This account is not a queue master of any club yet'
        : 'Sign in under Settings to manage your club';
    } else {
      badge.className = 'sync-badge offline';
      badge.textContent = '💾 Local Only';
      badge.title = '';
    }
  }

  // ── Queue master sign-in ─────────────────────────────
  function renderAuth() {
    const el = document.getElementById('auth-status');
    if (!el || typeof Cloud === 'undefined') return;
    const user = Cloud.getUser();
    document.getElementById('auth-signed-in').style.display = user ? '' : 'none';
    document.getElementById('auth-signed-out').style.display = user ? 'none' : '';
    el.textContent = user ? `Signed in as ${user.email}` : 'Not signed in';
  }

  async function signIn() {
    const email = document.getElementById('auth-email').value.trim();
    const password = document.getElementById('auth-password').value;
    if (!email || !password) return toast('Enter email and password', 'warning');
    const { error } = await Cloud.signIn(email, password);
    if (error) return toast(`Sign-in failed: ${error.message}`, 'error');
    document.getElementById('auth-password').value = '';
    const clubs = await loadClubs();
    if (clubs.length) toast(`Signed in — ${Cloud.getClub().name}`, 'success');
    else Dialog.alert({
      title: 'No club for this account',
      message: `You are signed in, but this account is not a queue master of any club yet. Ask the court owner to add ${email} to your club.`,
    });
  }

  async function signUp() {
    const email = document.getElementById('auth-email').value.trim();
    const password = document.getElementById('auth-password').value;
    if (!email || password.length < 6) return toast('Enter your email and a password of at least 6 characters', 'warning');
    const { error, session } = await Cloud.signUp(email, password);
    if (error) return toast(`Could not create the account: ${error.message}`, 'error');
    document.getElementById('auth-password').value = '';
    if (session) {
      await loadClubs();
      renderAuth();
    }
    Dialog.alert({
      title: 'Account created',
      message: session
        ? `Next, ask the court owner to add ${email} to your club. Then sign in again (or reload) to start.`
        : `We sent a confirmation link to ${email}. Open it, then ask the court owner to add ${email} to your club and sign in here.`,
    });
  }

  async function signOut() {
    await Cloud.signOut();
    _myClubs = [];
    localStorage.removeItem(CLUB_KEY);
    await activateClub(null);
    toast('Signed out', 'info');
  }

  // ── Navigation ───────────────────────────────────────
  function switchTab(tab) {
    currentTab = tab;
    document.querySelectorAll('.tab-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.tab === tab);
    });
    document.querySelectorAll('.tab-panel').forEach(panel => {
      panel.classList.toggle('active', panel.id === `tab-${tab}`);
    });
    render();
    if (tab === 'sessions' && !_sessionReport) loadSessions();
  }

  // ── Rendering ────────────────────────────────────────
  let _currency = null; // settings.currency as of the last render

  function render() {
    const db = DB.get();
    _currency = db.settings.currency;
    renderSessionBar(db);
    renderDashboard(db);
    renderPlayers(db);
    renderQueue(db);
    renderHistory(db);
    renderPayments(db);
    renderSettings(db);
    renderSchedules(db);
  }

  function renderDashboard(db) {
    // Count players currently playing (in active matches)
    const playingIds = new Set();
    db.activeMatches.forEach(m => {
      [...m.teamA, ...m.teamB].forEach(id => playingIds.add(id));
    });
    const queueCount = db.queue.length;
    const playingCount = playingIds.size;
    const idleCount = db.players.length - queueCount - playingCount;

    // Stats cards
    document.getElementById('stat-players').textContent = db.players.length;
    document.getElementById('stat-queue').textContent = queueCount;
    document.getElementById('stat-playing').textContent = playingCount;
    document.getElementById('stat-idle').textContent = idleCount;
    document.getElementById('stat-active').textContent = db.activeMatches.length;
    document.getElementById('stat-completed').textContent = db.matches.length;

    // Courts overview
    const courtsEl = document.getElementById('courts-grid');
    courtsEl.innerHTML = db.courts.map(court => {
      const match = db.activeMatches.find(m => m.id === court.currentMatchId);
      const isActive = court.status === 'in-use' && match;

      let content = '';
      if (isActive) {
        const teamANames = match.teamA.map(id => {
          const p = db.players.find(pl => pl.id === id);
          return p ? `${p.name} (${p.skillLevel})` : 'Unknown';
        }).join(' & ');
        const teamBNames = match.teamB.map(id => {
          const p = db.players.find(pl => pl.id === id);
          return p ? `${p.name} (${p.skillLevel})` : 'Unknown';
        }).join(' & ');
        content = `
          <div class="court-match">
            <div class="court-team">${esc(teamANames)}</div>
            <div class="court-vs">VS</div>
            <div class="court-team">${esc(teamBNames)}</div>
            ${timerHtml(match.startedAt)}
            <div class="court-actions">
              <button class="btn btn-sm btn-finish" data-action="score" data-id="${esc(match.id)}">
                Enter Score
              </button>
              <button class="btn btn-sm btn-outline" data-action="cancel-match" data-id="${esc(match.id)}"
                title="End without a score — no rating change or shuttle fee">
                Cancel
              </button>
            </div>
          </div>`;
      } else {
        content = `<div class="court-empty">Available</div>`;
      }

      return `
        <div class="court-card ${isActive ? 'in-use' : 'available'}">
          <div class="court-header">${esc(court.name)}</div>
          ${content}
        </div>`;
    }).join('');

    // Auto-assign button state
    const queuePlayerIds = db.queue.map(q => q.id);
    const canAssign = db.queue.length >= (db.settings.gameMode === 'doubles' ? 4 : 2)
      && db.courts.some(c => c.status === 'available');
    const btn = document.getElementById('btn-auto-assign');
    if (btn) btn.disabled = !canAssign;

    renderManualMatch(db);
  }

  function renderManualMatch(db) {
    const mode = db.settings.gameMode;
    const teamSize = mode === 'doubles' ? 2 : 1;

    // Build list of available players (not currently in a match)
    const playingIds = new Set();
    db.activeMatches.forEach(m => [...m.teamA, ...m.teamB].forEach(id => playingIds.add(id)));
    const available = db.players.filter(p => !playingIds.has(p.id));

    const playerOptions = available.map(p =>
      `<option value="${esc(p.id)}">${esc(p.name)} (${esc(p.skillLevel)})</option>`
    ).join('');
    const emptyOption = `<option value="">— pick player —</option>`;

    // Render team slot selects
    ['a', 'b'].forEach(team => {
      const el = document.getElementById(`manual-team-${team}-slots`);
      if (!el) return;
      // Preserve current selections
      const existing = [...el.querySelectorAll('select')].map(s => s.value);
      el.innerHTML = Array.from({ length: teamSize }, (_, i) => `
        <div class="manual-slot">
          <select id="manual-${team}-${i}" onchange="App.renderDashboardManual()">
            ${emptyOption}${playerOptions}
          </select>
        </div>`).join('');
      // Restore selections
      existing.forEach((val, i) => {
        const sel = document.getElementById(`manual-${team}-${i}`);
        if (sel && val) sel.value = val;
      });
    });

    // Court dropdown — only available courts
    const courtSel = document.getElementById('manual-court');
    if (courtSel) {
      const prev = courtSel.value;
      const availCourts = db.courts.filter(c => c.status === 'available');
      courtSel.innerHTML = availCourts.length
        ? availCourts.map(c => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join('')
        : `<option value="">No courts available</option>`;
      if (prev && availCourts.find(c => c.id === prev)) courtSel.value = prev;
    }
  }

  // Called by select onchange to avoid full re-render resetting selections
  function renderDashboardManual() {
    renderManualMatch(DB.get());
  }

  // Holds validated picks while analysis dialog is open
  let _pendingManualMatch = null;

  function startManualMatch() {
    const db = DB.get();
    const mode = db.settings.gameMode;
    const teamSize = mode === 'doubles' ? 2 : 1;

    const teamA = Array.from({ length: teamSize }, (_, i) =>
      document.getElementById(`manual-a-${i}`)?.value).filter(Boolean);
    const teamB = Array.from({ length: teamSize }, (_, i) =>
      document.getElementById(`manual-b-${i}`)?.value).filter(Boolean);
    const courtId = document.getElementById('manual-court')?.value;

    if (teamA.length < teamSize || teamB.length < teamSize)
      return toast(`Select ${teamSize} player(s) for each team`, 'warning');

    const allPicked = [...teamA, ...teamB];
    if (new Set(allPicked).size < allPicked.length)
      return toast('A player cannot be on both teams', 'warning');

    if (!courtId) return toast('Select a court', 'warning');

    // Build and show analysis
    const analysis = buildMatchAnalysis(teamA, teamB, courtId, db);
    document.getElementById('analysis-content').innerHTML = analysis.html;
    document.getElementById('analysis-dialog').classList.add('open');
    _pendingManualMatch = { teamA, teamB, courtId, analysisData: analysis.data };
  }

  // ── Core analysis data extractor (used by dialog + auto-save) ──────────
  function getAnalysisData(teamA, teamB, courtId, db) {
    const getP = id => db.players.find(p => p.id === id);
    const playingIds = new Set();
    db.activeMatches.forEach(m => [...m.teamA, ...m.teamB].forEach(id => playingIds.add(id)));
    const court = db.courts.find(c => c.id === courtId);
    const avgRating = ids => {
      const r = ids.map(id => getP(id)?.rating || 1200);
      return Math.round(r.reduce((a, b) => a + b, 0) / r.length);
    };
    const avgA = avgRating(teamA);
    const avgB = avgRating(teamB);
    const ratingGap = Math.abs(avgA - avgB);
    const playingPicked = [...teamA, ...teamB].filter(id => playingIds.has(id));
    const flags = [];

    if (ratingGap > 400) {
      flags.push({ level: 'danger', icon: '⚠️', text: `Teams are heavily unbalanced — ${ratingGap} rating gap (ideal < 200). Expect a one-sided match.` });
    } else if (ratingGap > 200) {
      flags.push({ level: 'warning', icon: '⚡', text: `Teams are slightly unbalanced — ${ratingGap} rating gap. One team has a clear advantage.` });
    } else {
      flags.push({ level: 'ok', icon: '✅', text: `Teams are well balanced — only ${ratingGap} rating gap.` });
    }
    if (playingPicked.length > 0) {
      const names = playingPicked.map(id => getP(id)?.name).filter(Boolean).join(', ');
      flags.push({ level: 'danger', icon: '🔴', text: `${names} ${playingPicked.length > 1 ? 'are' : 'is'} already in an active match. Starting this will double-book them.` });
    }
    if (teamA.length > 1) {
      const gapA = Math.abs((getP(teamA[0])?.rating||1200)-(getP(teamA[1])?.rating||1200));
      const gapB = Math.abs((getP(teamB[0])?.rating||1200)-(getP(teamB[1])?.rating||1200));
      if (gapA > 500) flags.push({ level: 'warning', icon: '👥', text: `Team A partners have a large skill gap (${gapA} pts). Coordination may suffer.` });
      if (gapB > 500) flags.push({ level: 'warning', icon: '👥', text: `Team B partners have a large skill gap (${gapB} pts). Coordination may suffer.` });
    }
    [...teamA, ...teamB].forEach(id => {
      const p = getP(id); if (!p) return;
      if (p.streak >= 5) flags.push({ level: 'info', icon: '🔥', text: `${p.name} is on a ${p.streak}-game win streak — may be heavily favoured.` });
      if (p.streak <= -4) flags.push({ level: 'info', icon: '❄️', text: `${p.name} has lost ${Math.abs(p.streak)} in a row — consider a fairer match.` });
    });
    [...teamA, ...teamB].forEach(id => {
      const qEntry = db.queue.find(q => q.id === id);
      const games = qEntry?.gamesPlayedToday || 0;
      if (games >= 4) { const p = getP(id); flags.push({ level: 'warning', icon: '😣', text: `${p?.name} has already played ${games} games today — may be fatigued.` }); }
    });
    [...teamA, ...teamB].forEach(id => {
      const p = getP(id); if (!p) return;
      if (p.matchesPlayed === 0) flags.push({ level: 'info', icon: '🆕', text: `${p.name} has never played — rating (${p.rating}) is unproven.` });
      else if (p.matchesPlayed < 5) flags.push({ level: 'info', icon: '🆕', text: `${p.name} has only ${p.matchesPlayed} match${p.matchesPlayed > 1 ? 'es' : ''} — rating may not reflect true skill yet.` });
    });
    const allGamesToday = db.players.map(p => db.queue.find(e => e.id === p.id)?.gamesPlayedToday || 0);
    const maxGamesToday = Math.max(...allGamesToday, 0);
    const avgGamesToday = allGamesToday.reduce((a, b) => a + b, 0) / (allGamesToday.length || 1);
    [...teamA, ...teamB].forEach(id => {
      const p = getP(id); if (!p) return;
      const games = db.queue.find(q => q.id === id)?.gamesPlayedToday || 0;
      if (maxGamesToday >= 3 && games === maxGamesToday && games > Math.ceil(avgGamesToday))
        flags.push({ level: 'warning', icon: '🔄', text: `${p.name} is one of today's most frequent players (${games} games) while others have had fewer.` });
    });
    const pickedIds = new Set([...teamA, ...teamB]);
    const sideline = db.players.filter(p => {
      const games = db.queue.find(e => e.id === p.id)?.gamesPlayedToday || 0;
      return games === 0 && maxGamesToday >= 2 && !pickedIds.has(p.id) && !playingIds.has(p.id);
    });
    if (sideline.length > 0) {
      const names = sideline.slice(0, 3).map(p => p.name).join(', ');
      const more = sideline.length > 3 ? ` +${sideline.length - 3} more` : '';
      flags.push({ level: 'info', icon: '⏳', text: `${names}${more} ${sideline.length === 1 ? 'has' : 'have'} not played today — consider giving them priority.` });
    }
    let quality;
    if (ratingGap <= 200 && playingPicked.length === 0) quality = 'good';
    else if (ratingGap <= 400 && playingPicked.length === 0) quality = 'fair';
    else quality = 'poor';

    // ── FairnessEngine supplemental checks (rest, exclusions, frequency) ──
    try {
      const exclusions = db.exclusions || {}; // refreshed from the cloud on every sync
      const recentForFairness = db.matches.slice(0, 20).map(m => ({
        team_a: m.teamA, team_b: m.teamB, is_active: false, ended_at: m.endedAt ? new Date(m.endedAt).toISOString() : null,
      }));
      const queueForFairness = db.queue.map(q => ({ player_id: q.id, queued_at: new Date(q.joinedAt || 0).toISOString() }));
      const fe = FairnessEngine.analyze({ teamA, teamB, allPlayers: db.players, recentMatches: recentForFairness, queue: queueForFairness, exclusions });
      if (fe.rest?.violations?.length) {
        fe.rest.violations.forEach(v => flags.push({ level: 'warning', icon: '😮‍💨', text: v.message + ' — needs a rest.' }));
      }
      if (fe.frequency?.warnings?.length) {
        fe.frequency.warnings.forEach(w => flags.push({ level: 'warning', icon: '🔁', text: w.message }));
      }
    } catch(e) {}

    return {
      teamAAvg: avgA, teamBAvg: avgB, ratingGap, quality, flags,
      teamAPlayers: teamA.map(id => ({ id, name: getP(id)?.name||'Unknown', level: getP(id)?.skillLevel||'?' })),
      teamBPlayers: teamB.map(id => ({ id, name: getP(id)?.name||'Unknown', level: getP(id)?.skillLevel||'?' })),
      courtName: court?.name || courtId,
    };
  }

  function buildMatchAnalysis(teamA, teamB, courtId, db) {
    const data = getAnalysisData(teamA, teamB, courtId, db);
    const { teamAAvg, teamBAvg, ratingGap, quality, flags, courtName } = data;
    const getP = id => db.players.find(p => p.id === id);
    const playingIds = new Set();
    db.activeMatches.forEach(m => [...m.teamA, ...m.teamB].forEach(id => playingIds.add(id)));
    const queueIds = new Set(db.queue.map(q => q.id));
    const avgRating = ids => {
      const r = ids.map(id => getP(id)?.rating || 1200);
      return Math.round(r.reduce((a, b) => a + b, 0) / r.length);
    };
    const teamCard = (ids, label) => {
      const players = ids.map(id => {
        const p = getP(id); if (!p) return '';
        const status = playingIds.has(id) ? '🔴 Playing' : queueIds.has(id) ? '🟡 In Queue' : '🟢 Idle';
        const streak = p.streak > 0 ? ` 🔥${p.streak}W` : p.streak < 0 ? ` ❄️${Math.abs(p.streak)}L` : '';
        const games = db.queue.find(q => q.id === id)?.gamesPlayedToday || 0;
        const newTag = p.matchesPlayed < 5 ? ` 🆕 New (${p.matchesPlayed} total)` : ` · ${p.matchesPlayed} matches`;
        return `<div class="analysis-player">
          <span class="level-badge level-${p.skillLevel.replace('+','p')}">${esc(p.skillLevel)}</span>
          <span><strong>${esc(p.name)}</strong>${streak}</span>
          <span class="analysis-player-rating">${p.rating} · ${status}${games > 0 ? ` · ${games} today` : ''}${newTag}</span>
        </div>`;
      }).join('');
      return `<div class="analysis-team">
        <div class="analysis-team-name">${label}</div>
        ${players}
        <div class="analysis-team-avg">Avg rating: <strong>${avgRating(ids)}</strong></div>
      </div>`;
    };
    const qualityLabel = quality === 'good' ? '✅ Good match — well balanced, no issues.'
      : quality === 'fair' ? '⚡ Fair match — slight imbalance but playable.'
      : '⚠️ Poor match — significant issues found. Review before proceeding.';
    const flagsHtml = flags.map(f => `<div class="analysis-flag ${esc(f.level)}">${f.icon} ${esc(f.text)}</div>`).join('');
    const html = `
      <div class="analysis-section">
        <h4>Teams</h4>
        <div class="analysis-teams">
          ${teamCard(teamA, 'Team A')}
          ${teamCard(teamB, 'Team B')}
        </div>
      </div>
      <div class="analysis-section">
        <h4>Overall Quality</h4>
        <div class="analysis-quality ${quality}">${qualityLabel}</div>
      </div>
      <div class="analysis-section">
        <h4>Flags (${flags.length})</h4>
        <div class="analysis-flags">${flagsHtml}</div>
      </div>
      <div class="analysis-section" style="color:var(--text-muted);font-size:.82rem">
        Court: <strong style="color:var(--text)">${esc(courtName)}</strong>
      </div>`;
    return { html, quality, data };
  }

  function confirmManualMatch() {
    if (!_pendingManualMatch) return;
    const { teamA, teamB, courtId, analysisData } = _pendingManualMatch;
    _pendingManualMatch = null;
    document.getElementById('analysis-dialog').classList.remove('open');
    const match = DB.createMatch(courtId, teamA, teamB);
    if (!match) {
      render();
      return toast('That court is no longer available', 'warning');
    }
    DB.saveMatchAnalysis({
      id: crypto.randomUUID(),
      matchId: match.id,
      source: 'manual',
      createdAt: Date.now(),
      courtId, teamA, teamB,
      ...analysisData,
    });
    toast('Match started!', 'success');
    render();
  }

  function closeAnalysisDialog() {
    document.getElementById('analysis-dialog').classList.remove('open');
    _pendingManualMatch = null;
  }

  function clearManualMatch() {
    const db = DB.get();
    const teamSize = db.settings.gameMode === 'doubles' ? 2 : 1;
    ['a', 'b'].forEach(team => {
      Array.from({ length: teamSize }, (_, i) => {
        const sel = document.getElementById(`manual-${team}-${i}`);
        if (sel) sel.value = '';
      });
    });
  }

  function renderPlayers(db) {
    const tbody = document.getElementById('players-tbody');
    if (!tbody) return;

    const queueIds = new Set(db.queue.map(q => q.id));
    const sorted = [...db.players].sort((a, b) => b.rating - a.rating);
    tbody.innerHTML = sorted.map((p, i) => {
      const inQueue = queueIds.has(p.id);
      const inMatch = db.activeMatches.some(m =>
        [...m.teamA, ...m.teamB].includes(p.id));
      const statusBadge = inMatch ? '<span class="badge playing">Playing</span>'
        : inQueue ? '<span class="badge queued">In Queue</span>'
        : '<span class="badge idle">Idle</span>';
      const winRate = p.matchesPlayed > 0
        ? Math.round((p.wins / p.matchesPlayed) * 100) + '%'
        : '-';
      const streakStr = p.streak > 0 ? `🔥${p.streak}W` : p.streak < 0 ? `${Math.abs(p.streak)}L` : '-';

      return `<tr>
        <td>${i + 1}</td>
        <td><strong>${esc(p.name)}</strong>${memberStar(db, p.id)}
          <div class="player-prefs">${esc(playProfileSummary(p))}</div></td>
        <td><button class="gender-toggle ${p.gender ? `gender-${p.gender}` : ''}" data-action="cycle-gender" data-id="${esc(p.id)}"
              title="Doubles side: ${esc(playsAsLabel(p.gender))} — click to change">${genderMark(p)}</button></td>
        <td>${p.rating}</td>
        <td><span class="level-badge level-${p.skillLevel.replace('+','p')}">${esc(p.skillLevel)}</span></td>
        <td>${p.matchesPlayed}</td>
        <td>${winRate}</td>
        <td>${streakStr}</td>
        <td>${statusBadge}</td>
        <td>
          ${!inMatch && !inQueue ? `<button class="btn btn-xs btn-queue" data-action="enqueue" data-id="${esc(p.id)}">+ Queue</button>` : ''}
          ${inQueue ? `<button class="btn btn-xs btn-dequeue" data-action="dequeue" data-id="${esc(p.id)}">- Queue</button>` : ''}
          <button class="btn btn-xs" data-action="edit-player" data-id="${esc(p.id)}" title="Level, play preferences, membership">✎</button>
          ${!inMatch ? `<button class="btn btn-xs btn-danger" data-action="remove-player" data-id="${esc(p.id)}">✕</button>` : ''}
        </td>
      </tr>`;
    }).join('');
  }

  function renderQueue(db) {
    const listEl = document.getElementById('queue-list');
    if (!listEl) return;

    if (db.queue.length === 0) {
      listEl.innerHTML = '<div class="empty-state">No players in queue. Add players from the Players tab.</div>';
      return;
    }

    const now = Date.now();
    listEl.innerHTML = db.queue.map((qEntry, i) => {
      const p = db.players.find(pl => pl.id === qEntry.id);
      if (!p) return '';
      const waitMins = Math.floor((now - qEntry.joinedAt) / 60000);
      const waitStr = waitMins >= 60 ? `${Math.floor(waitMins/60)}h ${waitMins%60}m` : `${waitMins}m`;
      const gamesStr = qEntry.gamesPlayedToday || 0;
      return `
        <div class="queue-item" data-id="${esc(qEntry.id)}">
          <span class="queue-pos">${i + 1}</span>
          <span class="queue-name">${esc(p.name)}${memberStar(db, p.id)}${p.gender ? ` <span class="gender-mark gender-${p.gender}">${genderMark(p)}</span>` : ''}</span>
          <span class="level-badge level-${p.skillLevel.replace('+','p')}">${esc(p.skillLevel)}</span>
          <span class="queue-rating">⭐ ${p.rating}</span>
          <span class="queue-wait" title="Wait time">⏱ ${waitStr}</span>
          <span class="queue-games" title="Games played today">🎮 ${gamesStr}</span>
          <div class="queue-actions">
            ${i > 0 ? `<button class="btn btn-xs" data-action="move-up" data-id="${esc(qEntry.id)}">▲</button>` : ''}
            ${i < db.queue.length - 1 ? `<button class="btn btn-xs" data-action="move-down" data-id="${esc(qEntry.id)}">▼</button>` : ''}
            <button class="btn btn-xs btn-danger" data-action="dequeue" data-id="${esc(qEntry.id)}">✕</button>
          </div>
        </div>`;
    }).join('');

    // Matchmaker preview
    const preview = document.getElementById('match-preview');
    if (preview) {
      const proposals = Matchmaker.findMatches();
      if (proposals.length > 0) {
        preview.innerHTML = '<h4>Next Matches Preview</h4>' + proposals.map(p => {
          const names = ids => ids.map(id => {
            const pl = db.players.find(x => x.id === id);
            return pl ? `${pl.name} (${pl.skillLevel})` : '?';
          }).join(' & ');
          const teamANames = names(p.teamA);
          const teamBNames = names(p.teamB);
          const court = db.courts.find(c => c.id === p.courtId);
          return `<div class="preview-match">
            <span class="preview-court">${esc(court?.name || '?')}</span>
            ${p.label ? `<span class="lineup-label">${esc(p.label)}</span>` : ''}
            <span>${esc(teamANames)}</span>
            <span class="preview-vs">vs</span>
            <span>${esc(teamBNames)}</span>
          </div>`;
        }).join('');
      } else {
        const needed = db.settings.gameMode === 'doubles' ? 4 : 2;
        const idle = db.queue.filter(q => !db.activeMatches.some(m => [...m.teamA, ...m.teamB].includes(q.id))).length;
        const freeCourt = db.courts.some(c => c.status === 'available');
        preview.innerHTML = freeCourt && idle >= needed
          ? '<div class="empty-state">No line-up fits the doubles format or the players\' "prefer not to play with" choices — pick players manually, or change Doubles format in Settings.</div>'
          : '<div class="empty-state">Not enough players or courts for a match.</div>';
      }
    }
  }

  function renderHistory(db) {
    const listEl = document.getElementById('history-list');
    const logEl = document.getElementById('analysis-log');
    if (!listEl) return;
    listEl.style.display = currentHistoryView === 'results' ? '' : 'none';
    if (logEl) logEl.style.display = currentHistoryView === 'analysis' ? '' : 'none';
    if (currentHistoryView === 'analysis') { renderAnalysisLog(db); return; }

    if (db.matches.length === 0) {
      listEl.innerHTML = '<div class="empty-state">No matches played yet.</div>';
      return;
    }

    listEl.innerHTML = db.matches.slice(0, 50).map(m => {
      const teamANames = m.teamA.map(id => playerName(id, db)).join(' & ');
      const teamBNames = m.teamB.map(id => playerName(id, db)).join(' & ');
      const court = db.courts.find(c => c.id === m.courtId);
      const date = new Date(m.endedAt || m.startedAt).toLocaleString();
      const duration = m.endedAt ? formatDuration(m.endedAt - m.startedAt) : '-';
      const winnerClass = (side) => m.winner === side ? 'winner' : 'loser';

      return `
        <div class="history-item">
          <div class="history-header">
            <span class="history-court">${esc(court?.name || '?')}</span>
            <span class="history-date">${date}</span>
            <span class="history-duration">${duration}</span>
          </div>
          <div class="history-teams">
            <span class="history-team ${winnerClass('A')}">${esc(teamANames)}</span>
            <span class="history-score">${m.scoreA} - ${m.scoreB}</span>
            <span class="history-team ${winnerClass('B')}">${esc(teamBNames)}</span>
          </div>
        </div>`;
    }).join('');
  }

  function switchHistoryView(view) {
    currentHistoryView = view;
    document.querySelectorAll('.hist-toggle-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.view === view);
    });
    renderHistory(DB.get());
  }

  function renderAnalysisLog(db) {
    const el = document.getElementById('analysis-log');
    if (!el) return;
    const analyses = db.matchAnalyses || [];
    if (analyses.length === 0) {
      el.innerHTML = '<div class="empty-state">No match analyses recorded yet. Start matches to begin logging.</div>';
      return;
    }
    const todayStart = new Date(); todayStart.setHours(0, 0, 0, 0);
    const today = analyses.filter(a => a.createdAt >= todayStart.getTime());
    const todayManual = today.filter(a => a.source === 'manual');
    const todayAuto = today.filter(a => a.source === 'auto');

    let summaryHtml = '';
    if (today.length > 0) {
      const qDist = { good: 0, fair: 0, poor: 0 };
      todayManual.forEach(a => { if (qDist[a.quality] !== undefined) qDist[a.quality]++; });
      const freq = {};
      todayManual.forEach(a => {
        [...(a.teamA||[]), ...(a.teamB||[])].forEach(id => { freq[id] = (freq[id]||0)+1; });
      });
      const sortedFreq = Object.entries(freq).sort((a, b) => b[1]-a[1]);
      const topPicked = sortedFreq.slice(0, 3).map(([id, n]) => {
        const p = db.players.find(pl => pl.id === id);
        return p ? `${esc(p.name)} (${n}×)` : '';
      }).filter(Boolean).join(', ');
      const pickedInManual = new Set(Object.keys(freq));
      const notPicked = db.players.filter(p => !pickedInManual.has(p.id)).map(p => esc(p.name));

      // Fairness concerns
      const issues = [];
      if (todayManual.length >= 3 && qDist.poor >= Math.ceil(todayManual.length * 0.4))
        issues.push(`${qDist.poor}/${todayManual.length} manual matches were poor quality`);
      if (todayManual.length >= 4 && notPicked.length >= db.players.length * 0.4)
        issues.push(`${notPicked.length} players were never picked in manual matches`);
      if (sortedFreq.length > 0 && sortedFreq[0][1] >= 3 && sortedFreq[0][1] >= todayManual.length * 0.5) {
        const p = db.players.find(pl => pl.id === sortedFreq[0][0]);
        if (p) issues.push(`${esc(p.name)} appeared in ${sortedFreq[0][1]}/${todayManual.length} manual matches (possible favouritism)`);
      }
      const fairnessHtml = issues.length > 0
        ? `<div class="fairness-alert">⚠️ Fairness concerns detected:<ul>${issues.map(i => `<li>${i}</li>`).join('')}</ul></div>`
        : todayManual.length >= 2
          ? `<div class="fairness-ok">✅ No fairness concerns detected in today’s manual matches.</div>` : '';

      summaryHtml = `
        <div class="analysis-summary-card">
          <h4>Today’s Session — ${today.length} match${today.length !== 1 ? 'es' : ''}</h4>
          <div class="summary-stats-row">
            <span class="summary-pill auto">⚡ ${todayAuto.length} Auto</span>
            <span class="summary-pill manual">✋ ${todayManual.length} Manual</span>
            ${todayManual.length > 0 ? `
              <span class="summary-pill good">✅ ${qDist.good} Good</span>
              <span class="summary-pill fair">⚡ ${qDist.fair} Fair</span>
              <span class="summary-pill poor">⚠️ ${qDist.poor} Poor</span>` : ''}
          </div>
          ${topPicked ? `<div class="summary-note">Most picked manually: <strong>${topPicked}</strong></div>` : ''}
          ${notPicked.length > 0 && todayManual.length >= 2 ? `<div class="summary-note muted">Not manually picked today: ${notPicked.slice(0, 5).join(', ')}${notPicked.length > 5 ? ` +${notPicked.length-5} more` : ''}</div>` : ''}
          ${fairnessHtml}
        </div>`;
    }

    const entriesHtml = analyses.slice(0, 100).map(a => {
      const date = new Date(a.createdAt);
      const isToday = date >= todayStart;
      const timeStr = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      const dateStr = isToday ? 'Today' : date.toLocaleDateString();
      const sourceBadge = a.source === 'manual'
        ? '<span class="source-badge manual">✋ Manual</span>'
        : '<span class="source-badge auto">⚡ Auto</span>';
      const qLabel = a.quality === 'good' ? '✅ Good' : a.quality === 'fair' ? '⚡ Fair' : '⚠️ Poor';
      const teamAStr = (a.teamAPlayers||[]).map(p => `${esc(p.name)} (${esc(p.level)})`).join(' & ')
        || (a.teamA||[]).map(id => { const p = db.players.find(pl => pl.id === id); return p ? esc(p.name) : 'Unknown'; }).join(' & ');
      const teamBStr = (a.teamBPlayers||[]).map(p => `${esc(p.name)} (${esc(p.level)})`).join(' & ')
        || (a.teamB||[]).map(id => { const p = db.players.find(pl => pl.id === id); return p ? esc(p.name) : 'Unknown'; }).join(' & ');
      const critFlags = (a.flags||[]).filter(f => f.level === 'danger' || f.level === 'warning').slice(0, 2);
      const flagsHtml = critFlags.map(f => `<div class="log-flag-mini ${esc(f.level)}">${esc(f.icon)} ${esc(f.text)}</div>`).join('');
      return `
        <div class="analysis-log-entry ${a.quality}">
          <div class="log-entry-header">
            <div class="log-entry-left">
              ${sourceBadge}
              <span class="log-court-name">${esc(a.courtName||a.courtId||'')}</span>
              <span class="log-time-info">${timeStr} · ${dateStr}</span>
            </div>
            <span class="quality-pill ${a.quality}">${qLabel}</span>
          </div>
          <div class="log-teams-row">
            <span class="log-team-name">${teamAStr}</span>
            <span class="log-vs-badge">VS</span>
            <span class="log-team-name">${teamBStr}</span>
            <span class="log-gap">Δ${a.ratingGap||0}</span>
          </div>
          ${flagsHtml ? `<div class="log-flags-list">${flagsHtml}</div>` : ''}
        </div>`;
    }).join('');

    el.innerHTML = summaryHtml + entriesHtml;
  }

  function renderPayments(db) {
    // Shuttle cost info
    const costInfo = document.getElementById('shuttle-cost-info');
    if (costInfo) {
      costInfo.textContent = `Shuttle cost: ${money(db.settings.shuttleCost)} per player per game`;
    }

    // Player dropdown for recording payments
    const paySelect = document.getElementById('pay-player');
    if (paySelect) {
      const currentVal = paySelect.value;
      paySelect.innerHTML = db.players
        .sort((a, b) => a.name.localeCompare(b.name))
        .map(p => `<option value="${esc(p.id)}">${esc(p.name)}</option>`)
        .join('');
      if (currentVal && db.players.find(p => p.id === currentVal)) {
        paySelect.value = currentVal;
      }
    }

    // Balance table
    const tbody = document.getElementById('payments-tbody');
    if (tbody) {
      let totalOwed = 0;
      const rows = db.players
        .map(p => {
          const charges = db.payments.filter(pm => pm.playerId === p.id && pm.type === 'charge');
          const payments = db.payments.filter(pm => pm.playerId === p.id && pm.type === 'payment');
          const totalCharged = charges.reduce((sum, pm) => sum + pm.amount, 0);
          const totalPaid = payments.reduce((sum, pm) => sum + pm.amount, 0);
          const balance = totalCharged - totalPaid;
          const gamesCharged = charges.length;
          if (balance > 0) totalOwed += balance;
          return { p, gamesCharged, totalCharged, totalPaid, balance };
        })
        .sort((a, b) => b.balance - a.balance);

      tbody.innerHTML = rows.map(({ p, gamesCharged, totalCharged, totalPaid, balance }) => {
        const balanceClass = balance > 0 ? 'payment-owes' : balance < 0 ? 'payment-credit' : 'payment-clear';
        const balanceStr = money(balance);
        return `<tr>
          <td><strong>${esc(p.name)}</strong></td>
          <td>${gamesCharged}</td>
          <td>${money(totalCharged)}</td>
          <td>${money(totalPaid)}</td>
          <td><span class="badge ${balanceClass}">${balanceStr}</span></td>
          <td>
            ${balance > 0 ? `<button class="btn btn-xs btn-success" data-action="settle" data-id="${esc(p.id)}">Settle</button>` : ''}
          </td>
        </tr>`;
      }).join('');

      // Total summary
      const totalEl = document.getElementById('payment-total-owed');
      if (totalEl) {
        totalEl.textContent = `Total outstanding: ${money(totalOwed)}`;
      }
    }

    // Transaction log
    const logEl = document.getElementById('payment-log');
    if (logEl) {
      if (db.payments.length === 0) {
        logEl.innerHTML = '<div class="empty-state">No transactions yet. Fees are charged when matches finish.</div>';
      } else {
        logEl.innerHTML = [...db.payments]
          .sort((a, b) => b.createdAt - a.createdAt)
          .slice(0, 50)
          .map(pm => {
            const player = db.players.find(p => p.id === pm.playerId);
            const name = player ? esc(player.name) : 'Unknown';
            const icon = pm.type === 'charge' ? '🔴' : '🟢';
            const sign = pm.type === 'charge' ? '+' : '-';
            const date = new Date(pm.createdAt).toLocaleString();
            return `<div class="payment-log-item">
              <span class="payment-log-icon">${icon}</span>
              <span class="payment-log-name">${name}</span>
              <span class="payment-log-amount ${esc(pm.type)}">${sign}${money(pm.amount)}</span>
              <span class="payment-log-note">${esc(pm.note || '')}</span>
              <span class="payment-log-date">${date}</span>
            </div>`;
          }).join('');
      }
    }
  }

  function renderSettings(db) {
    const el = document.getElementById('settings-form');
    if (!el) return;
    const s = db.settings;
    document.getElementById('set-courts').value = s.courtCount;
    document.getElementById('set-mode').value = s.gameMode;
    document.getElementById('set-doubles-format').value = s.doublesFormat || 'prefer-mixed';
    renderCurrencyOptions(s.currency);
    document.getElementById('set-shuttle-cost').value = s.shuttleCost;
    document.getElementById('set-challenge').value = s.challengeFactor;
    document.getElementById('set-max-points').value = s.maxPointsPerSet;
    document.getElementById('challenge-val').textContent = Math.round(s.challengeFactor * 100) + '%';
  }

  // ── Actions ──────────────────────────────────────────
  function addPlayer() {
    const nameInput = document.getElementById('player-name');
    const levelInput = document.getElementById('player-level');
    const genderInput = document.getElementById('player-gender');
    const name = nameInput.value.trim();
    if (!name) return toast('Enter a player name', 'warning');
    DB.addPlayer(name, levelInput.value, genderInput?.value || null);
    nameInput.value = '';
    toast(`${name} added!`, 'success');
    render();
  }

  /** Sign-up answer for the QM: never says whether "any" was "either" or "prefer not to say". */
  function playsAsLabel(g) {
    return g === 'M' ? "♂ men's side" : g === 'F' ? "♀ women's side" : 'any side';
  }

  function memberStar(db, playerId) {
    const m = DB.activeMembership(db, playerId);
    return m ? ` <span class="member-star" title="Member (${esc(m.plan)}) until ${esc(m.endsOn)}">⭐</span>` : '';
  }

  const GAME_TYPE_LABEL = { mixed: 'Mixed', same: "Men's/Women's" };
  /** "Mixed only · competitive · level from quiz" */
  function playProfileSummary(p) {
    const bits = [];
    if (p.gameTypes) bits.push(`${GAME_TYPE_LABEL[p.gameTypes[0]]} only`);
    else if (p.gamePriority) bits.push(`All-rounder, prefers ${GAME_TYPE_LABEL[p.gamePriority].toLowerCase()}`);
    if (p.playStyle) bits.push(p.playStyle);
    if (p.levelSource && p.levelSource !== 'qm' && p.levelSource !== 'letters') {
      bits.push(`level ${typeof Levels !== 'undefined' ? Levels.SOURCES[p.levelSource] : p.levelSource} — check`);
    }
    return bits.join(' · ');
  }

  // ── Player dialog: level, play preferences, membership ──
  let _editingPlayerId = null;

  function openPlayerDialog(id) {
    const db = DB.get();
    const p = db.players.find(x => x.id === id);
    if (!p) return;
    _editingPlayerId = id;
    document.getElementById('pd-title').textContent = p.name;
    document.getElementById('pd-level').value = p.skillLevel;
    document.getElementById('pd-level-note').textContent = p.levelSource && p.levelSource !== 'qm'
      ? `The player ${typeof Levels !== 'undefined' ? Levels.SOURCES[p.levelSource] : p.levelSource}. Saving confirms the level.`
      : '';
    document.getElementById('pd-side').value = p.gender || '';
    document.getElementById('pd-games').value = p.gameTypes ? p.gameTypes[0] : '';
    document.getElementById('pd-priority').value = p.gamePriority || '';
    document.getElementById('pd-style').value = p.playStyle || '';
    togglePriority();
    // Membership
    const m = DB.activeMembership(db, id);
    const latest = (db.memberships || []).filter(x => x.playerId === id).sort((a, b) => (a.endsOn < b.endsOn ? 1 : -1))[0];
    document.getElementById('pd-membership').innerHTML = m
      ? `⭐ Member — <strong>${esc(m.plan)}</strong>, ${esc(m.startsOn)} to ${esc(m.endsOn)}`
      : latest ? `Not a member now (last: ${esc(latest.plan)}, ended ${esc(latest.endsOn)})` : 'Not a member';
    const today = DB.isoDate();
    const start = m && m.endsOn >= today ? nextDayISO(m.endsOn) : today;
    document.getElementById('pd-m-start').value = start;
    document.getElementById('pd-m-plan').value = '1 year';
    applyMembershipPlan();
    document.getElementById('pd-m-amount').value = '';
    document.getElementById('pd-m-add').textContent = m ? 'Renew' : 'Add membership';
    // App account (007)
    const loginEl = document.getElementById('pd-login');
    loginEl.textContent = '';
    document.getElementById('pd-reset').style.display = 'none';
    if (typeof Cloud !== 'undefined' && Cloud.isConnected()) {
      Cloud.getPlayerLogins().then(logins => {
        if (!logins || _editingPlayerId !== id) return;
        const login = logins[id];
        loginEl.textContent = login ? `App login: ${login}` : 'No app account yet';
        document.getElementById('pd-reset').style.display = login ? '' : 'none';
      });
    }
    document.getElementById('player-dialog').classList.add('open');
  }

  /** Forgotten password: set a temporary one and show it to read out to the player. */
  async function resetPlayerPassword() {
    const id = _editingPlayerId;
    if (!id) return;
    const name = playerName(id, DB.get());
    if (!(await Dialog.confirm({
      title: `Reset ${name}'s app password?`,
      message: 'A new temporary password is created. Give it to the player; they can sign in with it on any phone.',
      confirmText: 'Reset password',
    }))) return;
    const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789'; // no look-alikes (l/1, o/0)
    const bytes = crypto.getRandomValues(new Uint8Array(8));
    const temp = Array.from(bytes, b => alphabet[b % alphabet.length]).join('');
    const { login, error } = await Cloud.resetPlayerPassword(id, temp);
    if (error) return toast(`Couldn't reset: ${error.message}`, 'error');
    Dialog.alert({ title: 'New password', message: `Login ID: ${login}`, details: [`Password: ${temp}`], note: 'Tell the player; it is not shown again.' });
  }

  function closePlayerDialog() {
    _editingPlayerId = null;
    document.getElementById('player-dialog').classList.remove('open');
  }

  function togglePriority() {
    document.getElementById('pd-priority-wrap').style.display = document.getElementById('pd-games').value ? 'none' : '';
  }

  function savePlayerDialog() {
    const db = DB.get();
    const p = db.players.find(x => x.id === _editingPlayerId);
    if (!p) return closePlayerDialog();
    const level = document.getElementById('pd-level').value;
    const games = document.getElementById('pd-games').value;
    const changes = {
      gender: document.getElementById('pd-side').value || null,
      gameTypes: games ? [games] : null,
      gamePriority: games ? null : (document.getElementById('pd-priority').value || null),
      playStyle: document.getElementById('pd-style').value || null,
    };
    if (level !== p.skillLevel || (p.levelSource && p.levelSource !== 'qm')) {
      changes.skillLevel = level;
      changes.levelSource = 'qm';
      // No games yet: start their rating from the confirmed level
      if (!p.matchesPlayed && level !== p.skillLevel) changes.rating = DB.LEVEL_RATINGS[level] ?? p.rating;
    }
    DB.updatePlayer(p.id, changes);
    closePlayerDialog();
    toast(`${p.name} updated`, 'success');
    render();
  }

  function nextDayISO(iso) {
    const [y, m, d] = iso.split('-').map(Number);
    return DB.isoDate(new Date(y, m - 1, d + 1).getTime());
  }

  /** 6 months / 1 year → end date (start + N months − 1 day); Custom leaves it. */
  function applyMembershipPlan() {
    const plan = document.getElementById('pd-m-plan').value;
    const start = document.getElementById('pd-m-start').value;
    const months = plan === '6 months' ? 6 : plan === '1 year' ? 12 : 0;
    if (!months || !start) return;
    const [y, m, d] = start.split('-').map(Number);
    const lastOfMonth = new Date(y, m - 1 + months + 1, 0).getDate();
    const end = d > lastOfMonth ? new Date(y, m - 1 + months, lastOfMonth) : new Date(y, m - 1 + months, d - 1);
    document.getElementById('pd-m-end').value = DB.isoDate(end.getTime());
  }

  function addMembershipFromDialog() {
    const id = _editingPlayerId;
    if (!id) return;
    const planSel = document.getElementById('pd-m-plan').value;
    const result = DB.addMembership({
      playerId: id,
      plan: planSel === 'custom' ? 'Custom' : planSel,
      startsOn: document.getElementById('pd-m-start').value,
      endsOn: document.getElementById('pd-m-end').value,
      amountPaid: document.getElementById('pd-m-amount').value,
    });
    if (!result.ok) return toast(result.reason, 'warning');
    toast(`Membership saved for ${playerName(id, DB.get())}`, 'success');
    openPlayerDialog(id); // refresh the dialog
    render();
  }

  /** ♂ / ♀ / – */
  function genderMark(p) {
    return p?.gender === 'M' ? '♂' : p?.gender === 'F' ? '♀' : '–';
  }

  /** Players tab: not set → man → woman → not set */
  function cycleGender(id) {
    const p = DB.get().players.find(x => x.id === id);
    if (!p) return;
    const next = p.gender === 'M' ? 'F' : p.gender === 'F' ? null : 'M';
    DB.updatePlayer(id, { gender: next });
    render();
  }

  async function confirmRemovePlayer(id) {
    const name = playerName(id, DB.get());
    if (!(await Dialog.confirm({
      title: `Remove ${name}?`,
      message: 'They will be taken off the player list and the queue. Their past matches stay in history.',
      confirmText: 'Remove player',
      danger: true,
    }))) return;
    if (!DB.removePlayer(id)) return toast(`${name} is in a match — finish it first`, 'warning');
    toast(`${name} removed`, 'info');
    render();
  }

  /** Members-only session: confirm before queueing a walk-in. */
  async function okForSession(playerId) {
    const db = DB.get();
    if (!db.session?.membersOnly || DB.isMember(db, playerId)) return true;
    return Dialog.confirm({
      title: `${playerName(playerId, db)} isn't a member`,
      message: `${db.session.name} is members only. Add them to the queue anyway?`,
      note: 'Automatic matching skips non-members in a members-only session; you can still put them on a court yourself.',
      confirmText: 'Add anyway',
    });
  }

  async function enqueuePlayer(id) {
    if (!(await okForSession(id))) return;
    DB.enqueue(id);
    toast('Added to queue', 'success');
    render();
  }

  function dequeuePlayer(id) {
    DB.dequeue(id);
    toast('Removed from queue', 'info');
    render();
  }

  function enqueueAll() {
    const db = DB.get();
    const inMatch = new Set();
    db.activeMatches.forEach(m => [...m.teamA, ...m.teamB].forEach(id => inMatch.add(id)));
    const queueIds = new Set(db.queue.map(q => q.id));
    DB.enqueueMany(db.players.filter(p => !queueIds.has(p.id) && !inMatch.has(p.id)).map(p => p.id));
    toast('All available players queued', 'success');
    render();
  }

  function clearQueue() {
    DB.clearQueue();
    toast('Queue cleared', 'info');
    render();
  }

  function moveInQueue(id, direction) {
    const db = DB.get();
    const idx = db.queue.findIndex(q => q.id === id);
    const newIdx = idx + direction;
    if (idx === -1 || newIdx < 0 || newIdx >= db.queue.length) return;
    [db.queue[idx], db.queue[newIdx]] = [db.queue[newIdx], db.queue[idx]];
    DB.reorderQueue(db.queue);
    render();
  }

  function autoAssign() {
    const proposals = Matchmaker.findMatches();
    if (proposals.length === 0) {
      toast('No matches available', 'warning');
      render();
      return;
    }
    for (const { courtId, teamA, teamB } of proposals) {
      const analysisData = getAnalysisData(teamA, teamB, courtId, DB.get());
      const match = DB.createMatch(courtId, teamA, teamB);
      if (match) {
        DB.saveMatchAnalysis({
          id: crypto.randomUUID(),
          matchId: match.id,
          source: 'auto',
          createdAt: Date.now(),
          courtId, teamA, teamB,
          ...analysisData,
        });
      }
    }
    toast(`${proposals.length} match${proposals.length > 1 ? 'es' : ''} started!`, 'success');
    render();
  }

  function openScoreDialog(matchId) {
    const db = DB.get();
    const match = db.activeMatches.find(m => m.id === matchId);
    if (!match) return;

    const teamANames = match.teamA.map(id => playerName(id, db)).join(' & ');
    const teamBNames = match.teamB.map(id => playerName(id, db)).join(' & ');

    const dialog = document.getElementById('score-dialog');
    document.getElementById('score-team-a').textContent = teamANames;
    document.getElementById('score-team-b').textContent = teamBNames;
    document.getElementById('score-a').value = '';
    document.getElementById('score-b').value = '';
    dialog.dataset.matchId = matchId;
    dialog.classList.add('open');
  }

  async function submitScore() {
    const dialog = document.getElementById('score-dialog');
    const matchId = dialog.dataset.matchId;
    const scoreA = parseInt(document.getElementById('score-a').value, 10);
    const scoreB = parseInt(document.getElementById('score-b').value, 10);

    if (isNaN(scoreA) || isNaN(scoreB) || scoreA < 0 || scoreB < 0) {
      return toast('Enter valid scores', 'warning');
    }
    if (scoreA === scoreB) {
      return toast('Scores cannot be tied', 'warning');
    }
    const problem = scoreProblem(scoreA, scoreB, Number(DB.get().settings.maxPointsPerSet) || 21);
    if (problem && !(await Dialog.confirm({
      title: 'Check the score',
      message: problem,
      details: [`${document.getElementById('score-team-a').textContent}: ${scoreA}`,
                `${document.getElementById('score-team-b').textContent}: ${scoreB}`],
      confirmText: 'Save anyway',
      cancelText: 'Fix score',
    }))) return;

    // finishMatch updates ratings, history snapshots and the court (locally + cloud)
    const match = DB.finishMatch(matchId, scoreA, scoreB);
    if (!match) {
      dialog.classList.remove('open');
      return toast('Match not found — it may have been finished on another device', 'warning');
    }
    DB.chargeMatch(matchId);

    // Auto re-queue finished players at the back of the line.
    // gamesPlayedToday is derived from today's match history inside DB.enqueue.
    DB.enqueueMany([...match.teamA, ...match.teamB]);

    dialog.classList.remove('open');
    toast('Match completed! Players re-queued.', 'success');
    render();

    // Auto-assign next matches if queue has players
    setTimeout(() => {
      const freshDb = DB.get();
      if (freshDb.session?.autoMatch !== false
          && freshDb.queue.length >= (freshDb.settings.gameMode === 'doubles' ? 4 : 2)
          && freshDb.courts.some(c => c.status === 'available')) {
        autoAssign();
      }
    }, 500);
  }

  /**
   * Returns a warning if the score doesn't look like a completed badminton game
   * (to `target`, win by 2, capped at target + 9 — 30 for a 21-point game), else null.
   */
  function scoreProblem(a, b, target) {
    const hi = Math.max(a, b), lo = Math.min(a, b);
    const cap = target + 9;
    if (hi < target) return `The winning score is below ${target}.`;
    if (hi > cap) return `Scores above ${cap} aren't possible in a ${target}-point game.`;
    if (hi === cap) return lo >= cap - 2 ? null : (hi - lo >= 2 ? `At ${cap} points the game should already have ended.` : null);
    if (hi > target && hi - lo !== 2) return `Past ${target}, a game ends as soon as one side leads by 2.`;
    if (hi === target && lo > target - 2) return `At ${target}–${lo} the game isn't over yet (win by 2).`;
    return null;
  }

  async function cancelMatch(matchId) {
    const db = DB.get();
    const match = db.activeMatches.find(m => m.id === matchId);
    if (!match) return;
    const court = db.courts.find(c => c.id === match.courtId);
    const team = ids => ids.map(id => playerName(id, db)).join(' & ');
    if (!(await Dialog.confirm({
      title: `Cancel the match on ${court?.name || 'this court'}?`,
      details: [team(match.teamA), 'vs', team(match.teamB)],
      note: 'No score, rating change or shuttle fee will be recorded. Players go back to the queue.',
      confirmText: 'Cancel match',
      cancelText: 'Keep playing',
      danger: true,
    }))) return;
    if (!DB.cancelMatch(matchId)) return toast('Match not found — it may have ended on another device', 'warning');
    toast('Match cancelled — court is free', 'info');
    render();
  }

  function closeScoreDialog() {
    document.getElementById('score-dialog').classList.remove('open');
  }

  // ── QR Code ───────────────────────────────────────────────
  function showQRCode() {
    const club = typeof Cloud !== 'undefined' ? Cloud.getClub() : null;
    if (!club) {
      return Dialog.alert({
        title: 'No club selected',
        message: 'Sign in under Settings first. Each club has its own QR code, so players join the right club.',
      });
    }
    const url = `${window.location.origin}/player/?club=${encodeURIComponent(club.code)}`;
    const el = document.getElementById('qr-container');
    const urlEl = document.getElementById('qr-url-text');
    if (urlEl) urlEl.textContent = url;
    const codeEl = document.getElementById('qr-club-code');
    if (codeEl) codeEl.textContent = club.code;
    const nameEl = document.getElementById('qr-club-name');
    if (nameEl) nameEl.textContent = club.name;
    if (el) {
      el.innerHTML = '';
      if (typeof QRCode !== 'undefined') {
        try {
          new QRCode(el, {
            text: url,
            width: 220,
            height: 220,
            colorDark: '#e8eaf6',
            colorLight: '#1a1a2e',
            correctLevel: QRCode.CorrectLevel.M,
          });
        } catch (e) {
          el.innerHTML = `<div class="qr-fallback"><a href="${esc(url)}" target="_blank">${esc(url)}</a></div>`;
        }
      } else {
        // QR library failed to load — show the link instead
        el.innerHTML = `<div class="qr-fallback"><a href="${esc(url)}" target="_blank" rel="noopener">${esc(url)}</a></div>`;
      }
    }
    document.getElementById('qr-modal').classList.add('open');
  }

  function closeQRCode() {
    document.getElementById('qr-modal').classList.remove('open');
  }

  // ── Join Requests ─────────────────────────────────────────
  async function refreshJoinRequests() {
    if (!Cloud.isConnected()) return;
    const [regRequests, queueRequests, leaveRequests, exclusionRows] = await Promise.all([
      Cloud.getJoinRequests('pending', 'registration'),
      Cloud.getJoinRequests('pending', 'queue_join'),
      Cloud.getJoinRequests('pending', 'queue_leave'),
      Cloud.getExclusionRows(DB.get().players.map(p => p.id)),
    ]);
    const exclusionRequests = (exclusionRows || []).filter(r => r.status === 'pending');
    const totalPending = regRequests.length + queueRequests.length + leaveRequests.length + exclusionRequests.length;
    const badge      = document.getElementById('requests-badge');
    const countBadge = document.getElementById('requests-count-badge');
    const panel      = document.getElementById('join-requests-panel');
    const list       = document.getElementById('join-requests-list');

    if (badge)      { badge.textContent = totalPending; badge.style.display = totalPending > 0 ? 'flex' : 'none'; }
    if (countBadge) countBadge.textContent = totalPending;
    if (panel)      panel.style.display = 'block';
    if (!list)      return;

    const db = DB.get();
    _joinRequests = new Map([...regRequests, ...queueRequests, ...leaveRequests].map(r => [String(r.id), r]));
    let html = '';
    let sectionCount = 0;

    // ── Leave queue requests ──────────────────────────────
    if (leaveRequests.length > 0) {
      html += `<div class="req-section-label">🚪 Leave Requests</div>`;
      html += leaveRequests.map(req => {
        const time = new Date(req.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        const inQueue = db.queue.some(q => q.id === req.player_id);
        return `<div class="join-request-card leave-req-card" id="req-${esc(req.id)}">
          <div class="join-req-info">
            <div class="join-req-name">${esc(req.display_name)}</div>
            <div class="join-req-meta">${inQueue ? '⏳ In queue' : '✅ Not in queue'} · ${time}</div>
          </div>
          <div class="join-req-actions">
            ${inQueue
              ? `<button class="btn btn-xs btn-warning" data-action="req-remove-queue" data-id="${esc(req.id)}">Remove</button>`
              : `<span style="color:var(--text-muted);font-size:.78rem">Already removed</span>`}
            <button class="btn btn-xs btn-danger" data-action="req-reject" data-id="${esc(req.id)}">✕</button>
          </div>
        </div>`;
      }).join('');
      sectionCount++;
    }

    // ── Queue join requests ──────────────────────────────
    if (queueRequests.length > 0) {
      html += `<div class="req-section-label" style="margin-top:${sectionCount ? 14 : 0}px">📋 Queue Requests</div>`;
      html += queueRequests.map(req => {
        const time = new Date(req.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        const alreadyInQueue = db.queue.some(q => q.id === req.player_id);
        return `<div class="join-request-card queue-req-card" id="req-${esc(req.id)}">
          <div class="join-req-info">
            <div class="join-req-name">${esc(req.display_name)}</div>
            <div class="join-req-meta">Level: <strong>${esc(req.skill_level)}</strong> · ${time}</div>
          </div>
          <div class="join-req-actions">
            ${alreadyInQueue
              ? `<span style="color:var(--text-muted);font-size:.78rem">Already in queue</span>`
              : `<button class="btn btn-xs btn-success" data-action="req-add-queue" data-id="${esc(req.id)}">+ Add to Queue</button>`}
            <button class="btn btn-xs btn-danger" data-action="req-reject" data-id="${esc(req.id)}">✕</button>
          </div>
        </div>`;
      }).join('');
      sectionCount++;
    }

    // ── Registration requests ────────────────────────────
    if (regRequests.length > 0) {
      html += `<div class="req-section-label" style="margin-top:${sectionCount ? 14 : 0}px">👤 Registration Requests</div>`;
      html += regRequests.map(req => {
        const time = new Date(req.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        return `<div class="join-request-card" id="req-${esc(req.id)}">
          <div class="join-req-info">
            <div class="join-req-name">${esc(req.display_name)}</div>
            <div class="join-req-meta">
              Level: <strong>${esc(req.skill_level)}</strong>${req.level_source && req.level_source !== 'letters'
                ? ` <span class="req-hint">(${esc(typeof Levels !== 'undefined' ? Levels.SOURCES[req.level_source] || '' : '')} — please check)</span>` : ''}
              · Plays: <strong>${esc(playsAsLabel(DB.normalizeGender(req.plays_as || req.gender)))}</strong>
              ${req.contact ? ` · ${esc(req.contact)}` : ''}
              · ${time}
            </div>
            ${requestPrefs(req) ? `<div class="join-req-meta">${esc(requestPrefs(req))}</div>` : ''}
          </div>
          <div class="join-req-actions">
            <select id="link-player-${esc(req.id)}" class="join-req-player-select">
              <option value="">— New player —</option>
              ${db.players.map(p => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('')}
            </select>
            <button class="btn btn-xs btn-success" data-action="req-approve" data-id="${esc(req.id)}">✓ Approve</button>
            <button class="btn btn-xs btn-danger"  data-action="req-reject" data-id="${esc(req.id)}">✕</button>
          </div>
        </div>`;
      }).join('');
    }

    // ── "Prefer not to play with" requests (private to the QMs) ──
    if (exclusionRequests.length > 0) {
      html += `<div class="req-section-label" style="margin-top:${html ? 14 : 0}px">🚫 Pairing requests <span class="req-hint">(only you see these; the other player is never told)</span></div>`;
      html += exclusionRequests.map(r => {
        const key = `${r.player_id}|${r.excluded_player_id}`;
        return `<div class="join-request-card">
          <div class="join-req-info">
            <div class="join-req-name">${esc(playerName(r.player_id, db))} → prefers not to play with ${esc(playerName(r.excluded_player_id, db))}</div>
            <div class="join-req-meta">Reason: <strong>${esc(EXCLUSION_REASON[r.reason] || 'Not given')}</strong>${r.note ? ` · “${esc(r.note)}”` : ''}</div>
          </div>
          <div class="join-req-actions">
            <button class="btn btn-xs btn-success" data-action="excl-approve" data-key="${esc(key)}" title="The matchmaker will keep them apart">✓ Apply</button>
            <button class="btn btn-xs btn-danger" data-action="excl-decline" data-key="${esc(key)}">✕ Don't apply</button>
          </div>
        </div>`;
      }).join('');
    }

    list.innerHTML = html || '<div class="empty-state">No pending requests.</div>';
  }

  const EXCLUSION_REASON = { level: 'Level gap', style: 'Playing style', safety: 'Safety concern', other: 'Other' };

  async function decideExclusion(key, status) {
    const [playerId, excludedId] = String(key).split('|');
    if (!(await Cloud.decideExclusion(playerId, excludedId, status))) return;
    toast(status === 'approved' ? 'Applied — they won\'t be matched together automatically' : 'Not applied', 'info');
    await DB.syncFromCloud(); // refresh the matchmaker's list
    refreshJoinRequests();
    render();
  }

  /** "Mixed only · competitive" from a sign-up */
  function requestPrefs(req) {
    const types = Array.isArray(req.game_types) && req.game_types.length === 1 ? req.game_types : null;
    return playProfileSummary({ gameTypes: types, gamePriority: types ? null : req.game_priority, playStyle: req.play_style });
  }

  // Requests shown in the panel, by id — buttons pass only the id, never user-entered text.
  let _joinRequests = new Map();
  let _matchRequests = new Map();

  async function addPlayerToQueue(requestId) {
    const req = _joinRequests.get(String(requestId));
    if (!req?.player_id) return toast('Player not linked', 'warning');
    if (!DB.get().players.some(p => p.id === req.player_id)) return toast('Unknown player — refresh and try again', 'warning');
    if (!(await okForSession(req.player_id))) return;
    DB.enqueue(req.player_id);
    await Cloud.approveJoinRequest(req.id, req.player_id);
    document.getElementById(`req-${requestId}`)?.remove();
    toast(`${req.display_name} added to queue!`, 'success');
    render();
  }

  async function removeFromQueue(requestId) {
    const req = _joinRequests.get(String(requestId));
    if (!req?.player_id) return toast('Player ID missing', 'warning');
    DB.dequeue(req.player_id);
    await Cloud.approveJoinRequest(req.id, req.player_id);
    document.getElementById(`req-${requestId}`)?.remove();
    toast(`${req.display_name} removed from queue`, 'success');
    render();
  }

  // ── Match Requests (Set Requests) ────────────────────────
  async function refreshMatchRequests() {
    if (!Cloud.isConnected()) return;
    const requests = await Cloud.getMatchRequests('ready');
    const badge  = document.getElementById('match-req-count-badge');
    const panel  = document.getElementById('match-requests-panel');
    const list   = document.getElementById('match-requests-list');

    if (badge) badge.textContent = requests.length;
    if (panel) panel.style.display = requests.length > 0 ? 'block' : 'none';
    if (!list) return;
    if (!requests.length) { list.innerHTML = ''; return; }

    const db        = DB.get();
    _matchRequests = new Map(requests.map(r => [String(r.id), r]));
    const exclusions = (await Cloud.getExclusionsMap([...new Set(requests.flatMap(r => [...(r.team_a || []), ...(r.team_b || [])]))])) || {};
    const recent     = await Cloud.getMatchHistory(20);

    list.innerHTML = requests.map(req => {
      const teamA = req.team_a || [];
      const teamB = req.team_b || [];
      const allInMatch = [...teamA, ...teamB];
      const names = ids => ids.map(id => { const p = db.players.find(x => x.id === id); return esc(p?.name || id); }).join(' & ');
      const time  = new Date(req.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

      // Fairness analysis
      let flags = null;
      try {
        flags = FairnessEngine.analyze({
          teamA, teamB,
          allPlayers: db.players,
          recentMatches: (recent || []).map(m => ({ ...m, team_a: m.teamA || m.team_a, team_b: m.teamB || m.team_b })),
          queue: db.queue.map(q => ({ player_id: q.id, queued_at: new Date(q.joinedAt || 0).toISOString() })),
          exclusions,
        });
      } catch(e) {}

      const overallClass = flags?.overall === 'violation' ? 'violation' : flags?.overall === 'warning' ? 'warning' : 'ok';
      const flagsHtml = flags ? FairnessEngine.renderFlags(flags) : '';

      return `<div class="match-req-card fairness-${overallClass}" id="mreq-${esc(req.id)}">
        <div class="match-req-header">
          <div class="match-req-teams">
            <span class="match-req-team-a">${names(teamA)}</span>
            <span class="match-req-vs">vs</span>
            <span class="match-req-team-b">${names(teamB)}</span>
          </div>
          <div class="match-req-time">${esc(time)}</div>
        </div>
        <div class="match-req-flags">${flagsHtml}</div>
        <div class="match-req-actions">
          <button class="btn btn-xs btn-success" data-action="mreq-approve" data-id="${esc(req.id)}">✓ Add to Queue</button>
          <button class="btn btn-xs btn-danger" data-action="mreq-reject" data-id="${esc(req.id)}">✕ Reject</button>
        </div>
      </div>`;
    }).join('');
  }

  async function approveMatchRequestSet(requestId) {
    const req = _matchRequests.get(String(requestId));
    if (!req) return toast('Request not found — refresh and try again', 'warning');
    const known = new Set(DB.get().players.map(p => p.id));
    const allPlayers = [...(req.team_a || []), ...(req.team_b || [])].filter(id => known.has(id));
    // Add all players to queue (as a set — they come in together)
    DB.enqueueMany(allPlayers);
    await Cloud.approveMatchRequest(requestId);
    document.getElementById(`mreq-${requestId}`)?.remove();
    toast('Set request approved — players added to queue!', 'success');
    render();
  }

  async function rejectMatchRequestSet(requestId) {
    await Cloud.rejectMatchRequest(requestId);
    document.getElementById(`mreq-${requestId}`)?.remove();
    toast('Set request rejected.', 'info');
  }

  /** Play profile from a sign-up, normalised like DB.newPlayer does. */
  function profileFromRequest(req) {
    const p = DB.newPlayer('x', 'C', 1200, null, {
      gameTypes: req.game_types, gamePriority: req.game_priority,
      playStyle: req.play_style, levelSource: req.level_source || null,
    });
    return { gameTypes: p.gameTypes, gamePriority: p.gamePriority, playStyle: p.playStyle, levelSource: p.levelSource };
  }

  async function approveJoinRequest(requestId) {
    const req = _joinRequests.get(String(requestId));
    if (!req) return toast('Request not found — refresh and try again', 'warning');
    const displayName = String(req.display_name || '').trim();
    const skillLevel = DB.LEVELS.includes(req.skill_level) ? req.skill_level : 'C';
    // Doubles side: M / F, or null = either / not said (fits any slot)
    const gender = DB.normalizeGender(req.plays_as || req.gender);
    if (!displayName) return toast('Request has no name', 'warning');
    const selectEl = document.getElementById(`link-player-${requestId}`);
    let playerId = selectEl?.value;

    if (!playerId) {
      if (!Cloud.isConnected()) {
        // Offline: create locally only
        playerId = DB.addPlayer(displayName, skillLevel, gender, profileFromRequest(req)).id;
      } else {
        // Online: create in Supabase ONLY — real-time sync brings it to localStorage
        // Do NOT call DB.addPlayer here — that's what caused duplicates
        const tempPlayer = {
          id: crypto.randomUUID(),
          name: displayName.trim(),
          rating: DB.LEVEL_RATINGS[skillLevel] ?? 1200,
          initialRating: DB.LEVEL_RATINGS[skillLevel] ?? 1200,
          skillLevel,
          gender,
          ...profileFromRequest(req),
          matchesPlayed: 0, wins: 0, losses: 0,
          totalPointsScored: 0, totalPointsLost: 0,
          streak: 0, lastMatchAt: null,
          createdAt: Date.now(),
        };
        const created = await Cloud.addPlayer(tempPlayer);
        if (!created) return toast('Failed to create player in cloud', 'error');
        playerId = created.id;
        toast(`${displayName} added as new player`, 'success');
      }
    }

    // Linking to an existing player: take their answer if the QM hasn't set one
    const existing = DB.get().players.find(p => p.id === playerId);
    if (existing && !existing.gender && gender) DB.updatePlayer(playerId, { gender });

    const ok = await Cloud.approveJoinRequest(requestId, playerId);
    if (ok) {
      document.getElementById(`req-${requestId}`)?.remove();
      toast(`${displayName} approved!`, 'success');
      render();
    } else {
      toast('Approval failed — check connection', 'error');
    }
  }

  async function rejectJoinRequest(requestId) {
    const ok = await Cloud.rejectJoinRequest(requestId);
    if (ok) {
      document.getElementById(`req-${requestId}`)?.remove();
      toast('Request rejected', 'info');
    }
  }

  function saveSettings() {
    const courtCount = parseInt(document.getElementById('set-courts').value, 10);
    const gameMode = document.getElementById('set-mode').value;
    const doublesFormat = document.getElementById('set-doubles-format').value;
    const challengeFactor = parseFloat(document.getElementById('set-challenge').value);
    const shuttleCost = parseFloat(document.getElementById('set-shuttle-cost').value) || 0;
    const maxPointsPerSet = parseInt(document.getElementById('set-max-points').value, 10);
    const currency = Money.normalize(document.getElementById('set-currency').value);

    if (!(courtCount >= 1 && courtCount <= 20)) return toast('Courts must be between 1 and 20', 'warning');
    if (!(maxPointsPerSet >= 5 && maxPointsPerSet <= 30)) return toast('Points per game must be between 5 and 30', 'warning');

    const db = DB.get();
    if (courtCount !== db.settings.courtCount) {
      // Keeps existing courts; refuses to drop a court that has a live match
      const result = DB.initCourts(courtCount);
      if (!result.ok) {
        renderSettings(DB.get());
        return toast(`Can't reduce courts: ${result.reason}`, 'warning');
      }
    }
    DB.updateSettings({ gameMode, doublesFormat, challengeFactor, shuttleCost, maxPointsPerSet, currency });
    toast('Settings saved', 'success');
    render();
  }

  function exportData() {
    const json = DB.exportData();
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `badminton-queue-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    toast('Data exported', 'success');
  }

  function importData() {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json';
    input.onchange = (e) => {
      const file = e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => withSyncHold(async () => {
        if (!DB.importData(reader.result)) return toast('Invalid backup file', 'error');
        toast('Data imported successfully', 'success');
        render();
        await offerReplaceCloud({
          title: 'Replace the cloud data with this backup?',
          message: 'Cloud players, matches and payments that are not in the backup will be cleared.',
          confirmText: 'Replace cloud data',
        });
      });
      reader.readAsText(file);
    };
    input.click();
  }

  async function resetData() {
    if (!(await Dialog.confirm({
      title: 'Reset all data?',
      message: 'Clears every player, match, payment and the queue on this device. This cannot be undone.',
      note: 'Tip: use Export Backup first if you might need this data.',
      confirmText: 'Reset everything',
      danger: true,
    }))) return;
    await withSyncHold(async () => {
      DB.localOnly(() => {
        DB.resetAll();
        DB.initCourts(DB.get().settings.courtCount);
      });
      toast('All data reset', 'info');
      render();
      await offerReplaceCloud({
        title: 'Also clear the cloud?',
        message: 'Clears all players, matches and payments in Supabase too. Players\' phones will see an empty session.',
        confirmText: 'Clear cloud data',
      });
    });
  }

  async function loadDemoData() {
    if (!(await Dialog.confirm({
      title: 'Load demo data?',
      message: 'Replaces ALL data on this device with 16 demo players, match history and two live matches.',
      confirmText: 'Load demo data',
      danger: true,
    }))) return;
    await withSyncHold(async () => {
      if (!Seed.force()) return;
      render();
      await offerReplaceCloud({
        title: 'Send demo data to the cloud?',
        message: 'Replaces the cloud data with the demo data. Players\' phones will see the demo players, and phones already linked to a player must be approved again.',
        confirmText: 'Replace cloud data',
      });
    });
  }

  /** After a reset/import/demo load: optionally make the cloud match local exactly. */
  async function offerReplaceCloud({ title, message, confirmText }) {
    if (typeof Cloud === 'undefined' || !Cloud.isConnected()) return;
    if (!(await Dialog.confirm({
      title, message, confirmText,
      cancelText: 'This device only',
      danger: true,
    }))) {
      toast('Cloud unchanged — this device will reload cloud data on its next sync', 'info');
      return;
    }
    toast('Updating cloud...', 'info');
    const ok = await Cloud.pushAll(DB.get(), { prune: true });
    toast(ok ? 'Cloud updated' : 'Cloud update failed — check console', ok ? 'success' : 'error');
  }

  function recordPayment() {
    const playerId = document.getElementById('pay-player').value;
    const amount = parseFloat(document.getElementById('pay-amount').value);
    const note = document.getElementById('pay-note').value.trim();
    if (!playerId) return toast('Select a player', 'warning');
    if (isNaN(amount) || amount <= 0) return toast('Enter a valid amount', 'warning');
    DB.recordPayment(playerId, amount, note);
    document.getElementById('pay-amount').value = '';
    document.getElementById('pay-note').value = '';
    const name = playerName(playerId, DB.get());
    toast(`${money(amount)} payment recorded for ${name}`, 'success');
    render();
  }

  async function settlePlayer(playerId) {
    const db = DB.get();
    const balance = DB.getPlayerBalance(playerId, db);
    if (balance <= 0) return toast('Nothing to settle', 'info');
    const name = playerName(playerId, db);
    if (!(await Dialog.confirm({
      title: `Settle ${name}'s balance?`,
      message: `Records a payment of ${money(balance)}, bringing the balance to ${money(0)}.`,
      confirmText: `Mark ${money(balance)} paid`,
    }))) return;
    DB.clearPlayerBalance(playerId);
    toast(`${name}'s balance settled!`, 'success');
    render();
  }

  async function pushToCloud() {
    if (typeof Cloud === 'undefined' || !Cloud.isConnected()) {
      return toast('Not connected — sign in to your club first', 'warning');
    }
    toast('Pushing to cloud...', 'info');
    const ok = await Cloud.pushAll(DB.get());
    if (ok) {
      toast('All data pushed to cloud!', 'success');
      updateSyncBadge();
    } else {
      toast('Push failed — check console', 'error');
    }
  }

  async function pullFromCloud() {
    if (typeof Cloud === 'undefined' || !Cloud.isConnected()) {
      return toast('Not connected — sign in to your club first', 'warning');
    }
    toast('Pulling from cloud...', 'info');
    const ok = await DB.syncFromCloud();
    if (ok) {
      toast('Data loaded from cloud!', 'success');
      render();
    } else {
      toast('Pull failed — check console', 'error');
    }
  }

  // ── Sessions ─────────────────────────────────────────
  const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

  function sessionTotals(db, sessionId) {
    let charged = 0, collected = 0;
    for (const p of db.payments) {
      if (p.sessionId !== sessionId) continue;
      if (p.type === 'charge') charged += p.amount; else collected += p.amount;
    }
    return { charged, collected };
  }

  const SESSION_KIND_LABEL = {
    open: 'Open play', members: 'Members night', tournament: 'Small tournament', clinic: 'Clinic', other: 'Other',
  };

  function renderSessionBar(db) {
    const el = document.getElementById('session-bar');
    if (!el) return;
    const s = db.session;
    if (!s) {
      el.className = 'session-bar';
      el.innerHTML = `
        <div>
          <div class="session-bar-title">No session running</div>
          <div class="session-bar-meta">Start a session so tonight's games, entrance and shuttle fees are kept together.</div>
        </div>
        <button class="btn btn-success btn-sm" onclick="App.openSessionDialog()">▶ Start session</button>`;
      return;
    }
    const { charged, collected } = sessionTotals(db, s.id);
    const started = new Date(s.startedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    el.className = 'session-bar open';
    el.innerHTML = `
      <div>
        <div class="session-bar-title">🟢 ${esc(s.name)}
          ${s.kind && s.kind !== 'open' ? `<span class="session-tag">${esc(SESSION_KIND_LABEL[s.kind] || s.kind)}</span>` : ''}
          ${s.membersOnly ? '<span class="session-tag member">⭐ Members only</span>' : ''}
          ${s.autoMatch === false ? '<span class="session-tag" title="Matches are not assigned automatically after a game">Manual matching</span>' : ''}</div>
        <div class="session-bar-meta">Started ${esc(started)} · ${esc(formatDuration(Date.now() - s.startedAt))} ·
          entrance ${esc(money(s.entranceFee))}${s.memberEntranceFee != null ? ` (members ${esc(money(s.memberEntranceFee))})` : ''} · shuttle ${esc(money(s.shuttleCost))}/game</div>
      </div>
      <div class="session-bar-stats">
        <span>👥 <strong>${db.attendance.length}</strong> players</span>
        <span>🏸 <strong>${db.matches.filter(m => m.sessionId === s.id).length}</strong> games</span>
        <span>Charged <strong>${esc(money(charged))}</strong></span>
        <span>Collected <strong class="money-paid">${esc(money(collected))}</strong></span>
      </div>
      ${s.planId ? `<button class="btn btn-outline btn-sm" onclick="App.openRsvpDialog()" title="Who said they're coming">📋 Going${_rsvps.planId === s.planId ? ` (${_rsvps.list.filter(r => r.status === 'going').length})` : ''}</button>` : ''}
      <button class="btn btn-outline btn-sm" onclick="App.endSession()">■ End session</button>`;
    if (s.planId && _rsvps.planId !== s.planId && !_rsvps.loading) loadRsvps();
  }

  // ── RSVPs of the planned session that's running ──
  let _rsvps = { planId: null, list: [], loading: false };

  async function loadRsvps() {
    const planId = DB.get().session?.planId;
    if (!planId || typeof Cloud === 'undefined' || !Cloud.isConnected()) return;
    _rsvps.loading = true;
    const list = await Cloud.getPlanRsvps(planId);
    _rsvps = { planId, list: list || [], loading: false };
    renderSessionBar(DB.get());
    if (document.getElementById('rsvp-dialog')?.classList.contains('open')) renderRsvpDialog();
  }

  function openRsvpDialog() {
    renderRsvpDialog();
    document.getElementById('rsvp-dialog').classList.add('open');
    loadRsvps();
  }

  function closeRsvpDialog() {
    document.getElementById('rsvp-dialog').classList.remove('open');
  }

  function renderRsvpDialog() {
    const db = DB.get();
    const el = document.getElementById('rsvp-list');
    if (!el) return;
    const queued = new Set(db.queue.map(q => q.id));
    const playing = new Set(db.activeMatches.flatMap(m => [...m.teamA, ...m.teamB]));
    const row = r => {
      const here = playing.has(r.playerId) ? '<span class="badge playing">Playing</span>'
        : queued.has(r.playerId) ? '<span class="badge queued">In queue</span>'
        : `<button class="btn btn-xs btn-queue" data-action="rsvp-queue" data-id="${esc(r.playerId)}">+ Queue (arrived)</button>`;
      return `<div class="rsvp-row">
        <span class="rsvp-pos">${r.position}</span>
        <span class="rsvp-name">${esc(r.name)}${r.isMember ? ' <span class="member-star" title="Member">⭐</span>' : ''}</span>
        ${here}
      </div>`;
    };
    const going = _rsvps.list.filter(r => r.status === 'going');
    const waitlist = _rsvps.list.filter(r => r.status === 'waitlist');
    el.innerHTML = !_rsvps.list.length
      ? '<div class="empty-state">Nobody has signed up in the player app yet.</div>'
      : `<h4>Going (${going.length})</h4>${going.map(row).join('')}
         ${waitlist.length ? `<h4 style="margin-top:14px">Waitlist (${waitlist.length})</h4>${waitlist.map(row).join('')}` : ''}`;
  }

  async function queueFromRsvp(playerId) {
    if (!DB.get().players.some(p => p.id === playerId)) return toast('Unknown player — refresh and try again', 'warning');
    await enqueuePlayer(playerId);
    renderRsvpDialog();
  }

  function openSessionDialog() {
    const db = DB.get();
    if (db.session) return toast(`${db.session.name} is already running`, 'warning');
    const active = db.schedules.filter(s => s.active);
    const today = new Date().getDay();
    const me = typeof Cloud !== 'undefined' ? Cloud.getUser()?.id : null;
    const sameDay = t => new Date(t).toDateString() === new Date().toDateString();
    // Planned by the owner: today's and upcoming ones not started yet
    const plans = (db.sessionPlans || []).filter(p => p.startsAt > Date.now() - 12 * 3600000);
    const fmtPlan = p => new Date(p.startsAt).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    const select = document.getElementById('ses-schedule');
    select.innerHTML =
      (plans.length ? `<optgroup label="Planned by the owner">${plans.map(p => `<option value="plan:${esc(p.id)}">
        ${esc(p.title)} — ${esc(fmtPlan(p))}${p.assignedQm && p.assignedQm === me ? ' (assigned to you)' : ''}</option>`).join('')}</optgroup>` : '')
      + `<optgroup label="Your schedules">${active
        .map(s => `<option value="${esc(s.id)}">${esc(s.name)}${s.dayOfWeek != null ? ` (${DAYS[s.dayOfWeek]})` : ''}</option>`)
        .join('')}<option value="">One-off session (no schedule)</option></optgroup>`;
    // Today's plan (mine first), else today's schedule, else the first one
    const todaysPlan = plans.find(p => sameDay(p.startsAt) && p.assignedQm === me) || plans.find(p => sameDay(p.startsAt));
    const todays = active.find(s => s.dayOfWeek === today);
    select.value = todaysPlan ? `plan:${todaysPlan.id}` : (todays?.id || active[0]?.id || '');
    applySessionSchedule();
    document.getElementById('session-dialog').classList.add('open');
  }

  /** The plan or schedule picked in the Start session dialog. */
  function pickedSessionSource(db = DB.get()) {
    const v = document.getElementById('ses-schedule').value;
    if (v.startsWith('plan:')) return { plan: (db.sessionPlans || []).find(p => p.id === v.slice(5)) || null };
    return { schedule: db.schedules.find(s => s.id === v) || null };
  }

  function applySessionSchedule() {
    const db = DB.get();
    const { plan, schedule } = pickedSessionSource(db);
    const date = new Date().toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
    const src = plan || schedule;
    document.getElementById('ses-name').value = plan ? plan.title : `${schedule ? schedule.name : 'Open play'} — ${date}`;
    document.getElementById('ses-courts').value = src?.courtCount ?? db.settings.courtCount;
    document.getElementById('ses-entrance').value = src?.entranceFee ?? 0;
    document.getElementById('ses-member-entrance').value = src?.memberEntranceFee ?? '';
    document.getElementById('ses-shuttle').value = src?.shuttleCost ?? db.settings.shuttleCost;
    document.getElementById('ses-kind').value = plan?.kind || 'open';
    document.getElementById('ses-members-only').checked = !!plan?.membersOnly;
    document.getElementById('ses-auto-match').checked = plan ? plan.autoMatch !== false : true;
    const note = document.getElementById('ses-plan-note');
    note.textContent = plan?.notes ? `Owner's note: ${plan.notes}` : '';
    if (plan && typeof Cloud !== 'undefined') {
      Cloud.getPlanRsvps(plan.id).then(list => {
        if (!list || pickedSessionSource().plan?.id !== plan.id) return;
        const going = list.filter(r => r.status === 'going').length;
        const wait = list.length - going;
        note.textContent = [plan.notes ? `Owner's note: ${plan.notes}` : '',
          `${going}${plan.maxPlayers ? `/${plan.maxPlayers}` : ''} signed up in the app${wait ? ` · ${wait} on the waitlist` : ''}`]
          .filter(Boolean).join(' · ');
      });
    }
  }

  /** Kind presets: members → members only; tournament / clinic → you set the games. */
  function applySessionKind() {
    const kind = document.getElementById('ses-kind').value;
    if (kind === 'members') document.getElementById('ses-members-only').checked = true;
    if (kind === 'open') {
      document.getElementById('ses-members-only').checked = false;
      document.getElementById('ses-auto-match').checked = true;
    }
    if (kind === 'tournament' || kind === 'clinic') document.getElementById('ses-auto-match').checked = false;
  }

  function closeSessionDialog() {
    document.getElementById('session-dialog').classList.remove('open');
  }

  function confirmStartSession() {
    const name = document.getElementById('ses-name').value.trim();
    const courtCount = parseInt(document.getElementById('ses-courts').value, 10);
    const entranceFee = parseFloat(document.getElementById('ses-entrance').value) || 0;
    const shuttleCost = parseFloat(document.getElementById('ses-shuttle').value) || 0;
    const memberRaw = document.getElementById('ses-member-entrance').value;
    const memberEntranceFee = memberRaw === '' ? null : parseFloat(memberRaw);
    if (!name) return toast('Give the session a name', 'warning');
    if (!(courtCount >= 1 && courtCount <= 20)) return toast('Courts must be between 1 and 20', 'warning');
    if (entranceFee < 0 || shuttleCost < 0 || (memberEntranceFee != null && !(memberEntranceFee >= 0))) {
      return toast('Fees cannot be negative', 'warning');
    }
    const { plan, schedule } = pickedSessionSource();
    const result = DB.startSession({
      scheduleId: schedule?.id || null,
      planId: plan?.id || null,
      name, courtCount, entranceFee, shuttleCost, memberEntranceFee,
      kind: document.getElementById('ses-kind').value,
      membersOnly: document.getElementById('ses-members-only').checked,
      autoMatch: document.getElementById('ses-auto-match').checked,
    });
    if (result.ok && plan) DB.update(d => { d.sessionPlans = (d.sessionPlans || []).filter(p => p.id !== plan.id); });
    if (!result.ok) return toast(`Can't start: ${result.reason}`, 'warning');
    closeSessionDialog();
    toast(`${name} started`, 'success');
    render();
  }

  async function endSession() {
    const db = DB.get();
    const s = db.session;
    if (!s) return;
    if (db.activeMatches.length) {
      return Dialog.alert({
        title: 'Matches still on court',
        message: `Enter the scores (or cancel) the ${db.activeMatches.length} match${db.activeMatches.length > 1 ? 'es' : ''} on court before ending the session.`,
      });
    }
    const { charged, collected } = sessionTotals(db, s.id);
    const owing = db.attendance
      .map(id => ({ id, balance: DB.getPlayerBalance(id, db) }))
      .filter(x => x.balance > 0.005);
    if (!(await Dialog.confirm({
      title: `End ${s.name}?`,
      details: [
        `${db.attendance.length} players · ${db.matches.filter(m => m.sessionId === s.id).length} games`,
        `Charged ${money(charged)} · collected ${money(collected)}`,
        owing.length
          ? `${owing.length} player${owing.length > 1 ? 's' : ''} still owe ${money(owing.reduce((a, x) => a + x.balance, 0))} (carried over)`
          : 'Everyone who played is paid up',
      ],
      note: 'The queue is cleared. The session report stays under Sessions.',
      confirmText: 'End session',
    }))) return;
    const result = DB.endSession();
    if (!result.ok) return toast(result.reason, 'warning');
    toast(`${s.name} ended`, 'success');
    render();
    switchTab('sessions');
    openSessionReport(s.id);
  }

  // Schedules (Settings)
  function renderSchedules(db) {
    const el = document.getElementById('schedules-list');
    if (!el) return;
    if (!db.schedules.length) {
      el.innerHTML = '<div class="empty-state" style="padding:12px">No schedules yet — add your regular queueing nights below.</div>';
      return;
    }
    const sorted = [...db.schedules].sort((a, b) =>
      (b.active - a.active) || ((a.dayOfWeek ?? 7) - (b.dayOfWeek ?? 7)) || a.name.localeCompare(b.name));
    el.innerHTML = sorted.map(s => `
      <div class="schedule-row" style="${s.active ? '' : 'opacity:.55'}">
        <span class="schedule-row-name">${esc(s.name)}${s.active ? '' : ' (archived)'}</span>
        <span class="schedule-row-meta">${esc(scheduleWhen(s))} · ${s.courtCount} courts ·
          entrance ${esc(money(s.entranceFee))}${s.memberEntranceFee != null ? ` (members ${esc(money(s.memberEntranceFee))})` : ''} · shuttle ${esc(money(s.shuttleCost))}/game</span>
        <span class="flex-gap">
          ${s.active
            ? `<button class="btn btn-xs" data-action="edit-schedule" data-id="${esc(s.id)}">Edit</button>
               <button class="btn btn-xs btn-danger" data-action="archive-schedule" data-id="${esc(s.id)}">Archive</button>`
            : `<button class="btn btn-xs" data-action="restore-schedule" data-id="${esc(s.id)}">Restore</button>`}
        </span>
      </div>`).join('');
  }

  function scheduleWhen(s) {
    const day = s.dayOfWeek != null ? DAYS[s.dayOfWeek] : 'Any day';
    const time = s.startTime ? ` ${s.startTime}${s.endTime ? `–${s.endTime}` : ''}` : '';
    return day + time;
  }

  function saveSchedule() {
    const name = document.getElementById('sch-name').value.trim();
    const day = document.getElementById('sch-day').value;
    const courtCount = parseInt(document.getElementById('sch-courts').value, 10);
    const entranceFee = parseFloat(document.getElementById('sch-entrance').value) || 0;
    const shuttleCost = parseFloat(document.getElementById('sch-shuttle').value) || 0;
    const memberRaw = document.getElementById('sch-member-entrance').value;
    const memberEntranceFee = memberRaw === '' ? null : Math.max(0, parseFloat(memberRaw) || 0);
    if (!name) return toast('Give the schedule a name', 'warning');
    if (!(courtCount >= 1 && courtCount <= 20)) return toast('Courts must be between 1 and 20', 'warning');
    if (entranceFee < 0 || shuttleCost < 0) return toast('Fees cannot be negative', 'warning');
    const id = document.getElementById('sch-id').value || null;
    DB.saveSchedule({
      id, name, courtCount, entranceFee, shuttleCost, memberEntranceFee,
      dayOfWeek: day === '' ? null : parseInt(day, 10),
      startTime: document.getElementById('sch-start').value || null,
      endTime: document.getElementById('sch-end').value || null,
    });
    toast(id ? 'Schedule updated' : 'Schedule added', 'success');
    resetScheduleForm();
    render();
  }

  function editSchedule(id) {
    const s = DB.get().schedules.find(x => x.id === id);
    if (!s) return;
    document.getElementById('sch-id').value = s.id;
    document.getElementById('sch-name').value = s.name;
    document.getElementById('sch-day').value = s.dayOfWeek ?? '';
    document.getElementById('sch-start').value = s.startTime || '';
    document.getElementById('sch-end').value = s.endTime || '';
    document.getElementById('sch-courts').value = s.courtCount;
    document.getElementById('sch-entrance').value = s.entranceFee;
    document.getElementById('sch-member-entrance').value = s.memberEntranceFee ?? '';
    document.getElementById('sch-shuttle').value = s.shuttleCost;
    document.getElementById('sch-submit').textContent = 'Save changes';
    document.getElementById('sch-cancel').style.display = '';
    document.getElementById('sch-name').focus();
  }

  function resetScheduleForm() {
    document.getElementById('schedule-form').reset();
    document.getElementById('sch-id').value = '';
    document.getElementById('sch-submit').textContent = 'Add schedule';
    document.getElementById('sch-cancel').style.display = 'none';
  }

  async function archiveSchedule(id) {
    const s = DB.get().schedules.find(x => x.id === id);
    if (!s) return;
    if (!(await Dialog.confirm({
      title: `Archive ${s.name}?`,
      message: 'It disappears from "Start session". Its past sessions and reports are kept.',
      confirmText: 'Archive',
    }))) return;
    DB.archiveSchedule(id);
    render();
  }

  function restoreSchedule(id) {
    const s = DB.get().schedules.find(x => x.id === id);
    if (!s) return;
    DB.saveSchedule({ ...s, active: true });
    render();
  }

  // Sessions tab: list + report (read from the cloud, so old sessions are complete)
  let _sessionsLoad = 0;

  async function loadSessions() {
    const listEl = document.getElementById('sessions-list');
    const totalsEl = document.getElementById('sessions-totals');
    if (!listEl) return;
    renderSessionFilters();
    if (typeof Cloud === 'undefined' || !Cloud.isConnected()) {
      totalsEl.innerHTML = '';
      listEl.innerHTML = '<div class="empty-state">Session reports are kept in the cloud — sign in to your club to see them.</div>';
      return;
    }
    const scheduleId = document.getElementById('sessions-filter-schedule').value || undefined;
    const month = document.getElementById('sessions-filter-month').value; // "2026-12"
    let from, to;
    if (month) {
      const [y, m] = month.split('-').map(Number);
      from = new Date(y, m - 1, 1).getTime();
      to = new Date(y, m, 1).getTime();
    }
    const load = ++_sessionsLoad;
    listEl.innerHTML = '<div class="empty-state">Loading sessions…</div>';
    const sessions = await Cloud.listSessions({ scheduleId, from, to, limit: 200 });
    if (load !== _sessionsLoad) return; // a newer filter change is loading
    if (!sessions) {
      totalsEl.innerHTML = '';
      listEl.innerHTML = '<div class="empty-state">Couldn\'t load sessions. If this is new, run supabase/003_sessions.sql.</div>';
      return;
    }
    const sum = key => sessions.reduce((a, s) => a + (s[key] || 0), 0);
    totalsEl.innerHTML = sessions.length ? `
      <div class="stat-card"><div class="stat-value">${sessions.length}</div><div class="stat-label">Sessions</div></div>
      <div class="stat-card"><div class="stat-value">${sum('gameCount')}</div><div class="stat-label">Games</div></div>
      <div class="stat-card"><div class="stat-value">${esc(money(sum('charged')))}</div><div class="stat-label">Charged</div></div>
      <div class="stat-card"><div class="stat-value">${esc(money(sum('collected')))}</div><div class="stat-label">Collected</div></div>` : '';
    if (!sessions.length) {
      listEl.innerHTML = '<div class="empty-state">No sessions match these filters.</div>';
      return;
    }
    const schedules = DB.get().schedules;
    let lastMonth = '';
    listEl.innerHTML = sessions.map(s => {
      const d = new Date(s.startedAt);
      const monthLabel = d.toLocaleDateString([], { month: 'long', year: 'numeric' });
      const heading = monthLabel !== lastMonth ? `<h4 class="mt-16 mb-16">${esc(monthLabel)}</h4>` : '';
      lastMonth = monthLabel;
      const schedule = schedules.find(x => x.id === s.scheduleId);
      const when = `${d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })} · `
        + `${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
        + (s.endedAt ? `–${new Date(s.endedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : '');
      return `${heading}
        <button class="session-card" data-action="open-session" data-id="${esc(s.id)}">
          <span class="session-card-name">${esc(s.name)}</span>
          <span class="session-card-date">${s.endedAt ? '' : '<span class="session-live">● LIVE </span>'}${esc(when)}</span>
          <span class="session-card-stats">
            ${schedule ? `<span>📅 ${esc(schedule.name)}</span>` : ''}
            <span>👥 <strong>${s.playerCount}</strong></span>
            <span>🏸 <strong>${s.gameCount}</strong> games</span>
            <span>Charged <strong>${esc(money(s.charged))}</strong></span>
            <span>Collected <strong class="money-paid">${esc(money(s.collected))}</strong></span>
          </span>
        </button>`;
    }).join('');
  }

  function renderSessionFilters() {
    const select = document.getElementById('sessions-filter-schedule');
    if (!select) return;
    const current = select.value;
    select.innerHTML = '<option value="">All schedules</option>'
      + DB.get().schedules.map(s => `<option value="${esc(s.id)}">${esc(s.name)}${s.active ? '' : ' (archived)'}</option>`).join('')
      + '<option value="none">One-off sessions</option>';
    select.value = [...select.options].some(o => o.value === current) ? current : '';
  }

  function clearSessionFilters() {
    document.getElementById('sessions-filter-schedule').value = '';
    document.getElementById('sessions-filter-month').value = '';
    loadSessions();
  }

  async function openSessionReport(sessionId) {
    if (typeof Cloud === 'undefined' || !Cloud.isConnected()) return toast('Sign in to your club to see reports', 'warning');
    document.getElementById('sessions-list-view').style.display = 'none';
    document.getElementById('session-report-view').style.display = '';
    const el = document.getElementById('session-report');
    el.innerHTML = '<div class="empty-state">Loading report…</div>';
    const report = await Cloud.getSessionReport(sessionId);
    if (!report) {
      el.innerHTML = '<div class="empty-state">Couldn\'t load this session.</div>';
      return;
    }
    _sessionReport = buildSessionReport(report, DB.get());
    renderSessionReport(_sessionReport);
  }

  function closeSessionReport() {
    _sessionReport = null;
    document.getElementById('session-report-view').style.display = 'none';
    document.getElementById('sessions-list-view').style.display = '';
    loadSessions();
  }

  /** Per-player rows for a session (balance = carried-over total today). */
  function buildSessionReport({ session, attendance, matches, payments }, db) {
    const ids = new Set(attendance.map(a => a.playerId));
    for (const m of matches) [...m.teamA, ...m.teamB].forEach(id => ids.add(id));
    for (const p of payments) ids.add(p.playerId);
    const players = [...ids].map(id => {
      const mine = payments.filter(p => p.playerId === id);
      const sumOf = pred => mine.filter(pred).reduce((a, p) => a + p.amount, 0);
      const played = matches.filter(m => m.endedAt && (m.teamA.includes(id) || m.teamB.includes(id)));
      const wins = played.filter(m => (m.winner === 'A' ? m.teamA : m.teamB).includes(id)).length;
      return {
        id,
        name: playerName(id, db),
        joinedAt: attendance.find(a => a.playerId === id)?.joinedAt || null,
        games: played.length,
        wins,
        entrance: sumOf(p => p.type === 'charge' && p.category === 'entrance'),
        shuttle: sumOf(p => p.type === 'charge' && p.category === 'shuttle'),
        other: sumOf(p => p.type === 'charge' && p.category === 'other'),
        paid: sumOf(p => p.type === 'payment'),
        balanceNow: DB.getPlayerBalance(id, db),
      };
    }).sort((a, b) => a.name.localeCompare(b.name));
    return { session, matches: matches.filter(m => m.endedAt), payments, players };
  }

  function renderSessionReport({ session: s, matches, payments, players }) {
    const db = DB.get();
    const el = document.getElementById('session-report');
    const fmtTime = t => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const started = new Date(s.startedAt);
    const owedNow = players.reduce((a, p) => a + Math.max(0, p.balanceNow), 0);
    el.innerHTML = `
      <h3>${esc(s.name)} ${s.endedAt ? '' : '<span class="session-live">● LIVE</span>'}</h3>
      <div class="session-bar-meta mb-16">
        ${esc(started.toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' }))} ·
        ${esc(fmtTime(s.startedAt))}${s.endedAt ? `–${esc(fmtTime(s.endedAt))} (${esc(formatDuration(s.endedAt - s.startedAt))})` : ''} ·
        ${s.courtCount} courts · entrance ${esc(money(s.entranceFee))} · shuttle ${esc(money(s.shuttleCost))}/game
      </div>
      <div class="sessions-totals">
        <div class="stat-card"><div class="stat-value">${s.playerCount}</div><div class="stat-label">Players</div></div>
        <div class="stat-card"><div class="stat-value">${s.gameCount}</div><div class="stat-label">Games</div></div>
        <div class="stat-card"><div class="stat-value">${esc(money(s.entranceCharged))}</div><div class="stat-label">Entrance</div></div>
        <div class="stat-card"><div class="stat-value">${esc(money(s.shuttleCharged))}</div><div class="stat-label">Shuttle</div></div>
        <div class="stat-card"><div class="stat-value money-paid">${esc(money(s.collected))}</div><div class="stat-label">Collected</div></div>
        <div class="stat-card"><div class="stat-value money-owed">${esc(money(owedNow))}</div><div class="stat-label">Still owed (now)</div></div>
        ${s.rent != null ? `<div class="stat-card" title="${esc(`${s.courtCount} courts × ${s.courtHours ?? 0} h × ${money(s.courtRate)}`)}"><div class="stat-value">${esc(money(s.rent))}</div><div class="stat-label">Court rent</div></div>` : ''}
      </div>

      ${s.endedAt && typeof AiClient !== 'undefined' ? `<div class="report-section ai-box" id="ai-summary">
        <div class="ai-box-head">
          <h4>✨ AI summary</h4>
          <button class="btn btn-primary btn-sm" onclick="App.aiSessionSummary()">✨ Write summary</button>
        </div>
        <p class="session-dialog-note">A short report for the owner and a ready-to-post Facebook message, written from this session's numbers.</p>
      </div>` : ''}

      <div class="report-section">
        <h4>Players</h4>
        <div class="table-wrap"><table>
          <thead><tr><th>Player</th><th>Arrived</th><th>Games</th><th>W/L</th><th>Entrance</th><th>Shuttle</th><th>Paid</th><th>Balance now</th></tr></thead>
          <tbody>${players.map(p => `<tr>
            <td><strong>${esc(p.name)}</strong></td>
            <td>${p.joinedAt ? esc(fmtTime(p.joinedAt)) : '—'}</td>
            <td>${p.games}</td>
            <td>${p.wins}/${p.games - p.wins}</td>
            <td>${esc(money(p.entrance))}</td>
            <td>${esc(money(p.shuttle))}</td>
            <td class="money-paid">${esc(money(p.paid))}</td>
            <td class="${p.balanceNow > 0.005 ? 'money-owed' : ''}">${esc(money(p.balanceNow))}</td>
          </tr>`).join('') || '<tr><td colspan="8">Nobody attended.</td></tr>'}</tbody>
        </table></div>
        <p class="session-dialog-note">"Balance now" is each player's running total across all sessions, including anything carried over.</p>
      </div>

      <div class="report-section">
        <h4>Games (${matches.length})</h4>
        ${matches.map(m => {
          const team = ids => esc(ids.map(id => playerName(id, db)).join(' & '));
          return `<div class="history-item">
            <div class="history-header">
              <span class="history-court">${esc(String(m.courtId || '?').replace('court-', 'Court '))}</span>
              <span class="history-date">${esc(fmtTime(m.startedAt))}</span>
              <span class="history-duration">${esc(formatDuration(m.endedAt - m.startedAt))}</span>
            </div>
            <div class="history-teams">
              <span class="history-team ${m.winner === 'A' ? 'winner' : 'loser'}">${team(m.teamA)}</span>
              <span class="history-score">${m.scoreA} - ${m.scoreB}</span>
              <span class="history-team ${m.winner === 'B' ? 'winner' : 'loser'}">${team(m.teamB)}</span>
            </div>
          </div>`;
        }).join('') || '<div class="empty-state">No games finished.</div>'}
      </div>

      <div class="report-section">
        <h4>Transactions (${payments.length})</h4>
        ${payments.map(p => `<div class="payment-log-item">
            <span class="payment-log-icon">${p.type === 'charge' ? '🔴' : '🟢'}</span>
            <span class="payment-log-name">${esc(playerName(p.playerId, db))}</span>
            <span class="payment-log-amount ${esc(p.type)}">${p.type === 'charge' ? '+' : '-'}${esc(money(p.amount))}</span>
            <span class="payment-log-note">${esc(p.note || CATEGORY_LABEL[p.category] || '')}</span>
            <span class="payment-log-date">${esc(fmtTime(p.createdAt))}</span>
          </div>`).join('') || '<div class="empty-state">No transactions.</div>'}
      </div>`;
  }

  const CATEGORY_LABEL = { shuttle: 'Shuttle fee', entrance: 'Entrance', payment: 'Payment', other: 'Other' };

  // ── AI session summary (functions/api/session-summary.js) ──
  let _aiPost = '';
  async function aiSessionSummary(force = false) {
    const box = document.getElementById('ai-summary');
    const id = _sessionReport?.session?.id;
    if (!box || !id) return;
    const token = await Cloud.getAccessToken();
    if (!token) return toast('Sign in again to use AI summaries', 'warning');
    box.innerHTML = '<h4>✨ AI summary</h4><div class="ai-loading"><span class="ai-spinner"></span> Writing the summary…</div>';
    const res = await AiClient.sessionSummary(token, id, force);
    if (_sessionReport?.session?.id !== id) return; // the report was closed meanwhile
    if (res.error) {
      box.innerHTML = `<div class="ai-box-head"><h4>✨ AI summary</h4>
          <button class="btn btn-outline btn-sm" onclick="App.aiSessionSummary(${force})">Try again</button></div>
        <p class="ai-error">${esc(res.error)}</p>`;
      return;
    }
    _aiPost = res.post || '';
    const when = res.generatedAt ? new Date(res.generatedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '';
    box.innerHTML = `
      <div class="ai-box-head">
        <h4>✨ AI summary</h4>
        <button class="btn btn-outline btn-sm" onclick="App.aiSessionSummary(true)">↻ Rewrite</button>
      </div>
      <div class="ai-text">${AiClient.textToHtml(res.summary)}</div>
      ${_aiPost ? `<div class="ai-post">
        <div class="ai-post-head"><strong>📣 Facebook post</strong>
          <button class="btn btn-outline btn-sm" onclick="App.copyAiPost()">Copy</button></div>
        <div class="ai-text">${AiClient.textToHtml(_aiPost)}</div>
      </div>` : ''}
      <p class="session-dialog-note">Written by AI from this session's numbers${when ? ` · ${esc(when)}` : ''}. Check it before sharing.</p>`;
  }

  async function copyAiPost() {
    if (!_aiPost) return;
    toast(await AiClient.copy(_aiPost) ? 'Post copied — paste it on Facebook' : "Couldn't copy — select the text instead",
      'info');
  }

  function exportSessionCsv(kind) {
    const r = _sessionReport;
    if (!r) return;
    const db = DB.get();
    const cell = v => {
      const s = String(v ?? '');
      // Quote, and neutralise values a spreadsheet would run as a formula
      return `"${(/^[=+\-@]/.test(s) ? "'" + s : s).replace(/"/g, '""')}"`;
    };
    const num = n => (Math.round(n * 100) / 100).toFixed(2);
    let rows;
    if (kind === 'players') {
      rows = [['Player', 'Arrived', 'Games', 'Wins', 'Losses', 'Entrance', 'Shuttle', 'Other', 'Paid', 'Balance now']]
        .concat(r.players.map(p => [p.name, p.joinedAt ? new Date(p.joinedAt).toLocaleTimeString() : '',
          p.games, p.wins, p.games - p.wins, num(p.entrance), num(p.shuttle), num(p.other), num(p.paid), num(p.balanceNow)]));
    } else {
      rows = [['Time', 'Player', 'Type', 'Category', 'Amount', 'Note']]
        .concat(r.payments.map(p => [new Date(p.createdAt).toLocaleString(), playerName(p.playerId, db),
          p.type, CATEGORY_LABEL[p.category] || p.category, num(p.amount), p.note || '']));
    }
    const csv = rows.map(row => row.map(cell).join(',')).join('\r\n');
    const blob = new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    const day = new Date(r.session.startedAt).toISOString().slice(0, 10);
    a.href = URL.createObjectURL(blob);
    a.download = `${r.session.name.replace(/[^\w\- ]+/g, '').trim() || 'session'} ${day} ${kind}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  // ── Event Binding ────────────────────────────────────
  // Buttons rendered from data carry data-action + data-id instead of inline JS,
  // so names typed by players can never become code.
  const ACTIONS = {
    'score':            d => openScoreDialog(d.id),
    'cancel-match':     d => cancelMatch(d.id),
    'enqueue':          d => enqueuePlayer(d.id),
    'dequeue':          d => dequeuePlayer(d.id),
    'remove-player':    d => confirmRemovePlayer(d.id),
    'cycle-gender':     d => cycleGender(d.id),
    'edit-player':      d => openPlayerDialog(d.id),
    'rsvp-queue':       d => queueFromRsvp(d.id),
    'excl-approve':     d => decideExclusion(d.key, 'approved'),
    'excl-decline':     d => decideExclusion(d.key, 'declined'),
    'move-up':          d => moveInQueue(d.id, -1),
    'move-down':        d => moveInQueue(d.id, 1),
    'settle':           d => settlePlayer(d.id),
    'req-add-queue':    d => addPlayerToQueue(d.id),
    'req-remove-queue': d => removeFromQueue(d.id),
    'req-approve':      d => approveJoinRequest(d.id),
    'req-reject':       d => rejectJoinRequest(d.id),
    'mreq-approve':     d => approveMatchRequestSet(d.id),
    'mreq-reject':      d => rejectMatchRequestSet(d.id),
    'open-session':     d => openSessionReport(d.id),
    'edit-schedule':    d => editSchedule(d.id),
    'archive-schedule': d => archiveSchedule(d.id),
    'restore-schedule': d => restoreSchedule(d.id),
  };

  function bindEvents() {
    document.addEventListener('click', e => {
      const el = e.target.closest('[data-action]');
      const handler = el && ACTIONS[el.dataset.action];
      if (handler) handler(el.dataset);
    });

    // Tab navigation
    document.querySelectorAll('.tab-btn').forEach(btn => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    // Add player on Enter
    document.getElementById('player-name')?.addEventListener('keydown', e => {
      if (e.key === 'Enter') addPlayer();
    });

    // Challenge slider live update
    document.getElementById('set-challenge')?.addEventListener('input', e => {
      document.getElementById('challenge-val').textContent = Math.round(e.target.value * 100) + '%';
    });
  }

  // ── Helpers ──────────────────────────────────────────
  /** Amount in the currency chosen in Settings. */
  function money(amount) {
    return Money.format(amount, _currency ?? DB.get().settings.currency);
  }

  function previewCurrency(code) {
    updateCurrencyLabels(Money.normalize(code));
  }

  function renderCurrencyOptions(current) {
    const code = Money.normalize(current);
    const select = document.getElementById('set-currency');
    if (select) {
      const list = Money.CURRENCIES.some(c => c.code === code)
        ? Money.CURRENCIES : [...Money.CURRENCIES, { code, label: code }];
      select.innerHTML = list
        .map(c => `<option value="${esc(c.code)}">${esc(c.label)}</option>`).join('');
      select.value = code;
    }
    updateCurrencyLabels(code);
  }

  /** Symbol in amount labels and the input step (whole units for e.g. JPY). */
  function updateCurrencyLabels(code) {
    const sym = Money.symbol(code);
    const step = Money.step(code);
    document.querySelectorAll('[data-currency-symbol]').forEach(el => { el.textContent = sym; });
    const cost = document.getElementById('set-shuttle-cost');
    if (cost) cost.step = step >= 1 ? '1' : '0.50';
    const pay = document.getElementById('pay-amount');
    if (pay) pay.step = String(step);
  }

  function playerName(id, db) {
    const p = db.players.find(pl => pl.id === id);
    return p ? p.name : 'Unknown';
  }

  /** 45s · 12m 05s · 2h 05m · 3d 4h */
  function formatDuration(ms) {
    const totalSecs = Math.max(0, Math.floor(ms / 1000));
    const days = Math.floor(totalSecs / 86400);
    const hours = Math.floor((totalSecs % 86400) / 3600);
    const mins = Math.floor((totalSecs % 3600) / 60);
    const secs = totalSecs % 60;
    const pad = n => String(n).padStart(2, '0');
    if (days > 0) return `${days}d ${hours}h`;
    if (hours > 0) return `${hours}h ${pad(mins)}m`;
    if (mins > 0) return `${mins}m ${pad(secs)}s`;
    return `${secs}s`;
  }

  // A match running longer than this was probably never scored.
  const STALE_MATCH_MS = 2 * 60 * 60 * 1000;

  function timerHtml(startedAt) {
    const stale = Date.now() - startedAt > STALE_MATCH_MS;
    return `<div class="court-timer${stale ? ' stale' : ''}" data-started="${Number(startedAt)}"
      ${stale ? 'title="Running a long time — enter the score or cancel the match"' : ''}>⏱ ${formatDuration(Date.now() - startedAt)}</div>`;
  }

  function capitalize(s) {
    return s ? s.charAt(0).toUpperCase() + s.slice(1) : '';
  }

  function esc(str) {
    return String(str ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function toast(message, type = 'info') {
    const container = document.getElementById('toast-container');
    const el = document.createElement('div');
    el.className = `toast toast-${type}`;
    el.textContent = message;
    container.appendChild(el);
    setTimeout(() => el.classList.add('show'), 10);
    setTimeout(() => {
      el.classList.remove('show');
      setTimeout(() => el.remove(), 300);
    }, 2500);
  }

  // Live court timers – update every second
  setInterval(() => {
    const now = Date.now();
    document.querySelectorAll('.court-timer[data-started]').forEach(el => {
      const started = parseInt(el.dataset.started, 10);
      if (!isNaN(started)) {
        el.textContent = '⏱ ' + formatDuration(now - started);
        el.classList.toggle('stale', now - started > STALE_MATCH_MS);
      }
    });
  }, 1000);

  // Refresh dashboard data every 30s
  setInterval(() => {
    if (currentTab === 'dashboard') {
      const db = DB.get();
      renderSessionBar(db);
      renderDashboard(db);
    }
  }, 30000);

  return {
    init, render, switchTab,
    addPlayer, confirmRemovePlayer,
    enqueuePlayer, dequeuePlayer, enqueueAll, clearQueue, moveInQueue,
    autoAssign, openScoreDialog, submitScore, closeScoreDialog, cancelMatch,
    startManualMatch, clearManualMatch, renderDashboardManual,
    confirmManualMatch, closeAnalysisDialog,
    switchHistoryView,
    showQRCode, closeQRCode,
    refreshJoinRequests, approveJoinRequest, rejectJoinRequest, addPlayerToQueue, removeFromQueue,
    refreshMatchRequests, approveMatchRequestSet, rejectMatchRequestSet, refreshAllRequests,
    saveSettings, previewCurrency, exportData, importData, resetData, loadDemoData,
    signIn, signUp, signOut, switchClub,
    closePlayerDialog, savePlayerDialog, resetPlayerPassword, openRsvpDialog, closeRsvpDialog, togglePriority, applyMembershipPlan, addMembershipFromDialog,
    openSessionDialog, applySessionSchedule, applySessionKind, closeSessionDialog, confirmStartSession, endSession,
    saveSchedule, resetScheduleForm,
    loadSessions, clearSessionFilters, closeSessionReport, exportSessionCsv, aiSessionSummary, copyAiPost,
    pushToCloud, pullFromCloud,
    recordPayment, settlePlayer,
  };
})();

document.addEventListener('DOMContentLoaded', () => {
  App.init();
  // Fallback poll for join + set requests (realtime normally refreshes them sooner)
  setInterval(() => {
    if (typeof Cloud !== 'undefined' && Cloud.isConnected()) App.refreshAllRequests();
  }, 30000);
});
