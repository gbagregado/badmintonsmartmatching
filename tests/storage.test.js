const test = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('./load');

function setup() {
  return load(['js/storage.js'])('DB');
}

function fourPlayers(DB) {
  return ['A', 'B', 'C', 'D'].map(n => DB.addPlayer(n, 'C').id);
}

test('gamesPlayedToday keeps counting across re-queues', () => {
  const DB = setup();
  DB.initCourts(1);
  const ids = fourPlayers(DB);
  DB.enqueueMany(ids);

  for (let game = 1; game <= 3; game++) {
    const m = DB.createMatch('court-1', ids.slice(0, 2), ids.slice(2));
    assert.ok(m, `match ${game} created`);
    assert.equal(DB.get().queue.length, 0, 'players leave the queue while playing');
    DB.finishMatch(m.id, 21, 15);
    DB.enqueueMany(ids);
    for (const q of DB.get().queue) assert.equal(q.gamesPlayedToday, game);
  }
});

test('createMatch refuses a court that is already in use', () => {
  const DB = setup();
  DB.initCourts(1);
  const ids = fourPlayers(DB);
  assert.ok(DB.createMatch('court-1', ids.slice(0, 2), ids.slice(2)));
  assert.equal(DB.createMatch('court-1', ids.slice(0, 2), ids.slice(2)), null);
});

test('reducing courts keeps live matches and refuses to drop an in-use court', () => {
  const DB = setup();
  DB.initCourts(3);
  const ids = fourPlayers(DB);
  const m = DB.createMatch('court-3', ids.slice(0, 2), ids.slice(2));

  const result = DB.initCourts(2);
  assert.equal(result.ok, false);
  assert.equal(DB.get().courts.length, 3);

  // Growing keeps the in-use court as is
  assert.equal(DB.initCourts(4).ok, true);
  const court3 = DB.get().courts.find(c => c.id === 'court-3');
  assert.equal(court3.status, 'in-use');
  assert.equal(court3.currentMatchId, m.id);
});

test('players in a match cannot be removed', () => {
  const DB = setup();
  DB.initCourts(1);
  const ids = fourPlayers(DB);
  DB.createMatch('court-1', ids.slice(0, 2), ids.slice(2));
  assert.equal(DB.removePlayer(ids[0]), false);
  assert.equal(DB.get().players.length, 4);
});

test('finishMatch moves ratings by equal and opposite ELO amounts', () => {
  const DB = setup();
  DB.initCourts(1);
  const ids = fourPlayers(DB);
  const before = DB.get().players.map(p => p.rating);
  const m = DB.createMatch('court-1', ids.slice(0, 2), ids.slice(2));
  DB.finishMatch(m.id, 21, 10);
  const after = DB.get().players;
  const delta = DB.eloChange(1250, 1250);
  assert.equal(delta, 16);
  assert.deepEqual(Array.from(after, p => p.rating), [before[0] + 16, before[1] + 16, before[2] - 16, before[3] - 16]);
  assert.equal(DB.get().courts[0].status, 'available');
});

test('payments: charges and settlement balance out', () => {
  const DB = setup();
  DB.initCourts(1);
  DB.updateSettings({ shuttleCost: 2.5 });
  const ids = fourPlayers(DB);
  const m = DB.createMatch('court-1', ids.slice(0, 2), ids.slice(2));
  DB.finishMatch(m.id, 21, 10);
  DB.chargeMatch(m.id);
  assert.equal(DB.getPlayerBalance(ids[0], DB.get()), 2.5);
  DB.clearPlayerBalance(ids[0]);
  assert.equal(DB.getPlayerBalance(ids[0], DB.get()), 0);
});

test('importData rejects files that are not backups', () => {
  const DB = setup();
  assert.equal(DB.importData('{"hello": 1}'), false);
  assert.equal(DB.importData('not json'), false);
  assert.equal(DB.importData(JSON.stringify({ players: [], queue: 'x' })), false);
  assert.equal(DB.importData(JSON.stringify({ players: [] })), true);
});

test('cancelMatch frees the court and records nothing', () => {
  const DB = setup();
  DB.initCourts(1);
  const ids = fourPlayers(DB);
  const before = Array.from(DB.get().players, p => p.rating);
  const m = DB.createMatch('court-1', ids.slice(0, 2), ids.slice(2));

  assert.equal(DB.cancelMatch(m.id), true);
  const db = DB.get();
  assert.equal(db.activeMatches.length, 0);
  assert.equal(db.matches.length, 0, 'not added to history');
  assert.equal(db.courts[0].status, 'available');
  assert.equal(db.courts[0].currentMatchId, null);
  assert.deepEqual(Array.from(db.players, p => p.rating), before);
  assert.equal(db.players.every(p => p.matchesPlayed === 0), true);
  assert.equal(db.payments.length, 0);
  assert.deepEqual(Array.from(db.queue, q => q.id).sort(), [...ids].sort(), 'players back in queue');
  assert.equal(DB.cancelMatch(m.id), false, 'second cancel is a no-op');
});

test('empty settings saved by older versions fall back to defaults', () => {
  const DB = setup();
  DB.importData(JSON.stringify({ players: [], settings: { courtCount: null, maxPointsPerSet: null, shuttleCost: 3 } }));
  const s = DB.get().settings;
  assert.equal(s.courtCount, 4);
  assert.equal(s.maxPointsPerSet, 21);
  assert.equal(s.shuttleCost, 3);
});

test('currency defaults to PHP and can be changed', () => {
  const DB = setup();
  assert.equal(DB.get().settings.currency, 'PHP');
  DB.updateSettings({ currency: 'USD' });
  assert.equal(DB.get().settings.currency, 'USD');
});

test('each club keeps its own local data', () => {
  const DB = setup();
  DB.useClub('club-a');
  DB.addPlayer('Ana', 'C');
  DB.useClub('club-b');
  assert.equal(DB.get().players.length, 0, 'club B starts empty');
  DB.addPlayer('Ben', 'B');
  DB.useClub('club-a');
  assert.deepEqual(Array.from(DB.get().players, p => p.name), ['Ana']);
  DB.useClub(null);
  assert.equal(DB.get().players.length, 0, 'no-club data is separate too');
});

test('a session charges entrance once per player and uses its own shuttle cost', () => {
  const DB = setup();
  DB.initCourts(2);
  const ids = fourPlayers(DB);
  const started = DB.startSession({ name: 'Monday Night', courtCount: 2, entranceFee: 100, shuttleCost: 30 });
  assert.equal(started.ok, true);
  const sid = started.session.id;

  DB.enqueueMany(ids);
  const m = DB.createMatch('court-1', ids.slice(0, 2), ids.slice(2));
  assert.equal(m.sessionId, sid, 'match tagged with the session');
  DB.finishMatch(m.id, 21, 15);
  DB.chargeMatch(m.id);
  DB.enqueueMany(ids); // back in the queue: no second entrance fee

  const db = DB.get();
  const entrance = db.payments.filter(p => p.category === 'entrance');
  const shuttle = db.payments.filter(p => p.category === 'shuttle');
  assert.equal(entrance.length, 4, 'one entrance charge each');
  assert.ok(entrance.every(p => p.amount === 100 && p.sessionId === sid));
  assert.ok(shuttle.every(p => p.amount === 30 && p.sessionId === sid));
  assert.equal(DB.getPlayerBalance(ids[0], db), 130);
  assert.deepEqual(Array.from(db.attendance).sort(), [...ids].sort());
});

test('ending a session needs the courts clear, empties the queue and balances carry over', () => {
  const DB = setup();
  DB.initCourts(1);
  const ids = fourPlayers(DB);
  DB.startSession({ name: 'Mon', courtCount: 1, entranceFee: 50, shuttleCost: 0 });
  DB.enqueueMany(ids);
  const m = DB.createMatch('court-1', ids.slice(0, 2), ids.slice(2));
  assert.equal(DB.endSession().ok, false, 'match still on court');
  DB.finishMatch(m.id, 21, 10);
  DB.enqueueMany(ids);
  DB.recordPayment(ids[0], 20, '');
  const ended = DB.endSession();
  assert.equal(ended.ok, true);
  assert.equal(DB.get().session, null);
  assert.equal(DB.get().queue.length, 0);

  DB.startSession({ name: 'Wed', courtCount: 1, entranceFee: 50, shuttleCost: 0 });
  DB.enqueue(ids[0]);
  assert.equal(DB.getPlayerBalance(ids[0], DB.get()), 80, '30 carried over + 50 tonight');
  assert.equal(DB.startSession({ name: 'Again', courtCount: 1 }).ok, false, 'one open session at a time');
});

test('no session: matches are untagged and no entrance is charged', () => {
  const DB = setup();
  DB.initCourts(1);
  const ids = fourPlayers(DB);
  DB.enqueueMany(ids);
  const m = DB.createMatch('court-1', ids.slice(0, 2), ids.slice(2));
  assert.equal(m.sessionId, null);
  assert.equal(DB.get().payments.length, 0);
});

test('doubles side: only M / F are kept, everything else fits any slot', () => {
  const DB = load(['js/storage.js'])('DB');
  assert.equal(DB.normalizeGender('Male'), 'M');
  assert.equal(DB.normalizeGender('f'), 'F');
  for (const v of ['', null, 'either', 'undisclosed', 'Non-binary', 'Prefer not to say']) {
    assert.equal(DB.normalizeGender(v), null, String(v));
  }
  assert.equal(DB.addPlayer('Kim', 'C', 'F').gender, 'F');
  assert.equal(DB.addPlayer('Sam', 'C').gender, null);
});

test('members pay the member entrance price; walk-ins the normal one', () => {
  const DB = load(['js/storage.js'])('DB');
  const member = DB.addPlayer('Mem', 'C').id;
  const walkIn = DB.addPlayer('Walk', 'C').id;
  const today = DB.isoDate();
  assert.equal(DB.addMembership({ playerId: member, plan: '6 months', startsOn: today, endsOn: today }).ok, true);
  assert.equal(DB.addMembership({ playerId: member, plan: 'x', startsOn: today, endsOn: '2000-01-01' }).ok, false);
  assert.ok(DB.isMember(DB.get(), member));
  assert.ok(!DB.isMember(DB.get(), walkIn));
  DB.startSession({ name: 'Night', courtCount: 2, entranceFee: 150, memberEntranceFee: 50 });
  DB.enqueueMany([member, walkIn]);
  const entrance = id => DB.get().payments.find(p => p.playerId === id && p.category === 'entrance').amount;
  assert.equal(entrance(member), 50);
  assert.equal(entrance(walkIn), 150);
});

test('play profile is normalised', () => {
  const DB = load(['js/storage.js'])('DB');
  assert.equal(DB.normalizeGameTypes(['mixed', 'same']), null);
  assert.deepEqual([...DB.normalizeGameTypes(['same'])], ['same']);
  const p = DB.addPlayer('A', 'C', 'F', { gameTypes: ['mixed'], gamePriority: 'same', playStyle: 'competitive', levelSource: 'quiz' });
  assert.deepEqual([...p.gameTypes], ['mixed']);
  assert.equal(p.gamePriority, null, 'priority only for all-rounders');
  assert.equal(p.playStyle, 'competitive');
});
