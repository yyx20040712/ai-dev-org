import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readDefaultConfig, userConfigPath } from './config.mjs';
import { migrateConfig } from './migration.mjs';
import { capabilityMessage, capabilitySource, inspectCapabilities } from './capabilities.mjs';
import { defaultAgentsDir, syncAgents } from './agents.mjs';
import { editPanelConfig, readPanelData } from './panel-state.mjs';
import { panelTargets, withTargetLocks } from './panel-runtime.mjs';

const PLUGIN_ROOT = fileURLToPath(new URL('../', import.meta.url));
const PANEL_HTML = path.join(PLUGIN_ROOT, 'panel', 'index.html');
const PANEL_ASSETS = [
  ['panel-client.mjs', 'text/javascript; charset=utf-8'],
  ['workbench.mjs', 'text/javascript; charset=utf-8'],
  ['icon.png', 'image/png'],
];
const digest = (value) => createHash('sha256').update(value).digest('hex');

function readPanelBuild() {
  const manifest = fs.readFileSync(path.join(PLUGIN_ROOT, '.zcode-plugin', 'plugin.json'));
  const files = ['bin/troupe.mjs'];
  for (const [directory, suffix] of [['src', '.mjs'], ['templates/agents', '.md']]) {
    files.push(...fs.readdirSync(path.join(PLUGIN_ROOT, directory)).sort()
      .filter((name) => name.endsWith(suffix)).map((name) => `${directory}/${name}`));
  }
  const hashes = files.map((file) => [file, digest(fs.readFileSync(path.join(PLUGIN_ROOT, file)))]);
  return { version: JSON.parse(manifest).version, hashes: [digest(manifest), ...hashes] };
}

// Do not report newer on-disk code as the build of an already running process.
const panelBuild = readPanelBuild();

function capturePanel({ configPath, agentsDir = defaultAgentsDir(), source = capabilitySource(), capabilities: injected } = {}) {
  // Hash exactly the bytes this process serves, never mix an old page with new modules.
  const html = fs.readFileSync(PANEL_HTML);
  const assets = new Map(PANEL_ASSETS.map(([file, type]) => [
    `/${file}`, { type, bytes: fs.readFileSync(path.join(PLUGIN_ROOT, 'panel', file)) },
  ]));
  const defaults = readDefaultConfig();
  const assetHashes = [...assets].map(([name, { bytes }]) => [name, digest(bytes)]);
  const build = digest(JSON.stringify([panelBuild.hashes, digest(html), assetHashes, defaults]));
  const configOptions = { configPath: path.resolve(userConfigPath(configPath)), includeProject: false, defaults };
  const target = path.resolve(agentsDir);
  const targets = panelTargets({ configPath: configOptions.configPath, agentsDir: target });
  const profile = digest(JSON.stringify([targets, injected === undefined ? source : 'injected']));
  const snapshot = injected === undefined ? () => inspectCapabilities(source) : () => ({
    status: 'ready', reason: null, source: 'injected', revision: digest(JSON.stringify(injected)), capabilities: injected,
  });
  const identity = ({ status, reason, revision }) => ({
    version: panelBuild.version, build, profile, configKey: targets.config, agentsKey: targets.agents,
    sourceStatus: status, sourceReason: reason,
    scope: digest(JSON.stringify([profile, revision])),
  });
  const initial = snapshot();
  // Structural errors must not be mistaken for an occupied port.
  readPanelData(configOptions, target, initial);
  return { html, assets, configOptions, agentsDir: target, snapshot, identity, targets, launchIdentity: identity(initial) };
}

export function panelLaunchIdentity(options) {
  return capturePanel(options).launchIdentity;
}

export function samePanelIdentity(left, right) {
  return Boolean(left && right && left.version === right.version && left.build === right.build && left.scope === right.scope);
}

function json(response, status, value) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(JSON.stringify(value));
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    let body = '';
    let settled = false;
    request.setEncoding('utf8');
    request.on('data', (chunk) => {
      if (settled) return;
      body += chunk;
      if (body.length > 64 * 1024) {
        settled = true;
        reject(new Error('请求体超过 64 KiB'));
      }
    });
    request.on('end', () => {
      if (settled) return;
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (error) {
        reject(new Error(`请求 JSON 无效：${error.message}`));
      }
    });
    request.on('error', reject);
  });
}

function panelError(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

export function createPanelServer({ expectedIdentity, managed, ...options } = {}) {
  const { html, assets, configOptions, agentsDir, snapshot, identity, targets, launchIdentity } = capturePanel(options);
  if (expectedIdentity && !samePanelIdentity(launchIdentity, expectedIdentity)) {
    throw new Error('面板启动期间构建或本机配置作用域已变更，请重试');
  }
  // The page always opens: an unavailable capability source is a visible read-only
  // state (served in /api/state and enforced on every write), never a refusal to
  // start. `initial` is captured at bind time only to freeze the launch identity.
  const instanceId = managed?.instanceId ?? randomUUID();
  const readState = (current) => {
    const { config, state } = readPanelData(configOptions, agentsDir, current);
    // The state includes both the capability revision and the digest of the real
    // manifest/profile bytes, even when two successive diffs look identical.
    const revision = digest(JSON.stringify([instanceId, state]));
    return { config, state: { ...state, instanceId, revision } };
  };
  let writes = Promise.resolve();
  let stopping = false;
  function shutdown() {
    if (stopping) return;
    stopping = true;
    void writes.then(() => {
      server.close();
      server.closeIdleConnections?.();
      // The connection that carried this very stop request only becomes idle once its
      // response has flushed, so sweep the idle ones once more shortly afterwards.
      // Active requests keep draining; the unref'd force below is the last resort.
      const sweep = setTimeout(() => server.closeIdleConnections?.(), 250);
      const force = setTimeout(() => server.closeAllConnections?.(), 5_000);
      force.unref();
      server.once('close', () => {
        clearTimeout(sweep);
        clearTimeout(force);
      });
    });
  }

  const checkInstance = (body) => {
    if (body.instanceId !== instanceId) throw panelError(409, 'PANEL_INSTANCE_CHANGED', '面板实例已变更，请从启动器重新打开');
  };
  const enqueue = (kind, body) => {
    checkInstance(body);
    if (stopping) throw panelError(503, 'PANEL_STOPPING', '面板正在停止，请从启动器重新打开');
    const pending = writes.then(() => withTargetLocks(targets, () => {
      const current = snapshot();
      if (current.status !== 'ready') throw panelError(503, 'CAPABILITY_UNAVAILABLE', capabilityMessage(current));
      const { config, state } = readState(current);
      if (body.revision !== state.revision) throw panelError(409, 'PANEL_REVISION_CHANGED', '配置、模型能力或代理档案已变更，请刷新后重试');
      const options = { ...configOptions, capabilities: current.capabilities };
      let result;
      if (kind === 'migrate') {
        if (!state.migration || body.confirm !== true) throw new Error('需要明确确认待迁移的旧配置');
        migrateConfig({ ...options, apply: true });
      } else if (state.migration) {
        throw panelError(409, 'MIGRATION_REQUIRED', '请先确认迁移旧用户配置');
      } else if (kind === 'sync') {
        if (!state.hasUser) throw new Error('用户配置不存在');
        result = syncAgents({ config, agentsDir, capabilities: current.capabilities });
      } else {
        editPanelConfig(kind, body, config, options);
      }
      return { ok: true, result, state: readState(current).state };
    }));
    writes = pending.catch(() => {});
    return pending;
  };

  const server = http.createServer(async (request, response) => {
    try {
      const expectedHost = `127.0.0.1:${server.address().port}`;
      if (request.headers.host !== expectedHost) {
        json(response, 403, { error: '拒绝非本机 Host' });
        return;
      }
      const url = new URL(request.url, 'http://127.0.0.1');
      if (request.method === 'GET' && url.pathname === '/') {
        response.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:",
        });
        response.end(html);
        return;
      }
      // Fixed-byte static assets match the raw request path exactly (query stripped,
      // no URL normalization): dot segments and percent-encoding must not collapse a
      // different URL onto the asset, and path-joined strings differ per platform.
      // They serve the captured bytes and stay cache-free so a replaced instance never
      // ships stale assets; every other route keeps its pathname semantics.
      const asset = assets.get(request.url.split('?')[0]);
      if (request.method === 'GET' && asset) {
        response.writeHead(200, {
          'Content-Type': asset.type,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        response.end(asset.bytes);
        return;
      }
      if (request.method === 'GET' && url.pathname === '/api/identity') {
        json(response, 200, { ...identity(snapshot()), instanceId });
        return;
      }
      if (request.method === 'GET' && url.pathname === '/api/state') {
        // Only this HTTP entry reports draining: internal readState and accepted writes
        // must keep working while the queue drains.
        if (stopping) {
          json(response, 503, { error: '面板正在停止，请从启动器重新打开', code: 'PANEL_STOPPING' });
          return;
        }
        json(response, 200, readState(snapshot()).state);
        return;
      }
      if (request.method !== 'POST') {
        json(response, 404, { error: '未找到该入口' });
        return;
      }
      if (request.headers.origin && request.headers.origin !== `http://${expectedHost}`) {
        json(response, 403, { error: '拒绝跨来源写入' });
        return;
      }
      if (!String(request.headers['content-type'] || '').startsWith('application/json')) {
        json(response, 415, { error: 'POST 需要 application/json' });
        return;
      }
      const body = await readBody(request);
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('请求 JSON 必须是对象');

      if (url.pathname === '/api/stop' && managed) {
        // One stop endpoint with two explicit authorization paths. A body that carries a
        // `token` key is the CLI path: the private token must match as before, and a bad
        // one is never downgraded to the page path. Without it, a same-origin panel page
        // may stop the instance it is bound to: the browser-set Origin must equal this
        // exact verified listener, and the body must name this very instance.
        if (Object.hasOwn(body, 'token')) {
          if (body.instanceId !== instanceId || typeof body.token !== 'string'
            || !timingSafeEqual(Buffer.from(digest(body.token)), Buffer.from(digest(managed.token)))) {
            json(response, 403, { error: '拒绝未授权的面板停止请求' });
            return;
          }
        } else {
          if (request.headers.origin !== `http://${expectedHost}`) {
            json(response, 403, { error: '拒绝未授权的面板停止请求' });
            return;
          }
          try {
            checkInstance(body);
          } catch (error) {
            json(response, error.status, { error: error.message, code: error.code });
            return;
          }
          if (stopping) {
            json(response, 503, { error: '面板正在停止，请从启动器重新打开', code: 'PANEL_STOPPING' });
            return;
          }
        }
        json(response, 200, { ok: true });
        shutdown();
        return;
      }
      const edit = /^\/api\/edit\/(order|level|model|preset|migrate|sync)$/.exec(url.pathname);
      if (edit) {
        json(response, 200, await enqueue(edit[1], body));
        return;
      }
      json(response, 404, { error: '未找到该入口' });
    } catch (error) {
      const localFailure = request.method === 'GET'
        || ['CONFIG_READ', 'INVALID_JSON', 'INVALID_MODEL_CATALOG', 'CONFIG_SECRET', 'INVALID_AGENT_MANIFEST', 'SYNC_INCOMPLETE'].includes(error.code)
        || /^E[A-Z0-9]+$/.test(error.code || '');
      if (error.status) json(response, error.status, { error: error.message, code: error.code });
      else if (error.code === 'TARGET_LOCK_TIMEOUT') json(response, 409, { error: error.message, code: error.code });
      else json(response, localFailure ? 500 : 400, { error: error.message });
    }
  });
  server.stopPanel = shutdown;
  return server;
}

export const DEFAULT_PANEL_PORT = 8787;

export async function startPanel({ port = DEFAULT_PANEL_PORT, ...options } = {}) {
  if (!/^\d+$/.test(String(port)) || Number(port) > 65535) throw new Error('端口无效');
  const server = createPanelServer(options);
  await new Promise((resolve, reject) => {
    const onStartupError = (error) => reject(error);
    server.once('error', onStartupError);
    server.listen(Number(port), '127.0.0.1', () => {
      server.off('error', onStartupError);
      resolve();
    });
  });
  server.on('error', (error) => {
    console.error(`面板运行错误：${error.message}`);
    process.exitCode = 1;
  });
  return server;
}
