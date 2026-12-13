const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

/**
 * Minimal fake of the supabase-js query builder over in-memory tables.
 * `noConstraint` lists tables whose upsert fails with 42P10, like the live
 * settings table did.
 */
function fakeSupabase({ tables, noConstraint = [] }) {
  const calls = [];
  function from(table) {
    const rows = tables[table] || (tables[table] = []);
    let op = null, payload = null, filters = [], onConflict = null;
    const sameKey = (a, b) => onConflict.split(',').every(k => a[k] === b[k]);
    const q = {
      select() { op = op || 'select'; return q; },
      upsert(r, o) { op = 'upsert'; payload = r; onConflict = o?.onConflict; return q; },
      update(r) { op = 'update'; payload = r; return q; },
      insert(r) { op = 'insert'; payload = Array.isArray(r) ? r : [r]; return q; },
      delete() { op = 'delete'; return q; },
      eq(k, v) { filters.push(r => r[k] === v); return q; },
      not(k, opr, v) {
        if (opr === 'in') {
          const keep = v.slice(1, -1).split(',').map(x => x.replace(/^"|"$/g, ''));
          filters.push(r => !keep.includes(String(r[k])));
        } else if (opr === 'is') {
          filters.push(r => r[k] != null);
        }
        return q;
      },
      in() { return q; },
      order() { return q; },
      limit() { return q; },
      then(resolve) {
        calls.push({ table, op });
        const match = r => filters.every(f => f(r));
        if (op === 'upsert') {
          if (noConstraint.includes(table)) {
            return resolve({ error: { code: '42P10', message: 'there is no unique or exclusion constraint matching the ON CONFLICT specification' } });
          }
          for (const r of payload) {
            const i = rows.findIndex(x => sameKey(x, r));
            if (i >= 0) rows[i] = { ...rows[i], ...r }; else rows.push({ ...r });
          }
          return resolve({ error: null });
        }
        if (op === 'update') {
          const hit = rows.filter(match);
          hit.forEach(r => Object.assign(r, payload));
          return resolve({ data: hit, error: null });
        }
        if (op === 'insert') { rows.push(...payload.map(r => ({ ...r }))); return resolve({ error: null }); }
        if (op === 'select') return resolve({ data: rows.filter(match), error: null });
        if (op === 'delete') {
          const keep = rows.filter(r => !match(r));
          rows.length = 0;
          rows.push(...keep);
          return resolve({ error: null });
        }
        return resolve({ error: null });
      },
    };
    return q;
  }
  return {
    calls,
    client: {
      from,
      auth: {
        onAuthStateChange() {},
        getSession: async () => ({ data: { session: null } }),
      },
    },
  };
}

async function loadCloud(fake) {
  const context = vm.createContext({
    console: { log() {}, warn() {}, error() {} },
    window: { supabase: { createClient: () => fake.client } },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'js/cloud.js'), 'utf8'), context);
  const Cloud = vm.runInContext('Cloud', context);
  assert.equal(await Cloud.init(), true);
  Cloud.setClub(CLUB);
  return Cloud;
}

const CLUB = { id: 'club-a', name: 'Club A', code: 'CLUBA' };

test('updateSettings falls back to update/insert when the table has no matching constraint', async () => {
  const tables = { players: [], badminton_settings: [{ club_id: 'club-a', key: 'courtCount', value: 6 }] };
  const fake = fakeSupabase({ tables, noConstraint: ['badminton_settings'] });
  const Cloud = await loadCloud(fake);
  const errors = [];
  Cloud.onError((label, e) => errors.push(e));

  assert.equal(await Cloud.updateSettings({ courtCount: 4, shuttleCost: 2.5, maxPointsPerSet: NaN }), true);
  assert.deepEqual(errors, []);
  const byKey = Object.fromEntries(tables.badminton_settings.map(r => [r.key, r.value]));
  assert.equal(byKey.courtCount, 4, 'existing row updated');
  assert.equal(byKey.shuttleCost, 2.5, 'missing row inserted');
  assert.equal('maxPointsPerSet' in byKey, false, 'NaN setting skipped');
  assert.equal(tables.badminton_settings.length, 2, 'no duplicate rows');
});

test('upserts use ON CONFLICT directly when the constraint exists', async () => {
  const tables = { players: [], badminton_settings: [] };
  const fake = fakeSupabase({ tables });
  const Cloud = await loadCloud(fake);
  const before = fake.calls.length; // init reads players to test the connection
  assert.equal(await Cloud.updateSettings({ courtCount: 4 }), true);
  assert.deepEqual(fake.calls.slice(before).map(c => c.op), ['upsert']);
});

test('a missing payments table does not stop a cloud reset', async () => {
  const tables = { badminton_settings: [], players: [{ id: 'old' }], matches: [{ id: 'm1' }] };
  const fake = fakeSupabase({ tables });
  const from = fake.client.from;
  fake.client.from = table => {
    if (table !== 'badminton_payments') return from(table);
    const err = { code: 'PGRST205', message: "Could not find the table 'public.payments' in the schema cache" };
    const q = { upsert: () => q, delete: () => q, eq: () => q, not: () => q, then: r => r({ error: err }) };
    return q;
  };
  const Cloud = await loadCloud(fake);
  const errors = [];
  Cloud.onError(label => errors.push(label));

  const ok = await Cloud.pushAll(
    { players: [], matches: [], activeMatches: [], courts: [], queue: [], settings: { courtCount: 4 }, payments: [{ id: 'p', playerId: 'x', amount: 1, type: 'charge', createdAt: 0 }] },
    { prune: true },
  );
  assert.equal(ok, true);
  assert.equal(errors.length, 1, 'reported once');
  assert.match(errors[0], /badminton_payments table missing/);
});

test('nothing syncs until a club is chosen', async () => {
  const fake = fakeSupabase({ tables: { players: [] } });
  const context = vm.createContext({
    console: { log() {}, warn() {}, error() {} },
    window: { supabase: { createClient: () => fake.client } },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'js/cloud.js'), 'utf8'), context);
  const Cloud = vm.runInContext('Cloud', context);
  assert.equal(await Cloud.init(), true);
  assert.equal(Cloud.isOnline(), true);
  assert.equal(Cloud.isConnected(), false, 'no club yet');
  assert.equal(await Cloud.updateSettings({ courtCount: 4 }), false);
  Cloud.setClub(CLUB);
  assert.equal(Cloud.isConnected(), true);
});

test('writes carry the club and a prune only deletes that club\'s rows', async () => {
  const tables = {
    badminton_settings: [],
    badminton_payments: [],
    courts: [{ club_id: 'club-b', id: 'court-1', name: 'Court 1' }],
    queue: [],
    players: [
      { club_id: 'club-a', id: 'a-old' },
      { club_id: 'club-b', id: 'b-player' },
    ],
    matches: [{ club_id: 'club-b', id: 'b-match' }],
  };
  const fake = fakeSupabase({ tables });
  const Cloud = await loadCloud(fake);

  const ok = await Cloud.pushAll({
    players: [{ id: 'a-new', name: 'New', skillLevel: 'C', createdAt: 0 }],
    matches: [], activeMatches: [],
    courts: [{ id: 'court-1', name: 'Court 1', status: 'available', currentMatchId: null }],
    queue: [], settings: { courtCount: 1, currency: 'PHP' }, payments: [],
  }, { prune: true });
  assert.equal(ok, true);

  assert.deepEqual(tables.players.map(p => p.id).sort(), ['a-new', 'b-player'], 'club B player kept, stale club A player pruned');
  assert.deepEqual(tables.matches.map(m => m.id), ['b-match'], 'club B history kept');
  assert.equal(tables.courts.length, 2, 'same court id in two clubs');
  assert.ok(tables.courts.every(c => c.club_id), 'courts carry a club');
  assert.ok(tables.badminton_settings.every(r => r.club_id === 'club-a'));
  assert.equal(tables.players.find(p => p.id === 'a-new').club_id, 'club-a');
});
