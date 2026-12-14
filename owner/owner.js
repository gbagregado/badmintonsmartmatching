/**
 * Court owner page: clubs, their queue masters and membership offers, the
 * session schedule (plans the QMs start), memberships, every club's sessions
 * and the court rent each club owes. Access is enforced by the database
 * (supabase/004_owner.sql); this page only shows what the account may do.
 */
const Owner = (() => {
  // Same project and publishable key as the queue manager (js/cloud.js).
  const SUPABASE_URL = 'https://uwlmcpcfgoiivzgvnhpa.supabase.co';
  const SUPABASE_KEY = 'sb_publishable_qJPyx2H5VluZlkWyXdUxyg_dctzZgGm';
  const CURRENCY_KEY = 'bqm-owner-currency';

  let sb = null;
  let user = null;
  let clubs = [];          // OwnerLib.mapClubRow + qms
  let sessions = [];       // OwnerLib.mapSessionRow, for the current filters
  let rentPayments = [];
  let editingSession = null;
  let offers = new Map();        // club id → clubs.member_offer (null = none)
  let offersError = null;
  const openOffers = new Set();  // club ids whose offer editor is expanded
  let memberships = [];          // memberships rows + playerName
  let membershipsError = null;
  const playersByClub = new Map(); // club id → [{ id, name, club_id, skill_level }]
  let plans = [];                // session_plans rows (last 30 days onward)
  let plansError = null;
  let planSessions = new Map();  // plan id → sessions rows started from it
  let planSessionsKnown = true;
  let planDialogOpen = false;
  let editingPlanId = null;
  let rsvpCountByPlan = new Map(); // plan id → number of RSVPs
  let rsvpsKnown = false;          // session_rsvps readable (007 run)
  let rsvpPlanId = null;           // plan whose "Who's going" dialog is open
  let rsvpList = [];
  let currency = Money.normalize(localStorage.getItem(CURRENCY_KEY));

  const $ = id => document.getElementById(id);
  const money = n => Money.format(n, currency);
  const esc = s => String(s ?? '').replace(/[&<>"']/g,
    c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmtDate = t => new Date(t).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
  const fmtTime = t => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const today = () => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  const thisMonth = () => today().slice(0, 7);
  const localISO = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const localHHMM = d => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const fmtDay = iso => (iso ? new Date(`${iso}T00:00:00`).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' }) : '—');
  const SQL_006 = '006_members_and_play_profiles.sql';
  const SQL_007 = '007_player_accounts_and_rsvp.sql';

  function isMissing(error) {
    return !!error && (error.code === 'PGRST205' || error.code === 'PGRST202' || error.code === '42P01'
      || error.code === '42883' || /could not find|does not exist/i.test(error.message || ''));
  }
  function errText(error, sqlFile = '004_owner.sql') {
    if (isMissing(error)) {
      return sqlFile === '004_owner.sql'
        ? 'Owner tables not set up — run supabase/004_owner.sql'
        : `Not set up yet — run supabase/${sqlFile} in the Supabase SQL editor`;
    }
    if (error?.code === '42501' || /row-level security|permission/i.test(error?.message || '')) return 'Not allowed for this account';
    return error?.message || 'Unknown error';
  }

  // ── Start-up & auth ─────────────────────────────────
  async function init() {
    setupCurrency();
    bindUI();
    $('ses-filter-month').value = thisMonth();
    $('rp-date').value = today();
    $('pd-kind').innerHTML = OwnerLib.PLAN_KINDS.map(k => `<option value="${esc(k.value)}">${esc(k.label)}</option>`).join('');
    $('pd-repeat').innerHTML = Array.from({ length: 12 }, (_, i) =>
      `<option value="${i + 1}">${i === 0 ? 'Just once' : `${i + 1} weeks`}</option>`).join('');
    resetMembershipForm();
    if (!window.supabase?.createClient) {
      showScreen('signin');
      $('signin-msg').textContent = 'Could not load Supabase. Check the connection and reload.';
      return;
    }
    sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY, {
      // Its own sign-in, separate from the queue manager on the same site
      auth: { storageKey: 'bqm-owner-auth', persistSession: true },
    });
    const { data } = await sb.auth.getSession();
    user = data?.session?.user || null;
    sb.auth.onAuthStateChange((_event, session) => {
      const next = session?.user || null;
      if ((next?.id || null) !== (user?.id || null)) { user = next; route(); }
    });
    await route();
  }

  function showScreen(name) {
    for (const s of ['signin', 'not-owner', 'app']) $(`screen-${s}`).style.display = s === name ? '' : 'none';
  }

  async function route() {
    $('owner-user').textContent = user?.email || '';
    $('sign-out-btn').style.display = user ? '' : 'none';
    if (!user) return showScreen('signin');

    const { data: isOwner, error } = await sb.rpc('is_badminton_owner');
    if (error || !isOwner) {
      showScreen('not-owner');
      $('not-owner-msg').textContent = error
        ? (isMissing(error)
          ? 'The owner part of the database is not set up yet. Run supabase/004_owner.sql in the Supabase SQL editor, then reload.'
          : `Could not check this account: ${error.message}`)
        : `${user.email} is signed in but is not a court owner.`;
      $('not-owner-sql').style.display = error && !isMissing(error) ? 'none' : '';
      $('not-owner-sql-text').textContent =
        `INSERT INTO badminton_owners (user_id)\nSELECT id FROM auth.users WHERE email = '${user.email.replace(/'/g, "''")}'\nON CONFLICT DO NOTHING;`;
      return;
    }
    showScreen('app');
    await refresh();
  }

  async function signIn(e) {
    e.preventDefault();
    const email = $('signin-email').value.trim();
    const password = $('signin-password').value;
    const { data, error } = await sb.auth.signInWithPassword({ email, password });
    if (error) return toast(`Sign-in failed: ${error.message}`, 'error');
    $('signin-password').value = '';
    user = data.user;
    await route();
  }

  async function signUp() {
    const email = $('signin-email').value.trim();
    const password = $('signin-password').value;
    if (!email || password.length < 6) return toast('Enter your email and a password of at least 6 characters', 'warning');
    const { data, error } = await sb.auth.signUp({ email, password });
    if (error) return toast(`Could not create the account: ${error.message}`, 'error');
    $('signin-password').value = '';
    if (data.session) { user = data.user; await route(); return; }
    Dialog.alert({ title: 'Check your email', message: `We sent a confirmation link to ${email}. Open it, then sign in here.` });
  }

  async function signOut() {
    await sb.auth.signOut();
    user = null;
    clubs = []; sessions = []; rentPayments = [];
    memberships = []; plans = []; planSessions = new Map(); offers = new Map(); rsvpCountByPlan = new Map();
    playersByClub.clear();
    await route();
  }

  // ── Loading ─────────────────────────────────────────
  async function refresh() {
    playersByClub.clear();
    await loadClubs();
    await Promise.all([loadSessions(), loadRentPayments(), loadMemberships(), loadPlans()]);
  }

  async function loadClubs() {
    const [bal, qms, off] = await Promise.all([
      sb.from('club_rent_balances').select('*').order('name'),
      sb.rpc('owner_club_qms'),
      sb.from('clubs').select('id, member_offer'),
    ]);
    if (bal.error || qms.error) {
      toast(`Could not load clubs: ${errText(bal.error || qms.error)}`, 'error');
      return;
    }
    offersError = off.error || null;
    offers = new Map((off.data || []).map(r => [r.id, r.member_offer || null]));
    clubs = bal.data.map(r => ({
      ...OwnerLib.mapClubRow(r),
      qms: qms.data.filter(q => q.club_id === r.club_id).map(q => ({ userId: q.user_id, email: q.email })),
    }));
    renderClubs();
    renderClubSelects();
    renderBalances();
  }

  async function loadSessions() {
    const clubId = $('ses-filter-club').value;
    const month = $('ses-filter-month').value;
    let q = sb.from('session_rentals').select('*').order('started_at', { ascending: false }).limit(1000);
    if (clubId) q = q.eq('club_id', clubId);
    const range = OwnerLib.monthRange(month);
    if (range) q = q.gte('started_at', range.from).lt('started_at', range.to);
    const { data, error } = await q;
    if (error) {
      sessions = [];
      $('sessions-body').innerHTML = `<tr><td colspan="12">Could not load sessions: ${esc(errText(error))}</td></tr>`;
      $('sessions-totals').innerHTML = '';
      return;
    }
    sessions = data.map(OwnerLib.mapSessionRow);
    renderSessions();
  }

  async function loadRentPayments() {
    const { data, error } = await sb.from('club_rent_payments').select('*')
      .order('paid_on', { ascending: false }).order('created_at', { ascending: false }).limit(300);
    if (error) {
      rentPayments = [];
      $('rent-payments-body').innerHTML = `<tr><td colspan="5">Could not load payments: ${esc(errText(error))}</td></tr>`;
      return;
    }
    rentPayments = data;
    renderRentPayments();
  }

  // ── Clubs tab ───────────────────────────────────────
  function renderClubs() {
    const el = $('clubs-list');
    if (!clubs.length) {
      el.innerHTML = '<div class="empty-state">No clubs yet. Create the first one above.</div>';
      return;
    }
    el.innerHTML = clubs.map(c => `
      <div class="owner-club" data-club="${esc(c.id)}">
        <div class="owner-club-head">
          <strong>${esc(c.name)}</strong>
          <span class="owner-code" title="Club code players type">${esc(c.code)}</span>
          ${c.sessionOpen ? '<span class="session-live">● SESSION OPEN</span>' : ''}
        </div>
        <div class="owner-club-meta">
          ${c.sessionCount} session${c.sessionCount === 1 ? '' : 's'}
          ${c.lastSessionAt ? ` · last ${esc(fmtDate(c.lastSessionAt))}` : ''}
          · ${esc(money(c.courtRate))}/court/hour
          · ${c.owed > 0.005 ? `<span class="money-owed">owes ${esc(money(c.owed))}</span>` : 'nothing owed'}
        </div>
        <form class="schedule-form" data-form="club" data-id="${esc(c.id)}">
          <div class="form-group">
            <label>Name</label>
            <input type="text" name="name" maxlength="80" required value="${esc(c.name)}">
          </div>
          <div class="form-group">
            <label>Court rate / hour</label>
            <input type="number" name="rate" min="0" step="0.01" required value="${c.courtRate}">
          </div>
          <div class="flex-gap" style="align-self:flex-end">
            <button type="submit" class="btn btn-outline btn-sm">Save</button>
          </div>
        </form>
        <div class="owner-qms">
          <span class="owner-qms-label">Queue masters:</span>
          ${c.qms.map(q => `<span class="owner-chip">${esc(q.email)}
            <button type="button" data-action="remove-qm" data-club="${esc(c.id)}" data-user="${esc(q.userId)}" data-email="${esc(q.email)}" title="Remove">×</button></span>`).join('')
            || '<span class="owner-qms-label">none yet</span>'}
        </div>
        <form class="owner-club-actions" data-form="add-qm" data-id="${esc(c.id)}">
          <input type="email" name="email" placeholder="Queue master's email" required>
          <button type="submit" class="btn btn-primary btn-sm">Add queue master</button>
          <button type="button" class="btn btn-danger btn-sm" data-action="delete-club" data-club="${esc(c.id)}">Delete club</button>
        </form>
        ${offerHtml(c)}
      </div>`).join('');
    el.querySelectorAll('form[data-form="offer"]').forEach(updateOfferPreview);
  }

  function renderClubSelects() {
    const opts = clubs.map(c => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join('');
    const filter = $('ses-filter-club');
    const keep = filter.value;
    filter.innerHTML = `<option value="">All clubs</option>${opts}`;
    filter.value = clubs.some(c => c.id === keep) ? keep : '';
    for (const id of ['mem-filter-club', 'plan-filter-club']) {
      const sel = $(id);
      const keepSel = sel.value;
      sel.innerHTML = `<option value="">All clubs</option>${opts}`;
      sel.value = clubs.some(c => c.id === keepSel) ? keepSel : '';
    }
    for (const id of ['rp-club', 'mf-club', 'pd-club']) {
      const sel = $(id);
      const keepSel = sel.value;
      sel.innerHTML = opts || '<option value="">No clubs</option>';
      if (clubs.some(c => c.id === keepSel)) sel.value = keepSel;
    }
    onMembershipClubChange();
  }

  async function createClub(e) {
    e.preventDefault();
    const name = $('nc-name').value.trim();
    const code = OwnerLib.normalizeCode($('nc-code').value);
    const rate = Number($('nc-rate').value) || 0;
    if (!name) return toast('Enter the club name', 'warning');
    if (!OwnerLib.isValidCode(code)) return toast('The club code must be 4–12 letters or digits', 'warning');
    const { error } = await sb.from('clubs').insert({ name, code, court_rate: rate });
    if (error) {
      return toast(error.code === '23505' ? `The code ${code} is already used by another club` : `Could not create the club: ${errText(error)}`, 'error');
    }
    $('new-club-form').reset();
    $('nc-rate').value = 0;
    toast(`${name} created — code ${code}`, 'success');
    await loadClubs();
  }

  async function saveClub(form) {
    const id = form.dataset.id;
    const name = form.elements.name.value.trim();
    const rate = Number(form.elements.rate.value);
    if (!name || !(rate >= 0)) return toast('Enter a name and a rate of 0 or more', 'warning');
    const { error } = await sb.from('clubs').update({ name, court_rate: rate }).eq('id', id);
    if (error) return toast(`Could not save: ${errText(error)}`, 'error');
    toast('Club saved. A new rate applies to sessions started from now on.', 'success');
    await loadClubs();
  }

  async function addQm(form) {
    const clubId = form.dataset.id;
    const email = form.elements.email.value.trim();
    if (!email) return;
    const { error } = await sb.rpc('owner_add_qm', { p_club_id: clubId, p_email: email });
    if (error) {
      if (error.code === 'P0002' && /no account/i.test(error.message)) {
        return Dialog.alert({
          title: 'No account with that email',
          message: `${email} hasn't created an account yet.`,
          note: 'Ask them to open the Queue Manager → Settings → Create account, confirm their email if asked, then add them here.',
        });
      }
      return toast(`Could not add: ${errText(error)}`, 'error');
    }
    toast(`${email} can now run ${clubName(clubId)}`, 'success');
    await loadClubs();
  }

  async function removeQm(clubId, userId, email) {
    const ok = await Dialog.confirm({
      title: `Remove ${email}?`,
      message: `They will no longer be able to run ${clubName(clubId)}. The club's data stays.`,
      confirmText: 'Remove', danger: true,
    });
    if (!ok) return;
    const { error } = await sb.from('club_qms').delete().eq('club_id', clubId).eq('user_id', userId);
    if (error) return toast(`Could not remove: ${errText(error)}`, 'error');
    toast(`${email} removed`, 'info');
    await loadClubs();
  }

  async function deleteClub(clubId) {
    const c = clubs.find(x => x.id === clubId);
    if (!c) return;
    const first = await Dialog.confirm({
      title: `Delete ${c.name}?`,
      message: 'This permanently deletes the club and everything in it:',
      details: ['all players and their balances', 'all games, sessions and schedules', 'all payments and court rent records'],
      note: c.owed > 0.005 ? `It still owes ${money(c.owed)} in court rent.` : undefined,
      confirmText: 'Delete…', danger: true,
    });
    if (!first) return;
    const second = await Dialog.confirm({
      title: 'This cannot be undone',
      message: `Delete ${c.name} (${c.code}) and all its data now?`,
      confirmText: 'Delete for good', danger: true,
    });
    if (!second) return;
    const { error } = await sb.from('clubs').delete().eq('id', clubId);
    if (error) return toast(`Could not delete: ${errText(error)}`, 'error');
    toast(`${c.name} deleted`, 'info');
    await refresh();
  }

  const clubName = id => clubs.find(c => c.id === id)?.name || 'the club';

  // ── Sessions tab ────────────────────────────────────
  function renderSessions() {
    const t = OwnerLib.sessionTotals(sessions);
    $('sessions-totals').innerHTML = [
      [t.sessions, 'Sessions'],
      [`${t.hours}`, 'Court-hours'],
      [money(t.rent), 'Court rent'],
      [t.games, 'Games'],
      [money(t.collected), 'Collected by QMs'],
    ].map(([v, l]) => `<div class="stat-card"><div class="stat-value">${esc(v)}</div><div class="stat-label">${esc(l)}</div></div>`).join('');

    $('sessions-body').innerHTML = sessions.map(s => `
      <tr>
        <td>${esc(fmtDate(s.startedAt))}</td>
        <td>${esc(s.clubName)}</td>
        <td>${esc(s.name)}</td>
        <td>${esc(fmtTime(s.startedAt))}${s.endedAt ? `–${esc(fmtTime(s.endedAt))}` : ' <span class="session-live">● LIVE</span>'}</td>
        <td class="num">${s.courtCount}</td>
        <td class="num">${s.endedAt ? esc(OwnerLib.formatHours(s.courtHours)) : '—'}</td>
        <td class="num">${esc(money(s.courtRate))}</td>
        <td class="num">${s.rent == null ? '—' : esc(money(s.rent))}</td>
        <td class="num">${s.playerCount}</td>
        <td class="num">${s.gameCount}</td>
        <td class="num">${esc(money(s.collected))}</td>
        <td class="owner-row-actions">
          ${s.endedAt ? `<button class="icon-btn" data-action="ai-summary" data-id="${esc(s.id)}" title="AI summary">✨</button>` : ''}
          <button class="icon-btn" data-action="edit-session" data-id="${esc(s.id)}" title="Correct hours / rate">✎</button>
        </td>
      </tr>`).join('')
      || '<tr><td colspan="12">No sessions for these filters.</td></tr>';
  }

  function exportSessions() {
    if (!sessions.length) return toast('No sessions to export', 'warning');
    const num = n => (n == null ? '' : OwnerLib.round2(n).toFixed(2));
    const rows = [['Date', 'Club', 'Code', 'Session', 'Started', 'Ended', 'Courts', 'Hours', 'Rate', 'Rent', 'Players', 'Games', 'Charged to players', 'Collected']]
      .concat(sessions.map(s => [
        new Date(s.startedAt).toLocaleDateString(), s.clubName, s.clubCode, s.name,
        fmtTime(s.startedAt), s.endedAt ? fmtTime(s.endedAt) : 'open',
        s.courtCount, s.courtHours ?? '', num(s.courtRate), num(s.rent),
        s.playerCount, s.gameCount, num(s.charged), num(s.collected),
      ]));
    const club = $('ses-filter-club').value ? clubs.find(c => c.id === $('ses-filter-club').value)?.code : 'all-clubs';
    download(`sessions-${club}-${$('ses-filter-month').value || 'all-time'}.csv`, OwnerLib.toCsv(rows));
  }

  function download(filename, text) {
    const blob = new Blob(['﻿' + text], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 0);
  }

  // ── AI session summary (functions/api/session-summary.js) ──
  let aiSession = null;
  let aiPost = '';

  function openAiSummary(id) {
    const s = sessions.find(x => x.id === id);
    if (!s) return;
    aiSession = s;
    $('ai-title').textContent = `✨ ${s.clubName} — ${s.name}`;
    $('ai-meta').textContent = `${fmtDate(s.startedAt)}, ${fmtTime(s.startedAt)}–${fmtTime(s.endedAt)} · ${s.playerCount} players · ${s.gameCount} games`;
    $('ai-dialog').classList.add('open');
    loadAiSummary(false);
  }

  async function loadAiSummary(force) {
    const s = aiSession;
    if (!s) return;
    aiPost = '';
    $('ai-copy').hidden = true;
    $('ai-rewrite').disabled = true;
    $('ai-body').innerHTML = '<div class="ai-loading"><span class="ai-spinner"></span> Writing the summary…</div>';
    const { data } = await sb.auth.getSession();
    const token = data?.session?.access_token;
    const res = token ? await AiClient.sessionSummary(token, s.id, force) : { error: 'Sign in again.' };
    if (aiSession !== s) return;
    $('ai-rewrite').disabled = false;
    if (res.error) {
      $('ai-body').innerHTML = `<p class="ai-error">${esc(res.error)}</p>`;
      return;
    }
    aiPost = res.post || '';
    $('ai-copy').hidden = !aiPost;
    const when = res.generatedAt ? new Date(res.generatedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '';
    $('ai-body').innerHTML = `<div class="ai-text">${AiClient.textToHtml(res.summary)}</div>
      ${aiPost ? `<div class="ai-post"><div class="ai-post-head"><strong>📣 Facebook post</strong></div>
        <div class="ai-text">${AiClient.textToHtml(aiPost)}</div></div>` : ''}
      <p class="owner-note">Written by AI from the session's numbers${when ? ` · ${esc(when)}` : ''}. Check it before sharing.</p>`;
  }

  async function copyAiPost() {
    if (!aiPost) return;
    toast(await AiClient.copy(aiPost) ? 'Post copied — paste it on Facebook' : "Couldn't copy — select the text instead", 'info');
  }

  function openSessionEdit(id) {
    const s = sessions.find(x => x.id === id);
    if (!s) return;
    editingSession = s;
    $('se-title').textContent = `${s.clubName} — ${s.name}`;
    $('se-meta').textContent = `${fmtDate(s.startedAt)}, ${fmtTime(s.startedAt)}${s.endedAt ? `–${fmtTime(s.endedAt)}` : ' (still open)'} · ${s.courtCount} courts`;
    $('se-hours').value = s.courtHours ?? '';
    $('se-hours').disabled = !s.endedAt;
    $('se-hours').placeholder = s.endedAt ? 'auto' : 'set when it ends';
    $('se-rate').value = s.courtRate;
    updateSessionPreview();
    $('session-edit-dialog').classList.add('open');
  }

  function updateSessionPreview() {
    const s = editingSession;
    if (!s) return;
    const hours = $('se-hours').value;
    $('se-preview').textContent = !s.endedAt
      ? 'Rent is worked out when the session ends.'
      : hours === ''
        ? 'Hours will be worked out again when you save.'
        : `Rent: ${s.courtCount} courts × ${hours} h × ${money(Number($('se-rate').value) || 0)} = ${money(OwnerLib.rent(s.courtCount, hours, $('se-rate').value))}`;
  }

  function closeSessionEdit() {
    editingSession = null;
    $('session-edit-dialog').classList.remove('open');
  }

  async function saveSessionEdit(e) {
    e.preventDefault();
    const s = editingSession;
    if (!s) return;
    const rate = Number($('se-rate').value);
    const hoursRaw = $('se-hours').value;
    const hours = hoursRaw === '' ? null : Number(hoursRaw);
    if (!(rate >= 0) || (hours != null && !(hours >= 0))) return toast('Enter 0 or more', 'warning');
    const patch = { court_rate: rate };
    if (s.endedAt) patch.court_hours = hours; // null = recompute (database trigger)
    const { error } = await sb.from('sessions').update(patch).eq('id', s.id);
    if (error) return toast(`Could not save: ${errText(error)}`, 'error');
    closeSessionEdit();
    toast('Session updated', 'success');
    await Promise.all([loadSessions(), loadClubs()]);
  }

  async function deleteSession() {
    const s = editingSession;
    if (!s) return;
    const ok = await Dialog.confirm({
      title: `Delete "${s.name}"?`,
      message: `${s.clubName}, ${fmtDate(s.startedAt)}. Its court rent is removed from what the club owes.`,
      note: "Games and player payments stay (they just won't belong to a session). Use this only for a session started by mistake.",
      confirmText: 'Delete session', danger: true,
    });
    if (!ok) return;
    const { error } = await sb.from('sessions').delete().eq('id', s.id);
    if (error) return toast(`Could not delete: ${errText(error)}`, 'error');
    closeSessionEdit();
    toast('Session deleted', 'info');
    await Promise.all([loadSessions(), loadClubs()]);
  }

  // ── Membership offer (Clubs tab) ────────────────────
  function offerSummary(o) {
    if (!o) return 'Not set — players see no membership offer';
    const parts = [o.headline ? `“${o.headline}”` : 'Membership'];
    for (const p of o.plans) parts.push(p.price > 0 ? `${p.name} ${money(p.price)}` : p.name);
    if (o.perks.length) parts.push(`${o.perks.length} perk${o.perks.length === 1 ? '' : 's'}`);
    return parts.join(' · ');
  }

  function offerPlanRowHtml(p = {}) {
    return `<div class="owner-offer-plan">
      <input type="text" class="op-name" maxlength="${OwnerLib.OFFER_LIMITS.planName}" placeholder="e.g. 6 months" value="${esc(p.name || '')}">
      <input type="number" class="op-price" min="0" step="0.01" placeholder="Price" value="${p.price > 0 ? esc(p.price) : ''}">
      <button type="button" class="icon-btn" data-action="offer-remove-plan" title="Remove this plan">×</button>
    </div>`;
  }

  function offerHtml(c) {
    if (offersError) {
      return `<p class="owner-note owner-small owner-offer">Membership offer: ${esc(errText(offersError, SQL_006))}</p>`;
    }
    const o = offers.get(c.id) || null;
    const L = OwnerLib.OFFER_LIMITS;
    const planRows = o?.plans?.length ? o.plans : [{ name: '' }, { name: '' }];
    return `
      <details class="owner-offer" data-club="${esc(c.id)}" ${openOffers.has(c.id) ? 'open' : ''}>
        <summary><strong>Membership offer</strong> <span class="owner-offer-summary">${esc(offerSummary(o))}</span></summary>
        <form class="owner-offer-form" data-form="offer" data-id="${esc(c.id)}">
          <div class="form-group">
            <label>Headline</label>
            <input type="text" name="headline" maxlength="${L.headline}" placeholder="e.g. Play more, pay less — become a member" value="${esc(o?.headline || '')}">
          </div>
          <div class="form-group">
            <label>Perks — one per line, up to ${L.perks}</label>
            <textarea name="perks" rows="4" placeholder="Member entrance price&#10;Priority on members-only nights">${esc((o?.perks || []).join('\n'))}</textarea>
          </div>
          <div class="form-group">
            <label>Plans — up to ${L.plans}</label>
            <div class="owner-offer-plans">${planRows.map(offerPlanRowHtml).join('')}</div>
            <div><button type="button" class="btn btn-outline btn-xs" data-action="offer-add-plan">＋ Plan</button></div>
          </div>
          <div class="form-group">
            <label>How to join</label>
            <textarea name="how_to_join" rows="2" maxlength="${L.howToJoin}" placeholder="e.g. Pay the queue master at the desk">${esc(o?.how_to_join || '')}</textarea>
          </div>
          <p class="owner-note owner-small owner-offer-preview"></p>
          <div class="flex-gap">
            <button type="submit" class="btn btn-primary btn-sm">Save offer</button>
            ${o ? '<button type="button" class="btn btn-outline btn-sm" data-action="offer-remove">Remove offer</button>' : ''}
          </div>
        </form>
      </details>`;
  }

  function readOfferForm(form) {
    return OwnerLib.normalizeOffer({
      headline: form.elements.headline.value,
      perks: form.elements.perks.value,
      plans: [...form.querySelectorAll('.owner-offer-plan')].map(r => ({
        name: r.querySelector('.op-name').value, price: r.querySelector('.op-price').value,
      })),
      how_to_join: form.elements.how_to_join.value,
    });
  }

  function updateOfferPreview(form) {
    const o = readOfferForm(form);
    const perkLines = form.elements.perks.value.split(/\r?\n/).filter(l => l.trim()).length;
    const extra = perkLines > OwnerLib.OFFER_LIMITS.perks ? ` (only the first ${OwnerLib.OFFER_LIMITS.perks} perks are kept)` : '';
    form.querySelector('.owner-offer-preview').textContent = o
      ? `Players will see: ${offerSummary(o)}${extra}`
      : 'Empty — saving removes the offer from the player app.';
  }

  function addOfferPlanRow(el) {
    const form = el.closest('form');
    const box = form.querySelector('.owner-offer-plans');
    if (box.children.length >= OwnerLib.OFFER_LIMITS.plans) {
      return toast(`Up to ${OwnerLib.OFFER_LIMITS.plans} plans`, 'warning');
    }
    box.insertAdjacentHTML('beforeend', offerPlanRowHtml());
    box.lastElementChild.querySelector('.op-name').focus();
    updateOfferPreview(form);
  }

  function removeOfferPlanRow(el) {
    const form = el.closest('form');
    el.closest('.owner-offer-plan').remove();
    updateOfferPreview(form);
  }

  async function writeOffer(clubId, offer) {
    const { error } = await sb.from('clubs').update({ member_offer: offer }).eq('id', clubId);
    if (error) { toast(`Could not save the offer: ${errText(error, SQL_006)}`, 'error'); return false; }
    offers.set(clubId, offer);
    return true;
  }

  async function saveOffer(form) {
    const clubId = form.dataset.id;
    const offer = readOfferForm(form);
    if (!(await writeOffer(clubId, offer))) return;
    toast(offer ? `Membership offer saved for ${clubName(clubId)}` : `Membership offer removed from ${clubName(clubId)}`, 'success');
    renderClubs(); // shows the cleaned-up values; other cards keep their state via openOffers
  }

  async function removeOffer(el) {
    const clubId = el.closest('form').dataset.id;
    const ok = await Dialog.confirm({
      title: 'Remove the membership offer?',
      message: `Players of ${clubName(clubId)} will no longer see it in the player app.`,
      confirmText: 'Remove', danger: true,
    });
    if (!ok) return;
    if (!(await writeOffer(clubId, null))) return;
    toast('Membership offer removed', 'info');
    renderClubs();
  }

  // ── Members tab ─────────────────────────────────────
  const MEMBER_STATUS_LABEL = { active: 'active', expiring: 'expiring soon', expired: 'expired', upcoming: 'starts later' };

  async function loadMemberships() {
    const { data, error } = await sb.from('memberships')
      .select('id, club_id, player_id, plan, starts_on, ends_on, amount_paid, note, created_at, player:players(name)')
      .order('ends_on', { ascending: false }).limit(5000);
    membershipsError = error || null;
    memberships = error ? [] : data.map(m => ({ ...m, playerName: m.player?.name || 'Unknown player' }));
    renderMembers();
    renderPlayerOptions();
  }

  function renderMembers() {
    const body = $('members-body');
    if (membershipsError) {
      $('members-totals').innerHTML = '';
      body.innerHTML = `<tr><td colspan="9">Could not load memberships: ${esc(errText(membershipsError, SQL_006))}</td></tr>`;
      return;
    }
    const t = today();
    const clubId = $('mem-filter-club').value;
    const filter = $('mem-filter-status').value;
    const inClub = clubId ? memberships.filter(m => m.club_id === clubId) : memberships;
    const tot = OwnerLib.membershipTotals(inClub, t, thisMonth());
    $('members-totals').innerHTML = [
      [tot.active, 'Active members'],
      [tot.expiring, `Expiring in ${OwnerLib.EXPIRING_DAYS} days`],
      [money(tot.monthIncome), `Income this month (${tot.monthCount} new)`],
      [money(tot.allTimeIncome), 'Income all time'],
    ].map(([v, l]) => `<div class="stat-card"><div class="stat-value">${esc(v)}</div><div class="stat-label">${esc(l)}</div></div>`).join('');

    const latest = OwnerLib.latestEnds(memberships);
    const renewed = m => latest.get(`${m.club_id}|${m.player_id}`) > m.ends_on;
    const keep = {
      active: (m, st) => st !== 'expired',
      expiring: (m, st) => st === 'expiring' && !renewed(m),
      expired: (m, st) => st === 'expired',
      all: () => true,
    }[filter] || (() => true);
    const rows = inClub
      .map(m => ({ m, st: OwnerLib.membershipStatus(m, t) }))
      .filter(({ m, st }) => keep(m, st));
    if (filter === 'active' || filter === 'expiring') rows.sort((a, b) => a.m.ends_on.localeCompare(b.m.ends_on));

    body.innerHTML = rows.map(({ m, st }) => `
      <tr>
        <td><strong>${esc(m.playerName)}</strong></td>
        <td>${esc(clubName(m.club_id))}</td>
        <td>${esc(m.plan)}</td>
        <td>${esc(fmtDay(m.starts_on))}</td>
        <td>${esc(fmtDay(m.ends_on))}</td>
        <td><span class="badge owner-st-${esc(st)}">${esc(MEMBER_STATUS_LABEL[st])}</span>${st !== 'upcoming' && renewed(m) ? ' <span class="owner-tag">renewed</span>' : ''}</td>
        <td class="num">${m.amount_paid == null ? '—' : esc(money(m.amount_paid))}</td>
        <td>${esc(m.note || '')}</td>
        <td class="owner-row-actions">
          <button class="btn btn-outline btn-xs" data-action="renew-membership" data-id="${esc(m.id)}">Renew</button>
          ${(st === 'active' || st === 'expiring') && m.ends_on > t
            ? `<button class="btn btn-outline btn-xs" data-action="end-membership" data-id="${esc(m.id)}">End today</button>` : ''}
          <button class="icon-btn" data-action="delete-membership" data-id="${esc(m.id)}" title="Delete this membership">×</button>
        </td>
      </tr>`).join('')
      || `<tr><td colspan="9">${memberships.length ? 'No memberships for these filters.' : 'No memberships yet. Add the first one above.'}</td></tr>`;
  }

  async function loadPlayersFor(clubId) {
    if (!clubId || playersByClub.has(clubId)) return;
    const { data, error } = await sb.from('players').select('id, name, club_id, skill_level')
      .eq('club_id', clubId).order('name');
    if (error) { toast(`Could not load players: ${errText(error)}`, 'error'); return; }
    playersByClub.set(clubId, data.slice().sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })));
  }

  function renderPlayerOptions() {
    const sel = $('mf-player');
    const clubId = $('mf-club').value;
    const list = playersByClub.get(clubId);
    const keep = sel.value;
    if (!clubId) { sel.innerHTML = '<option value="">Create a club first</option>'; return; }
    if (!list) { sel.innerHTML = '<option value="">Loading…</option>'; return; }
    if (!list.length) { sel.innerHTML = '<option value="">No players in this club yet</option>'; return; }
    const t = today();
    const until = new Map();
    for (const m of memberships) {
      if (m.club_id !== clubId) continue;
      const st = OwnerLib.membershipStatus(m, t);
      if ((st === 'active' || st === 'expiring') && !(until.get(m.player_id) >= m.ends_on)) until.set(m.player_id, m.ends_on);
    }
    sel.innerHTML = '<option value="">Choose a player…</option>' + list.map(p => `
      <option value="${esc(p.id)}">${esc(p.name)} (${esc(p.skill_level)})${until.has(p.id) ? ` · member until ${esc(fmtDay(until.get(p.id)))}` : ''}</option>`).join('');
    if (list.some(p => p.id === keep)) sel.value = keep;
  }

  async function onMembershipClubChange() {
    const clubId = $('mf-club').value;
    renderPlayerOptions();
    if (clubId && !playersByClub.has(clubId)) {
      await loadPlayersFor(clubId);
      if ($('mf-club').value === clubId) renderPlayerOptions();
    }
  }

  function updateMembershipEnd() {
    const plan = $('mf-plan').value;
    if (plan === 'Custom') return; // the owner sets the end date
    $('mf-end').value = OwnerLib.planEndDate($('mf-start').value, plan) || '';
  }

  function resetMembershipForm() {
    $('mf-heading').textContent = '➕ Add membership';
    $('mf-player').value = '';
    $('mf-plan').value = OwnerLib.MEMBERSHIP_PLANS[0];
    $('mf-start').value = today();
    updateMembershipEnd();
    $('mf-amount').value = '';
    $('mf-amount').placeholder = 'optional';
    $('mf-note').value = '';
  }

  async function addMembership(e) {
    e.preventDefault();
    const clubId = $('mf-club').value;
    const playerId = $('mf-player').value;
    const plan = $('mf-plan').value;
    const startsOn = $('mf-start').value;
    const endsOn = $('mf-end').value;
    const amountRaw = $('mf-amount').value;
    const amount = amountRaw === '' ? null : Number(amountRaw);
    const note = $('mf-note').value.trim() || null;
    if (!clubId) return toast('Create a club first', 'warning');
    if (!playerId) return toast('Choose a player', 'warning');
    if (!OwnerLib.parseISODate(startsOn) || !OwnerLib.parseISODate(endsOn)) return toast('Enter the start and end dates', 'warning');
    if (endsOn < startsOn) return toast('The end date must be on or after the start date', 'warning');
    if (amount != null && !(amount >= 0)) return toast('Enter an amount of 0 or more, or leave it empty', 'warning');
    const { error } = await sb.from('memberships').insert({
      club_id: clubId, player_id: playerId, plan, starts_on: startsOn, ends_on: endsOn, amount_paid: amount, note,
    });
    if (error) return toast(`Could not add the membership: ${errText(error, SQL_006)}`, 'error');
    const name = playersByClub.get(clubId)?.find(p => p.id === playerId)?.name || 'Player';
    toast(`${name} is a member until ${fmtDay(endsOn)}`, 'success');
    resetMembershipForm();
    await loadMemberships();
  }

  async function renewMembership(id) {
    const m = memberships.find(x => x.id === id);
    if (!m) return;
    const t = today();
    $('mf-club').value = m.club_id;
    await onMembershipClubChange();
    $('mf-player').value = m.player_id;
    if ($('mf-player').value !== m.player_id) return toast('That player is no longer in the club', 'warning');
    const start = OwnerLib.renewalStart(memberships, m.club_id, m.player_id, t);
    const preset = OwnerLib.MEMBERSHIP_PLANS.includes(m.plan);
    $('mf-plan').value = preset ? m.plan : 'Custom';
    $('mf-start').value = start;
    if (preset) updateMembershipEnd();
    else {
      const days = Math.round((OwnerLib.parseISODate(m.ends_on) - OwnerLib.parseISODate(m.starts_on)) / 864e5);
      $('mf-end').value = OwnerLib.addDaysISO(start, days) || '';
    }
    $('mf-amount').value = '';
    $('mf-amount').placeholder = m.amount_paid != null ? `last time ${money(m.amount_paid)}` : 'optional';
    $('mf-note').value = '';
    $('mf-heading').textContent = `🔁 Renew ${m.playerName}`;
    $('membership-form-section').scrollIntoView({ behavior: 'smooth', block: 'start' });
    $('mf-amount').focus({ preventScroll: true });
    toast('Check the dates, enter the amount paid, then Add', 'info');
  }

  async function endMembershipToday(id) {
    const m = memberships.find(x => x.id === id);
    if (!m) return;
    const t = today();
    if (m.starts_on > t) return toast('This membership hasn\'t started — delete it instead', 'warning');
    const ok = await Dialog.confirm({
      title: `End ${m.playerName}'s membership today?`,
      message: `${m.plan} at ${clubName(m.club_id)}, ${fmtDay(m.starts_on)} – ${fmtDay(m.ends_on)}. Today becomes its last day.`,
      confirmText: 'End today', danger: true,
    });
    if (!ok) return;
    const { error } = await sb.from('memberships').update({ ends_on: t }).eq('id', id);
    if (error) return toast(`Could not update: ${errText(error, SQL_006)}`, 'error');
    toast('Membership ends today', 'info');
    await loadMemberships();
  }

  async function deleteMembership(id) {
    const m = memberships.find(x => x.id === id);
    if (!m) return;
    const ok = await Dialog.confirm({
      title: 'Delete this membership?',
      message: `${m.playerName} — ${m.plan} at ${clubName(m.club_id)}, ${fmtDay(m.starts_on)} – ${fmtDay(m.ends_on)}${m.amount_paid != null ? `, paid ${money(m.amount_paid)}` : ''}.`,
      note: 'Use this for a membership recorded by mistake. To stop a real one early, use End today.',
      confirmText: 'Delete', danger: true,
    });
    if (!ok) return;
    const { error } = await sb.from('memberships').delete().eq('id', id);
    if (error) return toast(`Could not delete: ${errText(error, SQL_006)}`, 'error');
    toast('Membership deleted', 'info');
    await loadMemberships();
  }

  // ── Schedule tab (session plans) ────────────────────
  const PLAN_STATUS_LABEL = { planned: 'planned', running: 'running', done: 'done', cancelled: 'cancelled', missed: 'missed' };

  async function loadPlans() {
    const clubId = $('plan-filter-club').value;
    const since = new Date(Date.now() - 30 * 864e5).toISOString();
    let q = sb.from('session_plans').select('*').gte('starts_at', since).order('starts_at').limit(1000);
    if (clubId) q = q.eq('club_id', clubId);
    const { data, error } = await q;
    plansError = error || null;
    plans = error ? [] : data;
    planSessions = new Map();
    planSessionsKnown = true;
    const ids = plans.map(p => p.id);
    for (let i = 0; i < ids.length; i += 100) {
      const res = await sb.from('sessions').select('id, plan_id, started_at, ended_at').in('plan_id', ids.slice(i, i + 100));
      if (res.error) {
        planSessionsKnown = false;
        toast(`Could not check which plans have started: ${errText(res.error, SQL_006)}`, 'error');
        break;
      }
      for (const s of res.data) {
        if (!planSessions.has(s.plan_id)) planSessions.set(s.plan_id, []);
        planSessions.get(s.plan_id).push(s);
      }
    }
    await loadRsvpCounts(ids);
    renderPlans();
  }

  /** RSVP counts for these plans: one select of plan ids, paged past the 1000-row cap. */
  async function loadRsvpCounts(ids) {
    rsvpCountByPlan = new Map();
    if (!ids.length) { rsvpsKnown = !plansError && plans.some(p => 'max_players' in p); return; }
    const PAGE = 1000;
    for (let i = 0; i < ids.length; i += 100) {
      for (let from = 0; ; from += PAGE) {
        const res = await sb.from('session_rsvps').select('plan_id')
          .in('plan_id', ids.slice(i, i + 100)).order('plan_id').order('player_id').range(from, from + PAGE - 1);
        if (res.error) {
          rsvpsKnown = false;
          rsvpCountByPlan = new Map();
          if (!isMissing(res.error)) toast(`Could not load RSVPs: ${errText(res.error, SQL_007)}`, 'error');
          return;
        }
        for (const r of res.data) rsvpCountByPlan.set(r.plan_id, (rsvpCountByPlan.get(r.plan_id) || 0) + 1);
        if (res.data.length < PAGE) break;
      }
    }
    rsvpsKnown = true;
  }

  function rsvpSummary(p) {
    const n = rsvpCountByPlan.get(p.id) || 0;
    const max = p.max_players == null ? null : Number(p.max_players);
    const c = OwnerLib.rsvpCounts(n, max);
    return (max ? `${c.going}/${max} going` : `${c.going} going`) + (c.waitlist ? ` · ${c.waitlist} waitlist` : '');
  }

  const planStatusOf = p => OwnerLib.planStatus(p, planSessions.get(p.id), Date.now());

  function qmEmail(clubId, userId) {
    const own = clubs.find(c => c.id === clubId)?.qms.find(q => q.userId === userId);
    return own ? own.email : 'A former queue master';
  }

  function planRowHtml(p) {
    const st = planStatusOf(p);
    const s = new Date(p.starts_at);
    const e = p.ends_at ? new Date(p.ends_at) : null;
    const nextDay = e && localISO(e) !== localISO(s) ? ' (+1 day)' : '';
    const started = st === 'running' || st === 'done';
    const actions = [];
    actions.push(`<button class="icon-btn" data-action="edit-plan" data-id="${esc(p.id)}" title="Edit">✎</button>`);
    actions.push(`<button class="icon-btn" data-action="copy-plan" data-id="${esc(p.id)}" title="Plan the same session a week later">⧉</button>`);
    if (st === 'planned' || st === 'missed') actions.push(`<button class="btn btn-outline btn-xs" data-action="cancel-plan" data-id="${esc(p.id)}">Cancel</button>`);
    if (st === 'cancelled') actions.push(`<button class="btn btn-outline btn-xs" data-action="restore-plan" data-id="${esc(p.id)}">Restore</button>`);
    if (!started) actions.push(`<button class="icon-btn" data-action="delete-plan" data-id="${esc(p.id)}" title="Delete this plan">×</button>`);
    return `
      <tr class="${st === 'cancelled' ? 'owner-muted' : ''}">
        <td>${esc(fmtDate(s))}<div class="owner-sub">${esc(fmtTime(s))}${e ? `–${esc(fmtTime(e))}${esc(nextDay)}` : ''}</div></td>
        <td>${esc(clubName(p.club_id))}</td>
        <td><strong>${esc(p.title)}</strong>
          <div class="owner-tags">
            <span class="owner-tag owner-kind-${esc(p.kind)}">${esc(OwnerLib.kindLabel(p.kind))}</span>
            ${p.members_only ? '<span class="owner-tag owner-tag-members">members only</span>' : ''}
            ${p.auto_match === false ? '<span class="owner-tag">auto-match off</span>' : ''}
            ${p.members_first ? '<span class="owner-tag owner-tag-members">members first</span>' : ''}
          </div>
          ${p.notes ? `<div class="owner-sub">${esc(p.notes)}</div>` : ''}</td>
        <td>${rsvpsKnown
          ? `${esc(rsvpSummary(p))}<div><button class="btn btn-outline btn-xs" data-action="show-rsvps" data-id="${esc(p.id)}">Who's going</button></div>`
          : `<span class="owner-sub">${p.max_players ? `limit ${esc(p.max_players)}` : '—'}</span>`}</td>
        <td class="num">${esc(Number(p.court_count) || 0)}</td>
        <td class="num">${esc(money(p.entrance_fee))}${p.member_entrance_fee != null ? `<div class="owner-sub">members ${esc(money(p.member_entrance_fee))}</div>` : ''}</td>
        <td class="num">${esc(money(p.shuttle_cost))}</td>
        <td>${p.assigned_qm ? esc(qmEmail(p.club_id, p.assigned_qm)) : '<span class="owner-sub">Any QM of the club</span>'}</td>
        <td><span class="badge owner-st-${esc(st)}">${esc(PLAN_STATUS_LABEL[st])}</span></td>
        <td class="owner-row-actions">${actions.join('')}</td>
      </tr>`;
  }

  function renderPlans() {
    const msg = $('plans-msg');
    if (plansError) {
      msg.style.display = '';
      msg.textContent = `Could not load the schedule: ${errText(plansError, SQL_006)}`;
      $('plans-upcoming-body').innerHTML = '<tr><td colspan="10">—</td></tr>';
      $('plans-past-body').innerHTML = '<tr><td colspan="10">—</td></tr>';
      return;
    }
    msg.style.display = 'none';
    const midnight = new Date();
    midnight.setHours(0, 0, 0, 0);
    const upcoming = [], past = [];
    for (const p of plans) {
      if (new Date(p.starts_at) >= midnight || planStatusOf(p) === 'running') upcoming.push(p);
      else past.push(p);
    }
    past.reverse();
    $('plans-upcoming-body').innerHTML = upcoming.map(planRowHtml).join('')
      || '<tr><td colspan="10">Nothing planned. Use “Plan a session” to schedule one.</td></tr>';
    $('plans-past-body').innerHTML = past.map(planRowHtml).join('')
      || '<tr><td colspan="10">No planned sessions in the past 30 days.</td></tr>';
  }

  function renderQmOptions(clubId, selected) {
    const qms = clubs.find(c => c.id === clubId)?.qms || [];
    const sel = $('pd-qm');
    sel.innerHTML = '<option value="">Any QM of the club</option>'
      + qms.map(q => `<option value="${esc(q.userId)}">${esc(q.email)}</option>`).join('');
    sel.value = qms.some(q => q.userId === selected) ? selected : '';
  }

  /** Opens the plan dialog: new (plan = null), edit, or copy (same session a week later). */
  function openPlanDialog(plan, { copy = false } = {}) {
    if (!clubs.length) return toast('Create a club first', 'warning');
    editingPlanId = plan && !copy ? plan.id : null;
    const filterClub = $('plan-filter-club').value;
    const clubId = plan?.club_id || filterClub || clubs[0].id;
    $('pd-title').textContent = editingPlanId ? 'Edit planned session' : copy ? 'Plan it again' : 'Plan a session';
    $('pd-save').textContent = editingPlanId ? 'Save' : 'Create';
    $('pd-club').value = clubId;
    $('pd-kind').value = plan?.kind || 'open';
    $('pd-name').value = plan?.title || '';
    $('pd-members-only').checked = plan ? !!plan.members_only : false;
    $('pd-auto-match').checked = plan ? plan.auto_match !== false : true;
    $('pd-members-first').checked = !!plan?.members_first;
    $('pd-max-players').value = plan?.max_players ?? '';
    let start = plan ? new Date(plan.starts_at) : null;
    let end = plan?.ends_at ? new Date(plan.ends_at) : null;
    if (copy) {
      do {
        start = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 7, start.getHours(), start.getMinutes());
        if (end) end = new Date(end.getFullYear(), end.getMonth(), end.getDate() + 7, end.getHours(), end.getMinutes());
      } while (start < Date.now());
    }
    $('pd-date').value = start ? localISO(start) : today();
    $('pd-start').value = start ? localHHMM(start) : '18:00';
    $('pd-end').value = end ? localHHMM(end) : (plan ? '' : '21:00');
    $('pd-courts').value = plan?.court_count ?? 4;
    $('pd-fee').value = plan ? Number(plan.entrance_fee) || 0 : 0;
    $('pd-member-fee').value = plan?.member_entrance_fee ?? '';
    $('pd-shuttle').value = plan ? Number(plan.shuttle_cost) || 0 : 0;
    renderQmOptions(clubId, plan?.assigned_qm || '');
    $('pd-notes').value = plan?.notes || '';
    $('pd-repeat').value = '1';
    $('pd-repeat-group').style.display = editingPlanId ? 'none' : '';
    updatePlanPreview();
    planDialogOpen = true;
    $('plan-dialog').classList.add('open');
    $('pd-name').focus();
  }

  function closePlanDialog() {
    planDialogOpen = false;
    editingPlanId = null;
    $('plan-dialog').classList.remove('open');
  }

  function updatePlanPreview() {
    const times = OwnerLib.buildPlanTimes($('pd-date').value, $('pd-start').value, $('pd-end').value);
    if (!times || !times.endsAt) {
      $('pd-preview').textContent = 'Pick a date, a start and an end time (an end before the start means after midnight).';
      return;
    }
    const s = new Date(times.startsAt), e = new Date(times.endsAt);
    const hours = OwnerLib.round2((e - s) / 3600e3);
    const courts = Number($('pd-courts').value) || 0;
    const rate = clubs.find(c => c.id === $('pd-club').value)?.courtRate || 0;
    const weeks = editingPlanId ? 1 : Number($('pd-repeat').value) || 1;
    const dates = OwnerLib.weeklyDates($('pd-date').value, weeks);
    $('pd-preview').textContent = `${fmtDate(s)}, ${fmtTime(s)}–${fmtTime(e)}${localISO(e) !== localISO(s) ? ' (next day)' : ''}`
      + ` · ${hours} h · court rent ${money(OwnerLib.rent(courts, hours, rate))}`
      + (dates.length > 1 ? ` · ${dates.length} weekly sessions, the last on ${fmtDay(dates[dates.length - 1])}` : '');
  }

  function applyKindPresets() {
    const p = OwnerLib.kindPresets($('pd-kind').value);
    if ('membersOnly' in p) $('pd-members-only').checked = p.membersOnly;
    if ('autoMatch' in p) $('pd-auto-match').checked = p.autoMatch;
  }

  async function savePlan(e) {
    e.preventDefault();
    const clubId = $('pd-club').value;
    const kind = $('pd-kind').value;
    const title = $('pd-name').value.trim().slice(0, 80) || OwnerLib.kindLabel(kind);
    const date = $('pd-date').value;
    const startT = $('pd-start').value;
    const endT = $('pd-end').value;
    const courts = Number($('pd-courts').value);
    const fee = Number($('pd-fee').value);
    const memberFeeRaw = $('pd-member-fee').value;
    const memberFee = memberFeeRaw === '' ? null : Number(memberFeeRaw);
    const shuttle = Number($('pd-shuttle').value);
    const notes = $('pd-notes').value.trim().slice(0, 500) || null;
    const maxRaw = $('pd-max-players').value.trim();
    const maxPlayers = maxRaw === '' ? null : Number(maxRaw);
    const membersFirst = $('pd-members-first').checked;
    if (!clubId) return toast('Choose a club', 'warning');
    if (maxPlayers != null && !(Number.isInteger(maxPlayers) && maxPlayers >= 2 && maxPlayers <= 200)) {
      return toast('Player limit must be 2–200, or blank for no limit', 'warning');
    }
    const times = OwnerLib.buildPlanTimes(date, startT, endT);
    if (!times || !times.endsAt) return toast('Enter a date, a start and an end time (the end can\'t equal the start)', 'warning');
    if (!(Number.isInteger(courts) && courts >= 1 && courts <= 20)) return toast('Courts must be 1–20', 'warning');
    if (!(fee >= 0) || !(shuttle >= 0) || (memberFee != null && !(memberFee >= 0))) return toast('Fees must be 0 or more', 'warning');

    const base = {
      club_id: clubId, title, kind,
      members_only: $('pd-members-only').checked,
      auto_match: $('pd-auto-match').checked,
      court_count: courts, entrance_fee: fee, member_entrance_fee: memberFee, shuttle_cost: shuttle,
      assigned_qm: $('pd-qm').value || null,
      notes,
    };
    // Before 007 these columns don't exist: send them only when the database has them or they're set
    const plan007 = editingPlanId ? plans.find(p => p.id === editingPlanId) : null;
    const has007 = rsvpsKnown || plans.some(p => 'max_players' in p);
    if (has007 || maxPlayers != null || (plan007 && plan007.max_players != null)) base.max_players = maxPlayers;
    if (has007 || membersFirst || plan007?.members_first) base.members_first = membersFirst;

    if (new Date(times.startsAt).getTime() < Date.now() - 3600e3) {
      const ok = await Dialog.confirm({
        title: 'This start time has passed',
        message: `${fmtDate(times.startsAt)}, ${fmtTime(times.startsAt)} is in the past. Save it anyway?`,
        confirmText: 'Save anyway',
      });
      if (!ok) return;
    }

    let error;
    if (editingPlanId) {
      const plan = plans.find(p => p.id === editingPlanId);
      const st = plan ? planStatusOf(plan) : 'planned';
      if (st === 'running' || st === 'done') return toast('This session has already started — it can no longer be edited', 'warning');
      ({ error } = await sb.from('session_plans')
        .update({ ...base, starts_at: times.startsAt, ends_at: times.endsAt }).eq('id', editingPlanId));
    } else {
      const rows = OwnerLib.weeklyDates(date, $('pd-repeat').value).map(d => {
        const t = OwnerLib.buildPlanTimes(d, startT, endT);
        return { ...base, starts_at: t.startsAt, ends_at: t.endsAt };
      });
      ({ error } = await sb.from('session_plans').insert(rows));
      if (!error) toast(rows.length > 1 ? `${rows.length} weekly sessions planned` : `${title} planned`, 'success');
    }
    if (error) {
      const needs007 = /max_players|members_first/.test(`${error.message || ''} ${error.details || ''}`);
      return toast(needs007
        ? 'Player limits need the database update — run supabase/007_player_accounts_and_rsvp.sql, or clear the limit and “Members get first spots”'
        : `Could not save the plan: ${errText(error, SQL_006)}`, 'error');
    }
    if (editingPlanId) toast('Plan updated', 'success');
    closePlanDialog();
    await loadPlans();
  }

  function editPlan(id, { copy = false } = {}) {
    const p = plans.find(x => x.id === id);
    if (!p) return;
    if (!copy) {
      if (!planSessionsKnown) return toast('Could not check whether it has started — refresh and try again', 'warning');
      const st = planStatusOf(p);
      if (st === 'running' || st === 'done') {
        return toast(st === 'running' ? 'This session is running — change it from the Queue Manager' : 'This session is over — correct its hours or rate in Sessions', 'warning');
      }
    }
    openPlanDialog(p, { copy });
  }

  async function setPlanCancelled(id, cancelled) {
    const p = plans.find(x => x.id === id);
    if (!p) return;
    const st = planStatusOf(p);
    if (st === 'running' || st === 'done') return toast('This session has already started', 'warning');
    if (cancelled) {
      const ok = await Dialog.confirm({
        title: `Cancel "${p.title}"?`,
        message: `${clubName(p.club_id)}, ${fmtDate(p.starts_at)} ${fmtTime(p.starts_at)}. Players see it as cancelled and it can't be started. You can restore it later.`,
        confirmText: 'Cancel session', cancelText: 'Keep it', danger: true,
      });
      if (!ok) return;
    }
    const { error } = await sb.from('session_plans').update({ cancelled }).eq('id', id);
    if (error) return toast(`Could not update: ${errText(error, SQL_006)}`, 'error');
    toast(cancelled ? 'Session cancelled' : 'Session restored', 'info');
    await loadPlans();
  }

  async function deletePlan(id) {
    const p = plans.find(x => x.id === id);
    if (!p) return;
    if (!planSessionsKnown) return toast('Could not check whether it has started — refresh and try again', 'warning');
    const st = planStatusOf(p);
    if (st === 'running' || st === 'done') return toast('This session was started — it can\'t be deleted', 'warning');
    const ok = await Dialog.confirm({
      title: `Delete "${p.title}"?`,
      message: `${clubName(p.club_id)}, ${fmtDate(p.starts_at)} ${fmtTime(p.starts_at)}.`,
      note: 'To keep it visible as cancelled, use Cancel instead.',
      confirmText: 'Delete', danger: true,
    });
    if (!ok) return;
    const { error } = await sb.from('session_plans').delete().eq('id', id);
    if (error) return toast(`Could not delete: ${errText(error, SQL_006)}`, 'error');
    toast('Plan deleted', 'info');
    await loadPlans();
  }

  // ── Who's going (RSVP list of a plan) ───────────────
  async function openRsvps(planId) {
    const p = plans.find(x => x.id === planId);
    if (!p) return;
    rsvpPlanId = planId;
    rsvpList = [];
    $('rsvp-title').textContent = `Who's going — ${p.title}`;
    $('rsvp-body').innerHTML = '<tr><td colspan="5">Loading…</td></tr>';
    renderRsvpMeta();
    $('rsvp-dialog').classList.add('open');
    await loadRsvpList();
  }

  function renderRsvpMeta() {
    const p = plans.find(x => x.id === rsvpPlanId);
    if (!p) return;
    $('rsvp-meta').textContent = `${clubName(p.club_id)} · ${fmtDate(p.starts_at)} ${fmtTime(p.starts_at)} · ${rsvpSummary(p)}`
      + (p.max_players ? '' : ' · no player limit')
      + (p.members_first ? ' · members get first spots' : '');
  }

  async function loadRsvpList() {
    const planId = rsvpPlanId;
    const { data, error } = await sb.rpc('plan_rsvp_list', { p_plan_id: planId });
    if (planId !== rsvpPlanId) return; // closed or switched meanwhile
    if (error) {
      $('rsvp-body').innerHTML = `<tr><td colspan="5">Could not load the list: ${esc(errText(error, SQL_007))}</td></tr>`;
      return;
    }
    rsvpList = data || [];
    rsvpCountByPlan.set(planId, rsvpList.length); // keep the schedule's count in step
    renderRsvpMeta();
    renderPlans();
    $('rsvp-body').innerHTML = rsvpList.map(r => `
      <tr>
        <td class="num">${esc(r.list_position)}</td>
        <td>${r.is_member ? '<span title="Member">⭐</span> ' : ''}${esc(r.name)}</td>
        <td><span class="badge owner-st-${r.status === 'going' ? 'active' : 'expiring'}">${esc(r.status === 'going' ? 'going' : 'waitlist')}</span></td>
        <td class="owner-sub">${r.rsvp_at ? `${esc(fmtDate(r.rsvp_at))} ${esc(fmtTime(r.rsvp_at))}` : ''}</td>
        <td><button class="icon-btn" data-action="remove-rsvp" data-id="${esc(r.player_id)}" title="Remove from the list">×</button></td>
      </tr>`).join('')
      || '<tr><td colspan="5">Nobody has signed up yet.</td></tr>';
  }

  function closeRsvps() {
    rsvpPlanId = null;
    rsvpList = [];
    $('rsvp-dialog').classList.remove('open');
  }

  async function removeRsvp(playerId) {
    const planId = rsvpPlanId;
    const r = rsvpList.find(x => x.player_id === playerId);
    const p = plans.find(x => x.id === planId);
    if (!r || !p) return;
    const ok = await Dialog.confirm({
      title: `Remove ${r.name}?`,
      message: `They are taken off the list for "${p.title}" (${fmtDate(p.starts_at)}).`,
      note: r.status === 'going' && p.max_players ? 'The first person on the waitlist gets their spot.' : undefined,
      confirmText: 'Remove', danger: true,
    });
    if (!ok) return;
    const { error } = await sb.from('session_rsvps').delete().eq('plan_id', planId).eq('player_id', playerId);
    if (error) return toast(`Could not remove: ${errText(error, SQL_007)}`, 'error');
    toast(`${r.name} removed`, 'info');
    if (rsvpPlanId === planId) await loadRsvpList();
  }

  // ── Court rent tab ──────────────────────────────────
  function renderBalances() {
    const tot = clubs.reduce((a, c) => ({
      charged: a.charged + c.rentCharged, paid: a.paid + c.rentPaid, owed: a.owed + Math.max(0, c.owed),
    }), { charged: 0, paid: 0, owed: 0 });
    $('rent-totals').innerHTML = [
      [money(tot.charged), 'Rent charged (all time)', ''],
      [money(tot.paid), 'Paid', 'money-paid'],
      [money(tot.owed), 'Owed now', 'money-owed'],
    ].map(([v, l, cls]) => `<div class="stat-card"><div class="stat-value ${cls}">${esc(v)}</div><div class="stat-label">${esc(l)}</div></div>`).join('');

    $('balances-body').innerHTML = clubs.map(c => `
      <tr>
        <td><strong>${esc(c.name)}</strong> <span class="owner-code">${esc(c.code)}</span></td>
        <td class="num">${esc(money(c.courtRate))}</td>
        <td class="num">${c.sessionCount}</td>
        <td class="num">${esc(money(c.rentCharged))}</td>
        <td class="num money-paid">${esc(money(c.rentPaid))}</td>
        <td class="num ${c.owed > 0.005 ? 'money-owed' : ''}">${esc(money(c.owed))}</td>
      </tr>`).join('')
      + (clubs.length > 1 ? `<tr class="owner-total"><td>Total</td><td></td><td></td>
          <td class="num">${esc(money(tot.charged))}</td><td class="num">${esc(money(tot.paid))}</td>
          <td class="num">${esc(money(tot.owed))}</td></tr>` : '')
      || '<tr><td colspan="6">No clubs yet.</td></tr>';
  }

  function renderRentPayments() {
    $('rent-payments-body').innerHTML = rentPayments.map(p => `
      <tr>
        <td>${esc(new Date(`${p.paid_on}T00:00:00`).toLocaleDateString())}</td>
        <td>${esc(clubName(p.club_id))}</td>
        <td class="num money-paid">${esc(money(p.amount))}</td>
        <td>${esc(p.note || '')}</td>
        <td><button class="icon-btn" data-action="delete-rent-payment" data-id="${esc(p.id)}" title="Delete this payment">×</button></td>
      </tr>`).join('')
      || '<tr><td colspan="5">No payments recorded yet.</td></tr>';
  }

  async function recordRentPayment(e) {
    e.preventDefault();
    const clubId = $('rp-club').value;
    const amount = Number($('rp-amount').value);
    const paidOn = $('rp-date').value || today();
    const note = $('rp-note').value.trim() || null;
    if (!clubId) return toast('Create a club first', 'warning');
    if (!(amount > 0)) return toast('Enter an amount above 0', 'warning');
    const { error } = await sb.from('club_rent_payments').insert({ club_id: clubId, amount, paid_on: paidOn, note });
    if (error) return toast(`Could not record: ${errText(error)}`, 'error');
    $('rp-amount').value = '';
    $('rp-note').value = '';
    toast(`${money(amount)} from ${clubName(clubId)} recorded`, 'success');
    await Promise.all([loadClubs(), loadRentPayments()]);
  }

  async function deleteRentPayment(id) {
    const p = rentPayments.find(x => x.id === id);
    if (!p) return;
    const ok = await Dialog.confirm({
      title: 'Delete this payment?',
      message: `${money(p.amount)} from ${clubName(p.club_id)} on ${new Date(`${p.paid_on}T00:00:00`).toLocaleDateString()}. The club will owe this amount again.`,
      confirmText: 'Delete', danger: true,
    });
    if (!ok) return;
    const { error } = await sb.from('club_rent_payments').delete().eq('id', id);
    if (error) return toast(`Could not delete: ${errText(error)}`, 'error');
    await Promise.all([loadClubs(), loadRentPayments()]);
  }

  // ── UI wiring ───────────────────────────────────────
  function setupCurrency() {
    const sel = $('currency-select');
    const list = Money.CURRENCIES.some(c => c.code === currency)
      ? Money.CURRENCIES : [{ code: currency, label: currency }, ...Money.CURRENCIES];
    sel.innerHTML = list.map(c => `<option value="${esc(c.code)}">${esc(c.label)}</option>`).join('');
    sel.value = currency;
    sel.addEventListener('change', () => {
      currency = Money.normalize(sel.value);
      localStorage.setItem(CURRENCY_KEY, currency);
      renderClubs(); renderSessions(); renderBalances(); renderRentPayments(); renderMembers(); renderPlans();
    });
  }

  function switchTab(tab) {
    document.querySelectorAll('.tab-btn').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
    document.querySelectorAll('.tab-panel').forEach(p => p.classList.toggle('active', p.id === `tab-${tab}`));
  }

  const ACTIONS = {
    'sign-out': () => signOut(),
    'sign-up': () => signUp(),
    'refresh': async () => { await refresh(); toast('Up to date', 'info'); },
    'remove-qm': el => removeQm(el.dataset.club, el.dataset.user, el.dataset.email),
    'delete-club': el => deleteClub(el.dataset.club),
    'edit-session': el => openSessionEdit(el.dataset.id),
    'ai-summary': el => openAiSummary(el.dataset.id),
    'ai-rewrite': () => loadAiSummary(true),
    'ai-copy-post': () => copyAiPost(),
    'close-ai': () => { aiSession = null; $('ai-dialog').classList.remove('open'); },
    'close-session-edit': () => closeSessionEdit(),
    'delete-session': () => deleteSession(),
    'clear-session-filters': () => { $('ses-filter-club').value = ''; $('ses-filter-month').value = ''; loadSessions(); },
    'export-sessions': () => exportSessions(),
    'delete-rent-payment': el => deleteRentPayment(el.dataset.id),
    'offer-add-plan': el => addOfferPlanRow(el),
    'offer-remove-plan': el => removeOfferPlanRow(el),
    'offer-remove': el => removeOffer(el),
    'reset-membership-form': () => resetMembershipForm(),
    'renew-membership': el => renewMembership(el.dataset.id),
    'end-membership': el => endMembershipToday(el.dataset.id),
    'delete-membership': el => deleteMembership(el.dataset.id),
    'new-plan': () => openPlanDialog(null),
    'edit-plan': el => editPlan(el.dataset.id),
    'copy-plan': el => editPlan(el.dataset.id, { copy: true }),
    'close-plan': () => closePlanDialog(),
    'show-rsvps': el => openRsvps(el.dataset.id),
    'close-rsvps': () => closeRsvps(),
    'remove-rsvp': el => removeRsvp(el.dataset.id),
    'cancel-plan': el => setPlanCancelled(el.dataset.id, true),
    'restore-plan': el => setPlanCancelled(el.dataset.id, false),
    'delete-plan': el => deletePlan(el.dataset.id),
  };

  function bindUI() {
    document.addEventListener('click', e => {
      const tabBtn = e.target.closest('.tab-btn');
      if (tabBtn) return switchTab(tabBtn.dataset.tab);
      const el = e.target.closest('[data-action]');
      if (el && ACTIONS[el.dataset.action]) ACTIONS[el.dataset.action](el);
    });
    document.addEventListener('submit', e => {
      const form = e.target;
      if (form.dataset.form === 'club') { e.preventDefault(); saveClub(form); }
      else if (form.dataset.form === 'add-qm') { e.preventDefault(); addQm(form); }
      else if (form.dataset.form === 'offer') { e.preventDefault(); saveOffer(form); }
    });
    document.addEventListener('input', e => {
      const offerForm = e.target.closest?.('form[data-form="offer"]');
      if (offerForm) updateOfferPreview(offerForm);
    });
    // Remember which offer editors are open across re-renders; fill the preview when opened
    document.addEventListener('toggle', e => {
      const d = e.target;
      if (!d.matches?.('details.owner-offer')) return;
      if (d.open) {
        openOffers.add(d.dataset.club);
        const form = d.querySelector('form[data-form="offer"]');
        if (form) updateOfferPreview(form);
      } else openOffers.delete(d.dataset.club);
    }, true);
    $('signin-form').addEventListener('submit', signIn);
    $('new-club-form').addEventListener('submit', createClub);
    $('rent-payment-form').addEventListener('submit', recordRentPayment);
    $('session-edit-form').addEventListener('submit', saveSessionEdit);
    $('session-edit-dialog').addEventListener('click', e => { if (e.target.id === 'session-edit-dialog') closeSessionEdit(); });
    $('se-hours').addEventListener('input', updateSessionPreview);
    $('se-rate').addEventListener('input', updateSessionPreview);
    $('ses-filter-club').addEventListener('change', loadSessions);
    $('ses-filter-month').addEventListener('change', loadSessions);
    // Members
    $('mem-filter-club').addEventListener('change', () => {
      const clubId = $('mem-filter-club').value;
      if (clubId && $('mf-club').value !== clubId) { $('mf-club').value = clubId; onMembershipClubChange(); }
      renderMembers();
    });
    $('mem-filter-status').addEventListener('change', renderMembers);
    $('membership-form').addEventListener('submit', addMembership);
    $('mf-club').addEventListener('change', onMembershipClubChange);
    $('mf-plan').addEventListener('change', updateMembershipEnd);
    $('mf-start').addEventListener('change', updateMembershipEnd);
    // Schedule
    $('plan-filter-club').addEventListener('change', loadPlans);
    $('plan-form').addEventListener('submit', savePlan);
    $('plan-dialog').addEventListener('click', e => { if (e.target.id === 'plan-dialog') closePlanDialog(); });
    $('rsvp-dialog').addEventListener('click', e => { if (e.target.id === 'rsvp-dialog') closeRsvps(); });
    $('pd-kind').addEventListener('change', applyKindPresets);
    $('pd-club').addEventListener('change', () => { renderQmOptions($('pd-club').value, $('pd-qm').value); updatePlanPreview(); });
    for (const id of ['pd-date', 'pd-start', 'pd-end', 'pd-courts', 'pd-repeat']) {
      $(id).addEventListener('input', updatePlanPreview);
      $(id).addEventListener('change', updatePlanPreview);
    }
    // Suggest a code from the name until the owner types one
    let codeTouched = false;
    const codeSeed = Math.random(); // same digits while typing the name
    $('nc-code').addEventListener('input', e => {
      codeTouched = e.target.value !== '';
      e.target.value = OwnerLib.normalizeCode(e.target.value);
    });
    $('nc-name').addEventListener('input', e => {
      if (!codeTouched) $('nc-code').value = e.target.value.trim() ? OwnerLib.suggestCode(e.target.value, () => codeSeed) : '';
    });
    $('new-club-form').addEventListener('reset', () => { codeTouched = false; });
    document.addEventListener('keydown', e => {
      // An app dialog (Dialog.confirm) on top handles its own Escape first
      if (e.key !== 'Escape' || e.defaultPrevented || document.querySelector('.app-dialog-overlay')) return;
      if (editingSession) closeSessionEdit();
      if (planDialogOpen) closePlanDialog();
      if (rsvpPlanId) closeRsvps();
    });
  }

  function toast(message, type = 'info') {
    const container = $('toast-container');
    const el = document.createElement('div');
    el.className = `toast toast-${type}`;
    el.textContent = message;
    container.appendChild(el);
    setTimeout(() => el.classList.add('show'), 10);
    setTimeout(() => {
      el.classList.remove('show');
      setTimeout(() => el.remove(), 300);
    }, 3000);
  }

  document.addEventListener('DOMContentLoaded', init);
  return { refresh };
})();
