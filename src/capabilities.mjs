import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writePrivate } from './panel-runtime.mjs';

// Preserve the host's spelling; quoting YAML-ambiguous strings is the renderer's job.
export function isLevelToken(value) {
  return typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_.-]*$/.test(value)
    && value.toLowerCase() !== 'auto';
}

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const validLevels = levels => Array.isArray(levels) && levels.every(isLevelToken) && new Set(levels).size === levels.length;
// IDs can contain Unicode and nested namespaces. The host strips surrounding
// quotes in agent files but does not decode JSON/YAML escapes.
export function isModelId(value) {
  return typeof value === 'string' && !/[\s$"\\\p{Cc}\p{Cs}]/u.test(value)
    && value.includes('/') && value.split('/').every(Boolean);
}

function readJson(file) {
  if (!fs.statSync(file).isFile()) throw new Error('Not a regular file');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function readCatalog(file) {
  const data = readJson(file);
  if (!record(data)) throw new Error('Invalid model catalog');
  for (const [id, entry] of Object.entries(data)) {
    if (!isModelId(id) || !record(entry) || !validLevels(entry.levels)
      || Object.keys(entry).some(key => key !== 'levels' && key !== 'defaultLevel')
      || ('defaultLevel' in entry && !entry.levels.includes(entry.defaultLevel))) {
      throw new Error('Invalid model catalog entry');
    }
  }
  return data;
}

// Project v1 configuration, not execution eligibility. Never traverse access,
// headers, base URLs, option maps or account state; never relay parser errors.
// Absent stays absent: "not provided" must stay distinguishable from an explicitly
// empty list. Reject bad types at the layer they occur in, even if overridden.
function providerFields(config) {
  if (config !== undefined && !record(config)) throw new Error('Invalid provider config');
  const ids = (value) => {
    if (value !== undefined && (!Array.isArray(value) || value.some(item => typeof item !== 'string'))) {
      throw new Error('Invalid model id list');
    }
    return value;
  };
  const api = config?.api;
  if (api != null && !record(api)) throw new Error('Invalid api override');
  const apiType = api === null ? null : api?.type;
  if (apiType != null && typeof apiType !== 'string') throw new Error('Invalid api type');
  return {
    builtinIds: ids(config?.builtinModelIds),
    personalIds: ids(config?.personalModelIds),
    apiType,
  };
}

function indexProviders(rows, key) {
  if (!Array.isArray(rows)) throw new Error('Invalid provider rule list');
  const out = new Map();
  for (const row of rows) {
    if (typeof row?.[key] !== 'string' || out.has(row[key])) throw new Error('Invalid provider rule');
    if (row.templateId !== undefined && typeof row.templateId !== 'string') throw new Error('Invalid template reference');
    out.set(row[key], { templateId: row.templateId, ...providerFields(row.config) });
  }
  return out;
}

// Missing fields inherit. An empty v1 replacement clears earlier evidence;
// only an offline catalog can positively declare an empty level list.
function levelChange(config) {
  for (const key of ['optionSpecs', 'reasoningLevel', 'values']) {
    if (config === undefined) return undefined;
    if (!record(config)) throw new Error('Invalid reasoning level container');
    config = config[key];
  }
  if (config === undefined) return undefined;
  if (!validLevels(config)) throw new Error('Invalid reasoning level values');
  return config.length ? config : null;
}

function hostPattern(pattern, flags) {
  if (typeof pattern !== 'string' || !pattern) throw new Error('Invalid host matcher');
  return new RegExp(`^(?:${pattern})$`, flags);
}

// Same order and anchored matching as ZCode's ModelConfigRules.resolve. Only
// the builtin file supplies regexes. Personal rules always match an exact pair.
function projectRules(rules, builtin) {
  const result = [];
  const nonempty = (value) => typeof value === 'string' && value.trim().length > 0;
  function add(rows, scope) {
    if (!Array.isArray(rows)) throw new Error('Invalid model rule list');
    const exact = scope === 'template' || scope === 'provider' || scope === 'manual';
    for (const row of rows) {
      const { providerId, modelId, templateId } = row;
      let levels = levelChange(row.config);
      if (scope === 'manual' && levels === undefined) levels = null;
      if (exact) {
        if (!nonempty(modelId) || !nonempty(scope === 'template' ? templateId : providerId)) {
          throw new Error('Invalid exact model matcher');
        }
        if (levels === undefined) continue;
        result.push({ levels, matches: (p, m, t) => m === modelId && (scope === 'template' ? t === templateId : p === providerId) });
      } else {
        const model = hostPattern(row.modelMatch, 'i');
        const api = scope === 'api' || (scope === 'site' && row.apiTypeMatch !== undefined) ? hostPattern(row.apiTypeMatch) : null;
        if (levels === undefined) continue;
        // URLs can contain credentials. Leave the site predicate undecided.
        result.push({ levels, conditional: scope === 'site',
          matches: (_p, m, _t, a) => model.test(m) && (!api || (typeof a === 'string' && api.test(a))) });
      }
    }
  }
  if (builtin) {
    add(rules.modelRules, 'model');
    add(rules.modelApiRules, 'api');
    add(rules.providerSiteRules, 'site');
    add(rules.templateModelRules, 'template');
    add(rules.builtinProviderModelRules, 'provider');
  } else {
    const pair = row => JSON.stringify([row.providerId, row.modelId]);
    const smart = new Set(rules.providerModelRules.map(pair));
    if (rules.manualProviderModelRules.some(row => smart.has(pair(row)))) throw new Error('Conflicting personal rules');
    add(rules.providerModelRules, 'provider');
    add(rules.manualProviderModelRules, 'manual');
  }
  return result;
}

class InspectionFailure extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

function hostLayer(file, builtin, personalExplicit = false) {
  if (builtin && !file) throw new InspectionFailure('BUILTIN_CONFIG_MISSING');
  try {
    const data = file ? readJson(file) : undefined;
    if (data?.schemaVersion !== 1) throw new Error('Unknown provider schema');
    const { providerConfigRules, modelConfigRules } = data.config;
    return {
      providers: indexProviders(providerConfigRules.providerRules, 'providerId'),
      templates: builtin ? indexProviders(providerConfigRules.templateRules, 'templateId') : new Map(),
      rules: projectRules(modelConfigRules, builtin),
    };
  } catch (error) {
    if (!file || error.code === 'ENOENT') {
      if (!builtin && !personalExplicit) return { providers: new Map(), templates: new Map(), rules: [] };
      throw new InspectionFailure(builtin ? 'BUILTIN_CONFIG_NOT_FOUND' : 'PERSONAL_CONFIG_NOT_FOUND');
    }
    throw new InspectionFailure(builtin ? 'BUILTIN_CONFIG_INVALID' : 'PERSONAL_CONFIG_INVALID');
  }
}

export function capabilitySource(env = process.env) {
  if (env.TROUPE_MODEL_CATALOG !== undefined) {
    return { kind: 'catalog', path: path.resolve(env.TROUPE_MODEL_CATALOG) };
  }
  const builtin = env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE;
  const personal = env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE;
  return {
    kind: 'host', path: builtin === undefined ? null : path.resolve(builtin),
    personalPath: path.resolve(personal ?? path.join(env.ZCODE_DATA_BASE_DIR || os.homedir(), '.zcode', 'v2', 'provider_config.json')),
    personalExplicit: personal !== undefined,
  };
}

// A healthy empty projection must retire stale declarations. Never serialize
// the host descriptor, unverified IDs or anything but known level fields.
export function writeCatalogSnapshot(snapshot, file) {
  if (snapshot?.status !== 'ready' || snapshot.source !== 'host' || !record(snapshot.capabilities)) return false;
  const data = {};
  for (const [id, entry] of Object.entries(snapshot.capabilities)) {
    if (!isModelId(id) || !record(entry) || !validLevels(entry.levels) || !entry.levels.includes(entry.defaultLevel)) return false;
    data[id] = { levels: [...entry.levels], defaultLevel: entry.defaultLevel };
  }
  writePrivate(file, `${JSON.stringify(data, null, 2)}\n`);
  return true;
}

function discover(host) {
  // The active file is selected by the host for its platform/version/endpoint.
  // A bundled release or an arbitrary cached revision is not a substitute.
  const builtin = hostLayer(host.path, true);
  const personal = hostLayer(host.personalPath, false, host.personalExplicit);
  const rules = [...builtin.rules, ...personal.rules];
  const capabilities = {};
  const modelIds = [];
  for (const id of new Set([...builtin.providers.keys(), ...personal.providers.keys()])) {
    if (id.includes('/')) continue;
    const base = builtin.providers.get(id);
    const user = personal.providers.get(id);
    // An existing builtin provider inherits its *original* template config;
    // a personal-only provider inherits its own template config instead.
    const template = builtin.templates.get((base ?? user).templateId);
    const field = key => [user, base, template].find(layer => layer?.[key] !== undefined)?.[key];
    const templateId = user?.templateId !== undefined ? user.templateId : base?.templateId;
    const apiType = field('apiType');
    const ids = [...(field('builtinIds') ?? []), ...(field('personalIds') ?? [])];
    for (const model of new Set(ids)) {
      const key = `${id}/${model}`;
      if (!isModelId(key)) continue;
      modelIds.push(key);
      let levels;
      for (const rule of rules) {
        if (!rule.matches(id, model, templateId, apiType)) continue;
        if (!rule.conditional) levels = rule.levels;
        else if (!levels || !rule.levels || levels.length !== rule.levels.length
          || levels.some((value, i) => value !== rule.levels[i])) levels = null;
      }
      // The host's createModelCatalogPort uses the final declared value as its
      // default. Do not apply that convention to independently supplied catalogs.
      if (levels) capabilities[key] = { levels: [...levels], defaultLevel: levels.at(-1) };
    }
  }
  return { capabilities, modelIds };
}

function readySnapshot(source, capabilities, modelIds = Object.keys(capabilities)) {
  const digest = createHash('sha256').update(JSON.stringify([modelIds, capabilities])).digest('hex');
  return { status: 'ready', reason: null, source, revision: `sha256:${digest}`, capabilities, modelIds };
}

function unavailableSnapshot(source, reason) {
  return { status: 'unavailable', reason, source, revision: '', capabilities: {}, modelIds: [] };
}

export function inspectCapabilities(source = capabilitySource()) {
  if (source.kind === 'catalog' || source.kind === 'snapshot') {
    try {
      return readySnapshot(source.kind, readCatalog(source.path));
    } catch (error) {
      const issue = error.code === 'ENOENT' ? 'NOT_FOUND' : 'INVALID';
      return unavailableSnapshot(source.kind, `${source.kind.toUpperCase()}_${issue}`);
    }
  }
  try {
    const { capabilities, modelIds } = discover(source);
    return readySnapshot('host', capabilities, modelIds);
  } catch (error) {
    return unavailableSnapshot('host', error instanceof InspectionFailure ? error.reason : 'HOST_INVALID');
  }
}

const unavailableReasons = {
  BUILTIN_CONFIG_MISSING: '未收到 ZCode 活动内置模型配置；请从 ZCode 会话启动，或显式提供脱敏模型目录 TROUPE_MODEL_CATALOG',
  BUILTIN_CONFIG_NOT_FOUND: 'ZCode 活动内置模型配置已不存在；请从当前 ZCode 会话重新启动',
  BUILTIN_CONFIG_INVALID: 'ZCode 活动内置模型配置不可读或格式不受支持；请从当前 ZCode 会话重新启动',
  PERSONAL_CONFIG_NOT_FOUND: '宿主指定的个人模型配置不存在',
  PERSONAL_CONFIG_INVALID: '个人模型配置不可读或格式不受支持',
  CATALOG_NOT_FOUND: 'TROUPE_MODEL_CATALOG 指定的脱敏模型目录不存在',
  CATALOG_INVALID: 'TROUPE_MODEL_CATALOG 指定的脱敏模型目录不可读或格式无效',
  SNAPSHOT_NOT_FOUND: '本地模型档位快照已不存在；请从 ZCode 会话重新启动面板以刷新快照',
  SNAPSHOT_INVALID: '本地模型档位快照不可读或格式无效；请从 ZCode 会话重新启动面板以刷新快照',
};

export function capabilityMessage(snapshot) {
  if (snapshot.status === 'ready') return `模型档位来源已就绪：${snapshot.source}`;
  const reason = unavailableReasons[snapshot.reason] ?? '无法解析宿主模型档位配置';
  return `模型档位来源不可用：${reason}（${snapshot.reason}）`;
}
