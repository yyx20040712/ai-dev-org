import fs from 'node:fs';
import { initConfig, loadConfig, userConfigPath } from './config.mjs';
import { migrateConfig } from './migration.mjs';
import { capabilityMessage, inspectCapabilities } from './capabilities.mjs';
import { doctorAgents, defaultAgentsDir, previewAgents, syncAgents } from './agents.mjs';
import { conflictReason, resolveRole } from './resolve.mjs';
import { panelTargets, withTargetLocks } from './panel-runtime.mjs';
import { inventory, pickRole, routeRole } from './router.mjs';
import { listWorkflows, loadWorkflow, planWorkflow } from './workflow.mjs';

const HELP = `DevTroupe 开发剧团 · 主控做导演，六岗按需上场

用法：troupe <命令> [参数]

  init                        创建空用户配置；已有配置不覆盖
  migrate [--apply]           预览旧用户配置迁移；加 --apply 才备份并写入
  doctor                      检查全部用户档案及项目偏好，不实测远程模型
  list                        列出六个角色及其有效模型顺序
  route <role>                只读查看角色顺序和档位诊断
  pick <role>                 仅预览首选代理名，不核对档案
  resolve <role> [--model <完整ID>] [--provider <ID>] [--exclude <已试代理名,代理名>] --json
                              只读核对有序候选和本地档案，不确认宿主加载
  sync [--dry-run]            只按用户配置同步本机档案；加 --dry-run 只预览
  workflow list               列出可选工作流模板
  workflow show <id>          查看一个工作流模板
  workflow plan <id> [--resolve] [--from <步骤>] [--to <步骤>] [--json]
                              只读排练（含起止步骤），可附本地候选，不派发
  panel [--port <端口>]        前台启动本机配置面板，不自动打开浏览器
  panel status                查看本机已登记面板实例状态
  panel stop [--instance <ID>] 停止已登记的面板实例

通用参数：
  --config <文件>              指定用户配置（或设置 TROUPE_CONFIG）
  --project <目录>             读取该目录的 .zcode/dev-troupe.json
  --no-project                 不读取项目偏好
  --agents-dir <目录>          指定代理生成目录（默认 ~/.zcode/agents）
  --backup-dir <目录>          指定 sync 的覆盖备份目录
  --json                       输出 JSON
  --version                    输出插件版本
  --help                       显示本帮助
`;

const VALUE_FLAGS = new Set([
  '--config', '--project', '--agents-dir', '--backup-dir', '--port', '--instance',
  '--model', '--provider', '--exclude', '--from', '--to',
]);
const BOOLEAN_FLAGS = new Set(['--json', '--no-project', '--help', '--version', '--dry-run', '--apply', '--resolve']);
const FLAG_SCOPES = {
  apply: 'migrate', 'dry-run': 'sync', model: 'resolve', provider: 'resolve', exclude: 'resolve',
  resolve: 'workflow plan', from: 'workflow plan', to: 'workflow plan',
};

function parseArgs(argv) {
  const options = { _: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (VALUE_FLAGS.has(argument)) {
      const value = argv[++index];
      if (!value || value.startsWith('--')) throw new Error(`${argument} 缺少值`);
      if (Object.hasOwn(options, argument.slice(2))) throw new Error(`重复参数：${argument}`);
      options[argument.slice(2)] = value;
    } else if (BOOLEAN_FLAGS.has(argument)) options[argument.slice(2)] = true;
    else if (argument.startsWith('-')) throw new Error(`未知参数：${argument}`);
    else options._.push(argument);
  }
  const [command, action] = options._;
  const scope = command === 'workflow' ? `workflow ${action}` : command;
  for (const [flag, required] of Object.entries(FLAG_SCOPES)) {
    if (Object.hasOwn(options, flag) && scope !== required) throw new Error(`未知参数：--${flag}（仅用于 ${required}）`);
  }
  return options;
}

function configOptions(options) {
  return { configPath: options.config, projectDir: options.project, includeProject: !options['no-project'] };
}

function cliCapabilities(injected) {
  if (injected !== undefined) return { status: 'ready', reason: null, source: 'injected', capabilities: injected };
  const { status, reason, source, capabilities } = inspectCapabilities();
  return { status, reason, source, capabilities };
}

function createResolver(options, injected) {
  let snapshot;
  return (role) => resolveRole(role, {
    ...configOptions(options), snapshot: snapshot ??= cliCapabilities(injected), agentsDir: options['agents-dir'],
    model: options.model, provider: options.provider, exclude: options.exclude,
  });
}

function formatLevel(route) {
  if (route.levelStatus === 'unavailable') return route.reason;
  if (route.levelStatus === 'conflict') return `档位冲突：${conflictReason(route)}`;
  if (route.levelStatus === 'explicit') return `已指定 ${route.level}`;
  if (route.levelStatus === 'unverified') return `已指定 ${route.level}（能力未知，未核实）`;
  if (route.levelStatus === 'default') return `默认 ${route.level}${route.levels === null ? '（能力未知，未核实）' : ''}`;
  return route.levels.length ? `未设置：模型不支持 ${route.requestedLevel}` : '模型无档位';
}

function writeResolution(write, report, indent = '') {
  write(`${indent}${report.role} · ${report.source ?? '来源未知'} · 只核对本地档案，不确认宿主加载或远程可用性`);
  if (report.reason) write(`${indent}  阻断：${report.reason}`);
  for (const route of report.candidates) {
    write(`${indent}  ${route.agent} · ${route.model} · ${formatLevel(route)} · ${route.profileStatus}`);
    if (route.reason && route.reason !== report.reason) write(`${indent}    ${route.reason}`);
  }
}

function doctorReport(options, injected) {
  const { capabilities, ...capability } = cliCapabilities(injected);
  const input = { ...configOptions(options), capabilities, allowLevelConflicts: true };
  const issues = [];
  const warnings = [];
  let loaded;
  try {
    loaded = loadConfig(input);
  } catch (error) {
    // Even a broken project preference must not conceal drift in global profiles.
    if (!input.includeProject) throw error;
    loaded = loadConfig({ ...input, includeProject: false });
    issues.push(error.message);
  }
  const { userConfig, projectRoles } = loaded;
  if (!loaded.hasUser) issues.push(`用户配置不存在：${loaded.sources.userPath}；请运行 troupe init`);
  const items = inventory(userConfig, capabilities, { allowLevelConflicts: true });
  const disabledRoles = items.filter((item) => item.routes.length === 0).map((item) => item.role);
  if (disabledRoles.length === items.length) issues.push('所有角色都未配置模型；请先添加至少一个有效绑定');
  let agents = null;
  if (capability.status !== 'ready') issues.push(capabilityMessage(capability));
  else {
    const unknown = new Set(items.flatMap((item) => item.routes.filter((route) => route.levels === null).map((route) => route.model)));
    if (unknown.size) warnings.push(`档位能力未知，未核实：${[...unknown].join(', ')}`);
    agents = doctorAgents(userConfig, options['agents-dir'], capabilities);
    issues.push(...agents.issues);
    warnings.push(...agents.warnings);
  }
  return {
    ok: issues.length === 0,
    capability,
    configPath: loaded.sources.userPath,
    projectOverride: loaded.hasProject ? loaded.sources.projectPath : null,
    projectRoles,
    projectPreferences: Object.fromEntries(projectRoles.map((role) => [role, loaded.config.roles[role].map((binding) => binding.model)])),
    presets: Object.keys(userConfig.presets ?? {}),
    roles: items.map((item) => ({ role: item.role, routes: item.routes.length })),
    disabledRoles,
    agents,
    issues,
    warnings,
    remoteModelsChecked: false,
  };
}

export async function runCli(argv, { stdout = process.stdout, stderr = process.stderr, capabilities: injected } = {}) {
  const write = (text) => stdout.write(`${text}\n`);
  try {
    const options = parseArgs(argv);
    const [command = 'help', role, ...extra] = options._;
    if (command !== 'workflow' && extra.length) throw new Error(`多余参数：${extra.join(' ')}`);
    if (options.version) {
      const manifest = JSON.parse(fs.readFileSync(new URL('../.zcode-plugin/plugin.json', import.meta.url), 'utf8'));
      write(manifest.version);
      return 0;
    }
    if (options.help || command === 'help') {
      write(HELP);
      return 0;
    }

    if (command === 'workflow') {
      const action = role || 'list';
      if (action === 'list') {
        if (extra.length) throw new Error('workflow list 不接受工作流 id');
        const workflows = listWorkflows().map((workflow) => ({
          id: workflow.id,
          title: workflow.title,
          description: workflow.description,
          steps: workflow.steps.length,
        }));
        if (options.json) write(JSON.stringify(workflows, null, 2));
        else for (const workflow of workflows) {
          write(`${workflow.id} · ${workflow.title} · ${workflow.steps} 批`);
          write(`  ${workflow.description}`);
        }
        return 0;
      }
      if (action === 'show' || action === 'plan') {
        const [id, ...remaining] = extra;
        if (!id) throw new Error(`workflow ${action} 需要工作流 id`);
        if (remaining.length) throw new Error(`多余参数：${remaining.join(' ')}`);
        const workflow = loadWorkflow(id);
        if (action === 'show') {
          if (options.json) write(JSON.stringify(workflow, null, 2));
          else {
            write(`${workflow.id} · ${workflow.title}`);
            write(workflow.description);
            for (const step of workflow.steps) {
              write(`  ${step.id} · ${step.role} · dependsOn=${step.dependsOn.join(',') || '无'} · optional=${step.optional}`);
              write(`    时机：${step.when}`);
              write(`    验收：${step.acceptance}`);
            }
          }
        } else {
          const plan = planWorkflow(workflow, {
            from: options.from, to: options.to, resolve: options.resolve ? createResolver(options, injected) : undefined,
          });
          if (options.json) write(JSON.stringify(plan, null, 2));
          else {
            write(`工作流 ${plan.workflow} 的 dry-run 批次计划（未写文件、未派发、未实测远程模型）：`);
            for (const batch of plan.batches) {
              write(`  ${batch.id} · ${batch.role} · ${batch.status}${batch.optional ? ' · 可选' : ''}`);
              if (batch.externalDependencies) write(`    请核实区间外前置步骤：${batch.externalDependencies.join(', ')}`);
              write(`    时机：${batch.when}`);
              write(`    验收：${batch.acceptance}`);
              if (batch.resolution) writeResolution(write, batch.resolution, '    ');
            }
          }
        }
        return 0;
      }
      throw new Error(`未知 workflow 子命令：${action}；可选：list, show, plan`);
    }

    if (command === 'init' || command === 'migrate') {
      if (role) throw new Error(`${command} 不接受位置参数`);
      const configPath = userConfigPath(options.config);
      const operate = () => {
        const snapshot = cliCapabilities(injected);
        const input = { configPath, capabilities: snapshot.capabilities };
        if (command === 'init') return initConfig(input);
        const migration = migrateConfig({ ...input, apply: Boolean(options.apply) });
        if (snapshot.status !== 'ready') migration.warnings.push(capabilityMessage(snapshot));
        return migration;
      };
      const { config } = panelTargets({ configPath, agentsDir: defaultAgentsDir() });
      const result = command === 'migrate' && !options.apply ? operate() : await withTargetLocks([config], operate);
      if (options.json) write(JSON.stringify(result, null, 2));
      else if (command === 'init') {
        write(`${result.existing ? '配置已存在，未覆盖' : '配置已创建'}：${result.configPath}`);
        if (!result.existing) write('当前为空配置；请添加模型和岗位绑定后运行 troupe sync。');
      } else {
        const status = result.applied ? '已迁移用户配置' : result.changed ? '迁移预览（未写入）' : '用户配置无需迁移';
        write(`${status}：${result.configPath}`);
        for (const warning of result.warnings) write(`警告：${warning}`);
        if (result.backupPath) write(`原配置已备份：${result.backupPath}`);
        if (result.changed && !result.applied) {
          write(JSON.stringify(result.config, null, 2));
          write('确认后用 troupe migrate --apply 备份并迁移；不会自动同步代理。');
        }
      }
      return 0;
    }

    if (command === 'resolve') {
      if (!role) throw new Error('resolve 需要角色名');
      const report = createResolver(options, injected)(role);
      if (options.json) write(JSON.stringify(report, null, 2));
      else writeResolution(write, report);
      return report.ok ? 0 : 1;
    }

    if (command === 'list' || command === 'route' || command === 'pick') {
      if (command === 'list' && role) throw new Error('list 不接受角色名');
      if (command !== 'list' && !role) throw new Error(`${command} 需要角色名`);
      const { capabilities, ...capability } = cliCapabilities(injected);
      const diagnostic = { allowLevelConflicts: true };
      const { config } = loadConfig({ ...configOptions(options), capabilities, role, ...diagnostic });
      if (command === 'pick') {
        if (capability.status !== 'ready') throw new Error(capabilityMessage(capability));
        const picked = pickRole(config, role, capabilities);
        write(options.json ? JSON.stringify(picked, null, 2) : picked.agent);
        return 0;
      }
      const items = command === 'list' ? inventory(config, capabilities, diagnostic)
        : [{ role, routes: routeRole(config, role, capabilities, diagnostic) }];
      if (capability.status !== 'ready') {
        // Without a source we cannot derive a reliable level or binding name.
        const reason = capabilityMessage(capability);
        for (const item of items) {
          item.capability = capability;
          item.routes = item.routes.map((route) => ({
            ...route, agent: null, level: null, levelStatus: 'unavailable', capability, reason,
          }));
        }
        if (!items.some((item) => item.routes.length)) stderr.write(`troupe: ${reason}\n`);
      }
      if (options.json) write(JSON.stringify(command === 'list' ? items : items[0].routes, null, 2));
      else for (const item of items) {
        if (command === 'list') write(`${item.role} · ${item.title}`);
        if (!item.routes.length) write('  (未配置)');
        for (const route of item.routes) write(`${command === 'list' ? '  ' : ''}${route.agent ?? route.slot}\t${route.model}\t${formatLevel(route)}`);
      }
      return 0;
    }

    if (command === 'sync') {
      if (role) throw new Error('sync 不接受位置参数');
      const agentsDir = options['agents-dir'] || defaultAgentsDir();
      const configPath = userConfigPath(options.config);
      const dryRun = Boolean(options['dry-run']);
      const operate = () => {
        const snapshot = cliCapabilities(injected);
        if (snapshot.status !== 'ready') throw new Error(capabilityMessage(snapshot));
        const { capabilities } = snapshot;
        const { userConfig, hasUser } = loadConfig({ configPath, includeProject: false, capabilities, allowLevelConflicts: dryRun });
        if (!hasUser) throw new Error(`用户配置不存在：${configPath}；请运行 troupe init`);
        const input = { config: userConfig, capabilities, agentsDir };
        if (dryRun) return { dryRun, agentsDir, ...previewAgents(input) };
        return syncAgents({ ...input, backupDir: options['backup-dir'] });
      };
      const result = dryRun ? operate() : await withTargetLocks(panelTargets({ configPath, agentsDir }), operate);
      if (options.json) write(JSON.stringify(result, null, 2));
      else {
        write(`${dryRun ? '用户层同步预览（未写入）' : '代理目录'}：${result.agentsDir}`);
        write(`生成 ${result.generated} 份；写入 ${result.written.length}，无需变更 ${result.unchanged}，移除 ${result.removed.length}`);
        if (dryRun) {
          for (const name of result.written) write(`  拟写入：${name}`);
          for (const name of result.removed) write(`  拟移除：${name}`);
          if (result.manifestChanged) write('  生成清单需更新');
          for (const issue of result.issues) write(`  阻断：${issue}`);
        }
        if (result.backupDir) write(`覆盖前文件已备份：${result.backupDir}`);
      }
      return result.issues?.length ? 1 : 0;
    }

    if (command === 'doctor') {
      if (role) throw new Error('doctor 不接受位置参数');
      const report = doctorReport(options, injected);
      if (options.json) write(JSON.stringify(report, null, 2));
      else {
        write(`用户配置：${report.configPath}`);
        if (report.presets.length) write(`命名组合：${report.presets.join(', ')}`);
        if (report.projectOverride) {
          write(`项目偏好：${report.projectOverride}（不影响用户档案核对）`);
          for (const [role, ids] of Object.entries(report.projectPreferences)) write(`  ${role}：${ids.join(', ') || '停用'}`);
        }
        if (report.disabledRoles.length < report.roles.length && report.disabledRoles.length) write(`已停用角色：${report.disabledRoles.join(', ')}`);
        write(`远程模型实测：未执行（doctor 只做本地检查）`);
        for (const warning of report.warnings) write(`警告：${warning}`);
        for (const issue of report.issues) write(`问题：${issue}`);
        write(report.ok ? 'OK：配置与代理生成物一致' : `FAIL：${report.issues.length} 项待处理`);
      }
      return report.ok ? 0 : 1;
    }

    if (command === 'panel') {
      const panelOptions = { port: options.port, configPath: options.config, agentsDir: options['agents-dir'] || defaultAgentsDir() };
      const { startForegroundPanel, panelStatus, panelStop } = await import('./panel-launcher.mjs');
      if (role === 'status') {
        const result = await panelStatus(panelOptions);
        if (options.json) write(JSON.stringify(result, null, 2));
        else {
          for (const { instanceId, url, version, sourceStatus, relation } of result.instances) {
            write(`${url} · ${version} · ${sourceStatus} · ${relation} · ${instanceId}`);
          }
          for (const { url, kind } of result.foreign) write(`${url} · ${kind}（当前启动器不管理）`);
          if (!result.instances.length && !result.foreign.length) write('没有运行中的面板');
        }
        return 0;
      }
      if (role === 'stop') {
        const result = await panelStop({ ...panelOptions, instanceId: options.instance });
        if (options.json) write(JSON.stringify(result, null, 2));
        else {
          for (const { port, instanceId } of result.stopped) write(`面板已停止：127.0.0.1:${port} · ${instanceId}`);
          for (const { url } of result.foreign) write(`${url} 不是已登记面板，请按原启动方式停止`);
          if (!result.stopped.length && !result.foreign.length) write('没有可停止的已登记面板');
        }
        return 0;
      }
      if (role) throw new Error('未知 panel 子命令；可选：status, stop');
      const server = await startForegroundPanel({ ...panelOptions, capabilities: injected });
      write(`面板已启动：http://127.0.0.1:${server.address().port} （不会自动打开浏览器；Ctrl+C 停止）`);
      return 0;
    }

    throw new Error(`未知命令：${command}\n\n${HELP}`);
  } catch (error) {
    stderr.write(`troupe: ${error.message}\n`);
    return 1;
  }
}
