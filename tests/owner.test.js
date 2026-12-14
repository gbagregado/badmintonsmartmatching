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

// Values from the vm context are from another realm: compare as plain JSON.
const plain = v => JSON.parse(JSON.stringify(v));

test('membership end dates: start + plan − 1 day, month-end safe', () => {
  assert.equal(OwnerLib.planEndDate('2026-01-01', '6 months'), '2026-06-30');
  assert.equal(OwnerLib.planEndDate('2026-01-01', '1 year'), '2026-12-31');
  assert.equal(OwnerLib.planEndDate('2026-01-31', '6 months'), '2026-07-30');
  assert.equal(OwnerLib.planEndDate('2026-08-31', '6 months'), '2027-02-28');
  assert.equal(OwnerLib.planEndDate('2027-08-31', '6 months'), '2028-02-29');
  assert.equal(OwnerLib.planEndDate('2028-02-29', '1 year'), '2029-02-28');
  assert.equal(OwnerLib.planEndDate('2026-12-14', '1 year'), '2027-12-13');
  assert.equal(OwnerLib.planEndDate('2026-03-15', '6 months'), '2026-09-14');
  assert.equal(OwnerLib.planEndDate('2026-01-01', 'Custom'), null);
  assert.equal(OwnerLib.planEndDate('2026-02-30', '6 months'), null);
  assert.equal(OwnerLib.planEndDate('', '1 year'), null);
  for (const start of ['2026-01-29', '2026-01-30', '2026-01-31', '2026-05-31', '2026-10-31']) {
    for (const plan of ['6 months', '1 year']) {
      const end = OwnerLib.planEndDate(start, plan);
      assert.ok(OwnerLib.parseISODate(end), `${start} ${plan} → ${end}`);
      assert.ok(end > start);
    }
  }
});

test('membership status relative to today', () => {
  const today = '2026-12-14';
  const st = (starts_on, ends_on) => OwnerLib.membershipStatus({ starts_on, ends_on }, today);
  assert.equal(st('2026-06-01', '2027-05-31'), 'active');
  assert.equal(st('2026-06-01', '2026-12-28'), 'expiring');
  assert.equal(st('2026-06-01', '2026-12-14'), 'expiring');
  assert.equal(st('2026-06-01', '2026-12-29'), 'active');
  assert.equal(st('2026-01-01', '2026-12-13'), 'expired');
  assert.equal(st('2026-12-15', '2027-06-14'), 'upcoming');
  assert.equal(st('2026-12-14', '2027-06-13'), 'active');
});

test('membership totals count distinct members and this month\'s income', () => {
  const today = '2026-12-14';
  const list = [
    // Ann: expiring but already renewed → active, not "expiring"
    { club_id: 'c1', player_id: 'ann', starts_on: '2026-06-20', ends_on: '2026-12-19', amount_paid: '3000', created_at: '2026-06-20T10:00:00Z' },
    { club_id: 'c1', player_id: 'ann', starts_on: '2026-12-20', ends_on: '2027-06-19', amount_paid: '3000', created_at: '2026-12-10T10:00:00Z' },
    // Ben: expiring, not renewed
    { club_id: 'c1', player_id: 'ben', starts_on: '2026-06-25', ends_on: '2026-12-24', amount_paid: null, created_at: '2026-06-25T10:00:00Z' },
    // Cy: active a year, paid this month
    { club_id: 'c2', player_id: 'cy', starts_on: '2026-12-01', ends_on: '2027-11-30', amount_paid: 5000.5, created_at: '2026-12-01T10:00:00Z' },
    // Di: expired
    { club_id: 'c2', player_id: 'di', starts_on: '2025-01-01', ends_on: '2025-06-30', amount_paid: '2500', created_at: '2025-01-01T10:00:00Z' },
  ];
  const t = OwnerLib.membershipTotals(list, today, '2026-12');
  assert.equal(t.active, 3);
  assert.equal(t.expiring, 1);
  assert.equal(t.monthIncome, 8000.5);
  assert.equal(t.monthCount, 2);
  assert.equal(t.allTimeIncome, 13500.5);
  assert.equal(OwnerLib.membershipTotals([], today, '2026-12').active, 0);
});

test('renewal starts after the latest membership, or today if it has lapsed', () => {
  const list = [
    { club_id: 'c1', player_id: 'ann', starts_on: '2026-06-20', ends_on: '2026-12-19' },
    { club_id: 'c1', player_id: 'ben', starts_on: '2025-01-01', ends_on: '2025-06-30' },
  ];
  assert.equal(OwnerLib.renewalStart(list, 'c1', 'ann', '2026-12-14'), '2026-12-20');
  assert.equal(OwnerLib.renewalStart(list, 'c1', 'ben', '2026-12-14'), '2026-12-14');
  assert.equal(OwnerLib.renewalStart(list, 'c2', 'ann', '2026-12-14'), '2026-12-14');
});

test('membership offer is trimmed, capped and null when empty', () => {
  assert.equal(OwnerLib.normalizeOffer({ headline: '  ', perks: '\n \n', plans: [{ name: ' ', price: '' }], how_to_join: '' }), null);
  assert.equal(OwnerLib.normalizeOffer(null), null);
  const o = plain(OwnerLib.normalizeOffer({
    headline: '  Become a   member ' + 'x'.repeat(100),
    perks: ' Cheaper entrance \n\n Priority queue\n' + Array.from({ length: 10 }, (_, i) => `perk ${i}`).join('\n'),
    plans: [{ name: ' 6 months ', price: '3000' }, { name: '', price: 99 }, { name: '1 year', price: 'abc' },
      { name: 'a', price: 1 }, { name: 'b', price: 2 }, { name: 'c', price: 3 }],
    how_to_join: '  Ask the queue master.  ',
  }));
  assert.equal(o.headline.length, 80);
  assert.ok(o.headline.startsWith('Become a member x'));
  assert.equal(o.perks.length, 8);
  assert.deepEqual(o.perks.slice(0, 3), ['Cheaper entrance', 'Priority queue', 'perk 0']);
  assert.deepEqual(o.plans, [{ name: '6 months', price: 3000 }, { name: '1 year', price: 0 }, { name: 'a', price: 1 }, { name: 'b', price: 2 }]);
  assert.equal(o.how_to_join, 'Ask the queue master.');
  assert.deepEqual(Object.keys(o), ['headline', 'perks', 'plans', 'how_to_join']);
  assert.deepEqual(plain(OwnerLib.normalizeOffer({ perks: ['  Free shuttles '] })),
    { headline: '', perks: ['Free shuttles'], plans: [], how_to_join: '' });
});

test('plan status from its sessions', () => {
  const now = Date.parse('2026-12-14T12:00:00Z');
  const plan = { id: 'p', starts_at: '2026-12-14T10:00:00Z', cancelled: false };
  assert.equal(OwnerLib.planStatus(plan, [], now), 'planned');
  assert.equal(OwnerLib.planStatus(plan, [{ plan_id: 'p', ended_at: null }], now), 'running');
  assert.equal(OwnerLib.planStatus(plan, [{ plan_id: 'p', ended_at: '2026-12-14T13:00:00Z' }], now), 'done');
  assert.equal(OwnerLib.planStatus({ ...plan, cancelled: true }, [], now), 'cancelled');
  assert.equal(OwnerLib.planStatus({ ...plan, starts_at: '2026-12-13T23:00:00Z' }, [], now), 'missed');
  assert.equal(OwnerLib.planStatus({ ...plan, starts_at: '2026-12-14T01:00:00Z' }, [], now), 'planned');
});

test('plan times roll past midnight; weekly repeats', () => {
  const t = OwnerLib.buildPlanTimes('2026-12-20', '18:00', '21:30');
  const s = new Date(t.startsAt), e = new Date(t.endsAt);
  assert.equal(s.getDate(), 20);
  assert.equal(s.getHours(), 18);
  assert.equal(e - s, 3.5 * 3600e3);
  const late = OwnerLib.buildPlanTimes('2026-12-31', '22:00', '01:00');
  assert.equal(new Date(late.endsAt).getFullYear(), 2027);
  assert.equal(new Date(late.endsAt).getDate(), 1);
  assert.equal(new Date(late.endsAt) - new Date(late.startsAt), 3 * 3600e3);
  assert.equal(OwnerLib.buildPlanTimes('2026-12-20', '18:00', '').endsAt, null);
  assert.equal(OwnerLib.buildPlanTimes('2026-12-20', '18:00', '18:00'), null);
  assert.equal(OwnerLib.buildPlanTimes('bad', '18:00', '20:00'), null);
  assert.deepEqual(plain(OwnerLib.weeklyDates('2026-12-20', 3)), ['2026-12-20', '2026-12-27', '2027-01-03']);
  assert.equal(OwnerLib.weeklyDates('2026-12-20', 99).length, 12);
  assert.equal(OwnerLib.weeklyDates('2026-12-20', 0).length, 1);
});

test('session kind presets', () => {
  assert.deepEqual(plain(OwnerLib.kindPresets('open')), { membersOnly: false, autoMatch: true });
  assert.deepEqual(plain(OwnerLib.kindPresets('members')), { membersOnly: true });
  assert.deepEqual(plain(OwnerLib.kindPresets('tournament')), { autoMatch: false });
  assert.deepEqual(plain(OwnerLib.kindPresets('other')), {});
  assert.equal(OwnerLib.kindLabel('clinic'), 'Clinic');
});

test('RSVP counts: going up to the limit, the rest on the waitlist', () => {
  assert.deepEqual(plain(OwnerLib.rsvpCounts(12, 24)), { going: 12, waitlist: 0 });
  assert.deepEqual(plain(OwnerLib.rsvpCounts(27, 24)), { going: 24, waitlist: 3 });
  assert.deepEqual(plain(OwnerLib.rsvpCounts(24, 24)), { going: 24, waitlist: 0 });
  assert.deepEqual(plain(OwnerLib.rsvpCounts(12, null)), { going: 12, waitlist: 0 });
  assert.deepEqual(plain(OwnerLib.rsvpCounts(0, 10)), { going: 0, waitlist: 0 });
});
