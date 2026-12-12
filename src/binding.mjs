import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fail } from './errors.mjs';
import { ROLE_DEFS } from './roles.mjs';

const DEFAULT_TEMPLATES = fileURLToPath(new URL('../templates/agents/', import.meta.url));

export function readTemplates(role, templateDir = DEFAULT_TEMPLATES) {
  if (!Object.hasOwn(ROLE_DEFS, role)) fail(`未知角色：${role}`, 'UNKNOWN_ROLE');
  return {
    roleTemplate: fs.readFileSync(path.join(templateDir, `${role}.md`), 'utf8'),
    resultTemplate: fs.readFileSync(path.join(templateDir, 'result.md'), 'utf8'),
  };
}

// Hash only profile inputs, not selection order, display metadata or plugin version.
// Pass the templates being rendered when generating documents from a snapshot.
export function bindingName(route, templates = readTemplates(route.role)) {
  const { role, slot, model, level } = route;
  if (!Object.hasOwn(ROLE_DEFS, role) || typeof slot !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(slot)) {
    fail(`无效的代理绑定：${role}/${slot}`, 'INVALID_CONFIG');
  }
  const { title, description, color, contract, tools } = ROLE_DEFS[role];
  const profile = {
    role, model, level: level ?? null, tools: route.tools ?? tools, title, description, color, contract,
    roleTemplate: templates.roleTemplate.trim(), resultTemplate: templates.resultTemplate.trim(),
  };
  const fingerprint = createHash('sha256').update(JSON.stringify(profile)).digest('hex').slice(0, 10);
  return `ops-${role.replaceAll('_', '-')}-${slot}-${fingerprint}`;
}
