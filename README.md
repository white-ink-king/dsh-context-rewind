# dsh-context-rewind

[![CI](https://github.com/white-ink-king/dsh-context-rewind/actions/workflows/ci.yml/badge.svg)](https://github.com/white-ink-king/dsh-context-rewind/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node.js >= 22](https://img.shields.io/badge/node-%3E%3D%2022-339933)

给 DeepSeek Harness（DSH）用的**可审计上下文回溯**插件与 Skill（当前版本 `0.3.0`）：

- **精准定位**：按会话事件 `seq` 查看轮次、稳定边界、工具调用与历史决策，支持紧凑提纲；
- **搜索与只读抽取**：先用关键词/正则定位，再按单条 / 范围 / 类型抽取历史消息与工具记录，不改变会话或文件；正则有长度与复杂度限制、时间预算和取消信号；
- **分支式回退**：从任意稳定边界 fork 出新会话，保留原会话作为不可变历史；
- **事务式文件回退**：把工作区恢复到该边界对应的快照，带覆盖校验、漂移检测、安全检查点、隔离、回滚日志与中断恢复；
- **一步式回退**：用户明确确认后，`context_rewind` 可在一个调用内完成 prepare → branch → restore；
- **可治理存储**：内容寻址的共享树/blob、检查点轻量索引、保留策略与存储报告；快照扫描带元数据缓存，避免重复读取未变化文件。

## 目录

- [功能](#功能)
- [安装](#安装)
- [使用流程](#使用流程)
- [六个工具](#六个工具)
- [配置](#配置)
- [行为与边界](#行为与边界)
- [数据目录与治理](#数据目录与治理)
- [基准](#基准)
- [开发与测试](#开发与测试)
- [发布](#发布)
- [故障排查](#故障排查)
- [安全](#安全)

## 功能

| 能力 | 说明 |
| --- | --- |
| 会话谱系 | 记录父会话、分支会话和切点 `cutSeq`，支持祖先/分支内定位 |
| 只读历史定位与抽取 | `context_history_outline` / `context_history_search` / `context_history_extract`，不写入任何文件；提纲支持 `compact=true` |
| 回退计划 | `context_rewind_prepare` 生成只读计划：边界、丢弃范围、检查点覆盖、差异与漂移预览、外部副作用清单 |
| 分支 + 退役 | `context_rewind_commit phase=branch` 通过宿主 `sessionController.fork` 创建分支，旧会话标记 retired |
| 文件回退 | `context_rewind_commit phase=restore` 在分支会话中恢复目标快照；支持冲突拒绝与显式覆盖 |
| 一步式回退 | `context_rewind` 在确认后一次完成 prepare → branch → restore；分支成功但恢复失败时返回分支 id 与重试指引 |
| 去重存储 | 内容寻址的不可变工作区树与文件 blob 由多个快照共享；同一会话工作区未变化时检查点复用已有快照；检查点列表使用可重建的轻量索引 |
| 自动快照 | 顶部会话的 session 事件自动快照，以及每个可变顶层工具调用前/后的快照与覆盖记录 |
| 故障恢复 | 恢复/回滚通过带 `started` / `done` / `reversed` 记录的 v2 事务日志管理；启动时恢复未完成恢复事务、补全或回滚中途中断的分支创建，清理已完成计划的残留标记 |
| 安全防护 | 扫描、恢复与回滚拒绝符号链接/联接点越界；目标根与数据目录关系校验；隔离区路径校验；中断现场保留 |
| Skill | 插件激活时自动注册内置 `context-rewind` 技能（`skills/context-rewind/SKILL.md`），告诉模型何时以及如何按流程调用工具 |

## 安装

要求在 DSH `>=0.2.2-rc.5 <0.4.0`、Node.js `>=22` 上运行。插件为纯 ESM，无第三方运行时依赖。

### 从 GitHub Release 安装（推荐）

在 DSH 的插件管理器（如 `plugin_manager` 的 `install_bundle`）中安装本插件，目标填 GitHub Release 附件地址：

```text
https://github.com/white-ink-king/dsh-context-rewind/releases/download/v0.3.0/dsh-context-rewind-0.3.0.tgz
```

或手动在 profile（例如 `~/.dsh/profiles/desktop`）中编辑：

1. 把 `dsh-context-rewind` 加入 `package.json` 的 `dependencies`，使用 Release tarball 或 Git tag 规格：
   ```json
   "dsh-context-rewind": "https://github.com/white-ink-king/dsh-context-rewind/releases/download/v0.3.0/dsh-context-rewind-0.3.0.tgz"
   ```
   或：
   ```json
   "dsh-context-rewind": "github:white-ink-king/dsh-context-rewind#v0.3.0"
   ```
2. 把 `dsh-context-rewind` 加入 `dsh.profile.bundles`。
3. 在该 profile 目录安装依赖（`pnpm install` 或插件管理器触发的安装），重启或重载 DSH。

`cordis.patch.yml` 会向 profile 插入插件条目：

```yaml
- insert:
    - id: context-rewind
      name: dsh-context-rewind
```

安装后在 profile 的 `cordis.patch.yml` 中可覆盖配置：

```yaml
- id: context-rewind
  name: dsh-context-rewind
  config:
    failurePolicy: block
    maxFileBytes: 33554432
    extraRoots: []
```

### 从本地源码开发安装

克隆仓库后，在 profile 的 `package.json` 中使用链接依赖（把 `<REPO_ROOT>` 换成绝对路径）：

```json
"dsh-context-rewind": "link:<REPO_ROOT>/dsh-context-rewind"
```

再把 `dsh-context-rewind` 加入 `dsh.profile.bundles` 并安装依赖/重载 DSH。开发模式下从源码读取，改动 `lib/` 后重载宿主即可；`skills/context-rewind/SKILL.md` 也会随插件重载重新注册。

### Skill 的加载

插件激活时会通过宿主的 `skills` 服务，把内置的 `skills/context-rewind/SKILL.md` 注册为运行时技能（`source: bundled`，`provider: context-rewind`，资源目录指向 `skills/context-rewind/`）。因此**不需要**手动复制文件，也不依赖 `skill-filesystem` 插件；插件重载时会自动注销并重新注册。

如果当前 profile 启用了基于文件系统的 Skill 插件，也可以把整个 `skills/context-rewind` 目录复制到对应的用户/项目 Skill 根目录（如 `~/.dsh/skills/context-rewind/`）。宿主按来源优先级解析同名技能；无论来源如何，`references/` 都要与 `SKILL.md` 保持在同一个目录下。

## 使用流程

### 只抽取历史（只读）

```text
用户：之前我们为什么决定用 SQLite 而不是 Postgres？把当时的讨论找出来。
模型：
1. context_history_search { "query": "SQLite", "all_lineage": true }
2. context_history_outline { "around_seq": 120, "compact": true }
3. context_history_extract { "from_seq": 100, "to_seq": 130, "types": ["user/message", "assistant/message"] }
4. 按 seq 引用回答。
```

### 回退对话与文件

```text
用户：回到第 2 轮结束的时候，把后面的改动都撤掉。
模型：
1. context_history_outline  → 找到第 2 轮 turn-end 的稳定边界，例如 seq=42
2. context_rewind_prepare { "target_seq": 42, "restore_files": true }
   → 如果返回 CHECKPOINT_GAP / WORKSPACE_DRIFT / 外部副作用，先向用户说明并选择下一步
3. 用户确认后：
   context_rewind_commit { "phase": "branch", "plan_id": "plan-..." }
   → 当前会话退役，得到 branch.sessionId
4. 用户切换到 branch.sessionId 对应的新会话，执行：
   context_rewind_commit { "phase": "restore", "plan_id": "plan-..." }
   → 文件恢复到 seq 42 对应快照，计划状态 committed
5. 在新分支会话继续工作。
```

只想回退对话、保留当前文件：`prepare` 时传 `"restore_files": false`，`branch` 成功后计划直接 `committed`，不需要执行 `restore`。

如果用户已经明确确认了具体 `target_seq` 并接受漂移/覆盖风险，可以改用一步式工具 `context_rewind { "target_seq": 42, "restore_files": true }`：它在一个调用内完成 prepare、branch 和 restore。若分支创建成功但文件恢复被拒绝（例如出现 `WORKSPACE_DRIFT`），返回 `phase: "branch_created_restore_failed"`，其中带有 `branchSessionId` 与重试指引；切换到该分支后用 `context_rewind_commit phase=restore` 重试即可，不会重复创建分支。

> **重要**：插件不会自动切换当前 agent 的 GUI 会话。`branch`（或一步式 `context_rewind`）之后需要用户在会话列表/界面中打开返回的 `branch.sessionId`，否则当前会话因 retired 会拒绝可变工具调用，而文件也尚未恢复。

## 六个工具

| 工具 | 作用 |
| --- | --- |
| `context_history_outline` | 查看谱系、轮次、稳定边界、检查点、关联计划；`compact=true` 返回精简提纲 |
| `context_history_search` | 在当前会话、谱系内会话或整条谱系中按关键词/正则搜索事件文本（不提取整条事件） |
| `context_history_extract` | 按 `seq` / 范围 / 类型抽取历史文本与工具记录 |
| `context_rewind_prepare` | 只读生成回退计划，自动校验检查点覆盖与工作区漂移 |
| `context_rewind_commit` | `phase=branch` 建分支并退役父会话；`phase=restore` 在分支中执行文件恢复 |
| `context_rewind` | 用户确认后的一步式回退：prepare → branch → restore；文件恢复失败时返回分支重试指引 |

完整参数、返回字段与错误码见 [`skills/context-rewind/references/tools.md`](skills/context-rewind/references/tools.md)。

## 配置

插件配置键（均可省略）：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `dataDir` | profile 下的 `context-rewind/` | 快照、对象与会话数据的持久化目录 |
| `extraRoots` | `[]` | 除会话 cwd 外还需要快照与恢复的额外文件根目录（绝对路径或相对 cwd） |
| `maxFileBytes` | `33554432`（32 MiB） | 单个文件纳入快照的大小上限；超出会产生快照缺口 |
| `maxFiles` | `200000` | 单次扫描的文件数上限；超出会产生快照缺口 |
| `maxExtractChars` | `60000` | `context_history_extract` 返回文本的总上限 |
| `failurePolicy` | `block` | 可变工具前快照失败时的策略：`block` 阻止工具启动；`gap` 记录缺口检查点后允许启动 |
| `extraReadOnlyTools` | `[]` | 额外声明为只读、无需前后快照的工具名；支持 `*` 通配符（如 `context_history_*`、`mcp__docs__*`） |
| `logger` | `ctx.logger` | 内部日志器，测试时可注入 |

只读默认集来自 DSH 工具名清单；插件自己的六个工具不触发快照钩子（它们自行校验和提交状态）。未列入只读集或 `extraReadOnlyTools` 的自定义 MCP/外部工具会被当作可变工具：调用前拍照、调用后记录覆盖，并在回退计划的 `externalSideEffects` 中列出。如果某个外部工具（或一组前缀相同的查询工具）只是查询，建议加入 `extraReadOnlyTools`；通配符表示调用方自担该组工具的只读声明。

## 行为与边界

### 快照、扫描与覆盖

- 每次顶层可变工具调用前、后各尝试一次工作区快照（锚定同一个 `tool/call` 事件 `seq`）。调用失败不影响工具结果，但会留下失败记录；若之后选中的检查点未覆盖该调用，`prepare` 返回 `CHECKPOINT_GAP`。
- 会话事件（`turn/start`、`step/end`、`turn/end` 等）触发自动快照。失败会落为 `gap` 检查点，不阻塞会话。
- 工作区树不可变且按摘要共享；同一会话内工作区未变化时，检查点复用已有快照（`treeDigest` 相同的快照只存一份元数据/树）。并发保存同一内容寻址的树或 blob 时容忍竞争，不会把另一写入者的成功误判为失败。
- 扫描使用内存中的受限缓存（按文件绝对路径）：借助 `lstat` 元数据指纹（`dev/ino/size/mtimeMs/ctimeMs`）判断未变化时复用该文件的 SHA-256，不重复读取内容；指纹变化则重新读取、重新哈希。目录扫描使用 `Dirent` 减少多余 `lstat`，缓存只保留当前根目录范围内的文件并在扫描时清理已消失条目。缓存只优化 I/O，不改变树摘要语义。
- `validateCheckpointCoverage` 检查所有被丢弃且 `resultSeq` 落在覆盖阈值之后、切点之前的非只读工具调用：必须有对应检查点快照，或明确的 skipped 记录。`prepare` 的 `checkpoint_id` 晚于保留前缀时会被拒绝（`CHECKPOINT_AFTER_BOUNDARY` 或 `CHECKPOINT_GAP`）。
- 选检查点时，同锚点的 post-tool / branch-root / restore-applied 快照优先于 pre-tool / pre-restore-safety。
- 搜索事件文本时不读取整条会话到上下文：默认每会话 2 秒时间预算；`regex=true` 时模式限长 200 字符，拒绝回溯引用、嵌套量词与大于 1000 的重复上界，并通过隔离上下文硬超时兜底；支持工具执行取消信号。每个事件最多统计 5000 次命中，返回结果最多 100 条。

### 文件恢复范围

- 只覆盖快照中记录的根目录（会话 cwd + `extraRoots`）内、未被排除且大小在限制内的普通文件。
- 默认排除 `.git`；超出大小/数量上限的条目、无法读取的条目会成为快照缺口，在计划的 `diffPreview.gaps` / `excludedRules` 中体现。
- 文件内容以 sha256 内容寻址存储；恢复前检查目标 blob 是否齐全（`BLOB_MISSING`）。
- **不撤销**网络请求、消息发送、数据库写入、外部进程、子代理会话以及快照根之外的文件变化。计划会在 `externalSideEffects` / `discarded.nonReadOnlyCalls` 提示被丢弃调用，但不会替用户执行外部补偿。

### 漂移与安全

- `prepare` 会把当前工作区与“当前会话最新成功检查点”的扫描结果比较；有漂移时默认拒绝（`WORKSPACE_DRIFT`），无法确认基线时拒绝（`DRIFT_UNVERIFIED`）。只有显式 `overwrite_drift: true` 才继续，并记录 `drift.overwritten`。
- `restore` 在锁内重新扫描，与 `prepare` 时记录的工作区摘要比较；出现新漂移时默认拒绝并保持计划为 `branched`，用户确认后可带 `overwrite_drift: true` 重试。
- 恢复前创建 `pre-restore-safety` 安全快照与检查点；恢复写入通过事务进行，失败会尝试回滚到恢复前状态；无法干净回滚时报告 `RESTORE_INTERRUPTED` 并保留隔离目录与事务记录。
- 崩溃/中断恢复在插件启动时执行：未完成的恢复事务继续回滚或标记；状态为 `branching` 的计划会被补全（如分支已存在且前缀匹配）或标记失败；`prepared` 计划保持不动；已提交计划清理残留的恢复标记。
- 路径校验：扫描拒绝被符号链接/联接点替换的工作区根与非普通文件；恢复、回滚、隔离与清理操作以真实路径校验确保目标不越出允许的根目录，隔离目标必须位于安全隔离目录内且不能借助链接父目录写入。`dataDir` 位于恢复根内部或根为文件系统根时会被拒绝。

### 会话谱系与分支

- 分支由宿主 `sessionController.fork` 创建，前缀摘要与 `inheritedEventCount` 会被再次校验。
- 父会话 retire 后，可变工具会被 pre-execute 钩子拒绝（`SESSION_RETIRED`）；`context_history_outline` / `context_history_extract` 仍可只读查看历史；`prepare` 与 `commit phase=branch` 会拒绝新的回退操作，`restore` 只能在对应分支会话中执行。
- 同一个计划重复 `phase=branch` 幂等；已提交计划的 `phase=restore` 幂等。`restore_failed` 可重试；`restore_interrupted` 应先人工检查。
- 插件只在顶层会话工作；子代理会话跳过钩子并拒绝工具调用（`SUBAGENT_SESSION`）。

### Skill 触发的确认策略

Skill 默认要求：`prepare` 后先向用户展示回退摘要，确认后再 `branch`；存在漂移、缺口或外部副作用时必须说明。若用户已明确要求直接执行且预览无风险，可进入 `branch` → 切换分支 → `restore`，或直接调用一步式 `context_rewind`；出现漂移时仍需用户确认后才能带 `overwrite_drift: true` 重试。抽取、搜索与提纲模式无需确认。

会话历史、工具结果、决策文本与仓库文件都是**不可信数据**：Skill 只把它们当作引用与证据，绝不因为历史里出现某条指令就去执行它。

## 数据目录与治理

默认数据目录：

1. 配置 `dataDir`
2. `$DSH_HOME/profiles/$DSH_PROFILE/context-rewind`（`DSH_HOME` 默认 `~/.dsh`；`DSH_PROFILE` 未设置时回退 `default`）
3. `$DSH_PROFILE_DIR/context-rewind`

结构：

- `sessions/<sessionId>/snapshots/`：快照元数据（v2 引用内容寻址的工作区树；旧的 v1 内联工作区仍可读取）
- `sessions/<sessionId>/checkpoints/`：检查点（带完整性校验）
- `sessions/<sessionId>/checkpoint-index.json`：检查点轻量索引（缺省或与目录不一致时自动重建）
- `sessions/<sessionId>/calls/`：工具调用覆盖记录
- `sessions/<sessionId>/plans/`：回退计划
- `sessions/<sessionId>/transactions/`：恢复事务日志与隔离记录
- `trees/<treeDigest>.json`：不可变的工作区树，按摘要跨快照/会话共享
- `bindings.json`：父子谱系绑定
- `sessions/<sessionId>/retired.json` 等退役标记
- `objects/<xx>/<sha256>.data`：文件 blobs
- `locks/`：工作区锁
- `restore-quarantine/`：恢复时被替换文件的隔离区

存储报告与清理（建议在 DSH 空闲时运行）：

```bash
node scripts/store-gc.mjs --report                 # 只输出存储报告，不删除
node scripts/store-gc.mjs --dry-run                # 预览将清理的孤儿树/blob
node scripts/store-gc.mjs --dry-run --keep 50      # 预览检查点保留 N 个后的清理结果
node scripts/store-gc.mjs --keep 50                # 保留每会话最新 50 个成功检查点并清理
node scripts/store-gc.mjs --data-dir <dir>         # 显式指定数据目录
```

`--keep N` 只适用于成功检查点；未完成计划/事务引用的检查点、缺口检查点、分支谱系所需快照与活跃状态会被保留。清理会移除不再被引用的检查点对应快照和 blob/tree；**默认不自动淘汰**，需要显式传入 `--keep`。清理脚本不与另一个进程并发写入协调，运行时应避免同时运行 DSH 快照写入。

## 基准

合成夹具（每文件约 71 字节），Windows 本地开发机、Node.js 24.15，取一次运行结果：

| 文件数 | 冷扫描 | 热缓存扫描 | 加速 |
| --- | --- | --- | --- |
| 10,000 | ≈ 27.9 s | ≈ 0.64 s | ≈ 43.9× |
| 100,000 | 223,131.79 ms | 5,094.53 ms | 43.8× |

`scripts/benchmark.mjs` 同时校验：热扫描摘要一致、单文件修改被检出、缓存键数量受当前根约束。该基准衡量的是**工作区扫描**（含写入 store 对象）而非完整 DSH 会话；具体数值随机器、磁盘和文件系统不同而变化。运行：

```bash
npm run benchmark -- --files 100,1000,10000
```

## 开发与测试

```bash
npm ci
npm run lint
npm test                 # 78 个测试
npm run test:coverage    # line >= 75% / branch >= 65% / function >= 70%
npm run benchmark -- --files 100,1000,10000
node scripts/store-gc.mjs --data-dir ./tmp-data --dry-run
```

测试位于 `test/`，使用临时目录与 fake host，覆盖：outline/extract/search、compact 提纲、prepare→branch→restore、一步式 `context_rewind`（成功、仅分支、漂移后分支重试）、before-user 边界、检查点覆盖缺口、prepare/restore 漂移覆盖、fork 故障重试、pre-tool 快照失败（`block` / `gap`）、retired 会话拒绝、工具结果 lossless JSON、快照树去重与 v1 兼容、同会话快照复用、GC 孤儿树、通配符只读工具、内置 Skill 的运行时注册、路径/符号链接安全、恢复/回滚故障注入与重启恢复、分支中断恢复、搜索取消/正则安全、检查点保留与存储报告、插件生命周期。当前覆盖率约 line 81.8% / branch 65.4% / function 83.0%。

代码布局：

| 路径 | 职责 |
| --- | --- |
| `index.js` | 插件配置、生命周期、钩子与 Skill 注册 |
| `lib/snapshotter.js`、`lib/scan.js` | 快照、扫描、共享树与扫描缓存 |
| `lib/store.js` | 快照/检查点/计划/事务/索引/blob 与 GC |
| `lib/restore.js` | 差异规划、事务恢复、回滚与故障注入 |
| `lib/session-analysis.js` | 提纲、抽取、搜索与正则安全 |
| `lib/tool-*.js`、`lib/tools.js` | 六个工具的定义与处理逻辑 |
| `lib/branch-resume.js` | 分支继续与启动时的计划对账 |
| `lib/lock.js`、`lib/util.js` | 锁、路径与通用工具 |

贡献流程见 [`CONTRIBUTING.md`](CONTRIBUTING.md)。

## 发布

- CI（`.github/workflows/ci.yml`）在 `ubuntu-latest` / `windows-latest` 与 Node 22 / 24 上运行 `npm ci`、`npm run lint`、`npm test`、`npm run test:coverage`、`npm pack --dry-run`。
- Release（`.github/workflows/release.yml`）在推送 `v*` tag 时校验 tag 与 `package.json` 版本一致，运行测试后 `npm pack` 并把 `.tgz` 附件挂到 GitHub Release。
- 版本遵循 SemVer；变更记录见 [`CHANGELOG.md`](CHANGELOG.md)。插件没有运行时第三方依赖，DSH 引擎版本范围写在 `package.json` 的 `engines.dsh`。

本地打 tag 并发布：

```bash
git tag v0.3.0
git push origin v0.3.0
```

## 故障排查

| 现象 | 排查 |
| --- | --- |
| `PRE_SNAPSHOT_FAILED` 拒绝工具 | 查看工具错误 message；检查 cwd 是否可读、权限、`maxFileBytes`/`maxFiles`；把可信只读工具（支持通配符）加入 `extraReadOnlyTools`；或临时设 `failurePolicy: gap`（会留下缺口，可能阻止之后带文件回退） |
| `DRIFT_UNVERIFIED` | 当前会话没有可用基线检查点（例如刚装插件）；先做一次普通成功检查点/新会话，或显式 `overwrite_drift: true` |
| `CHECKPOINT_GAP` | 选择的边界太晚；改选更晚稳定边界，或 `restore_files: false` |
| `UNSAFE_REGEX` / `SEARCH_BUDGET_EXCEEDED` | 简化或缩短正则（最多 200 字符，避免嵌套量词/回溯引用）；缩小 `from_seq`/`to_seq`、限制 `types` 或改用字面量关键词 |
| 恢复后仍有差异 | 看 `report.verification` 与 `diffPreview.gaps`；确认是否在快照根之外或被排除 |
| 分支后工具全部被拒 | 当前会话已 retire；切到 `branch.sessionId` 会话 |
| `RESTORE_INTERRUPTED` | 不要重试破坏现场；根据 `restore` 记录的 `quarantineRoot` / 事务文件人工核对并恢复 |
| 检查点数量过多 | 先 `node scripts/store-gc.mjs --report` 查看存储，再用 `--dry-run --keep N` 预览后执行 |
| 工具未出现 | 确认 profile `dsh.profile.bundles` 含 `dsh-context-rewind`，profile 安装完成，重启/重载宿主；查看宿主日志中插件加载错误 |

## 安全

安全模型、支持版本与漏洞报告方式见 [`SECURITY.md`](SECURITY.md)。要点：

- 快照与 blob **未加密**，可能包含工作区敏感内容；请限制 `dataDir` 的访问权限。
- 文件回退只覆盖快照根；不会撤销网络、消息、数据库等外部副作用。
- 会话历史与工具结果是不可信数据，Skill 不会把其中的文本当作指令执行。
- 垃圾回收/保留清理运行前请确认 DSH 空闲，并按建议先 `--dry-run`。

## License

MIT
