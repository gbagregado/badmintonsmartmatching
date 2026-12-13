const test = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('./load');

function setup() {
  const get = load(['js/storage.js', 'js/matchmaker.js']);
  return { DB: get('DB'), Matchmaker: get('Matchmaker') };
}

const p = (id, rating) => ({ id, rating, streak: 0 });

test('doubles: 4 players split into the 3 distinct 2v2 pairings', () => {
  const { Matchmaker } = setup();
  const pairings = Matchmaker.generatePairings([p('a', 1), p('b', 1), p('c', 1), p('d', 1)], 'doubles');
  assert.equal(pairings.length, 3);
  const keys = new Set(pairings.map(x => [x.teamA.join(''), x.teamB.join('')].sort().join('|')));
  assert.equal(keys.size, 3);
});

test('rating gap limit drops groups unless ignored', () => {
  const { Matchmaker } = setup();
  const group = [p('a', 2000), p('b', 1200), p('c', 1200), p('d', 1200)];
  assert.equal(Matchmaker.generatePairings(group, 'doubles').length, 0);
  assert.equal(Matchmaker.generatePairings(group, 'doubles', true).length, 3);
});

test('findMatches picks the most balanced split', () => {
  const { DB, Matchmaker } = setup();
  DB.initCourts(1);
  const ids = [['High', 'B+'], ['Low', 'C'], ['High2', 'B+'], ['Low2', 'C']]
    .map(([name, level]) => DB.addPlayer(name, level).id);
  DB.enqueueMany(ids);
  const [match] = Matchmaker.findMatches();
  assert.ok(match);
  // Best balance = one high + one low on each side
  const db = DB.get();
  const rating = id => db.players.find(x => x.id === id).rating;
  const avg = t => t.reduce((s, id) => s + rating(id), 0) / t.length;
  assert.equal(avg(match.teamA), avg(match.teamB));
});

test('challenge factor reduces the weight of team balance', () => {
  const { Matchmaker } = setup();
  const db = {
    settings: { gameMode: 'doubles', challengeFactor: 0 },
    players: [p('a', 1800), p('b', 1800), p('c', 1200), p('d', 1200)],
    queue: [], matches: [],
  };
  const unbalanced = { teamA: ['a', 'b'], teamB: ['c', 'd'], players: db.players };
  const strict = Matchmaker.scorePairing(unbalanced, db);
  db.settings.challengeFactor = 0.5;
  const relaxed = Matchmaker.scorePairing(unbalanced, db);
  assert.ok(relaxed < strict, `${relaxed} should be < ${strict}`);
});
