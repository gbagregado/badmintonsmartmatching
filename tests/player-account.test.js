const test = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('./load');

const PlayerAccount = load(['player/js/player-account.js'])('PlayerAccount');
// Objects from the vm context have another realm's prototypes: compare as plain data.
const plain = v => JSON.parse(JSON.stringify(v));

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

test('login IDs are normalised like the database does', () => {
  assert.equal(PlayerAccount.normalizeLogin(' Ann.Cruz '), 'ann.cruz');
  assert.equal(PlayerAccount.normalizeLogin('(0917) 123 4567'), '09171234567');
  assert.equal(PlayerAccount.loginProblem('ann'), null);
  assert.equal(PlayerAccount.loginProblem('+63 917 123 4567'), null);
  assert.match(PlayerAccount.loginProblem(''), /Enter a login ID/);
  assert.match(PlayerAccount.loginProblem('ab'), /3–40/);
  assert.match(PlayerAccount.loginProblem('ann@cruz'), /3–40/);
});

test('password rules', () => {
  assert.match(PlayerAccount.passwordProblem('12345'), /at least 6/);
  assert.equal(PlayerAccount.passwordProblem('123456'), null);
  assert.equal(PlayerAccount.passwordProblem('123456', '123456'), null);
  assert.match(PlayerAccount.passwordProblem('123456', '123457'), /don't match/);
  assert.match(PlayerAccount.passwordProblem('x'.repeat(73)), /at most 72/);
});

test('the account copy drops the weight and carries valid clubs', () => {
  const p = { displayName: 'Ann', weightKg: 60, skillLevel: 'C', playsAs: 'F' };
  const out = plain(PlayerAccount.forCloud(p, [{ id: A, name: 'Smash', code: 'SMASH7' }, { id: 'bad' }]));
  assert.deepEqual(out, { displayName: 'Ann', skillLevel: 'C', playsAs: 'F', clubs: [{ id: A, name: 'Smash', code: 'SMASH7' }] });
  assert.equal(PlayerAccount.forCloud(null, []), null);
});

test('restoring from the account', () => {
  const r = plain(PlayerAccount.fromCloud({ displayName: 'Ann', weightKg: 99, clubs: [{ id: A, name: 'Smash', code: 'S' }] }));
  assert.deepEqual(r, { profile: { displayName: 'Ann' }, clubs: [{ id: A, name: 'Smash', code: 'S' }] });
  assert.deepEqual(plain(PlayerAccount.fromCloud(null)), { profile: null, clubs: [] });
  assert.equal(PlayerAccount.fromCloud({ displayName: '  ' }).profile, null);
});

test('merging clubs keeps this phone first and adds the rest', () => {
  const merged = plain(PlayerAccount.mergeClubs(
    [{ id: A, name: 'Local', code: 'L' }],
    [{ id: A, name: 'Cloud', code: 'C' }, { id: B, name: 'Other', code: 'O' }],
  ));
  assert.deepEqual(merged.map(c => c.name), ['Local', 'Other']);
});
