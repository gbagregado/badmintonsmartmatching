/**
 * POST /api/coach  { clubId, deviceId }  →  { text, weekStart, generatedAt }
 *
 * AI Coach weekly recap for a member (player app → Insights). The database
 * checks the phone is linked to a member and returns only their own numbers
 * (supabase/008_ai.sql → coach_input). One recap per player per week, made
 * again only after they play another game.
 */
import { json, isUuid, rpc, runModel, cleanText, coachMessages, coachCacheKey } from '../../ai/lib.mjs';

export async function onRequestPost({ request, env, waitUntil }) {
  const body = await request.json().catch(() => null);
  const clubId = body?.clubId;
  const deviceId = body?.deviceId;
  if (!isUuid(clubId) || typeof deviceId !== 'string' || deviceId.length < 8 || deviceId.length > 100) {
    return json({ error: 'Bad request' }, 400);
  }
  if (!env.AI) return json({ error: "AI Coach isn't switched on yet. Ask the club owner." }, 503);

  const { data: input, error } = await rpc(env, 'coach_input', { p_club_id: clubId, p_device_id: deviceId });
  if (error) return json({ error: error.message }, error.status || 502);

  const cache = caches.default;
  const cacheKey = new Request(new URL(`/__ai-cache/${coachCacheKey(input)}`, request.url).toString());
  const hit = await cache.match(cacheKey);
  if (hit) return json({ ...(await hit.json()), cached: true });

  let text = '';
  try {
    text = cleanText(await runModel(env, coachMessages(input), 400), 1500);
  } catch (e) {
    console.error('coach: model failed', e);
  }
  if (!text) return json({ error: 'The coach is busy right now. Try again in a minute.' }, 502);

  const out = { text, weekStart: input.week_start, generatedAt: new Date().toISOString() };
  waitUntil(cache.put(cacheKey, new Response(JSON.stringify(out), {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=604800' },
  })));
  return json(out);
}

export const onRequest = () => json({ error: 'Use POST' }, 405);
