import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TroupeError, fail } from './errors.mjs';
import { loadCapabilities } from './capabilities.mjs';
import { isRequestedLevel, levelConflictMessage, migrateRouteLevels, resolveRouteLevel, ROLE_NAMES } from './roles.mjs';

export const PLUGIN_ROOT = fileURLToPath(new URL('../', import.meta.url));
export const DEFAULT_CONFIG_PATH = path.join(PLUGIN_ROOT, 'config', 'default.json');

const SLOT_ID = /^[a-z0-9][a-z0-9-]*$/;
const SECRET_KEY = /(api[_-]?key|secret|password|authorization|access[_-]?token)/i;

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function secretIssues(value, at = '$') {
  const issues = [];
  if (!isObject(value) && !Array.isArray(value)) return issues;
  for (const [key, child] of Object.entries(value)) {
    if (SECRET_KEY.test(key)) issues.push(`配置不得保存凭据字段：${at}.${key}`);
    issues.push(...secretIssues(child, `${at}.${key}`));
  }
  return issues;
}

export function deepMerge(base, override, keepNull = false) {
  if (!isObject(base) || !isObject(override)) return override === undefined ? base : override;
  const result = new Map(Object.entries(base));
  for (const [key, value] of Object.entries(override)) {
    if (value === null && !keepNull) result.delete(key);
    else if (isObject(value)) {
      const previous = result.get(key);
      result.set(key, deepMerge(isObject(previous) ? previous : {}, value, keepNull));
    } else result.set(key, value);
  }
  return Object.fromEntries(result);
}

// A layer is a patch: null must survive same-layer expansion to delete lower values.
export function expandReviewerRoles(roles, keepNull = false) {
  if (!isObject(roles) || !Object.hasOwn(roles, 'reviewer')) return roles;
  const { reviewer, ...expanded } = roles;
  for (const name of ['plan_reviewer', 'implementation_reviewer']) {
    const patch = structuredClone(deepMerge(reviewer, roles[name], true));
    if (keepNull) expanded[name] = patch;
    else if (patch === null) delete expanded[name];
    else expanded[name] = deepMerge({}, patch);
  }
  return expanded;
}

// The user layer as edited and written. Only the reviewer alias is expanded;
// legacy level fields already in the file stay as they are (read-compatible),
// because other layers may still depend on them.
export function normalizeConfigLayer(raw) {
  const layer = structuredClone(raw);
  if (isObject(layer?.roles)) layer.roles = expandReviewerRoles(layer.roles, true);
  return layer;
}

function mergeConfigLayers(...layers) {
  return layers.reduce((base, layer) => {
    if (!isObject(layer?.roles) || !Object.hasOwn(layer.roles, 'reviewer')) return deepMerge(base, layer ?? {});
    const { reviewer, ...explicit } = layer.roles;
    // Apply a legacy deletion before rebuilding the same role or slotLevels with explicit fields.
    const inherited = deepMerge(base, { roles: expandReviewerRoles({ reviewer }, true) });
    return deepMerge(inherited, { ...layer, roles: explicit });
  }, {});
}

export function readJson(file, { optional = false } = {}) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (optional && error.code === 'ENOENT') return null;
    if (error instanceof SyntaxError) fail(`JSON 无法解析：${file}：${error.message}`, 'INVALID_JSON');
    fail(`无法读取配置 ${file}：${error.message}`, 'CONFIG_READ');
  }
}

function defaultUserConfigPath() {
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(base, 'dev-troupe', 'config.json');
}

export function userConfigPath(explicitPath) {
  if (explicitPath) return path.resolve(explicitPath);
  if (process.env.TROUPE_CONFIG) return path.resolve(process.env.TROUPE_CONFIG);
  return defaultUserConfigPath();
}

export function isModelId(value) {
  // The host strips enclosing quotes but does not decode JSON/YAML escapes.
  return typeof value === 'string' && !/[\s$"\\\p{Cc}\p{Cs}]/u.test(value)
    && value.includes('/') && value.split('/').every(Boolean);
}

// Validation keeps capability level conflicts apart from every other problem, so
// callers may skip only those. Structural, token, secret and reference issues are
// always reported.
function inspectConfig(config, capabilities, { allowLevelConflicts = false } = {}) {
  const issues = [];
  const conflicts = [];
  if (!isObject(config)) return { issues: ['配置顶层必须是对象'], conflicts };
  if (config.schemaVersion !== 1) issues.push('schemaVersion 必须为 1');
  for (const key of Object.keys(config)) {
    if (!['schemaVersion', 'slots', 'roles'].includes(key)) issues.push(`未知顶层字段：${key}`);
  }
  if (!isObject(config.slots)) issues.push('slots 必须是对象');
  if (!isObject(config.roles)) issues.push('roles 必须是对象');

  issues.push(...secretIssues(config));

  for (const [id, slot] of Object.entries(config.slots ?? {})) {
    if (!SLOT_ID.test(id)) issues.push(`槽位名无效：${id}`);
    if (!isObject(slot)) {
      issues.push(`槽位 ${id} 必须是对象`);
      continue;
    }
    for (const key of Object.keys(slot)) {
      if (!['model', 'multimodal', 'label'].includes(key)) issues.push(`槽位 ${id} 含未知字段 ${key}`);
    }
    if (!isModelId(slot.model)) {
      issues.push(`槽位 ${id}.model 必须是可安全写入档案的 provider/model，不含空白、控制字符、双引号、反斜杠或 $`);
    }
    if (slot.multimodal !== undefined && typeof slot.multimodal !== 'boolean') {
      issues.push(`槽位 ${id}.multimodal 必须是布尔值`);
    }
    if (slot.label !== undefined && typeof slot.label !== 'string') issues.push(`槽位 ${id}.label 必须是字符串`);
  }

  for (const [role, stored] of Object.entries(expandReviewerRoles(config.roles) ?? {})) {
    if (!ROLE_NAMES.includes(role)) {
      issues.push(`未知角色：${role}`);
      continue;
    }
    if (!isObject(stored)) {
      issues.push(`角色 ${role} 必须是对象`);
      continue;
    }
    for (const key of Object.keys(stored)) {
      if (!['slots', 'level', 'slotLevels'].includes(key)) issues.push(`角色 ${role} 含未知字段 ${key}`);
    }
    // A legacy role level only has to be a level; which routes it applies to is migration's job.
    if (stored.level !== undefined && !isRequestedLevel(stored.level)) issues.push(`角色 ${role} 的 level 无效`);
    if (stored.slotLevels !== undefined && !isObject(stored.slotLevels)) issues.push(`角色 ${role}.slotLevels 必须是对象`);
    const roleConfig = migrateRouteLevels(Object.fromEntries([[role, stored]]))[role];
    if (!Array.isArray(roleConfig.slots)) {
      issues.push(`角色 ${role}.slots 必须是数组`);
      continue;
    }
    const seen = new Set();
    for (const id of roleConfig.slots) {
      if (seen.has(id)) issues.push(`角色 ${role} 重复引用槽位 ${id}`);
      seen.add(id);
      if (role === 'vision' && config.slots?.[id]?.multimodal !== true) issues.push(`视觉角色只能使用 multimodal=true 的槽位：${id}`);
    }
    // Stored overrides remain meaningful even while their slots are not routed
    // (checked before migration drops a legacy `auto` entry).
    for (const id of Object.keys(stored.slotLevels ?? {})) seen.add(id);
    for (const id of seen) {
      if (typeof id !== 'string' || !Object.hasOwn(config.slots ?? {}, id) || !isObject(config.slots[id])) {
        issues.push(`角色 ${role} 引用了不存在的槽位 ${id}`);
        continue;
      }
      let resolution;
      try {
        resolution = resolveRouteLevel(role, roleConfig, id, config.slots[id].model, capabilities, { allowLevelConflicts: true });
      } catch (error) {
        if (error.code !== 'INVALID_CONFIG') throw error;
        issues.push(error.message);
        continue;
      }
      if (resolution.levelStatus !== 'conflict') continue;
      const message = levelConflictMessage(role, id, config.slots[id].model, resolution.requestedLevel, resolution.levels);
      conflicts.push({ role, slot: id, requestedLevel: resolution.requestedLevel, levels: resolution.levels, message });
      if (!allowLevelConflicts) issues.push(message);
    }
  }
  return { issues, conflicts };
}

export function validateConfig(config, capabilities = loadCapabilities(), options) {
  return inspectConfig(config, capabilities, options).issues;
}

export function assertValidConfig(config, capabilities) {
  const issues = validateConfig(config, capabilities);
  if (issues.length) throw new TroupeError(`配置无效：\n- ${issues.join('\n- ')}`, 'INVALID_CONFIG');
  return config;
}

export function readDefaultConfig() {
  return readJson(DEFAULT_CONFIG_PATH);
}

// `undefined` reads the packaged file; `null` means no default layer. A caller
// holding a snapshot (the panel pins the packaged defaults it started with)
// passes the raw parsed object and it is never mutated.
function defaultLayer(defaults) {
  if (defaults === undefined) return readDefaultConfig();
  if (defaults !== null && !isObject(defaults)) fail('defaults 必须是随包默认配置的对象', 'INVALID_CONFIG');
  return defaults;
}

export function loadConfig({ configPath, projectDir = process.cwd(), includeProject = true, capabilities, defaults, allowLevelConflicts = false } = {}) {
  const defaultPath = DEFAULT_CONFIG_PATH;
  const userPath = userConfigPath(configPath);
  const projectPath = includeProject && projectDir ? path.join(path.resolve(projectDir), '.zcode', 'dev-troupe.json') : null;
  const base = defaultLayer(defaults);
  const user = readJson(userPath, { optional: true });
  const project = projectPath ? readJson(projectPath, { optional: true }) : null;
  for (const [layer, file] of [[base, defaultPath], [user, userPath], [project, projectPath]]) {
    if (!layer) continue;
    const secrets = secretIssues(layer);
    if (secrets.length) throw new TroupeError(`${file}：${secrets.join('；')}`, 'CONFIG_SECRET');
  }
  const merged = mergeConfigLayers(base, user, project);
  // Validate what the files say, then hand out route-only levels. Reading never rewrites a file.
  const issues = inspectConfig(merged, capabilities, { allowLevelConflicts }).issues;
  if (issues.length) throw new TroupeError(`配置无效：\n- ${issues.join('\n- ')}`, 'INVALID_CONFIG');
  const config = { ...merged, roles: migrateRouteLevels(merged.roles) };
  return {
    config,
    sources: { defaultPath, userPath, projectPath },
    hasUser: user !== null,
    hasProject: project !== null,
  };
}

function emptyConfig(defaults) {
  return defaultLayer(defaults);
}

function writeConfigFile(config, target, { createOnly = false } = {}) {
  const directory = path.dirname(target);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  try {
    if (fs.lstatSync(target).isSymbolicLink()) fail(`拒绝写入符号链接配置：${target}`, 'UNSAFE_CONFIG');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const temporary = path.join(directory, `.${path.basename(target)}.${process.pid}.tmp`);
  const backupTemporary = path.join(directory, `.${path.basename(target)}.${process.pid}.bak.tmp`);
  let committed = false;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    if (!createOnly && fs.existsSync(target)) fs.copyFileSync(target, backupTemporary, fs.constants.COPYFILE_EXCL);
    if (createOnly) {
      try {
        fs.linkSync(temporary, target);
      } catch (error) {
        if (error.code === 'EEXIST') fail(`配置已存在：${target}`, 'CONFIG_EXISTS');
        throw error;
      }
    } else {
      fs.renameSync(temporary, target);
      committed = true;
    }
    if (fs.existsSync(backupTemporary)) fs.renameSync(backupTemporary, `${target}.bak`);
  } catch (error) {
    if (committed) fail(`配置已写入 ${target}，但备份收尾失败：${error.message}`, 'CONFIG_BACKUP_INCOMPLETE');
    throw error;
  } finally {
    fs.rmSync(temporary, { force: true });
    fs.rmSync(backupTemporary, { force: true });
  }
  return target;
}

export function writeUserConfig(config, configPath, { createOnly = false, capabilities, defaults } = {}) {
  assertValidConfig(mergeConfigLayers(defaultLayer(defaults), config), capabilities);
  return writeConfigFile(config, userConfigPath(configPath), { createOnly });
}

const conflictKey = (conflict) => `${conflict.role}\0${conflict.slot}\0${conflict.requestedLevel}`;

// Saves the user layer alone through the usual validation, backup and atomic write.
// Only what the editor changed is written: a legacy role level or `auto` slot that
// is already in the file stays there, so no other layer's effective level moves.
// With allowExistingLevelConflicts, a capability conflict that was already in the
// file may stay or be repaired, but a new one (or one moved to another unsupported
// value) is refused; every non-level issue is still fatal.
export function updateUserConfig({ configPath, mutate, capabilities, defaults, allowExistingLevelConflicts = false } = {}) {
  const target = userConfigPath(configPath);
  const current = readJson(target, { optional: true }) ?? emptyConfig(defaults);
  const next = normalizeConfigLayer(current);
  if (!allowExistingLevelConflicts) {
    mutate(next);
    writeUserConfig(next, target, { capabilities, defaults });
    return next;
  }
  const base = defaultLayer(defaults);
  const before = inspectConfig(mergeConfigLayers(base, next), capabilities, { allowLevelConflicts: true });
  const existing = new Set(before.conflicts.map(conflictKey));
  mutate(next);
  const after = inspectConfig(mergeConfigLayers(base, next), capabilities);
  const conflicts = new Set(after.conflicts.map((conflict) => conflict.message));
  const blocking = [
    ...after.issues.filter((issue) => !conflicts.has(issue)),
    ...after.conflicts.filter((conflict) => !existing.has(conflictKey(conflict))).map((conflict) => conflict.message),
  ];
  if (blocking.length) throw new TroupeError(`配置无效：\n- ${blocking.join('\n- ')}`, 'INVALID_CONFIG');
  writeConfigFile(next, target);
  return next;
}

export function initConfig({ configPath, capabilities, defaults } = {}) {
  const target = userConfigPath(configPath);
  if (fs.existsSync(target)) return { configPath: target, existing: true };
  try {
    writeUserConfig(emptyConfig(defaults), target, { createOnly: true, capabilities, defaults });
  } catch (error) {
    if (error.code === 'CONFIG_EXISTS') return { configPath: target, existing: true };
    throw error;
  }
  return { configPath: target, existing: false };
}
