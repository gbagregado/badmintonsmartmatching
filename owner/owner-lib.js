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

  // ── Dates as YYYY-MM-DD strings (calendar days, no time zone) ──
  const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
  function parseISODate(s) {
    const m = ISO_DATE.exec(s || '');
    if (!m) return null;
    const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
    return d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]) ? d : null;
  }
  const isoOf = d => d.toISOString().slice(0, 10);
  function addDaysISO(iso, n) {
    const d = parseISODate(iso);
    if (!d) return null;
    d.setUTCDate(d.getUTCDate() + n);
    return isoOf(d);
  }

  // ── Memberships ──
  const MEMBERSHIP_PLANS = ['6 months', '1 year'];
  const EXPIRING_DAYS = 14;

  /** "6 months" → 6, "1 year" → 12, "Custom" → null */
  function planMonths(plan) {
    const s = String(plan || '').trim().toLowerCase();
    let m = /^(\d{1,2})\s*(months?|mos?)$/.exec(s);
    if (m) return Number(m[1]) || null;
    m = /^(\d{1,2})\s*(years?|yrs?)$/.exec(s);
    if (m) return Number(m[1]) * 12 || null;
    return null;
  }

  /**
   * Last day of a membership: start + N months − 1 day ("2026-01-01", "6 months"
   * → "2026-06-30"). When the start day doesn't exist in the end month
   * (Aug 31 + 6 months) it runs to that month's last day. null for Custom.
   */
  function planEndDate(startISO, plan) {
    const months = planMonths(plan);
    const d = parseISODate(startISO);
    if (!months || !d) return null;
    const y = d.getUTCFullYear(), mo = d.getUTCMonth() + months, day = d.getUTCDate();
    const lastDay = new Date(Date.UTC(y, mo + 1, 0)).getUTCDate();
    return isoOf(new Date(Date.UTC(y, mo, day > lastDay ? lastDay : day - 1)));
  }

  /** 'upcoming' | 'expired' | 'expiring' (ends within 14 days) | 'active' */
  function membershipStatus(m, todayISO) {
    if (m.starts_on > todayISO) return 'upcoming';
    if (m.ends_on < todayISO) return 'expired';
    if (m.ends_on <= addDaysISO(todayISO, EXPIRING_DAYS)) return 'expiring';
    return 'active';
  }

  const memberKey = m => `${m.club_id}|${m.player_id}`;
  /** club|player → latest ends_on across all their memberships */
  function latestEnds(list) {
    const out = new Map();
    for (const m of list) {
      const k = memberKey(m);
      if (!out.has(k) || m.ends_on > out.get(k)) out.set(k, m.ends_on);
    }
    return out;
  }

  /** A renewal starts the day after the member's latest end, or today if that's passed. */
  function renewalStart(list, clubId, playerId, todayISO) {
    const latest = latestEnds(list).get(`${clubId}|${playerId}`);
    return latest && latest >= todayISO ? addDaysISO(latest, 1) : todayISO;
  }

  /**
   * Members (distinct club+player) active today, those whose membership ends
   * within 14 days with no renewal after it, and income (amount_paid) of
   * memberships created in monthISO ("2026-12") and all time.
   */
  function membershipTotals(list, todayISO, monthISO) {
    const latest = latestEnds(list);
    const active = new Set(), expiring = new Set();
    let monthIncome = 0, allTimeIncome = 0, monthCount = 0;
    for (const m of list) {
      const st = membershipStatus(m, todayISO);
      const k = memberKey(m);
      if (st === 'active' || st === 'expiring') active.add(k);
      if (st === 'expiring' && latest.get(k) === m.ends_on) expiring.add(k);
      const paid = Number(m.amount_paid) || 0;
      allTimeIncome += paid;
      if (m.created_at) {
        const c = new Date(m.created_at);
        const ym = `${c.getFullYear()}-${String(c.getMonth() + 1).padStart(2, '0')}`;
        if (ym === monthISO) { monthIncome += paid; monthCount++; }
      }
    }
    return {
      active: active.size, expiring: expiring.size, monthCount,
      monthIncome: round2(monthIncome), allTimeIncome: round2(allTimeIncome),
    };
  }

  // ── Membership offer (clubs.member_offer) ──
  const OFFER_LIMITS = { headline: 80, perks: 8, perk: 100, plans: 4, planName: 40, howToJoin: 200 };

  /**
   * Form input → {"headline", "perks": [..], "plans": [{name, price}], "how_to_join"}
   * trimmed and capped, or null when there's nothing to show. Perks may be an
   * array or text with one perk per line; a plan needs a name.
   */
  function normalizeOffer(input) {
    const o = input || {};
    const text = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max).trim();
    const perkList = Array.isArray(o.perks) ? o.perks : String(o.perks ?? '').split(/\r?\n/);
    const perks = perkList.map(p => text(p, OFFER_LIMITS.perk)).filter(Boolean).slice(0, OFFER_LIMITS.perks);
    const plans = (Array.isArray(o.plans) ? o.plans : [])
      .map(p => {
        const price = Number(p?.price);
        return { name: text(p?.name, OFFER_LIMITS.planName), price: Number.isFinite(price) && price > 0 ? round2(price) : 0 };
      })
      .filter(p => p.name)
      .slice(0, OFFER_LIMITS.plans);
    const offer = {
      headline: text(o.headline, OFFER_LIMITS.headline),
      perks,
      plans,
      how_to_join: String(o.how_to_join ?? '').trim().slice(0, OFFER_LIMITS.howToJoin).trim(),
    };
    return offer.headline || perks.length || plans.length || offer.how_to_join ? offer : null;
  }

  // ── Session plans ──
  const PLAN_KINDS = [
    { value: 'open', label: 'Open play' },
    { value: 'members', label: 'Members only' },
    { value: 'tournament', label: 'Small tournament' },
    { value: 'clinic', label: 'Clinic' },
    { value: 'other', label: 'Other' },
  ];
  const kindLabel = k => PLAN_KINDS.find(x => x.value === k)?.label || 'Other';

  /** Checkbox presets when the kind changes (keys left out stay as they are). */
  function kindPresets(kind) {
    if (kind === 'open') return { membersOnly: false, autoMatch: true };
    if (kind === 'members') return { membersOnly: true };
    if (kind === 'tournament' || kind === 'clinic') return { autoMatch: false };
    return {};
  }

  const MISSED_AFTER_MS = 12 * 3600 * 1000;
  /**
   * 'running' | 'done' | 'cancelled' | 'missed' (started >12h ago in theory,
   * never in practice) | 'planned'. sessionsForPlan: sessions rows with plan_id = plan.id.
   */
  function planStatus(plan, sessionsForPlan, nowMs) {
    const ses = sessionsForPlan || [];
    if (ses.some(s => !s.ended_at)) return 'running';
    if (ses.length) return 'done';
    if (plan.cancelled) return 'cancelled';
    if (new Date(plan.starts_at).getTime() + MISSED_AFTER_MS < nowMs) return 'missed';
    return 'planned';
  }

  /**
   * Local date + "HH:MM" times → ISO timestamps. An end at or before the
   * start is taken as after midnight (next day). End may be blank (null).
   * Returns null when the date or start is invalid or end equals start.
   */
  function buildPlanTimes(dateISO, startHHMM, endHHMM) {
    const d = parseISODate(dateISO);
    const hm = s => {
      const m = /^(\d{1,2}):(\d{2})/.exec(s || '');
      return m && Number(m[1]) < 24 && Number(m[2]) < 60 ? [Number(m[1]), Number(m[2])] : null;
    };
    const st = hm(startHHMM);
    if (!d || !st) return null;
    const y = d.getUTCFullYear(), mo = d.getUTCMonth(), day = d.getUTCDate();
    const start = new Date(y, mo, day, st[0], st[1]);
    if (!endHHMM) return { startsAt: start.toISOString(), endsAt: null };
    const en = hm(endHHMM);
    if (!en || (en[0] === st[0] && en[1] === st[1])) return null;
    const overnight = en[0] * 60 + en[1] < st[0] * 60 + st[1];
    const end = new Date(y, mo, day + (overnight ? 1 : 0), en[0], en[1]);
    return { startsAt: start.toISOString(), endsAt: end.toISOString() };
  }

  /** "2026-12-20", 3 → ["2026-12-20", "2026-12-27", "2027-01-03"] (1–12 weeks). */
  function weeklyDates(dateISO, weeks) {
    if (!parseISODate(dateISO)) return [];
    const n = Math.min(12, Math.max(1, Math.floor(Number(weeks)) || 1));
    return Array.from({ length: n }, (_, i) => addDaysISO(dateISO, i * 7));
  }

  /** RSVPs → spots: up to max_players are going, the rest wait. No limit (null/0) = all going. */
  function rsvpCounts(count, maxPlayers) {
    const n = Math.max(0, Math.floor(Number(count)) || 0);
    const max = Math.floor(Number(maxPlayers)) || 0;
    if (maxPlayers == null || max <= 0) return { going: n, waitlist: 0 };
    return { going: Math.min(n, max), waitlist: Math.max(0, n - max) };
  }

  return {
    rsvpCounts,
    normalizeCode, isValidCode, suggestCode, rent, monthRange, formatHours,
    mapSessionRow, mapClubRow, sessionTotals, toCsv, round2,
    parseISODate, addDaysISO, MEMBERSHIP_PLANS, EXPIRING_DAYS, planMonths, planEndDate,
    membershipStatus, latestEnds, renewalStart, membershipTotals,
    OFFER_LIMITS, normalizeOffer,
    PLAN_KINDS, kindLabel, kindPresets, planStatus, buildPlanTimes, weeklyDates,
  };
})();
