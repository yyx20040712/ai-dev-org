import { fork, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { capabilitySource, inspectCapabilities, writeCatalogSnapshot } from './capabilities.mjs';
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
  if (args.length > 1 || (args.length && args[0] !== '--no-browser')) throw new Error('用法：start [端口] [--no-browser]');
  if (!/^\d+$/.test(String(port)) || Number(port) > 65535) throw new Error('端口无效');
  return { port: Number(port), noBrowser: args[0] === '--no-browser' || env.DT_PANEL_NOBROWSER === '1' };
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
const snapshotPath = () => path.join(runtimeRoot(), 'model-catalog.json');
const noSession = source => source.kind === 'host' && source.path === null && !source.personalExplicit;

// A missing session is not the same as an explicit source that failed inspection.
function coldSource(source) {
  if (!noSession(source)) return source;
  const file = snapshotPath();
  return fs.existsSync(file) ? { kind: 'snapshot', path: file } : source;
}

// Only a launcher without a source may borrow a healthy panel. A read-only
// instance must match the exact source, including its current failure, as well.
function reuseBlocker(panel, { expected, targets, source }) {
  if (panel.legacy) return '它是旧版面板，不报告自己写入的目标';
  if (!stateReady(panel)) return '它的状态读取失败';
  const { identity, state } = panel;
  if (identity.version !== expected.version || identity.build !== expected.build) return '它的构建与当前不同';
  if (identity.configKey !== targets.config || identity.agentsKey !== targets.agents) return '它写入的配置或代理目录与当前不完全相同';
  const exact = samePanelIdentity(identity, expected) && identity.sourceStatus === expected.sourceStatus;
  if (identity.sourceStatus === 'ready' && state.capability?.status === 'ready') {
    return exact || noSession(source) ? null : '它的模型档位来源与当前不同';
  }
  if (exact && identity.sourceStatus === 'unavailable' && identity.sourceReason === expected.sourceReason
    && state.capability?.status === 'unavailable' && state.capability.reason === expected.sourceReason
    && state.capability.source === source.kind) return null;
  return `它的模型档位来源不可用（${identity.sourceReason ?? '原因未知'}）`;
}

function launchContext(local, panels) {
  const requested = capabilitySource();
  const describe = source => ({
    source, targets: local.targets,
    expected: panelLaunchIdentity({ source, configPath: local.configPath, agentsDir: local.agentsDir }),
  });
  const context = describe(requested);
  // Do not even inspect an old snapshot before considering a running instance.
  if (!noSession(requested) || panels.some(panel => !reuseBlocker(panel, context))) return context;
  const cold = coldSource(requested);
  return cold === requested ? context : describe(cold);
}

const sharingPanels = (panels, local) => panels
  .map((panel) => ({ panel, shared: sharedTarget(panel, local) })).filter(({ shared }) => shared);

// One classification for the initial scan and for the re-scan after EADDRINUSE:
// find the instance that may be reopened, or name the panels that block the targets.
async function surveyLaunchTargets({ preferred, local }) {
  const { live, panels, unverified } = await survey({ preferred });
  const context = launchContext(local, panels); // also validates the configuration before classifying conflicts
  assertAnswering(unverified, local);
  const sharing = sharingPanels(panels, local);
  const found = sharing.find(({ panel }) => !reuseBlocker(panel, context));
  if (!found && sharing.length) throw conflictError(sharing, live, context);
  return { found, context };
}

// One writer per target: a panel already using the config file or the agents
// directory is never joined by a second one on another port. With a launch context
// the registered line also names why the panel was not simply reused.
function conflictError(sharing, live, context) {
  const registered = new Set(live.map(({ panel }) => panel.port));
  const lines = sharing.map(({ panel, shared }) => {
    const target = `同一${TARGET_LABEL[shared]}：${baseUrl(panel.port)}（版本 ${panel.identity.version}）`;
    const blocker = context ? reuseBlocker(panel, context) : null;
    if (registered.has(panel.port)) {
      return `已有已登记的面板实例正在使用${target}${blocker ? `（${blocker}）` : ''}。`
        + '同一配置或代理目录同时只允许一个面板写入；请先运行 troupe panel stop 停止它，再重新启动。';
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

// Called under the launch lock only after a successful start or confirmed reuse.
// Reinspect the live host: if it has since gone away, retain the previous snapshot.
function persistCatalogSnapshot(source, expected) {
  if (source.kind !== 'host' || !source.path || expected.sourceStatus !== 'ready') return;
  try { writeCatalogSnapshot(inspectCapabilities(source), snapshotPath()); }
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

async function startReady(port, options, log) {
  const actual = await startBackground(port, options, log);
  const probe = await probePort(actual);
  if (probe.identity?.instanceId === options.managed.instanceId && samePanelIdentity(probe.identity, options.expected)
    && stateReady(probe)) return actual;
  // Not usable for this launcher: do not leave it registered and running on its own.
  // The credential goes only to a service that says it is that very instance.
  if (probe.identity?.instanceId === options.managed.instanceId) {
    await postJson(actual, '/api/stop', { instanceId: options.managed.instanceId, token: options.managed.token });
  }
  throw new Error(`面板未通过就绪检查：${baseUrl(actual)}；请检查日志：${log}`);
}

const managedInstance = () => ({ instanceId: randomBytes(16).toString('hex'), token: randomBytes(32).toString('hex') });

async function launch({ port, log }) {
  return withLock(lockPath('launch'), async () => {
    const local = localTargets();
    let bindPort = port;
    for (;;) {
      const { found, context: { source, expected } } = await surveyLaunchTargets({ preferred: port, local });
      let actual = found?.panel.port;
      if (!found) {
        const options = { expected, source, configPath: local.configPath, agentsDir: local.agentsDir, managed: managedInstance() };
        try {
          actual = await startReady(bindPort, options, log);
        } catch (error) {
          if (error.code !== 'EADDRINUSE' || bindPort === 0) throw error;
          // A panel may have taken the preferred port since the survey. Classify
          // it under the same rules before trying an OS-assigned port once.
          bindPort = 0;
          continue;
        }
      }
      persistCatalogSnapshot(source, expected);
      return { port: actual, reused: Boolean(found) };
    }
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
  const { port, noBrowser } = parseArgs(args, process.env);
  const opener = noBrowser ? null : getOpener(process.env);
  const log = path.resolve(process.env.TROUPE_PANEL_LOG || path.join(os.tmpdir(), 'dev-troupe-panel.log'));
  const result = await launch({ port, log });
  const url = baseUrl(result.port);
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
  const { live, panels, unverified } = await survey({ preferred: preferredPort(process.env) });
  let context;
  try {
    context = launchContext(local, panels);
  } catch { /* an unusable config is reported by the instance's own state, not here */ }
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
        relation: context && !reuseBlocker(panel, context) ? 'same' : sharedTarget(panel, local) ? 'shared' : 'other',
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
    const source = coldSource(capabilitySource());
    const options = { configPath: local.configPath, agentsDir: local.agentsDir, source, capabilities };
    const expectedIdentity = panelLaunchIdentity(options);
    const managed = managedInstance();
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
    if (capabilities === undefined) persistCatalogSnapshot(source, expectedIdentity);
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
