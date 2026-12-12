# DevTroupe 开发剧团

DevTroupe 是 ZCode 的轻量开发协作插件。`/dev-troupe` 由主控按目标安排调研、规划、规划审核、实现、实现审核和视觉验收，不要求每项任务都经过六岗。**面板管理用户模型和路由，CLI 核对本地档案，ZCode 负责实际派发。**

需要 ZCode 与 Node.js 20+，无第三方运行依赖。

## 从面板开始

1. 在插件市场添加分发仓（`dev-troupe`），或开发仓的 `plugins/` 目录（`dev-troupe-workspace`），安装后新建任务。旧版升级请先看下一节。
2. 输入 `/dev-troupe 打开配置面板`，从 ZCode 会话后台启动，访问启动器返回的本地 URL。终端也可在插件根目录运行 `node src/panel-launcher.mjs --no-browser`。示例中的 `troupe` 可替换为 `node bin/troupe.mjs` 或主控打印的 CLI 绝对路径。
3. 在**模型库**中添加模型：从候选中选取或输入完整 `provider/model`，指定别名、显示名和使用岗位。只有你确认支持图片输入的模型才能分配给视觉岗。模型库中的编辑会影响该别名关联的所有岗位，换模需重新确认图片能力。
4. 在**六岗总览**查看各岗首选、备选数量和档案状态。点岗位编辑路由：拖动手柄排序，拖入删除区移除；也可聚焦手柄按方向键或 Delete。每条路由独立选档，删除再添加不恢复旧档位。**路由组合**保存六岗的顺序，不复制模型或档位；应用时保留后来新增的绑定在末尾。
5. 点**同步代理**核对写入、移除和冲突，确认后才改代理目录。新档案尚未在本会话出现时新建会话。试用 `/dev-troupe 请用调研岗核对 README 中的 Node 版本要求，返回位置，不改代码。`

**问号**集中说明首次配置、状态含义、岗位职责和操作方法。岗位剧场是可正放、倒放的工作示例，不是实时任务进度；面板不调用远程模型。

## 从 7.x 升级

1. **更新插件前先停止旧面板**。在旧页面点「关闭」，或用旧安装副本的 `troupe panel status` 查看实例，再 `troupe panel stop [--instance ID]`。有多个实例时按归属逐个明确停止。关闭标签页不等于停服；未确认退出时先核实，早期未登记面板按原启动方式停止。
2. 在原市场刷新并更新插件，新建任务，使用新版启动器返回的地址。源码、市场缓存和安装副本是不同目录，不热替换旧页面。
3. **只预览，不自动改文件。** 在面板查看「迁移预览」，或运行 `troupe migrate --json`。确认后用面板「备份并迁移」或 `troupe migrate --apply`。转换会备份原用户配置到相邻 `.bak`。后续编辑会更新该备份，若需长期保留请另存。
4. 迁移只处理用户配置：将旧 `slots`、角色 `level`、`slotLevels` 折叠为有序绑定，将旧 `reviewer` 分为两种审核岗，`auto` 转为未选。检查未启用项、现存档位冲突等提示；修复冲突后再同步。旧项目文件需按下节重写为偏好，不自动覆盖项目或把项目模型写到用户目录。
5. 运行 `troupe sync --dry-run` 或查看面板同步预览。首次同步会备份并清理清单中已过期的受管代理，改用带绑定指纹的名称。确认后执行 `troupe sync`，新建会话。脚本迁移到 `resolve`，不硬编码旧名或使用 `reviewer` 别名。

## 配置与生效范围

用户配置：`${XDG_CONFIG_HOME:-~/.config}/dev-troupe/config.json`。可用 `TROUPE_CONFIG` 或 `--config FILE` 指定。`troupe init` 只创建空的 v2 配置，不覆盖已有文件。完整示例见 [config/example.json](config/example.json)。

```json
{
  "schemaVersion": 2,
  "models": {
    "primary": { "model": "provider-a/model-a", "label": "规划模型" },
    "alternate": { "model": "provider-b/model-b", "multimodal": true }
  },
  "roles": {
    "planner": [{ "model": "primary", "level": "high" }, { "model": "alternate" }],
    "vision": [{ "model": "alternate" }]
  }
}
```

`models` 的键是别名（1–128 位小写字母、数字、连字符，首位不是连字符）；值里的 `model` 是完整模型 ID。`roles` 数组中的 `model` 引用别名，顺序即优先级，空数组停用该岗。`presets` 是命名的岗位顺序表。不要在配置中保存账号、密钥或服务地址。

**项目偏好**：CLI 从工作目录或 `--project DIR` 就近查找 `.zcode/dev-troupe.json`，不越过仓库根目录；`--no-project` 跳过。项目只能筛选和重排用户已为同一岗位定义的绑定，不能添加模型、改档位或跨岗借用绑定。省略的岗位沿用用户设置，空数组停用。以下配置只让该项目的规划岗使用 `alternate`：

```json
{ "schemaVersion": 2, "roles": { "planner": ["alternate"] } }
```

面板和 `sync` **始终依据用户层**，不论当前项目如何排序。项目和单次任务约束不会改写通用代理。任务可指定完整模型 ID 或供应商，范围不匹配时不放宽限制。

| 改动 | 对下一次新派工的影响 |
| --- | --- |
| 排序、切换顺序组合、改显示名、调整项目偏好 | 重新解析即可；相同绑定不重写档案。 |
| 增删岗位绑定、更换模型、实际档位、工具、契约或模板变化 | 查看同步差异，确认更新；新绑定在本会话不可见时新建会话。 |
| 同一子任务澄清或续跑 | 使用原实例的 `agentId`，不因路由变更而重派。 |

代理名称包含岗位、别名和短内容指纹。`已同步` 指磁盘档案、清单与期望绑定一致，不证明宿主会话已经加载，也不等于账号可用或上游在线。配置主文件和档案备份分开：默认代理目录 `~/.zcode/agents/`，清单 `.dev-troupe.json`，覆盖备份在 `~/.zcode/archive/`。可用 `--agents-dir DIR`、`TROUPE_AGENTS_DIR`、`--backup-dir DIR` 隔离。遇到未登记的同名文件，先查清归属，不批量删除 `ops-*`；同步失败按实际恢复信息核对清单和备份。

## 能力来源与档位

- **未指定**：请求 `high`。已知不支持 `high` 时档案不写 `thoughtLevel`，不猜其他档。
- **冲突**：已选档位被撤销，保留原值并列出可选项。逐条改档或恢复默认；冲突不应阻止查看无关岗位。全量同步须先处理阻断项。
- **未知**：来源健康但缺少明确声明，保留原有值并标为未核实，不新增未经核实的档位。模型目录不是远程可用性证明。
- **来源不可用**：界面可读、不可写。查看问号中的原因，从当前 ZCode 环境重新启动或修复显式目录。`resolve` 不把不可用来源当作默认 `high` 派工。

显式 `TROUPE_MODEL_CATALOG` 指向脱敏能力 JSON，优先于宿主。例如：

```json
{ "provider-a/model-a": { "levels": ["low", "high"] }, "provider-b/model-b": { "levels": [] } }
```

空数组表示已知无档。没有显式目录时，使用宿主提供的活动 v1 配置 `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` 和 `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE`。不要把宿主凭据文件当作可分享的目录。桌面未获宿主注入时，优先复用同构建、同目标的合适面板，冷启动可读取 `~/.zcode/dev-troupe/panel/model-catalog.json`。这是最近成功宿主启动的脱敏快照，不是实时探活。健康空投影会清掉陈旧档位；缺少有效来源时显示只读状态。

## CLI 与协作

| 命令 | 用途 |
| --- | --- |
| `init` / `migrate [--apply]` | 创建新配置 / 预览或确认迁移。 |
| `list` / `route ROLE` / `pick ROLE` | 查看六岗 / 路由及档位 / 仅预览首选名称。 |
| `resolve ROLE --json` | 解析新派工的有效候选、来源、档案状态与原因，不替主控派工。 |
| `sync [--dry-run]` / `doctor` | 预览或应用用户档案差异 / 核对用户档案及项目偏好。 |
| `workflow list` / `workflow show ID` | 查看 `quick-fix`、`feature`、`visual-change`。 |
| `workflow plan ID [--resolve] [--from STEP] [--to STEP]` | 按含首尾步骤的区间只读排练，可显示实际本地候选；不写入或派发。 |
| `panel [--port PORT]` / `panel status` / `panel stop [--instance ID]` | 在 127.0.0.1 前台启动、查询或停止已登记实例。 |

```bash
troupe resolve planner --provider provider-a --json
troupe resolve planner --model provider-b/model-b --json
troupe workflow plan feature --from plan --to plan-review --resolve --json
```

`resolve` 的 `--exclude` 接受逗号分隔的已试代理名，不是实例 ID。不要因为首选缺档或未加载就切换供应商。允许回退时先核对原运行和产物，避免重复写入；空回执不等于限流。恢复主会话可用宿主 `--resume <sessionId>`，不代表子任务完成。参见[派工与恢复规则](commands/dev-troupe.md)。

规划审核只质询当前版方案。正式按计划派工需该版 `PASS` **及独立的实施授权**。实现审核按需核对实际 diff 和验证，不能替主控验收。缺少关键证据是 `BLOCKED`，已证实阻断问题才是 `FAIL`。默认提供简短结论和证据，需结构化交接时使用[岗位契约](src/roles.mjs)；有实质争议再针对争议点核验，不固定双审或多数投票。

## 启动与验证

桌面脚本 `panel/start.sh`、`panel/start.bat` 共用 Node 启动器。默认首选端口 8787，以实际返回值为准。`TROUPE_PANEL_PORT` 设端口，`TROUPE_NODE` 设 Node，`TROUPE_PANEL_LOG` 设日志，`TROUPE_OPEN` 设浏览器打开器，`DT_PANEL_NOBROWSER=1` 或 `--no-browser` 只启动不打开。关闭网页不停止面板；「开启」仅重连原实例，不能冷启动。实例协调数据保存在 `~/.zcode/dev-troupe/panel`。

在完整源码的插件根目录执行：

```bash
npm run verify
npm run test:workbench
npm run test:panel-browser
npm pack --dry-run
```

浏览器检查要求 Node 22+ 和无头 Chromium，可用 `CHROME`、`CHROMIUM` 或 Playwright 浏览器缓存。使用临时配置与代理目录，追加 `-- --output DIR` 可保存截图。分发包不包含开发脚本和测试。
