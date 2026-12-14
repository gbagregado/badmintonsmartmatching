/**
 * Player App — main logic for the Player PWA
 */
const PlayerApp = (() => {

  // ── State ─────────────────────────────────────────────────
  let deviceId    = null;
  let profile     = null;  // { displayName, contact, playsAs, weightKg, skillLevel } — weight never leaves the phone
  let linkedId    = null;  // Supabase players.id
  let playerData  = null;  // full row from players table
  let currentTab  = 'queue';
  let queueSub    = null;
  let matchSub    = null;
  let reqSub      = null;
  let allPlayers  = [];
  let queueRows   = [];
  let activeMatches = [];
  let recentFinished = []; // last finished matches, for the set-request fairness check
  let myMatches   = [];
  let ratingHistory = [];
  let pendingReqId = null; // join_request.id while waiting for approval
  let _pollTimer   = null; // polling interval for approval check
  let hasPendingQueueRequest = false; // local flag for instant UI feedback
  // ── Match request state ──
  let myMatchRequest  = null;  // outgoing match request I created
  let pendingInvites  = [];    // invites sent to me
  let myExclusions    = [];    // player IDs I asked not to be matched with (pending or approved)
  let exclusionRows   = [];    // my requests: { excluded_player_id, reason, note, status, created_at }
  let exclusionsAvailable = false; // false until the database has the request functions (006)
  // ── Membership (006 — every part may be missing until the SQL is run) ──
  let membershipAvailable = false; // my_membership answered: we know if this phone is a member
  let membership  = null;          // { plan, starts_on, ends_on, active } — current, else the latest
  const ic = (name, cls) => Icons.svg(name, cls);
  let memberBadges = new Map();    // player_id → member_until, for the star next to names
  let memberOffer = null;          // the owner's offer for walk-ins (cleaned), or null
  let visitSummary = null;         // { sessions_attended, entrance_paid, member_price, games_played }
  let upcomingSessions = null;     // planned sessions (null = unavailable)
  let openSession = null;          // the club's session in progress
  let _openSessionReadAt = 0;
  // ── Player accounts & RSVPs (007 — hidden until the SQL is run) ──
  let accountsAvailable = false;
  let pendingAccount = null;       // { login, password } chosen before the profile form
  let accountMode = 'create';      // account screen: 'create' | 'signin'
  let openedByQr = false;          // opened through the club QR (?club=CODE)
  let rsvpAvailable = false;       // my_rsvps answered
  let myRsvps = new Map();         // plan_id → { status, list_position }
  let rsvpLists = new Map();       // plan_id → [{ player_id, name, is_member, status, list_position }]
  const rsvpOpen = new Set();      // plans whose "who's going" list is expanded
  const rsvpBusy = new Set();      // plans with a request in flight
  let inviteSub       = null;
  let matchReqSub     = null;
  let currency        = Money.DEFAULT_CURRENCY;
  // ── Clubs ──
  // A phone can belong to several clubs. Each club approves the player
  // separately and has its own player record (rating, history, balance).
  let clubs = [];   // [{ id, name, code }] joined on this phone
  let club  = null; // the club shown now

  // ── Helpers ───────────────────────────────────────────────
  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  // IDs placed inside inline onclick="...('id')" handlers must be plain UUIDs:
  // HTML-escaping does not protect a JS string inside an attribute.
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  function uid(id) {
    return UUID_RE.test(String(id)) ? String(id) : '';
  }

  function fmtDuration(ms) {
    const m = Math.floor(ms / 60000);
    return m >= 60 ? `${Math.floor(m/60)}h ${m%60}m` : `${m}m`;
  }

  function fmtTime(ts) {
    return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  function fmtDate(ts) {
    const d = new Date(ts);
    const today = new Date(); today.setHours(0,0,0,0);
    const yesterday = new Date(today); yesterday.setDate(today.getDate()-1);
    if (d >= today) return 'Today';
    if (d >= yesterday) return 'Yesterday';
    return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
  }

  const PLAYS_AS_LABEL = {
    M: 'Male', F: 'Female', either: 'Either — put me anywhere',
  };

  const GAME_TYPE_LABEL = { mixed: 'Mixed doubles', same: 'Same-gender doubles' };
  const sameLabel = () => profile?.playsAs === 'M' ? "Men's doubles" : profile?.playsAs === 'F' ? "Women's doubles" : GAME_TYPE_LABEL.same;
  const gameLabel = t => t === 'same' ? sameLabel() : GAME_TYPE_LABEL[t];
  const PLAY_STYLE_LABEL = { friendly: 'Friendly', competitive: 'Competitive', either: 'A bit of both' };
  const LEVEL_SOURCE_LABEL = { letters: 'You chose it', category: 'From the category you picked', quiz: 'From the level quiz' };
  const SESSION_KIND_LABEL = { open: 'Open play', members: 'Members only', tournament: 'Small tournament', clinic: 'Clinic', other: 'Other' };
  const EXCLUSION_REASONS = { level: 'Level gap', style: 'Playing style', safety: 'Safety concern', other: 'Other' };
  const EXCLUSION_STATUS = { pending: 'Sent to the queue master', approved: 'Being taken into account', declined: 'Not applied' };
  const EXCLUSION_DISCLAIMER = 'This is about the game, not the person. Your queue master will consider your request, '
    + "but it can't always be granted — the queue, levels and numbers on the night come first. "
    + 'Only your queue master sees your request and reason; the other player is never told.';

  /**
   * Profiles saved by older versions: the doubles side replaced gender, and
   * the level now records how it was chosen. Play preferences are optional,
   * so profiles without them need nothing.
   */
  function migrateProfile(p) {
    if (!p || typeof p !== 'object') return null;
    let out = p;
    if (!('playsAs' in out)) {
      const g = String(out.gender || '').toLowerCase();
      const { gender, ...rest } = out;
      out = { ...rest, playsAs: g === 'male' ? 'M' : g === 'female' ? 'F' : g ? 'undisclosed' : '' };
    }
    if (!out.levelSource && out.skillLevel) out = { ...out, levelSource: 'letters' };
    if ('gameTypes' in out && out.gameTypes !== null && !PlayerCloud.gameTypesForCloud(out.gameTypes)) {
      const { gameTypes, ...rest } = out;
      out = rest;
    }
    if (out !== p) localStorage.setItem('playerProfile', JSON.stringify(out));
    return out;
  }

  /** Send this phone's doubles side to the current club's player list. */
  async function syncPlaysAs() {
    if (!linkedId || !PlayerCloud.ready()) return;
    const ok = await PlayerCloud.setPlaysAs(deviceId, profile?.playsAs);
    if (ok && playerData) playerData.gender = PlayerCloud.playsAsForCloud(profile?.playsAs);
  }

  const hasPlayPrefs = p => !!(PlayerCloud.gameTypesForCloud(p?.gameTypes)
    || PlayerCloud.gamePriorityForCloud(p) || PlayerCloud.playStyleForCloud(p?.playStyle));
  const playSyncedKey = () => `bqm-play-synced:${club.id}`;

  /**
   * First time linked in this club: fill in the doubles side and play
   * preferences only where the club's player row has none. Never overwrite
   * them on load — the queue master may have corrected them.
   */
  async function fillPlayProfileOnLink(d) {
    const hasCols = 'game_types' in d;
    const clubHasPrefs = d.game_types != null || !!d.game_priority || !!d.play_style;
    if (hasCols && !localStorage.getItem(playSyncedKey())) {
      if (clubHasPrefs || !hasPlayPrefs(profile)) {
        localStorage.setItem(playSyncedKey(), '1'); // nothing to fill in, now or later
      } else {
        const fields = {
          playsAs: d.gender || PlayerCloud.playsAsForCloud(profile?.playsAs),
          gameTypes: profile.gameTypes, gamePriority: profile.gamePriority, playStyle: profile.playStyle,
        };
        const res = await PlayerCloud.setPlayProfile(deviceId, fields);
        if (res.ok) {
          localStorage.setItem(playSyncedKey(), '1');
          d.gender = fields.playsAs || null;
          if (res.full) {
            d.game_types = PlayerCloud.gameTypesForCloud(fields.gameTypes);
            d.game_priority = PlayerCloud.gamePriorityForCloud(fields);
            d.play_style = PlayerCloud.playStyleForCloud(fields.playStyle);
          }
        }
        return;
      }
    }
    if (!d.gender && PlayerCloud.playsAsForCloud(profile?.playsAs)) syncPlaysAs();
  }

  /** After an approved player edits their profile: send what changed, keep the rest as the club has it. */
  async function savePlayProfile(prev) {
    const C = PlayerCloud;
    const sideChanged  = C.playsAsForCloud(prev?.playsAs) !== C.playsAsForCloud(profile.playsAs);
    const typesChanged = String(C.gameTypesForCloud(prev?.gameTypes)) !== String(C.gameTypesForCloud(profile.gameTypes));
    const prioChanged  = C.gamePriorityForCloud(prev) !== C.gamePriorityForCloud(profile);
    const styleChanged = C.playStyleForCloud(prev?.playStyle) !== C.playStyleForCloud(profile.playStyle);
    if (!sideChanged && !typesChanged && !prioChanged && !styleChanged) return;
    const d = playerData;
    if (!d || !('game_types' in d)) {        // database without play preferences yet
      if (sideChanged) await syncPlaysAs();
      return;
    }
    const fields = {
      playsAs: sideChanged ? C.playsAsForCloud(profile.playsAs) : (d.gender || null),
      gameTypes: typesChanged ? profile.gameTypes : d.game_types,
      gamePriority: typesChanged || prioChanged ? profile.gamePriority : d.game_priority,
      playStyle: styleChanged ? profile.playStyle : d.play_style,
    };
    const res = await C.setPlayProfile(deviceId, fields);
    if (!res.ok) { toast("Saved on your phone. Couldn't update the club yet — try again later."); return; }
    d.gender = fields.playsAs;
    if (res.full) {
      d.game_types = C.gameTypesForCloud(fields.gameTypes);
      d.game_priority = C.gamePriorityForCloud(fields);
      d.play_style = C.playStyleForCloud(fields.playStyle);
    }
  }

  // ── Membership helpers ────────────────────────────────────
  const isMember = () => !!membership?.active || (!!linkedId && memberBadges.has(linkedId));
  /** A linked player we know is not a member (feature available). */
  const isWalkIn = () => !!linkedId && membershipAvailable && !isMember();
  const memberUntil = () => (membership?.active ? membership.ends_on : null) || memberBadges.get(linkedId) || null;

  function memberStar(id) {
    return memberBadges.has(id) ? `<span class="member-star" title="Member" aria-label="Member">${ic('star')}</span>` : '';
  }
  function nameHtml(id) { return esc(playerName(id)) + memberStar(id); }
  function teamHtml(ids) { return (ids || []).map(nameHtml).join(' &amp; '); }

  /** '2027-06-30' → "Jun 30, 2027" */
  function fmtDay(dateStr) {
    const d = PlayerStats.parseDate(dateStr);
    return d ? d.toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' }) : '';
  }

  const offerKey = () => `bqm-offer-dismissed:${club.id}`;
  const OFFER_SNOOZE_MS = 3 * 86400000;
  function offerSnoozed() {
    const t = Number(localStorage.getItem(offerKey())) || 0;
    return Date.now() < t + OFFER_SNOOZE_MS;
  }

  function dismissOffer() {
    localStorage.setItem(offerKey(), String(Date.now()));
    renderQueueTab();
  }

  /** Go to the membership card in the profile tab (or explain, if the club hasn't written an offer). */
  function openOffer() {
    switchTab('profile');
    requestAnimationFrame(() => {
      const card = document.getElementById('member-offer-card');
      if (card) card.scrollIntoView({ behavior: 'smooth', block: 'start' });
      else Dialog.alert({ title: 'Membership', message: 'Ask your queue master how to become a member of the club.' });
    });
  }

  /** The owner's offer: headline, perks, plan prices, how to join. */
  function offerHtml(o) {
    return `
      <div class="member-banner-title">${ic('gift')} ${esc(o.headline || 'Become a member')}</div>
      ${o.perks.length ? `<ul class="member-perks">${o.perks.map(p => `<li>${esc(p)}</li>`).join('')}</ul>` : ''}
      ${o.plans.length ? `<div class="member-plans">${o.plans.map(p => `<span class="member-plan">${esc(p.name)}${
        p.price != null ? ` · <strong>${esc(Money.format(p.price, currency))}</strong>` : ''}</span>`).join('')}</div>` : ''}
      ${o.how_to_join ? `<div class="member-how">${esc(o.how_to_join)}</div>` : ''}`;
  }

  function savingsHtml(pitch) {
    return `
      <div class="member-banner-title">${ic('wallet')} You paid ${esc(Money.format(pitch.paid, currency))} in entrance over the last 60 days (${pitch.visits} visits).</div>
      <div class="member-banner-text">Members would have paid ${esc(Money.format(pitch.memberPrice, currency))}.</div>`;
  }

  /** One banner at the top of the queue tab, for walk-ins only. */
  function buildMemberBanner() {
    if (!isWalkIn() || offerSnoozed()) return '';
    const pitch = PlayerStats.memberPitch(visitSummary, memberOffer);
    if (!pitch) return '';
    return `<div class="member-banner">
      ${pitch.type === 'savings' ? savingsHtml(pitch) : offerHtml(memberOffer)}
      <div class="member-banner-actions">
        <button class="btn-member-cta" onclick="PlayerApp.openOffer()">${ic('star')} See membership</button>
        <button class="btn-member-later" onclick="PlayerApp.dismissOffer()">Not now</button>
      </div>
    </div>`;
  }

  /** Membership card in the profile tab, for walk-ins only. */
  function buildOfferCard() {
    if (!isWalkIn()) return '';
    const pitch = PlayerStats.memberPitch(visitSummary, memberOffer);
    if (!memberOffer && pitch?.type !== 'savings') return '';
    return `<div class="section-block member-offer-card" id="member-offer-card">
      ${memberOffer ? offerHtml(memberOffer)
        : `<div class="member-banner-title">${ic('star')} Become a member</div><div class="member-how">Ask your queue master how to join.</div>`}
      ${pitch?.type === 'savings' ? `<div class="member-savings">${ic('lightbulb')} Over the last 60 days you paid ${esc(Money.format(pitch.paid, currency))} in entrance for ${pitch.visits} visits — members would have paid ${esc(Money.format(pitch.memberPrice, currency))}.</div>` : ''}
    </div>`;
  }

  function setExclusions(r) {
    exclusionsAvailable = !!r?.available;
    exclusionRows = r?.rows || [];
    myExclusions = exclusionRows.filter(e => e.status !== 'declined').map(e => e.excluded_player_id);
  }

  /** Re-read the open session at most once a minute (queue changes trigger it). */
  function refreshOpenSession() {
    if (Date.now() - _openSessionReadAt < 60000) return;
    _openSessionReadAt = Date.now();
    PlayerCloud.getOpenSession().then(d => { openSession = d; if (currentTab === 'queue') renderQueueTab(); });
  }

  function calories(durationMs) {
    const mins = durationMs / 60000;
    const MET  = (profile?.gameMode === 'singles') ? 8.0 : 6.5;
    const kg   = parseFloat(profile?.weightKg) || null;
    if (kg) return Math.round(mins * MET * kg / 200);
    // no weight entered: a rough average
    const defaultKg = profile?.playsAs === 'F' ? 60 : 65;
    return Math.round(mins * MET * defaultKg / 200);
  }

  function playerName(id) {
    const p = allPlayers.find(x => x.id === id);
    return p ? p.name : '?';
  }

  function annotateMatch(m) {
    if (!linkedId) return m;
    const inA = (m.team_a || []).includes(linkedId);
    const inB = (m.team_b || []).includes(linkedId);
    const won  = (inA && m.winner === 'A') || (inB && m.winner === 'B');
    const lost = (inA && m.winner === 'B') || (inB && m.winner === 'A');
    const dur  = m.ended_at && m.started_at ? new Date(m.ended_at) - new Date(m.started_at) : 0;
    return { ...m, _won: won, _lost: lost, _duration: dur, _cal: calories(dur) };
  }

  // ── Init ──────────────────────────────────────────────────
  async function init() {
    // Register service worker
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/player/sw.js').catch(() => {});
    }

    // Load device identity
    deviceId = localStorage.getItem('deviceId');
    if (!deviceId) {
      deviceId = crypto.randomUUID();
      localStorage.setItem('deviceId', deviceId);
    }

    profile  = migrateProfile(JSON.parse(localStorage.getItem('playerProfile') || 'null'));
    localStorage.removeItem('linkedPlayerId');  // single-club version: links are now per club
    localStorage.removeItem('bqm-currency');

    // Init Supabase
    PlayerCloud.init();

    // Show loading screen briefly
    document.getElementById('screen-loading').style.display = 'flex';

    // A club QR opens /player/?club=CODE
    clubs = loadClubs();
    const codeFromUrl = new URLSearchParams(location.search).get('club');
    if (codeFromUrl) {
      openedByQr = true;
      history.replaceState(null, '', location.pathname);
      const { club: found, message } = await addClubByCode(codeFromUrl);
      if (!found) return showClubScreen(message);
    }

    club = clubs.find(c => c.id === localStorage.getItem(CURRENT_CLUB_KEY)) || clubs[0] || null;
    if (club) {
      PlayerCloud.setClub(club.id);
      currency = localStorage.getItem(currencyKey()) || Money.DEFAULT_CURRENCY;
      linkedId = localStorage.getItem(linkKey()) || null;
      renderClubHeader();
    }

    // New on this phone: account (or sign in) → profile → club, when the
    // database has accounts; otherwise straight to the profile as before.
    if (!profile) {
      if (!localStorage.getItem(ACCOUNT_KEY) && await PlayerCloud.accountsSupported()) return showWelcome();
      openSetup();
      return;
    }
    if (!club) return showClubScreen();
    await enterClub();
  }

  /** Open the current club: linked → main screen; otherwise register / wait for approval. */
  async function enterClub() {
    sessionStorage.removeItem(SIGNED_IN_FLAG);
    // A saved link can be stale: the queue master may have removed the player
    // (or replaced the whole list, e.g. with demo data). Check it.
    if (linkedId && PlayerCloud.ready()) {
      const { playerId, error } = await PlayerCloud.checkLink(deviceId);
      if (!error && playerId !== linkedId) setLink(playerId);
    }
    // Try to resolve link from cloud
    if (!linkedId && PlayerCloud.ready()) {
      linkedId = await PlayerCloud.getLinkedPlayerId(deviceId);
      if (linkedId) localStorage.setItem(linkKey(), linkedId);
    }

    if (!linkedId && PlayerCloud.ready()) {
      let req = await PlayerCloud.getMyRequest(deviceId);
      // Approved before, but that player was since removed: ask to join again
      if (req && req.status === 'approved' && !req.player_id) req = null;
      if (!req) {
        // First visit to this club with an existing profile: ask to join it
        const { data, error } = await PlayerCloud.submitJoinRequest(deviceId, profile);
        if (error) console.warn('Join request failed:', error);
        else req = data;
      }
      if (req && req.status === 'pending') {
        pendingReqId = req.id;
        showPending();
        subscribeForApproval();
        return;
      }
      if (req && req.status === 'rejected') {
        showPending('Your request was declined. Please ask the queue master.');
        return;
      }
      if (req && req.status === 'approved' && req.player_id) {
        linkedId = req.player_id;
        localStorage.setItem(linkKey(), linkedId);
      }
    }

    await loadAllData();
    bindNav();
    showScreen('screen-main');
    switchTab('queue');
  }

  /** Save (or clear, with null) this phone's player in the current club. */
  function setLink(playerId) {
    linkedId = playerId || null;
    if (linkedId) localStorage.setItem(linkKey(), linkedId);
    else {
      localStorage.removeItem(linkKey());
      localStorage.removeItem(`bqm-play-synced:${club.id}`);
    }
  }

  /** A request was refused: if the player no longer exists in the club, register again. → true if handled. */
  async function recoverLostLink() {
    const { playerId, error } = await PlayerCloud.checkLink(deviceId);
    if (error || playerId === linkedId) return false;
    setLink(playerId);
    if (playerId) { await loadAllData(); renderQueueTab(); return true; }
    await Dialog.alert({
      title: 'Please join the club again',
      message: 'The queue master removed or reset the player list, so this phone is no longer linked to a player. '
        + 'Your details will be sent again for approval.',
    });
    await enterClub();
    return true;
  }

  // ── Player accounts ───────────────────────────────────────
  const ACCOUNT_KEY = 'bqm-account-login';
  const ACCOUNT_TOKEN_KEY = 'bqm-account-token'; // secret: lets this phone update the account
  const ACCOUNT_NUDGE_KEY = 'bqm-account-nudge-done';
  const SIGNED_IN_FLAG = 'bqm-just-signed-in'; // sessionStorage: show the "signed in" note on the club screen
  const accountLogin = () => localStorage.getItem(ACCOUNT_KEY);

  function showWelcome() {
    pendingAccount = null;
    showScreen('screen-welcome');
  }

  function showAccountScreen(mode, error) {
    accountMode = mode === 'signin' ? 'signin' : 'create';
    const signin = accountMode === 'signin';
    const set = (id, text) => { const el = document.getElementById(id); if (el) el.textContent = text; };
    set('account-title', signin ? 'Sign in' : 'Create account');
    set('account-subtitle', signin
      ? 'Sign in to get your profile, clubs and history back on this phone.'
      : "Next you'll set up your player profile.");
    set('account-submit', signin ? 'Sign in' : 'Continue →');
    set('account-error', error || '');
    const confirmRow = document.getElementById('account-confirm-row');
    if (confirmRow) confirmRow.hidden = signin;
    const forgot = document.getElementById('account-forgot');
    if (forgot) forgot.hidden = !signin;
    const pw = document.getElementById('account-password');
    if (pw) pw.autocomplete = signin ? 'current-password' : 'new-password';
    showScreen('screen-account');
    document.getElementById('account-login')?.focus();
  }

  function bindAccountForm() {
    document.getElementById('account-form')?.addEventListener('submit', async e => {
      e.preventDefault();
      const errEl = document.getElementById('account-error');
      const fail = msg => { if (errEl) errEl.textContent = msg; };
      const login = PlayerAccount.normalizeLogin(document.getElementById('account-login')?.value);
      const password = document.getElementById('account-password')?.value || '';
      const loginErr = PlayerAccount.loginProblem(login);
      if (loginErr) return fail(loginErr);

      if (accountMode === 'create') {
        const pwErr = PlayerAccount.passwordProblem(password, document.getElementById('account-confirm')?.value || '');
        if (pwErr) return fail(pwErr);
        fail('');
        pendingAccount = { login, password };
        openSetup(); // the account is created when the profile is saved
        return;
      }

      if (!password) return fail('Enter your password.');
      const btn = document.getElementById('account-submit');
      if (btn) btn.disabled = true;
      const { account, error } = await PlayerCloud.signIn(login, password);
      if (btn) btn.disabled = false;
      if (error) {
        // The server's messages are written for players (locked account etc.)
        return fail(error.code ? (error.message || 'Could not sign in.') : "Couldn't reach the server. Check your connection and try again.");
      }
      if (!account || typeof account.device_key !== 'string' || account.device_key.length < 8) {
        return fail('Wrong login ID or password.');
      }
      applySignIn(account);
    });
  }

  /** Become the account's phone: its device key, profile and clubs; links are found again per club. */
  function applySignIn(account) {
    const { profile: saved, clubs: savedClubs } = PlayerAccount.fromCloud(account.profile);
    localStorage.setItem('deviceId', account.device_key);
    if (saved) localStorage.setItem('playerProfile', JSON.stringify(saved));
    else localStorage.removeItem('playerProfile');
    localStorage.setItem(ACCOUNT_KEY, account.login);
    if (account.token) localStorage.setItem(ACCOUNT_TOKEN_KEY, account.token);
    localStorage.setItem(ACCOUNT_NUDGE_KEY, '1');
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith('linkedPlayerId:') || key.startsWith('bqm-play-synced:')) localStorage.removeItem(key);
    }
    clubs = PlayerAccount.mergeClubs(loadClubs(), savedClubs);
    saveClubs();
    if (!clubs.some(c => c.id === localStorage.getItem(CURRENT_CLUB_KEY))) {
      if (clubs[0]) localStorage.setItem(CURRENT_CLUB_KEY, clubs[0].id);
      else localStorage.removeItem(CURRENT_CLUB_KEY);
    }
    sessionStorage.setItem(SIGNED_IN_FLAG, '1');
    location.reload(); // start over as the account's phone (profile → migrateProfile on load)
  }

  /** Keep the account's copy of the profile (and club list) up to date. Errors are ignored. */
  async function syncAccountProfile() {
    if (!accountLogin() || !profile) return;
    const token = localStorage.getItem(ACCOUNT_TOKEN_KEY);
    if (!token) return;
    try { await PlayerCloud.saveAccountProfile(token, PlayerAccount.forCloud(profile, clubs)); } catch { /* ignore */ }
  }

  /** Existing players: create an account for this phone from the profile tab. */
  async function createAccountFromProfile() {
    const login = PlayerAccount.normalizeLogin(document.getElementById('acct-login')?.value);
    const password = document.getElementById('acct-password')?.value || '';
    const problem = PlayerAccount.loginProblem(login)
      || PlayerAccount.passwordProblem(password, document.getElementById('acct-confirm')?.value || '');
    if (problem) return Dialog.alert({ title: 'Create account', message: problem });
    const btn = document.getElementById('acct-create-btn');
    if (btn) btn.disabled = true;
    const res = await PlayerCloud.createAccount(login, password, deviceId, PlayerAccount.forCloud(profile, clubs));
    if (btn) btn.disabled = false;
    if (res.error) {
      Dialog.alert({
        title: "Couldn't create your account",
        message: res.error.code ? (res.error.message || 'Please try again.') : "Couldn't reach the server. Check your connection and try again.",
      });
      return;
    }
    localStorage.setItem(ACCOUNT_KEY, res.login);
    if (res.token) localStorage.setItem(ACCOUNT_TOKEN_KEY, res.token);
    localStorage.setItem(ACCOUNT_NUDGE_KEY, '1');
    Dialog.alert({ title: 'Account created', message: `Sign in as ${res.login} on any phone to get your clubs and history back.` });
    renderProfileTab();
  }

  function openAccountCard() {
    localStorage.setItem(ACCOUNT_NUDGE_KEY, '1');
    switchTab('profile');
    requestAnimationFrame(() => document.getElementById('account-card')?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
  }

  function dismissAccountNudge() {
    localStorage.setItem(ACCOUNT_NUDGE_KEY, '1');
    renderQueueTab();
  }

  /** Shown until the player creates an account or says "Not now". */
  function buildAccountBanner() {
    if (!accountsAvailable || accountLogin() || !profile || localStorage.getItem(ACCOUNT_NUDGE_KEY)) return '';
    return `<div class="account-banner">
      ${ic('key')} Create an account so you can sign in on another phone and keep your history.
      <div class="member-banner-actions">
        <button class="btn-account-cta" onclick="PlayerApp.openAccountCard()">Create account</button>
        <button class="btn-member-later" onclick="PlayerApp.dismissAccountNudge()">Not now</button>
      </div>
    </div>`;
  }

  function accountSectionHtml() {
    const login = accountLogin();
    if (login) {
      return `<div class="section-block">
        <h4>${ic('key')} Account</h4>
        <div class="profile-row"><span>Signed in as</span><span><strong>${esc(login)}</strong></span></div>
        <p class="profile-note">Forgot your password? Ask your queue master to reset it.</p>
        <button class="btn-outline-sm" onclick="PlayerApp.signOut()">Sign out of this phone</button>
      </div>`;
    }
    if (!accountsAvailable) return '';
    return `<div class="section-block account-card" id="account-card">
      <h4>${ic('key')} Create an account</h4>
      <p class="profile-note">Sign in on another phone and keep your clubs and history.</p>
      <div class="form-group">
        <label for="acct-login">Login ID</label>
        <input type="text" id="acct-login" placeholder="A username or your mobile number" maxlength="40"
               autocomplete="username" autocapitalize="none" spellcheck="false">
      </div>
      <div class="form-group">
        <label for="acct-password">Password</label>
        <input type="password" id="acct-password" placeholder="At least 6 characters" maxlength="72" autocomplete="new-password">
      </div>
      <div class="form-group">
        <label for="acct-confirm">Confirm password</label>
        <input type="password" id="acct-confirm" maxlength="72" autocomplete="new-password">
      </div>
      <div class="account-card-actions">
        <button class="btn-excl-add" id="acct-create-btn" onclick="PlayerApp.createAccountFromProfile()">Create account</button>
      </div>
    </div>`;
  }

  /** Remove this player's data from the phone (reset / sign out). */
  function clearPhone() {
    for (const key of Object.keys(localStorage)) {
      if (['linkedPlayerId:', 'bqm-currency:', 'bqm-play-synced:', 'bqm-offer-dismissed:'].some(k => key.startsWith(k))) {
        localStorage.removeItem(key);
      }
    }
    for (const key of ['playerProfile', 'deviceId', CLUBS_KEY, CURRENT_CLUB_KEY, ACCOUNT_KEY, ACCOUNT_TOKEN_KEY, ACCOUNT_NUDGE_KEY]) {
      localStorage.removeItem(key);
    }
  }

  async function signOut() {
    const login = accountLogin();
    if (!login) return;
    if (!(await Dialog.confirm({
      title: 'Sign out of this phone?',
      message: `Your profile and clubs are removed from this phone. Sign in again as ${login} — here or on any phone — to get everything back.`,
      note: 'Forgot your password? Ask your queue master to reset it.',
      confirmText: 'Sign out',
      danger: true,
    }))) return;
    await syncAccountProfile(); // keep the latest profile and clubs on the account
    clearPhone();
    location.reload();
  }

  // ── RSVPs ─────────────────────────────────────────────────
  async function loadRsvpLists() {
    if (!upcomingSessions?.length) return;
    const lists = await Promise.all(upcomingSessions.map(s => PlayerCloud.getRsvpList(s.id)));
    upcomingSessions.forEach((s, i) => { if (lists[i]) rsvpLists.set(s.id, lists[i]); });
  }

  async function refreshRsvp(planId) {
    const [mine, list] = await Promise.all([PlayerCloud.getMyRsvps(deviceId), PlayerCloud.getRsvpList(planId)]);
    if (mine) myRsvps = mine;
    if (list) rsvpLists.set(planId, list);
  }

  async function rsvp(planId) {
    if (!planId || rsvpBusy.has(planId)) return;
    rsvpBusy.add(planId);
    renderQueueTab();
    const { status, error } = await PlayerCloud.rsvpSession(deviceId, planId);
    rsvpBusy.delete(planId);
    if (error) {
      Dialog.alert({ title: "Couldn't sign you up", message: error.message || 'Please try again.' });
    } else {
      toast(status === 'waitlist' ? "You're on the waitlist." : "You're going! See you there.");
    }
    await refreshRsvp(planId);
    renderQueueTab();
  }

  async function cancelRsvp(planId) {
    if (!planId || rsvpBusy.has(planId)) return;
    if (!(await Dialog.confirm({
      title: 'Cancel your spot?',
      message: 'Your place goes to the next person on the list. You can sign up again later if there is room.',
      confirmText: 'Cancel my spot',
      cancelText: 'Keep it',
    }))) return;
    rsvpBusy.add(planId);
    renderQueueTab();
    const { error } = await PlayerCloud.cancelRsvp(deviceId, planId);
    rsvpBusy.delete(planId);
    if (error) Dialog.alert({ title: "Couldn't cancel", message: error.message || 'Please try again.' });
    else toast('Spot cancelled.');
    await refreshRsvp(planId);
    renderQueueTab();
  }

  function toggleRsvpList(planId) {
    if (!planId) return;
    if (rsvpOpen.has(planId)) rsvpOpen.delete(planId); else rsvpOpen.add(planId);
    renderQueueTab();
  }

  /** Count, my status, the button and the "who's going" list for one planned session. */
  function rsvpHtml(s) {
    const list = rsvpLists.get(s.id);
    if (!list) return '';
    const id = uid(s.id);
    const going = list.filter(r => r.status === 'going');
    const waiting = list.filter(r => r.status === 'waitlist');
    const max = Number(s.max_players) || null;
    const count = (max ? `${going.length}/${max} going` : `${going.length} going`)
      + (waiting.length ? ` · ${waiting.length} on waitlist` : '');
    const mine = myRsvps.get(s.id);
    const mineHtml = !mine ? ''
      : mine.status === 'waitlist'
        ? `<span class="rsvp-mine waitlist status-ic">${ic('hourglass')} Waitlist #${max ? Math.max(1, mine.list_position - max) : mine.list_position}</span>`
        : `<span class="rsvp-mine status-ic">${ic('circle-check')} You're going</span>`;
    const busy = rsvpBusy.has(s.id) ? 'disabled' : '';
    let button = '';
    if (linkedId && rsvpAvailable && id) {
      button = mine
        ? `<button class="btn-rsvp cancel" ${busy} onclick="PlayerApp.cancelRsvp('${id}')">Cancel</button>`
        : max && going.length >= max
          ? `<button class="btn-rsvp waitlist" ${busy} onclick="PlayerApp.rsvp('${id}')">Join waitlist</button>`
          : `<button class="btn-rsvp" ${busy} onclick="PlayerApp.rsvp('${id}')">I'm going</button>`;
    }
    const person = r => `<li>${esc(r.name)}${r.is_member ? `<span class="member-star" title="Member" aria-label="Member">${ic('star')}</span>` : ''}</li>`;
    const open = rsvpOpen.has(s.id);
    return `
      <div class="rsvp-line">
        <span class="rsvp-count status-ic">${ic('users')} ${esc(count)}</span>
        ${mineHtml}
        ${button}
      </div>
      ${s.members_first ? `<div class="rsvp-note">${ic('star')} Members get first spots</div>` : ''}
      ${list.length && id ? `<button class="btn-rsvp-who" onclick="PlayerApp.toggleRsvpList('${id}')">${open ? "Hide who's going" : "Who's going"}</button>` : ''}
      ${open && list.length ? `<div class="rsvp-who">
        ${going.length ? `<div class="rsvp-who-title">Going</div><ol>${going.map(person).join('')}</ol>` : ''}
        ${waiting.length ? `<div class="rsvp-who-title">Waitlist</div><ol>${waiting.map(person).join('')}</ol>` : ''}
      </div>` : ''}`;
  }

  // ── Clubs ─────────────────────────────────────────────────
  const CLUBS_KEY = 'bqm-clubs';
  const CURRENT_CLUB_KEY = 'bqm-current-club';
  const linkKey = () => `linkedPlayerId:${club.id}`;
  const currencyKey = () => `bqm-currency:${club.id}`;

  function loadClubs() {
    try {
      const list = JSON.parse(localStorage.getItem(CLUBS_KEY) || '[]');
      return Array.isArray(list) ? list.filter(c => c && UUID_RE.test(c.id)) : [];
    } catch { return []; }
  }

  function saveClubs() {
    localStorage.setItem(CLUBS_KEY, JSON.stringify(clubs));
  }

  /** Look up a club code and make it this phone's current club. */
  async function addClubByCode(code) {
    const clean = String(code || '').trim().toUpperCase();
    if (!/^[A-Z0-9]{4,12}$/.test(clean)) {
      return { club: null, message: 'Club codes are 4–12 letters or numbers.' };
    }
    const { club: found, error } = await PlayerCloud.findClub(clean);
    if (error) return { club: null, message: "Couldn't reach the server. Check your connection and try again." };
    if (!found) return { club: null, message: `No club uses the code ${clean}. Check it with your queue master.` };
    clubs = [...clubs.filter(c => c.id !== found.id), found];
    saveClubs();
    localStorage.setItem(CURRENT_CLUB_KEY, found.id);
    syncAccountProfile(); // the account remembers the clubs for the next phone
    return { club: found };
  }

  function showClubScreen(message) {
    const err = document.getElementById('club-error');
    if (err) err.textContent = message || '';
    const info = document.getElementById('club-info');
    if (info) {
      const signedIn = !!sessionStorage.getItem(SIGNED_IN_FLAG);
      info.hidden = !signedIn;
      info.textContent = signedIn ? "Signed in. Scan your club's QR or enter its code — your history comes back automatically." : '';
    }
    const others = document.getElementById('club-list');
    if (others) {
      others.innerHTML = clubs.length
        ? `<div class="club-list-title">Or open a club you joined</div>` + clubs.map(c => `
            <button type="button" class="club-list-item" onclick="PlayerApp.switchClub('${uid(c.id)}')">
              <span>${esc(c.name)}</span><span class="club-code-chip">${esc(c.code)}</span>
            </button>`).join('')
        : '';
    }
    showScreen('screen-club');
    document.getElementById('club-code')?.focus();
  }

  function bindClubForm() {
    document.getElementById('club-form')?.addEventListener('submit', async e => {
      e.preventDefault();
      const input = document.getElementById('club-code');
      const btn = e.target.querySelector('button[type="submit"]');
      if (btn) btn.disabled = true;
      const { club: found, message } = await addClubByCode(input?.value);
      if (btn) btn.disabled = false;
      if (!found) {
        document.getElementById('club-error').textContent = message;
        return;
      }
      location.reload(); // start over in the new club
    });
  }

  function switchClub(clubId) {
    if (!clubs.some(c => c.id === clubId)) return;
    localStorage.setItem(CURRENT_CLUB_KEY, clubId);
    location.reload();
  }

  async function leaveClub(clubId) {
    const c = clubs.find(x => x.id === clubId);
    if (!c) return;
    if (!(await Dialog.confirm({
      title: `Remove ${c.name} from this phone?`,
      message: 'You can join again later with the club code. Your record at the club is kept by the queue master.',
      confirmText: 'Remove club',
      danger: true,
    }))) return;
    clubs = clubs.filter(x => x.id !== clubId);
    saveClubs();
    await syncAccountProfile();
    localStorage.removeItem(`linkedPlayerId:${clubId}`);
    localStorage.removeItem(`bqm-currency:${clubId}`);
    localStorage.removeItem(`bqm-play-synced:${clubId}`);
    localStorage.removeItem(`bqm-offer-dismissed:${clubId}`);
    if (localStorage.getItem(CURRENT_CLUB_KEY) === clubId) {
      if (clubs[0]) localStorage.setItem(CURRENT_CLUB_KEY, clubs[0].id);
      else localStorage.removeItem(CURRENT_CLUB_KEY);
    }
    location.reload();
  }

  function renderClubHeader() {
    const el = document.getElementById('header-club');
    if (el) el.textContent = club ? club.name : '';
    const pendingClub = document.getElementById('pending-club');
    if (pendingClub) pendingClub.textContent = club ? club.name : '';
  }

  function showPending(message) {
    const msg = document.getElementById('pending-msg');
    if (msg) msg.textContent = message
      || `Waiting for the queue master of ${club?.name || 'the club'} to approve your registration…`;
    showScreen('screen-pending');
  }

  async function loadAllData() {
    const jobs = [
      PlayerCloud.getAllPlayers().then(d => { allPlayers = d; }),
      PlayerCloud.getQueue().then(d => { queueRows = d; }),
      PlayerCloud.getActiveMatches().then(d => { activeMatches = d; }),
      PlayerCloud.getRecentFinishedMatches(20).then(d => { recentFinished = d; }),
      PlayerCloud.getCurrency().then(c => {
        if (c) { currency = Money.normalize(c); localStorage.setItem(currencyKey(), currency); }
      }),
      PlayerCloud.getMemberBadges().then(m => { memberBadges = m || new Map(); }),
      PlayerCloud.getUpcomingSessions().then(async d => { upcomingSessions = d; await loadRsvpLists(); }),
      PlayerCloud.accountsSupported().then(v => { accountsAvailable = v; }),
      PlayerCloud.getOpenSession().then(d => { openSession = d; _openSessionReadAt = Date.now(); }),
    ];
    if (linkedId) {
      jobs.push(PlayerCloud.getPlayer(linkedId).then(d => {
        playerData = d;
        // First time linked here: fill in the doubles side and play preferences
        // if the club has none. (Never overwrite them on load — the QM may have corrected them.)
        if (d) fillPlayProfileOnLink(d);
      }));
      jobs.push(PlayerCloud.getMyMembership(deviceId).then(r => {
        membershipAvailable = r.available;
        membership = r.membership;
      }));
      jobs.push(PlayerCloud.getMemberOffer().then(o => { memberOffer = PlayerStats.cleanOffer(o); }));
      jobs.push(PlayerCloud.getVisitSummary(deviceId, 60).then(s => { visitSummary = s; }));
      jobs.push(PlayerCloud.getPlayerMatches(linkedId).then(d => {
        myMatches = d.map(annotateMatch);
      }));
      jobs.push(PlayerCloud.getRatingHistory(linkedId).then(d => { ratingHistory = d; }));
      jobs.push(PlayerCloud.getMyMatchRequest(linkedId).then(d => { myMatchRequest = d; }));
      jobs.push(PlayerCloud.getMyInvites(linkedId).then(d => { pendingInvites = d; }));
      jobs.push(PlayerCloud.getExclusions(deviceId).then(setExclusions));
      jobs.push(PlayerCloud.getMyRsvps(deviceId).then(m => { rsvpAvailable = !!m; myRsvps = m || new Map(); }));
    }
    await Promise.allSettled(jobs);
    updateProfileHeader();
    subscribeRealtime();
  }

  function subscribeRealtime() {
    queueSub?.unsubscribe?.();
    matchSub?.unsubscribe?.();
    queueSub = PlayerCloud.subscribeQueue(() => {
      PlayerCloud.getQueue().then(d => {
        queueRows = d;
        // Clear pending flag once player is actually in the queue
        if (hasPendingQueueRequest && d.some(r => r.player_id === linkedId)) {
          hasPendingQueueRequest = false;
        }
        renderQueueTab();
      });
      refreshOpenSession(); // a session starting or ending changes who can join
    });
    matchSub = PlayerCloud.subscribeMatches(() => {
      PlayerCloud.getActiveMatches().then(d => { activeMatches = d; renderQueueTab(); });
      PlayerCloud.getRecentFinishedMatches(20).then(d => { recentFinished = d; });
    });
    // Invite & match request subscriptions
    if (linkedId) {
      inviteSub?.unsubscribe?.();
      inviteSub = PlayerCloud.subscribeInvites(linkedId, () => {
        PlayerCloud.getMyInvites(linkedId).then(d => { pendingInvites = d; renderQueueTab(); });
      });
    }
    if (myMatchRequest?.id) {
      matchReqSub?.unsubscribe?.();
      matchReqSub = PlayerCloud.subscribeMatchRequest(myMatchRequest.id, payload => {
        myMatchRequest = payload.new;
        renderQueueTab();
      });
    }
  }

  function subscribeForApproval() {
    reqSub = PlayerCloud.subscribeJoinRequest(deviceId, async (payload) => {
      const row = payload.new;
      if (row.club_id !== club.id || row.type !== 'registration') return; // another club / request
      if (row.status === 'approved' && row.player_id) {
        linkedId = row.player_id;
        localStorage.setItem(linkKey(), linkedId);
        reqSub?.unsubscribe?.();
        clearInterval(_pollTimer);
        await loadAllData();
        bindNav();
        showScreen('screen-main');
        switchTab('queue');
      } else if (row.status === 'rejected') {
        reqSub?.unsubscribe?.();
        clearInterval(_pollTimer);
        showPending('Your request was declined. Please ask the queue master.');
      }
    });
    // Polling fallback every 5s in case Realtime filter doesn\'t fire
    _pollTimer = setInterval(async () => {
      const req = await PlayerCloud.getMyRequest(deviceId);
      if (req?.status === 'approved' && req.player_id) {
        linkedId = req.player_id;
        localStorage.setItem(linkKey(), linkedId);
        reqSub?.unsubscribe?.();
        clearInterval(_pollTimer);
        await loadAllData();
        bindNav();
        showScreen('screen-main');
        switchTab('queue');
      } else if (req?.status === 'rejected') {
        reqSub?.unsubscribe?.();
        clearInterval(_pollTimer);
        showPending('Your request was declined. Please ask the queue master.');
      }
    }, 5000);
  }

  // ── Screen management ─────────────────────────────────────
  function showScreen(id) {
    document.querySelectorAll('.screen').forEach(s => s.style.display = 'none');
    const el = document.getElementById(id);
    if (el) el.style.display = 'flex';
  }

  function bindNav() {
    document.querySelectorAll('.nav-btn').forEach(btn => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });
  }

  function switchTab(tab) {
    currentTab = tab;
    document.querySelectorAll('.nav-btn').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
    document.querySelectorAll('.tab-content').forEach(c => c.style.display = c.id === `tab-${tab}` ? 'block' : 'none');
    renderTab(tab);
  }

  function renderTab(tab) {
    if (tab === 'queue')    renderQueueTab();
    if (tab === 'stats')    renderStatsTab();
    if (tab === 'history')  renderHistoryTab();
    if (tab === 'insights') renderInsightsTab();
    if (tab === 'profile')  renderProfileTab();
  }

  // ── Profile Setup ─────────────────────────────────────────
  // Level: three friendly ways (letters / category / quiz). The queue master
  // confirms it after approval, and from then on it is theirs.
  let levelState = { mode: null, category: null, quiz: [], quizIndex: 0, quizShown: false, quizAccepted: null };

  function renderLevelChooser() {
    document.querySelectorAll('.level-mode-btn').forEach(b => {
      b.classList.toggle('active', b.dataset.mode === levelState.mode);
      b.setAttribute('aria-pressed', String(b.dataset.mode === levelState.mode));
    });
    for (const m of ['letters', 'category', 'quiz']) {
      const panel = document.getElementById(`level-panel-${m}`);
      if (panel) panel.hidden = levelState.mode !== m;
    }
    if (levelState.mode === 'category') renderLevelCategories();
    if (levelState.mode === 'quiz') renderLevelQuiz();
    syncChoices();
  }

  function renderLevelCategories() {
    const el = document.getElementById('level-categories');
    if (!el) return;
    const picked = levelState.category;
    const catIcon = { beginner: 'sprout', intermediate: 'zap', advanced: 'crown' };
    el.innerHTML = Levels.CATEGORIES.map(c => `
      <button type="button" class="level-card ${picked === c.id ? 'selected' : ''}" data-cat="${esc(c.id)}" aria-pressed="${picked === c.id}">
        <span class="choice-ic">${ic(catIcon[c.id] || 'shuttle')}</span>
        <span class="choice-text">
          <span class="level-card-title">${esc(c.label)}</span>
          <span class="level-card-desc">${esc(c.description)}</span>
        </span>
        ${picked === c.id ? `<span class="choice-tick">${ic('check')}</span>` : ''}
      </button>`).join('') + (picked
      ? `<div class="level-pick-note">You'll start at <strong>${esc(Levels.describe(Levels.fromCategory(picked)))}</strong>. Your queue master fine-tunes it after watching you play.</div>`
      : '');
  }

  function renderLevelQuiz() {
    const el = document.getElementById('level-quiz');
    if (!el) return;
    const s = levelState;
    if (s.quizAccepted) {
      el.innerHTML = `<div class="quiz-result accepted">
        <div>${ic('circle-check')} Using <strong>${esc(Levels.describe(s.quizAccepted))}</strong></div>
        <button type="button" class="btn-outline-sm" data-quiz-action="redo">Retake the quiz</button>
      </div>`;
      return;
    }
    if (s.quizShown) {
      const level = Levels.fromQuiz(s.quiz);
      const cat = Levels.categoryOf(level);
      el.innerHTML = `<div class="quiz-result pop-in">
        <div class="quiz-result-art">${ic('trophy')}</div>
        <div class="quiz-result-label">Your suggested level</div>
        <div class="quiz-result-level">${esc(Levels.describe(level))}</div>
        ${cat ? `<div class="quiz-result-desc">${esc(cat.description)}</div>` : ''}
        <div class="quiz-result-note">Just a starting point — your queue master confirms it after you play.</div>
        <div class="quiz-result-actions">
          <button type="button" class="btn-outline-sm" data-quiz-action="back">Change my answers</button>
          <button type="button" class="btn-quiz" data-quiz-action="accept">${ic('check')} Use this level</button>
        </div>
      </div>`;
      return;
    }
    // One question at a time
    const n = Levels.QUIZ.length;
    const i = Math.min(Math.max(0, s.quizIndex || 0), n - 1);
    const q = Levels.QUIZ[i];
    el.innerHTML = `
      <div class="quiz-q slide-in">
        <div class="quiz-progress">
          ${Levels.QUIZ.map((_, k) => `<span class="quiz-dot ${k < i ? 'done' : k === i ? 'now' : ''}"></span>`).join('')}
          <span class="quiz-count">${i + 1} of ${n}</span>
        </div>
        <div class="quiz-question">${esc(q.question)}</div>
        <div class="quiz-answers">
          ${q.answers.map((a, j) => `<button type="button" class="quiz-answer ${s.quiz[i] === j ? 'selected' : ''}"
             data-q="${i}" data-a="${j}" aria-pressed="${s.quiz[i] === j}">${esc(a)}</button>`).join('')}
        </div>
        ${i > 0 ? `<button type="button" class="btn-link" data-quiz-action="prev">${ic('arrow-left')} Previous question</button>` : ''}
      </div>`;
  }

  /** { level, source } from the chooser, or null if not finished. */
  function chosenLevel() {
    const s = levelState;
    if (s.mode === 'letters') {
      const v = document.getElementById('setup-level')?.value;
      return Levels.isLevel(v) ? { level: v, source: 'letters' } : null;
    }
    if (s.mode === 'category' && s.category) return { level: Levels.fromCategory(s.category), source: 'category' };
    if (s.mode === 'quiz' && s.quizAccepted) return { level: s.quizAccepted, source: 'quiz' };
    return null;
  }

  /** Edit profile: start the chooser where the player left it; read-only once approved. */
  function prefillLevel() {
    const linked = !!linkedId;
    const choose = document.getElementById('level-choose');
    const ro = document.getElementById('level-readonly');
    if (choose) choose.hidden = linked;
    if (ro) {
      ro.hidden = !linked;
      const lvl = playerData?.skill_level || profile?.skillLevel;
      ro.innerHTML = linked
        ? `<div class="level-readonly-value">${esc(Levels.describe(lvl))}</div>
           <div class="level-readonly-note">${ic('lock')} Set by your queue master — ask them to change it.</div>`
        : '';
    }
    if (linked || !profile) return;
    const lvl = profile.skillLevel;
    levelState = { mode: null, category: null, quiz: [], quizIndex: 0, quizShown: false, quizAccepted: null };
    if (profile.levelSource === 'category' && Levels.categoryOf(lvl)) {
      levelState.mode = 'category';
      levelState.category = Levels.categoryOf(lvl).id;
    } else if (profile.levelSource === 'quiz' && Levels.isLevel(lvl)) {
      levelState.mode = 'quiz';
      levelState.quizAccepted = lvl;
    } else if (Levels.isLevel(lvl)) {
      levelState.mode = 'letters';
      const sel = document.getElementById('setup-level');
      if (sel) sel.value = lvl;
    }
    renderLevelChooser();
  }

  function syncGamePriorityRow() {
    const both = document.getElementById('setup-game-types')?.value === 'both';
    const row = document.getElementById('game-priority-row');
    if (row) row.hidden = !both;
  }

  /** Page 4 names the same-gender game after the page 3 answer. */
  function syncSameLabels() {
    const side = document.getElementById('setup-plays-as')?.value;
    const label = side === 'M' ? "Men's doubles" : side === 'F' ? "Women's doubles" : 'Same-gender doubles';
    const el = document.getElementById('ob-same-label');
    if (el) el.textContent = label;
    const chip = document.getElementById('ob-same-chip');
    if (chip) chip.textContent = side === 'M' ? "Men's" : side === 'F' ? "Women's" : 'Same-gender';
    const iconEl = document.getElementById('ob-same-icon');
    if (iconEl) iconEl.innerHTML = ic(side === 'M' ? 'mars' : side === 'F' ? 'venus' : 'user');
  }

  /** Card / chip buttons (data-field, data-value) show which value their hidden input holds. */
  function syncChoices() {
    document.querySelectorAll('#screen-setup [data-field]').forEach(b => {
      const on = document.getElementById(b.dataset.field)?.value === b.dataset.value;
      b.classList.toggle('selected', on);
      b.setAttribute('aria-pressed', String(on));
    });
    // "Continue" appears once the page has an answer (tapping a card also moves on)
    document.querySelectorAll('#screen-setup [data-ob-next][data-for]').forEach(b => {
      b.hidden = !document.getElementById(b.dataset.for)?.value;
    });
  }

  // ── Onboarding: one question per page ─────────────────────
  const OB_STEPS = ['name', 'level', 'side', 'games', 'vibe', 'extras'];
  const ob = { index: 0, editing: false, timer: null };

  /** Show the profile pages from the start. editing: change an existing profile. */
  function openSetup(editing = false) {
    ob.editing = !!editing;
    ob.index = 0;
    if (!editing) {
      document.getElementById('setup-form')?.reset();
      for (const id of ['setup-plays-as', 'setup-game-types', 'setup-game-priority', 'setup-play-style', 'setup-level']) {
        const el = document.getElementById(id);
        if (el) el.value = '';
      }
      const wr = document.getElementById('weight-row');
      if (wr) wr.style.display = 'none';
      levelState = { mode: null, category: null, quiz: [], quizIndex: 0, quizShown: false, quizAccepted: null };
      prefillLevel();
      renderLevelChooser();
      syncGamePriorityRow();
    }
    const save = document.getElementById('ob-save');
    if (save) save.hidden = !editing;
    const finish = document.querySelector('#ob-finish span');
    if (finish) finish.textContent = editing ? 'Save my profile' : "Let's play!";
    showScreen('screen-setup');
    showStep(0, 0);
  }

  function showStep(index, dir = 1) {
    clearTimeout(ob.timer);
    ob.index = Math.max(0, Math.min(OB_STEPS.length - 1, index));
    document.querySelectorAll('#screen-setup .ob-step').forEach(sec => {
      const on = sec.dataset.step === OB_STEPS[ob.index];
      sec.classList.toggle('active', on);
      sec.classList.remove('from-left', 'from-right');
      if (on && dir) { void sec.offsetWidth; sec.classList.add(dir > 0 ? 'from-right' : 'from-left'); }
    });
    const fill = document.getElementById('ob-progress-fill');
    if (fill) fill.style.width = `${((ob.index + 1) / OB_STEPS.length) * 100}%`;
    const count = document.getElementById('ob-count');
    if (count) count.textContent = `${ob.index + 1}/${OB_STEPS.length}`;
    const back = document.getElementById('ob-back');
    if (back) back.style.visibility = (ob.index > 0 || ob.editing) ? 'visible' : 'hidden';
    if (OB_STEPS[ob.index] === 'games') syncSameLabels();
    const hello = document.getElementById('ob-hello');
    const first = (document.getElementById('setup-name')?.value || '').trim().split(/\s+/)[0];
    if (hello) hello.textContent = first ? `Nice to meet you, ${first}!` : 'Nice to meet you!';
    document.getElementById('screen-setup')?.scrollTo?.({ top: 0 });
    if (OB_STEPS[ob.index] === 'name' && !ob.editing) {
      setTimeout(() => document.getElementById('setup-name')?.focus(), 250);
    }
  }

  /** Can the current page be left forward? Shows why not. */
  async function stepReady() {
    const step = OB_STEPS[ob.index];
    if (step === 'name' && !document.getElementById('setup-name').value.trim()) {
      const input = document.getElementById('setup-name');
      input.classList.remove('shake'); void input.offsetWidth; input.classList.add('shake');
      input.focus();
      return false;
    }
    const required = { side: 'setup-plays-as', games: 'setup-game-types', vibe: 'setup-play-style' }[step];
    if (required && !document.getElementById(required)?.value) {
      const list = document.querySelector(`#screen-setup .ob-step[data-step="${step}"] .choice-list`);
      if (list) { list.classList.remove('shake'); void list.offsetWidth; list.classList.add('shake'); }
      return false;
    }
    if (step === 'level' && !linkedId && !chosenLevel()) {
      await Dialog.alert({
        title: 'Your level',
        message: levelState.mode === 'quiz'
          ? 'Answer the questions and tap "Use this level" — or pick another way.'
          : levelState.mode === 'category'
            ? 'Tap the category that sounds most like you.'
            : levelState.mode === 'letters'
              ? 'Tap your letter level.'
              : 'Pick one of the three ways. There are no wrong answers — your queue master confirms it.',
      });
      return false;
    }
    return true;
  }

  async function nextStep() {
    if (!(await stepReady())) return;
    if (ob.index >= OB_STEPS.length - 1) {
      document.getElementById('setup-form')?.requestSubmit();
      return;
    }
    showStep(ob.index + 1, 1);
  }

  function prevStep() {
    if (ob.index > 0) return showStep(ob.index - 1, -1);
    if (ob.editing) { showScreen('screen-main'); switchTab('profile'); }
  }

  function updateAvatarPreview() {
    const av = document.getElementById('ob-avatar');
    if (!av) return;
    const name = (document.getElementById('setup-name')?.value || '').trim();
    const initials = name.split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0].toUpperCase()).join('');
    if (initials) { av.textContent = initials; av.classList.add('has-name'); }
    else { av.innerHTML = ic('user'); av.classList.remove('has-name'); }
  }

  function bindSetupForm() {
    const weightToggle = document.getElementById('weight-toggle');
    const weightRow = document.getElementById('weight-row');
    if (weightToggle && weightRow) {
      weightToggle.addEventListener('change', () => {
        weightRow.style.display = weightToggle.checked ? 'block' : 'none';
      });
    }

    const form = document.getElementById('setup-form');
    const setupScreen = document.getElementById('screen-setup');

    // Navigation
    document.getElementById('ob-back')?.addEventListener('click', prevStep);
    document.getElementById('ob-save')?.addEventListener('click', async () => {
      if (!document.getElementById('setup-name').value.trim()) { showStep(0, -1); return stepReady(); }
      form?.requestSubmit();
    });
    document.getElementById('setup-name')?.addEventListener('input', updateAvatarPreview);

    setupScreen?.addEventListener('click', e => {
      const t = e.target.closest('button');
      if (!t || !setupScreen.contains(t)) return;
      if (t.hasAttribute('data-ob-next')) { nextStep(); return; }
      if (t.dataset.obSkip) {
        const input = document.getElementById(t.dataset.obSkip);
        if (input) input.value = '';
        if (t.dataset.obSkip === 'setup-game-types') {
          const pr = document.getElementById('setup-game-priority');
          if (pr) pr.value = '';
        }
        syncChoices();
        syncGamePriorityRow();
        showStep(ob.index + 1, 1);
        return;
      }
      if (t.dataset.field) {
        const input = document.getElementById(t.dataset.field);
        if (input) input.value = t.dataset.value;
        syncChoices();
        if (t.dataset.field === 'setup-game-types') syncGamePriorityRow();
        if (t.hasAttribute('data-advance')) {
          clearTimeout(ob.timer);
          ob.timer = setTimeout(() => showStep(ob.index + 1, 1), 380);
        }
      }
    });

    document.getElementById('level-group')?.addEventListener('click', e => {
      const t = e.target.closest('button');
      if (!t) return;
      const s = levelState;
      if (t.dataset.mode) {
        s.mode = t.dataset.mode;
        if (s.mode === 'quiz' && !s.quizAccepted && !s.quizShown) s.quizIndex = 0;
        renderLevelChooser();
        return;
      }
      if (t.dataset.cat) { s.category = t.dataset.cat; renderLevelCategories(); return; }
      if (t.dataset.q != null && t.dataset.a != null) {
        const qi = Number(t.dataset.q);
        s.quiz[qi] = Number(t.dataset.a);
        renderLevelQuiz();
        clearTimeout(ob.timer);
        ob.timer = setTimeout(() => {
          const unanswered = Levels.QUIZ.findIndex((_, k) => !Number.isInteger(s.quiz[k]));
          if (qi < Levels.QUIZ.length - 1) s.quizIndex = qi + 1;
          else if (unanswered >= 0) s.quizIndex = unanswered;
          else s.quizShown = true;
          renderLevelQuiz();
        }, 320);
        return;
      }
      const act = t.dataset.quizAction;
      if (!act) return;
      if (act === 'prev') s.quizIndex = Math.max(0, (s.quizIndex || 0) - 1);
      if (act === 'back') { s.quizShown = false; s.quizIndex = 0; }
      if (act === 'accept') s.quizAccepted = Levels.fromQuiz(s.quiz);
      if (act === 'redo') { s.quizAccepted = null; s.quizShown = false; s.quizIndex = 0; s.quiz = []; }
      renderLevelQuiz();
      if (act === 'accept') { clearTimeout(ob.timer); ob.timer = setTimeout(() => showStep(ob.index + 1, 1), 500); }
    });
    renderLevelChooser();

    // Enter (or the phone's "next" key) moves on instead of submitting early
    form?.addEventListener('keydown', e => {
      if (e.key === 'Enter' && e.target.tagName === 'INPUT' && ob.index < OB_STEPS.length - 1) {
        e.preventDefault();
        nextStep();
      }
    });

    form?.addEventListener('submit', async e => {
      e.preventDefault();
      // Saving from the top bar while editing skips the remaining pages
      if (!document.getElementById('setup-name').value.trim()) { showStep(0, -1); return; }
      const weightInput = document.getElementById('setup-weight');
      const weightKg = weightInput?.value ? parseFloat(weightInput.value) : null;
      const displayName = document.getElementById('setup-name').value.trim();
      if (!displayName) return Dialog.alert({ title: 'Name required', message: 'Please enter your name so the queue master knows who you are.' });

      // Once approved, the level is the queue master's
      const qmLevel = linkedId ? (playerData?.skill_level || profile?.skillLevel) : null;
      const level = qmLevel
        ? { level: qmLevel, source: profile?.levelSource || 'letters' }
        : chosenLevel();
      if (!level?.level) {
        showStep(OB_STEPS.indexOf('level'), -1);
        return Dialog.alert({
          title: 'Your level',
          message: levelState.mode === 'quiz'
            ? 'Answer the questions and tap "Use this level" — or pick another way.'
            : levelState.mode === 'category'
              ? 'Tap the category that sounds most like you.'
              : 'Choose one of the three ways to set your level. There are no wrong answers — your queue master confirms it.',
        });
      }

      const submitBtn = e.target.querySelector('button[type="submit"]');
      const previous = profile ? { ...profile } : null;
      const next = {
        displayName,
        contact:     document.getElementById('setup-contact').value.trim(),
        playsAs:     document.getElementById('setup-plays-as').value, // 'M', 'F' or 'either'
        weightKg,
        skillLevel:  level.level,
        levelSource: level.source,
        playStyle:   document.getElementById('setup-play-style').value || null, // 'either' → no preference in the cloud
      };
      // Games: one type, all-rounder (null, with an optional priority) or not answered (no key)
      const games = document.getElementById('setup-game-types').value;
      if (games === 'mixed' || games === 'same') {
        next.gameTypes = [games];
        next.gamePriority = null;
      } else if (games === 'both') {
        next.gameTypes = null;
        next.gamePriority = document.getElementById('setup-game-priority').value || null;
      }
      // New account chosen on the welcome screen: create it with this profile
      if (pendingAccount && !linkedId) {
        if (submitBtn) submitBtn.disabled = true;
        const res = await PlayerCloud.createAccount(pendingAccount.login, pendingAccount.password, deviceId,
          PlayerAccount.forCloud(next, clubs));
        if (submitBtn) submitBtn.disabled = false;
        if (res.error) {
          if (!['PGRST202', '42883'].includes(res.error.code)) {
            showAccountScreen('create', res.error.message || "Couldn't create your account. Check your connection and try again.");
            return;
          }
          // Database without accounts: carry on without one
        } else {
          localStorage.setItem(ACCOUNT_KEY, res.login);
          if (res.token) localStorage.setItem(ACCOUNT_TOKEN_KEY, res.token);
        }
        pendingAccount = null;
      }

      profile = next;

      localStorage.setItem('playerProfile', JSON.stringify(profile));
      updateProfileHeader();
      syncAccountProfile();

      // Editing the profile of an approved player: nothing to register, but a
      // changed doubles side or play preference goes to the queue master's player list
      if (linkedId) {
        await savePlayProfile(previous);
        showScreen('screen-main');
        switchTab('profile');
        return;
      }

      // No club yet: the club screen comes next (scan the QR or type the code)
      if (!club) return showClubScreen();

      if (PlayerCloud.ready()) {
        const { error } = await PlayerCloud.submitJoinRequest(deviceId, profile);
        if (error) {
          console.warn('Submit failed:', error);
          // Still continue offline — QM can add manually
        } else {
          pendingReqId = true;
          showPending();
          subscribeForApproval();
          return;
        }
      }

      // Offline fallback: go straight to main (unlinked)
      await loadAllData();
      bindNav();
      showScreen('screen-main');
      switchTab('queue');
    });
  }

  // ── Queue Tab ─────────────────────────────────────────────
  async function renderQueueTab() {
    const el = document.getElementById('tab-queue');
    if (!el || currentTab !== 'queue') return;

    // Check if player has a pending queue request (local flag first for instant feedback)
    let pendingQueueReq = hasPendingQueueRequest ? true : null;
    if (!pendingQueueReq && linkedId && PlayerCloud.ready()) {
      pendingQueueReq = await PlayerCloud.getMyQueueRequest(deviceId);
      if (pendingQueueReq) hasPendingQueueRequest = true;
    }

    const myPos = linkedId ? queueRows.findIndex(r => r.player_id === linkedId) : -1;
    const inQueue = myPos !== -1;
    const inMatch = linkedId ? activeMatches.some(m =>
      (m.team_a||[]).includes(linkedId) || (m.team_b||[]).includes(linkedId)) : false;

    // Estimate wait time
    const avgMatchMs = estimateAvgMatchMs();
    let waitMs = 0;
    if (inQueue && myPos > 0) {
      // How many courts available soon
      const courtsInUse = activeMatches.length;
      const matchesAhead = Math.ceil(myPos / 2); // doubles
      waitMs = matchesAhead * avgMatchMs;
    }
    const waitStr = waitMs > 0 ? fmtDuration(waitMs) : '—';

    // Upcoming match preview (who I might play with)
    let upcomingHtml = '';
    if (inQueue) {
      upcomingHtml = buildUpcomingPreview(myPos);
    }

    // Active courts
    const courtsHtml = activeMatches.map(m => {
      const teamA = teamHtml(m.team_a);
      const teamB = teamHtml(m.team_b);
      const elapsed = fmtDuration(Date.now() - new Date(m.started_at));
      const hasMe = linkedId && ((m.team_a||[]).includes(linkedId) || (m.team_b||[]).includes(linkedId));
      const courtLabel = m.court_id ? m.court_id.replace('court-', 'Court ') : 'Court';
      return `<div class="court-card ${hasMe ? 'my-court' : ''}">
        <div class="court-header">
          <span class="court-label status-ic">${ic('activity')} ${esc(courtLabel)}</span>
          <span class="court-time">${elapsed}</span>
        </div>
        <div class="court-teams">
          <span>${teamA}</span>
          <span class="vs-sep">vs</span>
          <span>${teamB}</span>
        </div>
        ${hasMe ? '<div class="my-court-badge">You are playing!</div>' : ''}
      </div>`;
    }).join('') || '<div class="empty-note">No active matches right now.</div>';

    // Queue list — smart compact display
    const total = queueRows.length;
    let queueHtml = '';
    if (total === 0) {
      queueHtml = '<div class="empty-note">Queue is empty.</div>';
    } else {
      // Build the set of indices to show
      const SHOW_MAX = 5;
      let indices = [];
      if (total <= SHOW_MAX + 2) {
        indices = queueRows.map((_, i) => i);
      } else if (myPos === -1) {
        // Not in queue: show first SHOW_MAX
        indices = queueRows.slice(0, SHOW_MAX).map((_, i) => i);
      } else if (myPos < SHOW_MAX) {
        // Near the top: show first SHOW_MAX
        indices = queueRows.slice(0, SHOW_MAX).map((_, i) => i);
      } else {
        // Far from top: show first 2, then gap, then player neighborhood
        indices = [0, 1, -1, myPos - 1, myPos, myPos + 1].filter(i => i >= 0 && i < total);
        // dedupe preserving order
        indices = [...new Set(indices)];
      }

      let prev = -1;
      for (const i of indices) {
        if (prev !== -1 && i > prev + 1) {
          queueHtml += `<div class="queue-ellipsis">· · ·</div>`;
        }
        const r = queueRows[i];
        const isMe = r.player_id === linkedId;
        const p = allPlayers.find(x => x.id === r.player_id);
        const wait = fmtDuration(Date.now() - new Date(r.queued_at));
        queueHtml += `<div class="queue-row ${isMe ? 'queue-row-me' : ''}">
          <span class="q-pos">${i + 1}</span>
          <span class="q-name">${esc(p?.name || '?')}${memberStar(r.player_id)}${isMe ? ' <span class="you-badge">YOU</span>' : ''}</span>
          <span class="q-level">${esc(p?.skill_level || '?')}</span>
          <span class="q-wait">${wait}</span>
        </div>`;
        prev = i;
      }
      // Trailing ellipsis if there are more rows after the last shown
      if (prev < total - 1) {
        queueHtml += `<div class="queue-ellipsis">· · · +${total - prev - 1} more</div>`;
      }
    }

    // Shuttle balance
    const balance = playerData?.balance ?? 0;
    const balanceHtml = linkedId ? `
      <div class="shuttle-balance ${balance > 0 ? 'balance-owed' : 'balance-clear'}">
        <span class="balance-icon">${balance > 0 ? ic('wallet') : ic('circle-check')}</span>
        <span class="balance-label">Shuttle Balance</span>
        <span class="balance-amount">${balance > 0 ? `${Money.format(balance, currency)} owed` : 'All clear'}</span>
      </div>` : '';

    // Pending invites (others invited me)
    const inviteBannersHtml = pendingInvites.map(inv => {
      const req = inv.match_requests;
      if (!req) return '';
      const requester = allPlayers.find(p => p.id === req.requester_id);
      const tA = (req.team_a || []).map(id => allPlayers.find(p => p.id === id)?.name || '?').join(' & ');
      const tB = (req.team_b || []).map(id => allPlayers.find(p => p.id === id)?.name || '?').join(' & ');
      return `<div class="invite-banner">
        <div class="invite-banner-title">${ic('target')} Set request from <strong>${esc(requester?.name || '?')}</strong></div>
        <div class="invite-banner-teams">${esc(tA)} <span style="opacity:.6">vs</span> ${esc(tB)}</div>
        <div class="invite-banner-actions">
          <button class="btn-invite-accept" onclick="PlayerApp.respondToInvite('${uid(inv.id)}', true)">${ic('check')} Accept</button>
          <button class="btn-invite-decline" onclick="PlayerApp.respondToInvite('${uid(inv.id)}', false)">${ic('x')} Decline</button>
        </div>
      </div>`;
    }).join('');

    // My outgoing match request status
    let myReqHtml = '';
    if (myMatchRequest && ['pending_accepts', 'ready'].includes(myMatchRequest.status)) {
      const invites = myMatchRequest.match_request_invites || [];
      const allAccepted = invites.length && invites.every(i => i.status === 'accepted');
      const declined = invites.filter(i => i.status === 'declined');
      const acceptedCount = invites.filter(i => i.status === 'accepted').length;
      const tA = (myMatchRequest.team_a || []).map(id => allPlayers.find(p => p.id === id)?.name || '?').join(' & ');
      const tB = (myMatchRequest.team_b || []).map(id => allPlayers.find(p => p.id === id)?.name || '?').join(' & ');
      myReqHtml = `<div class="my-set-request">
        <div class="set-req-title">${ic('target')} Your set request</div>
        <div class="set-req-teams"><strong>${esc(tA)}</strong> <span class="vs-sep">vs</span> <strong>${esc(tB)}</strong></div>
        <div class="set-req-status">${
          declined.length ? `${ic('circle-x')} Declined — one player declined` :
          allAccepted ? `${ic('circle-check')} All accepted — waiting for queue master` :
          `${ic('hourglass')} Waiting for accepts (${acceptedCount}/${invites.length})`
        }</div>
        <button class="btn-cancel-req" onclick="PlayerApp.cancelMyMatchRequest()">Cancel Request</button>
      </div>`;
    }

    // Members-only session in progress: walk-ins can't ask to join from the app
    const membersOnlyBlocked = !!openSession?.members_only && isWalkIn();
    const joinButtonsHtml = membersOnlyBlocked
      ? `<div class="members-only-notice">
          <div class="members-only-title">${ic('star')} ${esc(openSession.name || 'This session')} is for members only</div>
          <div class="members-only-text">Joining the queue from the app is for members during this session. The queue master can still add you.</div>
          <div class="action-btn-row">
            <button class="btn-action btn-join" disabled>${ic('hand')} Join queue</button>
            <button class="btn-action btn-set" onclick="PlayerApp.openSetRequestModal()">${ic('target')} Request a set${isWalkIn() ? ` ${lockTag()}` : ''}</button>
          </div>
          <button class="btn-member-cta" onclick="PlayerApp.openOffer()">${ic('star')} See membership</button>
        </div>`
      : `<div class="action-btn-row">
          <button class="btn-action btn-join" onclick="PlayerApp.requestJoinQueue()">${ic('hand')} Join queue</button>
          <button class="btn-action btn-set" onclick="PlayerApp.openSetRequestModal()">${ic('target')} Request a set${isWalkIn() ? ` ${lockTag()}` : ''}</button>
        </div>`;

    // A session is on and I'm not in it yet (QR scan or opening the app): one tap to join
    const sessionOnHtml = linkedId && openSession && !inQueue && !inMatch && !pendingQueueReq && !myMatchRequest && !membersOnlyBlocked
      ? `<div class="session-on-card">
          <div class="session-on-title">${ic('shuttle')} ${esc(openSession.name || 'Open play')} is on</div>
          <div class="session-on-text">${openedByQr ? 'Welcome! ' : ''}Ask the queue master to put you in the queue.</div>
          <button class="btn-action btn-join" onclick="PlayerApp.requestJoinQueue()">${ic('hand')} Join the queue</button>
        </div>`
      : '';

    el.innerHTML = `
      <div class="tab-scroll">
        ${inviteBannersHtml}
        ${myReqHtml}
        ${sessionOnHtml}
        ${buildAccountBanner() || buildMemberBanner()}
        ${inMatch ? `
          <div class="status-banner playing">
            ${ic('activity')} You are currently playing!
          </div>` : inQueue ? `
          <div class="status-banner in-queue">
            <div class="queue-position-big">#${myPos + 1}</div>
            <div class="queue-status-label">Your position in queue</div>
            <div class="queue-wait-est">${ic('timer')} Est. wait: <strong>~${waitStr}</strong></div>
          </div>` : `
          <div class="status-banner idle">
            Not in queue
          </div>`}

        ${upcomingHtml}

        <div class="section-block">
          <h4>Active Courts</h4>
          ${courtsHtml}
        </div>

        <div class="section-block">
          <h4>Queue <span class="queue-total-badge">${total} waiting</span></h4>
          ${queueHtml}
        </div>

        ${balanceHtml}

        <div class="action-row">
          ${pendingQueueReq
            ? `<div class="pending-queue-notice">${ic('hourglass')} Queue request sent — waiting for queue master…</div>`
            : !inQueue && !inMatch && !myMatchRequest
              ? joinButtonsHtml
              : inQueue
                ? `<button class="btn-action btn-leave" onclick="PlayerApp.requestLeaveQueue()">${ic('log-out')} Request to leave queue</button>`
                : ''}
        </div>

        ${buildUpcomingSessions()}
      </div>`;
  }

  /** "Today" / "Tomorrow" / "Sat, Dec 20" for a coming date. */
  function fmtComingDay(ts) {
    const d = new Date(ts);
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const day = new Date(d); day.setHours(0, 0, 0, 0);
    const diff = Math.round((day - today) / 86400000);
    if (diff === 0) return 'Today';
    if (diff === 1) return 'Tomorrow';
    return d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
  }

  /** Sessions the owner planned for the next two weeks. */
  function buildUpcomingSessions() {
    if (!upcomingSessions?.length) return '';
    const walkIn = isWalkIn();
    const rows = upcomingSessions.map(s => {
      const time = fmtTime(s.starts_at) + (s.ends_at ? `–${fmtTime(s.ends_at)}` : '');
      const fee = Number(s.entrance_fee) || 0;
      const memberFee = s.member_entrance_fee != null ? Number(s.member_entrance_fee) : null;
      const price = (fee > 0 ? `Entrance ${Money.format(fee, currency)}` : 'Free entrance')
        + (memberFee != null && memberFee !== fee ? ` · Members ${Money.format(memberFee, currency)}` : '');
      const kindLabel = SESSION_KIND_LABEL[s.kind] || SESSION_KIND_LABEL.other;
      const showKind = !(s.members_only && s.kind === 'members');
      return `<div class="session-row">
        <div class="session-when">
          <div class="session-day">${esc(fmtComingDay(s.starts_at))}</div>
          <div class="session-time">${esc(time)}</div>
        </div>
        <div class="session-info">
          <div class="session-title">${esc(s.title)}</div>
          <div class="session-tags">
            ${showKind ? `<span class="session-kind">${esc(kindLabel)}</span>` : ''}
            ${s.members_only ? `<span class="session-members">${ic('star')} Members only</span>` : ''}
          </div>
          <div class="session-price">${esc(price)}</div>
          ${s.members_only && walkIn
            ? '<button class="session-members-link" onclick="PlayerApp.openOffer()">Members only — become a member to join</button>'
            : rsvpHtml(s)}
        </div>
      </div>`;
    }).join('');
    return `<div class="section-block">
      <h4>${ic('calendar')} Upcoming sessions</h4>
      ${rows}
    </div>`;
  }

  function estimateAvgMatchMs() {
    if (myMatches.length >= 3) {
      const durations = myMatches.filter(m => m._duration > 0).map(m => m._duration);
      if (durations.length) return durations.reduce((a,b) => a+b,0) / durations.length;
    }
    return 25 * 60 * 1000; // default 25 min
  }

  function buildUpcomingPreview(myPos) {
    // Simple: look at who is just ahead in queue + guess partners
    if (myPos < 0 || queueRows.length < 4) return '';
    const upcoming = queueRows.slice(0, Math.min(myPos + 4, queueRows.length))
      .map(r => allPlayers.find(x => x.id === r.player_id)?.name || '?');
    return `<div class="upcoming-preview">
      <div class="upcoming-label">${ic('sparkles')} Upcoming match</div>
      <div class="upcoming-players">Based on queue position, you may play with: <strong>${esc(upcoming.join(', '))}</strong></div>
      <div class="upcoming-note">Actual match decided by queue master</div>
    </div>`;
  }

  // ── Set Request Modal ─────────────────────────────────────
  // state for the modal
  let _setReq = { step: 1, partner: null, opp1: null, opp2: null };

  function openSetRequestModal() {
    if (!linkedId) return toast('Account not linked yet.');
    if (isWalkIn()) return openOffer(); // members' perk
    if (!PlayerCloud.ready()) return toast('No connection. Try again.');
    _setReq = { step: 1, partner: null, opp1: null, opp2: null };
    renderSetModal();
  }

  function renderSetModal() {
    let existing = document.getElementById('set-request-modal');
    if (!existing) {
      existing = document.createElement('div');
      existing.id = 'set-request-modal';
      existing.className = 'set-modal-overlay';
      document.body.appendChild(existing);
    }
    // available players = everyone except me
    const available = allPlayers.filter(p => p.id !== linkedId && !myExclusions.includes(p.id));
    const step = _setReq.step;
    const chosen = [_setReq.partner, _setReq.opp1, _setReq.opp2].filter(Boolean);

    const playerItem = (p, role) => {
      const sel = (role === 'partner' && _setReq.partner === p.id) ||
                  (role === 'opp1' && _setReq.opp1 === p.id) ||
                  (role === 'opp2' && _setReq.opp2 === p.id);
      const disabled = chosen.includes(p.id) && !sel;
      return `<div class="set-player-item ${sel ? 'selected' : ''} ${disabled ? 'disabled' : ''}"
        onclick="PlayerApp._setPickPlayer('${uid(p.id)}','${role}')">
        <span class="set-player-avatar">${esc(p.name.charAt(0).toUpperCase())}</span>
        <span class="set-player-name">${esc(p.name)}${memberStar(p.id)}</span>
        <span class="set-player-level">${esc(p.skill_level || '?')}</span>
        ${sel ? `<span class="set-player-check">${ic('check')}</span>` : ''}
      </div>`;
    };

    let content = '';
    if (step === 1) {
      content = `
        <div class="set-modal-step-label">Step 1 of 3 — Pick your partner (Team A)</div>
        <div class="set-player-list">${available.map(p => playerItem(p, 'partner')).join('') || '<div class="empty-note">No other players available.</div>'}</div>
        <div class="set-modal-actions">
          <button class="btn-modal-cancel" onclick="PlayerApp.closeSetModal()">Cancel</button>
          <button class="btn-modal-next" onclick="PlayerApp._setNextStep()" ${_setReq.partner ? '' : 'disabled'}>Next →</button>
        </div>`;
    } else if (step === 2) {
      content = `
        <div class="set-modal-step-label">Step 2 of 3 — Pick 1st opponent (Team B)</div>
        <div class="set-player-list">${available.filter(p => p.id !== _setReq.partner).map(p => playerItem(p, 'opp1')).join('')}</div>
        <div class="set-modal-actions">
          <button class="btn-modal-cancel" onclick="PlayerApp._setBackStep()">← Back</button>
          <button class="btn-modal-next" onclick="PlayerApp._setNextStep()" ${_setReq.opp1 ? '' : 'disabled'}>Next →</button>
        </div>`;
    } else if (step === 3) {
      content = `
        <div class="set-modal-step-label">Step 3 of 3 — Pick 2nd opponent (Team B)</div>
        <div class="set-player-list">${available.filter(p => p.id !== _setReq.partner && p.id !== _setReq.opp1).map(p => playerItem(p, 'opp2')).join('')}</div>
        <div class="set-modal-actions">
          <button class="btn-modal-cancel" onclick="PlayerApp._setBackStep()">← Back</button>
          <button class="btn-modal-next" onclick="PlayerApp._setNextStep()" ${_setReq.opp2 ? '' : 'disabled'}>Review →</button>
        </div>`;
    } else if (step === 4) {
      const teamA = [linkedId, _setReq.partner];
      const teamB = [_setReq.opp1, _setReq.opp2];
      const name = id => allPlayers.find(p => p.id === id)?.name || '?';
      const tAStr = teamA.map(name).join(' & ');
      const tBStr = teamB.map(name).join(' & ');
      // Quick fairness check
      let flags = null;
      try {
        flags = FairnessEngine.analyze({
          teamA, teamB, allPlayers,
          recentMatches: recentFinished, // finished games — the rest check ignores active ones
          queue: queueRows,
          exclusions: { [linkedId]: myExclusions },
        });
      } catch(e) {}
      const flagsHtml = flags ? FairnessEngine.renderFlags(flags) : '';
      content = `
        <div class="set-modal-step-label">Review & Submit</div>
        <div class="set-review-teams">
          <div class="set-review-team"><div class="set-review-team-label">Team A</div><div class="set-review-team-names">${esc(tAStr)}</div></div>
          <div class="set-review-vs">vs</div>
          <div class="set-review-team"><div class="set-review-team-label">Team B</div><div class="set-review-team-names">${esc(tBStr)}</div></div>
        </div>
        <div class="set-fairness-preview">${flagsHtml}</div>
        <div class="set-modal-actions">
          <button class="btn-modal-cancel" onclick="PlayerApp._setBackStep()">← Back</button>
          <button class="btn-modal-submit" onclick="PlayerApp._submitSetRequest()">${ic('send')} Send invites</button>
        </div>`;
    }

    existing.innerHTML = `
      <div class="set-modal">
        <div class="set-modal-header">${ic('target')} Request a set</div>
        ${content}
      </div>`;
  }

  function closeSetModal() {
    document.getElementById('set-request-modal')?.remove();
  }

  function _setPickPlayer(playerId, role) {
    if (role === 'partner') _setReq.partner = _setReq.partner === playerId ? null : playerId;
    else if (role === 'opp1') _setReq.opp1 = _setReq.opp1 === playerId ? null : playerId;
    else if (role === 'opp2') _setReq.opp2 = _setReq.opp2 === playerId ? null : playerId;
    renderSetModal();
  }

  function _setNextStep() { _setReq.step++; renderSetModal(); }
  function _setBackStep() { _setReq.step--; renderSetModal(); }

  async function _submitSetRequest() {
    const teamA = [linkedId, _setReq.partner];
    const teamB = [_setReq.opp1, _setReq.opp2];
    const inviteeIds = [_setReq.partner, _setReq.opp1, _setReq.opp2].filter(Boolean);
    const btn = document.querySelector('.btn-modal-submit');
    if (btn) { btn.disabled = true; btn.textContent = 'Sending…'; }
    // Get device IDs for invitees
    const deviceMap = await PlayerCloud.getPlayerDevices(inviteeIds);
    const { data, error } = await PlayerCloud.createMatchRequest(linkedId, deviceId, teamA, teamB, deviceMap);
    if (error) {
      toast('Failed to send invites: ' + (error.message || JSON.stringify(error)));
      if (btn) { btn.disabled = false; btn.innerHTML = `${ic('send')} Send invites`; }
      return;
    }
    myMatchRequest = data;
    // Subscribe to updates
    matchReqSub?.unsubscribe?.();
    matchReqSub = PlayerCloud.subscribeMatchRequest(data.id, payload => {
      myMatchRequest = payload.new;
      renderQueueTab();
    });
    closeSetModal();
    toast('Invites sent! Waiting for players to accept.');
    renderQueueTab();
  }

  // ── Invite response ───────────────────────────────────────
  async function respondToInvite(inviteId, accept) {
    if (!inviteId) return;
    const { error } = await PlayerCloud.respondToInvite(inviteId, accept, deviceId);
    if (error) { toast('Error: ' + (error.message || 'Try again')); return; }
    pendingInvites = pendingInvites.filter(i => i.id !== inviteId);
    toast(accept ? 'Accepted! Waiting for queue master.' : 'Declined.');
    renderQueueTab();
  }

  async function cancelMyMatchRequest() {
    if (!myMatchRequest) return;
    const { error } = await PlayerCloud.cancelMatchRequest(myMatchRequest.id, deviceId);
    if (error) { toast('Could not cancel: ' + (error.message || 'try again')); return; }
    myMatchRequest = null;
    matchReqSub?.unsubscribe?.();
    toast('Set request cancelled.');
    renderQueueTab();
  }

  function requestJoinQueue() {
    if (!PlayerCloud.ready()) {
      Dialog.alert({ title: 'No connection', message: 'You need an internet connection. Ask the queue master to add you manually.' });
      return;
    }
    if (!linkedId) {
      Dialog.alert({ title: 'Not approved yet', message: 'Your account is not linked yet. Wait for the queue master to approve your registration first.' });
      return;
    }
    if (openSession?.members_only && isWalkIn()) {
      Dialog.alert({
        title: 'Members-only session',
        message: 'Joining the queue from the app is for members during this session. Ask the queue master — they can still add you.',
      });
      return;
    }
    const alreadyInQueue = queueRows.some(r => r.player_id === linkedId);
    if (alreadyInQueue) {
      Dialog.alert({ title: "You're already in the queue", message: 'Hang tight — the queue master will call you to a court.' });
      return;
    }

    // Instant feedback — replace button immediately
    const btn = document.querySelector('.btn-join');
    if (btn) {
      btn.disabled = true;
      btn.innerHTML = `${ic('hourglass')} Sending request…`;
      btn.style.opacity = '0.7';
    }

    const p = playerData;
    PlayerCloud.submitQueueRequest(deviceId, linkedId, profile.displayName, p?.skill_level || profile.skillLevel)
      .then(async ({ error }) => {
        if (error) {
          hasPendingQueueRequest = false;
          if (error.code === '42501' && await recoverLostLink()) return;
          Dialog.alert({ title: "Couldn't send request", message: error.message || 'Please try again.' });
          renderQueueTab(); // restore button
          return;
        }
        hasPendingQueueRequest = true;
        // Replace button with pending notice immediately — no need to wait for DB re-query
        const actionRow = document.querySelector('.action-row');
        if (actionRow) {
          actionRow.innerHTML = `<div class="pending-queue-notice">${ic('hourglass')} Queue request sent — waiting for queue master…</div>`;
        }
        document.querySelector('.session-on-card')?.remove();
        toast('Request sent! Waiting for queue master.');
      });
  }

  function toast(msg) {
    // Simple in-app toast
    let el = document.getElementById('player-toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'player-toast';
      el.style.cssText = 'position:fixed;bottom:90px;left:50%;transform:translateX(-50%);background:#1a1a2e;border:1px solid rgba(78,205,196,.4);color:#e8eaf6;padding:10px 18px;border-radius:20px;font-size:.85rem;font-weight:600;z-index:999;pointer-events:none;transition:opacity .3s';
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.style.opacity = '1';
    clearTimeout(el._t);
    el._t = setTimeout(() => { el.style.opacity = '0'; }, 3000);
  }

  async function requestLeaveQueue() {
    if (!linkedId) return;
    if (!PlayerCloud.ready()) {
      Dialog.alert({ title: 'No connection', message: 'Ask the queue master to remove you manually.' });
      return;
    }
    if (!(await Dialog.confirm({
      title: 'Leave the queue?',
      message: 'The queue master will be asked to take you out of the queue.',
      confirmText: 'Request to leave',
      cancelText: 'Stay',
    }))) return;
    const { error } = await PlayerCloud.submitLeaveRequest(deviceId, linkedId, profile.displayName);
    if (error) {
      if (error.code === '42501' && await recoverLostLink()) return;
      Dialog.alert({ title: "Couldn't send request", message: error.message || 'Please try again.' });
      return;
    }
    toast('Leave request sent to queue master.');
    // Show pending leave state in action row
    const actionRow = document.querySelector('.action-row');
    if (actionRow) {
      actionRow.innerHTML = `<div class="pending-queue-notice" style="border-color:rgba(253,121,168,.3);background:rgba(253,121,168,.08);color:#fd79a8">${ic('log-out')} Leave request sent — waiting for queue master…</div>`;
    }
  }

  // ── Stats Tab ─────────────────────────────────────────────
  function renderStatsTab() {
    const el = document.getElementById('tab-stats');
    if (!el || currentTab !== 'stats') return;

    if (!playerData && !profile) { el.innerHTML = '<div class="empty-note">Profile not set up yet.</div>'; return; }

    const p = playerData;
    const totalMatches  = p?.matches_played || 0;
    const totalWins     = p?.wins || 0;
    const totalLosses   = p?.losses || 0;
    const winRate       = totalMatches > 0 ? Math.round((totalWins / totalMatches) * 100) : 0;
    const rating        = p?.rating || 1200;
    const streak        = p?.streak || 0;
    const streakStr     = streak > 0 ? `${ic('flame')} ${streak}W streak` : streak < 0 ? `${ic('snowflake')} ${Math.abs(streak)}L streak` : '—';

    // Today's stats
    const todayStart = new Date(); todayStart.setHours(0,0,0,0);
    const todayMatches = myMatches.filter(m => new Date(m.ended_at||m.started_at) >= todayStart);
    const todayWins = todayMatches.filter(m => m._won).length;
    const todayMins = Math.round(todayMatches.reduce((s,m) => s + (m._duration||0), 0) / 60000);
    const todayCal  = todayMatches.reduce((s,m) => s + (m._cal||0), 0);

    // All time totals
    const totalMins = Math.round(myMatches.reduce((s,m) => s + (m._duration||0), 0) / 60000);
    const totalHours = (totalMins / 60).toFixed(1);
    const totalCal  = myMatches.reduce((s,m) => s + (m._cal||0), 0);

    // ELO trend spark
    const sparkHtml = buildEloSpark();

    // Best partner / toughest opp
    const bestPartner = PlayerTips.getBestPartner(linkedId, myMatches, allPlayers);
    const toughOpp    = PlayerTips.getToughestOpponent(linkedId, myMatches, allPlayers);
    const peakHour    = PlayerTips.getPeakHour(linkedId, myMatches);

    const calNote = profile?.weightKg ? '' : '<span class="cal-note">*estimated (no weight entered)</span>';
    const walkIn = isWalkIn();

    el.innerHTML = `
      <div class="tab-scroll">
        <div class="stats-hero">
          <div class="stats-hero-rating">${rating}</div>
          <div class="stats-hero-level">${esc(p?.skill_level || profile?.skillLevel || '?')}</div>
          <div class="stats-hero-streak">${streakStr}</div>
          ${sparkHtml}
        </div>

        <div class="stats-grid-2">
          <div class="stats-block">
            <div class="stats-block-title">Today</div>
            <div class="stat-row"><span>Games</span><strong>${todayMatches.length}</strong></div>
            <div class="stat-row"><span>W / L</span><strong>${todayWins} / ${todayMatches.length - todayWins}</strong></div>
            <div class="stat-row"><span>Time</span><strong>${todayMins} min</strong></div>
            <div class="stat-row"><span>Calories</span>${walkIn ? lockedValue() : `<strong>~${todayCal} kcal</strong>${calNote}`}</div>
          </div>
          <div class="stats-block">
            <div class="stats-block-title">All Time</div>
            <div class="stat-row"><span>Games</span><strong>${totalMatches}</strong></div>
            <div class="stat-row"><span>Win rate</span><strong>${winRate}%</strong></div>
            <div class="stat-row"><span>Time</span><strong>${totalHours}h</strong></div>
            <div class="stat-row"><span>Calories</span>${walkIn ? lockedValue() : `<strong>~${Math.round(totalCal/1000)}k kcal*</strong>`}</div>
          </div>
        </div>

        ${walkIn ? `<div class="section-block">
          <h4>${ic('sparkles')} Insights</h4>
          ${lockedCard('users', 'Best partner, toughest opponent, peak hours', 'See who you play best with and when you play best.')}
        </div>` : `<div class="section-block">
          <h4>${ic('sparkles')} Insights</h4>
          ${bestPartner ? `<div class="insight-row">${ic('users')} Best partner: <strong>${esc(bestPartner.name)}</strong> (${bestPartner.wins}W/${bestPartner.games - bestPartner.wins}L together)</div>` : ''}
          ${toughOpp    ? `<div class="insight-row">${ic('swords')} Toughest opp: <strong>${esc(toughOpp.name)}</strong> (${toughOpp.wins}W/${toughOpp.losses}L vs them)</div>` : ''}
          ${peakHour    ? `<div class="insight-row">${ic('alarm-clock')} Peak hours: <strong>${peakHour}</strong></div>` : ''}
          ${!bestPartner && !toughOpp && !peakHour ? '<div class="empty-note">Play more games to unlock insights!</div>' : ''}
        </div>`}

        ${buildMemberStats()}
      </div>`;
  }

  // ── Member perks: detailed play history ───────────────────
  const WALKIN_HISTORY = 3; // games a walk-in sees in History

  // ── Member locks ─────────────────────────────────────────
  // Walk-ins (approved, membership known, not a member) see these as locked
  // previews that open the club's membership offer.
  const lockTag = () => `<span class="lock-tag">${ic('lock')} Members</span>`;
  const lockedValue = () => `<button type="button" class="locked-val" onclick="PlayerApp.openOffer()">${lockTag()}</button>`;
  function lockedCard(icon, title, text) {
    return `<button type="button" class="locked-card" onclick="PlayerApp.openOffer()">
      <span class="locked-card-ic">${ic(icon)}</span>
      <span class="locked-card-body"><strong>${esc(title)}</strong><small>${esc(text)}</small></span>
      ${lockTag()}
    </button>`;
  }

  function perksTeaser(lines) {
    return `<div class="section-block perk-teaser">
      <h4>${ic('star')} Members see more</h4>
      <ul class="perk-list">${lines.map(([icon, text]) => `<li>${ic(icon)} ${esc(text)}</li>`).join('')}</ul>
      <button class="btn-member-cta" onclick="PlayerApp.openOffer()">${ic('star')} See membership</button>
    </div>`;
  }

  const winLoss = s => `${s.wins}W / ${s.losses}L`;
  function personTable(rows) {
    return `<div class="perk-table">
      <div class="perk-tr perk-th"><span>Player</span><span>Games</span><span>W / L</span><span>Win %</span></div>
      ${rows.map(r => `<div class="perk-tr">
        <span class="perk-name">${nameHtml(r.id)}</span><span>${r.games}</span><span>${winLoss(r)}</span><span>${r.winPct}%</span>
      </div>`).join('')}
    </div>`;
  }

  function monthLabel(key) {
    const [y, m] = key.split('-').map(Number);
    return new Date(y, m - 1, 1).toLocaleDateString([], { month: 'long', year: 'numeric' });
  }

  /** Richer stats for members; a locked teaser for walk-ins; nothing if membership is unknown. */
  function buildMemberStats() {
    if (!linkedId) return '';
    if (!isMember()) {
      return isWalkIn() ? perksTeaser([
        ['users', 'Your win % with every partner, and your best partner'],
        ['swords', 'Who you face most, and your toughest opponent'],
        ['trending-up', 'Your rating trend over time'],
        ['calendar', 'Month by month: games, wins and calories'],
        ['map-pin', 'Every visit broken down'],
        ['history', 'Your full game history'],
      ]) : '';
    }
    if (!myMatches.length) {
      return `<div class="section-block"><h4>${ic('star')} Member stats</h4><div class="empty-note">Play a few games and your detailed stats show up here.</div></div>`;
    }
    const partners = PlayerStats.partnerStats(linkedId, myMatches);
    const opponents = PlayerStats.opponentStats(linkedId, myMatches);
    const best = PlayerStats.bestPartner(partners);
    const tough = PlayerStats.toughestOpponent(opponents);
    const months = PlayerStats.monthly(linkedId, myMatches);
    const days = PlayerStats.byDay(linkedId, myMatches).slice(0, 12);
    const trend = PlayerStats.ratingTrend(ratingHistory);

    const trendHtml = trend && trend.points >= 2 ? `<div class="section-block">
        <h4>${ic('trending-up')} Rating trend</h4>
        <div class="stat-row"><span>Then → now</span><strong>${trend.start} → ${trend.now} (${trend.change >= 0 ? '+' : ''}${trend.change})</strong></div>
        <div class="stat-row"><span>Peak</span><strong>${trend.peak}</strong></div>
        <div class="stat-row"><span>Lowest</span><strong>${trend.low}</strong></div>
        <div class="stat-row"><span>Rated games</span><strong>${trend.points}</strong></div>
      </div>` : '';

    return `
      <div class="member-section-label">${ic('star')} Member stats</div>
      ${trendHtml}
      <div class="section-block">
        <h4>${ic('users')} Partners</h4>
        ${best ? `<div class="insight-row">Best partner: <strong>${nameHtml(best.id)}</strong> — ${best.winPct}% over ${best.games} games</div>` : ''}
        ${partners.length ? personTable(partners.slice(0, 8)) : '<div class="empty-note">No doubles partners yet.</div>'}
      </div>
      <div class="section-block">
        <h4>${ic('swords')} Opponents</h4>
        ${tough ? `<div class="insight-row">Toughest: <strong>${nameHtml(tough.id)}</strong> — you win ${tough.winPct}% (${winLoss(tough)})</div>` : ''}
        ${opponents.length ? personTable(opponents.slice(0, 8)) : '<div class="empty-note">No opponents yet.</div>'}
      </div>
      <div class="section-block">
        <h4>${ic('calendar')} Month by month</h4>
        <div class="perk-table">
          <div class="perk-tr perk-th"><span>Month</span><span>Games</span><span>W / L</span><span>kcal</span></div>
          ${months.map(m => `<div class="perk-tr">
            <span>${esc(monthLabel(m.key))}</span><span>${m.games}</span><span>${winLoss(m)}</span><span>~${m.calories}</span>
          </div>`).join('')}
        </div>
      </div>
      <div class="section-block">
        <h4>${ic('map-pin')} Visits</h4>
        ${days.map(d => `<div class="visit-row">
          <div class="visit-head">
            <strong>${esc(fmtDay(d.key))}</strong>
            <span class="hist-meta">${d.games} games · ${winLoss(d)} · ${d.minutes} min · ~${d.calories} kcal</span>
          </div>
          ${d.partners.length ? `<div class="visit-partners">With ${d.partners.map(nameHtml).join(', ')}</div>` : ''}
        </div>`).join('')}
      </div>`;
  }

  function buildEloSpark() {
    if (ratingHistory.length < 2) return '';
    const ratings = ratingHistory.map(r => r.rating);
    const min = Math.min(...ratings) - 50;
    const max = Math.max(...ratings) + 50;
    const w = 200, h = 40;
    const pts = ratings.map((r, i) => {
      const x = (i / (ratings.length - 1)) * w;
      const y = h - ((r - min) / (max - min)) * h;
      return `${x},${y}`;
    }).join(' ');
    const latest = ratings[ratings.length - 1];
    const prev = ratings[ratings.length - 2];
    const arrow = latest > prev ? '↑' : latest < prev ? '↓' : '→';
    const color = latest > prev ? '#00b894' : latest < prev ? '#e17055' : '#74b9ff';
    return `<div class="elo-spark-wrap">
      <svg viewBox="0 0 ${w} ${h}" class="elo-spark">
        <polyline points="${pts}" fill="none" stroke="${color}" stroke-width="2"/>
      </svg>
      <div class="elo-delta" style="color:${color}">${arrow}${Math.abs(latest - prev)} pts</div>
    </div>`;
  }

  // ── History Tab ───────────────────────────────────────────
  function renderHistoryTab() {
    const el = document.getElementById('tab-history');
    if (!el || currentTab !== 'history') return;

    if (!linkedId) {
      el.innerHTML = '<div class="empty-note">Link your account to see match history.</div>';
      return;
    }
    if (!myMatches.length) {
      el.innerHTML = '<div class="empty-note">No matches recorded yet.</div>';
      return;
    }

    // Members: the full history (grouped by visit); walk-ins: the latest games
    const member = isMember();
    const walkIn = isWalkIn();
    const shown = member ? myMatches : myMatches.slice(0, walkIn ? WALKIN_HISTORY : 50);
    let lastDay = null;
    const rows = shown.map(m => {
      const teamA = teamHtml(m.team_a);
      const teamB = teamHtml(m.team_b);
      const result = m._won ? '<span class="result-w">W</span>' : m._lost ? '<span class="result-l">L</span>' : '<span class="result-d">—</span>';
      const score = (m.score_a != null && m.score_b != null) ? `${m.score_a}–${m.score_b}` : '?–?';
      const dur   = m._duration > 0 ? fmtDuration(m._duration) : '';
      const cal   = m._cal > 0 && !walkIn ? `~${m._cal} kcal` : '';
      const dateStr = fmtDate(m.ended_at || m.started_at);
      const timeStr = fmtTime(m.ended_at || m.started_at);
      const inA = (m.team_a||[]).includes(linkedId);
      const myTeam  = inA ? teamA : teamB;
      const oppTeam = inA ? teamB : teamA;
      const day = new Date(m.ended_at || m.started_at).toDateString();
      const dayHeader = member && day !== lastDay ? `<div class="hist-day">${esc(dateStr)}</div>` : '';
      lastDay = day;
      return `${dayHeader}<div class="history-card ${m._won ? 'won' : m._lost ? 'lost' : ''}">
        <div class="hist-header">
          ${result}
          <span class="hist-score">${score}</span>
          <span class="hist-meta">${esc(dateStr)} ${esc(timeStr)}</span>
          ${dur ? `<span class="hist-meta">${esc(dur)}</span>` : ''}
          ${cal ? `<span class="hist-meta status-ic">${ic('flame')}${esc(cal)}</span>` : ''}
        </div>
        <div class="hist-teams">
          <span class="hist-my-team">${myTeam}</span>
          <span class="hist-vs">vs</span>
          <span class="hist-opp-team">${oppTeam}</span>
        </div>
      </div>`;
    }).join('');

    const more = myMatches.length - shown.length;
    const teaser = walkIn && more > 0
      ? perksTeaser([['history', `All ${myMatches.length} of your games, grouped by visit`], ['flame', 'Calories for every game'], ['users', 'Partner and opponent stats'], ['calendar', 'Month-by-month summary']])
      : '';
    el.innerHTML = `<div class="tab-scroll">
      ${member ? `<div class="member-section-label">${ic('star')} Full history</div>` : ''}
      ${rows}
      ${teaser}
    </div>`;
  }

  // ── AI Coach (members; functions/api/coach.js) ─────────────
  let coachBusy = false;
  let coachError = '';
  const coachKey = () => `bqm-coach:${club?.id}`;
  function localMonday() {
    const d = new Date();
    d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  function savedRecap() {
    try {
      const r = JSON.parse(localStorage.getItem(coachKey()) || 'null');
      return r && r.weekStart === localMonday() ? r : null;
    } catch { return null; }
  }

  function coachHtml() {
    if (!linkedId || typeof AiClient === 'undefined') return '';
    if (isWalkIn()) {
      return `<div class="section-block">
        <h4>${ic('sparkles')} AI Coach</h4>
        ${lockedCard('sparkles', 'Your weekly recap', 'A personal summary of your week with a tip to try — written by AI from your games.')}
      </div>`;
    }
    if (!isMember()) return '';
    const recap = savedRecap();
    const body = coachBusy
      ? `<div class="coach-loading"><span class="coach-dots"><i></i><i></i><i></i></span> Your coach is looking at your games…</div>`
      : recap
        ? `<div class="coach-text">${AiClient.textToHtml(recap.text)}</div>`
        : `<p class="coach-intro">Get a short recap of your week — highlights, partners, and one thing to try next time.</p>`;
    return `<div class="section-block coach-card">
      <h4>${ic('sparkles')} AI Coach <span class="coach-tag">${ic('star')} Members</span></h4>
      ${body}
      ${coachError ? `<p class="coach-error">${esc(coachError)}</p>` : ''}
      ${coachBusy ? '' : `<button type="button" class="btn-coach" onclick="PlayerApp.loadCoach()">
        ${ic(recap ? 'rotate-ccw' : 'sparkles')} ${recap ? 'Update my recap' : 'Get my weekly recap'}</button>`}
      <p class="coach-note">Written by AI from your numbers — it can get things wrong.</p>
    </div>`;
  }

  async function loadCoach() {
    if (coachBusy || !club || !deviceId) return;
    coachBusy = true;
    coachError = '';
    renderInsightsTab();
    const res = await AiClient.coach(club.id, deviceId);
    coachBusy = false;
    if (res.error) coachError = res.error;
    else localStorage.setItem(coachKey(), JSON.stringify({ text: res.text, weekStart: localMonday(), at: res.generatedAt }));
    renderInsightsTab();
  }

  // ── Insights Tab ──────────────────────────────────────────
  function renderInsightsTab() {
    const el = document.getElementById('tab-insights');
    if (!el || currentTab !== 'insights') return;

    const tips = PlayerTips.generateTips(playerData, myMatches, myMatches);
    const badges = PlayerTips.getBadges(playerData || {}, myMatches);

    const walkIn = isWalkIn();
    const earnedCount = badges.filter(b => b.earned).length;
    const tipsHtml = walkIn
      ? lockedCard('lightbulb', tips.length ? `${tips.length} personal tip${tips.length === 1 ? '' : 's'} ready for you` : 'Personal coaching tips',
          'Advice based on your streaks, form and level — for members.')
      : tips.length
      ? tips.map(t => `<div class="tip-card ${t.type}">
          <div class="tip-icon">${ic(t.icon)}</div>
          <div><div class="tip-title">${esc(t.title)}</div><div class="tip-text">${esc(t.text)}</div></div>
        </div>`).join('')
      : '<div class="empty-note">Play some matches to get personalized tips!</div>';

    // Walk-ins see what they've earned, greyed out until they join
    const badgesHtml = badges.map(b => `
      <div class="badge-card ${b.earned ? (walkIn ? 'earned member-locked' : 'earned') : 'locked'}">
        <div class="badge-icon">${ic(b.earned ? b.icon : 'lock')}</div>
        ${b.earned && walkIn ? `<span class="badge-lock">${ic('lock')}</span>` : ''}
        <div class="badge-label">${esc(b.label)}</div>
        <div class="badge-desc">${esc(b.desc)}</div>
      </div>`).join('');

    el.innerHTML = `
      <div class="tab-scroll">
        ${coachHtml()}
        <div class="section-block">
          <h4>${ic('lightbulb')} Tips for you</h4>
          ${tipsHtml}
        </div>
        <div class="section-block">
          <h4>${ic('award')} Badges</h4>
          ${walkIn && earnedCount ? `<button type="button" class="badge-unlock-note" onclick="PlayerApp.openOffer()">
            ${ic('star')} You've earned ${earnedCount} badge${earnedCount === 1 ? '' : 's'} — become a member to unlock ${earnedCount === 1 ? 'it' : 'them'}</button>` : ''}
          <div class="badges-grid">${badgesHtml}</div>
        </div>
      </div>`;
  }

  // ── Profile Tab ───────────────────────────────────────────
  /** Play preferences as the club has them (once approved and available), else as saved on the phone. */
  function playPrefsForDisplay() {
    if (linkedId && playerData && 'game_types' in playerData) {
      return { gameTypes: playerData.game_types, gamePriority: playerData.game_priority, playStyle: playerData.play_style, answered: true };
    }
    return { gameTypes: profile.gameTypes, gamePriority: profile.gamePriority, playStyle: profile.playStyle, answered: 'gameTypes' in profile };
  }

  function memberHeroHtml() {
    if (!linkedId) return '';
    if (isMember()) {
      const until = memberUntil();
      const days = until ? PlayerStats.daysUntil(until) : null;
      return `<div class="member-pill-lg">${ic('star')} Member${membership?.plan ? ` · ${esc(membership.plan)}` : ''}</div>
        ${until ? `<div class="member-until">until ${esc(fmtDay(until))}</div>` : ''}
        ${days != null && days >= 0 && days <= 14
          ? `<div class="member-renew">Renews soon — ${days === 0 ? 'your membership ends today' : `${days} day${days === 1 ? '' : 's'} left`}. Ask your queue master to renew.</div>`
          : ''}`;
    }
    if (membershipAvailable && membership && !membership.active && membership.ends_on) {
      return `<div class="member-until">Membership ended ${esc(fmtDay(membership.ends_on))}</div>`;
    }
    return '';
  }

  function exclusionsSectionHtml() {
    if (!linkedId || !exclusionsAvailable) return '';
    const activeIds = new Set(myExclusions);
    const rows = exclusionRows.map(r => {
      const p = allPlayers.find(x => x.id === r.excluded_player_id);
      const status = EXCLUSION_STATUS[r.status] || EXCLUSION_STATUS.pending;
      return `<div class="exclusion-row">
        <div class="exclusion-main">
          <div><strong>${esc(p?.name || 'A player')}</strong> <span class="exclusion-level">${esc(EXCLUSION_REASONS[r.reason] || '')}</span></div>
          ${r.note ? `<div class="exclusion-note">“${esc(r.note)}”</div>` : ''}
          <div class="exclusion-status status-${esc(r.status || 'pending')}">${esc(status)}</div>
        </div>
        <button class="btn-exclusion-remove" title="Withdraw this request" onclick="PlayerApp.removeExclusion('${uid(r.excluded_player_id)}')">${ic('x')}</button>
      </div>`;
    }).join('');
    const choices = allPlayers
      .filter(p => p.id !== linkedId && !activeIds.has(p.id))
      .sort((a, b) => String(a.name).localeCompare(String(b.name)));
    return `<div class="section-block">
      <h4>${ic('ban')} Prefer not to be matched with</h4>
      <p class="profile-note">Ask your queue master not to put you in a game with someone. ${esc(EXCLUSION_DISCLAIMER)}</p>
      ${rows || '<div class="empty-note">No requests.</div>'}
      <div class="exclusion-form">
        <select id="excl-player-select" class="excl-select" aria-label="Player">
          <option value="">— Select player —</option>
          ${choices.map(p => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('')}
        </select>
        <select id="excl-reason-select" class="excl-select" aria-label="Reason">
          <option value="">— Reason —</option>
          ${Object.entries(EXCLUSION_REASONS).map(([k, v]) => `<option value="${k}">${esc(v)}</option>`).join('')}
        </select>
        <textarea id="excl-note" class="excl-note" maxlength="200" rows="2" placeholder="Anything the queue master should know? (optional, only they see it)"></textarea>
        <button class="btn-excl-add" onclick="PlayerApp.addExclusion()">Send request</button>
      </div>
    </div>`;
  }

  function renderProfileTab() {
    const el = document.getElementById('tab-profile');
    if (!el || currentTab !== 'profile') return;

    if (!profile) { el.innerHTML = '<div class="empty-note">No profile yet.</div>'; return; }

    const p = playerData;
    const weightNote = profile.weightKg
      ? `${profile.weightKg} kg`
      : 'Not entered (using average estimate for calories)';
    const level = p?.skill_level || profile.skillLevel;
    const levelNote = linkedId
      ? 'Set by your queue master'
      : `${LEVEL_SOURCE_LABEL[profile.levelSource] || 'You chose it'} — your queue master confirms it`;
    const prefs = playPrefsForDisplay();
    const types = PlayerCloud.gameTypesForCloud(prefs.gameTypes);
    const gamesLabel = types ? gameLabel(types[0]) : prefs.answered ? 'Both — all-rounder' : 'Not answered';

    el.innerHTML = `
      <div class="tab-scroll">
        <div class="profile-hero">
          <div class="profile-avatar">${esc(profile.displayName.charAt(0).toUpperCase())}</div>
          <div class="profile-name">${esc(profile.displayName)}</div>
          <div class="profile-level-badge level-badge-lg">${esc(level)}</div>
          ${memberHeroHtml()}
          ${linkedId ? `<div class="linked-badge">${ic('circle-check')} Account linked</div>` : `<div class="linked-badge unlinked">${ic('hourglass')} Pending approval</div>`}
        </div>

        ${buildOfferCard()}

        <div class="section-block">
          <h4>My Details</h4>
          <div class="profile-row"><span>Name</span><span>${esc(profile.displayName)}</span></div>
          <div class="profile-row"><span>Contact</span><span>${esc(profile.contact || '—')}</span></div>
          <div class="profile-row"><span>Mixed doubles pairing</span><span>${esc(PLAYS_AS_LABEL[profile.playsAs] || 'Not answered')}</span></div>
          <div class="profile-row"><span>Games</span><span>${esc(gamesLabel)}</span></div>
          ${!types && prefs.answered ? `<div class="profile-row"><span>Top priority</span><span>${esc(gameLabel(prefs.gamePriority) || 'No preference')}</span></div>` : ''}
          <div class="profile-row"><span>Kind of game</span><span>${esc(PLAY_STYLE_LABEL[prefs.playStyle] || 'Either')}</span></div>
          <div class="profile-row"><span>Weight</span><span>${esc(weightNote)}</span></div>
          <div class="profile-row"><span>Level</span><span class="profile-level-cell">${esc(Levels.describe(level))}<small>${esc(levelNote)}</small></span></div>
          <div class="profile-row"><span>ELO Rating</span><span>${p?.rating || '—'}</span></div>
          <div class="profile-row"><span>Device ID</span><span class="device-id">${deviceId.substring(0,8)}…</span></div>
        </div>

        <div class="section-block">
          <h4>${ic('map-pin')} My clubs</h4>
          ${clubs.map(c => `<div class="profile-row club-row">
              <span>${esc(c.name)} <span class="club-code-chip">${esc(c.code)}</span>${c.id === club?.id ? ' <span class="you-badge">NOW</span>' : ''}</span>
              <span>
                ${c.id === club?.id ? '' : `<button class="btn-outline-sm" onclick="PlayerApp.switchClub('${uid(c.id)}')">Open</button>`}
                <button class="btn-exclusion-remove" title="Remove from this phone" onclick="PlayerApp.leaveClub('${uid(c.id)}')">${ic('x')}</button>
              </span>
            </div>`).join('')}
          <button class="btn-outline-sm" onclick="PlayerApp.joinAnotherClub()">${ic('plus')} Join another club</button>
        </div>

        <div class="section-block">
          <button class="btn-outline-sm" onclick="PlayerApp.editProfile()">${ic('pencil')} Edit profile</button>
          <button class="btn-outline-sm danger" onclick="PlayerApp.resetProfile()">${ic('trash')} Reset app</button>
        </div>

        ${accountSectionHtml()}

        ${exclusionsSectionHtml()}
      </div>`;
  }

  /** Server messages from request_exclusion are written for players (10-request limit etc.). */
  function exclusionErrorMessage(error) {
    if (['22023', '42501', 'P0001'].includes(error?.code) && error.message) return error.message;
    if (error?.code === '23514') return 'Please pick a reason and keep the note under 200 characters.';
    if (error?.code === '23503') return 'That player is no longer on the club list.';
    return 'Something went wrong. Check your connection and try again.';
  }

  async function refreshExclusions() {
    setExclusions(await PlayerCloud.getExclusions(deviceId));
  }

  async function addExclusion() {
    if (!linkedId) return;
    const excludedId = document.getElementById('excl-player-select')?.value;
    const reason = document.getElementById('excl-reason-select')?.value;
    const note = (document.getElementById('excl-note')?.value || '').trim().slice(0, 200);
    if (!excludedId) return toast('Select a player first');
    if (!EXCLUSION_REASONS[reason]) return toast('Pick a reason');
    const name = allPlayers.find(p => p.id === excludedId)?.name || 'this player';
    if (!(await Dialog.confirm({
      title: `Ask not to be matched with ${name}?`,
      message: EXCLUSION_DISCLAIMER,
      details: [`Reason: ${EXCLUSION_REASONS[reason]}`],
      confirmText: 'Send request',
    }))) return;
    const { error } = await PlayerCloud.requestExclusion(deviceId, excludedId, reason, note);
    if (error) {
      Dialog.alert({ title: "Couldn't send your request", message: exclusionErrorMessage(error) });
      return;
    }
    await refreshExclusions();
    toast('Sent to your queue master.');
    renderProfileTab();
  }

  async function removeExclusion(excludedId) {
    if (!excludedId || !linkedId) return;
    const name = allPlayers.find(p => p.id === excludedId)?.name || 'this player';
    if (!(await Dialog.confirm({
      title: 'Withdraw your request?',
      message: `You may be matched with ${name} again.`,
      confirmText: 'Withdraw',
    }))) return;
    const { error } = await PlayerCloud.withdrawExclusion(deviceId, excludedId);
    if (error) {
      Dialog.alert({ title: "Couldn't withdraw it", message: exclusionErrorMessage(error) });
      return;
    }
    await refreshExclusions();
    toast('Request withdrawn.');
    renderProfileTab();
  }

  function editProfile() {
    openSetup(true);
    // Pre-fill form
    setTimeout(() => {
      const f = document.getElementById('setup-form');
      if (!f || !profile) return;
      document.getElementById('setup-name').value    = profile.displayName || '';
      document.getElementById('setup-contact').value = profile.contact || '';
      document.getElementById('setup-plays-as').value = ['M', 'F', 'either'].includes(profile.playsAs) ? profile.playsAs : '';
      const types = PlayerCloud.gameTypesForCloud(profile.gameTypes);
      document.getElementById('setup-game-types').value = types ? types[0] : ('gameTypes' in profile ? 'both' : '');
      document.getElementById('setup-game-priority').value = profile.gamePriority || '';
      document.getElementById('setup-play-style').value = profile.playStyle || '';
      syncGamePriorityRow();
      prefillLevel();
      syncChoices();
      updateAvatarPreview();
      if (profile.weightKg) {
        document.getElementById('weight-toggle').checked = true;
        document.getElementById('weight-row').style.display = 'block';
        document.getElementById('setup-weight').value = profile.weightKg;
      }
    }, 50);
  }

  async function resetProfile() {
    const login = accountLogin();
    if (!(await Dialog.confirm({
      title: 'Reset this app?',
      message: login
        ? `Clears your profile and clubs from this phone. Sign in again as ${login} to get everything back.`
        : 'Clears your profile and clubs from this phone. You will need to join your clubs again and be re-approved by each queue master.',
      confirmText: 'Reset app',
      danger: true,
    }))) return;
    await syncAccountProfile();
    clearPhone();
    location.reload();
  }

  function joinAnotherClub() {
    const input = document.getElementById('club-code');
    if (input) input.value = '';
    showClubScreen();
  }

  function updateProfileHeader() {
    if (!profile) return;
    const av = document.getElementById('header-avatar');
    const nm = document.getElementById('header-name');
    const lv = document.getElementById('header-level');
    if (av) av.textContent = profile.displayName.charAt(0).toUpperCase();
    if (nm) nm.textContent = profile.displayName;
    if (lv) lv.textContent = `Level ${playerData?.skill_level || profile.skillLevel}`;
    const mem = document.getElementById('header-member');
    if (mem) {
      mem.hidden = !isMember();
      mem.innerHTML = isMember() ? `${ic('star')} Member` : '';
    }
  }

  return {
    init, bindSetupForm, bindClubForm, bindAccountForm,
    switchClub, leaveClub, joinAnotherClub, showClubScreen,
    switchTab,
    requestJoinQueue, requestLeaveQueue,
    openSetRequestModal, closeSetModal,
    _setPickPlayer, _setNextStep, _setBackStep, _submitSetRequest,
    respondToInvite, cancelMyMatchRequest,
    addExclusion, removeExclusion,
    openOffer, dismissOffer,
    loadCoach,
    showWelcome, showAccountScreen, createAccountFromProfile, openAccountCard, dismissAccountNudge, signOut,
    rsvp, cancelRsvp, toggleRsvpList,
    editProfile, resetProfile,
  };
})();

document.addEventListener('DOMContentLoaded', () => {
  PlayerApp.bindSetupForm();
  PlayerApp.bindClubForm();
  PlayerApp.bindAccountForm();
  PlayerApp.init();
});
