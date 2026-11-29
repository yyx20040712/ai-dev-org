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
function providerFields(config) {
  return {
    builtinIds: config.builtinModelIds,
    personalIds: config.personalModelIds,
    apiType: config.api === null ? null : config.api?.type,
  };
}

function indexProviders(rows, key) {
  const out = new Map();
  for (const row of rows) {
    if (typeof row[key] !== 'string' || out.has(row[key])) throw new Error('Invalid provider rule');
    out.set(row[key], { templateId: row.templateId, ...providerFields(row.config) });
  }
  return out;
}

// undefined inherits; invalid replacements clear earlier evidence. The v1 host
// schema requires at least one value; only an offline catalog can declare [].
function levelChange(config) {
  for (const key of ['optionSpecs', 'reasoningLevel', 'values']) {
    if (!record(config)) return null;
    config = config[key];
    if (config === undefined) return undefined;
  }
  return validLevels(config) && config.length > 0 ? config : null;
}

function hostPattern(pattern, flags) {
  if (typeof pattern !== 'string' || !pattern) throw new Error('Invalid host matcher');
  return new RegExp(`^(?:${pattern})$`, flags);
}

// Same order and anchored matching as ZCode's ModelConfigRules.resolve. Only
// the builtin file supplies regexes. Personal rules always match an exact pair.
function projectRules(rules, builtin) {
  const result = [];
  function add(rows, scope) {
    if (!Array.isArray(rows)) throw new Error('Invalid model rule list');
    for (const row of rows) {
      let levels = levelChange(row.config);
      if (scope === 'manual' && levels === undefined) levels = null;
      if (levels === undefined) continue;
      const { providerId, modelId, templateId } = row;
      if (scope === 'template' || scope === 'provider' || scope === 'manual') {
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

function hostLayer(file, builtin) {
  if (file) {
    let data;
    try { data = readJson(file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (data !== undefined) {
      if (data?.schemaVersion !== 1) throw new Error('Unknown provider schema');
      const { providerConfigRules, modelConfigRules } = data.config;
      return {
        providers: indexProviders(providerConfigRules.providerRules, 'providerId'),
        templates: builtin ? indexProviders(providerConfigRules.templateRules, 'templateId') : new Map(),
        rules: projectRules(modelConfigRules, builtin),
      };
    }
  }
  return { providers: new Map(), templates: new Map(), rules: [] };
}

function discover() {
  const env = process.env;
  // The active file is selected by the host for its platform/version/endpoint.
  // A bundled release or an arbitrary cached revision is not a substitute.
  const builtin = hostLayer(env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE, true);
  const personal = hostLayer(env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE || path.join(
    env.ZCODE_DATA_BASE_DIR || os.homedir(), '.zcode', 'v2', 'provider_config.json'), false);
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
    const ids = [field('builtinIds'), field('personalIds')].filter(Array.isArray).flat();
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

export function loadCapabilities() {
  if (process.env.TROUPE_MODEL_CATALOG !== undefined) return readCatalog(process.env.TROUPE_MODEL_CATALOG);
  try { return discover(); } catch { return {}; } // Unrecognised host metadata is not evidence.
}
