/**
 * Shared code for the AI functions (functions/api/*). Runs on Cloudflare
 * Pages Functions; the pure helpers are unit-tested in tests/ai.test.js.
 *
 * Setup (once, Cloudflare dashboard → Pages project → Settings):
 *   • Bindings → Add → Workers AI, variable name AI
 *   • optional variable AI_MODEL to try another model
 */

export const DEFAULT_MODEL = '@cf/meta/llama-3.1-8b-instruct';
// Public values (the same ones the apps ship); override with env vars if needed.
const SUPABASE_URL = 'https://uwlmcpcfgoiivzgvnhpa.supabase.co';
const SUPABASE_KEY = 'sb_publishable_qJPyx2H5VluZlkWyXdUxyg_dctzZgGm';

export function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

export const isUuid = v => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

/** Call a Supabase function as the anonymous app, or as the signed-in user (jwt). → { data } or { error } */
export async function rpc(env, fn, args, jwt) {
  const url = (env.SUPABASE_URL || SUPABASE_URL).replace(/\/$/, '');
  const key = env.SUPABASE_KEY || SUPABASE_KEY;
  let res;
  try {
    res = await fetch(`${url}/rest/v1/rpc/${fn}`, {
      method: 'POST',
      headers: { apikey: key, Authorization: `Bearer ${jwt || key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(args),
    });
  } catch {
    return { error: { message: "Couldn't reach the database", status: 502 } };
  }
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const code = body?.code;
    const status = code === '42501' || res.status === 401 || res.status === 403 ? 403
      : code === 'P0002' ? 404
      : code === 'PGRST202' ? 501
      : 502;
    const message = code === 'PGRST202'
      ? 'AI features need the 008_ai.sql database update.'
      : body?.message || "Couldn't load the data";
    return { error: { message, code, status } };
  }
  return { data: body };
}

/** Run a chat model and return its text ('' if nothing usable came back). */
export async function runModel(env, messages, maxTokens = 500) {
  const out = await env.AI.run(env.AI_MODEL || DEFAULT_MODEL, { messages, max_tokens: maxTokens, temperature: 0.6 });
  const text = typeof out === 'string' ? out
    : out?.response ?? out?.result?.response ?? out?.choices?.[0]?.message?.content ?? '';
  return typeof text === 'string' ? text : '';
}

/** Plain text for the apps: no markdown markers, no runaway length. */
export function cleanText(text, max = 1500) {
  let t = String(text || '')
    .replace(/\r/g, '')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/__(.+?)__/g, '$1')
    .replace(/^#{1,6}\s*/gm, '')
    .replace(/^\s*[*•]\s+/gm, '- ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (t.length > max) {
    const cut = t.slice(0, max);
    const end = Math.max(cut.lastIndexOf('\n'), cut.lastIndexOf('. '));
    t = (end > max * 0.6 ? cut.slice(0, end + 1) : cut).trim();
  }
  return t;
}

// ── AI Coach ─────────────────────────────────────────────────
const COACH_SYSTEM = `You are a warm, upbeat badminton coach at a community club in the Philippines.
Write a short weekly recap for ONE player, speaking to them directly ("you").
Rules:
- Use ONLY the numbers in the data. Never invent games, scores, names or stats.
- Mention other players by the first names given, and only positively or neutrally.
- If they played no games this week, say so kindly, use the last 30 days instead and invite them back.
- Badminton advice must be practical (footwork, serve, net play, defence, rotation, stamina).
- Plain text only: no markdown, no emojis, no headings.
Format exactly:
Line 1: a catchy headline (max 8 words).
Then 3 lines starting with "- " (highlights from the data).
Then one line starting with "Try this week: " (one concrete tip that fits their numbers).
Keep it under 130 words.`;

/** The data the model sees: only what the recap needs. */
export function coachFacts(input) {
  const p = input?.player || {};
  return {
    first_name: p.first_name,
    level: p.level,
    rating: p.rating,
    rating_change_this_week: input?.rating_change_this_week ?? null,
    current_streak: p.streak,
    plays: p.game_types == null ? 'all-rounder' : p.game_types,
    style: p.play_style || 'either',
    this_week: input?.this_week,
    last_week: input?.last_week,
    last_30_days: input?.last_30_days,
    best_hour_last_30_days: input?.best_hour_last_30_days ?? null,
    partners_last_30_days: input?.partners_last_30_days || [],
    opponents_last_30_days: input?.opponents_last_30_days || [],
  };
}

export function coachMessages(input) {
  return [
    { role: 'system', content: COACH_SYSTEM },
    { role: 'user', content: `Player data (JSON):\n${JSON.stringify(coachFacts(input))}` },
  ];
}

/** One recap per player per week, refreshed when they play another game. */
export function coachCacheKey(input) {
  return `coach/v1/${input?.player_id}/${input?.week_start}/${input?.this_week?.games ?? 0}`;
}

// ── Session summary ──────────────────────────────────────────
export const POST_MARKER = '---POST---';

const SESSION_SYSTEM = `You write the after-session report for the owner of a badminton club in the Philippines.
Use ONLY the facts in the data. Never invent numbers or names. Write money with the currency code given (e.g. "PHP 1,250").
Write two parts.
PART 1 — the report: 5 to 7 lines, each starting with "- ". Cover turnout (members, walk-ins, first-timers),
games and court use, the busiest hour, money (entrance, shuttle, collected, court rent if given),
membership candidates by first name (walk-ins with 3+ visits in 60 days) if any, RSVP show-ups if given,
and end with one practical suggestion for the next session.
Then a line containing only ${POST_MARKER}
PART 2 — a short, friendly Facebook post for the club page (40 to 80 words): thank the players, share
one or two fun highlights (games played, close games, busiest hour), invite people to the next session.
The post must NOT mention money, membership candidates or anyone's name. Plain text, no hashtags, no emojis, no markdown.`;

/** The data the model sees for a session (the saved note is not sent). */
export function sessionFacts(input) {
  const { saved, ...facts } = input || {};
  return facts;
}

export function sessionMessages(input) {
  return [
    { role: 'system', content: SESSION_SYSTEM },
    { role: 'user', content: `Session data (JSON):\n${JSON.stringify(sessionFacts(input))}` },
  ];
}

/** Model output → { summary, post }. Tolerates a missing marker or "PART 1" labels. */
export function splitReport(text) {
  const raw = String(text || '');
  const i = raw.indexOf(POST_MARKER);
  const strip = s => s.replace(/^\s*(PART\s*[12][^\n]*|REPORT:?|POST:?|Facebook post:?)\s*$/gim, '');
  const summary = cleanText(strip(i >= 0 ? raw.slice(0, i) : raw), 3000);
  const post = i >= 0 ? cleanText(strip(raw.slice(i + POST_MARKER.length)), 1200) : '';
  return { summary, post };
}
