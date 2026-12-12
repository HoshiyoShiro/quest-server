// API keys for the agent API. Only a SHA-256 hash of each key is stored.
//   data/_agent/api-keys.json   [{ id, label, profile, scope, hash, created }]   (written by the CLI only)
//   data/_agent/key-usage.json  { <id>: <last used ISO time> }                    (written by the server only)
// The folder lives under data/ (git-ignored) but not directly in it, so the unauthenticated
// /api/profiles and /api/state routes can never list, read or overwrite these files.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DATA_DIR, PROFILE_NAME_RE, profilePath, atomicWriteFileSync, sha256 } = require('./storage');

const AGENT_DIR = path.join(DATA_DIR, '_agent');
const KEYS_FILE = path.join(AGENT_DIR, 'api-keys.json');
const USAGE_FILE = path.join(AGENT_DIR, 'key-usage.json');
const AUDIT_FILE = path.join(AGENT_DIR, 'agent-audit.log');
const KEY_RE = /^qk_[A-Za-z0-9_-]{43}$/;
const LABEL_RE = /^[\w .@-]{1,40}$/;
const SCOPES = ['read', 'write'];

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return fallback; }
}
function writeJson(file, obj) {
  fs.mkdirSync(AGENT_DIR, { recursive: true });
  atomicWriteFileSync(file, JSON.stringify(obj, null, 2) + '\n', 0o600);
}

// The server picks up keys created or revoked by the CLI without a restart: re-read when the file changes.
let cache = { sig: '', keys: [] };
function loadKeys() {
  let sig = '';
  try { const st = fs.statSync(KEYS_FILE); sig = st.mtimeMs + ':' + st.size; } catch (e) { return []; }
  if (sig !== cache.sig) {
    const data = readJson(KEYS_FILE, { keys: [] });
    cache = { sig, keys: Array.isArray(data.keys) ? data.keys : [] };
  }
  return cache.keys;
}

// Returns the key record for a bearer token, or null. Compares against every stored hash
// in constant time, without stopping at the first match.
function authenticate(token) {
  if (typeof token !== 'string' || !KEY_RE.test(token)) return null;
  const given = crypto.createHash('sha256').update(token).digest();
  let found = null;
  for (const rec of loadKeys()) {
    const stored = Buffer.from(String(rec.hash), 'hex');
    if (stored.length === given.length && crypto.timingSafeEqual(given, stored)) found = rec;
  }
  return found;
}

// last-used times are kept in memory and written at most once a minute per key
const lastUsed = new Map();
const lastFlushed = new Map();
function touch(id) {
  const now = Date.now();
  lastUsed.set(id, new Date(now).toISOString());
  if (now - (lastFlushed.get(id) || 0) < 60000) return;
  lastFlushed.set(id, now);
  flushUsage();
}
function flushUsage() {
  try { writeJson(USAGE_FILE, { ...readJson(USAGE_FILE, {}), ...Object.fromEntries(lastUsed) }); }
  catch (e) { console.error('Could not save key usage:', e.message); }
}
process.on('exit', () => { if (lastUsed.size && fs.existsSync(AGENT_DIR)) flushUsage(); });

function createKey(profile, scope, label) {
  if (!PROFILE_NAME_RE.test(profile || '')) throw new Error('Profile names can only use letters, numbers, - and _, up to 30 characters.');
  if (!fs.existsSync(profilePath(profile))) throw new Error('Profile "' + profile + '" does not exist. Create it in the app first.');
  if (!SCOPES.includes(scope)) throw new Error('--scope must be "read" or "write".');
  if (!LABEL_RE.test(label)) throw new Error('--label may only use letters, numbers, spaces and . _ @ - (max 40 characters).');
  const key = 'qk_' + crypto.randomBytes(32).toString('base64url');
  const rec = { id: crypto.randomBytes(4).toString('hex'), label, profile, scope, hash: sha256(key), created: new Date().toISOString() };
  writeJson(KEYS_FILE, { keys: [...loadKeys(), rec] });
  return { key, rec };
}

function revokeKey(id) {
  const keys = loadKeys();
  if (!keys.some(k => k.id === id)) return false;
  writeJson(KEYS_FILE, { keys: keys.filter(k => k.id !== id) });
  return true;
}

function listKeys() {
  const usage = readJson(USAGE_FILE, {});
  return loadKeys().map(k => ({ id: k.id, label: k.label, profile: k.profile, scope: k.scope, created: k.created, lastUsed: usage[k.id] || null }));
}

// Handles `node server.js --create-key|--list-keys|--revoke-key ...`. Returns true if it was a key command.
function runCli(args) {
  const cmd = args.find(a => ['--create-key', '--list-keys', '--revoke-key'].includes(a));
  if (!cmd) return false;
  const val = flag => { const i = args.indexOf(flag); return i >= 0 && i + 1 < args.length && !args[i + 1].startsWith('--') ? args[i + 1] : undefined; };
  try {
    if (cmd === '--list-keys') {
      const keys = listKeys();
      if (!keys.length) console.log('No API keys.');
      keys.forEach(k => console.log([k.id, k.scope.padEnd(5), k.profile.padEnd(12), k.label.padEnd(20), 'created ' + k.created, 'last used ' + (k.lastUsed || 'never')].join('  ')));
    } else if (cmd === '--revoke-key') {
      const id = val('--revoke-key');
      if (!id) throw new Error('Usage: node server.js --revoke-key <key-id>   (ids are shown by --list-keys)');
      if (!revokeKey(id)) throw new Error('No key with id "' + id + '".');
      console.log('Revoked key ' + id + '. It stops working immediately.');
    } else {
      const profile = val('--create-key');
      if (!profile) throw new Error('Usage: node server.js --create-key <profile> [--scope read|write] [--label name]');
      const { key, rec } = createKey(profile, val('--scope') || 'read', val('--label') || 'agent');
      console.log('Created ' + rec.scope + ' key "' + rec.label + '" (id ' + rec.id + ') for profile "' + rec.profile + '".');
      console.log('Copy it now. It is shown only once and cannot be recovered:\n');
      console.log('  ' + key + '\n');
      console.log('Use it as:  Authorization: Bearer <key>');
    }
  } catch (e) {
    console.error('Error: ' + e.message);
    process.exitCode = 1;
  }
  return true;
}

module.exports = { AGENT_DIR, AUDIT_FILE, authenticate, touch, createKey, revokeKey, listKeys, runCli };
