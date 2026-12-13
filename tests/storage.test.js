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
