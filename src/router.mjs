import { isLevelToken, loadCapabilities } from './capabilities.mjs';
import { fail } from './errors.mjs';
import { assertRole, AUTO_LEVEL, isRequestedLevel, ROLE_DEFS, ROLE_NAMES } from './roles.mjs';

export function resolveRouteLevel(role, roleConfig, slotId, model, capabilities = loadCapabilities()) {
  const requestedLevel = Object.hasOwn(roleConfig.slotLevels ?? {}, slotId)
    ? roleConfig.slotLevels[slotId] : (roleConfig.level === undefined ? AUTO_LEVEL : roleConfig.level);
  const capability = typeof model === 'string' && Object.hasOwn(capabilities, model) ? capabilities[model] : undefined;
  const levels = capability ? [...capability.levels] : null;
  if (!isRequestedLevel(requestedLevel)) fail(`角色 ${role} 槽位 ${slotId} 的 level 无效`, 'INVALID_CONFIG');
  if (requestedLevel === AUTO_LEVEL) {
    const candidate = capability?.defaultLevel;
    const level = isLevelToken(candidate) && levels.includes(candidate) ? candidate : null;
    return { requestedLevel, level, levels, levelStatus: 'auto' };
  }
  if (levels && !levels.includes(requestedLevel)) {
    fail(`角色 ${role} 槽位 ${slotId}（${model}）不支持档位 ${requestedLevel}；可选：${[AUTO_LEVEL, ...levels].join(', ')}`, 'INVALID_CONFIG');
  }
  return { requestedLevel, level: requestedLevel, levels, levelStatus: levels === null ? 'unverified' : 'explicit' };
}

export function routeRole(config, role, capabilities = loadCapabilities()) {
  assertRole(role);
  const roleConfig = config.roles?.[role] ?? { slots: [] };
  return (roleConfig.slots ?? []).map((slotId) => {
    const slot = config.slots[slotId];
    if (!slot) throw new Error(`角色 ${role} 引用了不存在的槽位 ${slotId}`);
    return {
      role,
      slot: slotId,
      agent: `ops-${role}-${slotId}`,
      label: slot.label || slotId,
      model: slot.model,
      ...resolveRouteLevel(role, roleConfig, slotId, slot.model, capabilities),
      multimodal: slot.multimodal === true,
      tools: [...ROLE_DEFS[role].tools],
    };
  });
}

export function pickRole(config, role, capabilities) {
  const [first] = routeRole(config, role, capabilities);
  if (!first) {
    const error = new Error(`角色 ${role} 尚未配置模型；请运行 troupe init 或编辑用户配置`);
    error.code = 'NO_ROUTE';
    throw error;
  }
  return first;
}

export function inventory(config, capabilities = loadCapabilities()) {
  return ROLE_NAMES.map((role) => ({
    role,
    title: ROLE_DEFS[role].title,
    description: ROLE_DEFS[role].description,
    routes: routeRole(config, role, capabilities),
  }));
}
