/**
 * Matchmaker Engine
 * Creates balanced matches allowing level mixing without ruining games.
 *
 * For each free court:
 *  1. Candidates: the first 12 queued players (doubles) — queue order is the
 *     main fairness rule.
 *  2. Hard rules — a line-up is skipped if:
 *     • two players in it asked not to play with each other ("prefer not to play with")
 *     • it breaks the doubles format (settings.doublesFormat, by gender):
 *         prefer-mixed  MF v MF when possible, else MM v MM / FF v FF; never uneven (MM v MF, MM v FF)
 *         mixed         MF v MF only
 *         same          MM v MM / FF v FF only
 *         any           gender ignored
 *       Players with no gender set fit any slot. Singles ignores gender unless
 *       the format is 'same'.
 *     • a player doesn't play that kind of game (their "games I play": mixed,
 *       men's/women's doubles, or both = all-rounder; with the format 'any'
 *       gender — and so game type — is ignored)
 *     • in a members-only session, a player isn't a member
 *     • its rating spread is over the level limit (600 ≈ 4 levels). The limit
 *       widens the longer someone in the group has waited (+100 per 5 min past
 *       15 min), and anyone at the front who has waited 20+ min must be in the
 *       next game that fits them — so a player whose level nobody else in the
 *       queue matches still gets a game.
 *  3. Score what's left (lower = better): team balance (relaxed by the
 *     challenge factor), wait time and games played this session, variety
 *     (repeat partners, repeat opponents, the same four again), win streaks,
 *     under prefer-mixed a small penalty for a non-mixed game, a small penalty
 *     per all-rounder not getting their top-priority game type, and mixing
 *     "friendly" with "competitive" players. Competitive games weigh team
 *     balance more.
 *  If nothing in the first 12 fits, it looks further down the queue and drops
 *  the level limit, but never the format or "prefer not to play with" rules —
 *  then the court waits for the queue master.
 */
const Matchmaker = (() => {

  // Max rating spread in a single match (1 level ≈ 150 rating)
  const MAX_RATING_GAP = 600;
  // Level limit widens by GAP_STEP for every GAP_EVERY_MIN minutes waited past GAP_AFTER_MIN
  const GAP_AFTER_MIN = 15;
  const GAP_EVERY_MIN = 5;
  const GAP_STEP = 100;
  // Whoever has waited this long (the longest waiter at the front) goes in the next game that fits them
  const PRIORITY_AFTER_MIN = 20;

  const RECENT_MATCHES = 20;          // look-back for variety
  const PARTNER_REPEAT_PENALTY = 150; // per earlier game together on the same team
  const OPPONENT_REPEAT_PENALTY = 40; // per earlier game against each other
  const SAME_GROUP_PENALTY = 100;     // 3+ of these players played together recently
  const NON_MIXED_PENALTY = 40;       // prefer-mixed: an all-men / all-women game ranks lower
  const PRIORITY_MISS_PENALTY = 12;   // per all-rounder whose top-priority game type this isn't
  const STYLE_CLASH_PENALTY = 30;     // friendly and competitive players in one game
  const COMPETITIVE_BALANCE = 1.5;    // team-balance weight × this when the game is competitive

  const FORMATS = ['prefer-mixed', 'mixed', 'same', 'any'];

  /** Allowed rating spread for a group whose longest waiter has waited `waitMins`. */
  function allowedGap(waitMins) {
    const over = Math.max(0, (Number(waitMins) || 0) - GAP_AFTER_MIN);
    return MAX_RATING_GAP + Math.floor(over / GAP_EVERY_MIN) * GAP_STEP;
  }

  // ── Gender ──────────────────────────────────────────
  const genderOf = p => (p?.gender === 'M' || p?.gender === 'F' ? p.gender : null);

  /** A team can be one man + one woman (unknowns fill in). */
  const canBeMixedTeam = team => {
    const [a, b] = team.map(genderOf);
    return !(a && a === b);
  };
  /** All players can be the same gender (unknowns fill in). */
  const canBeSameGender = players => new Set(players.map(genderOf).filter(Boolean)).size <= 1;

  /**
   * Does this line-up fit the format?
   * @param {object[]} teamA players
   * @param {object[]} teamB players
   * @returns {{ok: boolean, mixed: boolean}} mixed = it can be a mixed game
   */
  /** A player's game types: ['mixed'] / ['same'] / null = all-rounder. */
  const plays = (p, type) => !Array.isArray(p?.gameTypes) || p.gameTypes.length !== 1 || p.gameTypes[0] === type;

  function formatFit(teamA, teamB, format = 'prefer-mixed') {
    const all = [...teamA, ...teamB];
    if (teamA.length === 1) { // singles
      return { ok: format !== 'same' || canBeSameGender(all), mixed: false, types: [] };
    }
    if (format === 'any') return { ok: true, mixed: canBeMixedTeam(teamA) && canBeMixedTeam(teamB), types: [] };
    // Game types this line-up can be, allowed by the format and played by all four
    const types = [];
    if (format !== 'same' && canBeMixedTeam(teamA) && canBeMixedTeam(teamB) && all.every(p => plays(p, 'mixed'))) {
      types.push('mixed');
    }
    if (format !== 'mixed' && canBeSameGender(all) && all.every(p => plays(p, 'same'))) types.push('same');
    return { ok: types.length > 0, mixed: types.includes('mixed'), types };
  }

  /** "Mixed" / "Men's" / "Women's" for a doubles line-up, or '' if genders aren't all known. */
  function lineupLabel(teamA, teamB) {
    if (teamA.length !== 2) return '';
    if (teamA.some(p => !p) || teamB.some(p => !p)) return '';
    const g = [...teamA, ...teamB].map(genderOf);
    if (g.some(x => !x)) return '';
    if (g.every(x => x === 'M')) return "Men's";
    if (g.every(x => x === 'F')) return "Women's";
    if (canBeMixedTeam(teamA) && canBeMixedTeam(teamB)) return 'Mixed';
    return '';
  }

  /** Two players in the group asked not to play with each other (either way round). */
  function hasExclusion(ids, exclusions) {
    if (!exclusions) return false;
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        if ((exclusions[ids[i]] || []).includes(ids[j]) || (exclusions[ids[j]] || []).includes(ids[i])) return true;
      }
    }
    return false;
  }

  /**
   * All allowed line-ups from a pool of players.
   * @param {Array} players – player objects (.id, .rating, optional .gender)
   * @param {string} mode – 'singles' | 'doubles'
   * @param {boolean|object} [opts] – true = ignore the level limit (old signature), or
   *   { ignoreGap, maxGapFor(group) → number, format, exclusions }
   * @returns {Array<{teamA: string[], teamB: string[], players: object[]}>}
   */
  function generatePairings(players, mode, opts = {}) {
    const o = typeof opts === 'boolean' ? { ignoreGap: opts } : (opts || {});
    const format = o.format || 'any';
    const size = mode === 'doubles' ? 2 : 1;
    const needed = size * 2;
    if (players.length < needed) return [];

    const pairings = [];
    for (const group of combinations(players, needed)) {
      if (hasExclusion(group.map(p => p.id), o.exclusions)) continue;
      if (!o.ignoreGap) {
        const ratings = group.map(p => p.rating);
        const limit = o.maxGapFor ? o.maxGapFor(group) : MAX_RATING_GAP;
        if (Math.max(...ratings) - Math.min(...ratings) > limit) continue;
      }
      const splits = mode === 'singles' ? [[[group[0]], [group[1]]]] : splitIntoTeams(group);
      for (const [a, b] of splits) {
        if (!formatFit(a, b, format).ok) continue;
        pairings.push({ teamA: a.map(p => p.id), teamB: b.map(p => p.id), players: group });
      }
    }
    return pairings;
  }

  /** All k-combinations of arr */
  function combinations(arr, k) {
    if (k === 0) return [[]];
    if (arr.length < k) return [];
    const [first, ...rest] = arr;
    const withFirst = combinations(rest, k - 1).map(c => [first, ...c]);
    const withoutFirst = combinations(rest, k);
    return [...withFirst, ...withoutFirst];
  }

  /** Split 4 players into all unique 2v2 groupings (3 ways) */
  function splitIntoTeams(group) {
    const results = [];
    const idxs = [0, 1, 2, 3];
    const seen = new Set();
    for (const pair of combinations(idxs, 2)) {
      const other = idxs.filter(i => !pair.includes(i));
      const key = [pair.sort().join(','), other.sort().join(',')].sort().join('|');
      if (!seen.has(key)) {
        seen.add(key);
        results.push([pair.map(i => group[i]), other.map(i => group[i])]);
      }
    }
    return results;
  }

  const pairKey = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);

  /** How often pairs partnered / faced each other in the recent games. */
  function recentPairCounts(matches) {
    const partners = new Map();
    const opponents = new Map();
    const bump = (m, k) => m.set(k, (m.get(k) || 0) + 1);
    for (const m of (matches || []).slice(0, RECENT_MATCHES)) {
      for (const team of [m.teamA || [], m.teamB || []]) {
        for (let i = 0; i < team.length; i++) for (let j = i + 1; j < team.length; j++) bump(partners, pairKey(team[i], team[j]));
      }
      for (const a of m.teamA || []) for (const b of m.teamB || []) bump(opponents, pairKey(a, b));
    }
    return { partners, opponents };
  }

  /**
   * Score a pairing. Lower = better.
   * @param {object} [recent] – recentPairCounts(db.matches), passed in when scoring many pairings
   */
  function scorePairing(pairing, db, recent = recentPairCounts(db.matches)) {
    const { teamA, teamB, players } = pairing;
    const byId = id => db.players.find(pl => pl.id === id);

    // 1) Team balance: average rating of each team should be close
    const avgA = avg(teamA.map(id => getPlayerRating(id, db)));
    const avgB = avg(teamB.map(id => getPlayerRating(id, db)));
    const skillScore = Math.abs(avgA - avgB);

    // 2) Wait fairness: longest waiting first, fewest games this session first.
    //    (The same for every split of a group: it decides WHO plays.)
    const now = Date.now();
    let waitScore = 0;
    for (const p of players) {
      const qEntry = db.queue.find(q => q.id === p.id);
      if (qEntry) {
        waitScore -= ((now - qEntry.joinedAt) / 60000) * 2;
        waitScore += (qEntry.gamesPlayedToday || 0) * 30;
      }
    }

    // 3) Variety: repeat partners (most), repeat opponents, the same group again
    let varietyPenalty = 0;
    for (const team of [teamA, teamB]) {
      for (let i = 0; i < team.length; i++) {
        for (let j = i + 1; j < team.length; j++) {
          varietyPenalty += (recent.partners.get(pairKey(team[i], team[j])) || 0) * PARTNER_REPEAT_PENALTY;
        }
      }
    }
    for (const a of teamA) for (const b of teamB) {
      varietyPenalty += (recent.opponents.get(pairKey(a, b)) || 0) * OPPONENT_REPEAT_PENALTY;
    }
    const doubles = teamA.length === 2;
    for (const m of (db.matches || []).slice(0, RECENT_MATCHES)) {
      const matchPlayers = [...m.teamA, ...m.teamB];
      const overlap = players.filter(p => matchPlayers.includes(p.id)).length;
      if (overlap >= (doubles ? 3 : 2)) varietyPenalty += SAME_GROUP_PENALTY;
    }

    // 4) Streak balance: pair winning-streak players against each other
    const streak = id => byId(id)?.streak || 0;
    const streakBalance = Math.abs(avg(teamA.map(streak)) - avg(teamB.map(streak))) * 10;

    // 5) Game type: prefer mixed (format), and each all-rounder's top priority
    let formatPenalty = 0;
    const format = db.settings?.doublesFormat || 'prefer-mixed';
    const group = players.map(p => byId(p.id) || p);
    if (doubles && format !== 'any') {
      const fit = formatFit(teamA.map(byId).filter(Boolean), teamB.map(byId).filter(Boolean), format);
      // The game will be mixed whenever it can be (a line-up that could be
      // either is only ambiguous when genders aren't all known)
      const type = fit.mixed ? 'mixed' : 'same';
      if (format === 'prefer-mixed' && !fit.mixed) formatPenalty += NON_MIXED_PENALTY;
      for (const p of group) {
        if (p.gamePriority && !p.gameTypes && p.gamePriority !== type) formatPenalty += PRIORITY_MISS_PENALTY;
      }
    }

    // 6) Play style: keep friendly and competitive players apart
    const styles = new Set(group.map(p => p.playStyle).filter(Boolean));
    const stylePenalty = styles.has('friendly') && styles.has('competitive') ? STYLE_CLASH_PENALTY : 0;
    const competitive = styles.has('competitive') && !styles.has('friendly');

    // Weighted total (lower = better).
    // Challenge factor (settings, 0–0.5) relaxes the team-balance weight so
    // wait time and variety win more often over perfectly even teams.
    const cf = Math.min(Math.max(Number(db.settings?.challengeFactor) || 0, 0), 1);
    const skillWeight = 0.40 * (1 - cf) * (competitive ? COMPETITIVE_BALANCE : 1);
    return (skillScore * skillWeight) + (waitScore * 0.35) + (varietyPenalty * 0.15)
      + (streakBalance * 0.10) + formatPenalty + stylePenalty;
  }

  function getPlayerRating(id, db) {
    const p = db.players.find(pl => pl.id === id);
    return p ? p.rating : 1200;
  }

  function avg(arr) {
    return arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0;
  }

  /**
   * Find the best match(es) for available courts.
   * Queue entries are {id, joinedAt, gamesPlayedToday}.
   * @returns {Array<{courtId, teamA, teamB, label}>} – matches to create
   */
  function findMatches() {
    const db = DB.get();
    const availableCourts = db.courts.filter(c => c.status === 'available');
    if (availableCourts.length === 0) return [];

    const mode = db.settings.gameMode;
    const needed = mode === 'doubles' ? 4 : 2;
    const format = FORMATS.includes(db.settings.doublesFormat) ? db.settings.doublesFormat : 'prefer-mixed';

    // Players currently in active matches
    const usedPlayerIds = new Set();
    for (const am of db.activeMatches) {
      [...am.teamA, ...am.teamB].forEach(id => usedPlayerIds.add(id));
    }

    // Queued players, in queue order, minus anyone already playing (safety check)
    const queuedPlayers = db.queue
      .filter(q => !usedPlayerIds.has(q.id))
      .map(q => db.players.find(p => p.id === q.id))
      .filter(Boolean)
      // Members-only session: walk-ins wait for the queue master
      .filter(p => !db.session?.membersOnly || DB.isMember(db, p.id));
    if (queuedPlayers.length < needed) return [];

    const now = Date.now();
    const joinedAt = new Map(db.queue.map(q => [q.id, q.joinedAt]));
    const waitMins = id => (joinedAt.has(id) ? (now - joinedAt.get(id)) / 60000 : 0);
    const rules = {
      format,
      exclusions: db.exclusions || {},
      maxGapFor: group => allowedGap(Math.max(...group.map(p => waitMins(p.id)))),
    };
    const recent = recentPairCounts(db.matches);

    const results = [];
    for (const court of availableCourts) {
      const available = queuedPlayers.filter(p => !usedPlayerIds.has(p.id));
      if (available.length < needed) break;

      // Look at the front of the queue (plus a buffer) so queue order matters
      let pairings = generatePairings(available.slice(0, needed * 3), mode, rules);
      if (pairings.length === 0) {
        // Nothing fits at the front: look further back and drop the level
        // limit, but keep the format and "prefer not to play with" rules.
        pairings = generatePairings(available.slice(0, needed * 6), mode, { ...rules, ignoreGap: true });
      }
      if (pairings.length === 0) break; // the same players are left for the next court

      // Someone has waited too long: their game comes first, if any line-up fits them
      const front = available.slice(0, needed * 3);
      const longest = front.reduce((a, b) => (waitMins(b.id) > waitMins(a.id) ? b : a));
      if (waitMins(longest.id) >= PRIORITY_AFTER_MIN) {
        const withThem = pairings.filter(pr => pr.players.some(p => p.id === longest.id));
        if (withThem.length) pairings = withThem;
      }

      let bestScore = Infinity;
      let bestPairing = null;
      for (const pairing of pairings) {
        const score = scorePairing(pairing, db, recent);
        if (score < bestScore) {
          bestScore = score;
          bestPairing = pairing;
        }
      }
      const byId = id => db.players.find(p => p.id === id);
      results.push({
        courtId: court.id,
        teamA: bestPairing.teamA,
        teamB: bestPairing.teamB,
        label: lineupLabel(bestPairing.teamA.map(byId), bestPairing.teamB.map(byId)),
      });
      bestPairing.players.forEach(p => usedPlayerIds.add(p.id));
    }

    return results;
  }

  /**
   * Auto-assign: find matches and create them immediately.
   * @returns {number} number of matches created
   */
  function autoAssign() {
    const proposals = findMatches();
    for (const { courtId, teamA, teamB } of proposals) {
      DB.createMatch(courtId, teamA, teamB);
    }
    return proposals.length;
  }

  return {
    findMatches, autoAssign, scorePairing, generatePairings, splitIntoTeams,
    formatFit, lineupLabel, allowedGap, FORMATS,
  };
})();
