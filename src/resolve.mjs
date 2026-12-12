import { inspectAgentProfiles } from './agents.mjs';
import { capabilityMessage } from './capabilities.mjs';
import { isModelId, loadConfig } from './config.mjs';
import { assertRole, levelConflictMessage } from './roles.mjs';
import { routeRole } from './router.mjs';

function constraints({ model, provider, exclude }) {
  if (model !== undefined && !isModelId(model)) throw new Error('--model 必须是完整的 provider/model ID');
  if (provider !== undefined && (provider.includes('/') || !isModelId(`${provider}/model`))) {
    throw new Error('--provider 必须是单个供应商 ID');
  }
  const names = exclude === undefined ? [] : exclude.split(',').map((name) => name.trim());
  if (names.some((name) => !/^[a-zA-Z0-9_-]+$/.test(name))) throw new Error('--exclude 需要逗号分隔的代理名');
  return new Set(names);
}

export function conflictReason(route) {
  return levelConflictMessage(route.role, route.slot, route.model, route.requestedLevel, route.levels);
}

function profileReason(route, status, issues) {
  if (route.levelStatus === 'conflict') return conflictReason(route);
  if (status === 'synced') return null;
  if (status === 'missing') return `缺少代理档案 ${route.agent}；请检查 troupe sync --dry-run`;
  if (status === 'changed') return `代理档案 ${route.agent} 与当前绑定不一致；请检查 troupe sync --dry-run`;
  if (status === 'unowned') return `同名档案 ${route.agent} 未受管，请先确认归属，不能直接覆盖`;
  return issues.find((issue) => issue.includes(route.agent)) ?? issues[0] ?? `无法核对代理档案 ${route.agent}`;
}

// Resolve only a role's effective bindings. A profile match describes local bytes,
// never the agent registry of a running host or a remote provider's availability.
export function resolveRole(role, { snapshot, configPath, projectDir, includeProject, agentsDir, model, provider, exclude }) {
  assertRole(role);
  const excluded = constraints({ model, provider, exclude });
  const { capabilities, ...capability } = snapshot;
  let source = null;
  const report = (reason, candidates = []) => ({
    role, source, candidates, ok: !reason, reason, capability, hostLoadChecked: false, remoteModelsChecked: false,
  });
  try {
    const { config, hasUser, projectRoles } = loadConfig({
      configPath, projectDir, includeProject, capabilities, role, allowLevelConflicts: true,
    });
    source = projectRoles.includes(role) ? 'project' : 'user';
    if (!hasUser) return report('缺少用户配置；请运行 troupe init 并配置模型绑定');
    if (capability.status !== 'ready') return report(capabilityMessage(capability));
    const routes = routeRole(config, role, capabilities, { allowLevelConflicts: true });
    if (!routes.length) return report(source === 'project' ? `项目未选择 ${role} 的模型` : `角色 ${role} 尚未配置模型`);
    const matches = routes.filter((route) => (!model || route.model === model)
      && (!provider || route.model.split('/', 1)[0] === provider));
    if (!matches.length) return report(`角色 ${role} 没有符合指定模型或供应商的绑定`);
    const selected = matches.filter((route) => !excluded.has(route.agent));
    if (!selected.length) return report(`角色 ${role} 的匹配代理均已排除`);

    const { profiles, issues } = inspectAgentProfiles(role, selected, agentsDir);
    const candidates = selected.map((route) => {
      const profileStatus = profiles[route.agent] ?? 'conflict';
      const reason = profileReason(route, profileStatus, issues);
      const warning = route.levels === null ? '模型档位能力未知，未核实' : null;
      return { ...route, profileStatus, reason, warning };
    });
    // Missing or stale first choices are not an invitation to switch models.
    return report(candidates[0].reason, candidates);
  } catch (error) {
    return report(error.message);
  }
}
