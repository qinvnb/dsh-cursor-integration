import { createHash, randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { mkdir, unlink, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { CHECKPOINT_STORE_VERSION, isVerifiedCheckpointMetadata } from './checkpoint-store.js';

export const checkpointRoot = join(homedir(), '.dsh', 'storages', 'dsh-cursor-integration', 'checkpoints-' + CHECKPOINT_STORE_VERSION);
const ttl = 7 * 86400000;
const generation = /^[a-f0-9]{32}-[a-f0-9-]{36}$/;
const ready = /^ready-(\d+)-[a-f0-9-]{36}\.json$/;
const completed = /^idle-(\d+)-(\d+)-[a-f0-9-]{36}\.json$/;
const retired = /^retired-(\d+)-[a-f0-9-]{36}\.json$/;
const owner = 'busy-' + process.pid;
const sessionPrefix = id => createHash('sha256').update(id).digest('hex').slice(0, 32) + '-';
const checkpointMetaCache = new Map();
const lastMatchedDirBySession = new Map();

function invalidateMetaCache(directory) {
  checkpointMetaCache.delete(directory);
}

function cachePublishedMarker(directory, marker, metadata) {
  try {
    const st = statSync(join(directory, marker));
    checkpointMetaCache.delete(directory);
    checkpointMetaCache.set(directory, { marker, mtimeMs: st.mtimeMs, size: st.size, data: metadata });
    if (checkpointMetaCache.size > 256) checkpointMetaCache.delete(checkpointMetaCache.keys().next().value);
  } catch {
    invalidateMetaCache(directory);
  }
}

function rememberSessionDir(root, prefix, directory) {
  const key = root + '\0' + prefix;
  lastMatchedDirBySession.delete(key);
  lastMatchedDirBySession.set(key, directory);
  if (lastMatchedDirBySession.size > 256) lastMatchedDirBySession.delete(lastMatchedDirBySession.keys().next().value);
}

function readCachedMarkerSync(directory, marker) {
  const file = join(directory, marker);
  const st = statSync(file);
  const cached = checkpointMetaCache.get(directory);
  if (cached && cached.marker === marker && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return cached.data;
  }
  const data = JSON.parse(readFileSync(file, 'utf8'));
  checkpointMetaCache.delete(directory);
  checkpointMetaCache.set(directory, { marker, mtimeMs: st.mtimeMs, size: st.size, data });
  if (checkpointMetaCache.size > 256) checkpointMetaCache.delete(checkpointMetaCache.keys().next().value);
  return data;
}

// Cleanup is a cache maintenance operation, never a reason to fail a turn.
export async function removeDirectory(directory, onDeferred = () => {}, remove = rm) {
  invalidateMetaCache(directory);
  try {
    await remove(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    return true;
  } catch (error) {
    try { onDeferred(error?.code ?? 'UNKNOWN'); } catch {}
    return false;
  }
}

export async function newDirectory(root, id) {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const directory = join(root, sessionPrefix(id) + randomUUID());
  await mkdir(directory, { mode: 0o700 });
  await writeFile(join(directory, owner), '', { mode: 0o600 });
  return directory;
}

// Publish only after the SDK has released its file handles.
export async function publish(directory, metadata) {
  invalidateMetaCache(directory);
  const marker = join(directory, owner);
  const finalMarker = 'ready-' + Date.now() + '-' + randomUUID() + '.json';
  await writeFile(marker, JSON.stringify(metadata), { mode: 0o600 });
  await rename(marker, join(directory, finalMarker));
  cachePublishedMarker(directory, finalMarker, metadata);
  const name = basename(directory);
  if (generation.test(name)) rememberSessionDir(dirname(directory), name.slice(0, 33), directory);
}

// The marker name switches atomically only after a complete metadata write.
export async function finishTurn(directory, metadata) {
  invalidateMetaCache(directory);
  const marker = 'idle-' + process.pid + '-' + Date.now() + '-' + randomUUID() + '.json';
  await writeFile(join(directory, owner), JSON.stringify(metadata), { mode: 0o600 });
  await rename(join(directory, owner), join(directory, marker));
  return marker;
}
export function beginTurn(directory, marker) {
  invalidateMetaCache(directory);
  return rename(join(directory, marker), join(directory, owner));
}
export function releaseCompleted(directory, marker) {
  invalidateMetaCache(directory);
  return rename(join(directory, marker), join(directory, marker.replace(/^idle-\d+-/, 'ready-')));
}
function usableMarker(names) {
  for (const marker of names) {
    const available = ready.exec(marker);
    if (available) return { marker, time: Number(available[1]) };
    const sealed = completed.exec(marker);
    if (sealed && processGone(Number(sealed[1]))) return { marker, time: Number(sealed[2]) };
  }
}

async function entries(root, prefix = '') {
  let list;
  try { list = await readdir(root, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  return list.filter(e => e.isDirectory() && generation.test(e.name) && e.name.startsWith(prefix)).map(e => join(root, e.name));
}

// Windows can report success to two concurrent renames to the same destination.
async function acquire(directory) {
  try { await writeFile(join(directory, 'claim.lock'), String(process.pid), { flag: 'wx', mode: 0o600 }); return true; }
  catch { return false; }
}
async function release(directory) { await unlink(join(directory, 'claim.lock')).catch(() => {}); }

async function markRetiredIfStillPresent(directory) {
  await rename(join(directory, owner), join(directory, 'retired-' + Date.now() + '-' + randomUUID() + '.json')).catch(() => {});
}

export async function claim(root, id, matches, miss = () => {}) {
  const dirs = await entries(root, sessionPrefix(id));
  const candidates = [];
  const nowMs = Date.now();
  for (const directory of dirs) {
    const names = await readdir(directory).catch(() => []);
    const candidate = usableMarker(names);
    if (!candidate) { miss('没有可领取的已完成检查点', 'no_claimable_checkpoint'); continue; }
    if (nowMs - candidate.time > ttl) { miss('检查点已过期', 'checkpoint_expired'); continue; }
    candidates.push({ directory, marker: candidate.marker, time: candidate.time });
  }
  candidates.sort((a, b) => b.time - a.time);
  for (const { directory, marker } of candidates) {
    if (!await acquire(directory)) continue;
    try {
      const file = join(directory, marker);
      const data = JSON.parse(await readFile(file, 'utf8'));
      if (!isVerifiedCheckpointMetadata(data)) {
        miss('检查点存储版本不兼容或未通过验证', 'checkpoint_store_incompatible');
        continue;
      }
      if (!matches(data)) continue;
      invalidateMetaCache(directory);
      await rename(file, join(directory, owner));
      return { directory, agentId: data.agentId, committedLength: data.committedLength, metadata: data };
    } catch { /* An expired or concurrently claimed checkpoint is a cache miss. */ } finally { await release(directory); }
  }
}

/**
 * Synchronous, non-throwing read-only check for whether a session currently has
 * at least one non-expired, claimable checkpoint on disk that satisfies the
 * caller's exact reusability predicate (account, config identity, history prefix,
 * append-only suffix, etc.).
 */
export function hasUsableCheckpointSync(root, id, { baseModelId, accountRef, matches, now = Date.now } = {}) {
  if (!root || typeof id !== 'string' || !id) return false;
  const prefix = sessionPrefix(id);
  const nowMs = now();
  const checkDir = directory => {
    let names;
    try { names = readdirSync(directory); } catch { invalidateMetaCache(directory); return false; }
    if (names.includes('claim.lock')) return false;
    const candidate = usableMarker(names);
    if (!candidate || nowMs - candidate.time > ttl) return false;
    try {
      const data = readCachedMarkerSync(directory, candidate.marker);
      if (!isVerifiedCheckpointMetadata(data)) return false;
      if (baseModelId && typeof data.baseModelId === 'string' && data.baseModelId !== baseModelId) return false;
      if (accountRef && typeof data.accountRef === 'string' && data.accountRef !== accountRef) return false;
      if (typeof matches === 'function' && !matches(data)) return false;
      rememberSessionDir(root, prefix, directory);
      return true;
    } catch {
      invalidateMetaCache(directory);
      return false;
    }
  };
  // Fast hint: verify the most recently matched directory first (full disk +
  // mtime + lock + TTL + predicate verification still runs; avoids scanning
  // unrelated stale sibling directories on repeated measure() calls).
  const hintKey = root + '\0' + prefix;
  const hinted = lastMatchedDirBySession.get(hintKey);
  if (hinted && checkDir(hinted)) return true;

  let list;
  try { list = readdirSync(root, { withFileTypes: true }); } catch { return false; }
  const candidates = [];
  for (const entry of list) {
    if (!entry.isDirectory() || !generation.test(entry.name) || !entry.name.startsWith(prefix)) continue;
    const directory = join(root, entry.name);
    if (directory === hinted) continue;
    let names;
    try { names = readdirSync(directory); } catch { continue; }
    if (names.includes('claim.lock')) continue;
    const candidate = usableMarker(names);
    if (!candidate || nowMs - candidate.time > ttl) continue;
    candidates.push({ directory, marker: candidate.marker, time: candidate.time });
  }
  if (candidates.length > 1) candidates.sort((a, b) => b.time - a.time);
  for (const { directory, marker } of candidates) {
    try {
      const data = readCachedMarkerSync(directory, marker);
      if (!isVerifiedCheckpointMetadata(data)) continue;
      if (baseModelId && typeof data.baseModelId === 'string' && data.baseModelId !== baseModelId) continue;
      if (accountRef && typeof data.accountRef === 'string' && data.accountRef !== accountRef) continue;
      if (typeof matches === 'function' && !matches(data)) continue;
      rememberSessionDir(root, prefix, directory);
      return true;
    } catch {
      invalidateMetaCache(directory);
    }
  }
  return false;
}

/**
 * Retire superseded idle checkpoints for a session (for example after compaction
 * replaces the history prefix) so stale pre-compaction state does not linger on disk.
 * Bounded by `beforeMs` so concurrent newer checkpoints can never be deleted.
 */
export async function retireSessionCheckpoints(root, id, keepDirectory, onDeferred = () => {}, beforeMs = Date.now()) {
  if (!root || !id) return 0;
  let removed = 0;
  for (const directory of await entries(root, sessionPrefix(id))) {
    if (directory === keepDirectory) continue;
    const names = await readdir(directory).catch(() => []);
    if (names.includes('claim.lock')) continue;
    const available = usableMarker(names);
    if (!available || available.time > beforeMs) continue;
    if (!await acquire(directory)) continue;
    try {
      await rename(join(directory, available.marker), join(directory, owner));
    } catch {
      await release(directory);
      continue;
    }
    try {
      if (await removeDirectory(directory, onDeferred)) removed++;
      else await markRetiredIfStillPresent(directory);
    } finally {
      await release(directory);
    }
  }
  return removed;
}

function processGone(pid) {
  try { process.kill(pid, 0); return false; } catch (error) { return error.code === 'ESRCH'; }
}

async function directorySize(dir, depth = 0) {
  if (depth > 4) return 0;
  let list;
  try { list = await readdir(dir, { withFileTypes: true }); } catch { return 0; }
  let total = 0;
  for (const entry of list) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) total += await directorySize(full, depth + 1);
    else if (entry.isFile()) total += (await stat(full).catch(() => null))?.size ?? 0;
  }
  return total;
}

export async function sweep(root) {
  const idle = [];
  for (const directory of await entries(root)) {
    const names = await readdir(directory).catch(() => []);
    if (names.includes('claim.lock')) {
      const pid = Number(await readFile(join(directory, 'claim.lock'), 'utf8').catch(() => ''));
      if (!Number.isSafeInteger(pid) || pid < 1 || !processGone(pid)) continue;
      // A stale gate can be abandoned together with its generation. Never unlock
      // it for reuse while another cleaner might still be retiring it.
      await removeDirectory(directory); continue;
    }
    const staleRetired = names.find(n => retired.test(n));
    if (staleRetired) {
      if (!await acquire(directory)) continue;
      try { await rename(join(directory, staleRetired), join(directory, owner)); } catch { await release(directory); continue; }
      try {
        if (!await removeDirectory(directory)) await markRetiredIfStillPresent(directory);
      } finally { await release(directory); }
      continue;
    }
    const available = usableMarker(names);
    if (available) { idle.push({ directory, ...available }); continue; }
    const busy = names.find(n => /^busy-\d+$/.test(n));
    if (busy && processGone(Number(busy.slice(5)))) {
      // A crashed owner cannot publish this generation or replay pending tools.
      try { await rename(join(directory, busy), join(directory, owner)); } catch { continue; }
      await removeDirectory(directory);
    }
  }
  let bytes = 0, retained = 0;
  const sorted = idle.sort((a, b) => b.time - a.time);
  for (const { directory, marker, time } of sorted) {
    const size = await directorySize(join(directory, 'state'));
    if (retained < 32 && bytes + size <= 1024 ** 3 && Date.now() - time <= ttl) {
      bytes += size; retained++; continue;
    }
    if (!await acquire(directory)) continue;
    try { await rename(join(directory, marker), join(directory, owner)); } catch { await release(directory); continue; }
    try {
      if (!await removeDirectory(directory)) await markRetiredIfStillPresent(directory);
    } finally { await release(directory); }
  }
}
