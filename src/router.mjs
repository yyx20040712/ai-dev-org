import { loadCapabilities } from './capabilities.mjs';
import { expandReviewerRoles } from './config.mjs';
import { assertRole, resolveRouteLevel, ROLE_DEFS, ROLE_NAMES } from './roles.mjs';

export { resolveRouteLevel };

export function routeRole(config, role, capabilities = loadCapabilities()) {
  role = assertRole(role);
  const roleConfig = expandReviewerRoles(config.roles)?.[role] ?? { slots: [] };
  return (roleConfig.slots ?? []).map((slotId) => {
    const slot = config.slots[slotId];
    if (!slot) throw new Error(`角色 ${role} 引用了不存在的槽位 ${slotId}`);
    return {
      role,
      slot: slotId,
      agent: `ops-${role.replaceAll('_', '-')}-${slotId}`,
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
  config = { ...config, roles: expandReviewerRoles(config.roles) };
  return ROLE_NAMES.map((role) => ({
    role,
    title: ROLE_DEFS[role].title,
    description: ROLE_DEFS[role].description,
    routes: routeRole(config, role, capabilities),
  }));
}
