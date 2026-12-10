import { fork, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { capabilityMessage, capabilitySource, inspectCapabilities, writeCatalogSnapshot } from './capabilities.mjs';
import { userConfigPath } from './config.mjs';
import { defaultAgentsDir } from './agents.mjs';
import { DEFAULT_PANEL_PORT, panelLaunchIdentity, samePanelIdentity, startPanel } from './panel.mjs';
import {
  baseUrl, canonicalPath, getJson, lockPath, legacyCandidatePorts, panelTargets, postJson, probePort,
  readInstanceRecords, removeInstanceRecord, runtimeRoot, withLock, writeInstanceRecord,
} from './panel-runtime.mjs';

const modulePath = fileURLToPath(import.meta.url);
const isWindows = process.platform === 'win32';
const TARGET_LABEL = { config: '份配置文件', agents: '个代理目录', 'config+agents': '份配置文件和代理目录' };
// Every start and stop of one user's panels runs under this lock, so concurrent
// launchers (port 0 included) decide on the same picture. A launch is bounded well
// below the stale age; a waiter gives up only once a dead launcher's lock could be taken over.
const LAUNCH_LOCK = { timeoutMs: 90_000, staleMs: 60_000 };
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function parseArgs(args, env) {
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

function executable(command, env) {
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

function getOpener(env) {
  const configured = env.TROUPE_OPEN;
  if (isWindows && configured && /\.(?:cmd|bat)$/i.test(configured)) {
    throw new Error('Windows 的 TROUPE_OPEN 必须指向可执行文件，不能使用批处理脚本');
  }
  const commands = configured ? [configured] : isWindows ? ['rundll32.exe'] : ['xdg-open', 'open'];
  for (const command of commands) {
    const file = executable(command, env);
    if (file) return { file, args: isWindows && !configured ? ['url.dll,FileProtocolHandler'] : [] };
  }
  throw new Error(`DevTroupe 面板启动器找不到浏览器打开器：${commands.join(' 或 ')}`);
}

function preferredPort(env) {
  const raw = env.TROUPE_PANEL_PORT || DEFAULT_PANEL_PORT;
  return /^\d+$/.test(String(raw)) && Number(raw) <= 65535 ? Number(raw) : 0;
}

// What this invocation would write: the paths the service resolves and their keys.
function localTargets({ configPath, agentsDir } = {}) {
  const resolved = { configPath: path.resolve(userConfigPath(configPath)), agentsDir: path.resolve(agentsDir ?? defaultAgentsDir()) };
  return { ...resolved, targets: panelTargets(resolved), config: canonicalPath(resolved.configPath) };
}

// Records are trusted only when the service at the recorded port answers with the
// recorded instance id. A record whose port was released or taken over by another
// listener is removed; a listener that gives no answer is left alone, like any other.
// The default port is always probed: a 7.3.3 panel that bound it left neither a
// record nor a `.port` candidate behind.
async function survey({ preferred }) {
  const records = readInstanceRecords();
  const ports = new Set([DEFAULT_PANEL_PORT, ...records.map((record) => record.port)]);
  if (preferred) ports.add(preferred);
  for (const port of legacyCandidatePorts()) ports.add(port);
  const probed = new Map((await Promise.all([...ports].map(probePort))).map((probe) => [probe.port, probe]));
  const panels = [...probed.values()].filter((probe) => probe.panel);
  const live = [];
  const unverified = [];
  for (const record of records) {
    const panel = panels.find((item) => item.port === record.port);
    if (panel?.identity.instanceId === record.instanceId) live.push({ record, panel });
    else if (probed.get(record.port).refused || probed.get(record.port).occupied) removeInstanceRecord(record.instanceId);
    // Something listens there but does not say whether it is this instance: keep the record.
    else unverified.push({ record });
  }
  return { live, panels, unverified };
}

function sharedTarget(panel, local) {
  if (!panel.legacy) {
    const config = panel.identity.configKey === local.targets.config;
    const agents = panel.identity.agentsKey === local.targets.agents;
    return config && agents ? 'config+agents' : config ? 'config' : agents ? 'agents' : null;
  }
  // A legacy panel doesn't report its agents directory and doesn't share our
  // write lock. Never assume its directory is disjoint from this one.
  return typeof panel.state?.configPath === 'string' && canonicalPath(panel.state.configPath) === local.config ? 'config' : 'agents';
}

const stateReady = (panel) => panel.stateStatus === 200 && typeof panel.state?.configPath === 'string'
  && Array.isArray(panel.state.slots) && Array.isArray(panel.state.roles);
const healthy = (panel) => stateReady(panel) && panel.identity.sourceStatus === 'ready';

// Why a panel that already shares a target cannot be opened instead of starting one.
function reuseBlocker(panel, { expected, targets }) {
  if (panel.legacy) return '它是旧版面板，不报告自己写入的目标';
  if (!stateReady(panel)) return '它的状态读取失败';
  if (panel.identity.sourceStatus !== 'ready') return `它的模型档位来源不可用（${panel.identity.sourceReason ?? '原因未知'}）`;
  if (panel.identity.version !== expected.version || panel.identity.build !== expected.build) return '它的构建与当前不同';
  if (panel.identity.configKey !== targets.config || panel.identity.agentsKey !== targets.agents) return '它写入的配置或代理目录与当前不完全相同';
  return null;
}

// With a usable source an instance of the same identity is opened. Without one, a
// launcher may only open a healthy instance of the same build that edits exactly
// this config file and this agents directory.
function reusable(panel, { expected, ready, targets }) {
  return ready ? healthy(panel) && samePanelIdentity(panel.identity, expected) : reuseBlocker(panel, { expected, targets }) === null;
}

const sharingPanels = (panels, local) => panels
  .map((panel) => ({ panel, shared: sharedTarget(panel, local) })).filter(({ shared }) => shared);

// One classification for the initial scan and for the re-scan after EADDRINUSE:
// find the instance that may be reopened, or name the panels that block the targets.
async function surveyLaunchTargets({ preferred, local, context }) {
  const { live, panels, unverified } = await survey({ preferred });
  const sharing = sharingPanels(panels, local);
  return { live, panels, unverified, sharing, found: sharing.find(({ panel }) => reusable(panel, context)) };
}

// One writer per target: a panel already using the config file or the agents
// directory is never joined by a second one on another port.
function conflictError(sharing, live) {
  const registered = new Set(live.map(({ panel }) => panel.port));
  const lines = sharing.map(({ panel, shared }) => {
    const target = `同一${TARGET_LABEL[shared]}：${baseUrl(panel.port)}（版本 ${panel.identity.version}）`;
    if (registered.has(panel.port)) {
      return `已有已登记的面板实例正在使用${target}。同一配置或代理目录同时只允许一个面板写入；请先运行 troupe panel stop 停止它，再重新启动。`;
    }
    return `已有${panel.legacy ? '旧版面板' : '未登记的面板'}正在使用${target}。同一配置或代理目录同时只允许一个面板写入；`
      + '本版不会与其并行运行，也不会停止不在实例记录中的进程，请先手动停止它，再重新启动。';
  });
  return Object.assign(new Error(`DevTroupe 面板未启动：${lines.join('\n')}`), { code: 'PANEL_TARGET_BUSY' });
}

// A registered instance that does not answer might still hold the target, so it is
// neither reused nor joined: starting is refused until it answers or its port is released.
function assertAnswering(unverified, local) {
  const silent = unverified.map(({ record }) => record)
    .filter((record) => record.configKey === local.targets.config || record.agentsKey === local.targets.agents);
  if (!silent.length) return;
  throw Object.assign(new Error(`DevTroupe 面板未启动：已登记的面板实例没有应答（${silent.map((record) => baseUrl(record.port)).join('、')}），`
    + '无法确认它是否仍在使用当前的配置或代理目录。请稍后重试，或用 troupe panel status 核对；'
    + '它只监听本机回环地址，端口释放后记录会自动清理。'), { code: 'PANEL_UNANSWERED' });
}

function sourceUnavailable(inspection, skipped = []) {
  return Object.assign(new Error([
    'DevTroupe 面板未启动：没有可用的模型能力来源，本版不启动缺少档位的编辑器。',
    capabilityMessage(inspection),
    ...skipped,
    '请从 ZCode 中启动面板，或用 TROUPE_MODEL_CATALOG 指定脱敏的模型目录后重试。',
  ].join('\n')), { code: 'CAPABILITY_UNAVAILABLE' });
}

// A ZCode session just saw a healthy host source: persist the sanitized level map in
// the shape a desktop launcher can feed back via TROUPE_MODEL_CATALOG. Best effort —
// a failed write only means the next desktop cold start keeps its current guidance.
function persistCatalogSnapshot(inspection) {
  try { writeCatalogSnapshot(inspection, path.join(runtimeRoot(), 'model-catalog.json')); }
  catch { /* derived data only; this launch stays valid without it */ }
}

function startBackground(port, options, log) {
  return new Promise((resolve, reject) => {
    const output = fs.openSync(log, 'a', 0o600);
    let child;
    try {
      child = fork(modulePath, ['--serve', String(port)], {
        detached: true, windowsHide: true, execArgv: [], stdio: ['ignore', output, output, 'ipc'],
      });
    } finally { fs.closeSync(output); }
    const timer = setTimeout(() => {
      reject(new Error(`面板启动超时，请检查日志：${log}`));
      child.kill(); // This is only the child spawned by this invocation.
    }, 10000);
    const settle = (action) => {
      clearTimeout(timer);
      action();
    };
    // The service waits for these before it binds a port, so the stop credential is
    // never on a command line and a reported instance is already a registered one.
    child.send(options, (error) => { if (error) settle(() => reject(error)); });
    child.once('message', ({ actualPort, message, code }) => {
      settle(() => {
        if (actualPort) resolve(actualPort);
        else reject(Object.assign(new Error(message), { code }));
      });
      child.unref();
    });
    child.once('error', (error) => settle(() => reject(error)));
    child.once('exit', () => settle(() => reject(new Error(`面板启动进程提前退出，请检查日志：${log}`))));
  });
}

async function startReady(port, options, expected, log) {
  const actual = await startBackground(port, options, log);
  const probe = await probePort(actual);
  if (probe.panel && samePanelIdentity(probe.identity, expected) && stateReady(probe)) return actual;
  // Not usable for this launcher: do not leave it registered and running on its own.
  // The credential goes only to a service that says it is that very instance.
  if (probe.identity?.instanceId === options.managed.instanceId) {
    await postJson(actual, '/api/stop', { instanceId: options.managed.instanceId, token: options.managed.token });
  }
  throw new Error(`面板未通过就绪检查：${baseUrl(actual)}；请检查日志：${log}`);
}

async function startInstance({ port, source, local, context, log }) {
  const managed = { instanceId: randomBytes(16).toString('hex'), token: randomBytes(32).toString('hex') };
  const options = { expected: context.expected, source, configPath: local.configPath, agentsDir: local.agentsDir, managed };
  try {
    // The bind itself decides whether the requested port is free; no pre-probe runs
    // between the survey and this bind.
    return { port: await startReady(port, options, context.expected, log), reused: false };
  } catch (error) {
    if (error.code !== 'EADDRINUSE') throw error;
    // A panel took the requested port after the survey: classify it exactly the way
    // the initial scan would have, before falling back to another port.
    const { live, sharing, found } = await surveyLaunchTargets({ preferred: port, local, context });
    if (found) return { port: found.panel.port, reused: true };
    if (sharing.length) throw conflictError(sharing, live);
    return { port: await startReady(0, options, context.expected, log), reused: false };
  }
}

// Find the one panel allowed to write these targets, or start it. Everything between
// the look and the start happens under the per-user launch lock.
async function launch({ port, log, env = process.env }) {
  const source = capabilitySource(env);
  const inspection = inspectCapabilities(source);
  const ready = inspection.status === 'ready';
  if (ready) persistCatalogSnapshot(inspection);
  const local = localTargets();
  // Structural config errors surface here, before any port or existing panel is considered.
  const expected = panelLaunchIdentity({ source, configPath: local.configPath, agentsDir: local.agentsDir });
  const context = { expected, ready, targets: local.targets };
  return withLock(lockPath('launch'), async () => {
    const { live, sharing, unverified, found } = await surveyLaunchTargets({ preferred: port, local, context });
    if (found) return { port: found.panel.port, reused: true };
    // Without a usable source nothing is started: the only way in is a healthy instance of the same targets.
    if (!ready) {
      throw sourceUnavailable(inspection, sharing
        .filter(({ panel }) => !reusable(panel, context))
        .map(({ panel }) => `共用当前目标的后台面板 ${baseUrl(panel.port)} 没有被复用：${reuseBlocker(panel, context)}。`));
    }
    assertAnswering(unverified, local);
    if (sharing.length) throw conflictError(sharing, live);
    return startInstance({ port, source, local, context, log });
  }, LAUNCH_LOCK);
}

// Child side of the launcher: the options arrive over IPC, the instance is registered
// as soon as it is bound, and the record lives exactly as long as the service.
async function serve(port) {
  if (!process.send) throw new Error('不支持直接使用内部面板服务参数');
  const options = await new Promise((resolve, reject) => {
    const settle = (action) => {
      clearTimeout(timer);
      process.off('message', onMessage);
      process.off('disconnect', onDisconnect);
      action();
    };
    const onMessage = (message) => settle(() => resolve(message));
    const onDisconnect = () => settle(() => reject(new Error('启动器在送达启动参数前已退出')));
    const timer = setTimeout(() => settle(() => reject(new Error('启动器未送达启动参数'))), 10000);
    process.on('message', onMessage);
    process.on('disconnect', onDisconnect);
  });
  const { expected, source, configPath, agentsDir, managed } = options ?? {};
  if (typeof expected?.version !== 'string' || typeof source?.kind !== 'string' || typeof configPath !== 'string'
    || typeof agentsDir !== 'string' || !/^[a-f0-9]{32}$/.test(managed?.instanceId ?? '')
    || typeof managed.token !== 'string') {
    throw new Error('面板服务收到的启动参数无效');
  }
  const reply = (message) => {
    try {
      process.send(message, () => { if (process.connected) process.disconnect(); });
    } catch { /* the launcher is already gone */ }
  };
  const targets = panelTargets({ configPath, agentsDir });
  const record = {
    instanceId: managed.instanceId, token: managed.token, port: 0, startedAt: new Date().toISOString(),
    version: expected.version, build: expected.build, profile: expected.profile, scope: expected.scope,
    configKey: targets.config, agentsKey: targets.agents,
  };
  let server;
  const stop = () => server.stopPanel();
  try {
    server = await startPanel({ port, expectedIdentity: expected, source, configPath, agentsDir, managed });
    record.port = server.address().port;
    // Registered before the launcher is told the port: a reported instance is always a managed one.
    try {
      writeInstanceRecord(record);
    } catch (error) {
      throw Object.assign(new Error(`无法登记后台面板实例：${error.message}`), { code: 'INSTANCE_RECORD_FAILED' });
    }
  } catch (error) {
    if (error.code !== 'EADDRINUSE') console.error(error.message);
    process.exitCode = 1;
    // A service that cannot be registered would run unowned, so it does not keep running.
    if (server?.listening) stop();
    reply({ message: error.message, code: error.code });
    return;
  }
  const release = () => removeInstanceRecord(record.instanceId);
  // However the service ends (stop request, signal, normal exit), its record goes with it.
  process.once('exit', release);
  server.once('close', () => {
    release();
    setImmediate(() => process.exit(process.exitCode ?? 0));
  });
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, stop);
  console.log(`DevTroupe 面板已启动：${baseUrl(record.port)}`);
  reply({ actualPort: record.port });
}

async function main(args) {
  if (args[0] === '--serve') return serve(args[1]);
  const { port, design, noBrowser } = parseArgs(args, process.env);
  const opener = noBrowser ? null : getOpener(process.env);
  const log = path.resolve(process.env.TROUPE_PANEL_LOG || path.join(os.tmpdir(), 'dev-troupe-panel.log'));
  const result = await launch({ port, log });
  const url = `${baseUrl(result.port)}${design === 'editorial' ? '' : `/?design=${design}`}`;
  console.log(`DevTroupe 面板${result.reused ? '已复用' : '已启动'}：${url}`);
  if (opener) {
    const opened = spawnSync(opener.file, [...opener.args, url], { stdio: 'ignore', windowsHide: true });
    if (opened.status !== 0) throw new Error(`DevTroupe 面板已运行，但无法打开浏览器：${url}`);
  }
}

// Registered instances for the current targets. `same` can be opened as is, `shared`
// would be refused as a second writer, `other` writes elsewhere. An instance with the
// state `unreachable` is registered but does not answer. `foreign` are panels found on
// known ports without a record; stop credentials never appear here.
export async function panelStatus({ configPath, agentsDir } = {}) {
  const local = localTargets({ configPath, agentsDir });
  let expected = null;
  try {
    expected = panelLaunchIdentity({ source: capabilitySource(), configPath: local.configPath, agentsDir: local.agentsDir });
  } catch { /* an unusable config is reported by the instance's own state, not here */ }
  const { live, panels, unverified } = await survey({ preferred: preferredPort(process.env) });
  const registered = new Set(live.map(({ panel }) => panel.port));
  const oldestFirst = (left, right) => left.record.startedAt.localeCompare(right.record.startedAt)
    || left.record.instanceId.localeCompare(right.record.instanceId);
  const overlapping = (record) => record.configKey === local.targets.config || record.agentsKey === local.targets.agents;
  return {
    instances: [
      ...[...live].sort(oldestFirst).map(({ record, panel }) => ({
        instanceId: record.instanceId,
        port: record.port,
        url: baseUrl(record.port),
        version: record.version,
        startedAt: record.startedAt,
        sourceStatus: panel.identity.sourceStatus ?? null,
        state: stateReady(panel) ? 'ready' : 'error',
        configKey: record.configKey,
        agentsKey: record.agentsKey,
        relation: expected && samePanelIdentity(panel.identity, expected) ? 'same' : sharedTarget(panel, local) ? 'shared' : 'other',
      })),
      // Listed last: a refusal names them, so status must show what it is talking about.
      ...unverified.map(({ record }) => ({
        instanceId: record.instanceId,
        port: record.port,
        url: baseUrl(record.port),
        version: record.version,
        startedAt: record.startedAt,
        sourceStatus: null,
        state: 'unreachable',
        configKey: record.configKey,
        agentsKey: record.agentsKey,
        relation: overlapping(record) ? 'shared' : 'other',
      })),
    ],
    foreign: panels.filter((panel) => !registered.has(panel.port)).map((panel) => ({
      port: panel.port,
      url: baseUrl(panel.port),
      version: panel.identity.version,
      kind: panel.legacy ? 'legacy' : 'unmanaged',
      shared: sharedTarget(panel, local),
    })),
  };
}

// Stop registered instances of the current config file or agents directory, or the
// given instance. Only the recorded credential sent to the recorded port is ever
// used; nothing is stopped by a guessed port or process id.
export async function panelStop({ configPath, agentsDir, instanceId } = {}) {
  const local = localTargets({ configPath, agentsDir });
  return withLock(lockPath('launch'), async () => {
    const { live, panels } = await survey({ preferred: preferredPort(process.env) });
    const selected = live.filter(({ record, panel }) => instanceId !== undefined
      ? record.instanceId === instanceId
      : sharedTarget(panel, local) || record.configKey === local.targets.config || record.agentsKey === local.targets.agents);
    if (instanceId === undefined && selected.length > 1) {
      throw new Error(`有 ${selected.length} 个已登记面板实例共用当前的配置或代理目录，请用 --instance 指定要停止的实例：`
        + selected.map(({ record }) => record.instanceId).join('、'));
    }
    const stopped = [];
    for (const { record, panel } of selected) {
      const reply = await postJson(record.port, '/api/stop', { instanceId: record.instanceId, token: record.token });
      if (reply?.status !== 200) {
        throw Object.assign(new Error(`已登记面板 ${baseUrl(panel.port)} 拒绝停止（HTTP ${reply?.status ?? '无应答'}）。`
          + '本版不会按端口或进程号猜测停止，请用 troupe panel status 核对。'), { code: 'PANEL_STOP_REFUSED' });
      }
      const deadline = Date.now() + 10000;
      // Silence and HTTP failures are not proof of exit while writes are draining.
      for (;;) {
        const identity = await getJson(record.port, '/api/identity');
        if (identity.refused || (identity.status === 200 && typeof identity.data?.instanceId === 'string'
          && identity.data.instanceId !== record.instanceId)) break;
        if (Date.now() >= deadline) {
          throw new Error(`已请求停止 ${baseUrl(record.port)}，但尚无法确认实例退出；请稍后用 troupe panel status 确认`);
        }
        await delay(50);
      }
      removeInstanceRecord(record.instanceId);
      stopped.push({ instanceId: record.instanceId, port: record.port });
    }
    const registered = new Set(live.map(({ panel }) => panel.port));
    return {
      stopped,
      foreign: panels.filter((panel) => !registered.has(panel.port) && sharedTarget(panel, local)).map((panel) => ({
        port: panel.port,
        url: baseUrl(panel.port),
        version: panel.identity.version,
        kind: panel.legacy ? 'legacy' : 'unmanaged',
        shared: sharedTarget(panel, local),
      })),
    };
  }, LAUNCH_LOCK);
}

// For a foreground `troupe panel` before it starts: refuse while any panel, even
// one with the same identity, already writes the config file or the agents directory.
export async function assertPanelTargetsFree({ configPath, agentsDir, port } = {}) {
  const local = localTargets({ configPath, agentsDir });
  const { live, panels, unverified } = await survey({ preferred: port || 0 });
  assertAnswering(unverified, local);
  const sharing = sharingPanels(panels, local);
  if (sharing.length) throw conflictError(sharing, live);
}

export async function startForegroundPanel({ port = DEFAULT_PANEL_PORT, configPath, agentsDir, capabilities } = {}) {
  const local = localTargets({ configPath, agentsDir });
  return withLock(lockPath('launch'), async () => {
    await assertPanelTargetsFree({ ...local, port: Number(port) || preferredPort(process.env) });
    const source = capabilitySource();
    persistCatalogSnapshot(inspectCapabilities(source));
    const options = { configPath: local.configPath, agentsDir: local.agentsDir, source, capabilities };
    const expectedIdentity = panelLaunchIdentity(options);
    const managed = { instanceId: randomBytes(16).toString('hex'), token: randomBytes(32).toString('hex') };
    const server = await startPanel({ ...options, port, managed, expectedIdentity });
    const stop = () => server.stopPanel();
    const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
    const release = () => removeInstanceRecord(managed.instanceId);
    try {
      writeInstanceRecord({ ...managed, port: server.address().port, startedAt: new Date().toISOString(), ...expectedIdentity });
    } catch (error) {
      stop();
      throw error;
    }
    for (const signal of signals) process.once(signal, stop);
    process.once('exit', release);
    server.once('close', () => {
      release();
      for (const signal of signals) process.off(signal, stop);
      process.off('exit', release);
    });
    return server;
  }, LAUNCH_LOCK);
}

// Importing this module (the CLI does) must never start anything.
function isEntryPoint() {
  if (!process.argv[1]) return false;
  try {
    const entry = fs.realpathSync(process.argv[1]);
    return isWindows ? entry.toLowerCase() === modulePath.toLowerCase() : entry === modulePath;
  } catch { return false; }
}

if (isEntryPoint()) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
