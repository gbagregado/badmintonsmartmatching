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

// ── Gender formats, exclusions, long waits, repeat partners ──
function club({ format = 'prefer-mixed', courts = 1, now } = {}) {
  const nowRef = now ? { value: now } : undefined;
  const get = load(['js/storage.js', 'js/matchmaker.js'], nowRef ? { now: nowRef } : {});
  const DB = get('DB');
  DB.initCourts(courts);
  DB.updateSettings({ doublesFormat: format });
  const add = (name, level, gender) => DB.addPlayer(name, level, gender).id;
  return { DB, Matchmaker: get('Matchmaker'), add, nowRef };
}
const genders = (db, ids) => ids.map(id => db.players.find(p => p.id === id).gender).sort().join('');

test('prefer-mixed: two men and two women play mixed (MF v MF)', () => {
  const { DB, Matchmaker, add } = club();
  DB.enqueueMany([add('M1', 'C', 'M'), add('M2', 'C', 'M'), add('F1', 'C', 'F'), add('F2', 'C', 'F')]);
  const [m] = Matchmaker.findMatches();
  const db = DB.get();
  assert.equal(genders(db, m.teamA), 'FM');
  assert.equal(genders(db, m.teamB), 'FM');
  assert.equal(m.label, 'Mixed');
});

test('prefer-mixed prefers mixed but plays men\'s / women\'s, and never an uneven game', () => {
  let c = club();
  c.DB.enqueueMany(['M1', 'M2', 'M3', 'M4'].map(n => c.add(n, 'C', 'M')));
  assert.equal(c.Matchmaker.findMatches()[0].label, "Men's");

  c = club();
  c.DB.enqueueMany([c.add('M1', 'C', 'M'), c.add('M2', 'C', 'M'), c.add('M3', 'C', 'M'), c.add('F1', 'C', 'F')]);
  assert.equal(c.Matchmaker.findMatches().length, 0, '3 men + 1 woman can only be uneven');

  // 4 men at the front and 2 women behind: the mixed game wins
  c = club();
  c.DB.enqueueMany([...['M1', 'M2', 'M3', 'M4'].map(n => c.add(n, 'C', 'M')), c.add('F1', 'C', 'F'), c.add('F2', 'C', 'F')]);
  assert.equal(c.Matchmaker.findMatches()[0].label, 'Mixed');
});

test('mixed-only and men\'s/women\'s-only formats', () => {
  let c = club({ format: 'mixed' });
  c.DB.enqueueMany(['M1', 'M2', 'M3', 'M4'].map(n => c.add(n, 'C', 'M')));
  assert.equal(c.Matchmaker.findMatches().length, 0);

  c = club({ format: 'same' });
  c.DB.enqueueMany([c.add('M1', 'C', 'M'), c.add('M2', 'C', 'M'), c.add('F1', 'C', 'F'), c.add('F2', 'C', 'F')]);
  assert.equal(c.Matchmaker.findMatches().length, 0);

  c = club({ format: 'any' });
  c.DB.enqueueMany([c.add('M1', 'C', 'M'), c.add('M2', 'C', 'M'), c.add('M3', 'C', 'M'), c.add('F1', 'C', 'F')]);
  assert.equal(c.Matchmaker.findMatches().length, 1);
});

test('players with no gender set fit any slot', () => {
  const { DB, Matchmaker, add } = club({ format: 'mixed' });
  DB.enqueueMany([add('M1', 'C', 'M'), add('M2', 'C', 'M'), add('F1', 'C', 'F'), add('X', 'C', null)]);
  const [m] = Matchmaker.findMatches();
  assert.ok(m);
  const db = DB.get();
  // the two men are on different teams
  for (const team of [m.teamA, m.teamB]) assert.notEqual(genders(db, team), 'MM');
});

test('"prefer not to play with" is respected by automatic matching', () => {
  const { DB, Matchmaker, add } = club({ format: 'any' });
  const ids = ['A', 'B', 'C', 'D', 'E'].map(n => add(n, 'C'));
  DB.enqueueMany(ids);
  DB.update(db => { db.exclusions = { [ids[0]]: [ids[1]] }; });
  const [m] = Matchmaker.findMatches();
  const picked = [...m.teamA, ...m.teamB];
  assert.ok(!(picked.includes(ids[0]) && picked.includes(ids[1])));
  // Only the excluded pair + 2 others → no match at all
  const c = club({ format: 'any' });
  const ids2 = ['A', 'B', 'C', 'D'].map(n => c.add(n, 'C'));
  c.DB.enqueueMany(ids2);
  c.DB.update(db => { db.exclusions = { [ids2[1]]: [ids2[0]] }; });
  assert.equal(c.Matchmaker.findMatches().length, 0);
});

test('a player nobody matches in level still gets a game after waiting', () => {
  const t0 = Date.UTC(2026, 11, 14, 11, 0);
  const { DB, Matchmaker, add, nowRef } = club({ format: 'any', now: t0 });
  const newbie = add('Newbie', 'G');
  DB.enqueueMany([newbie]);
  nowRef.value = t0 + 5 * 60000;
  DB.enqueueMany(Array.from({ length: 11 }, (_, i) => add(`Pro${i}`, i % 2 ? 'A' : 'B+')));
  const picked = () => Matchmaker.findMatches().flatMap(m => [...m.teamA, ...m.teamB]);
  assert.ok(!picked().includes(newbie), 'skipped at first: level gap');
  nowRef.value = t0 + 65 * 60000; // newbie waited 65 min, the others 60
  assert.ok(picked().includes(newbie), 'after a long wait the newbie plays');
  assert.equal(Matchmaker.allowedGap(10), 600);
  assert.equal(Matchmaker.allowedGap(30), 900);
});

test('repeat partners are split up', () => {
  const { DB, Matchmaker, add } = club({ format: 'any' });
  const [a, b, c, d] = ['A', 'B', 'C', 'D'].map(n => add(n, 'C'));
  DB.update(db => {
    for (let i = 0; i < 2; i++) {
      db.matches.unshift({ id: `m${i}`, teamA: [a, b], teamB: [c, d], scoreA: 21, scoreB: 15, winner: 'A', startedAt: Date.now(), endedAt: Date.now() });
    }
  });
  DB.enqueueMany([a, b, c, d]);
  const [m] = Matchmaker.findMatches();
  const together = (x, y) => [m.teamA, m.teamB].some(t => t.includes(x) && t.includes(y));
  assert.ok(!together(a, b) && !together(c, d));
});

test('games count from the start of the open session', () => {
  const t0 = Date.UTC(2026, 11, 14, 15, 30); // late evening in most zones; the session crosses midnight
  const { DB, add, nowRef } = club({ format: 'any', now: t0 });
  const a = add('A', 'C');
  DB.startSession({ name: 'Late', courtCount: 1, entranceFee: 0, shuttleCost: 0 });
  DB.update(db => {
    db.matches.unshift({ id: 'm1', teamA: [a], teamB: ['x'], scoreA: 21, scoreB: 10, winner: 'A', startedAt: t0 + 60000, endedAt: t0 + 600000 });
  });
  nowRef.value = t0 + 12 * 3600000; // well past midnight, same session
  assert.equal(DB.gamesToday(DB.get(), a), 1);
});

// ── Play profiles, members-only sessions ──
test('a player who only plays mixed is never put in a men\'s game', () => {
  const { DB, Matchmaker, add } = club();
  const mixedOnly = DB.addPlayer('MixOnly', 'C', 'M', { gameTypes: ['mixed'] }).id;
  DB.enqueueMany([mixedOnly, add('M2', 'C', 'M'), add('M3', 'C', 'M'), add('M4', 'C', 'M'), add('M5', 'C', 'M')]);
  const [m] = Matchmaker.findMatches();
  assert.ok(m, 'the other four men still play');
  assert.ok(![...m.teamA, ...m.teamB].includes(mixedOnly));
});

test('women\'s-doubles-only players play together, not in mixed', () => {
  const { DB, Matchmaker, add } = club();
  const ws = ['W1', 'W2', 'W3', 'W4'].map(n => DB.addPlayer(n, 'C', 'F', { gameTypes: ['same'] }).id);
  DB.enqueueMany([add('M1', 'C', 'M'), add('M2', 'C', 'M'), ...ws]);
  const [m] = Matchmaker.findMatches();
  assert.equal(m.label, "Women's");
});

test('all-rounders get their top-priority game type when the queue allows', () => {
  const { DB, Matchmaker } = club();
  const ids = [['M1', 'M'], ['M2', 'M'], ['F1', 'F'], ['F2', 'F']]
    .map(([n, g]) => DB.addPlayer(n, 'C', g, { gamePriority: 'mixed' }).id);
  DB.enqueueMany(ids);
  assert.equal(Matchmaker.findMatches()[0].label, 'Mixed');
});

test('friendly and competitive players are kept apart when possible', () => {
  const { DB, Matchmaker } = club({ format: 'any' });
  const f = ['F1', 'F2', 'F3', 'F4'].map(n => DB.addPlayer(n, 'C', null, { playStyle: 'friendly' }).id);
  const c = ['C1', 'C2', 'C3', 'C4'].map(n => DB.addPlayer(n, 'C', null, { playStyle: 'competitive' }).id);
  // interleaved in the queue
  DB.enqueueMany([f[0], c[0], f[1], c[1], f[2], c[2], f[3], c[3]]);
  const [m] = Matchmaker.findMatches();
  const picked = [...m.teamA, ...m.teamB];
  assert.ok(picked.every(id => f.includes(id)) || picked.every(id => c.includes(id)));
});

test('members-only session: walk-ins in the queue are not matched', () => {
  const { DB, Matchmaker, add } = club({ format: 'any' });
  const members = ['A', 'B', 'C', 'D'].map(n => add(n, 'C'));
  const walkIn = add('Walk', 'C');
  const today = DB.isoDate();
  for (const id of members) DB.addMembership({ playerId: id, plan: '1 year', startsOn: today, endsOn: '2099-12-31' });
  DB.startSession({ name: 'Members night', courtCount: 1, kind: 'members', membersOnly: true });
  DB.enqueueMany([walkIn, ...members]);
  const [m] = Matchmaker.findMatches();
  assert.ok(![...m.teamA, ...m.teamB].includes(walkIn));
});
