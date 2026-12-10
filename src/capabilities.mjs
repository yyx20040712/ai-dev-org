import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fail } from './errors.mjs';

// Preserve the host's spelling; quoting YAML-ambiguous strings is the renderer's job.
export function isLevelToken(value) {
  return typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_.-]*$/.test(value)
    && value.toLowerCase() !== 'auto';
}

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const validLevels = levels => Array.isArray(levels) && levels.every(isLevelToken) && new Set(levels).size === levels.length;
// Model IDs are opaque (including Unicode and nested namespaces), not level slugs.
const idPart = value => value.length > 0 && !/[\s$/\p{Cc}]/u.test(value);
function fullId(id) {
  const parts = id.split('/');
  return parts.length > 1 && parts.every(idPart);
}

function readJson(file) {
  if (!fs.statSync(file).isFile()) throw new Error('Not a regular file');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function readCatalog(file) {
  const invalid = reason => fail(`TROUPE_MODEL_CATALOG：${reason}`, 'INVALID_MODEL_CATALOG');
  let data;
  try { data = readJson(file); } catch { invalid('文件不可读或不是有效 JSON'); }
  if (!record(data)) invalid('顶层必须是模型映射');
  const catalog = {};
  for (const [id, entry] of Object.entries(data)) {
    if (!fullId(id) || !record(entry) || !validLevels(entry.levels)
      || Object.keys(entry).some(key => key !== 'levels' && key !== 'defaultLevel')
      || ('defaultLevel' in entry && !entry.levels.includes(entry.defaultLevel))) {
      invalid('需要完整 provider/model、无重复的安全 levels 数组，以及可选的数组内默认值');
    }
    catalog[id] = entry;
  }
  return catalog;
}

// Project v1 configuration, not execution eligibility. Never traverse access,
// headers, base URLs, option maps or account state; never relay parser errors.
// Absent stays absent: "not provided" must stay distinguishable from an explicitly
// empty list. A strict edit source refuses provided-but-wrong types at the exact
// fields this projection reads, so a damaged layer fails instead of losing entries.
function providerFields(config, strict = false) {
  if (strict && config !== undefined && !record(config)) throw new Error('Invalid provider config');
  const ids = (value) => {
    if (!strict || value === undefined) return value;
    if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) throw new Error('Invalid model id list');
    return value;
  };
  const api = config?.api;
  if (strict && api !== undefined && api !== null && !record(api)) throw new Error('Invalid api override');
  const apiType = api === null ? null : api?.type;
  if (strict && apiType !== undefined && apiType !== null && typeof apiType !== 'string') throw new Error('Invalid api type');
  return {
    builtinIds: ids(config?.builtinModelIds),
    personalIds: ids(config?.personalModelIds),
    apiType,
  };
}

function indexProviders(rows, key, strict = false) {
  if (!Array.isArray(rows)) throw new Error('Invalid provider rule list');
  const out = new Map();
  for (const row of rows) {
    if (typeof row?.[key] !== 'string' || out.has(row[key])) throw new Error('Invalid provider rule');
    if (strict && row.templateId !== undefined && typeof row.templateId !== 'string') throw new Error('Invalid template reference');
    out.set(row[key], { templateId: row.templateId, ...providerFields(row.config, strict) });
  }
  return out;
}

// undefined inherits; invalid replacements clear earlier evidence. The v1 host
// schema requires at least one value; only an offline catalog can declare []. A
// strict edit source refuses provided-but-wrong containers instead of treating
// them as evidence for clearing; a missing container at any layer stays inherit.
function levelChange(config, strict = false) {
  for (const key of ['optionSpecs', 'reasoningLevel', 'values']) {
    if (!record(config)) return null;
    const next = config[key];
    if (strict && next !== undefined && key !== 'values' && !record(next)) throw new Error('Invalid reasoning level container');
    config = next;
    if (config === undefined) return undefined;
  }
  if (strict) {
    if (!Array.isArray(config)) throw new Error('Invalid reasoning level values');
    if (config.some(value => !isLevelToken(value))) throw new Error('Invalid reasoning level value');
  }
  return validLevels(config) && config.length > 0 ? config : null;
}

function hostPattern(pattern, flags) {
  if (typeof pattern !== 'string' || !pattern) throw new Error('Invalid host matcher');
  return new RegExp(`^(?:${pattern})$`, flags);
}

// Same order and anchored matching as ZCode's ModelConfigRules.resolve. Only
// the builtin file supplies regexes. Personal rules always match an exact pair.
function projectRules(rules, builtin, strict) {
  const result = [];
  const nonempty = (value) => typeof value === 'string' && value.trim().length > 0;
  function add(rows, scope) {
    if (!Array.isArray(rows)) throw new Error('Invalid model rule list');
    const exact = scope === 'template' || scope === 'provider' || scope === 'manual';
    for (const row of rows) {
      const { providerId, modelId, templateId } = row;
      if (strict && exact && (!nonempty(modelId) || !nonempty(scope === 'template' ? templateId : providerId))) {
        throw new Error('Invalid exact model matcher');
      }
      let levels = levelChange(row.config, strict);
      if (scope === 'manual' && levels === undefined) levels = null;
      if (levels === undefined) {
        if (strict && !exact) {
          hostPattern(row.modelMatch, 'i');
          if (scope === 'api' || (scope === 'site' && row.apiTypeMatch !== undefined)) hostPattern(row.apiTypeMatch);
        }
        continue;
      }
      if (exact) {
        result.push({ levels, matches: (p, m, t) => m === modelId && (scope === 'template' ? t === templateId : p === providerId) });
      } else {
        const model = hostPattern(row.modelMatch, 'i');
        const api = scope === 'api' || (scope === 'site' && row.apiTypeMatch !== undefined) ? hostPattern(row.apiTypeMatch) : null;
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

function hostLayer(file, builtin, strict = false, personalExplicit = false) {
  try {
    if (file) {
      let data;
      try { data = readJson(file); } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        if (strict && (builtin || personalExplicit)) {
          throw new InspectionFailure(builtin ? 'BUILTIN_CONFIG_NOT_FOUND' : 'PERSONAL_CONFIG_NOT_FOUND');
        }
      }
      if (data !== undefined) {
        if (data?.schemaVersion !== 1) throw new Error('Unknown provider schema');
        const { providerConfigRules, modelConfigRules } = data.config;
        return {
          providers: indexProviders(providerConfigRules.providerRules, 'providerId', strict),
          templates: builtin ? indexProviders(providerConfigRules.templateRules, 'templateId', strict) : new Map(),
          rules: projectRules(modelConfigRules, builtin, strict),
        };
      }
    } else if (builtin && strict) {
      throw new InspectionFailure('BUILTIN_CONFIG_MISSING');
    }
  } catch (error) {
    if (error instanceof InspectionFailure) throw error;
    if (strict) throw new InspectionFailure(builtin ? 'BUILTIN_CONFIG_INVALID' : 'PERSONAL_CONFIG_INVALID');
    throw error;
  }
  return { providers: new Map(), templates: new Map(), rules: [] };
}

export function capabilitySource(env = process.env) {
  if (env.TROUPE_MODEL_CATALOG !== undefined) {
    return { kind: 'catalog', path: path.resolve(env.TROUPE_MODEL_CATALOG) };
  }
  const personal = env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE || path.join(
    env.ZCODE_DATA_BASE_DIR || os.homedir(), '.zcode', 'v2', 'provider_config.json');
  return {
    kind: 'host',
    path: env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE ? path.resolve(env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE) : null,
    personalPath: path.resolve(personal),
    personalExplicit: Boolean(env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE),
  };
}

// The snapshot is the sanitized projection readCatalog already accepts: full model
// IDs with safe level lists, never credentials, endpoints or host metadata. A desktop
// launcher without a live ZCode session can feed it back via TROUPE_MODEL_CATALOG.
export function writeCatalogSnapshot(snapshot, file) {
  if (snapshot?.status !== 'ready' || snapshot.source !== 'host') return false;
  const models = snapshot.capabilities;
  if (!record(models) || Object.keys(models).length === 0) return false;
  const data = {};
  for (const [id, entry] of Object.entries(models)) {
    if (!fullId(id) || !record(entry) || !validLevels(entry.levels)
      || !('defaultLevel' in entry && entry.levels.includes(entry.defaultLevel))) return false;
    data[id] = { levels: [...entry.levels], defaultLevel: entry.defaultLevel };
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const staging = `${file}.tmp`;
  fs.writeFileSync(staging, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(staging, file);
  return true;
}

function discover(source, strict = false) {
  const env = process.env;
  const host = source ?? {
    path: env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE,
    personalPath: env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE || path.join(
      env.ZCODE_DATA_BASE_DIR || os.homedir(), '.zcode', 'v2', 'provider_config.json'),
    personalExplicit: Boolean(env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE),
  };
  // The active file is selected by the host for its platform/version/endpoint.
  // A bundled release or an arbitrary cached revision is not a substitute.
  const builtin = hostLayer(host.path, true, strict);
  const personal = hostLayer(host.personalPath, false, strict, host.personalExplicit);
  const rules = [...builtin.rules, ...personal.rules];
  const catalog = {};
  for (const id of new Set([...builtin.providers.keys(), ...personal.providers.keys()])) {
    if (!idPart(id)) continue;
    const base = builtin.providers.get(id);
    const user = personal.providers.get(id);
    // An existing builtin provider inherits its *original* template config;
    // a personal-only provider inherits its own template config instead.
    const template = builtin.templates.get((base ?? user).templateId);
    const field = key => [user, base, template].find(layer => layer?.[key] !== undefined)?.[key];
    const templateId = user?.templateId !== undefined ? user.templateId : base?.templateId;
    const apiType = field('apiType');
    // The strict path already refused provided-but-invalid lists at the layer they
    // live in, so undefined here only ever means "not provided": an empty list.
    const ids = strict
      ? [field('builtinIds'), field('personalIds')].flatMap(list => list ?? [])
      : [field('builtinIds'), field('personalIds')].filter(Array.isArray).flat();
    for (const model of new Set(ids.map(id => id.trim()))) {
      const key = `${id}/${model}`;
      if (!fullId(key)) continue;
      let levels;
      for (const rule of rules) {
        if (!rule.matches(id, model, templateId, apiType)) continue;
        if (!rule.conditional) levels = rule.levels;
        else if (!levels || !rule.levels || levels.length !== rule.levels.length
          || levels.some((value, i) => value !== rule.levels[i])) levels = null;
      }
      // The host's createModelCatalogPort uses the final declared value as its
      // default. Do not apply that convention to independently supplied catalogs.
      if (levels) catalog[key] = { levels: [...levels], defaultLevel: levels.at(-1) };
    }
  }
  return catalog;
}

function readySnapshot(source, capabilities) {
  const digest = createHash('sha256').update(JSON.stringify(capabilities)).digest('hex');
  return { status: 'ready', reason: null, source, revision: `sha256:${digest}`, capabilities };
}

function unavailableSnapshot(source, reason) {
  return { status: 'unavailable', reason, source, revision: '', capabilities: {} };
}

export function inspectCapabilities(source = capabilitySource()) {
  if (source.kind === 'catalog') {
    try {
      return readySnapshot('catalog', readCatalog(source.path));
    } catch {
      return unavailableSnapshot('catalog', fs.existsSync(source.path) ? 'CATALOG_INVALID' : 'CATALOG_NOT_FOUND');
    }
  }
  try {
    return readySnapshot('host', discover(source, true));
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
};

export function capabilityMessage(snapshot) {
  if (snapshot.status === 'ready') return `模型档位来源已就绪：${snapshot.source}`;
  const reason = unavailableReasons[snapshot.reason] ?? '无法解析宿主模型档位配置';
  return `模型档位来源不可用：${reason}（${snapshot.reason}）`;
}

export function loadCapabilities() {
  if (process.env.TROUPE_MODEL_CATALOG !== undefined) return readCatalog(process.env.TROUPE_MODEL_CATALOG);
  try { return discover(); } catch { return {}; } // Unrecognised host metadata is not evidence.
}
