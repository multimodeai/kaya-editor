import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// Before 0.4.10 the state folder sat in the system temp folder, which macOS
// empties on restart. It is never used as the state folder any more, not even
// when an older kaya that is still running pins a new server to it.
function oldDefaultDirectory() { return join(tmpdir(), 'kaya-editor'); }

export function registryDirectory() {
  const home = defaultStateDirectory();
  const configured = process.env.KAYA_STATE_DIR && resolve(process.env.KAYA_STATE_DIR);
  if (configured && configured !== home && configured !== oldDefaultDirectory()) {
    mkdirSync(configured, { recursive: true });
    return configured;
  }
  // Conversations, screenshots and page snapshots: for this user only.
  mkdirSync(home, { recursive: true, mode: 0o700 });
  try { chmodSync(home, 0o700); } catch (_error) { /* not ours to change */ }
  return home;
}

// Where records of servers may be found: the state folder, then the old one, as
// a server from an older kaya keeps its record and its state there until it stops.
function recordDirectories() {
  const directory = registryDirectory();
  return directory === defaultStateDirectory() ? [directory, oldDefaultDirectory()] : [directory];
}

function readJson(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch (_error) { return undefined; }
}

// Reviews whose state is still in the old folder, by key.
export function oldStateKeys() {
  const [, old] = recordDirectories();
  if (!old) return [];
  try { return [...new Set(readdirSync(old).map((name) => /^([0-9a-f]{24})\.(session|history)\.json$/.exec(name)?.[1]).filter(Boolean))]; }
  catch (_error) { return []; }
}

// Move one review's state out of the old folder. Only call this once no server
// is writing there for that review. Images and snapshots are copied, not moved:
// a browser tab or an agent may still hold their old paths. When both folders
// hold a file, the newer one is used and the other set aside as *.replaced.
export function moveOldState(key) {
  const [directory, old] = recordDirectories();
  if (!old) return;
  const move = (name, convert) => {
    const source = join(old, name);
    const target = join(directory, name);
    if (!existsSync(source)) return;
    const taken = existsSync(target);
    if (taken && statSync(target).mtimeMs >= statSync(source).mtimeMs) return renameSync(source, `${source}.replaced`);
    const content = convert(readFileSync(source, 'utf8'));
    writeFileSync(`${target}.part`, content);
    if (taken) renameSync(target, `${target}.replaced`);
    renameSync(`${target}.part`, target);
    unlinkSync(source);
  };
  try {
    move(`${key}.history.json`, (text) => text);
    move(`${key}.session.json`, (text) => {
      for (const name of readdirSync(old)) {
        if ((name.startsWith(`${key}.att-`) || name.startsWith(`${key}.snap-`)) && !existsSync(join(directory, name))) copyFileSync(join(old, name), join(directory, name));
      }
      return JSON.stringify(JSON.parse(text, (_key, value) => (typeof value === 'string' ? value.replaceAll(join(old, `${key}.`), join(directory, `${key}.`)) : value)));
    });
  } catch (error) { console.error(`${new Date().toISOString()} [kaya] state of review ${key} left in ${old}: ${error.message}`); }
}

// One dated log per day for the shared server, in the state folder.
export function serverLogPath(date = new Date()) {
  return join(registryDirectory(), `server-${date.toISOString().slice(0, 10)}.log`);
}

export function keyFor(file) {
  return createHash('sha256').update(resolve(file)).digest('hex').slice(0, 24);
}

// The short key a review is addressed by in its URL: /s/<urlKey>/
export function urlKeyFor(file) { return keyFor(file).slice(0, 12); }

// ---- the shared server ----
// One process on a fixed port serves every review, so a review's URL - and the
// browser storage its unsent notes live in - never changes across restarts.

export function daemonPath() { return join(registryDirectory(), 'daemon.json'); }

export function readDaemon() { return readJson(daemonPath()); }

export function daemonRecords() {
  return recordDirectories().map((directory) => readJson(join(directory, 'daemon.json'))).filter(Boolean);
}

export function writeDaemon(value) { writeFileSync(daemonPath(), JSON.stringify(value, null, 2)); }

export function removeDaemon(pid) {
  // Only remove our own record: a newer daemon may already have replaced it.
  const current = readDaemon();
  if (current && (pid === undefined || current.pid === pid)) { try { unlinkSync(daemonPath()); } catch (_error) { /* gone */ } }
}

// ---- per-review state that must survive a server restart ----
// History was already on disk. Ended status and undelivered notes were only in
// memory, so a restart quietly reopened ended reviews and dropped notes that had
// arrived but not yet reached an agent.

export function sessionStatePath(file) { return join(registryDirectory(), `${keyFor(file)}.session.json`); }

// Kaya before 0.4.9 could save half an emoji (a lone surrogate) in a note's label.
// Reading it back whole means the next save writes the file clean.
function wholeText(_key, value) { return typeof value === 'string' ? value.toWellFormed() : value; }

export function readSessionState(file) {
  try { return JSON.parse(readFileSync(sessionStatePath(file), 'utf8'), wholeText); }
  catch (_error) { return undefined; }
}

export function writeSessionState(file, value) {
  try { writeFileSync(sessionStatePath(file), JSON.stringify({ file: resolve(file), ...value })); }
  catch (_error) { /* best-effort persistence */ }
}

export function removeSessionState(file) {
  try { unlinkSync(sessionStatePath(file)); } catch (_error) { /* already gone */ }
}

export function listSessionStates() {
  return readdirSync(registryDirectory()).filter((name) => name.endsWith('.session.json')).map((name) => {
    try { return JSON.parse(readFileSync(join(registryDirectory(), name), 'utf8')); }
    catch (_error) { return undefined; }
  }).filter((v) => v && v.file);
}

export function registryPath(file) { return join(registryDirectory(), `${keyFor(file)}.json`); }

export function historyPath(file) { return join(registryDirectory(), `${keyFor(file)}.history.json`); }

// Attachments live beside the other session state, named by the reviewed file so
// two open reviews never collide, and are handed to the agent as local paths.
function scratchPath(file, kind, extension) {
  return join(registryDirectory(), `${keyFor(file)}.${kind}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}.${extension}`);
}

export function writeAttachment(file, bytes, extension) {
  const path = scratchPath(file, 'att', extension);
  writeFileSync(path, bytes);
  return path;
}

export function writeSnapshot(file, html) {
  // Unique per batch: a fixed name would let a later send overwrite a snapshot
  // whose path was already handed to an agent that had not opened it yet.
  try { const path = scratchPath(file, 'snap', 'html'); writeFileSync(path, html); return path; }
  catch (_error) { return undefined; }  // best-effort: a note is still worth delivering without it
}

// Snapshots and attachments are disposable once old. Without this, every pasted
// image and every captured page stays in the state directory forever.
export function pruneScratch(file, maxAgeMs = 7 * 24 * 60 * 60 * 1000) {
  const prefix = keyFor(file);
  const cutoff = Date.now() - maxAgeMs;
  try {
    for (const name of readdirSync(registryDirectory())) {
      if (!name.startsWith(`${prefix}.snap-`) && !name.startsWith(`${prefix}.att-`)) continue;
      const path = join(registryDirectory(), name);
      try { if (statSync(path).mtimeMs < cutoff) unlinkSync(path); } catch (_error) { /* already gone */ }
    }
  } catch (_error) { /* best-effort housekeeping, never fatal */ }
}

export function readHistory(file) {
  const path = historyPath(file);
  if (!existsSync(path)) return [];
  try { const value = JSON.parse(readFileSync(path, 'utf8'), wholeText); return Array.isArray(value) ? value : []; }
  catch (_error) { return []; }
}

export function writeHistory(file, history) {
  try { writeFileSync(historyPath(file), JSON.stringify(history)); } catch (_error) { /* best-effort persistence */ }
}

export function writeRegistry(file, value) {
  writeFileSync(registryPath(file), JSON.stringify({ file: resolve(file), ...value }, null, 2));
}

export function readRegistry(file) {
  return recordDirectories().map((directory) => readJson(join(directory, `${keyFor(file)}.json`))).find(Boolean);
}

export function removeRegistry(file) {
  const path = registryPath(file);
  if (existsSync(path)) unlinkSync(path);
}

export function listRegistries() {
  // Only the per-file server records from before the shared server: <key>.json.
  // History, session-state and daemon files live alongside and are not servers.
  return recordDirectories().filter((directory) => existsSync(directory)).flatMap((directory) => readdirSync(directory)
    .filter((name) => /^[0-9a-f]{24}\.json$/.test(name)).map((name) => readJson(join(directory, name)))).filter(Boolean);
}

export function defaultStateDirectory() { return join(homedir(), '.kaya-editor'); }
