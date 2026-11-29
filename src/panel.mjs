import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, updateUserConfig } from './config.mjs';
import { inventory } from './router.mjs';
import { assertRole, AUTO_LEVEL, isRequestedLevel } from './roles.mjs';
import { loadCapabilities } from './capabilities.mjs';
import { defaultAgentsDir, syncAgents } from './agents.mjs';

const PANEL_HTML = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'panel', 'index.html');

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

function panelState(configPath, capabilities) {
  const { config, sources } = loadConfig({ configPath, includeProject: false, capabilities });
  return {
    configPath: sources.userPath,
    slots: Object.entries(config.slots).map(([id, slot]) => ({ id, ...slot, levels: capabilities[slot.model]?.levels ?? null })),
    roles: inventory(config, capabilities).map(({ role, title, description, routes }) => ({
      role, title, description,
      level: config.roles[role]?.level ?? AUTO_LEVEL,
      slotLevels: config.roles[role]?.slotLevels ?? {},
      routes: routes.map(({ slot, agent, model, label, multimodal, level, requestedLevel, levels, levelStatus }) => ({
        slot, agent, model, label, multimodal, level, requestedLevel, levels, levelStatus,
      })),
    })),
  };
}

export function createPanelServer({ configPath, agentsDir = defaultAgentsDir(), capabilities: injected } = {}) {
  const getCapabilities = () => injected ?? loadCapabilities();
  let writes = Promise.resolve();
  const enqueue = (operation) => {
    const result = writes.then(operation);
    writes = result.catch(() => {});
    return result;
  };

  const updateRole = (role, edit) => enqueue(() => {
    const capabilities = getCapabilities();
    const result = updateUserConfig({
      configPath, capabilities,
      mutate(config) {
        config.roles ??= {};
        // updateUserConfig supplies the normalized user layer, never the project layer.
        edit(config.roles[role] ??= {}, capabilities);
      },
    });
    return { ok: true, roles: result.roles[role], state: panelState(configPath, capabilities) };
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
        response.end(fs.readFileSync(PANEL_HTML));
        return;
      }
      if (request.method === 'GET' && url.pathname === '/api/state') {
        json(response, 200, panelState(configPath, getCapabilities()));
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
        const result = await updateRole(role, (settings) => {
          settings.slots = body.slots;
        });
        json(response, 200, result);
        return;
      }
      if (url.pathname === '/api/level') {
        const role = assertRole(body.role);
        const { slot, level } = body;
        const inherit = slot !== undefined && level === null;
        if (!inherit && !isRequestedLevel(level)) throw new Error('无效思考档位');
        const { state } = await updateRole(role, (settings, capabilities) => {
          if (slot === undefined) {
            settings.level = level;
            return;
          }
          // Sparse settings can inherit their route order. Validate it without persisting it.
          const slots = settings.slots ?? loadConfig({ configPath, includeProject: false, capabilities }).config.roles[role]?.slots;
          if (typeof slot !== 'string' || !slots?.includes(slot)) throw new Error(`岗位 ${role} 没有该槽位路由`);
          if (inherit) {
            delete settings.slotLevels?.[slot];
            if (!Object.keys(settings.slotLevels ?? {}).length) delete settings.slotLevels;
          } else {
            (settings.slotLevels ??= {})[slot] = level;
          }
        });
        json(response, 200, { ok: true, state });
        return;
      }
      if (url.pathname === '/api/sync') {
        const result = await enqueue(() => {
          const capabilities = getCapabilities();
          const { config } = loadConfig({ configPath, includeProject: false, capabilities });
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

export async function startPanel({ port = 8787, configPath, agentsDir, capabilities } = {}) {
  if (!Number.isInteger(Number(port)) || Number(port) < 0 || Number(port) > 65535) throw new Error('端口无效');
  const server = createPanelServer({ configPath, agentsDir, capabilities });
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
