// Shared profile storage: data dir, per-profile write lock, atomic writes, daily backups.
// Used by server.js (web UI routes) and the agent API so both go through the same lock.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// DATA_DIR env override exists so tests never touch the real data/ folder.
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const PROFILE_NAME_RE = /^[a-zA-Z0-9_-]{1,30}$/;
function profilePath(name) { return path.join(DATA_DIR, name + '.json'); }

// One promise chain per profile: read-modify-write sections run strictly one at a time.
const queues = new Map();
function withLock(name, fn) {
  const prev = queues.get(name) || Promise.resolve();
  const run = prev.then(fn);
  const tail = run.catch(() => {}); // a failed job must not block the next one
  queues.set(name, tail);
  tail.then(() => { if (queues.get(name) === tail) queues.delete(name); });
  return run;
}

function sleepSync(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

// Write to a temp file in the same folder, fsync, then rename over the target, so a
// crash or a concurrent reader never sees a half-written file. The temp name does not
// end in .json, so GET /api/profiles never lists it.
function atomicWriteFileSync(file, text, mode) {
  const tmp = file + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex');
  const fd = fs.openSync(tmp, 'w', mode || 0o644);
  try { fs.writeSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  for (let attempt = 0; ; attempt++) {
    try { fs.renameSync(tmp, file); return; } catch (e) {
      // Windows can briefly refuse a rename while another handle (antivirus, indexer) is open
      if (attempt < 5 && ['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) { sleepSync(20 * (attempt + 1)); continue; }
      try { fs.unlinkSync(tmp); } catch (e2) { /* temp file already gone */ }
      throw e;
    }
  }
}

const BACKUP_KEEP = 7;
// Snapshot a profile once per day before its first overwrite, keep the last 7.
function backupProfile(name) {
  const file = profilePath(name);
  if (!fs.existsSync(file)) return;
  const dir = path.join(DATA_DIR, '_backups', name);
  fs.mkdirSync(dir, { recursive: true });
  const today = new Date().toISOString().slice(0, 10);
  const dest = path.join(dir, today + '.json');
  if (fs.existsSync(dest)) return;
  fs.copyFileSync(file, dest);
  const old = fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort();
  while (old.length > BACKUP_KEEP) fs.unlinkSync(path.join(dir, old.shift()));
}

// Backup (best effort) + atomic replace. Call inside withLock().
function saveProfileText(name, text) {
  try { backupProfile(name); } catch (e) { console.error('Backup failed for ' + name + ':', e.message); }
  atomicWriteFileSync(profilePath(name), text);
}

function sha256(text) { return crypto.createHash('sha256').update(text).digest('hex'); }

module.exports = { DATA_DIR, PROFILE_NAME_RE, profilePath, withLock, atomicWriteFileSync, backupProfile, saveProfileText, sha256 };
