import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, readDefaultConfig, updateUserConfig, userConfigPath } from './config.mjs';
import { inventory } from './router.mjs';
import { assertRole, AUTO_LEVEL, resolveRouteLevel } from './roles.mjs';
import { capabilityMessage, capabilitySource, inspectCapabilities, isLevelToken } from './capabilities.mjs';
import { defaultAgentsDir, syncAgents } from './agents.mjs';
import { panelTargets, withTargetLocks } from './panel-runtime.mjs';

const PLUGIN_ROOT = fileURLToPath(new URL('../', import.meta.url));
const PANEL_HTML = path.join(PLUGIN_ROOT, 'panel', 'index.html');
const PANEL_CLIENT = path.join(PLUGIN_ROOT, 'panel', 'panel-client.mjs');
const PANEL_ICON = path.join(PLUGIN_ROOT, 'panel', 'icon.png');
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
  // The page, its client module and the icon are captured together as fixed bytes:
  // the build identity covers all of them, so an already running process keeps
  // serving its own snapshot and never mixes old HTML with new JS or a new icon.
  const html = fs.readFileSync(PANEL_HTML);
  const clientBytes = fs.readFileSync(PANEL_CLIENT);
  const iconBytes = fs.readFileSync(PANEL_ICON);
  const defaults = readDefaultConfig();
  const build = digest(JSON.stringify([panelBuild.hashes, digest(html), digest(clientBytes), digest(iconBytes), defaults]));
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
  panelState(configOptions, initial.capabilities);
  return { html, clientBytes, iconBytes, configOptions, agentsDir: target, snapshot, identity, targets, initial, launchIdentity: identity(initial) };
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

function panelState(configOptions, capabilities) {
  const { config, sources } = loadConfig({ ...configOptions, capabilities, allowLevelConflicts: true });
  return {
    configPath: sources.userPath,
    slots: Object.entries(config.slots).map(([id, slot]) => ({ id, ...slot, levels: capabilities[slot.model]?.levels ?? null })),
    roles: inventory(config, capabilities, { allowLevelConflicts: true }).map(({ role, title, description, routes }) => {
      const settings = config.roles[role] ?? {};
      const slotLevels = settings.slotLevels ?? {};
      const inactiveLevelConflicts = [];
      for (const slot of Object.keys(slotLevels)) {
        if (settings.slots?.includes(slot)) continue;
        const { levelStatus, requestedLevel } = resolveRouteLevel(role, settings, slot, config.slots[slot].model,
          capabilities, { allowLevelConflicts: true });
        if (levelStatus === 'conflict') inactiveLevelConflicts.push({ slot, requestedLevel });
      }
      return {
        role, title, description, slotLevels, inactiveLevelConflicts,
        routes: routes.map(({ slot, agent, model, label, multimodal, level, requestedLevel, levels, levelStatus }) => ({
          slot, agent, model, label, multimodal, level, requestedLevel, levels, levelStatus,
        })),
      };
    }),
  };
}

function panelError(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

export function createPanelServer({ expectedIdentity, managed, ...options } = {}) {
  const { html, clientBytes, iconBytes, configOptions, agentsDir, snapshot, identity, targets, launchIdentity } = capturePanel(options);
  if (expectedIdentity && !samePanelIdentity(launchIdentity, expectedIdentity)) {
    throw new Error('面板启动期间构建或本机配置作用域已变更，请重试');
  }
  // The page always opens: an unavailable capability source is a visible read-only
  // state (served in /api/state and enforced on every write), never a refusal to
  // start. `initial` is captured at bind time only to freeze the launch identity.
  const instanceId = managed?.instanceId ?? randomUUID();
  const readState = ({ capabilities, ...capability }) => {
    const state = panelState(configOptions, capabilities);
    return { ...state, instanceId,
      revision: digest(JSON.stringify([instanceId, capability.revision, state])),
      capability: { ...capability, message: capability.status === 'ready' ? null : capabilityMessage(capability) },
    };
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
  const enqueue = (body, operation) => {
    checkInstance(body);
    if (stopping) throw panelError(503, 'PANEL_STOPPING', '面板正在停止，请从启动器重新打开');
    const result = writes.then(() => withTargetLocks(targets, () => {
      const current = snapshot();
      if (current.status !== 'ready') throw panelError(503, 'CAPABILITY_UNAVAILABLE', capabilityMessage(current));
      if (body.revision !== readState(current).revision) throw panelError(409, 'PANEL_REVISION_CHANGED', '配置或模型档位已变更，请刷新后重试');
      return operation(current);
    }));
    writes = result.catch(() => {});
    return result;
  };

  const updateRole = (body, role, edit) => enqueue(body, (current) => {
    const { capabilities } = current;
    const config = loadConfig({ ...configOptions, capabilities, allowLevelConflicts: true }).config;
    const result = updateUserConfig({
      configPath: configOptions.configPath, defaults: configOptions.defaults, capabilities, allowExistingLevelConflicts: true,
      mutate(layer) {
        layer.roles ??= {};
        edit(layer.roles[role] ??= {}, config, capabilities);
      },
    });
    return { ok: true, roles: result.roles[role], state: readState(current) };
  });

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
      const rawPath = request.url.split('?')[0];
      if (request.method === 'GET' && rawPath === '/panel-client.mjs') {
        response.writeHead(200, {
          'Content-Type': 'text/javascript; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        response.end(clientBytes);
        return;
      }
      if (request.method === 'GET' && rawPath === '/icon.png') {
        response.writeHead(200, {
          'Content-Type': 'image/png',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        response.end(iconBytes);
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
        json(response, 200, readState(snapshot()));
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
      if (url.pathname === '/api/edit/order') {
        const role = assertRole(body.role);
        if (!Array.isArray(body.slots)) throw new Error('slots 必须是数组');
        const result = await updateRole(body, role, (settings, config) => {
          if (isLevelToken(settings.level)) {
            const existing = config.roles[role]?.slots ?? [];
            for (const slot of body.slots) {
              if (typeof slot !== 'string' || existing.includes(slot) || Object.hasOwn(settings.slotLevels ?? {}, slot)) continue;
              // In legacy files AUTO_LEVEL marks an unselected route, bypassing the old role-wide value.
              (settings.slotLevels ??= {})[slot] = AUTO_LEVEL;
            }
          }
          settings.slots = body.slots;
        });
        json(response, 200, result);
        return;
      }
      if (url.pathname === '/api/edit/level') {
        const role = assertRole(body.role);
        const { slot, level } = body;
        if (typeof slot !== 'string' || !slot) throw new Error('必须指定路由槽位');
        if (level !== null && !isLevelToken(level)) throw new Error('无效思考档位');
        const { state } = await updateRole(body, role, (settings, config, capabilities) => {
          const effective = config.roles[role];
          if (level === null) {
            const model = config.slots[slot]?.model;
            if (!model || !effective || resolveRouteLevel(role, effective, slot, model, capabilities,
              { allowLevelConflicts: true }).levelStatus !== 'conflict') throw new Error('只能清除已失效的路由档位');
            // Also masks an invalid legacy role-wide value instead of inheriting it again.
            (settings.slotLevels ??= {})[slot] = AUTO_LEVEL;
            return;
          }
          if (!effective?.slots.includes(slot)) throw new Error(`岗位 ${role} 没有该槽位路由`);
          const model = config.slots[slot].model;
          const levels = capabilities[model]?.levels;
          if (!levels) throw new Error(`岗位 ${role} 槽位 ${slot}（${model}）的思考档位未知，无法保存`);
          if (!levels.includes(level)) {
            throw new Error(`岗位 ${role} 槽位 ${slot}（${model}）不支持档位 ${level}；可选：${levels.join(', ') || '无'}`);
          }
          (settings.slotLevels ??= {})[slot] = level;
        });
        json(response, 200, { ok: true, state });
        return;
      }
      if (url.pathname === '/api/edit/sync') {
        const result = await enqueue(body, ({ capabilities }) => {
          const { config } = loadConfig({ ...configOptions, capabilities });
          return syncAgents({ config, agentsDir, capabilities });
        });
        json(response, 200, { ok: true, result });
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
