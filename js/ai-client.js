/**
 * AiClient — calls the AI functions (functions/api/*) and turns their plain
 * text into safe HTML. Used by the queue master app, the owner page and the
 * player app.
 */
const AiClient = (() => {
  async function post(path, body, token) {
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    let res;
    try {
      res = await fetch(path, { method: 'POST', headers, body: JSON.stringify(body) });
    } catch {
      return { error: "Couldn't reach the server. Check your connection and try again." };
    }
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const fallback = res.status === 404 || res.status === 405
        ? "AI features aren't deployed on this site yet."
        : `Something went wrong (${res.status}). Try again in a minute.`;
      return { error: data?.error || fallback, status: res.status };
    }
    return data || { error: 'Empty answer from the server.' };
  }

  /** Member's weekly recap. → { text, weekStart, generatedAt } or { error } */
  const coach = (clubId, deviceId) => post('/api/coach', { clubId, deviceId });

  /** Session report + Facebook post. → { summary, post, generatedAt, saved } or { error } */
  const sessionSummary = (token, sessionId, force = false) =>
    post('/api/session-summary', { sessionId, force: !!force }, token);

  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  /** AI text → HTML: "- " lines become a list, other lines paragraphs. Everything is escaped. */
  function textToHtml(text) {
    const out = [];
    let list = [];
    const flush = () => { if (list.length) { out.push(`<ul>${list.join('')}</ul>`); list = []; } };
    for (const raw of String(text || '').split('\n')) {
      const line = raw.trim();
      if (!line) { flush(); continue; }
      const item = line.match(/^[-*•]\s+(.*)$/);
      if (item) { list.push(`<li>${esc(item[1])}</li>`); continue; }
      flush();
      out.push(`<p>${esc(line)}</p>`);
    }
    flush();
    return out.join('');
  }

  /** Copy text to the clipboard; true if it worked. */
  async function copy(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  }

  return { coach, sessionSummary, textToHtml, copy };
})();
