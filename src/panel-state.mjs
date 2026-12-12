import { previewAgents } from './agents.mjs';
import { capabilityMessage, isLevelToken } from './capabilities.mjs';
import { isModelId, isPresetName, loadConfig, readJson, updateUserConfig } from './config.mjs';
import { migrateConfig } from './migration.mjs';
import { assertRole, levelConflictMessage, ROLE_NAMES } from './roles.mjs';
import { inventory } from './router.mjs';

function readUserLayer(options) {
  try {
    const { config, hasUser } = loadConfig({ ...options, includeProject: false, allowLevelConflicts: true });
    return { config, hasUser, migration: null };
  } catch (error) {
    // Only the panel may display legacy files. Never weaken the normal v2 loader
    // or mistake a malformed v2 file for a migration candidate.
    if (error.code !== 'INVALID_CONFIG') throw error;
    const version = readJson(options.configPath)?.schemaVersion;
    if (version !== undefined && version !== 1) throw error;
    const { config, warnings } = migrateConfig({ ...options, apply: false });
    return { config, hasUser: true, migration: { warnings } };
  }
}

// Keep the exact config that supplied the preview for a sync under the target locks.
// It is private to the server; only the projected state is sent to the page.
export function readPanelData(options, agentsDir, { capabilities, modelIds = Object.keys(capabilities), ...capability }) {
  const { config, hasUser, migration } = readUserLayer({ ...options, capabilities });
  const ready = capability.status === 'ready';
  // A missing source cannot establish a binding. A missing config is not an
  // instruction to remove everything in an existing agents directory.
  const preview = ready && hasUser ? previewAgents({ config, agentsDir, capabilities }) : {
    generated: 0, unchanged: 0, written: [], removed: [], profiles: {}, manifestChanged: false,
    revision: 'unavailable', issues: [hasUser ? capabilityMessage(capability) : '用户配置不存在'],
  };
  const levelsFor = (model) => capabilities[model]?.levels ?? null;
  const state = {
    configPath: options.configPath, hasUser,
    capability: { ...capability, message: capability.status === 'ready' ? null : capabilityMessage(capability) },
    catalog: modelIds.map((model) => ({ model, levels: levelsFor(model) })),
    slots: Object.entries(config.models).map(([id, entry]) => ({ id, ...entry, levels: levelsFor(entry.model) })),
    roles: inventory(config, capabilities, { allowLevelConflicts: true }).map(({ role, title, description, routes }) => ({
      role, title, description,
      routes: routes.map(({ slot, agent, model, label, multimodal, level, requestedLevel, levels, levelStatus }) => ({
        slot, model, label, multimodal, requestedLevel, levels,
        ...(ready && hasUser ? { agent, level, levelStatus, profileStatus: preview.profiles[agent] }
          : { agent: null, level: null, levelStatus: 'unavailable', profileStatus: 'unavailable' }),
      })),
    })),
    presets: config.presets ?? {}, preview, migration,
  };
  return { config, state };
}

function setOrder(layer, role, ids) {
  assertRole(role);
  if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string')) throw new Error('slots 必须是模型别名数组');
  const previous = new Map((layer.roles?.[role] ?? []).map((binding) => [binding.model, binding]));
  (layer.roles ??= {})[role] = ids.map((model) => previous.get(model) ?? { model });
  // A preset never creates a binding. A removed binding loses its level and all
  // references in this role, even if the same model is later added again.
  const kept = new Set(ids);
  for (const preset of Object.values(layer.presets ?? {})) {
    if (preset[role]) preset[role] = preset[role].filter((id) => kept.has(id));
  }
}

function setLevel(layer, { role, slot, level }, capabilities) {
  assertRole(role);
  const binding = layer.roles?.[role]?.find(({ model }) => model === slot);
  if (!binding) throw new Error(`角色 ${role} 没有该模型绑定`);
  if (level === null) {
    delete binding.level;
    return;
  }
  if (!isLevelToken(level)) throw new Error('无效思考档位');
  const { model } = layer.models[slot];
  const levels = capabilities[model]?.levels;
  if (!levels) throw new Error(`角色 ${role} 模型 ${slot}（${model}）的思考档位未知，无法保存`);
  if (!levels.includes(level)) throw new Error(levelConflictMessage(role, slot, model, level, levels));
  binding.level = level;
}

function editModel(layer, { action, id, model, label, multimodal, roles }) {
  if (!['add', 'update', 'remove'].includes(action)) throw new Error('未知模型操作');
  if (typeof id !== 'string' || !id) throw new Error('必须指定模型别名');
  const models = layer.models ??= {};
  const previous = Object.hasOwn(models, id) ? models[id] : null;
  if (action === 'add' && previous) throw new Error(`模型别名已存在：${id}`);
  if (action !== 'add' && !previous) throw new Error(`不存在的模型别名：${id}`);
  if (action === 'remove') {
    delete models[id];
    roles = [];
  } else {
    if (!isModelId(model)) throw new Error('模型 ID 必须是完整的 provider/model');
    const next = { ...previous, model };
    if (previous?.model !== model) delete next.multimodal;
    if (multimodal !== undefined) next.multimodal = multimodal;
    if (label === '') delete next.label;
    else if (label !== undefined) next.label = label;
    layer.models = { ...models, [id]: next };
  }
  if (roles === undefined) return;
  if (!Array.isArray(roles) || new Set(roles).size !== roles.length) throw new Error('roles 必须是无重复的角色数组');
  roles.forEach(assertRole);
  for (const role of ROLE_NAMES) {
    const ids = (layer.roles?.[role] ?? []).map((binding) => binding.model);
    const assign = roles.includes(role);
    if (assign !== ids.includes(id)) setOrder(layer, role, assign ? [...ids, id] : ids.filter((item) => item !== id));
  }
}

function editPreset(layer, { action, name }) {
  if (!isPresetName(name)) throw new Error('组合名称无效');
  const presets = layer.presets ??= {};
  if (action === 'save') {
    if (Object.hasOwn(presets, name)) throw new Error(`组合已存在：${name}`);
    presets[name] = Object.fromEntries(ROLE_NAMES.map((role) => [role, (layer.roles?.[role] ?? []).map((item) => item.model)]));
    return;
  }
  if (!Object.hasOwn(presets, name)) throw new Error(`组合不存在：${name}`);
  if (action === 'remove') {
    delete presets[name];
    return;
  }
  if (action !== 'apply') throw new Error('未知组合操作');
  for (const [role, ids] of Object.entries(presets[name])) {
    if (!ids.length) continue;
    const bindings = new Map(layer.roles[role].map((item) => [item.model, item]));
    const first = ids.map((id) => bindings.get(id));
    for (const id of ids) bindings.delete(id);
    layer.roles[role] = [...first, ...bindings.values()];
  }
}

export function editPanelConfig(kind, body, config, options) {
  // Only a deliberate full-ID replacement may make an existing selection invalid.
  // Keep that selection visible as a conflict instead of silently downgrading it.
  const replacing = kind === 'model' && body.action === 'update' && typeof body.id === 'string'
    && Object.hasOwn(config.models, body.id) && config.models[body.id].model !== body.model;
  updateUserConfig({
    ...options, allowExistingLevelConflicts: true, allowLevelConflicts: replacing,
    mutate(layer) {
      switch (kind) {
        case 'order': return setOrder(layer, body.role, body.slots);
        case 'level': return setLevel(layer, body, options.capabilities);
        case 'model': return editModel(layer, body);
        case 'preset': return editPreset(layer, body);
        default: throw new Error('未知配置操作');
      }
    },
  });
}
