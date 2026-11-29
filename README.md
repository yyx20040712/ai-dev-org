# DevTroupe 开发剧团

DevTroupe 为 ZCode 生成按角色和模型绑定的子智能体。用 `/dev-troupe` 提交开发任务：小改动由主控直接完成。需要独立意见时，可以在实现前请规划审核岗质询方案，在实现后请实现审核岗检查改动；调研、规划、实现和视觉仍各自独立。CLI 校验配置、代理档案和工作流结构；是否派工、是否回退以及交付是否通过，由主控根据实际证据判断。

## 安装与首次使用

需要 ZCode 和 Node.js 20+，无第三方运行依赖。

1. 在 **插件市场 → 添加 → 添加插件市场** 添加 GitHub 分发仓（市场名 `dev-troupe`），或选择开发仓的 `plugins/` 目录（市场名 `dev-troupe-workspace`）。
2. 在 **个人 → 对应市场** 安装 **DevTroupe 开发剧团**。已安装时，先刷新同一个市场源，再点**更新**；可在 **设置 → 插件** 管理。源码、市场缓存和已安装副本不是同一目录。
3. 新建任务，输入 `/dev-troupe` 和目标。命令会打印安装副本的 CLI 绝对路径，并运行本地 `doctor`。首次使用无路由是预期状态。

以下示例在插件根目录运行；其他目录请用命令打印的 CLI 绝对路径代替 `bin/troupe.mjs`。

```bash
node bin/troupe.mjs init
# 按下节添加本机模型槽位，并分配给需要的岗位
node bin/troupe.mjs route executor --json
node bin/troupe.mjs sync
node bin/troupe.mjs doctor
```

`init` 创建空配置，不覆盖已有文件。`sync` 之后**新建会话**，宿主才会加载新档案。`doctor` 成功只表示本地一致，不证明远程模型已响应。可在新会话试用：`/dev-troupe 请用调研岗核对 README 中的 Node 版本要求，返回文件位置，不修改文件。`

## 何时请哪一个审核岗？

| 岗位 | 给什么输入 | 要什么结果 |
| --- | --- | --- |
| `plan_reviewer` 规划审核 | 本版计划、已定范围、兼容要求和验收条件 | 检验计划的关键假设；把尚需决策的事项作为开放问题交还主控，不代写计划或批准实施。 |
| `implementation_reviewer` 实现审核 | 已同意的计划、改动基线、实际 diff 和验证证据 | 核对实现与承诺，对可复验的偏差给出位置和影响；不直接修代码，也不替主控最终验收。 |

例如，计划只写“清理空值”时，规划审核可以问“现有使用者依赖哪些空值语义，怎样验证兼容？”；如果已明确必须保留 `null`，实现却过滤掉它，实现审核应指出相应代码和失败用例，而不是再问产品是否该保留。两岗都可以自由提问；开放问题与已证实的缺陷分开记录。可以只请求其中一项，小修改无需固定双审。

**从 7.2 及更早版本升级：** 原 `roles.reviewer` 为两岗提供初始槽位顺序和档位。以后可在面板分别配置；原本为空的不会自动启用。旧 `pick reviewer`、`route reviewer` 和旧工作流里的 `reviewer` 指向实现审核。用新版 `sync` 后，清单中的 `ops-reviewer-*` 将备份并替换为 `ops-plan-reviewer-*` 和 `ops-implementation-reviewer-*`；外部脚本应调用 `pick`，不要硬编码旧档名。遇到未登记的同名文件，`sync` 会报冲突而不接管；若上次同步中断，先核对生成清单、备份和冲突文件，保留副本后只移开确认冲突的文件再同步，不要批量删除 `ops-*`。更新市场插件、同步并新建会话；如面板还在运行旧版，关闭旧服务后重开。

## 配置模型和思考档位

用户配置默认位于 `${XDG_CONFIG_HOME:-~/.config}/dev-troupe/config.json`，可用 `TROUPE_CONFIG` 或 `--config FILE` 改写路径。CLI 按默认 → 用户 → 项目 `.zcode/dev-troupe.json` 合并，对象逐字段覆盖，数组整体替换。`--no-project` 跳过项目覆盖。**面板只管理用户层**；希望生成通用档案时用 `sync --no-project`，不要把项目路由意外同步到共用目录。

[完整配置示例](config/example.json)只用占位模型。以 ZCode 实际列出的完整 `provider/model` 填入 `slots.<id>.model`；`label` 供显示。角色 `slots` 数组按首选、备选排列；空数组停用该岗。`vision` 只接受已确认能收图并标为 `multimodal: true` 的槽位。配置不放 API key、token、代理地址或账号凭据。

同岗可以给不同模型使用不同档位。例如，以下是一个**岗位片段**，仅当 `alternate` 模型确实支持 `xhigh` 时使用这个覆盖：

```json
"planner": {
  "slots": ["primary", "alternate"],
  "level": "auto",
  "slotLevels": { "alternate": "xhigh" }
}
```

| 配置 | 写入代理档案的结果 |
| --- | --- |
| 未指定档位或 `auto` | 跟随该模型：有可靠默认值时写入它，否则省略 `thoughtLevel`，由宿主决定。`auto` 本身不是发给模型的档位。 |
| 岗位 `level` | 作为该岗的显式偏好，保留旧配置；不把它当成所有模型的能力清单。 |
| 岗位 `slotLevels.<槽位>` | 优先于岗位值；可单独设 `auto`，删除此项则恢复继承岗位偏好。 |
| 能力未知 | 不猜档，也不偷偷降档。离线保留已有合法显式值，并标注未核实；已知模型不支持的显式值会报错。 |

`route <role> --json` 同时显示请求值、支持集合和解析结果。能力按完整模型 ID 区分；同名模型在不同 provider 下不共用档位。需要可复现的离线环境时，用 `TROUPE_MODEL_CATALOG` 指向**脱敏的能力 JSON**，而不是含凭据的 provider 配置。例如：

```json
{
  "example/text": { "levels": ["standard", "deep"], "defaultLevel": "standard" },
  "example/plain": { "levels": [] }
}
```

空数组表示明确无档，未收录表示未知。`TROUPE_MODEL_CATALOG` 替换自动发现的目录；文件损坏会报错。不指定时，插件只读取 ZCode v1 活动配置中的模型能力：宿主可通过 `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` 和 `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` 指定文件。独立终端没有宿主路径时，只尝试数据目录下的个人 `provider_config.json`，不猜缓存版本；因此独立终端与宿主内显示的已知档位可能不同。不要把含凭据的 provider 文件当脱敏目录共享。

宿主未声明、需要检查服务地址才能判定、或无法安全写入档案的档位，均按未知处理。模型有档位声明不等于账号可用或上游在线；遇到不一致，应修正本地能力来源，而不是自动尝试或静默降档。

## CLI 与配置面板

| 命令 | 用途 |
| --- | --- |
| `init` / `doctor` | 创建用户空配置 / 核对配置和档案。 |
| `list` / `route ROLE` / `pick ROLE` | 查看六岗 / 列出该岗完整顺序和档位 / 只取首选代理名。`pick` 不探活。 |
| `sync` | 在 `~/.zcode/agents/` 生成 `ops-<role>-<slot>.md`，更新 `.dev-troupe.json` 清单。覆盖或移除前备份，只清理清单登记的过期受管档案。 |
| `panel [--port PORT]` | 在 `127.0.0.1` 启动面板，默认端口 8787，不自动开浏览器。 |
| `workflow list` / `workflow show ID` / `workflow plan ID` | 列出、查看或展开 `quick-fix`、`feature`、`visual-change`。`plan` 仅输出计划，不执行、不写文件。 |

`--json` 输出机器可读结果；`--project DIR` 选择项目目录，`--agents-dir DIR` 隔离生成与检查，`--backup-dir DIR` 指定覆盖备份。默认档案备份在 `~/.zcode/archive/`。`--help` 列出完整参数。

面板中选择岗位，拖动手柄调整路由，拖入底部删除区移除；键盘可用方向键排序、Delete 移除。修改顺序或档位后点**重新生成代理**，再新建会话。界面不运行模型、不展示工作流进度。由 agent 启动时使用后台进程并返回 URL。

桌面启动器 `panel/start.sh`（Linux/macOS/Bash）和 `panel/start.bat`（Windows）会复用已有服务，否则在后台启动，再打开默认浏览器。Shell 版支持 `TROUPE_PANEL_PORT`、`TROUPE_OPEN`、`TROUPE_NODE` 和 `TROUPE_PANEL_LOG`；旧 `--design editorial|instrument|blueprint` 参数仍可用，均进入同一面板。Windows 版依赖 Node 和系统 curl，可传端口；日志在 `%TEMP%\dev-troupe-panel.log`，测试可用 `DT_PANEL_NOBROWSER=1` 不开浏览器。

## 协作与开发验证

中断后从 ZCode 历史记录恢复原会话；CLI 可用 `--resume <sessionId>`。这会恢复上下文，不代表中断前的写入或子任务已经完成。[续跑与快照规则](commands/dev-troupe.md#中断恢复与可选工作流)说明如何核对并继续；不用为普通小任务另建检查点。六岗返回简要结论和一个角色专属 JSON；[角色定义](src/roles.mjs)与[共享结果模板](templates/agents/result.md)是字段和格式的依据。回执本身不会触发返工或自动验收。

仅在完整源码的插件根目录运行：

```bash
npm run verify               # Node 单测、manifest、资源和市场条目
npm run test:panel-browser   # 独立的无头 Chromium/CDP 检查，需 Node 22+
npm pack --dry-run           # 发布白名单
```

无头检查用临时配置和代理目录，支持 `CHROME`、`CHROMIUM`、Playwright 浏览器缓存或独立 `TROUPE_PANEL_CDP_URL`；加 `-- --output DIR` 可保留截图。纯净分发仓来自包白名单和根级市场清单，不含源码测试或开发脚本。
