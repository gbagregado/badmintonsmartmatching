const test = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('./load');

const OwnerLib = load(['owner/owner-lib.js'])('OwnerLib');

test('club codes are normalised, validated and suggested from the name', () => {
  assert.equal(OwnerLib.normalizeCode(' smash-club 7! '), 'SMASHCLUB7');
  assert.equal(OwnerLib.isValidCode('SMASH7'), true);
  assert.equal(OwnerLib.isValidCode('AB1'), false);
  assert.equal(OwnerLib.isValidCode('smash7'), false);
  assert.equal(OwnerLib.suggestCode('Smash Club', () => 0.5), 'SMASHC55');
  assert.equal(OwnerLib.suggestCode('Q', () => 0), 'QXXX10');
  assert.equal(OwnerLib.suggestCode('123', () => 0.99), 'CLUB99');
  for (const name of ['Smash Club', 'Q', '', 'Ñandú Badminton']) {
    assert.ok(OwnerLib.isValidCode(OwnerLib.suggestCode(name)), name);
  }
});

test('court rent is courts × hours × rate, rounded to cents', () => {
  assert.equal(OwnerLib.rent(4, 3, 250), 3000);
  assert.equal(OwnerLib.rent(3, 2.5, 199.99), 1499.93);
  assert.equal(OwnerLib.rent(2, null, 100), 0);
});

test('month range covers the whole month', () => {
  const r = OwnerLib.monthRange('2026-12');
  assert.equal(new Date(r.from).getMonth(), 11);
  assert.equal(new Date(r.from).getDate(), 1);
  assert.equal(new Date(r.to).getFullYear(), 2027);
  assert.equal(new Date(r.to).getMonth(), 0);
  assert.equal(OwnerLib.monthRange(''), null);
});

test('session totals count rent and court-hours of ended sessions only', () => {
  const rows = [
    { id: 'a', ended_at: '2026-12-01T14:00:00Z', started_at: '2026-12-01T11:00:00Z', court_count: 4, court_hours: '3.00', court_rate: '250', rent: '3000', player_count: 20, game_count: 30, charged: '1500', collected: '1200' },
    { id: 'b', ended_at: null, started_at: '2026-12-02T11:00:00Z', court_count: 2, court_hours: null, court_rate: '250', rent: '0', player_count: 8, game_count: 5, charged: '400', collected: '0' },
  ].map(OwnerLib.mapSessionRow);
  assert.equal(rows[1].rent, null);
  const t = OwnerLib.sessionTotals(rows);
  assert.equal(t.sessions, 2);
  assert.equal(t.open, 1);
  assert.equal(t.rent, 3000);
  assert.equal(t.hours, 12);
  assert.equal(t.games, 35);
  assert.equal(t.collected, 1200);
});

test('club balance = rent charged − paid', () => {
  const c = OwnerLib.mapClubRow({ club_id: 'x', name: 'A', code: 'AAAA', court_rate: '200', rent_charged: '5000', rent_paid: '3500.5', session_count: 3, last_session_at: null, session_open: false });
  assert.equal(c.owed, 1499.5);
  assert.equal(c.id, 'x');
});

test('CSV quotes cells and neutralises formulas', () => {
  assert.equal(OwnerLib.toCsv([['a"b', '=SUM(A1)', 3]]), '"a""b","\'=SUM(A1)","3"');
});
