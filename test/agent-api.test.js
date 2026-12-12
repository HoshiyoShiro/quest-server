// Run with: npm test   (node --test). Uses a temp data dir and a random port; never touches data/.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-test-'));
process.env.DATA_DIR = DATA_DIR; // must be set before the server modules load

const { server } = require('../server');
const keys = require('../agent-keys');
const rules = require('../agent-rules');
const storage = require('../storage');
const openapi = require('../openapi.json');

const API = '/api/agent/v1';
const STATE_KEY = { 'daily-quests': 'dailyQuests', 'weekly-quests': 'weeklyQuests', 'monthly-quests': 'monthlyQuests', goals: 'goals', rewards: 'rewards', quotes: 'quotes' };
let base;

before(async () => {
  assert.equal(storage.DATA_DIR, path.resolve(DATA_DIR));
  assert.notEqual(storage.DATA_DIR, path.join(__dirname, '..', 'data'));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + server.address().port;
});
after(() => {
  server.close();
  if (server.closeAllConnections) server.closeAllConnections();
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
});

// a state the web UI would have saved today (so no rollover is pending)
function uiState(extra) {
  return { points: 0, lifetimePoints: 0, dailyQuests: [], weeklyQuests: [], monthlyQuests: [], goals: [], rewards: [], history: [], quotes: [],
    bestStreak: 0, completedCount: 0, redeemedCount: 0, dayLog: {}, seasonXp: 0, seasonKey: rules.getSeasonKey(),
    lastActiveDate: rules.todayStr(), lastWeekStart: rules.getWeekStart(), lastMonthKey: rules.getSeasonKey(),
    freezeTokens: 0, freezeEarnedTotal: 0, dailyActivityPoints: 0, weeklyActivityPoints: 0, monthlyActivityPoints: 0,
    unlockedAchievements: {}, pinnedRewardId: null, ...extra };
}
let n = 0;
function newProfile(extra) {
  const name = 'p' + (++n);
  fs.writeFileSync(storage.profilePath(name), JSON.stringify(uiState(extra)));
  return name;
}
const readProfile = name => JSON.parse(fs.readFileSync(storage.profilePath(name), 'utf8'));
function newKey(profile, scope, label) { return keys.createKey(profile, scope || 'write', label || 'test-agent'); }

async function call(method, p, opts = {}) {
  const headers = { ...opts.headers };
  if (opts.key) headers.Authorization = 'Bearer ' + opts.key;
  let body = opts.raw;
  if (opts.body !== undefined) { body = JSON.stringify(opts.body); headers['Content-Type'] = 'application/json'; }
  const res = await fetch(base + p, { method, headers, body });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch (e) { /* not json */ }
  return { status: res.status, json, headers: res.headers, text };
}
const agent = (key, method, p, body, headers) => call(method, API + p, { key, body, headers });

test('create-key stores only a hash, with metadata', () => {
  const profile = newProfile();
  const { key, rec } = newKey(profile, 'read', 'my agent');
  assert.match(key, /^qk_[A-Za-z0-9_-]{43}$/);
  const file = fs.readFileSync(path.join(DATA_DIR, '_agent', 'api-keys.json'), 'utf8');
  assert.ok(!file.includes(key), 'plaintext key must not be stored');
  assert.ok(file.includes(storage.sha256(key)));
  assert.deepEqual(Object.keys(rec).sort(), ['created', 'hash', 'id', 'label', 'profile', 'scope']);
  assert.equal(rec.profile, profile);
  assert.throws(() => keys.createKey('nope-missing', 'read', 'x'), /does not exist/);
  assert.throws(() => keys.createKey(profile, 'admin', 'x'), /scope/);
});

test('key files are not reachable through the unauthenticated web routes', async () => {
  newKey(newProfile());
  const list = await call('GET', '/api/profiles');
  assert.ok(!list.json.profiles.some(p => /key|agent|audit/.test(p)), JSON.stringify(list.json));
  assert.equal((await call('GET', '/api/state/api-keys')).status, 404);
});

test('CLI creates, lists and revokes keys; the key is printed once', () => {
  const profile = newProfile();
  const run = (...args) => spawnSync(process.execPath, [path.join(__dirname, '..', 'server.js'), ...args], { env: { ...process.env, DATA_DIR }, encoding: 'utf8' });
  const created = run('--create-key', profile, '--scope', 'write', '--label', 'cli-test');
  assert.equal(created.status, 0, created.stderr);
  const key = created.stdout.match(/qk_[A-Za-z0-9_-]{43}/)[0];
  const id = created.stdout.match(/id ([0-9a-f]{8})/)[1];
  assert.ok(keys.authenticate(key), 'server process sees keys made by the CLI without a restart');
  const listed = run('--list-keys');
  assert.ok(listed.stdout.includes(id) && listed.stdout.includes('cli-test'));
  assert.ok(!listed.stdout.includes(key) && !listed.stderr.includes(key));
  assert.notEqual(run('--create-key', 'does-not-exist').status, 0);
  assert.equal(run('--revoke-key', id).status, 0);
  assert.equal(keys.authenticate(key), null, 'revoked key must stop working');
  assert.notEqual(run('--revoke-key', id).status, 0);
});

test('401 for missing or bad keys, 403 for a read key that writes', async () => {
  const profile = newProfile();
  const read = newKey(profile, 'read').key;
  assert.equal((await call('GET', API + '/profile')).status, 401);
  const bad = await call('GET', API + '/profile', { key: 'qk_' + 'A'.repeat(43) });
  assert.equal(bad.status, 401);
  assert.deepEqual(Object.keys(bad.json.error).sort(), ['code', 'message']);
  assert.equal(bad.json.error.code, 'unauthorized');
  assert.equal(bad.headers.get('www-authenticate'), 'Bearer realm="quest-agent-api"');
  assert.equal((await agent(read, 'GET', '/profile')).status, 200);
  const denied = await agent(read, 'POST', '/rewards', { name: 'x' });
  assert.equal(denied.status, 403);
  assert.equal(denied.json.error.code, 'forbidden');
  assert.equal((await agent(read, 'DELETE', '/rewards/abc')).status, 403);
  assert.equal(readProfile(profile).rewards.length, 0);
});

test('a key only reaches its own profile', async () => {
  const a = newProfile({ points: 11 }), b = newProfile({ points: 22 });
  assert.equal((await agent(newKey(a).key, 'GET', '/profile')).json.points, 11);
  assert.equal((await agent(newKey(b).key, 'GET', '/profile')).json.points, 22);
});

test('CORS stays closed and preflights do not succeed', async () => {
  const r = await call('OPTIONS', API + '/profile', { headers: { Origin: 'http://evil.example', 'Access-Control-Request-Method': 'GET' } });
  assert.ok(r.status >= 400);
  assert.equal(r.headers.get('access-control-allow-origin'), null);
  const ok = await agent(newKey(newProfile()).key, 'GET', '/profile');
  assert.equal(ok.headers.get('access-control-allow-origin'), null);
});

const CREATE = {
  'daily-quests': { name: 'Stretch', points: 5, category: 'Health', days: [1, 3, 5] },
  'weekly-quests': { name: 'Clean room', points: 40 },
  'monthly-quests': { name: 'Review budget', points: 80, category: 'Money' },
  goals: { name: 'Save up', points: 500 },
  rewards: { name: 'Movie night', cost: 50, rarity: 'rare' },
  quotes: { text: 'Keep going.', author: 'Me' }
};
const PATCH = {
  'daily-quests': { points: 8, days: [0, 6] }, 'weekly-quests': { name: 'Tidy room' }, 'monthly-quests': { category: '' },
  goals: { points: 600 }, rewards: { cost: 75, rarity: 'epic' }, quotes: { author: 'You' }
};
for (const [coll, body] of Object.entries(CREATE)) {
  test('CRUD on ' + coll, async () => {
    const profile = newProfile();
    const key = newKey(profile).key;
    const created = await agent(key, 'POST', '/' + coll, body);
    assert.equal(created.status, 201, created.text);
    const id = created.json.id;
    assert.match(id, /^[0-9a-f-]{8}$/);
    assert.equal(created.headers.get('location'), API + '/' + coll + '/' + id);
    assert.equal(created.headers.get('etag'), '"' + created.json.version + '"');
    for (const [k, v] of Object.entries(body)) assert.deepEqual(created.json[k], v);
    assert.equal(readProfile(profile)[STATE_KEY[coll]].length, 1);

    const list = await agent(key, 'GET', '/' + coll);
    assert.equal(list.status, 200);
    assert.equal(list.json.total, 1);
    assert.equal(list.json.items[0].id, id);

    const got = await agent(key, 'GET', '/' + coll + '/' + id);
    assert.equal(got.status, 200);
    assert.equal(got.json.version, created.json.version);
    assert.equal(got.headers.get('etag'), created.headers.get('etag'));

    const patched = await agent(key, 'PATCH', '/' + coll + '/' + id, PATCH[coll]);
    assert.equal(patched.status, 200, patched.text);
    for (const [k, v] of Object.entries(PATCH[coll])) assert.deepEqual(patched.json[k], v);
    assert.notEqual(patched.json.version, created.json.version);
    assert.equal(patched.json.id, id);

    assert.equal((await agent(key, 'DELETE', '/' + coll + '/' + id)).status, 204);
    assert.equal((await agent(key, 'GET', '/' + coll + '/' + id)).status, 404);
    assert.equal((await agent(key, 'DELETE', '/' + coll + '/' + id)).status, 404);
    assert.equal((await agent(key, 'GET', '/' + coll)).json.total, 0);
  });
}

test('created items have the same shape as UI-created items', async () => {
  const key = newKey(newProfile()).key;
  const d = (await agent(key, 'POST', '/daily-quests', { name: 'Walk' })).json;
  delete d.id; delete d.version;
  assert.deepEqual(d, { name: 'Walk', points: 10, category: '', days: [], streak: 0, completedToday: false, doneCount: 0, missedCount: 0 });
  const r = (await agent(key, 'POST', '/rewards', { name: 'Cake' })).json;
  assert.equal(r.cost, 100);
  assert.equal(r.rarity, 'common');
});

test('list filters and pagination, achievements, profile summary', async () => {
  const profile = newProfile({ points: 30, lifetimePoints: 130, unlockedAchievements: { first_blood: '2026-01-01' },
    goals: [1, 2, 3].map(i => ({ id: 'g' + i, name: 'Goal ' + i, points: 10, category: i === 1 ? 'a' : '', completed: i === 3 })) });
  const key = newKey(profile, 'read').key;
  assert.equal((await agent(key, 'GET', '/goals?limit=2')).json.items.length, 2);
  assert.equal((await agent(key, 'GET', '/goals?offset=2')).json.items[0].id, 'g3');
  assert.equal((await agent(key, 'GET', '/goals?done=true')).json.total, 1);
  assert.equal((await agent(key, 'GET', '/goals?category=a')).json.items[0].id, 'g1');
  assert.equal((await agent(key, 'GET', '/goals?limit=0')).status, 422);
  assert.equal((await agent(key, 'GET', '/goals?bogus=1')).status, 422);
  const ach = await agent(key, 'GET', '/achievements');
  assert.equal(ach.json.items.find(a => a.id === 'first_blood').unlocked, true);
  assert.equal((await agent(key, 'GET', '/achievements/first_blood')).json.unlockedOn, '2026-01-01');
  assert.equal((await agent(key, 'GET', '/achievements/nope')).status, 404);
  const sum = await agent(key, 'GET', '/profile');
  assert.equal(sum.json.points, 30);
  assert.equal(sum.json.rank.level, 2);
  assert.equal(sum.json.counts.goals, 3);
  assert.equal(sum.json.stale, false);
});

test('validation rejects bad fields with 422 and the error shape', async () => {
  const profile = newProfile();
  const key = newKey(profile).key;
  const bad = [
    ['/daily-quests', {}], // name required
    ['/daily-quests', { name: '' }],
    ['/daily-quests', { name: 'x'.repeat(101) }],
    ['/daily-quests', { name: 5 }],
    ['/daily-quests', { name: 'ok', points: 0 }],
    ['/daily-quests', { name: 'ok', points: 1.5 }],
    ['/daily-quests', { name: 'ok', points: '10' }],
    ['/daily-quests', { name: 'ok', points: 1001 }],
    ['/daily-quests', { name: 'ok', days: [7] }],
    ['/daily-quests', { name: 'ok', days: [1, 1] }],
    ['/daily-quests', { name: 'ok', subs: [{ name: 'a', extra: 1 }] }],
    ['/daily-quests', { name: 'bad\u0000name' }],
    ['/daily-quests', { name: 'ok', streak: 99 }], // read-only field
    ['/daily-quests', { name: 'ok', completedToday: true }], // read-only field
    ['/daily-quests', { name: 'ok', id: 'mine' }],
    ['/daily-quests', { name: 'ok', version: 'x' }],
    ['/goals', { name: 'ok', points: 100001 }],
    ['/rewards', { name: 'ok', rarity: 'mythic' }],
    ['/rewards', { name: 'ok', cost: -5 }],
    ['/quotes', { text: 'x'.repeat(501) }],
    ['/quotes', { author: 'no text' }]
  ];
  for (const [p, body] of bad) {
    const r = await agent(key, 'POST', p, body);
    assert.equal(r.status, 422, p + ' ' + JSON.stringify(body) + ' -> ' + r.text);
    assert.equal(r.json.error.code, 'validation_failed');
    assert.equal(typeof r.json.error.message, 'string');
  }
  const proto = await call('POST', API + '/daily-quests', { key, raw: '{"name":"ok","__proto__":{"x":1}}' });
  assert.equal(proto.status, 422);
  const created = (await agent(key, 'POST', '/daily-quests', { name: 'ok' })).json;
  const patchBad = [{}, { name: '' }, { streak: 3 }, { id: 'z' }, { points: 'many' }];
  for (const body of patchBad) assert.equal((await agent(key, 'PATCH', '/daily-quests/' + created.id, body)).status, 422, JSON.stringify(body));
  assert.equal(readProfile(profile).dailyQuests.length, 1, 'nothing invalid was stored');
  assert.equal((await call('POST', API + '/goals', { key, raw: '{nope' })).status, 400);
  assert.equal((await call('POST', API + '/goals', { key, raw: '[1,2]' })).status, 400);
  assert.equal((await agent(key, 'POST', '/daily-quests/' + created.id + '/complete', { points: 999 })).status, 422);
});

test('7 selected days are stored as [] like the UI does; sub-tasks get ids', async () => {
  const key = newKey(newProfile()).key;
  const r = await agent(key, 'POST', '/daily-quests', { name: 'q', days: [0, 1, 2, 3, 4, 5, 6], subs: [{ name: 'one' }, { name: 'two', done: true }] });
  assert.deepEqual(r.json.days, []);
  assert.equal(r.json.subs.length, 2);
  assert.ok(r.json.subs.every(s => typeof s.id === 'string' && s.id));
  assert.equal(r.json.subs[1].done, true);
});

test('body over 256 KB is rejected with 413; unknown routes and methods', async () => {
  const profile = newProfile();
  const key = newKey(profile).key;
  const big = await agent(key, 'POST', '/quotes', { text: 'x'.repeat(300 * 1024) });
  assert.equal(big.status, 413);
  assert.equal(big.json.error.code, 'payload_too_large');
  assert.equal(readProfile(profile).quotes.length, 0);
  assert.equal((await agent(key, 'GET', '/nothing')).status, 404);
  assert.equal((await agent(key, 'GET', '/goals/a/b/c')).status, 404);
  assert.equal((await agent(key, 'GET', '/goals/a/complete')).status, 405);
  const m = await agent(key, 'PUT', '/goals');
  assert.equal(m.status, 405);
  assert.match(m.headers.get('allow'), /GET/);
  assert.equal((await agent(key, 'POST', '/quotes/q1/complete')).status, 404);
});

test('items per collection are capped', async () => {
  const profile = newProfile({ quotes: Array.from({ length: 500 }, (_, i) => ({ id: 'q' + i, text: 't', author: '', date: '2026-01-01' })) });
  const key = newKey(profile).key;
  const r = await agent(key, 'POST', '/quotes', { text: 'one more' });
  assert.equal(r.status, 409);
  assert.equal(r.json.error.code, 'limit_reached');
  assert.equal(readProfile(profile).quotes.length, 500);
});

test('If-Match: matching version succeeds, stale version gets 412 and changes nothing', async () => {
  const profile = newProfile({ rewards: [{ id: 'r1', name: 'Tea', cost: 5, rarity: 'common' }] });
  const key = newKey(profile).key;
  const v1 = (await agent(key, 'GET', '/rewards/r1')).headers.get('etag');
  const ok = await agent(key, 'PATCH', '/rewards/r1', { cost: 6 }, { 'If-Match': v1 });
  assert.equal(ok.status, 200);
  const stale = await agent(key, 'PATCH', '/rewards/r1', { cost: 7 }, { 'If-Match': v1 });
  assert.equal(stale.status, 412);
  assert.equal(stale.json.error.code, 'precondition_failed');
  assert.equal(stale.headers.get('etag'), '"' + ok.json.version + '"');
  assert.equal(readProfile(profile).rewards[0].cost, 6);
  assert.equal((await agent(key, 'DELETE', '/rewards/r1', undefined, { 'If-Match': v1 })).status, 412);
  assert.equal((await agent(key, 'POST', '/rewards/r1/redeem', undefined, { 'If-Match': v1 })).status, 412);
  assert.equal(readProfile(profile).rewards.length, 1);
  assert.equal((await agent(key, 'PATCH', '/rewards/r1', { cost: 8 }, { 'If-Match': '*' })).status, 200);
  assert.equal((await agent(key, 'DELETE', '/rewards/r1', undefined, { 'If-Match': ok.headers.get('etag') })).status, 412); // cost changed again
  assert.equal((await agent(key, 'DELETE', '/rewards/r1')).status, 204); // If-Match is optional
});

test('a change made through the web UI invalidates the agent version', async () => {
  const profile = newProfile({ goals: [{ id: 'g1', name: 'A', points: 10, category: '', completed: false }] });
  const key = newKey(profile).key;
  const seen = (await agent(key, 'GET', '/goals/g1')).headers.get('etag');
  const state = readProfile(profile);
  state.goals[0].name = 'Renamed in the UI';
  assert.equal((await call('PUT', '/api/state/' + profile, { body: state })).status, 200);
  assert.equal((await agent(key, 'PATCH', '/goals/g1', { points: 20 }, { 'If-Match': seen })).status, 412);
});

test('concurrent writes: no lost updates, file stays valid JSON', async () => {
  const profile = newProfile({ goals: [{ id: 'g1', name: 'Counter', points: 1, category: '', completed: false }] });
  const key = newKey(profile).key;
  const creates = Array.from({ length: 25 }, (_, i) => agent(key, 'POST', '/quotes', { text: 'q' + i }));
  const rewards = Array.from({ length: 15 }, (_, i) => agent(key, 'POST', '/rewards', { name: 'r' + i }));
  const results = await Promise.all([...creates, ...rewards]);
  assert.ok(results.every(r => r.status === 201), results.map(r => r.status).join());
  const s = readProfile(profile);
  assert.equal(s.quotes.length, 25);
  assert.equal(s.rewards.length, 15);
  assert.equal(new Set(s.quotes.map(q => q.id)).size, 25);
  // concurrent PATCHes of different fields of the same item must both land
  const k2 = newKey(profile).key;
  const [a, b] = await Promise.all([agent(k2, 'PATCH', '/goals/g1', { name: 'Renamed' }), agent(k2, 'PATCH', '/goals/g1', { points: 77 })]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  const g = readProfile(profile).goals[0];
  assert.equal(g.name, 'Renamed');
  assert.equal(g.points, 77);
  // same If-Match from two writers: exactly one wins
  const v = (await agent(k2, 'GET', '/goals/g1')).headers.get('etag');
  const race = await Promise.all([agent(k2, 'PATCH', '/goals/g1', { points: 1 }, { 'If-Match': v }), agent(k2, 'PATCH', '/goals/g1', { points: 2 }, { 'If-Match': v })]);
  assert.deepEqual(race.map(r => r.status).sort(), [200, 412]);
  assert.ok(!fs.readdirSync(DATA_DIR).some(f => f.includes('.tmp-')), 'temp files are renamed away');
});

test('agent writes interleaved with UI PUTs never corrupt the file', async () => {
  const profile = newProfile();
  const key = newKey(profile).key;
  const ui = Array.from({ length: 10 }, (_, i) => call('PUT', '/api/state/' + profile, { body: uiState({ points: i }) }));
  const ag = Array.from({ length: 10 }, (_, i) => agent(key, 'POST', '/quotes', { text: 'q' + i }));
  const all = await Promise.all([...ui, ...ag]);
  assert.ok(all.every(r => r.status === 200 || r.status === 201));
  assert.ok(Array.isArray(readProfile(profile).quotes)); // throws if the JSON is broken
});

test('web UI whole-state GET/PUT still works, with optional If-Match', async () => {
  const profile = newProfile();
  assert.equal((await call('POST', '/api/profiles', { body: { name: 'uiprofile' } })).status, 200);
  assert.equal((await call('POST', '/api/profiles', { body: { name: 'uiprofile' } })).status, 409);
  assert.ok((await call('GET', '/api/profiles')).json.profiles.includes('uiprofile'));
  const body = uiState({ points: 42, dailyQuests: ['x', 'y', 'z'].map(id => ({ id, name: 'n', points: 5 })) });
  const put = await call('PUT', '/api/state/' + profile, { body });
  assert.equal(put.status, 200);
  assert.deepEqual(put.json, { ok: true });
  const got = await call('GET', '/api/state/' + profile);
  assert.equal(got.json.points, 42);
  const tag = got.headers.get('etag');
  assert.ok(tag);
  assert.equal(put.headers.get('etag'), tag);
  assert.equal((await call('PUT', '/api/state/' + profile, { body, headers: { 'If-Match': tag } })).status, 200);
  assert.equal((await call('PUT', '/api/state/' + profile, { body, headers: { 'If-Match': '"stale"' } })).status, 412);
  assert.equal((await call('GET', '/api/state/nope-missing')).status, 404);
  const wipe = await call('PUT', '/api/state/' + profile, { body: {} }); // the existing wipe guard still applies
  assert.equal(wipe.status, 409);
  assert.equal((await call('PUT', '/api/state/' + profile + '?force=1', { body: {} })).status, 200);
  assert.equal((await call('DELETE', '/api/profiles/uiprofile')).status, 200);
  assert.ok(!(await call('GET', '/api/profiles')).json.profiles.includes('uiprofile'));
});

test('complete / uncomplete a daily quest follows the UI rules', async () => {
  const profile = newProfile({ dailyQuests: [{ id: 'd1', name: 'Run', points: 10, category: '', days: [], streak: 6, completedToday: false, doneCount: 3, missedCount: 0 }], bestStreak: 6 });
  const key = newKey(profile).key;
  const done = await agent(key, 'POST', '/daily-quests/d1/complete');
  assert.equal(done.status, 200, done.text);
  assert.equal(done.json.item.completedToday, true);
  assert.equal(done.json.item.streak, 7);
  assert.equal(done.json.effects.pointsDelta, 10);
  assert.equal(done.json.effects.freezeTokenEarned, true);
  let s = readProfile(profile);
  assert.equal(s.points, 10);
  assert.equal(s.lifetimePoints, 10);
  assert.equal(s.seasonXp, 10);
  assert.equal(s.completedCount, 1);
  assert.equal(s.bestStreak, 7);
  assert.equal(s.dailyActivityPoints, 10);
  assert.equal(s.freezeTokens, 1);
  assert.equal(s.dayLog[rules.todayStr()].done, 1);
  assert.equal(s.history[s.history.length - 1].type, 'freeze');
  assert.equal(s.dailyQuests[0].doneCount, 4);
  const again = await agent(key, 'POST', '/daily-quests/d1/complete');
  assert.equal(again.status, 409);
  assert.equal(again.json.error.code, 'already_complete');
  assert.equal(readProfile(profile).points, 10, 'a repeat must not pay twice');
  const pts = await agent(key, 'PATCH', '/daily-quests/d1', { points: 20 });
  assert.equal(pts.status, 409);
  assert.equal(pts.json.error.code, 'item_completed');
  assert.equal((await agent(key, 'POST', '/daily-quests/d1/uncomplete')).status, 200);
  s = readProfile(profile);
  assert.equal(s.points, 0);
  assert.equal(s.completedCount, 0);
  assert.equal(s.dailyActivityPoints, 0);
  assert.equal(s.dailyQuests[0].streak, 6);
  assert.equal(s.dailyQuests[0].completedToday, false);
  assert.equal((await agent(key, 'POST', '/daily-quests/d1/uncomplete')).json.error.code, 'not_complete');
});

test('weekly, monthly and goal completion', async () => {
  const profile = newProfile({
    weeklyQuests: [{ id: 'w1', name: 'W', points: 40, category: '', weekStreak: 0, completedThisWeek: false, doneCount: 0, missedCount: 0 }],
    monthlyQuests: [{ id: 'm1', name: 'M', points: 80, category: '', monthStreak: 2, completedThisMonth: false, doneCount: 0, missedCount: 0 }],
    goals: [{ id: 'g1', name: 'G', points: 100, category: '', completed: false }]
  });
  const key = newKey(profile).key;
  for (const p of ['/weekly-quests/w1', '/monthly-quests/m1', '/goals/g1']) assert.equal((await agent(key, 'POST', p + '/complete')).status, 200, p);
  const s = readProfile(profile);
  assert.equal(s.points, 220);
  assert.equal(s.completedCount, 3);
  assert.equal(s.weeklyQuests[0].weekStreak, 1);
  assert.equal(s.monthlyQuests[0].monthStreak, 3);
  assert.equal(s.goals[0].completed, true);
  assert.equal(s.weeklyActivityPoints, 40);
  assert.equal(s.monthlyActivityPoints, 80);
  assert.equal(s.bestStreak, 0);
});

test('rest-day daily quests cannot be completed', async () => {
  const other = (new Date(rules.todayStr() + 'T00:00:00').getDay() + 1) % 7;
  const profile = newProfile({ dailyQuests: [{ id: 'd1', name: 'Rest', points: 10, category: '', days: [other], streak: 0, completedToday: false, doneCount: 0, missedCount: 0 }] });
  const r = await agent(newKey(profile).key, 'POST', '/daily-quests/d1/complete');
  assert.equal(r.status, 409);
  assert.equal(r.json.error.code, 'not_active_today');
});

test('redeem needs enough points and un-pins like the UI', async () => {
  const profile = newProfile({ points: 60, pinnedRewardId: 'r1', rewards: [{ id: 'r1', name: 'Cake', cost: 50, rarity: 'common' }, { id: 'r2', name: 'Trip', cost: 500, rarity: 'epic' }] });
  const key = newKey(profile).key;
  const no = await agent(key, 'POST', '/rewards/r2/redeem');
  assert.equal(no.status, 409);
  assert.equal(no.json.error.code, 'insufficient_points');
  const yes = await agent(key, 'POST', '/rewards/r1/redeem');
  assert.equal(yes.status, 200);
  assert.equal(yes.json.profile.points, 10);
  const s = readProfile(profile);
  assert.equal(s.points, 10);
  assert.equal(s.lifetimePoints, 0, 'redeeming spends points, not lifetime points');
  assert.equal(s.redeemedCount, 1);
  assert.equal(s.pinnedRewardId, null);
  assert.deepEqual(s.history[s.history.length - 1], { name: 'Redeemed: Cake', date: rules.todayStr(), type: 'redeem' });
  assert.equal((await agent(key, 'DELETE', '/rewards/r2')).status, 204);
});

test('quest actions are refused while the saved state has not been rolled over', async () => {
  const profile = newProfile({ lastActiveDate: '2020-01-01',
    dailyQuests: [{ id: 'd1', name: 'Old', points: 10, category: '', days: [], streak: 1, completedToday: true, doneCount: 1, missedCount: 0 }] });
  const key = newKey(profile).key;
  assert.equal((await agent(key, 'GET', '/profile')).json.stale, true);
  const r = await agent(key, 'POST', '/daily-quests/d1/uncomplete');
  assert.equal(r.status, 409);
  assert.equal(r.json.error.code, 'stale_state');
  assert.equal(readProfile(profile).points, 0);
  assert.equal((await agent(key, 'POST', '/goals', { name: 'still fine' })).status, 201, 'plain edits do not need a rollover');
});

test('an empty new profile accepts items; the UI fills in the rest later', async () => {
  fs.writeFileSync(storage.profilePath('blank'), '{}');
  const key = newKey('blank').key;
  assert.equal((await agent(key, 'POST', '/goals', { name: 'First' })).status, 201);
  assert.equal((await agent(key, 'GET', '/profile')).json.stale, true);
  const id = readProfile('blank').goals[0].id;
  assert.equal((await agent(key, 'POST', '/goals/' + id + '/complete')).json.error.code, 'stale_state');
});

test('a corrupt profile file is reported and left untouched', async () => {
  fs.writeFileSync(storage.profilePath('broken'), '{not json');
  const key = newKey('broken').key;
  const r = await agent(key, 'POST', '/goals', { name: 'x' });
  assert.equal(r.status, 500);
  assert.equal(r.json.error.code, 'storage_error');
  assert.equal(fs.readFileSync(storage.profilePath('broken'), 'utf8'), '{not json');
});

test('openapi.json needs no key and every documented path is routable', async () => {
  const r = await call('GET', API + '/openapi.json');
  assert.equal(r.status, 200);
  assert.ok(r.json.openapi.startsWith('3.'));
  const key = newKey(newProfile()).key;
  for (const p of Object.keys(openapi.paths)) {
    const url = p.replace('{collection}', 'goals').replace('{id}', p.startsWith('/achievements') ? 'first_blood' : 'abc');
    const res = await agent(key, 'GET', url);
    // GET on an action path is 405 (it is POST-only); a missing item is 404 with a message; the rest is 200
    assert.ok([200, 404, 405].includes(res.status), p + ' -> ' + res.status);
    if (res.status === 404) assert.ok(/No item|No achievement/.test(res.json.error.message), p + ': ' + res.text);
  }
  assert.equal((await agent(key, 'POST', '/rewards/zzz/redeem')).status, 404);
});

test('audit log has one line per request, with item ids and no keys', async () => {
  const profile = newProfile();
  const { key, rec } = newKey(profile, 'write', 'audit-agent');
  const created = await agent(key, 'POST', '/quotes', { text: 'secret-looking body text' });
  await agent(key, 'PATCH', '/quotes/' + created.json.id, { author: 'z' });
  await agent(key, 'GET', '/nothing');
  await call('GET', API + '/profile', { key: 'qk_' + 'B'.repeat(43) });
  const raw = fs.readFileSync(path.join(DATA_DIR, '_agent', 'agent-audit.log'), 'utf8');
  assert.ok(!raw.includes(key), 'key must never be logged');
  assert.ok(!raw.includes('secret-looking body text'), 'bodies must not be logged');
  assert.ok(!raw.includes('B'.repeat(43)));
  const lines = raw.trim().split('\n').map(l => JSON.parse(l));
  const mine = lines.filter(l => l.keyId === rec.id);
  assert.deepEqual(mine.map(l => [l.method, l.status]), [['POST', 201], ['PATCH', 200], ['GET', 404]]);
  assert.equal(mine[0].label, 'audit-agent');
  assert.equal(mine[0].profile, profile);
  assert.equal(mine[0].item, created.json.id);
  assert.equal(mine[1].item, created.json.id);
  assert.equal(mine[0].path, API + '/quotes');
  assert.ok(mine[0].time && !isNaN(Date.parse(mine[0].time)));
  assert.equal(lines.filter(l => l.status === 401).pop().keyId, null);
});

test('rate limit: 60 requests per minute per key, then 429 with Retry-After', async () => {
  const key = newKey(newProfile()).key, other = newKey(newProfile()).key;
  for (let i = 0; i < 60; i++) assert.equal((await agent(key, 'GET', '/profile')).status, 200, 'request ' + (i + 1));
  const limited = await agent(key, 'GET', '/profile');
  assert.equal(limited.status, 429);
  assert.equal(limited.json.error.code, 'rate_limited');
  assert.ok(Number(limited.headers.get('retry-after')) >= 1);
  assert.equal((await agent(other, 'GET', '/profile')).status, 200, 'other keys are unaffected');
});

test('repeated failed authentication from one address is throttled (runs last)', async () => {
  let last;
  for (let i = 0; i < 25; i++) last = await call('GET', API + '/profile', { key: 'qk_' + 'C'.repeat(43) });
  assert.equal(last.status, 429);
  assert.ok(last.headers.get('retry-after'));
});
