/**
 * Player Account — pure helpers for player accounts (login ID + password).
 *
 * The account keeps this phone's device key and a copy of the profile, so
 * signing in on another phone brings both back. The weight never leaves the
 * phone; the list of joined clubs travels with the profile so a new phone
 * doesn't need the club codes again.
 */
const PlayerAccount = (() => {
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  /** Same rule as the database: " Ann.Cruz " → "ann.cruz", "0917 123 4567" → "09171234567". */
  function normalizeLogin(s) {
    return String(s ?? '').trim().replace(/[\s()]/g, '').toLowerCase();
  }

  /** A message for the player, or null when the login ID is fine. */
  function loginProblem(login) {
    const l = normalizeLogin(login);
    if (!l) return 'Enter a login ID — a username or your mobile number.';
    if (!/^[a-z0-9._+-]{3,40}$/.test(l)) return 'Use 3–40 letters, numbers or . _ - + for your login ID.';
    return null;
  }

  /** A message for the player, or null. Pass confirm only when creating a password. */
  function passwordProblem(password, confirm) {
    const p = String(password ?? '');
    if (p.length < 6) return 'Use a password of at least 6 characters.';
    if (p.length > 72) return 'Use a password of at most 72 characters.';
    if (confirm !== undefined && p !== String(confirm ?? '')) return "The passwords don't match.";
    return null;
  }

  const cleanClubs = list => (Array.isArray(list) ? list : [])
    .filter(c => c && UUID_RE.test(String(c.id)))
    .map(c => ({ id: String(c.id), name: String(c.name ?? ''), code: String(c.code ?? '') }));

  /** What the account stores: the profile without the weight, plus the joined clubs. */
  function forCloud(profile, clubs) {
    if (!profile || typeof profile !== 'object') return null;
    const { weightKg, clubs: _ignored, ...rest } = profile;
    return { ...rest, clubs: cleanClubs(clubs) };
  }

  /** Back from the account: { profile (null if unusable), clubs }. */
  function fromCloud(saved) {
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return { profile: null, clubs: [] };
    const { clubs, weightKg, ...profile } = saved;
    const usable = typeof profile.displayName === 'string' && profile.displayName.trim() !== '';
    return { profile: usable ? profile : null, clubs: cleanClubs(clubs) };
  }

  /** Clubs on this phone plus the account's, by id (this phone's entries win). */
  function mergeClubs(local, restored) {
    const out = cleanClubs(local);
    for (const c of cleanClubs(restored)) if (!out.some(x => x.id === c.id)) out.push(c);
    return out;
  }

  return { normalizeLogin, loginProblem, passwordProblem, forCloud, fromCloud, mergeClubs };
})();
