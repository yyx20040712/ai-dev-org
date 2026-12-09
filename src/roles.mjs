import { isLevelToken, loadCapabilities } from './capabilities.mjs';
import { fail } from './errors.mjs';

export const AUTO_LEVEL = 'auto';
// A route without a stored level asks for this. It is written only when the
// model is unknown or known to support it; otherwise the route stays unset.
export const DEFAULT_LEVEL = 'high';

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// Legacy shape accepted for the role-wide `level` of 7.3.0 and earlier only.
export function isRequestedLevel(value) {
  return value === AUTO_LEVEL || isLevelToken(value);
}

// slotLevels entries are the only level setting. 7.3.0 and earlier also stored a
// role-wide `level` and an `auto` slot value; they stay readable and are never
// rewritten by a save: a concrete role level applies to the routed slots that have
// no entry of their own (an `auto` slot never inherits it) and `auto` means
// unselected. Input is never mutated; invalid values pass through for validation.
export function migrateRouteLevels(roles) {
  if (!isObject(roles)) return roles;
  const migrated = new Map();
  for (const [role, raw] of Object.entries(roles)) {
    if (!isObject(raw)) {
      migrated.set(role, raw);
      continue;
    }
    const roleLevel = isLevelToken(raw.level) ? raw.level : undefined;
    const stored = isObject(raw.slotLevels) ? raw.slotLevels : null;
    const entries = [];
    if (stored) {
      for (const [slot, value] of Object.entries(stored)) {
        if (value !== AUTO_LEVEL && value !== null) entries.push([slot, value]);
      }
    }
    if (roleLevel !== undefined) {
      for (const slot of Array.isArray(raw.slots) ? raw.slots : []) {
        if (!Object.hasOwn(stored ?? {}, slot)) entries.push([slot, roleLevel]);
      }
    }
    const next = { ...raw };
    delete next.level;
    if (stored || entries.length) next.slotLevels = Object.fromEntries(entries);
    migrated.set(role, next);
  }
  return Object.fromEntries(migrated);
}

export function levelConflictMessage(role, slotId, model, requestedLevel, levels) {
  return `角色 ${role} 槽位 ${slotId}（${model}）不支持档位 ${requestedLevel}；可选：${levels.join(', ') || '无'}`;
}

// roleConfig must be in route form (migrateRouteLevels): only slotLevels is read.
// With allowLevelConflicts a selected level the model does not offer is reported as
// a conflict instead of failing; invalid tokens and everything else still fail.
export function resolveRouteLevel(role, roleConfig, slotId, model, capabilities = loadCapabilities(), { allowLevelConflicts = false } = {}) {
  const has = Object.hasOwn(roleConfig.slotLevels ?? {}, slotId);
  const selected = has ? roleConfig.slotLevels[slotId] : undefined;
  if (has && !isLevelToken(selected)) fail(`角色 ${role} 槽位 ${slotId} 的 level 无效`, 'INVALID_CONFIG');
  const requestedLevel = selected ?? DEFAULT_LEVEL;
  const capability = typeof model === 'string' && Object.hasOwn(capabilities, model) ? capabilities[model] : undefined;
  const levels = capability ? [...capability.levels] : null;
  if (selected === undefined) {
    // Never guess another level for a model known to lack the default.
    if (levels !== null && !levels.includes(DEFAULT_LEVEL)) return { requestedLevel, level: null, levels, levelStatus: 'unset' };
    return { requestedLevel, level: DEFAULT_LEVEL, levels, levelStatus: 'default' };
  }
  if (levels && !levels.includes(selected)) {
    if (allowLevelConflicts) return { requestedLevel, level: null, levels, levelStatus: 'conflict' };
    fail(levelConflictMessage(role, slotId, model, selected, levels), 'INVALID_CONFIG');
  }
  return { requestedLevel, level: selected, levels, levelStatus: levels === null ? 'unverified' : 'explicit' };
}

function reviewRole(title, description, location) {
  return {
    title, description,
    tools: ['Read', 'Glob', 'Grep', 'Bash', 'Write', 'Edit'],
    color: 'yellow',
    contract: {
      status: 'PASS | FAIL | BLOCKED',
      questions: [{ question: '仍需澄清的问题', blocking: true }],
      findings: [{ ...location, kind: 'defect | suggestion', impact: '实际影响', recommendation: '最小修复建议' }],
      checks: [{ command: '实际命令或检查', status: 'passed | failed | not_run', result: '真实结果摘要' }],
    },
  };
}

export const ROLE_DEFS = Object.freeze({
  research: {
    title: '调研',
    description: '检索代码或资料，可用本地命令和小实验核验，区分事实、来源与推断。',
    tools: ['Read', 'Glob', 'Grep', 'WebFetch', 'WebSearch', 'Bash', 'Write', 'Edit'],
    color: 'cyan',
    contract: {
      summary: '一句话结论',
      facts: [{ statement: '已核实事实或明确标注的推断', evidence: 'path:line 或可访问 URL', kind: 'fact | inference' }],
      sources: ['实际查阅的路径或 URL'],
      uncertainties: ['仍不确定、缺失或无法核验的事项'],
    },
  },
  planner: {
    title: '规划',
    description: '为复杂或高风险改动比较方案并给出可执行建议，可用检索和小实验验证判断。',
    tools: ['Read', 'Glob', 'Grep', 'Bash', 'Write', 'Edit'],
    color: 'blue',
    contract: {
      recommendation: '推荐方案及理由',
      steps: ['按实施顺序排列的动作'],
      files: ['预计影响的文件或目录'],
      verification: ['与风险相称的验证方式'],
      risks: ['主要风险、需求冲突或待用户决定事项'],
    },
  },
  plan_reviewer: reviewRole('规划审核', '实现前独立检查计划假设、范围和验收条件，提出开放问题并标明是否阻断。', { reference: '计划假设、章节或步骤' }),
  executor: {
    title: '实现',
    description: '在明确范围内实现、测试并如实报告偏差。',
    tools: ['Read', 'Glob', 'Grep', 'Write', 'Edit', 'Bash', 'BashOutput', 'KillShell'],
    color: 'green',
    contract: {
      summary: '完成内容概述',
      changedFiles: [{ path: '实际变更路径', summary: '该文件的变化' }],
      tests: [{ command: '实际命令或检查', status: 'passed | failed | not_run', result: '真实结果摘要' }],
      failures: ['实际失败及原因；没有则为空数组'],
      unresolved: ['未解决事项；没有则为空数组'],
    },
  },
  implementation_reviewer: reviewRole('实现审核', '对照计划和实际改动独立检查正确性、回归风险和验证缺口，不修改实现。', { path: '相关路径', line: 1 }),
  vision: {
    title: '视觉',
    description: '根据实际渲染图像检查视觉结果，可调用既有渲染入口，不猜测未提供的画面。',
    tools: ['Read', 'Glob', 'Grep', 'Bash', 'Write', 'Edit'],
    color: 'magenta',
    contract: {
      status: 'PASS | FAIL | BLOCKED',
      findings: [{ region: '页码、区域或 DOM 线索', issue: '观察到的问题', kind: 'defect | suggestion', recommendation: '最小修复建议' }],
      checks: ['实际查看的图像、区域和验收判据'],
    },
  },
});

export const ROLE_NAMES = Object.freeze(Object.keys(ROLE_DEFS));

export function assertRole(role) {
  if (role === 'reviewer') return 'implementation_reviewer';
  if (!ROLE_NAMES.includes(role)) {
    const error = new Error(`未知角色：${role || '(未提供)'}；可选：${ROLE_NAMES.join(', ')}`);
    error.code = 'UNKNOWN_ROLE';
    throw error;
  }
  return role;
}
