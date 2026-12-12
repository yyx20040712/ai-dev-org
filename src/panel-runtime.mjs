import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

// Leaf module shared by the panel service and the launcher: it must not import either.
// Everything here uses plain filesystem operations and direct loopback requests, so it
// behaves the same on Linux, macOS and Windows.

const isWindows = process.platform === 'win32';
const digest = (value) => createHash('sha256').update(value).digest('hex');
const RECORD_NAME = /^[a-f0-9]{32}\.json$/;

// The path a writer actually reaches: symlinks in the target or its ancestors are
// resolved, and a target that does not exist yet is anchored at its nearest existing
// ancestor. Windows volumes are case-insensitive, so keys ignore letter case there.
export function canonicalPath(file) {
  let current = path.resolve(file);
  const missing = [];
  for (;;) {
    try {
      const real = path.join(fs.realpathSync.native(current), ...missing);
      return isWindows ? real.toLowerCase() : real;
    } catch { /* an ancestor is missing or unreadable: try the one above */ }
    const parent = path.dirname(current);
    if (parent === current) return isWindows ? current.toLowerCase() : current;
    missing.unshift(path.basename(current));
    current = parent;
  }
}

const targetKey = (name, file) => digest(`${name}\0${canonicalPath(file)}`);

// One key per write target. The panel reports them as configKey/agentsKey, the
// launcher stores them in its instance records and uses them as lock names, so a
// shared config file and a shared agents directory are each recognised on their own.
export function panelTargets({ configPath, agentsDir } = {}) {
  return { config: targetKey('config', configPath), agents: targetKey('agents', agentsDir) };
}

// Private per-user coordination root for instance records, launch locks and target
// locks. It deliberately ignores every cache-derived environment variable: these
// files coordinate one user's running panels, so they must not split when a caller
// overrides XDG_CACHE_HOME or LOCALAPPDATA for a single invocation.
export function runtimeRoot() {
  return path.join(os.homedir(), '.zcode', 'dev-troupe', 'panel');
}

// Where 7.3.x launchers left `.port` candidates for their own instances. Only old
// discovery reads this; nothing is written here anymore.
function legacyCacheRoot() {
  const cache = (isWindows ? process.env.LOCALAPPDATA : process.env.XDG_CACHE_HOME) || path.join(os.homedir(), '.cache');
  return path.join(cache, 'dev-troupe', 'panel');
}

export const lockPath = (name) => path.join(runtimeRoot(), 'locks', `${name}.lock`);
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function claim(file, owner) {
  try {
    fs.writeFileSync(file, owner, { flag: 'wx', mode: 0o600 });
    return true;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return false;
  }
}

function expired(file, staleMs) {
  try { return Date.now() - fs.statSync(file).mtimeMs >= staleMs; } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

function deadOwner(file, staleMs) {
  try {
    if (!expired(file, staleMs)) return false;
    const { pid } = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Number.isSafeInteger(pid) || pid <= 0) return false;
    try { process.kill(pid, 0); } catch (error) { return error.code === 'ESRCH'; }
  } catch { /* an incomplete, unreadable or unauthenticated lock is not safe to remove */ }
  return false;
}

function release(file, owner) {
  try {
    if (fs.readFileSync(file, 'utf8') === owner) fs.unlinkSync(file);
  } catch { /* an unreadable or missing lock is never replaced on release */ }
}

function reapDeadLock(file, owner, staleMs) {
  if (!deadOwner(file, staleMs)) return;
  // Serialise removers and re-read under the guard. Without the guard, a second
  // remover can unlink a new holder's lock after observing the dead holder.
  const guard = `${file}.reap`;
  try {
    if (!claim(guard, owner)) return;
    try {
      if (deadOwner(file, staleMs)) fs.unlinkSync(file);
    } finally { release(guard, owner); }
  } catch { /* fail closed if recovery is interrupted or disallowed */ }
}

async function acquire(file, { timeoutMs, staleMs }) {
  const owner = JSON.stringify({ pid: process.pid, nonce: randomBytes(16).toString('hex') });
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (claim(file, owner)) return owner;
    reapDeadLock(file, owner, staleMs);
    if (Date.now() >= deadline) {
      throw Object.assign(new Error(`等待文件锁超时：其他进程正在占用 ${path.basename(file)}`), { code: 'LOCK_TIMEOUT' });
    }
    await delay(15 + Math.random() * 20);
  }
}

// `staleMs` is a grace period for dead holders, not a time limit on live writes.
export async function withLock(file, operation, { timeoutMs = 15000, staleMs = 1000 } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const owner = await acquire(file, { timeoutMs, staleMs });
  try {
    return await operation();
  } finally {
    release(file, owner);
  }
}

// Serialises writers across processes per write target. `targets` is what
// panelTargets returned or a list of keys; they are always taken in sorted order,
// so overlapping sets requested in different orders cannot deadlock.
export async function withTargetLocks(targets, operation, options = {}) {
  const keys = [...new Set(Array.isArray(targets) ? targets : [targets?.config, targets?.agents])]
    .filter((key) => typeof key === 'string' && key).sort();
  const hold = (index) => index === keys.length ? operation() : withLock(lockPath(keys[index]), () => hold(index + 1), options);
  try {
    return await hold(0);
  } catch (error) {
    if (error.code !== 'LOCK_TIMEOUT') throw error;
    error.code = 'TARGET_LOCK_TIMEOUT';
    error.message = `同一份配置或代理目录正被其他进程写入，等待超时；请稍后重试（${error.message}）`;
    throw error;
  }
}

export const baseUrl = (port) => `http://127.0.0.1:${port}`;

// One direct loopback request: no proxies, redirects or other ports. Resolves to
// { status, data } for an answer, { refused } when nothing listens and { silent }
// when something does but does not answer in time.
export function requestJson(port, route, { method = 'GET', body, timeoutMs = 1000 } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const request = http.request(`${baseUrl(port)}${route}`, {
      method, agent: false, signal: AbortSignal.timeout(timeoutMs),
      headers: payload === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
    }, (response) => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => {
        text += chunk;
        if (text.length > 2 * 1024 * 1024) request.destroy(new Error('面板应答过大'));
      });
      response.on('end', () => {
        let data;
        try { data = JSON.parse(text); } catch { /* not a JSON answer */ }
        finish({ status: response.statusCode, data });
      });
      response.on('aborted', () => finish({ silent: true }));
    });
    request.on('error', (error) => finish(error.code === 'ECONNREFUSED' ? { refused: true } : { silent: true }));
    request.end(payload);
  });
}

export const getJson = (port, route) => requestJson(port, route);
export const postJson = (port, route, body, options) => requestJson(port, route, { ...options, method: 'POST', body });
const answered = (reply) => typeof reply?.status === 'number';
export const isPanelIdentity = (data) => data !== null && typeof data === 'object'
  && typeof data.version === 'string' && typeof data.build === 'string';

// What listens on a loopback port, as far as this launcher needs to know. Only an
// identified panel is asked for its state; other listeners are never contacted further.
export async function probePort(port) {
  const reply = await getJson(port, '/api/identity');
  const base = { port, refused: Boolean(reply?.refused), occupied: answered(reply) };
  if (!isPanelIdentity(reply?.data)) return base;
  const identity = reply.data;
  const state = await getJson(port, '/api/state');
  return {
    ...base, panel: true, identity,
    // Before instance records existed a panel told neither its keys nor an instance id.
    legacy: typeof identity.configKey !== 'string' || typeof identity.agentsKey !== 'string',
    state: state?.status === 200 ? state.data : null,
    stateStatus: state?.status ?? 0,
  };
}

export function writePrivate(file, value) {
  const directory = path.dirname(file);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = path.join(directory, `.${path.basename(file)}.${process.pid}.tmp`);
  try {
    fs.writeFileSync(temporary, value, { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

const recordFile = (instanceId) => path.join(runtimeRoot(), 'instances', `${instanceId}.json`);
export const writeInstanceRecord = (record) => writePrivate(recordFile(record.instanceId), `${JSON.stringify(record, null, 2)}\n`);
// A record that cannot be removed right now is simply skipped: it names no service
// that answers, and the next scan tries again.
export const removeInstanceRecord = (instanceId) => {
  try {
    fs.rmSync(recordFile(instanceId), { force: true });
  } catch { /* not removable at the moment */ }
};

// The service owns its record: it writes it once bound and removes it when it stops.
export function readInstanceRecords() {
  let names;
  try {
    names = fs.readdirSync(path.join(runtimeRoot(), 'instances'));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const records = [];
  for (const name of names) {
    if (!RECORD_NAME.test(name)) continue;
    const instanceId = name.slice(0, -5);
    let record = null;
    try {
      record = JSON.parse(fs.readFileSync(recordFile(instanceId), 'utf8'));
    } catch { /* an unreadable record names nothing that can be matched */ }
    if (record?.instanceId === instanceId && Number.isInteger(record.port)
      && record.port > 0 && record.port <= 65535 && typeof record.token === 'string' && record.token
      && typeof record.configKey === 'string' && typeof record.agentsKey === 'string') records.push(record);
    else removeInstanceRecord(instanceId);
  }
  return records;
}

// Ports that 7.3.x launchers remembered for their own instances, the only way to
// find a pre-record panel that is not on the preferred or default port.
export function legacyCandidatePorts() {
  let names;
  try {
    names = fs.readdirSync(legacyCacheRoot());
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const ports = new Set();
  for (const name of names) {
    if (!/^\d+-.+\.port$/.test(name)) continue;
    try {
      const value = fs.readFileSync(path.join(legacyCacheRoot(), name), 'utf8').trim();
      if (/^\d{1,5}$/.test(value) && Number(value) > 0 && Number(value) <= 65535) ports.add(Number(value));
    } catch { /* an unreadable candidate is simply not a candidate */ }
  }
  return [...ports];
}
