const test = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('./load');

const get = load(['js/fairness.js']);
const FairnessEngine = get('FairnessEngine');

const players = [
  { id: 'a', name: 'Ann', rating: 1500 },
  { id: 'b', name: 'Ben', rating: 1500 },
  { id: 'c', name: 'Cat', rating: 1500 },
  { id: 'd', name: 'Dan', rating: 1500 },
  { id: 'x', name: '<img src=x onerror=alert(1)>', rating: 900 },
];

test('balanced teams pass', () => {
  const f = FairnessEngine.analyze({ teamA: ['a', 'b'], teamB: ['c', 'd'], allPlayers: players });
  assert.equal(f.balance.level, 'ok');
  assert.equal(f.overall, 'ok');
});

test('large rating gap is a violation', () => {
  const f = FairnessEngine.analyze({ teamA: ['a', 'b'], teamB: ['c', 'x'], allPlayers: players });
  assert.equal(f.balance.diff, 300);
  assert.equal(f.balance.level, 'warning');
  const g = FairnessEngine.analyze({
    teamA: ['a', 'b'], teamB: ['x', 'x2'],
    allPlayers: [...players, { id: 'x2', name: 'Z', rating: 700 }],
  });
  assert.equal(g.balance.level, 'violation');
});

test('exclusions are a violation in either direction', () => {
  const f = FairnessEngine.analyze({
    teamA: ['a', 'b'], teamB: ['c', 'd'], allPlayers: players, exclusions: { d: ['a'] },
  });
  assert.equal(f.exclusions.level, 'violation');
  assert.equal(f.overall, 'violation');
});

test('frequent partners are flagged', () => {
  const recent = Array.from({ length: 3 }, () => ({ team_a: ['a', 'b'], team_b: ['c', 'd'], is_active: false }));
  const f = FairnessEngine.analyze({ teamA: ['a', 'b'], teamB: ['c', 'd'], allPlayers: players, recentMatches: recent });
  assert.equal(f.frequency.level, 'warning');
});

test('renderFlags escapes player names', () => {
  const f = FairnessEngine.analyze({
    teamA: ['a', 'b'], teamB: ['c', 'x'], allPlayers: players, exclusions: { a: ['x'] },
  });
  const html = FairnessEngine.renderFlags(f);
  assert.ok(!html.includes('<img'), html);
  assert.ok(html.includes('&lt;img'), html);
});
