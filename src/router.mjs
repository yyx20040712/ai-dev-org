import { bindingName, readTemplates } from './binding.mjs';
import { inspectCapabilities } from './capabilities.mjs';
import { fail } from './errors.mjs';
import { assertRole, resolveRouteLevel, ROLE_DEFS, ROLE_NAMES } from './roles.mjs';

export { resolveRouteLevel };

function bindingsFor(config, role) {
  assertRole(role);
  if (config.schemaVersion !== 2) fail('配置需要 schemaVersion: 2；旧配置请运行 troupe migrate', 'INVALID_CONFIG');
  const bindings = Object.hasOwn(config.roles, role) ? config.roles[role] : [];
  if (!Array.isArray(bindings)) fail(`角色 ${role} 的绑定必须是数组`, 'INVALID_CONFIG');
  return bindings;
}

function routeFor(config, role, binding, capabilities, options, templates) {
  const slot = binding?.model;
  const definition = typeof slot === 'string' && Object.hasOwn(config.models, slot) && config.models[slot];
  if (!definition) fail(`角色 ${role} 引用了不存在的模型 ${slot}`, 'INVALID_CONFIG');
  if (role === 'vision' && definition.multimodal !== true) {
    fail(`视觉角色只能使用 multimodal=true 的模型：${slot}`, 'INVALID_CONFIG');
  }
  const route = {
    role,
    slot,
    label: definition.label || slot,
    model: definition.model,
    ...resolveRouteLevel(role, binding, definition.model, capabilities, options),
    multimodal: definition.multimodal === true,
    tools: [...ROLE_DEFS[role].tools],
  };
  return { ...route, agent: bindingName(route, templates) };
}

export function routeRole(config, role, capabilities = inspectCapabilities().capabilities, options = {}) {
  const bindings = bindingsFor(config, role);
  if (!bindings.length) return [];
  const templates = readTemplates(role);
  return bindings.map(binding => routeFor(config, role, binding, capabilities, options, templates));
}

export function pickRole(config, role, capabilities) {
  const bindings = bindingsFor(config, role);
  if (!bindings.length) fail(`角色 ${role} 尚未配置模型；请先在面板分配模型`, 'NO_ROUTE');
  return routeFor(config, role, bindings[0], capabilities);
}

export function inventory(config, capabilities = inspectCapabilities().capabilities, options = {}) {
  return ROLE_NAMES.map(role => ({
    role,
    title: ROLE_DEFS[role].title,
    description: ROLE_DEFS[role].description,
    routes: routeRole(config, role, capabilities, options),
  }));
}
