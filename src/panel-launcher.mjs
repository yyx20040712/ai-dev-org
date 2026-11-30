import { fork, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_PANEL_PORT, panelLaunchIdentity, samePanelIdentity, startPanel } from './panel.mjs';

const modulePath = fileURLToPath(import.meta.url);
const env = process.env;
const isWindows = process.platform === 'win32';

function parseArgs(args) {
  const positionalPort = /^\d+$/.test(args[0] ?? '') ? args.shift() : undefined;
  const port = positionalPort ?? (env.TROUPE_PANEL_PORT || DEFAULT_PANEL_PORT);
  let design = env.TROUPE_PANEL_DESIGN || 'editorial';
  let noBrowser = env.DT_PANEL_NOBROWSER === '1';
  let designSpecified = false;
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '--no-browser') noBrowser = true;
    else if (args[index] === '--design' && !designSpecified && args[index + 1] && !args[index + 1].startsWith('-')) {
      design = args[++index];
      designSpecified = true;
    } else throw new Error('用法：start [端口] [--design editorial|instrument|blueprint] [--no-browser]');
  }
  if (!['editorial', 'instrument', 'blueprint'].includes(design)) {
    throw new Error(`DevTroupe 面板风格无效：${design}（可选 editorial、instrument、blueprint）`);
  }
  if (!/^\d+$/.test(String(port)) || Number(port) > 65535) throw new Error('端口无效');
  return { port: Number(port), design, noBrowser };
}

function executable(command) {
  const names = isWindows && !path.extname(command) ? [command, `${command}.exe`, `${command}.com`] : [command];
  const directories = /[\\/]/.test(command) ? [''] : (env.PATH || '').split(path.delimiter);
  for (const directory of directories) {
    for (const name of names) {
      const file = directory ? path.resolve(directory, name) : path.resolve(name);
      try {
        fs.accessSync(file, fs.constants.X_OK);
        if (fs.statSync(file).isFile()) return file;
      } catch { /* try the next executable */ }
    }
  }
  return null;
}

function getOpener() {
  const configured = env.TROUPE_OPEN;
  if (isWindows && configured && /\.(?:cmd|bat)$/i.test(configured)) {
    throw new Error('Windows 的 TROUPE_OPEN 必须指向可执行文件，不能使用批处理脚本');
  }
  const commands = configured ? [configured] : isWindows ? ['rundll32.exe'] : ['xdg-open', 'open'];
  for (const command of commands) {
    const file = executable(command);
    if (file) return { file, args: isWindows && !configured ? ['url.dll,FileProtocolHandler'] : [] };
  }
  throw new Error(`DevTroupe 面板启动器找不到浏览器打开器：${commands.join(' 或 ')}`);
}

const baseUrl = (port) => `http://127.0.0.1:${port}`;

function getJson(port, route) {
  return new Promise((resolve) => {
    // Direct loopback requests only: no proxies, redirects or other ports.
    const request = http.get(`${baseUrl(port)}${route}`, { agent: false, signal: AbortSignal.timeout(1000) }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => {
        body += chunk;
        if (body.length > 2 * 1024 * 1024) request.destroy(new Error('面板应答过大'));
      });
      response.on('end', () => {
        let data;
        try { data = JSON.parse(body); } catch { /* not a panel response */ }
        resolve({ status: response.statusCode, data });
      });
      response.on('error', () => resolve(null));
    });
    request.on('error', () => resolve(null));
  });
}

async function canReuse(port, expected) {
  if (!port) return false;
  const identity = await getJson(port, '/api/identity');
  if (identity?.status !== 200 || !samePanelIdentity(identity.data, expected)) return false;
  const state = await getJson(port, '/api/state');
  if (state?.status === 500 && typeof state.data?.error === 'string') {
    throw new Error(`面板状态读取失败：${state.data.error}`);
  }
  return state?.status === 200 && typeof state.data?.configPath === 'string'
    && Array.isArray(state.data.slots) && Array.isArray(state.data.roles);
}

function candidateFile(port, scope) {
  const cache = (isWindows ? env.LOCALAPPDATA : env.XDG_CACHE_HOME) || path.join(os.homedir(), '.cache');
  return path.join(cache, 'dev-troupe', 'panel', `${port}-${scope}.port`);
}

function readCandidate(file) {
  try {
    const value = fs.readFileSync(file, 'utf8').trim();
    const port = /^\d{1,5}$/.test(value) ? Number(value) : 0;
    return port > 0 && port <= 65535 ? port : null;
  } catch { return null; }
}

function rememberCandidate(file, port) {
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(temporary, `${port}\n`, { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, file);
  } catch (error) {
    console.error(`DevTroupe 无法记录面板地址供下次复用：${error.message}`);
  } finally {
    try { fs.rmSync(temporary, { force: true }); } catch { /* cache cleanup is best effort */ }
  }
}

function startBackground(port, expected, log) {
  return new Promise((resolve, reject) => {
    const output = fs.openSync(log, 'a', 0o600);
    let child;
    try {
      child = fork(modulePath, ['--serve', String(port), JSON.stringify(expected)], {
        detached: true, windowsHide: true, execArgv: [], stdio: ['ignore', output, output, 'ipc'],
      });
    } finally { fs.closeSync(output); }
    const timer = setTimeout(() => {
      reject(new Error(`面板启动超时，请检查日志：${log}`));
      child.kill(); // This is only the child spawned by this invocation.
    }, 10000);
    child.once('message', ({ actualPort, message, code }) => {
      clearTimeout(timer);
      if (actualPort) resolve(actualPort);
      else reject(Object.assign(new Error(message), { code }));
      child.unref();
    });
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('exit', () => {
      clearTimeout(timer);
      reject(new Error(`面板启动进程提前退出，请检查日志：${log}`));
    });
  });
}

async function startReady(port, expected, log) {
  const actual = await startBackground(port, expected, log);
  if (!await canReuse(actual, expected)) throw new Error(`面板未通过就绪检查：${baseUrl(actual)}；请检查日志：${log}`);
  return actual;
}

async function launch(port, expected, log) {
  const file = candidateFile(port, expected.profile);
  async function existing() {
    if (await canReuse(port, expected)) return port;
    const candidate = readCandidate(file);
    if (candidate !== port && await canReuse(candidate, expected)) return candidate;
    return null;
  }
  const found = await existing();
  if (found) return { port: found, reused: true };
  if (port) {
    try {
      return { port: await startReady(port, expected, log), reused: false };
    } catch (error) {
      if (error.code !== 'EADDRINUSE') throw error;
      // A concurrent launcher may have won the requested port after our probe.
      const concurrent = await existing();
      if (concurrent) return { port: concurrent, reused: true };
    }
  }
  const actual = await startReady(0, expected, log);
  rememberCandidate(file, actual);
  return { port: actual, reused: false };
}

async function serve(port, expected) {
  if (!process.send) throw new Error('不支持直接使用内部面板服务参数');
  let server;
  let result;
  try {
    server = await startPanel({ port, expectedIdentity: JSON.parse(expected) });
    result = { actualPort: server.address().port };
    console.log(`DevTroupe 面板已启动：${baseUrl(result.actualPort)}`);
  } catch (error) {
    if (error.code !== 'EADDRINUSE') console.error(error.message);
    process.exitCode = 1;
    result = { message: error.message, code: error.code };
  }
  process.send(result, (error) => {
    if (error) server?.close();
    if (process.connected) process.disconnect();
  });
}

async function main(args) {
  if (args[0] === '--serve') return serve(args[1], args[2]);
  const { port, design, noBrowser } = parseArgs(args);
  const opener = noBrowser ? null : getOpener();
  const expected = panelLaunchIdentity();
  const log = path.resolve(env.TROUPE_PANEL_LOG || path.join(os.tmpdir(), 'dev-troupe-panel.log'));
  const result = await launch(port, expected, log);
  const url = `${baseUrl(result.port)}${design === 'editorial' ? '' : `/?design=${design}`}`;
  console.log(`DevTroupe 面板${result.reused ? '已复用' : '已启动'}：${url}`);
  if (opener) {
    const opened = spawnSync(opener.file, [...opener.args, url], { stdio: 'ignore', windowsHide: true });
    if (opened.status !== 0) throw new Error(`DevTroupe 面板已运行，但无法打开浏览器：${url}`);
  }
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
