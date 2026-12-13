const test = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('./load');

const Money = load(['js/money.js'])('Money');

test('formats with the chosen currency symbol', () => {
  assert.match(Money.format(5, 'PHP'), /₱\s?5\.00/);
  assert.match(Money.format(5, 'USD'), /\$\s?5\.00/);
  assert.match(Money.format(-2.5, 'EUR'), /-.*€|€.*-/);
});

test('unknown or empty currency falls back to the default', () => {
  assert.equal(Money.normalize('zz'), Money.DEFAULT_CURRENCY);
  assert.equal(Money.normalize(null), Money.DEFAULT_CURRENCY);
  assert.equal(Money.normalize(' usd '), 'USD');
  assert.equal(Money.format(1, 'nope'), Money.format(1, Money.DEFAULT_CURRENCY));
});

test('zero-decimal currencies step in whole units', () => {
  assert.equal(Money.step('JPY'), 1);
  assert.equal(Money.step('PHP'), 0.01);
  assert.equal(Money.symbol('PHP'), '₱');
});
