import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bindingName, readTemplates } from './binding.mjs';
import { capabilityMessage, inspectCapabilities, isLevelToken, isModelId } from './capabilities.mjs';
import { assertValidConfig } from './config.mjs';
import { inventory } from './router.mjs';
import { levelConflictMessage, ROLE_DEFS } from './roles.mjs';
import { fail, TroupeError } from './errors.mjs';

const MANIFEST_NAME = '.dev-troupe.json';
const YAML_TYPED_WORD = /^(?:y|n|yes|no|on|off|true|false|null)$/i;
const MANAGED_AGENT = /^ops-(research|planner|plan-reviewer|executor|implementation-reviewer|reviewer|vision)-[a-z0-9][a-z0-9-]*\.md$/;
const digest = data => createHash('sha256').update(data).digest('hex');

export function defaultAgentsDir() {
  return process.env.TROUPE_AGENTS_DIR || path.join(os.homedir(), '.zcode', 'agents');
}

// Validated model IDs contain a slash; concrete levels start with a letter.
// Preserve plain legacy scalars unless YAML would read syntax or a typed word.
function modelOrLevelScalar(value) {
  return /^[A-Za-z0-9_][A-Za-z0-9_.+/:-]*$/.test(value) && !value.endsWith(':') && !YAML_TYPED_WORD.test(value)
    ? value : JSON.stringify(value);
}

export function renderAgent(route, roleTemplate, resultTemplate) {
  if (!isModelId(route.model)) fail('档案 model 必须是有效的 provider/model', 'INVALID_CONFIG');
  if (route.level != null && !isLevelToken(route.level)) fail('档案 thoughtLevel 无效', 'INVALID_CONFIG');
  if (!Object.hasOwn(ROLE_DEFS, route.role) || typeof route.agent !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(route.agent)) {
    fail('档案角色或 name 无效', 'INVALID_CONFIG');
  }
  const definition = ROLE_DEFS[route.role];
  const tools = route.tools ?? definition.tools;
  if (!Array.isArray(tools) || tools.some(tool => typeof tool !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]*$/.test(tool))) {
    fail('档案 tools 无效', 'INVALID_CONFIG');
  }
  const model = modelOrLevelScalar(route.model);
  const thoughtLevel = route.level == null ? '' : `thoughtLevel: ${modelOrLevelScalar(route.level)}\n`;
  const values = {
    role: route.role, title: definition.title, agent: route.agent, model: route.model, level: route.level ?? '',
    tools: tools.join(', '), color: definition.color, contract: JSON.stringify(definition.contract, null, 2),
  };
  const body = `${roleTemplate.trim()}\n\n${resultTemplate.trim()}`.replace(/\{\{([^{}\n]+)\}\}/g, (_, key) => {
    if (!Object.hasOwn(values, key)) fail(`角色模板存在未知占位符：${route.role}`, 'INVALID_TEMPLATE');
    return values[key];
  });
  return `---\nname: ${route.agent}\ndescription: ${definition.description}\ntools: ${values.tools}\ncolor: ${definition.color}\nmodel: ${model}\n${thoughtLevel}---\n\n${body}\n`;
}

function buildDocuments(items, templateDir, conflicts) {
  const documents = new Map();
  for (const { role, routes } of items) {
    if (!routes.length) continue;
    const templates = readTemplates(role, templateDir);
    for (const route of routes) {
      // Derive the name and the rendered bytes from the same template snapshot.
      const agent = bindingName(route, templates);
      if (route.levelStatus === 'conflict') {
        conflicts.set(`${agent}.md`, levelConflictMessage(role, route.slot, route.model, route.requestedLevel, route.levels));
        continue;
      }
      documents.set(`${agent}.md`, renderAgent({ ...route, agent }, templates.roleTemplate, templates.resultTemplate));
    }
  }
  return documents;
}

export function expectedAgentDocuments(config, templateDir, capabilities) {
  return buildDocuments(inventory(config, capabilities), templateDir);
}

// Do not follow links, including broken links, or open a special file as text.
function readEntry(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return { kind: 'missing', revision: 'missing' };
  if (stat.isSymbolicLink()) return { kind: 'link', revision: `link:${digest(fs.readlinkSync(file, 'buffer'))}` };
  if (!stat.isFile()) return { kind: 'other', revision: 'other' };
  const bytes = fs.readFileSync(file);
  return { kind: 'file', bytes, revision: digest(bytes) };
}

function readOwnedManifest(entry, file) {
  if (entry.kind === 'missing') return new Set();
  let data;
  if (entry.kind === 'file') {
    try { data = JSON.parse(entry.bytes.toString('utf8')); }
    catch { fail(`代理生成清单无法解析：${file}`, 'INVALID_AGENT_MANIFEST'); }
  }
  if (data?.version !== 1 || !Array.isArray(data.owned)
    || data.owned.some(name => typeof name !== 'string' || !name || name === '.' || name === '..' || /[\\/\0]/.test(name))
    || new Set(data.owned).size !== data.owned.length) {
    fail(`代理生成清单无效：${file}`, 'INVALID_AGENT_MANIFEST');
  }
  return new Set(data.owned);
}

// This is the only diff. The public preview contains no document bytes, paths
// to backups, Error objects or internal maps. Only blockers go into its issues.
function inspectAgents({ config, agentsDir = defaultAgentsDir(), capabilities, templateDir } = {}) {
  if (!config) fail('sync 需要已加载配置', 'CONFIG_REQUIRED');
  if (capabilities === undefined) {
    const snapshot = inspectCapabilities();
    if (snapshot.status !== 'ready') fail(capabilityMessage(snapshot), 'CAPABILITY_UNAVAILABLE');
    capabilities = snapshot.capabilities;
  }
  assertValidConfig(config, capabilities, { allowLevelConflicts: true });
  const items = inventory(config, capabilities, { allowLevelConflicts: true });
  return inspectDocuments(items, agentsDir, { templateDir });
}

// Resolved candidates are a selection, never a proposed replacement for the manifest.
export function inspectAgentProfiles(role, routes, agentsDir = defaultAgentsDir()) {
  return inspectDocuments([{ role, routes }], agentsDir, { profilesOnly: true });
}

function inspectDocuments(items, agentsDir, { templateDir, profilesOnly }) {
  const target = path.resolve(agentsDir);
  const conflicts = new Map();
  const documents = buildDocuments(items, templateDir, conflicts);
  const manifestFile = path.join(target, MANIFEST_NAME);
  const manifest = readEntry(manifestFile);
  const entries = new Map([[MANIFEST_NAME, manifest]]);
  const blockers = [];
  let owned;
  try { owned = readOwnedManifest(manifest, manifestFile); }
  catch (error) { blockers.push(error); }

  const profiles = {};
  const written = [];
  const removed = [];
  let unchanged = 0;
  const relevant = new Set([...documents.keys(), ...conflicts.keys()]);
  if (!profilesOnly) {
    for (const name of owned ?? []) if (MANAGED_AGENT.test(name)) relevant.add(name);
  }
  for (const name of [...relevant].sort()) {
    const current = readEntry(path.join(target, name));
    entries.set(name, current);
    const agent = name.slice(0, -3);
    if (conflicts.has(name)) {
      profiles[agent] = 'conflict';
      blockers.push(new TroupeError(conflicts.get(name), 'INVALID_CONFIG'));
    } else if (current.kind === 'missing') {
      if (!documents.has(name)) continue;
      profiles[agent] = 'missing';
      written.push(name);
    } else if (!owned) {
      profiles[agent] = 'conflict';
    } else if (!owned.has(name)) {
      profiles[agent] = 'unowned';
      blockers.push(new TroupeError(`未登记的同名代理已存在：${name}；请先移走或重命名该档案`, 'AGENT_NAME_CONFLICT'));
    } else if (current.kind !== 'file') {
      if (documents.has(name)) profiles[agent] = 'conflict';
      blockers.push(new TroupeError(`受管代理不是普通文件，拒绝覆盖或移除：${name}`, 'UNSAFE_AGENT'));
    } else if (!documents.has(name)) {
      removed.push(name);
    } else if (current.bytes.equals(Buffer.from(documents.get(name)))) {
      profiles[agent] = 'synced';
      unchanged++;
    } else {
      profiles[agent] = 'changed';
      written.push(name);
    }
  }

  const issues = blockers.map(error => error.message);
  if (profilesOnly) return { profiles, issues };
  let manifestIssue;
  if (manifest.kind === 'missing') manifestIssue = '缺少代理生成清单；请运行 troupe sync';
  else if (owned && !conflicts.size) {
    const missing = [...documents.keys()].filter(name => !owned.has(name));
    const extra = [...owned].filter(name => !documents.has(name));
    if (missing.length || extra.length) manifestIssue = `代理生成清单与配置不一致：missing=${missing.join(',') || '无'} extra=${extra.join(',') || '无'}`;
  }
  // Even two consecutive 'changed' states can represent different local edits.
  const revision = digest(JSON.stringify([...entries].map(([name, entry]) => [name, entry.revision])));
  const preview = {
    generated: documents.size, written, unchanged, profiles, revision,
    // A blocked route has no valid replacement: never advertise its old binding as disposable.
    removed: blockers.length ? [] : removed, issues, manifestChanged: !!manifestIssue,
  };
  return { target, documents, entries, blockers, manifestIssue, preview };
}

export function previewAgents(options) {
  return inspectAgents(options).preview;
}

export function doctorAgents(config, agentsDir = defaultAgentsDir(), capabilities) {
  const { target, preview, manifestIssue } = inspectAgents({ config, agentsDir, capabilities });
  const issues = [...preview.issues];
  for (const [agent, status] of Object.entries(preview.profiles)) {
    if (status === 'missing') issues.push(`缺少代理：${agent}.md`);
    if (status === 'changed') issues.push(`代理与配置不一致：${agent}.md；请运行 troupe sync`);
  }
  if (manifestIssue) issues.push(manifestIssue);
  return { issues, warnings: [], expected: preview.generated, agentsDir: target };
}

function makeBackupDir(target, backupDir) {
  if (!backupDir) {
    const archive = path.join(os.homedir(), '.zcode', 'archive');
    fs.mkdirSync(archive, { recursive: true });
    return fs.mkdtempSync(path.join(archive, `troupe-agents-${new Date().toISOString().replaceAll(':', '-')}-`));
  }
  const directory = path.resolve(backupDir);
  fs.mkdirSync(directory, { recursive: true });
  if (fs.realpathSync(directory) === fs.realpathSync(target)) fail('备份目录不能是代理目录', 'INVALID_BACKUP_DIR');
  return directory;
}

function fileIdentity(file) {
  const { dev, ino } = fs.lstatSync(file, { bigint: true });
  return `${dev}:${ino}`;
}

function restore({ target, documents, entries }, progress, staging, published) {
  const failures = [];
  for (const name of [...progress.written, ...progress.removed].reverse()) {
    const file = path.join(target, name);
    const old = path.join(staging, `${name}.old`);
    try {
      if (!documents.has(name)) fs.linkSync(old, file); // never replace a concurrent creation
      else {
        if (fileIdentity(file) !== published.get(name) || readEntry(file).revision !== digest(documents.get(name))) {
          throw new Error('提交后已被外部改动');
        }
        if (entries.get(name).kind === 'missing') fs.unlinkSync(file);
        else fs.renameSync(old, file);
      }
    } catch (error) { failures.push(`${name}：${error.message}`); }
  }
  return failures;
}

export function syncAgents(options = {}) {
  const plan = inspectAgents(options);
  const { target, documents, entries, blockers, preview } = plan;
  if (blockers.length) throw blockers[0];
  const { generated, written, removed, unchanged, manifestChanged } = preview;
  const progress = { written: [], removed: [], backupDir: null, backedUp: [] };
  const result = () => ({ agentsDir: target, generated, unchanged, ...progress });
  if (!written.length && !removed.length && !manifestChanged) return result();

  const file = name => path.join(target, name);
  const check = (name, source = file(name)) => {
    if (readEntry(source).revision !== entries.get(name).revision) fail(`同步期间档案已更改：${name}`, 'AGENT_CHANGED');
  };
  const published = new Map();
  let staging;
  try {
    fs.mkdirSync(target, { recursive: true });
    staging = fs.mkdtempSync(path.join(target, '.dev-troupe-'));
    const staged = name => path.join(staging, `${name}.new`);
    for (const name of written) fs.writeFileSync(staged(name), documents.get(name), { flag: 'wx' });
    if (manifestChanged) {
      const manifest = { version: 1, owned: [...documents.keys()].sort() };
      fs.writeFileSync(staged(MANIFEST_NAME), `${JSON.stringify(manifest, null, 2)}\n`, { flag: 'wx' });
    }

    // Keep rollback links on the target filesystem; the durable backup may be elsewhere.
    const originals = [...written.filter(name => entries.get(name).kind === 'file'), ...removed];
    if (originals.length) progress.backupDir = makeBackupDir(target, options.backupDir);
    for (const name of originals) {
      const old = path.join(staging, `${name}.old`);
      fs.linkSync(file(name), old);
      check(name, old); // verify the actual link before copying it to the backup
      const backup = path.join(progress.backupDir, name);
      const existing = readEntry(backup);
      // An exact backup from a rolled-back attempt is safe to reuse on retry.
      if (existing.kind === 'missing') fs.copyFileSync(old, backup, fs.constants.COPYFILE_EXCL);
      else if (existing.revision !== entries.get(name).revision) fail(`同名备份已存在：${backup}`, 'BACKUP_CONFLICT');
      progress.backedUp.push(name);
    }

    check(MANIFEST_NAME);
    for (const name of written) {
      published.set(name, fileIdentity(staged(name)));
      check(name);
      if (entries.get(name).kind === 'missing') fs.linkSync(staged(name), file(name));
      else fs.renameSync(staged(name), file(name));
      progress.written.push(name);
    }
    for (const name of removed) {
      check(name);
      fs.unlinkSync(file(name));
      progress.removed.push(name);
    }
    check(MANIFEST_NAME);
    if (manifestChanged) fs.renameSync(staged(MANIFEST_NAME), file(MANIFEST_NAME));
  } catch (error) {
    const failures = restore(plan, progress, staging, published);
    if (staging && !failures.length) {
      try { fs.rmSync(staging, { recursive: true, force: true }); }
      catch (cleanup) { failures.push(cleanup.message); }
    }
    const recovery = failures.length ? `需人工恢复：${failures.join('；')} staging=${staging}` : '已回滚本次变更，可重试';
    error.message = `sync 未完成：${error.message}\n恢复信息：${recovery} backupDir=${progress.backupDir || '(无)'} written=${progress.written.join(',') || '(无)'} removed=${progress.removed.join(',') || '(无)'}`;
    error.syncProgress = { ...progress, rollbackErrors: failures };
    throw error;
  }
  try { fs.rmSync(staging, { recursive: true, force: true }); }
  catch (error) { fail(`同步已提交，需手动清理暂存目录 ${staging}：${error.message}`, 'SYNC_INCOMPLETE'); }
  return result();
}
