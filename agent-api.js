// Item-level REST API for AI agents: /api/agent/v1/...  (bearer API keys, see agent-keys.js).
// The web UI keeps using the whole-state routes in server.js; both go through storage.withLock.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { profilePath, withLock, saveProfileText, sha256 } = require('./storage');
const keys = require('./agent-keys');
const rules = require('./agent-rules');

const BASE = '/api/agent/v1';
const MAX_BODY = 256 * 1024;
const MAX_ITEMS = 500;                                   // per collection
const RATE_LIMIT = parseInt(process.env.AGENT_RATE_LIMIT, 10) || 60; // requests per key per minute
const WINDOW_MS = 60000;
const ID_RE = /^[A-Za-z0-9_-]{1,40}$/;

class ApiError extends Error {
  constructor(status, code, message, headers) { super(message); this.status = status; this.code = code; this.headers = headers; }
}
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

// ---------- field validators: (value) => { value } | { error } ----------
const str = (min, max, multiline) => v => {
  if (typeof v !== 'string') return { error: 'must be a string' };
  const t = v.trim();
  if (t.length < min || t.length > max) return { error: 'must be ' + (min ? min + ' to ' : 'at most ') + max + ' characters' };
  if ((multiline ? /[\u0000-\u0008\u000b-\u001f\u007f]/ : /[\u0000-\u001f\u007f]/).test(t)) return { error: 'must not contain control characters' };
  return { value: t };
};
const int = (min, max) => v =>
  Number.isInteger(v) && v >= min && v <= max ? { value: v } : { error: 'must be an integer from ' + min + ' to ' + max };
const oneOf = list => v => list.includes(v) ? { value: v } : { error: 'must be one of: ' + list.join(', ') };
const days = v => {
  if (!Array.isArray(v) || v.length > 7 || v.some(d => !Number.isInteger(d) || d < 0 || d > 6) || new Set(v).size !== v.length) {
    return { error: 'must be an array of unique weekday numbers 0-6 (0 = Sunday); [] means every day' };
  }
  return { value: v.length === 7 ? [] : [...v].sort((a, b) => a - b) }; // same normalisation as the UI
};
const subs = v => {
  if (!Array.isArray(v) || v.length > 30) return { error: 'must be an array of at most 30 sub-tasks' };
  const out = [];
  for (const s of v) {
    if (!s || typeof s !== 'object' || Array.isArray(s)) return { error: 'each sub-task must be an object {id?, name, done?}' };
    if (Object.keys(s).some(k => !['id', 'name', 'done'].includes(k))) return { error: 'sub-tasks only accept id, name and done' };
    const name = str(1, 100)(s.name);
    if (name.error) return { error: 'sub-task name ' + name.error };
    if (s.id !== undefined && (typeof s.id !== 'string' || !ID_RE.test(s.id))) return { error: 'sub-task id must be 1-40 letters, numbers, - or _' };
    if (s.done !== undefined && typeof s.done !== 'boolean') return { error: 'sub-task done must be true or false' };
    out.push({ id: s.id || uid(), name: name.value, done: s.done === true });
  }
  if (new Set(out.map(s => s.id)).size !== out.length) return { error: 'sub-task ids must be unique' };
  return { value: out };
};

function uid() { return crypto.randomUUID().slice(0, 8); } // same shape as the UI's ids

// ---------- collections: only the fields the UI lets a person set ----------
const questFields = { name: str(1, 100), points: int(1, 1000), category: str(0, 40) };
const questActions = ['complete', 'uncomplete'];
const COLLECTIONS = {
  'daily-quests': { key: 'dailyQuests', fields: { ...questFields, days, subs }, required: 'name', defaults: { points: 10, category: '', days: [] },
    init: () => ({ streak: 0, completedToday: false, doneCount: 0, missedCount: 0 }), done: 'completedToday', actions: questActions },
  'weekly-quests': { key: 'weeklyQuests', fields: { ...questFields, subs }, required: 'name', defaults: { points: 40, category: '' },
    init: () => ({ weekStreak: 0, completedThisWeek: false, doneCount: 0, missedCount: 0 }), done: 'completedThisWeek', actions: questActions },
  'monthly-quests': { key: 'monthlyQuests', fields: { ...questFields, subs }, required: 'name', defaults: { points: 50, category: '' },
    init: () => ({ monthStreak: 0, completedThisMonth: false, doneCount: 0, missedCount: 0 }), done: 'completedThisMonth', actions: questActions },
  goals: { key: 'goals', fields: { name: str(1, 100), points: int(1, 100000), category: str(0, 40) }, required: 'name', defaults: { points: 20, category: '' },
    init: () => ({ completed: false }), done: 'completed', actions: questActions },
  rewards: { key: 'rewards', fields: { name: str(1, 100), cost: int(1, 1000000), rarity: oneOf(['common', 'rare', 'epic', 'legendary']) }, required: 'name',
    defaults: { cost: 100, rarity: 'common' }, init: () => ({}), actions: ['redeem'] },
  quotes: { key: 'quotes', fields: { text: str(1, 500, true), author: str(0, 80) }, required: 'text', defaults: { author: '' },
    init: () => ({ date: rules.todayStr() }), actions: [] }
};

function stable(v) {
  if (Array.isArray(v)) return '[' + v.map(stable).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + stable(v[k])).join(',') + '}';
  return JSON.stringify(v);
}
// An item's version is a hash of its content, so changes made through the web UI's
// whole-state PUT change it too and nothing has to be stored or kept in sync.
const versionOf = item => sha256(stable(item)).slice(0, 16);
const present = item => ({ ...item, version: versionOf(item) });
const etag = v => '"' + v + '"';

function checkIfMatch(req, current) {
  const h = req.headers['if-match'];
  if (h === undefined) return;
  const ok = h.trim() === '*' || h.split(',').some(t => t.trim().replace(/^W\//, '').replace(/^"|"$/g, '') === current);
  if (!ok) throw new ApiError(412, 'precondition_failed', 'The item changed since you read it (current version ' + current + '). Fetch it again and retry.', { ETag: etag(current) });
}

// ---------- validation helpers ----------
function validate(spec, body, creating, required) {
  const out = {}, errs = [];
  for (const k of Object.keys(body)) if (!hasOwn(spec, k)) errs.push(k + ': unknown or read-only field');
  for (const k of Object.keys(spec)) {
    if (body[k] === undefined || !hasOwn(body, k)) { if (creating && k === required) errs.push(k + ': required'); continue; }
    const r = spec[k](body[k]);
    if (r.error) errs.push(k + ': ' + r.error); else out[k] = r.value;
  }
  if (errs.length) throw new ApiError(422, 'validation_failed', errs.join('; '));
  return out;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const tooBig = () => new ApiError(413, 'payload_too_large', 'Request body is limited to ' + MAX_BODY / 1024 + ' KB.', { Connection: 'close' });
    if (parseInt(req.headers['content-length'], 10) > MAX_BODY) return reject(tooBig());
    const chunks = [];
    let size = 0, failed = false;
    req.on('data', c => {
      size += c.length;
      if (size > MAX_BODY && !failed) { failed = true; reject(tooBig()); }
      else if (!failed) chunks.push(c);
    });
    req.on('end', () => {
      if (failed) return;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      let body;
      try { body = JSON.parse(raw); } catch (e) { return reject(new ApiError(400, 'invalid_json', 'Request body is not valid JSON.')); }
      if (!body || typeof body !== 'object' || Array.isArray(body)) return reject(new ApiError(400, 'invalid_json', 'Request body must be a JSON object.'));
      resolve(body);
    });
    req.on('error', () => { if (!failed) { failed = true; reject(new ApiError(400, 'invalid_json', 'Could not read the request body.')); } });
  });
}

// ---------- rate limits (in memory) ----------
const hits = new Map();      // key id -> request times in the last minute
const authFails = new Map(); // remote address -> failed-auth times in the last minute
function recent(map, id, now) {
  const arr = (map.get(id) || []).filter(t => now - t < WINDOW_MS);
  if (arr.length) map.set(id, arr); else map.delete(id);
  return arr;
}
// Returns { retryAfter } when over the limit, else { remaining }.
function takeToken(id) {
  const now = Date.now(), arr = recent(hits, id, now);
  if (arr.length >= RATE_LIMIT) return { retryAfter: Math.max(1, Math.ceil((arr[0] + WINDOW_MS - now) / 1000)) };
  arr.push(now); hits.set(id, arr);
  return { remaining: RATE_LIMIT - arr.length };
}
const AUTH_FAIL_LIMIT = 20;
function noteAuthFailure(ip) {
  if (authFails.size > 5000) authFails.clear();
  const now = Date.now(), arr = recent(authFails, ip, now);
  arr.push(now); authFails.set(ip, arr);
}

// ---------- audit log: one JSON line per request, never any body or key ----------
function audit(ctx, status) {
  const k = ctx.key;
  const line = JSON.stringify({ time: new Date().toISOString(), keyId: k ? k.id : null, label: k ? k.label : null, profile: k ? k.profile : null,
    method: ctx.req.method, path: ctx.pathname.slice(0, 200), status, item: ctx.itemId || null, ip: ctx.req.socket.remoteAddress || null });
  try { fs.mkdirSync(keys.AGENT_DIR, { recursive: true }); fs.appendFileSync(keys.AUDIT_FILE, line + '\n'); }
  catch (e) { console.error('Audit log write failed:', e.message); }
}

// Writes the audit line first, then the response, so the log is complete once the caller has an answer.
function reply(ctx, status, body, headers) {
  audit(ctx, status);
  const text = body === undefined ? '' : JSON.stringify(body);
  const h = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...ctx.headers, ...headers };
  if (text) { h['Content-Type'] = 'application/json; charset=utf-8'; h['Content-Length'] = Buffer.byteLength(text); }
  ctx.res.writeHead(status, h);
  ctx.res.end(text);
}

// ---------- storage helpers ----------
function loadState(profile) {
  const file = profilePath(profile);
  if (!fs.existsSync(file)) throw new ApiError(404, 'not_found', 'Profile "' + profile + '" does not exist.');
  let s;
  try { const raw = fs.readFileSync(file, 'utf8'); s = raw.trim() ? JSON.parse(raw) : {}; }
  catch (e) { throw new ApiError(500, 'storage_error', 'The profile file could not be read; it was left untouched.'); }
  if (!s || typeof s !== 'object' || Array.isArray(s)) throw new ApiError(500, 'storage_error', 'The profile file is not a JSON object; it was left untouched.');
  return s;
}
// Read-modify-write under the per-profile lock; fn returns the result and may set ctx.noWrite.
function mutate(ctx, fn) {
  const profile = ctx.key.profile;
  return withLock(profile, () => {
    const s = loadState(profile);
    const result = fn(s);
    if (!ctx.noWrite) saveProfileText(profile, JSON.stringify(s));
    return result;
  });
}
const listOf = (s, c) => Array.isArray(s[c.key]) ? s[c.key] : [];
function findIndex(s, c, id) {
  const idx = listOf(s, c).findIndex(x => x && x.id === id);
  if (idx < 0) throw new ApiError(404, 'not_found', 'No item with id "' + id + '" in this collection.');
  return idx;
}

// ---------- handlers: (ctx, collection, segments, url) ----------
function summary(ctx) {
  const s = loadState(ctx.key.profile);
  const count = k => Array.isArray(s[k]) ? s[k].length : 0;
  const active = (Array.isArray(s.dailyQuests) ? s.dailyQuests : []).filter(rules.questActiveToday);
  return reply(ctx, 200, {
    profile: ctx.key.profile, points: s.points || 0, lifetimePoints: s.lifetimePoints || 0, seasonXp: s.seasonXp || 0,
    rank: rules.calcRank(s.lifetimePoints || 0), bestStreak: s.bestStreak || 0, loginStreak: s.loginStreak || 0,
    freezeTokens: s.freezeTokens || 0, completedCount: s.completedCount || 0, redeemedCount: s.redeemedCount || 0,
    pinnedRewardId: s.pinnedRewardId || null,
    counts: { dailyQuests: count('dailyQuests'), weeklyQuests: count('weeklyQuests'), monthlyQuests: count('monthlyQuests'),
      goals: count('goals'), rewards: count('rewards'), quotes: count('quotes'), achievementsUnlocked: Object.keys(s.unlockedAchievements || {}).length },
    today: { date: rules.todayStr(), dailyActive: active.length, dailyDone: active.filter(q => q.completedToday).length },
    topDailyStreak: Math.max(0, ...(Array.isArray(s.dailyQuests) ? s.dailyQuests : []).map(q => q.streak || 0)),
    // true = the web app has not rolled this profile over to today yet; quest actions are refused until it has
    stale: rules.isStale(s)
  });
}

function achievementView(s, a) {
  const on = (s.unlockedAchievements || {})[a.id];
  return { ...a, unlocked: !!on, unlockedOn: on || null };
}
function listAchievements(ctx) {
  const s = loadState(ctx.key.profile);
  const items = rules.ACHIEVEMENTS.map(a => achievementView(s, a));
  return reply(ctx, 200, { items, total: items.length });
}
function getAchievement(ctx, c, segs) {
  const a = rules.ACHIEVEMENTS.find(x => x.id === segs[1]);
  if (!a) throw new ApiError(404, 'not_found', 'No achievement with id "' + segs[1] + '".');
  ctx.itemId = a.id;
  return reply(ctx, 200, achievementView(loadState(ctx.key.profile), a));
}

function intParam(url, name, def, min, max) {
  const raw = url.searchParams.get(name);
  if (raw === null) return def;
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || n < min || n > max) throw new ApiError(422, 'validation_failed', name + ': must be an integer from ' + min + ' to ' + max);
  return n;
}
function listItems(ctx, c, segs, url) {
  const allowed = ['limit', 'offset', 'category'].concat(c.done ? ['done'] : []);
  for (const k of url.searchParams.keys()) if (!allowed.includes(k)) throw new ApiError(422, 'validation_failed', k + ': unknown query parameter (allowed: ' + allowed.join(', ') + ')');
  const limit = intParam(url, 'limit', 100, 1, 500), offset = intParam(url, 'offset', 0, 0, 1e9);
  const category = url.searchParams.get('category'), done = url.searchParams.get('done');
  if (done !== null && done !== 'true' && done !== 'false') throw new ApiError(422, 'validation_failed', 'done: must be true or false');
  let items = listOf(loadState(ctx.key.profile), c);
  if (category !== null) items = items.filter(x => (x.category || '') === category);
  if (done !== null) items = items.filter(x => !!x[c.done] === (done === 'true'));
  const page = items.slice(offset, offset + limit).map(present);
  return reply(ctx, 200, { items: page, total: items.length, limit, offset }, { ETag: etag('list-' + sha256(page.map(i => i.version).join(',') + ':' + items.length).slice(0, 16)) });
}

function getItem(ctx, c, segs) {
  ctx.itemId = segs[1];
  const s = loadState(ctx.key.profile);
  const item = present(listOf(s, c)[findIndex(s, c, segs[1])]);
  return reply(ctx, 200, item, { ETag: etag(item.version) });
}

async function createItem(ctx, c) {
  const fields = validate(c.fields, await readJsonBody(ctx.req), true, c.required);
  const item = await mutate(ctx, s => {
    const arr = Array.isArray(s[c.key]) ? s[c.key] : (s[c.key] = []);
    if (arr.length >= MAX_ITEMS) throw new ApiError(409, 'limit_reached', 'This collection already has the maximum of ' + MAX_ITEMS + ' items.');
    let id = uid();
    while (arr.some(x => x && x.id === id)) id = uid();
    const made = { id };
    for (const k of Object.keys(c.fields)) { if (k in fields) made[k] = fields[k]; else if (k in c.defaults) made[k] = c.defaults[k]; }
    Object.assign(made, c.init());
    arr.push(made);
    return made;
  });
  ctx.itemId = item.id;
  const out = present(item);
  return reply(ctx, 201, out, { ETag: etag(out.version), Location: BASE + '/' + ctx.collection + '/' + item.id });
}

async function patchItem(ctx, c, segs) {
  ctx.itemId = segs[1];
  const fields = validate(c.fields, await readJsonBody(ctx.req), false);
  if (!Object.keys(fields).length) throw new ApiError(422, 'validation_failed', 'Send at least one field to change.');
  const item = await mutate(ctx, s => {
    const arr = listOf(s, c), idx = findIndex(s, c, segs[1]);
    checkIfMatch(ctx.req, versionOf(arr[idx]));
    if (c.done && arr[idx][c.done] && 'points' in fields && fields.points !== arr[idx].points) {
      throw new ApiError(409, 'item_completed', 'Points cannot change while the item is complete. Uncomplete it first.');
    }
    const next = { ...arr[idx], ...fields };
    if (stable(next) === stable(arr[idx])) ctx.noWrite = true;
    else arr[idx] = next;
    return next;
  });
  const out = present(item);
  return reply(ctx, 200, out, { ETag: etag(out.version) });
}

async function deleteItem(ctx, c, segs) {
  ctx.itemId = segs[1];
  await mutate(ctx, s => {
    const arr = listOf(s, c), idx = findIndex(s, c, segs[1]);
    checkIfMatch(ctx.req, versionOf(arr[idx]));
    arr.splice(idx, 1);
    if (c.key === 'rewards' && s.pinnedRewardId === segs[1]) s.pinnedRewardId = null; // same as the UI's removeReward
  });
  return reply(ctx, 204);
}

const STALE_MSG = 'The saved profile has not been rolled over to the current day, week or month yet. Open this profile in the web app once, then retry.';
async function runAction(ctx, c, segs) {
  ctx.itemId = segs[1];
  const body = await readJsonBody(ctx.req);
  if (Object.keys(body).length) throw new ApiError(422, 'validation_failed', 'This action takes no body fields.');
  const action = segs[2];
  const out = await mutate(ctx, s => {
    const arr = listOf(s, c), idx = findIndex(s, c, segs[1]), item = arr[idx];
    checkIfMatch(ctx.req, versionOf(item));
    if (action !== 'redeem' && rules.isStale(s)) throw new ApiError(409, 'stale_state', STALE_MSG);
    rules.fillDefaults(s);
    const want = action === 'complete';
    const r = action === 'redeem' ? rules.redeemReward(s, item)
      : c.key === 'goals' ? rules.setGoalDone(s, item, want) : rules.setQuestDone(s, c.key, item, want);
    if (r.error) throw new ApiError(409, r.error[0], r.error[1]);
    return { item: present(item), effects: r.effects, profile: { points: s.points, lifetimePoints: s.lifetimePoints, seasonXp: s.seasonXp } };
  });
  return reply(ctx, 200, out, { ETag: etag(out.item.version) });
}

// ---------- routing ----------
function resolve(segs) {
  const [name, id, action] = segs;
  if (name === 'profile' && segs.length === 1) return { GET: summary };
  if (name === 'achievements' && segs.length <= 2) return { GET: id === undefined ? listAchievements : getAchievement };
  const c = hasOwn(COLLECTIONS, name) ? COLLECTIONS[name] : null;
  if (!c || segs.length > 3 || (id !== undefined && !ID_RE.test(id))) return null;
  if (segs.length === 1) return { c, GET: listItems, POST: createItem };
  if (segs.length === 2) return { c, GET: getItem, PATCH: patchItem, DELETE: deleteItem };
  return c.actions.includes(action) ? { c, POST: runAction } : null;
}

let openapiCache = null;
function openapi() {
  if (!openapiCache) openapiCache = fs.readFileSync(path.join(__dirname, 'openapi.json'), 'utf8');
  return openapiCache;
}

async function route(ctx, url) {
  const { req } = ctx;
  const sub = ctx.pathname.startsWith(BASE + '/') ? ctx.pathname.slice(BASE.length + 1) : null;
  if (sub === null) throw new ApiError(404, 'not_found', 'Unknown route. The agent API lives under ' + BASE + '/.');

  if (sub === 'openapi.json') { // the only route that needs no key
    if (req.method !== 'GET') throw new ApiError(405, 'method_not_allowed', 'Use GET.', { Allow: 'GET' });
    ctx.res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    audit(ctx, 200);
    return ctx.res.end(openapi());
  }

  const ip = req.socket.remoteAddress || '?';
  if (recent(authFails, ip, Date.now()).length >= AUTH_FAIL_LIMIT) {
    throw new ApiError(429, 'rate_limited', 'Too many failed authentication attempts. Wait a minute.', { 'Retry-After': '60' });
  }
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '');
  ctx.key = m ? keys.authenticate(m[1]) : null;
  if (!ctx.key) {
    noteAuthFailure(ip);
    throw new ApiError(401, 'unauthorized', 'Missing or invalid API key. Send "Authorization: Bearer <key>".', { 'WWW-Authenticate': 'Bearer realm="quest-agent-api"' });
  }

  const rate = takeToken(ctx.key.id);
  if (rate.retryAfter) {
    throw new ApiError(429, 'rate_limited', 'Rate limit of ' + RATE_LIMIT + ' requests per minute reached.', { 'Retry-After': String(rate.retryAfter), 'X-RateLimit-Limit': String(RATE_LIMIT), 'X-RateLimit-Remaining': '0' });
  }
  ctx.headers = { 'X-RateLimit-Limit': String(RATE_LIMIT), 'X-RateLimit-Remaining': String(rate.remaining) };
  keys.touch(ctx.key.id);

  let segs;
  try { segs = sub.split('/').map(decodeURIComponent); } catch (e) { segs = null; }
  const handlers = segs && segs.length <= 3 && segs[0] !== '' ? resolve(segs) : null;
  if (!handlers) throw new ApiError(404, 'not_found', 'Unknown route.');
  const handler = hasOwn(handlers, req.method) && typeof handlers[req.method] === 'function' ? handlers[req.method] : null;
  if (!handler) {
    throw new ApiError(405, 'method_not_allowed', 'Method not allowed on this route.', { Allow: ['GET', 'POST', 'PATCH', 'DELETE'].filter(x => handlers[x]).join(', ') });
  }
  if (req.method !== 'GET' && ctx.key.scope !== 'write') throw new ApiError(403, 'forbidden', 'This key has read-only scope.');
  ctx.collection = segs[0];
  return handler(ctx, handlers.c, segs, url);
}

async function handle(req, res, url) {
  const ctx = { req, res, pathname: url.pathname, key: null, itemId: null, headers: {}, noWrite: false, collection: null };
  try {
    await route(ctx, url);
  } catch (e) {
    if (e instanceof ApiError) return reply(ctx, e.status, { error: { code: e.code, message: e.message } }, e.headers);
    console.error('Agent API error:', e && e.message); // messages never contain request bodies or keys
    if (!res.headersSent) reply(ctx, 500, { error: { code: 'internal_error', message: 'Unexpected server error.' } });
  }
}

module.exports = { handle, BASE, COLLECTIONS };
