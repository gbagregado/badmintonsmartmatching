/**
 * Player Stats — pure calculations for the player app's member perks
 * (detailed play history) and the walk-in → member pitch.
 *
 * Matches are rows of the matches table ({ team_a, team_b, winner 'A'|'B',
 * started_at, ended_at }); the app may add _duration (ms) and _cal (kcal),
 * which are used when present. Nothing here touches the DOM or the network.
 */
const PlayerStats = (() => {

  /** { played, won, lost, partners[], opponents[] } for one player in one match. */
  function outcome(playerId, m) {
    const a = m?.team_a || [], b = m?.team_b || [];
    const inA = a.includes(playerId), inB = b.includes(playerId);
    if (!inA && !inB) return { played: false, won: false, lost: false, partners: [], opponents: [] };
    const won  = (inA && m.winner === 'A') || (inB && m.winner === 'B');
    const lost = (inA && m.winner === 'B') || (inB && m.winner === 'A');
    return {
      played: true, won, lost,
      partners:  (inA ? a : b).filter(id => id && id !== playerId),
      opponents: (inA ? b : a).filter(Boolean),
    };
  }

  const pct = (wins, games) => (games > 0 ? Math.round((wins / games) * 100) : 0);
  const durationMs = m => (m._duration > 0 ? m._duration
    : (m.ended_at && m.started_at ? Math.max(0, new Date(m.ended_at) - new Date(m.started_at)) : 0));
  const when = m => new Date(m.ended_at || m.started_at);

  function tally(playerId, matches, pick) {
    const map = new Map();
    for (const m of matches || []) {
      const o = outcome(playerId, m);
      if (!o.played) continue;
      for (const id of pick(o)) {
        const t = map.get(id) || { id, games: 0, wins: 0, losses: 0 };
        t.games++;
        if (o.won) t.wins++;
        if (o.lost) t.losses++;
        map.set(id, t);
      }
    }
    return [...map.values()]
      .map(t => ({ ...t, winPct: pct(t.wins, t.games) }))
      .sort((x, y) => y.games - x.games || y.wins - x.wins);
  }

  /** Each partner: games together, wins, losses, win % — most games first. */
  function partnerStats(playerId, matches) { return tally(playerId, matches, o => o.partners); }

  /** Each opponent faced: games, wins (mine), losses (mine), win % — most games first. */
  function opponentStats(playerId, matches) { return tally(playerId, matches, o => o.opponents); }

  /** Highest win % with at least minGames together (ties → more games). */
  function bestPartner(stats, minGames = 2) {
    const c = (stats || []).filter(s => s.games >= minGames);
    if (!c.length) return null;
    return c.reduce((best, s) => (s.winPct > best.winPct || (s.winPct === best.winPct && s.games > best.games) ? s : best));
  }

  /** Lowest win % against, with at least minGames (ties → more games); null if never lost to anyone. */
  function toughestOpponent(stats, minGames = 2) {
    const c = (stats || []).filter(s => s.games >= minGames && s.losses > 0);
    if (!c.length) return null;
    return c.reduce((worst, s) => (s.winPct < worst.winPct || (s.winPct === worst.winPct && s.games > worst.games) ? s : worst));
  }

  const pad = n => String(n).padStart(2, '0');
  /** Local-time keys so a late game counts on the night it was played. */
  const monthKey = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
  const dayKey = d => `${monthKey(d)}-${pad(d.getDate())}`;

  function groupBy(playerId, matches, keyOf) {
    const map = new Map();
    for (const m of matches || []) {
      const o = outcome(playerId, m);
      if (!o.played) continue;
      const key = keyOf(when(m));
      const g = map.get(key) || { key, games: 0, wins: 0, losses: 0, minutes: 0, calories: 0, partners: new Set() };
      g.games++;
      if (o.won) g.wins++;
      if (o.lost) g.losses++;
      g.minutes += durationMs(m) / 60000;
      g.calories += Number(m._cal) || 0;
      o.partners.forEach(id => g.partners.add(id));
      map.set(key, g);
    }
    return [...map.values()]
      .map(g => ({ ...g, minutes: Math.round(g.minutes), calories: Math.round(g.calories), winPct: pct(g.wins, g.games), partners: [...g.partners] }))
      .sort((x, y) => (x.key < y.key ? 1 : x.key > y.key ? -1 : 0));
  }

  /** Month by month (newest first): key 'YYYY-MM', games, wins, losses, minutes, calories, winPct. */
  function monthly(playerId, matches) {
    return groupBy(playerId, matches, monthKey).map(({ partners, ...g }) => g);
  }

  /** Per visit = per day (newest first): key 'YYYY-MM-DD', games, wins, losses, minutes, calories, winPct, partners[]. */
  function byDay(playerId, matches) { return groupBy(playerId, matches, dayKey); }

  /** From [{ rating, recorded_at }] (oldest first): start, now, change, peak, low, points. */
  function ratingTrend(history) {
    const pts = (history || []).map(h => Number(h.rating)).filter(Number.isFinite);
    if (!pts.length) return null;
    return {
      start: pts[0], now: pts[pts.length - 1], change: pts[pts.length - 1] - pts[0],
      peak: Math.max(...pts), low: Math.min(...pts), points: pts.length,
    };
  }

  /** 'YYYY-MM-DD' → local Date at midnight (null if invalid). */
  function parseDate(s) {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s || ''));
    return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
  }

  /** Whole days from today to a 'YYYY-MM-DD' date (0 = today, negative = past); null if invalid. */
  function daysUntil(dateStr, now = new Date()) {
    const d = parseDate(dateStr);
    if (!d) return null;
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    return Math.round((d - today) / 86400000);
  }

  /** The offer JSON written by the owner, cleaned up; null when there is nothing to show. */
  function cleanOffer(offer) {
    if (!offer || typeof offer !== 'object' || Array.isArray(offer)) return null;
    const str = v => (typeof v === 'string' ? v.trim() : '');
    const clean = {
      headline: str(offer.headline),
      perks: Array.isArray(offer.perks) ? offer.perks.map(str).filter(Boolean) : [],
      plans: Array.isArray(offer.plans)
        ? offer.plans
          .filter(p => p && typeof p === 'object' && str(p.name))
          .map(p => ({ name: str(p.name), price: Number.isFinite(Number(p.price)) && p.price !== null && p.price !== '' ? Number(p.price) : null }))
        : [],
      how_to_join: str(offer.how_to_join),
    };
    return clean.headline || clean.perks.length || clean.plans.length || clean.how_to_join ? clean : null;
  }

  /**
   * What to tell a walk-in: 'savings' when they paid more in entrance than
   * members would have (and came at least twice), else 'offer' when the club
   * has one, else null.
   */
  function memberPitch(summary, offer) {
    const paid = Number(summary?.entrance_paid) || 0;
    const memberPrice = Number(summary?.member_price) || 0;
    const visits = Number(summary?.sessions_attended) || 0;
    if (summary && visits >= 2 && paid > memberPrice) {
      return { type: 'savings', paid, memberPrice, visits, games: Number(summary.games_played) || 0 };
    }
    return cleanOffer(offer) ? { type: 'offer' } : null;
  }

  return {
    outcome, partnerStats, opponentStats, bestPartner, toughestOpponent,
    monthly, byDay, ratingTrend, parseDate, daysUntil, cleanOffer, memberPitch,
  };
})();
