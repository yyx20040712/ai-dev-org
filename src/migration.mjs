import { isLevelToken } from './capabilities.mjs';
import { assertNoSecrets, assertValidUserConfig, readJson, userConfigPath, writeUserConfig } from './config.mjs';
import { fail } from './errors.mjs';
import { ROLE_NAMES } from './roles.mjs';

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const invalid = reason => fail(`旧配置无效：${reason}`, 'INVALID_CONFIG');
const reviewRoles = ['plan_reviewer', 'implementation_reviewer'];

function checkFields(value, at, allowed) {
  if (!isObject(value)) invalid(`${at} 必须是对象`);
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) invalid(`${at} 含未知字段 ${key}`);
  }
}

function checkLegacyRole(role, stored) {
  if (stored === null) return;
  checkFields(stored, role, ['slots', 'level', 'slotLevels']);
  if (stored.slots !== undefined && (!Array.isArray(stored.slots) || stored.slots.some(id => typeof id !== 'string'))) {
    invalid(`${role}.slots 必须是模型别名数组`);
  }
  if (stored.slotLevels != null && !isObject(stored.slotLevels)) invalid(`${role}.slotLevels 必须是对象`);
  for (const level of [stored.level, ...Object.values(stored.slotLevels ?? {})]) {
    if (level != null && level !== 'auto' && !isLevelToken(level)) invalid(`${role} 的 level 无效`);
  }
}

function convertRole(role, inherited, stored, warnings) {
  if (stored === null) return [];
  const { slots = [], level } = { ...inherited, ...stored };
  // An explicit null clears a legacy override; auto suppresses the role-wide level.
  const overrides = stored?.slotLevels === null ? {} : { ...inherited?.slotLevels, ...stored?.slotLevels };
  if (!slots.length && isLevelToken(level)) warnings.push(`角色 ${role} 未启用，已丢弃角色级档位 ${level}`);
  for (const [id, value] of Object.entries(overrides)) {
    if (value !== null && !slots.includes(id)) warnings.push(`角色 ${role} 未启用模型 ${id}，已丢弃档位 ${value}`);
  }
  return slots.map(model => {
    const override = Object.hasOwn(overrides, model) ? overrides[model] : undefined;
    const selected = override ?? level;
    return isLevelToken(selected) ? { model, level: selected } : { model };
  });
}

function stripDeletions(value) {
  if (!isObject(value)) return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([, child]) => child !== null)
    .map(([key, child]) => [key, stripDeletions(child)]));
}

function convertLegacy(raw, warnings) {
  if (raw?.schemaVersion !== undefined && raw.schemaVersion !== 1) invalid('仅支持 schemaVersion 1 或无版本的旧配置');
  checkFields(raw, '顶层', ['schemaVersion', 'slots', 'roles']);
  const { slots = {}, roles = {} } = raw;
  if (!isObject(slots) || !isObject(roles)) invalid('slots 和 roles 必须是对象');
  for (const [role, stored] of Object.entries(roles)) {
    if (role !== 'reviewer' && !ROLE_NAMES.includes(role)) invalid(`未知角色：${role}`);
    checkLegacyRole(role, stored);
  }
  const config = { schemaVersion: 2, models: stripDeletions(slots), roles: {} };
  for (const role of ROLE_NAMES) {
    const inherited = reviewRoles.includes(role) ? roles.reviewer : undefined;
    if (inherited === undefined && !Object.hasOwn(roles, role)) continue;
    config.roles[role] = convertRole(role, inherited, roles[role], warnings);
  }
  return config;
}

export function migrateConfig({ configPath, apply = false, capabilities, defaults } = {}) {
  const target = userConfigPath(configPath);
  const raw = readJson(target);
  assertNoSecrets(raw, target);
  const warnings = [];
  const changed = raw?.schemaVersion !== 2;
  const config = changed ? convertLegacy(raw, warnings) : raw;
  const applied = changed && apply === true;
  const options = { capabilities, defaults, allowLevelConflicts: true };
  if (applied) writeUserConfig(config, target, options);
  else assertValidUserConfig(config, target, options);
  return { changed, applied, configPath: target, config, warnings, backupPath: applied ? `${target}.bak` : null };
}
