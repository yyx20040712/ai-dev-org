import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fail } from './errors.mjs';
import { inspectCapabilities, isModelId } from './capabilities.mjs';
import { assertRole, levelConflictMessage, resolveRouteLevel, ROLE_NAMES } from './roles.mjs';

export { isModelId };
export const PLUGIN_ROOT = fileURLToPath(new URL('../', import.meta.url));
export const DEFAULT_CONFIG_PATH = path.join(PLUGIN_ROOT, 'config', 'default.json');

// Aliases are embedded in profile, staging and backup filenames.
const MODEL_ALIAS = /^[a-z0-9][a-z0-9-]{0,127}$/;
const SECRET_KEY = /(api[_-]?key|secret|password|authorization|access[_-]?token)/i;
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function isPresetName(name) {
  return typeof name === 'string' && name.length > 0 && name.trim() === name && [...name].length <= 64
    && !/[\p{Cc}\p{Cs}]/u.test(name) && !SECRET_KEY.test(name)
    && !['__proto__', 'prototype', 'constructor'].includes(name);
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

export function assertNoSecrets(value, file) {
  const issues = secretIssues(value);
  if (issues.length) fail(`${file}：${issues.join('；')}`, 'CONFIG_SECRET');
}

export function readJson(file, { optional = false } = {}) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (optional && error.code === 'ENOENT') return null;
    if (error instanceof SyntaxError) fail(`JSON 无法解析：${file}`, 'INVALID_JSON');
    fail(`无法读取配置 ${file}：${error.message}`, 'CONFIG_READ');
  }
}

export function userConfigPath(explicitPath) {
  if (explicitPath) return path.resolve(explicitPath);
  if (process.env.TROUPE_CONFIG) return path.resolve(process.env.TROUPE_CONFIG);
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(base, 'dev-troupe', 'config.json');
}

function unknownFields(issues, at, value, allowed) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) issues.push(`${at} 含未知字段 ${key}`);
  }
}

function checkModels(models, issues) {
  for (const [id, definition] of Object.entries(models)) {
    if (!MODEL_ALIAS.test(id)) issues.push(`模型别名无效（1–128 位小写字母、数字或连字符，不能以连字符开头）：${id}`);
    if (!isObject(definition)) {
      issues.push(`模型 ${id} 必须是对象`);
      continue;
    }
    unknownFields(issues, `模型 ${id}`, definition, ['model', 'multimodal', 'label']);
    if (!isModelId(definition.model)) {
      issues.push(`模型 ${id}.model 必须是可安全写入档案的 provider/model，不含空白、控制字符、双引号、反斜杠或 $`);
    }
    if (definition.multimodal !== undefined && typeof definition.multimodal !== 'boolean') {
      issues.push(`模型 ${id}.multimodal 必须是布尔值`);
    }
    if (definition.label !== undefined && typeof definition.label !== 'string') issues.push(`模型 ${id}.label 必须是字符串`);
  }
}

// Projects and presets both select existing bindings, never model definitions or levels.
function selectBindings(roles, selection, at, issues, onlyRole) {
  const result = {};
  if (!isObject(selection)) {
    issues.push(`${at} 必须是按角色选择模型的对象`);
    return result;
  }
  for (const [role, ids] of Object.entries(selection)) {
    if (!ROLE_NAMES.includes(role)) {
      issues.push(`${at} 含未知角色：${role}`);
      continue;
    }
    const check = !onlyRole || onlyRole === role;
    result[role] = [];
    if (!Array.isArray(ids)) {
      if (check) issues.push(`${at} 的 ${role} 必须是模型别名数组`);
      continue;
    }
    const routes = Array.isArray(roles[role]) ? roles[role] : [];
    const available = new Map(routes.map(route => [route?.model, route]));
    const seen = new Set();
    for (const id of ids) {
      if (typeof id !== 'string') {
        if (check) issues.push(`${at} 的 ${role} 只能指定模型别名`);
      } else if (seen.has(id)) {
        if (check) issues.push(`${at} 的 ${role} 重复引用模型 ${id}`);
      } else if (!available.has(id)) {
        if (check) issues.push(`${at} 的 ${role} 没有用户绑定 ${id}`);
      } else {
        result[role].push(available.get(id));
      }
      seen.add(id);
    }
  }
  return result;
}

function inspectConfig(config, capabilities, { role: onlyRole, allowLevelConflicts = false, existingConflicts } = {}) {
  const conflicts = new Set();
  if (!isObject(config)) return { issues: ['配置顶层必须是对象'], conflicts };
  const issues = secretIssues(config);
  if (config.schemaVersion !== 2) issues.push('schemaVersion 必须为 2；旧用户配置请运行 troupe migrate');
  unknownFields(issues, '配置顶层', config, ['schemaVersion', 'models', 'roles', 'presets']);
  if (!isObject(config.models)) issues.push('models 必须是对象');
  if (!isObject(config.roles)) issues.push('roles 必须是对象');
  const models = isObject(config.models) ? config.models : {};
  const roles = isObject(config.roles) ? config.roles : {};
  checkModels(models, issues);

  for (const [role, routes] of Object.entries(roles)) {
    if (!ROLE_NAMES.includes(role)) {
      issues.push(`未知角色：${role}`);
      continue;
    }
    if (onlyRole && onlyRole !== role) continue;
    if (!Array.isArray(routes)) {
      issues.push(`角色 ${role} 的绑定必须是数组`);
      continue;
    }
    const seen = new Set();
    for (const binding of routes) {
      if (!isObject(binding) || typeof binding.model !== 'string') {
        issues.push(`角色 ${role} 的绑定必须是含模型别名 model 的对象`);
        continue;
      }
      const id = binding.model;
      unknownFields(issues, `角色 ${role} 模型 ${id}`, binding, ['model', 'level']);
      if (seen.has(id)) issues.push(`角色 ${role} 重复引用模型 ${id}`);
      seen.add(id);
      if (!Object.hasOwn(models, id) || !isObject(models[id])) {
        issues.push(`角色 ${role} 引用了不存在的模型 ${id}`);
        continue;
      }
      if (role === 'vision' && models[id].multimodal !== true) issues.push(`视觉角色只能使用 multimodal=true 的模型：${id}`);
      const { model } = models[id];
      let resolution;
      try {
        resolution = resolveRouteLevel(role, binding, model, capabilities, { allowLevelConflicts: true });
      } catch (error) {
        if (error.code !== 'INVALID_CONFIG') throw error;
        issues.push(error.message);
        continue;
      }
      if (resolution.levelStatus !== 'conflict') continue;
      const key = JSON.stringify([role, id, model, resolution.requestedLevel]);
      conflicts.add(key);
      if (!allowLevelConflicts && !existingConflicts?.has(key)) {
        issues.push(levelConflictMessage(role, id, model, resolution.requestedLevel, resolution.levels));
      }
    }
  }
  if (config.presets !== undefined) {
    if (!isObject(config.presets)) issues.push('presets 必须是对象');
    else for (const [name, selection] of Object.entries(config.presets)) {
      if (!isPresetName(name)) issues.push(`组合名无效：${name}`);
      selectBindings(roles, selection, `组合 ${name}`, issues, onlyRole);
    }
  }
  return { issues, conflicts };
}

export function validateConfig(config, capabilities = inspectCapabilities().capabilities, options) {
  return inspectConfig(config, capabilities, options).issues;
}

function assertNoIssues(issues) {
  if (issues.length) fail(`配置无效：\n- ${issues.join('\n- ')}`, 'INVALID_CONFIG');
}

export function assertValidConfig(config, capabilities, options) {
  assertNoIssues(validateConfig(config, capabilities, options));
  return config;
}

export function readDefaultConfig() {
  return readJson(DEFAULT_CONFIG_PATH);
}

function assertUserLayer(value, file) {
  assertNoSecrets(value, file);
  if (!isObject(value)) fail(`${file}：配置顶层必须是对象`, 'INVALID_CONFIG');
  if (value.schemaVersion !== 2) fail(`${file}：schemaVersion 必须为 2；旧用户配置请运行 troupe migrate`, 'INVALID_CONFIG');
}

function readLayer(file) {
  const value = readJson(file, { optional: true });
  if (value === null && !fs.existsSync(file)) return null;
  if (!isObject(value)) fail(`${file}：配置顶层必须是对象`, 'INVALID_CONFIG');
  return value;
}

// Undefined reads the package; null disables defaults. A pinned snapshot is never edited.
function defaultLayer(defaults = readDefaultConfig()) {
  if (defaults === null) return null;
  if (!isObject(defaults)) fail('defaults 必须是随包默认配置的对象', 'INVALID_CONFIG');
  assertUserLayer(defaults, DEFAULT_CONFIG_PATH);
  return defaults;
}

// Only maps are layered. A binding array or a model definition is replaced as a unit.
function mergeUserLayer(base, user, file) {
  if (user === null) return structuredClone(base);
  assertUserLayer(user, file);
  const merged = { ...base, ...user };
  for (const key of ['models', 'roles', 'presets']) {
    if (isObject(base?.[key]) && isObject(user[key])) merged[key] = { ...base[key], ...user[key] };
  }
  return structuredClone(merged);
}

function findProjectPath(projectDir) {
  const candidate = dir => path.join(dir, '.zcode', 'dev-troupe.json');
  const resolved = path.resolve(projectDir);
  if (!fs.existsSync(resolved)) return candidate(resolved);
  // Follow the physical directory tree, including for an explicit symlinked --project.
  const start = fs.realpathSync(resolved);
  for (let dir = start; ; dir = path.dirname(dir)) {
    const file = candidate(dir);
    if (fs.existsSync(file)) return file;
    // .git is a file in a linked worktree or a submodule.
    if (fs.lstatSync(path.join(dir, '.git'), { throwIfNoEntry: false }) || path.dirname(dir) === dir) return candidate(start);
  }
}

export function loadConfig({
  configPath, projectDir = process.cwd(), includeProject = true, defaults,
  capabilities = inspectCapabilities().capabilities, allowLevelConflicts = false, role,
} = {}) {
  if (role !== undefined) assertRole(role);
  const userPath = userConfigPath(configPath);
  const user = readLayer(userPath);
  const userConfig = mergeUserLayer(defaultLayer(defaults), user, userPath);
  assertValidConfig(userConfig, capabilities, { allowLevelConflicts, role });
  const projectPath = includeProject && projectDir ? findProjectPath(projectDir) : null;
  const project = projectPath ? readLayer(projectPath) : null;
  const config = structuredClone(userConfig);
  if (project) {
    assertNoSecrets(project, projectPath);
    const issues = [];
    if (project.schemaVersion !== 2) issues.push('项目配置的 schemaVersion 必须为 2');
    unknownFields(issues, '项目配置', project, ['schemaVersion', 'roles']);
    const selected = selectBindings(config.roles, project.roles, '项目配置 roles', issues, role);
    assertNoIssues(issues);
    Object.assign(config.roles, selected);
    // Presets refer to the full user role set, not the project's subset.
    delete config.presets;
  }
  return {
    config, userConfig, sources: { defaultPath: DEFAULT_CONFIG_PATH, userPath, projectPath },
    hasUser: user !== null, hasProject: project !== null, projectRoles: Object.keys(project?.roles ?? {}),
  };
}

function writeConfigFile(config, target, { createOnly = false } = {}) {
  const directory = path.dirname(target);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  try {
    if (fs.lstatSync(target).isSymbolicLink()) fail(`拒绝写入符号链接配置：${target}`, 'UNSAFE_CONFIG');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const temporary = path.join(directory, `.${path.basename(target)}.${randomUUID()}.tmp`);
  const backupTemporary = `${temporary}.bak`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    if (createOnly) {
      try {
        fs.linkSync(temporary, target);
      } catch (error) {
        if (error.code === 'EEXIST') fail(`配置已存在：${target}`, 'CONFIG_EXISTS');
        throw error;
      }
    } else {
      if (fs.existsSync(target)) {
        fs.copyFileSync(target, backupTemporary, fs.constants.COPYFILE_EXCL);
        fs.renameSync(backupTemporary, `${target}.bak`);
      }
      fs.renameSync(temporary, target);
    }
  } finally {
    fs.rmSync(temporary, { force: true });
    fs.rmSync(backupTemporary, { force: true });
  }
  return target;
}

// Migration preview and writes validate the same snapshot, without consulting a project.
export function assertValidUserConfig(config, configPath, { capabilities, defaults, allowLevelConflicts = false } = {}) {
  if (!isObject(config)) fail('配置顶层必须是对象', 'INVALID_CONFIG');
  const merged = mergeUserLayer(defaultLayer(defaults), config, configPath);
  return assertValidConfig(merged, capabilities, { allowLevelConflicts });
}

export function writeUserConfig(config, configPath, options = {}) {
  const target = userConfigPath(configPath);
  assertValidUserConfig(config, target, options);
  return writeConfigFile(config, target, { createOnly: options.createOnly });
}

// Keep sparse user files sparse. An existing conflict is bound to the exact role,
// alias, full model and selected level. Only an explicit model replacement may
// opt into preserving levels that become newly unsupported.
export function updateUserConfig({
  configPath, mutate, capabilities = inspectCapabilities().capabilities, defaults,
  allowExistingLevelConflicts = false, allowLevelConflicts = false,
} = {}) {
  const target = userConfigPath(configPath);
  const base = defaultLayer(defaults);
  const current = readLayer(target) ?? base;
  assertUserLayer(current, target);
  const existingConflicts = allowExistingLevelConflicts && !allowLevelConflicts
    ? inspectConfig(mergeUserLayer(base, current, target), capabilities, { allowLevelConflicts: true }).conflicts
    : undefined;
  const next = structuredClone(current);
  mutate(next);
  const merged = mergeUserLayer(base, next, target);
  assertValidConfig(merged, capabilities, { allowLevelConflicts, existingConflicts });
  writeConfigFile(next, target);
  return next;
}

export function initConfig({ configPath, capabilities, defaults } = {}) {
  const target = userConfigPath(configPath);
  if (fs.existsSync(target)) return { configPath: target, existing: true };
  const initial = defaultLayer(defaults);
  try {
    writeUserConfig(initial, target, { createOnly: true, capabilities, defaults: initial });
  } catch (error) {
    if (error.code === 'CONFIG_EXISTS') return { configPath: target, existing: true };
    throw error;
  }
  return { configPath: target, existing: false };
}
