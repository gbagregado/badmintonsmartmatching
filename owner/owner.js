/**
 * Court owner page: clubs, their queue masters, every club's sessions and
 * the court rent each club owes. Access is enforced by the database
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

  function isMissing(error) {
    return !!error && (error.code === 'PGRST205' || error.code === 'PGRST202' || error.code === '42P01'
      || error.code === '42883' || /could not find|does not exist/i.test(error.message || ''));
  }
  function errText(error) {
    if (isMissing(error)) return 'Owner tables not set up — run supabase/004_owner.sql';
    if (error?.code === '42501' || /row-level security|permission/i.test(error?.message || '')) return 'Not allowed for this account';
    return error?.message || 'Unknown error';
  }

  // ── Start-up & auth ─────────────────────────────────
  async function init() {
    setupCurrency();
    bindUI();
    $('ses-filter-month').value = thisMonth();
    $('rp-date').value = today();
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
    await route();
  }

  // ── Loading ─────────────────────────────────────────
  async function refresh() {
    await loadClubs();
    await Promise.all([loadSessions(), loadRentPayments()]);
  }

  async function loadClubs() {
    const [bal, qms] = await Promise.all([
      sb.from('club_rent_balances').select('*').order('name'),
      sb.rpc('owner_club_qms'),
    ]);
    if (bal.error || qms.error) {
      toast(`Could not load clubs: ${errText(bal.error || qms.error)}`, 'error');
      return;
    }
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
      </div>`).join('');
  }

  function renderClubSelects() {
    const opts = clubs.map(c => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join('');
    const filter = $('ses-filter-club');
    const keep = filter.value;
    filter.innerHTML = `<option value="">All clubs</option>${opts}`;
    filter.value = clubs.some(c => c.id === keep) ? keep : '';
    const rp = $('rp-club');
    const keepRp = rp.value;
    rp.innerHTML = opts || '<option value="">No clubs</option>';
    if (clubs.some(c => c.id === keepRp)) rp.value = keepRp;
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
        <td><button class="icon-btn" data-action="edit-session" data-id="${esc(s.id)}" title="Correct hours / rate">✎</button></td>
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
      renderClubs(); renderSessions(); renderBalances(); renderRentPayments();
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
    'close-session-edit': () => closeSessionEdit(),
    'delete-session': () => deleteSession(),
    'clear-session-filters': () => { $('ses-filter-club').value = ''; $('ses-filter-month').value = ''; loadSessions(); },
    'export-sessions': () => exportSessions(),
    'delete-rent-payment': el => deleteRentPayment(el.dataset.id),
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
    });
    $('signin-form').addEventListener('submit', signIn);
    $('new-club-form').addEventListener('submit', createClub);
    $('rent-payment-form').addEventListener('submit', recordRentPayment);
    $('session-edit-form').addEventListener('submit', saveSessionEdit);
    $('session-edit-dialog').addEventListener('click', e => { if (e.target.id === 'session-edit-dialog') closeSessionEdit(); });
    $('se-hours').addEventListener('input', updateSessionPreview);
    $('se-rate').addEventListener('input', updateSessionPreview);
    $('ses-filter-club').addEventListener('change', loadSessions);
    $('ses-filter-month').addEventListener('change', loadSessions);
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
      if (e.key === 'Escape' && editingSession) closeSessionEdit();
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
