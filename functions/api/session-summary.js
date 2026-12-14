/**
 * POST /api/session-summary  { sessionId, force? }   (Authorization: Bearer <queue master / owner token>)
 *   →  { summary, post, generatedAt, saved }
 *
 * AI report for a finished session, plus a ready-to-post Facebook message.
 * The caller's own sign-in is passed to the database, which only answers
 * that club's queue masters and the owner (supabase/008_ai.sql). The result
 * is saved, so opening it again costs nothing; force=true writes a new one.
 */
import { json, isUuid, rpc, runModel, splitReport, sessionMessages } from '../../ai/lib.mjs';

export async function onRequestPost({ request, env }) {
  const auth = request.headers.get('Authorization') || '';
  const jwt = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!jwt) return json({ error: 'Sign in first' }, 401);

  const body = await request.json().catch(() => null);
  const sessionId = body?.sessionId;
  if (!isUuid(sessionId)) return json({ error: 'Bad request' }, 400);

  const { data: input, error } = await rpc(env, 'session_summary_input', { p_session_id: sessionId }, jwt);
  if (error) return json({ error: error.message }, error.status || 502);
  if (!input?.session?.ended) return json({ error: 'The summary is written once the session has ended.' }, 409);

  if (input.saved && !body?.force) {
    return json({ summary: input.saved.summary, post: input.saved.post || '', generatedAt: input.saved.created_at, saved: true });
  }
  if (!env.AI) return json({ error: "AI summaries aren't switched on yet (Workers AI binding missing)." }, 503);

  let result = { summary: '', post: '' };
  try {
    result = splitReport(await runModel(env, sessionMessages(input), 700));
  } catch (e) {
    console.error('session-summary: model failed', e);
  }
  if (!result.summary) return json({ error: 'The AI is busy right now. Try again in a minute.' }, 502);

  const saved = await rpc(env, 'save_session_summary',
    { p_session_id: sessionId, p_summary: result.summary, p_post: result.post }, jwt);
  return json({ ...result, generatedAt: new Date().toISOString(), saved: !saved.error });
}

export const onRequest = () => json({ error: 'Use POST' }, 405);
