/**
 * Pure helpers for the court owner page (no DOM, no network), so they can be
 * unit-tested in Node.
 */
const OwnerLib = (() => {
  const round2 = n => Math.round((Number(n) || 0) * 100) / 100;

  /** What players type: 4–12 capital letters / digits (clubs.code). */
  function normalizeCode(s) {
    return String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
  }
  function isValidCode(code) { return /^[A-Z0-9]{4,12}$/.test(code); }

  /** "Smash Club" → "SMASHC" + 2 digits, e.g. "SMASHC47". */
  function suggestCode(name, rand = Math.random) {
    const letters = normalizeCode(name).replace(/[0-9]/g, '').slice(0, 6);
    const base = (letters || 'CLUB').padEnd(4, 'X');
    const digits = String(Math.floor(rand() * 90) + 10);
    return base + digits;
  }

  /** Court rent: courts × hours × rate. */
  function rent(courtCount, hours, rate) {
    return round2((Number(courtCount) || 0) * (Number(hours) || 0) * (Number(rate) || 0));
  }

  /** "2026-12" → ISO bounds [from, to) in the device's time zone; null if blank/invalid. */
  function monthRange(ym) {
    const m = /^(\d{4})-(\d{2})$/.exec(ym || '');
    if (!m) return null;
    const from = new Date(Number(m[1]), Number(m[2]) - 1, 1);
    const to = new Date(Number(m[1]), Number(m[2]), 1);
    return { from: from.toISOString(), to: to.toISOString() };
  }

  /** 3 → "3 h", 2.5 → "2.5 h", null → "—" */
  function formatHours(h) {
    if (h == null || h === '') return '—';
    return `${round2(h)} h`;
  }

  /** Map a session_rentals row. */
  function mapSessionRow(r) {
    const ended = !!r.ended_at;
    return {
      id: r.id,
      clubId: r.club_id,
      clubName: r.club_name,
      clubCode: r.club_code,
      name: r.name,
      startedAt: new Date(r.started_at).getTime(),
      endedAt: ended ? new Date(r.ended_at).getTime() : null,
      courtCount: Number(r.court_count) || 0,
      courtRate: Number(r.court_rate) || 0,
      courtHours: r.court_hours == null ? null : Number(r.court_hours),
      rent: ended ? Number(r.rent) || 0 : null,
      playerCount: Number(r.player_count) || 0,
      gameCount: Number(r.game_count) || 0,
      charged: Number(r.charged) || 0,
      collected: Number(r.collected) || 0,
    };
  }

  /** Map a club_rent_balances row. */
  function mapClubRow(r) {
    const charged = Number(r.rent_charged) || 0;
    const paid = Number(r.rent_paid) || 0;
    return {
      id: r.club_id,
      name: r.name,
      code: r.code,
      courtRate: Number(r.court_rate) || 0,
      rentCharged: charged,
      rentPaid: paid,
      owed: round2(charged - paid),
      sessionCount: Number(r.session_count) || 0,
      lastSessionAt: r.last_session_at ? new Date(r.last_session_at).getTime() : null,
      sessionOpen: !!r.session_open,
    };
  }

  /** Totals for a list of mapped sessions (rent counts ended sessions only). */
  function sessionTotals(sessions) {
    const t = { sessions: sessions.length, hours: 0, rent: 0, players: 0, games: 0, charged: 0, collected: 0, open: 0 };
    for (const s of sessions) {
      if (s.endedAt == null) t.open++;
      else { t.hours += (s.courtHours || 0) * s.courtCount; t.rent += s.rent || 0; }
      t.players += s.playerCount;
      t.games += s.gameCount;
      t.charged += s.charged;
      t.collected += s.collected;
    }
    for (const k of ['hours', 'rent', 'charged', 'collected']) t[k] = round2(t[k]);
    return t;
  }

  /** Rows → CSV text. Quotes every cell and neutralises formula-like values. */
  function toCsv(rows) {
    const cell = v => {
      const s = String(v ?? '');
      return `"${(/^[=+\-@]/.test(s) ? "'" + s : s).replace(/"/g, '""')}"`;
    };
    return rows.map(row => row.map(cell).join(',')).join('\r\n');
  }

  return {
    normalizeCode, isValidCode, suggestCode, rent, monthRange, formatHours,
    mapSessionRow, mapClubRow, sessionTotals, toCsv, round2,
  };
})();
