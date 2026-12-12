#!/usr/bin/env node
// Minimal zero-dependency MCP server (stdio, newline-delimited JSON-RPC) for quest-server.
// The tools below are read-only: the app autosaves whole-state PUTs, so whole-state writes from here risk clobbering data.
// Item-level tools (agent_*) are added only when QUEST_API_KEY is set to a key made with
// `node server.js --create-key <profile> --scope write`; they use the validated, versioned Agent API instead.
// Env: QUEST_SERVER_URL (default http://localhost:4545), QUEST_API_KEY (optional)

const BASE = (process.env.QUEST_SERVER_URL || 'http://localhost:4545').replace(/\/+$/, '');

async function api(path, opts) {
  const res = await fetch(BASE + path, opts);
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${data && data.error ? data.error : text}`);
  return data;
}

const profileArg = { type: 'object', properties: { profile: { type: 'string', description: 'Profile name' } }, required: ['profile'] };

const TOOLS = {
  list_profiles: {
    description: 'List quest log profile names.',
    inputSchema: { type: 'object', properties: {} },
    run: async () => (await api('/api/profiles')).profiles,
  },
  get_state: {
    description: 'Full raw saved state JSON for a profile.',
    inputSchema: profileArg,
    run: ({ profile }) => api('/api/state/' + encodeURIComponent(profile)),
  },
  get_summary: {
    description: 'Compact summary of a profile: points, quest/goal/reward counts and titles.',
    inputSchema: profileArg,
    run: async ({ profile }) => {
      const s = await api('/api/state/' + encodeURIComponent(profile));
      const names = a => (a || []).map(x => x.title || x.name || x.text || x.id);
      return {
        points: s.points, lifetimePoints: s.lifetimePoints,
        dailyQuests: names(s.dailyQuests), weeklyQuests: names(s.weeklyQuests),
        monthlyQuests: names(s.monthlyQuests), goals: names(s.goals), rewards: names(s.rewards),
        historyEntries: (s.history || []).length,
      };
    },
  },
  create_profile: {
    description: 'Create an empty profile (letters, numbers, - and _, max 30 chars).',
    inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
    run: ({ name }) => api('/api/profiles', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }),
    }),
  },
};

// ---- item-level tools (Agent API), only when a key is configured ----
const KEY = process.env.QUEST_API_KEY;
async function agentApi(method, path, body, version) {
  const headers = { Authorization: 'Bearer ' + KEY };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (version) headers['If-Match'] = version;
  const res = await fetch(BASE + '/api/agent/v1' + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let data = null; try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) { const e = data && data.error; throw new Error(`HTTP ${res.status}: ${e && e.message ? e.code + ' - ' + e.message : text}`); }
  return data === null ? { ok: true } : data;
}
if (KEY) {
  const c = { type: 'string', enum: ['daily-quests', 'weekly-quests', 'monthly-quests', 'goals', 'rewards', 'quotes'], description: 'Item collection' };
  const id = { type: 'string', description: 'Item id' };
  const version = { type: 'string', description: 'Optional: the item\'s "version" from a previous read; the change is refused (412) if the item changed since' };
  const fields = { type: 'object', description: 'Item fields, e.g. {name, points, category, days} for quests, {name, cost, rarity} for rewards, {text, author} for quotes' };
  const path = (a, extra = '') => '/' + a.collection + '/' + encodeURIComponent(a.id) + extra;
  Object.assign(TOOLS, {
    agent_summary: { description: 'Agent API: summary of the key\'s profile (points, rank, streaks, counts, stale flag).',
      inputSchema: { type: 'object', properties: {} }, run: () => agentApi('GET', '/profile') },
    agent_list_items: { description: 'Agent API: list items in a collection. Optional filters: category, done (quests/goals), limit, offset.',
      inputSchema: { type: 'object', properties: { collection: c, category: { type: 'string' }, done: { type: 'boolean' }, limit: { type: 'integer' }, offset: { type: 'integer' } }, required: ['collection'] },
      run: ({ collection, ...q }) => agentApi('GET', '/' + collection + (Object.keys(q).length ? '?' + new URLSearchParams(q) : '')) },
    agent_get_item: { description: 'Agent API: get one item (includes its "version").',
      inputSchema: { type: 'object', properties: { collection: c, id }, required: ['collection', 'id'] }, run: a => agentApi('GET', path(a)) },
    agent_create_item: { description: 'Agent API: create an item (needs a write key).',
      inputSchema: { type: 'object', properties: { collection: c, fields }, required: ['collection', 'fields'] }, run: a => agentApi('POST', '/' + a.collection, a.fields) },
    agent_update_item: { description: 'Agent API: change some fields of an item (needs a write key).',
      inputSchema: { type: 'object', properties: { collection: c, id, fields, version }, required: ['collection', 'id', 'fields'] }, run: a => agentApi('PATCH', path(a), a.fields, a.version) },
    agent_delete_item: { description: 'Agent API: delete an item (needs a write key).',
      inputSchema: { type: 'object', properties: { collection: c, id, version }, required: ['collection', 'id'] }, run: a => agentApi('DELETE', path(a), undefined, a.version) },
    agent_item_action: { description: 'Agent API: complete or uncomplete a quest/goal, or redeem a reward (needs a write key). Same point and streak rules as the app.',
      inputSchema: { type: 'object', properties: { collection: c, id, action: { type: 'string', enum: ['complete', 'uncomplete', 'redeem'] }, version }, required: ['collection', 'id', 'action'] },
      run: a => agentApi('POST', path(a, '/' + a.action), undefined, a.version) },
  });
}

const send = msg => process.stdout.write(JSON.stringify(msg) + '\n');

async function handle(msg) {
  const { id, method, params } = msg;
  if (id === undefined) return; // notification
  try {
    if (method === 'initialize') {
      return send({ jsonrpc: '2.0', id, result: {
        protocolVersion: (params && params.protocolVersion) || '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'quest-log', version: '1.0.0' },
      } });
    }
    if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} });
    if (method === 'tools/list') {
      return send({ jsonrpc: '2.0', id, result: { tools: Object.entries(TOOLS).map(([name, t]) => ({
        name, description: t.description, inputSchema: t.inputSchema })) } });
    }
    if (method === 'tools/call') {
      const tool = TOOLS[params.name];
      if (!tool) return send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Unknown tool ' + params.name } });
      try {
        const out = await tool.run(params.arguments || {});
        return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] } });
      } catch (e) {
        return send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: e.message }] } });
      }
    }
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found: ' + method } });
  } catch (e) {
    send({ jsonrpc: '2.0', id, error: { code: -32603, message: e.message } });
  }
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line) continue;
    try { handle(JSON.parse(line)); } catch { /* ignore malformed */ }
  }
});
