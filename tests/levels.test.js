const test = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('./load');

const Levels = load(['js/levels.js'])('Levels');

test('every letter belongs to exactly one category', () => {
  for (const l of Levels.ORDER) {
    assert.equal(Levels.CATEGORIES.filter(c => c.letters.includes(l)).length, 1, l);
  }
  for (const c of Levels.CATEGORIES) assert.ok(c.letters.includes(c.suggested));
});

test('quiz maps answers onto the whole scale', () => {
  assert.equal(Levels.fromQuiz([0, 0, 0, 0, 0]), 'G');
  assert.equal(Levels.fromQuiz([3, 3, 3, 3, 3]), 'A+');
  const mid = Levels.fromQuiz([]);
  assert.equal(Levels.categoryOf(mid).id, 'intermediate');
  assert.equal(Levels.fromCategory('beginner'), 'F');
  assert.equal(Levels.describe('C+'), 'C+ · Intermediate');
});
