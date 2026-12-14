const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { load } = require('./load');

const lib = () => import(pathToFileURL(path.join(__dirname, '..', 'ai', 'lib.mjs')).href);

test('cleanText strips markdown and keeps "- " lists', async () => {
  const { cleanText } = await lib();
  const out = cleanText('## **Great week!**\n* You won 5\n• Close games\n\n\n\nTry this week: net play');
  assert.equal(out, 'Great week!\n- You won 5\n- Close games\n\nTry this week: net play');
});

test('cleanText cuts long text at a sentence or line end', async () => {
  const { cleanText } = await lib();
  const long = 'Short line.\n' + 'word '.repeat(400);
  const out = cleanText(long, 100);
  assert.ok(out.length <= 100);
});

test('splitReport separates the report from the Facebook post', async () => {
  const { splitReport, POST_MARKER } = await lib();
  const r = splitReport(`PART 1\n- 24 players\n- 40 games\n${POST_MARKER}\nPART 2\nThanks everyone for a great night!`);
  assert.equal(r.summary, '- 24 players\n- 40 games');
  assert.equal(r.post, 'Thanks everyone for a great night!');
});

test('splitReport without the marker keeps everything as the summary', async () => {
  const { splitReport } = await lib();
  assert.deepEqual(splitReport('- only a report'), { summary: '- only a report', post: '' });
});

test('coach data sent to the AI has no ids or contact details', async () => {
  const { coachFacts, coachMessages, coachCacheKey } = await lib();
  const input = {
    player_id: '11111111-1111-1111-1111-111111111111', week_start: '2026-12-14',
    player: { first_name: 'Ana', level: 'C', rating: 1500, streak: 2, game_types: null, play_style: 'competitive' },
    this_week: { games: 4, wins: 3 },
  };
  const facts = coachFacts(input);
  assert.equal(facts.first_name, 'Ana');
  assert.equal(facts.plays, 'all-rounder');
  assert.ok(!('player_id' in facts));
  const user = coachMessages(input)[1].content;
  assert.ok(!user.includes(input.player_id));
  assert.equal(coachCacheKey(input), `coach/v1/${input.player_id}/2026-12-14/4`);
});

test('the saved summary is not sent back to the AI', async () => {
  const { sessionFacts } = await lib();
  const facts = sessionFacts({ session: { name: 'Tue' }, saved: { summary: 'old' } });
  assert.deepEqual(facts, { session: { name: 'Tue' } });
});

test('isUuid', async () => {
  const { isUuid } = await lib();
  assert.ok(isUuid('11111111-1111-1111-1111-111111111111'));
  assert.ok(!isUuid('nope'));
  assert.ok(!isUuid(null));
});

test('AiClient.textToHtml escapes and builds lists', () => {
  const get = load(['js/ai-client.js']);
  const html = get('AiClient').textToHtml('Big <b>week</b>\n- won 5 & lost 1\n- close games\nTry this: <script>');
  assert.equal(html,
    '<p>Big &lt;b&gt;week&lt;/b&gt;</p><ul><li>won 5 &amp; lost 1</li><li>close games</li></ul><p>Try this: &lt;script&gt;</p>');
});
