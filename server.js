const http = require('http');
const fs = require('fs');
const path = require('path');
const { DATA_DIR, PROFILE_NAME_RE, profilePath, withLock, atomicWriteFileSync, saveProfileText, sha256 } = require('./storage');
const agentKeys = require('./agent-keys');
const agentApi = require('./agent-api');

const PORT = process.env.PORT || 4545;
const PUBLIC_DIR = path.join(__dirname, 'public');

// Guards against a client saving a freshly-initialized/empty state over real
// data — this happens if a client loses its profile data (e.g. a failed
// fetch while the server was briefly down) and falls back to defaults
// locally, then autosaves that blank state once the connection returns.
// Returns null if the incoming state looks fine, or a reason string if it
// looks like it would wipe out existing content.
function detectSuspiciousWipe(existing, incoming) {
  if (!existing) return null; // no prior data — nothing to lose
  const itemCount = s => (s.dailyQuests?.length || 0) + (s.weeklyQuests?.length || 0) +
    (s.goals?.length || 0) + (s.rewards?.length || 0);
  const existingCount = itemCount(existing);
  const incomingCount = itemCount(incoming || {});
  const existingLifetime = existing.lifetimePoints || 0;
  const incomingLifetime = (incoming && incoming.lifetimePoints) || 0;

  if (existingCount >= 3 && incomingCount === 0) {
    return `existing profile has ${existingCount} quests/goals/rewards, incoming save has 0`;
  }
  if (existingLifetime >= 50 && incomingLifetime < existingLifetime * 0.3) {
    return `existing lifetimePoints ${existingLifetime} would drop to ${incomingLifetime}`;
  }
  return null;
}

// Stash a rejected save next to the backups so nothing is silently lost,
// even the bogus payload — useful for debugging what the client sent.
function quarantineRejectedSave(name, body) {
  const dir = path.join(DATA_DIR, '_backups', name);
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, 'REJECTED-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json');
  fs.writeFileSync(dest, JSON.stringify(body ?? {}), 'utf8');
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

function sendJson(res, status, obj, headers) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body), ...headers });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let chunks = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > 5 * 1024 * 1024) { reject(new Error('Body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

function serveStatic(req, res, urlPath) {
  let rel = urlPath === '/' ? '/index.html' : urlPath;
  rel = rel.split('?')[0];
  const filePath = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403); res.end('Forbidden'); return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      fs.readFile(path.join(PUBLIC_DIR, 'index.html'), (err2, data2) => {
        if (err2) { res.writeHead(404); res.end('Not found'); return; }
        res.writeHead(200, { 'Content-Type': MIME['.html'] });
        res.end(data2);
      });
      return;
    }
    const ext = path.extname(filePath);
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const p = url.pathname;

  try {
    // Agent API: bearer-key auth, its own error shape, no CORS (see agent-api.js)
    if (p === '/api/agent' || p.startsWith('/api/agent/')) return await agentApi.handle(req, res, url);

    if (p === '/api/profiles' && req.method === 'GET') {
      const files = fs.readdirSync(DATA_DIR).filter(f => f.endsWith('.json'));
      return sendJson(res, 200, { profiles: files.map(f => f.slice(0, -5)) });
    }

    if (p === '/api/profiles' && req.method === 'POST') {
      const body = await readBody(req);
      const name = (body.name || '').trim();
      if (!PROFILE_NAME_RE.test(name)) {
        return sendJson(res, 400, { error: 'Profile names can only use letters, numbers, - and _, up to 30 characters.' });
      }
      const file = profilePath(name);
      return await withLock(name, () => {
        if (fs.existsSync(file)) return sendJson(res, 409, { error: 'A profile with that name already exists.' });
        atomicWriteFileSync(file, JSON.stringify({}));
        return sendJson(res, 200, { ok: true, name });
      });
    }

    const profileMatch = p.match(/^\/api\/(?:state|profiles)\/([^/]+)$/);
    if (profileMatch) {
      const name = decodeURIComponent(profileMatch[1]);
      if (!PROFILE_NAME_RE.test(name)) return sendJson(res, 400, { error: 'Invalid profile name.' });
      const file = profilePath(name);

      if (p.startsWith('/api/state/') && req.method === 'GET') {
        if (!fs.existsSync(file)) return sendJson(res, 404, { error: 'Profile not found.' });
        const raw = fs.readFileSync(file, 'utf8') || '{}';
        // ETag lets a client send If-Match on PUT so it cannot overwrite changes it has not seen (optional)
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'ETag': '"' + sha256(raw) + '"' });
        return res.end(raw);
      }

      if (p.startsWith('/api/state/') && req.method === 'PUT') {
        const body = await readBody(req);

        // same lock and atomic write as the agent API, so the two never interleave
        return await withLock(name, () => {
          let existing = null, rawExisting = null;
          if (fs.existsSync(file)) {
            rawExisting = fs.readFileSync(file, 'utf8');
            try { existing = JSON.parse(rawExisting); } catch (e) { existing = null; }
          }
          const ifMatch = req.headers['if-match'];
          if (ifMatch !== undefined && ifMatch.trim() !== '*' && ifMatch.replace(/^W\//, '').replace(/"/g, '').trim() !== sha256(rawExisting || '{}')) {
            return sendJson(res, 412, { error: 'The saved data changed since you loaded it (for example by an agent). Reload to get the latest, then retry.' });
          }
          const wipeReason = detectSuspiciousWipe(existing, body);
          if (wipeReason && url.searchParams.get('force') !== '1') {
            console.error(`Refused save for "${name}": ${wipeReason}`);
            try { quarantineRejectedSave(name, body); } catch (e) { console.error('Quarantine failed:', e.message); }
            return sendJson(res, 409, {
              error: 'Refused to save — this looks like it would wipe existing data (' + wipeReason + '). ' +
                'Reload the app to pull your real saved data back down. If this wipe is actually intentional, retry the request with ?force=1.'
            });
          }

          const text = JSON.stringify(body ?? {});
          saveProfileText(name, text);
          return sendJson(res, 200, { ok: true }, { ETag: '"' + sha256(text) + '"' });
        });
      }

      if (p.startsWith('/api/profiles/') && req.method === 'DELETE') {
        return await withLock(name, () => {
          if (fs.existsSync(file)) fs.unlinkSync(file);
          return sendJson(res, 200, { ok: true });
        });
      }
    }

    if (p.startsWith('/api/')) return sendJson(res, 404, { error: 'Unknown API route.' });

    return serveStatic(req, res, p);
  } catch (e) {
    return sendJson(res, 500, { error: e.message || 'Server error' });
  }
});

// `node server.js --create-key <profile> [--scope read|write] [--label name]`, `--list-keys`,
// `--revoke-key <id>` manage agent API keys and exit instead of starting the server.
if (require.main === module && !agentKeys.runCli(process.argv.slice(2))) {
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Quest Log server running on http://0.0.0.0:${PORT}`);
    console.log(`Data stored in: ${DATA_DIR}`);
  });
}

module.exports = { server };
