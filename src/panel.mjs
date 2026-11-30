import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, readDefaultConfig, updateUserConfig, userConfigPath } from './config.mjs';
import { inventory } from './router.mjs';
import { assertRole, AUTO_LEVEL } from './roles.mjs';
import { isLevelToken, loadCapabilities } from './capabilities.mjs';
import { defaultAgentsDir, syncAgents } from './agents.mjs';

const PLUGIN_ROOT = fileURLToPath(new URL('../', import.meta.url));
const PANEL_HTML = path.join(PLUGIN_ROOT, 'panel', 'index.html');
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

function capabilitySources(injected, home) {
  if (injected !== undefined) return ['injected'];
  const env = process.env;
  if (env.TROUPE_MODEL_CATALOG !== undefined) return ['catalog', path.resolve(env.TROUPE_MODEL_CATALOG)];
  return ['host', env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE ? path.resolve(env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE) : null,
    path.resolve(env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE
      || path.join(env.ZCODE_DATA_BASE_DIR || home, '.zcode', 'v2', 'provider_config.json'))];
}

function capturePanel({ configPath, agentsDir = defaultAgentsDir(), capabilities: injected } = {}) {
  const html = fs.readFileSync(PANEL_HTML);
  const defaults = readDefaultConfig();
  const build = digest(JSON.stringify([panelBuild.hashes, digest(html), defaults]));
  const home = os.homedir();
  const configOptions = { configPath: path.resolve(userConfigPath(configPath)), includeProject: false, defaults };
  const target = path.resolve(agentsDir);
  const profile = digest(JSON.stringify([configOptions.configPath, target, home, capabilitySources(injected, home)]));
  const getCapabilities = () => injected ?? loadCapabilities();
  const identity = (capabilities) => ({
    version: panelBuild.version,
    build,
    profile,
    scope: digest(JSON.stringify([profile, Object.keys(capabilities).sort().map((model) => [model, capabilities[model].levels])])),
  });
  const capabilities = getCapabilities();
  // Validate the current config before even considering a different port.
  panelState(configOptions, capabilities);
  return { html, configOptions, agentsDir: target, getCapabilities, identity, launchIdentity: identity(capabilities) };
}

export function panelLaunchIdentity() {
  return capturePanel().launchIdentity;
}

export function samePanelIdentity(left, right) {
  return left?.version === right.version && left.build === right.build && left.scope === right.scope;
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
  const { config, sources } = loadConfig({ ...configOptions, capabilities });
  return {
    configPath: sources.userPath,
    slots: Object.entries(config.slots).map(([id, slot]) => ({ id, ...slot, levels: capabilities[slot.model]?.levels ?? null })),
    roles: inventory(config, capabilities).map(({ role, title, description, routes }) => ({
      role, title, description,
      slotLevels: config.roles[role]?.slotLevels ?? {},
      routes: routes.map(({ slot, agent, model, label, multimodal, level, requestedLevel, levels, levelStatus }) => ({
        slot, agent, model, label, multimodal, level, requestedLevel, levels, levelStatus,
      })),
    })),
  };
}

export function createPanelServer({ expectedIdentity, ...options } = {}) {
  const { html, configOptions, agentsDir, getCapabilities, identity, launchIdentity } = capturePanel(options);
  if (expectedIdentity && !samePanelIdentity(launchIdentity, expectedIdentity)) {
    throw new Error('面板启动期间构建或本机配置作用域已变更，请重试');
  }
  let writes = Promise.resolve();
  const enqueue = (operation) => {
    const result = writes.then(operation);
    writes = result.catch(() => {});
    return result;
  };

  const updateRole = (role, edit) => enqueue(() => {
    const capabilities = getCapabilities();
    const result = updateUserConfig({
      configPath: configOptions.configPath, defaults: configOptions.defaults, capabilities,
      mutate(config) {
        config.roles ??= {};
        // updateUserConfig supplies the normalized user layer, never the project layer.
        edit(config.roles[role] ??= {}, capabilities);
      },
    });
    return { ok: true, roles: result.roles[role], state: panelState(configOptions, capabilities) };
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
      if (request.method === 'GET' && url.pathname === '/api/identity') {
        json(response, 200, identity(getCapabilities()));
        return;
      }
      if (request.method === 'GET' && url.pathname === '/api/state') {
        json(response, 200, panelState(configOptions, getCapabilities()));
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

      if (url.pathname === '/api/order') {
        const role = assertRole(body.role);
        if (!Array.isArray(body.slots)) throw new Error('slots 必须是数组');
        const result = await updateRole(role, (settings, capabilities) => {
          if (isLevelToken(settings.level)) {
            const existing = settings.slots ?? loadConfig({ ...configOptions, capabilities }).config.roles[role]?.slots ?? [];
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
      if (url.pathname === '/api/level') {
        const role = assertRole(body.role);
        const { slot, level } = body;
        if (typeof slot !== 'string' || !slot) throw new Error('必须指定路由槽位');
        if (!isLevelToken(level)) throw new Error('无效思考档位');
        const { state } = await updateRole(role, (settings, capabilities) => {
          // Validate inherited route order without persisting it in the user layer.
          const slots = settings.slots ?? loadConfig({ ...configOptions, capabilities }).config.roles[role]?.slots;
          if (!slots?.includes(slot)) throw new Error(`岗位 ${role} 没有该槽位路由`);
          (settings.slotLevels ??= {})[slot] = level;
        });
        json(response, 200, { ok: true, state });
        return;
      }
      if (url.pathname === '/api/sync') {
        const result = await enqueue(() => {
          const capabilities = getCapabilities();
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
      json(response, localFailure ? 500 : 400, { error: error.message });
    }
  });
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
