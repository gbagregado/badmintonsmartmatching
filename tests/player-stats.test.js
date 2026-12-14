const test = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('./load');

const PlayerStats = load(['player/js/player-stats.js'])('PlayerStats');
// Objects from the vm context have another realm's prototypes: compare as plain data.
const plain = v => JSON.parse(JSON.stringify(v));

const ME = 'me';
// Local-time dates so the day/month grouping is timezone independent.
const at = (y, mo, d, h = 19, min = 0) => new Date(y, mo - 1, d, h, min).toISOString();
function match(teamA, teamB, winner, start, mins = 20, extra = {}) {
  const s = new Date(start);
  return { team_a: teamA, team_b: teamB, winner, started_at: s.toISOString(),
           ended_at: new Date(s.getTime() + mins * 60000).toISOString(), ...extra };
}

const matches = [
  match([ME, 'ann'], ['bob', 'cy'], 'A', at(2026, 12, 13, 19)),
  match([ME, 'ann'], ['bob', 'dee'], 'A', at(2026, 12, 13, 20)),
  match(['bob', 'cy'], [ME, 'dee'], 'A', at(2026, 12, 13, 21), 30, { _cal: 100 }),
  match([ME, 'dee'], ['bob', 'ann'], 'B', at(2026, 11, 20, 19)),
  match([ME, 'cy'], ['ann', 'bob'], null, at(2026, 11, 20, 20)),   // no result recorded
  match(['x', 'y'], ['z', 'w'], 'A', at(2026, 11, 20, 21)),        // not mine
];

test('outcome: side, partners and opponents', () => {
  const o = PlayerStats.outcome(ME, matches[2]);
  assert.equal(o.played, true);
  assert.equal(o.lost, true);
  assert.deepEqual(plain(o.partners), ['dee']);
  assert.deepEqual(plain(o.opponents), ['bob', 'cy']);
  assert.equal(PlayerStats.outcome(ME, matches[5]).played, false);
});

test('partner stats and best partner', () => {
  const p = PlayerStats.partnerStats(ME, matches);
  const ann = p.find(s => s.id === 'ann');
  const dee = p.find(s => s.id === 'dee');
  assert.deepEqual([ann.games, ann.wins, ann.losses, ann.winPct], [2, 2, 0, 100]);
  assert.deepEqual([dee.games, dee.wins, dee.losses, dee.winPct], [2, 0, 2, 0]);
  assert.equal(p[0].games >= p[p.length - 1].games, true);
  assert.equal(PlayerStats.bestPartner(p).id, 'ann');
  assert.equal(PlayerStats.bestPartner(p, 5), null);
});

test('opponent stats and toughest opponent', () => {
  const o = PlayerStats.opponentStats(ME, matches);
  const bob = o.find(s => s.id === 'bob');
  assert.deepEqual([bob.games, bob.wins, bob.losses], [5, 2, 2]);
  assert.equal(o[0].id, 'bob'); // most played first
  const cy = o.find(s => s.id === 'cy');
  assert.deepEqual([cy.games, cy.wins, cy.losses], [2, 1, 1]);
  // bob 40% (2/5), cy 50%, ann 0% over 2 games but 1 loss → ann
  assert.equal(PlayerStats.toughestOpponent(o).id, 'ann');
  assert.equal(PlayerStats.toughestOpponent([{ id: 'q', games: 3, wins: 3, losses: 0, winPct: 100 }]), null);
});

test('monthly summary, newest first, with minutes and calories', () => {
  const m = PlayerStats.monthly(ME, matches);
  assert.deepEqual(plain(m.map(x => x.key)), ['2026-12', '2026-11']);
  assert.deepEqual([m[0].games, m[0].wins, m[0].losses, m[0].minutes, m[0].calories], [3, 2, 1, 70, 100]);
  assert.deepEqual([m[1].games, m[1].wins, m[1].losses], [2, 0, 1]);
  assert.equal(m[0].winPct, 67);
});

test('per-visit (day) breakdown lists partners', () => {
  const d = PlayerStats.byDay(ME, matches);
  assert.deepEqual(plain(d.map(x => x.key)), ['2026-12-13', '2026-11-20']);
  assert.deepEqual(plain(d[0].partners.sort()), ['ann', 'dee']);
  assert.equal(d[1].games, 2);
});

test('rating trend', () => {
  assert.equal(PlayerStats.ratingTrend([]), null);
  const t = PlayerStats.ratingTrend([{ rating: 1200 }, { rating: 1260 }, { rating: 1180 }, { rating: 1230 }]);
  assert.deepEqual(plain(t), { start: 1200, now: 1230, change: 30, peak: 1260, low: 1180, points: 4 });
});

test('daysUntil counts local calendar days', () => {
  const now = new Date(2026, 11, 14, 22, 30);
  assert.equal(PlayerStats.daysUntil('2026-12-14', now), 0);
  assert.equal(PlayerStats.daysUntil('2026-12-28', now), 14);
  assert.equal(PlayerStats.daysUntil('2026-12-01', now), -13);
  assert.equal(PlayerStats.daysUntil('nope', now), null);
});

test('cleanOffer keeps only usable fields', () => {
  assert.equal(PlayerStats.cleanOffer(null), null);
  assert.equal(PlayerStats.cleanOffer({}), null);
  assert.equal(PlayerStats.cleanOffer([1]), null);
  const o = PlayerStats.cleanOffer({
    headline: ' Join us ', perks: ['Cheaper entry', 3, ''], plans: [{ name: '6 months', price: '3000' }, { price: 1 }, { name: '1 year' }],
  });
  assert.equal(o.headline, 'Join us');
  assert.deepEqual(plain(o.perks), ['Cheaper entry']);
  assert.deepEqual(plain(o.plans), [{ name: '6 months', price: 3000 }, { name: '1 year', price: null }]);
  assert.equal(o.how_to_join, '');
});

test('memberPitch: savings first, then the offer, else nothing', () => {
  const offer = { headline: 'Become a member' };
  const savings = { sessions_attended: 4, entrance_paid: 800, member_price: 400, games_played: 12 };
  assert.deepEqual(plain(PlayerStats.memberPitch(savings, offer)),
    { type: 'savings', paid: 800, memberPrice: 400, visits: 4, games: 12 });
  assert.equal(PlayerStats.memberPitch(savings, null).type, 'savings');
  // one visit only, or no saving → the offer
  assert.deepEqual(plain(PlayerStats.memberPitch({ ...savings, sessions_attended: 1 }, offer)), { type: 'offer' });
  assert.deepEqual(plain(PlayerStats.memberPitch({ ...savings, member_price: 800 }, offer)), { type: 'offer' });
  assert.equal(PlayerStats.memberPitch({ ...savings, member_price: 800 }, null), null);
  assert.equal(PlayerStats.memberPitch(null, null), null);
});
