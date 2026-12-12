// 面板客户端的纯判定层与每文档客户端。本模块被浏览器页面与 Node 单测共同导入：
// 无框架、无打包器、不触 DOM、不读全局单例、不在导入期发请求或起定时器；
// 与外界的全部交互都经注入的 fetchImpl / clock / storage 适配器完成。
//
// 证据判定不改义：503+PANEL_STOPPING → stopping；409+PANEL_INSTANCE_CHANGED → replaced；
// 503+CAPABILITY_UNAVAILABLE → capability；其余无 status → no-answer；精确 200 依 valid 为
// accepted 或 unknown-ack；403 → rejected；其他有 HTTP 应答 → refused。accepted 是采纳的
// 必要非充分条件：私有提交点核对完整应答与身份后才原子更新快照、绑定与修订。

const STOP_POST_TIMEOUT_MS = 4000;
const RECONNECT_TIMEOUT_MS = 4000;
const CONFIRM_ATTEMPTS = 3;
const CONFIRM_TIMEOUT_MS = 750;
const CONFIRM_GAP_MS = 150;
const CONFIRM_BUDGET_MS = 3000;
// 交接键只由本模块使用：重载前写入，新文档启动读一次后移除自己的键。
export const EXPECTED_ID_KEY = 'dev-troupe-panel-expected-instance';

const FROZEN_PHASES = ['stopping', 'closed', 'unconfirmed', 'rejected'];
const WRITE_ACTIONS = {
  order: '顺序保存', level: '档位保存', model: '模型编辑', preset: '组合编辑', migrate: '配置迁移', sync: '代理同步',
};

const isText = (value) => typeof value === 'string' && value !== '';
const isObjectBody = (candidate) => Boolean(candidate) && typeof candidate === 'object' && !Array.isArray(candidate);

// 无副作用的证据判定函数（真值表由 test/panel-client.test.mjs 显式固定）。
export function judgeResponse({ status = null, code = null, valid = false } = {}) {
  if (status === 503 && code === 'PANEL_STOPPING') return 'stopping';
  if (status === 409 && code === 'PANEL_INSTANCE_CHANGED') return 'replaced';
  if (status === 503 && code === 'CAPABILITY_UNAVAILABLE') return 'capability';
  if (status === null || status === undefined) return 'no-answer';
  if (status === 200) return valid ? 'accepted' : 'unknown-ack';
  if (status === 403) return 'rejected';
  return 'refused';
}

// 面板身份体只在路由字段齐全时是证据；identity 无配置 revision，不提交页面快照。
function isPanelIdentityBody(data) {
  return isObjectBody(data) && isText(data.instanceId) && isText(data.version) && isText(data.build);
}

const strings = (value) => Array.isArray(value) && value.every((item) => typeof item === 'string');
const count = (value) => Number.isSafeInteger(value) && value >= 0;
const profileStatus = (value) => ['synced', 'missing', 'changed', 'unowned', 'conflict'].includes(value);
const modelValid = (entry) => isObjectBody(entry) && isText(entry.model)
  && (entry.levels === null || strings(entry.levels));
const routeValid = (route) => modelValid(route) && isText(route.slot)
  && typeof route.label === 'string' && typeof route.multimodal === 'boolean' && isText(route.requestedLevel)
  && (route.levelStatus === 'unavailable'
    ? route.agent === null && route.level === null && route.profileStatus === 'unavailable'
    : isText(route.agent) && (route.level === null || isText(route.level)) && profileStatus(route.profileStatus)
      && ['explicit', 'unverified', 'default', 'unset', 'conflict'].includes(route.levelStatus));
const syncResultValid = (value) => isObjectBody(value) && count(value.generated)
  && strings(value.written) && strings(value.removed);
const previewValid = (value) => syncResultValid(value) && count(value.unchanged)
  && isObjectBody(value.profiles) && Object.values(value.profiles).every(profileStatus)
  && strings(value.issues) && isText(value.revision) && typeof value.manifestChanged === 'boolean';

// 整体核对页面会读取的结构，缺任一岗位或数组成员畸形都不采纳；允许空路由、
// 未知档位（null）、空组合和待确认迁移。模型与组合的业务约束由服务端验证。
export function validateState(candidate, roleIds) {
  const valid = isObjectBody(candidate) && isText(candidate.configPath) && typeof candidate.hasUser === 'boolean'
    && isObjectBody(candidate.capability) && ['ready', 'unavailable'].includes(candidate.capability.status)
    && isText(candidate.capability.source)
    && (candidate.capability.message === null || typeof candidate.capability.message === 'string')
    && Array.isArray(candidate.catalog) && candidate.catalog.every(modelValid)
    && Array.isArray(candidate.slots) && candidate.slots.every((slot) => modelValid(slot) && isText(slot.id)
      && (slot.label === undefined || typeof slot.label === 'string')
      && (slot.multimodal === undefined || typeof slot.multimodal === 'boolean'))
    && Array.isArray(candidate.roles) && candidate.roles.length === roleIds.length
    && candidate.roles.every((entry) => isObjectBody(entry) && typeof entry.title === 'string'
      && typeof entry.description === 'string' && Array.isArray(entry.routes) && entry.routes.every(routeValid))
    && roleIds.every((roleId) => candidate.roles.some((entry) => entry.role === roleId))
    && previewValid(candidate.preview)
    && isObjectBody(candidate.presets) && Object.values(candidate.presets).every((preset) => isObjectBody(preset)
      && Object.entries(preset).every(([role, ids]) => roleIds.includes(role) && strings(ids)))
    && (candidate.migration === null || (isObjectBody(candidate.migration) && strings(candidate.migration.warnings)));
  if (!valid) throw new Error('后端返回了不完整的面板状态');
  return candidate;
}

// 结构完整之外还要求 state 自己的非空 instanceId 与 revision；按原值比较，
// 不拿 capability.revision 替代。
function completeState(data, roleIds) {
  validateState(data, roleIds);
  if (!isText(data.instanceId) || !isText(data.revision)) throw new Error('后端返回了不完整的面板状态');
  return data;
}

const backendErrorOf = (received) => (received.parsed && isObjectBody(received.body) && isText(received.body.error) ? received.body.error : '');
const diagnosticOf = (received, fallback) => {
  if (received.status === null) return received.reason || '';
  if (received.status !== 200) return backendErrorOf(received) || `HTTP ${received.status}`;
  if (!received.parsed) return '后端返回了无效 JSON';
  return fallback || '';
};

// GET /api/state 的读取评估：只有 verdict === 'accepted'（精确 200 + 结构完整 + 非空身份
// 与修订）时 state 才非空可采纳；其余判定 state 一律为 null，只携带 HTTP 证据。
export function evaluateRead(received, roleIds) {
  let complete = false;
  let structureReason = '';
  if (received.parsed && isObjectBody(received.body)) {
    try {
      completeState(received.body, roleIds);
      complete = true;
    } catch (error) {
      structureReason = error.message || '后端返回了不完整的面板状态';
    }
  }
  const verdict = judgeResponse({ status: received.status, code: received.code, valid: complete });
  return {
    verdict,
    // 只有 accepted 交出 state；202/500 即便带回完整 state 也只保留 HTTP 证据。
    state: verdict === 'accepted' ? received.body : null,
    status: received.status,
    code: received.code,
    reason: diagnosticOf(received, complete ? '' : (structureReason || '后端返回了不完整的面板状态')),
  };
}

// 同步也会改变预览修订，所有写都要求刷新后的完整状态；同步额外要求有效 result。
// 先判整包，避免以坏结果中的诱饵状态更新快照或触发实例更换。
export function evaluateWrite(kind, received, roleIds) {
  const action = WRITE_ACTIONS[kind];
  if (!action) throw new Error(`未知的写端点：${kind}`);
  let complete = false;
  let state = null;
  let result = null;
  let structureReason = '';
  if (received.parsed && isObjectBody(received.body)) {
    const body = received.body;
    if (kind === 'sync' && !syncResultValid(body.result)) {
      structureReason = `${action}应答缺少结果`;
    } else if (!Object.hasOwn(body, 'state')) {
      structureReason = `${action}应答缺少状态`;
    } else {
      try {
        state = completeState(body.state, roleIds);
        if (kind === 'migrate' && state.migration !== null) throw new Error('配置仍待迁移');
        if (kind === 'sync') result = body.result;
        complete = true;
      } catch (error) {
        structureReason = `${action}应答状态无效：${error.message}`;
      }
    }
  }
  const verdict = judgeResponse({ status: received.status, code: received.code, valid: complete });
  return {
    verdict,
    state: verdict === 'accepted' && state ? state : null,
    result: verdict === 'accepted' ? result : null,
    status: received.status,
    code: received.code,
    reason: diagnosticOf(received, structureReason || `${action}应答无效`),
  };
}

// 真实时钟：performance.now 的单调毫秒（不随系统墙钟回拨倒退）、setTimeout 与可中止
// 信号；AbortSignal.timeout 只接受非负整数毫秒，超时值先收敛为合法整数，避免小数或
// 负数在预算边界处抛出或被放大成永不触发的巨大时延。测试注入可手动推进的替身。
export function createRealClock() {
  return {
    now: () => performance.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    timeoutSignal: (ms) => AbortSignal.timeout(Math.max(0, Math.floor(ms))),
  };
}

// 浏览器存储适配器：受保护的调用内才取 window.sessionStorage（取属性本身也可能抛错）；
// 签名与原生一致，仅这一个交接键会经它读写。
export function createSessionStorageAdapter() {
  return {
    getItem: (key) => window.sessionStorage.getItem(key),
    setItem: (key, value) => window.sessionStorage.setItem(key, value),
    removeItem: (key) => window.sessionStorage.removeItem(key),
  };
}

// 每份文档各自创建一个客户端；页面不保留可单独推进的 state/revision/id。
export function createPanelClient({ roleIds, fetchImpl, clock, storage, onChange = () => {}, isReload } = {}) {
  const roles = Object.freeze([...roleIds]);
  let snapshot = null;
  let instance = null;
  let originalInstanceId = null;
  let instanceLost = false;
  let capabilityBlocked = false;
  let busy = false;
  let phase = 'unbound';
  let phaseNote = '';
  // 已知是重载且无法读取交接约束时不把读取异常当作「没有期望 ID」绑定。
  let handoverUnknown = false;

  const store = {
    get() {
      try {
        return { value: storage.getItem(EXPECTED_ID_KEY) };
      } catch {
        return { error: true };
      }
    },
    set(value) {
      try {
        storage.setItem(EXPECTED_ID_KEY, value);
        return true;
      } catch {
        return false;
      }
    },
    readBack() {
      try {
        return storage.getItem(EXPECTED_ID_KEY);
      } catch {
        return null;
      }
    },
    remove() {
      try {
        storage.removeItem(EXPECTED_ID_KEY);
      } catch { /* 内存中的约束不因删除失败而丢失 */ }
    },
  };

  // 启动：读一次交接键，先记在内存再移除自己的键；验证只消费自有键一次。
  const handed = store.get();
  if (handed.error) {
    if (isReload?.()) handoverUnknown = true;
  } else {
    if (typeof handed.value === 'string' && handed.value) originalInstanceId = handed.value;
    store.remove();
  }

  const writable = () => phase === 'running' && Boolean(instance) && !instanceLost && !capabilityBlocked;
  const getView = () => Object.freeze({
    state: snapshot,
    instanceId: instance?.id ?? null,
    revision: instance?.revision ?? null,
    originalInstanceId,
    phase,
    phaseNote,
    lost: instanceLost,
    capabilityBlocked,
    capabilityStatus: snapshot?.capability && typeof snapshot.capability.status === 'string' ? snapshot.capability.status : null,
    busy,
    canOpen: Boolean(instance?.id ?? originalInstanceId) && phase !== 'stopping'
      && (instanceLost || (phase !== 'running' && phase !== 'unbound')),
    canStop: phase === 'running' && !instanceLost && Boolean(instance?.id),
    canRefresh: !FROZEN_PHASES.includes(phase),
    // 迁移和普通编辑互斥，二者都必须通过绑定、来源与生命周期检查。
    canWrite: writable() && snapshot.migration === null,
    canMigrate: writable() && snapshot.migration !== null,
  });
  const notify = () => onChange(getView());

  const acquireBusy = () => {
    busy = true;
    notify();
  };
  const releaseBusy = () => {
    busy = false;
    notify();
  };

  // 终身约束：找到过的 A 不因删除键失败丢失；接替者的数据绝不写回。
  function loseInstance() {
    if (instanceLost) return;
    instanceLost = true;
    notify();
  }

  // 私有唯一提交点：调用者只能交已经评估的证据。身份匹配才原子更新快照、绑定与
  // 修订，首次成功才定终身 ID；能力配对只置禁写标志，不修改快照。
  function commitState(data) {
    const identifiable = isObjectBody(data)
      && isText(data.instanceId)
      && (!originalInstanceId || data.instanceId === originalInstanceId)
      && (!instance || instance.id === data.instanceId);
    if (!identifiable) {
      loseInstance();
      return null;
    }
    snapshot = validateState(data, roles);
    instance = { id: data.instanceId, revision: data.revision };
    if (!originalInstanceId) originalInstanceId = data.instanceId;
    capabilityBlocked = snapshot.capability?.status === 'unavailable';
    return snapshot;
  }

  // 收包：立即存 HTTP status，再尝试读体/解析；只有未取得任何 Response 才是无 HTTP
  // 应答，headers 已到但读体失败仍保留 status。
  async function receive(fetchPromise) {
    let response;
    try {
      response = await fetchPromise;
    } catch (error) {
      return { status: null, code: null, parsed: false, body: undefined, reason: error?.message || String(error), redirected: false };
    }
    const record = {
      status: response.status, code: null, parsed: false, body: undefined, reason: '', redirected: Boolean(response.redirected),
    };
    try {
      record.body = await response.json();
      record.parsed = true;
    } catch (error) {
      record.reason = error?.message || '响应体不可读';
    }
    if (record.parsed && isObjectBody(record.body) && isText(record.body.code)) record.code = record.body.code;
    return record;
  }

  const send = (path, init) => receive(fetchImpl(path, init));
  const postJson = (path, body, init = {}) => send(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    ...init,
  });

  async function readState() {
    return evaluateRead(await send('/api/state', { cache: 'no-store', redirect: 'error' }), roles);
  }

  // 有界原实例核对：至多 3 次、每次 ≤750ms、间隔 ≤150ms、总预算 ≤3000ms，覆盖读体；
  // 单次与间隔均按剩余预算截断。只有完整且不同的 identity 是退出证据，绝不提交快照。
  async function confirmOriginalExited(originalId) {
    const deadline = clock.now() + CONFIRM_BUDGET_MS;
    for (let attempt = 0; attempt < CONFIRM_ATTEMPTS; attempt += 1) {
      if (attempt > 0) await clock.sleep(Math.max(0, Math.min(CONFIRM_GAP_MS, deadline - clock.now())));
      if (clock.now() >= deadline) break;
      const received = await send('/api/identity', {
        cache: 'no-store',
        redirect: 'error',
        signal: clock.timeoutSignal(Math.max(1, Math.ceil(Math.min(CONFIRM_TIMEOUT_MS, deadline - clock.now())))),
      });
      // 应答抵达本身消耗时间：采纳身份证据前按同一单调时钟复查截止，超预算的迟到
      // 证据不作为退出依据，也不再安排下一次核对。
      if (clock.now() >= deadline) break;
      const verdict = judgeResponse({ status: received.status, valid: isPanelIdentityBody(received.body) });
      if (verdict === 'accepted' && received.body.instanceId !== originalId) return true;
    }
    return false;
  }

  // 一处分类：显式证据立即处置；已绑定且普通失败才补一次 state 读取；只有原操作与
  // 探测都无应答才断连。accepted 探测同 ID 可更新修订供人工重试，原写仍报失败。
  async function recover(verdict) {
    if (instanceLost) return { lost: false, settled: false };
    if (verdict === 'stopping') {
      if (!instance) return { lost: false, settled: false };
      const settled = await settleStopping(false);
      return { lost: false, settled: true, ...settled };
    }
    if (verdict === 'replaced') {
      loseInstance();
      return { lost: true, settled: false };
    }
    if (verdict === 'capability') {
      capabilityBlocked = true;
      notify();
      return { lost: false, settled: false };
    }
    if (!instance) return { lost: false, settled: false };
    const probe = await readState();
    if (probe.verdict === 'stopping') {
      const settled = await settleStopping(false);
      return { lost: false, settled: true, ...settled };
    }
    if (probe.verdict === 'replaced') {
      loseInstance();
      return { lost: true, settled: false };
    }
    if (probe.verdict === 'capability') {
      capabilityBlocked = true;
      notify();
      return { lost: false, settled: false };
    }
    if (probe.verdict === 'no-answer' && verdict === 'no-answer') {
      phase = 'disconnected';
      notify();
      return { lost: false, settled: false, disconnected: true };
    }
    if (probe.verdict === 'accepted') {
      if (probe.state.instanceId !== instance.id) {
        loseInstance();
        return { lost: true, settled: false };
      }
      commitState(probe.state);
    }
    notify();
    return { lost: false, settled: false };
  }

  // 已绑定页面得知服务正在停止：同一有界核对进入终态；这里从不补发 stop POST。
  async function settleStopping(selfInitiated) {
    const id = instance?.id ?? originalInstanceId;
    phase = 'stopping';
    if (!selfInitiated || !phaseNote) phaseNote = '实例正在停止';
    notify();
    if (!id) return { terminal: 'unconfirmed', selfInitiated, originalId: id };
    const exited = await confirmOriginalExited(id);
    if (exited) {
      phase = 'closed';
      phaseNote = '';
      notify();
      return { terminal: 'closed', selfInitiated, originalId: id };
    }
    phase = 'unconfirmed';
    phaseNote = '无法确认退出';
    notify();
    return { terminal: 'unconfirmed', selfInitiated, originalId: id };
  }

  const resultOf = (extra = {}) => Object.freeze({ ...extra });

  // 首读与手动刷新共用同一读取评估；页面只发起动作、渲染结果与播报。
  async function load() {
    if (busy) return resultOf({ kind: 'blocked' });
    if (handoverUnknown) {
      return resultOf({
        kind: 'failed', reason: '无法读取面板交接约束；请按实际 URL 重新进入面板。', status: null, code: null,
        lost: false, settled: false, disconnected: false,
      });
    }
    acquireBusy();
    try {
      const read = await readState();
      if (read.verdict !== 'accepted') {
        const outcome = await recover(read.verdict);
        return resultOf({
          kind: 'failed', reason: read.reason || `HTTP ${read.status ?? '无应答'}`,
          status: read.status, code: read.code, ...outcome,
        });
      }
      if (originalInstanceId && read.state.instanceId !== originalInstanceId) {
        loseInstance();
        return resultOf({
          kind: 'failed', reason: '面板实例已更换', status: read.status, code: read.code,
          lost: true, settled: false, disconnected: false,
        });
      }
      if (!commitState(read.state)) {
        return resultOf({
          kind: 'failed', reason: '面板实例已更换', status: read.status, code: read.code,
          lost: true, settled: false, disconnected: false,
        });
      }
      if (phase === 'unbound') phase = 'running';
      notify();
      return resultOf({ kind: 'loaded', state: snapshot });
    } finally {
      releaseBusy();
    }
  }

  async function performConfigWrite(kind, path, payload) {
    if (busy) return resultOf({ kind: 'blocked' });
    const view = getView();
    if (!(kind === 'migrate' ? view.canMigrate : view.canWrite)) return resultOf({ kind: 'blocked' });
    acquireBusy();
    try {
      // 发 POST 前再次检查绑定与许可，身份与修订由客户端填权威值，调用者不可覆盖。
      const body = { ...payload, instanceId: instance.id, revision: instance.revision };
      const received = await postJson(path, body);
      const evaluation = evaluateWrite(kind, received, roles);
      if (evaluation.verdict === 'accepted') {
        if (!commitState(evaluation.state)) {
          return resultOf({
            kind: 'failed', reason: '面板实例已更换', status: received.status, code: received.code,
            lost: true, settled: false, disconnected: false,
          });
        }
        notify();
        return kind === 'sync'
          ? resultOf({ kind: 'synced', result: evaluation.result, state: snapshot })
          : resultOf({ kind: 'saved', state: snapshot });
      }
      const outcome = await recover(evaluation.verdict);
      return resultOf({
        kind: 'failed', reason: evaluation.reason || `HTTP ${received.status ?? '无应答'}`,
        status: received.status, code: received.code, ...outcome,
      });
    } finally {
      releaseBusy();
    }
  }

  const editOrder = ({ role, slots }) => performConfigWrite('order', '/api/edit/order', { role, slots });
  const editLevel = ({ role, slot, level }) => performConfigWrite('level', '/api/edit/level', { role, slot, level });
  const editModel = ({ action, id, model, label, multimodal, roles }) => performConfigWrite('model', '/api/edit/model', {
    action, id, model, label, multimodal, roles,
  });
  const editPreset = ({ action, name }) => performConfigWrite('preset', '/api/edit/preset', { action, name });
  const migrate = () => performConfigWrite('migrate', '/api/edit/migrate', { confirm: true });
  const sync = () => performConfigWrite('sync', '/api/edit/sync', {});

  // 每次点击至多一次原 origin stop POST（仅 {instanceId}，不带 revision/token）；
  // 失败绝不从这里重试。合法 ACK / 503 stopping 才进入确认。
  async function stop() {
    if (busy || !getView().canStop) return resultOf({ kind: 'blocked' });
    acquireBusy();
    const instanceId = instance.id;
    phase = 'stopping';
    phaseNote = '正在请求关闭';
    notify();
    const received = await postJson('/api/stop', { instanceId }, {
      cache: 'no-store',
      redirect: 'error',
      signal: clock.timeoutSignal(STOP_POST_TIMEOUT_MS),
    });
    const data = received.parsed && isObjectBody(received.body) ? received.body : null;
    const verdict = judgeResponse({ status: received.status, code: data?.code ?? null, valid: data?.ok === true });
    const detail = isText(data?.error) ? data.error : '';
    if (verdict === 'accepted' || verdict === 'stopping') {
      phaseNote = verdict === 'accepted' ? '已受理，正在关闭' : '实例正在停止';
      notify();
      const settled = await settleStopping(true);
      releaseBusy();
      return resultOf({
        kind: settled.terminal === 'closed' ? 'closed' : 'unconfirmed',
        ...settled,
        selfInitiated: true,
      });
    }
    releaseBusy();
    if (verdict === 'replaced') {
      // 离开 stopping 进入已更换终态：只有原 ID 可再经「开启」核对。
      phase = 'running';
      phaseNote = '';
      loseInstance();
      return resultOf({ kind: 'replaced', lost: true, settled: false, detail });
    }
    if (verdict === 'rejected') {
      phase = 'rejected';
      notify();
      return resultOf({ kind: 'rejected', detail });
    }
    if (verdict === 'refused' || verdict === 'capability') {
      phase = 'rejected';
      notify();
      return resultOf({ kind: 'refused', detail });
    }
    phase = 'unconfirmed';
    phaseNote = '请求结果不明';
    notify();
    return resultOf({
      kind: 'unknown',
      evidence: verdict === 'unknown-ack' ? 'unreadable' : 'no-answer',
      originalId: instanceId,
      detail,
    });
  }

  // 「开启」只重连：一次有界 state 读取；精确 200、完整、同原 ID 才把 A 存入交接键并
  // 读回核对，交接成功才返回一次 reload-original（实际的 location.reload() 留在页面）。
  async function open() {
    const expectedId = originalInstanceId ?? instance?.id ?? null;
    if (busy || !expectedId || !getView().canOpen) return resultOf({ kind: 'blocked' });
    acquireBusy();
    const received = await send('/api/state', {
      cache: 'no-store',
      redirect: 'error',
      signal: clock.timeoutSignal(RECONNECT_TIMEOUT_MS),
    });
    const evaluation = evaluateRead(received, roles);
    if (received.status === 200 && !received.redirected && evaluation.state
      && evaluation.state.instanceId === expectedId) {
      // 存/读失败或不一致都不导航，保留只读与启动器指引。
      if (store.set(expectedId) && store.readBack() === expectedId) return resultOf({ kind: 'reload-original' });
    }
    releaseBusy();
    return resultOf({ kind: 'failed', reason: 'reopen-unverified' });
  }

  return Object.freeze({
    getView,
    load,
    editOrder,
    editLevel,
    editModel,
    editPreset,
    migrate,
    sync,
    stop,
    open,
  });
}
