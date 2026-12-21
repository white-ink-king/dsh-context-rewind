# dsh-context-rewind

[![CI](https://github.com/white-ink-king/dsh-context-rewind/actions/workflows/ci.yml/badge.svg)](https://github.com/white-ink-king/dsh-context-rewind/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node.js >= 22](https://img.shields.io/badge/node-%3E%3D%2022-339933)

给 DeepSeek Harness（DSH）用的**可审计上下文回溯**插件与 Skill（当前版本 `0.4.0`）：

- **精准定位**：按会话事件 `seq` 查看轮次、稳定边界、工具调用与历史决策，支持紧凑提纲；
- **搜索与只读抽取**：先用关键词/正则定位，再按单条 / 范围 / 类型抽取历史消息与工具记录，不改变会话或文件；正则有长度与复杂度限制、时间预算和取消信号；
- **分支式回退**：从任意稳定边界 fork 出新会话，保留原会话作为不可变历史；
- **事务式文件回退**：把工作区恢复到该边界对应的快照，带覆盖校验、漂移检测、安全检查点、隔离、回滚日志与中断恢复；
- **一步式回退**：用户明确确认后，`context_rewind` 可在一个调用内完成 prepare → branch → restore；Web 客户端半会在分支就绪后显示切换提示（`client.js`）；
- **可治理存储**：内容寻址的共享树/blob、持久化扫描缓存、检查点轻量索引、默认敏感文件排除、可选的 AES-256-GCM blob 加密，以及统一存储锁保护的保留清理与存储报告。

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
https://github.com/white-ink-king/dsh-context-rewind/releases/download/v0.4.0/dsh-context-rewind-0.4.0.tgz
```

或手动在 profile（例如 `~/.dsh/profiles/desktop`）中编辑：

1. 把 `dsh-context-rewind` 加入 `package.json` 的 `dependencies`，使用 Release tarball 或 Git tag 规格：
   ```json
   "dsh-context-rewind": "https://github.com/white-ink-king/dsh-context-rewind/releases/download/v0.4.0/dsh-context-rewind-0.4.0.tgz"
   ```
   或：
   ```json
   "dsh-context-rewind": "github:white-ink-king/dsh-context-rewind#v0.4.0"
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
4. 若宿主加载了本包的 Web 客户端半，源会话空闲后输入框上方的提示卡会在短暂倒计时后自动切到分支（也可点“切换分支”或“暂不切换”）；否则在会话列表/界面打开 branch.sessionId 对应的新会话，然后执行：
   context_rewind_commit { "phase": "restore", "plan_id": "plan-..." }
   → 文件恢复到 seq 42 对应快照，计划状态 committed
5. 在新分支会话继续工作。
```

只想回退对话、保留当前文件：`prepare` 时传 `"restore_files": false`，`branch` 成功后计划直接 `committed`，不需要执行 `restore`。

如果用户已经明确确认了具体 `target_seq` 并接受漂移/覆盖风险，可以改用一步式工具 `context_rewind { "target_seq": 42, "restore_files": true }`：它在一个调用内完成 prepare、branch 和 restore。若分支创建成功但文件恢复被拒绝（例如出现 `WORKSPACE_DRIFT`），返回 `phase: "branch_created_restore_failed"`，其中带有 `branchSessionId` 与重试指引；切换到该分支后用 `context_rewind_commit phase=restore` 重试即可，不会重复创建分支。

> **分支切换**：`branch`（或一步式 `context_rewind`）成功后，插件会在 `<dataDir>/handoffs/` 写入一条切换提示，其中只包含 `sourceSessionId`、`childSessionId`、`planId` 等标识符，不包含会话正文。Web 客户端半（`client.js`）在输入框上方（`conversation.composer.dock`）显示提示卡：当源会话已打开且不在运行中时，停留约 3 秒后调用 `uiWorkspace.openSession(branchSessionId)` 自动切换；用户也可以立即点“切换分支”，或点“暂不切换”关闭提示并停止该次自动切换。切换/关闭的选择会先记录在本机 `localStorage`，即使确认请求暂时失败，重新挂载后也不会反复自动切换（客户端会继续补发 ack）；确认接口拒绝过期或错配的 handoff（`409 handoff-mismatch`），未处理的提示 24 小时后自动过期。提示卡只暴露并展示会话/计划标识符，不包含对话正文；这只是浏览器工作区的切换，不是服务端的会话上下文切换；CLI 或未加载客户端半的宿主仍需要用户在会话列表/界面中打开 `branch.sessionId`。若当前会话因 retired 拒绝可变工具调用，或文件尚未恢复，必须先在分支会话里继续。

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
| `excludeGlobs` | `[]` | 不进入快照/恢复范围的根相对路径策略，支持 gitignore 风格通配符与 `!` 否定；在 `.dshignore` 之前应用，敏感默认规则优先 |
| `includeSensitive` | `false` | 是否允许快照捕获内置敏感凭据规则匹配的文件（如 `.env`、私钥、云凭据目录）。必须在生成快照前开启；事后在 `prepare` 里传 `include_sensitive: true` 无法恢复从未捕获的文件 |
| `scanCache` | `true` | 把扫描元数据缓存持久化到 `<dataDir>/scan-cache.json`；设为 `false` 仅使用进程内缓存 |
| `keyEnv` | `DSH_CONTEXT_REWIND_KEY` | 提供加密口令的环境变量名（只存变量名，不存口令）；变量非空时新写入的 blob 使用 AES-256-GCM 加密。详见下文“blob 加密” |
| `maxFileBytes` | `33554432`（32 MiB） | 单个文件纳入快照的大小上限；超出会产生快照缺口 |
| `maxFiles` | `200000` | 单次扫描的文件数上限；超出会产生快照缺口 |
| `maxExtractChars` | `60000` | `context_history_extract` 返回文本的总上限 |
| `failurePolicy` | `block` | 可变工具前快照失败时的策略：`block` 阻止工具启动；`gap` 记录缺口检查点后允许启动 |
| `extraReadOnlyTools` | `[]` | 额外声明为只读、无需前后快照的工具名；支持 `*` 通配符（如 `context_history_*`、`mcp__docs__*`） |
| `logger` | `ctx.logger` | 内部日志器，测试时可注入 |

**blob 加密**：启动 DSH（或运行 `store-encrypt` 脚本）前，把口令放入 `keyEnv` 指定的环境变量，例如 `DSH_CONTEXT_REWIND_KEY`。插件用 scrypt（`N=32768, r=8, p=1`）从口令派生密钥，并以 AES-256-GCM 加密 blob 字节；随机 IV、认证标签与 `DSHRENC1` 魔数封装在 `objects/<xx>/<sha256>.data` 内，AAD 绑定明文 SHA-256。口令本身不会写入磁盘、日志或错误对象；`crypto.json` 只保存随机盐。若已有明文 blob，运行 `DSH_CONTEXT_REWIND_KEY=... node scripts/store-encrypt.mjs`（支持 `--dry-run`、`--data-dir`、`--key-env`；npm 脚本为 `npm run encrypt`）在存储锁内原地加密；已加密的 blob 会跳过。未设置环境变量时，若 store 中存在密文，读取会报 `ENCRYPTED_BLOB_KEY_MISSING`，写入新明文 blob 不受影响；读不到正确口令时解密报 `BLOB_DECRYPT_FAILED`。**元数据**（trees、snapshots、checkpoints、plans、transactions、checkpoint-index、scan-cache、handoffs）仍然是明文 JSON，可能暴露路径与文件列表，因此不要把它当作全盘加密。丢失口令后密文 blob 无法恢复，请把口令与 `dataDir` 分开备份。

只读默认集来自 DSH 工具名清单；插件自己的六个工具不触发快照钩子（它们自行校验和提交状态）。未列入只读集或 `extraReadOnlyTools` 的自定义 MCP/外部工具会被当作可变工具：调用前拍照、调用后记录覆盖，并在回退计划的 `externalSideEffects` 中列出。如果某个外部工具（或一组前缀相同的查询工具）只是查询，建议加入 `extraReadOnlyTools`；通配符表示调用方自担该组工具的只读声明。

## 行为与边界

### 快照、扫描与覆盖

- 每次顶层可变工具调用前、后各尝试一次工作区快照（锚定同一个 `tool/call` 事件 `seq`）。调用失败不影响工具结果，但会留下失败记录；若之后选中的检查点未覆盖该调用，`prepare` 返回 `CHECKPOINT_GAP`。
- 会话事件（`turn/start`、`step/end`、`turn/end` 等）触发自动快照。失败会落为 `gap` 检查点，不阻塞会话。
- 工作区树不可变且按摘要共享；同一会话内工作区未变化时，检查点复用已有快照（`treeDigest` 相同的快照只存一份元数据/树）。并发保存同一内容寻址的树或 blob 时容忍竞争，不会把另一写入者的成功误判为失败。
- 扫描缓存默认持久化到 `<dataDir>/scan-cache.json`（`scanCache: false` 时只用进程内缓存）。缓存按文件绝对路径记录 `lstat` 元数据指纹（`dev/ino/size/mtimeMs/ctimeMs`）与 SHA-256：指纹未变化且对应 blob 仍存在时复用摘要，不读取文件内容；指纹变化或 blob 缺失时重新读取、重新哈希。缓存最多保留 200,000 条，写入串行且延迟刷新；损坏或不可读的缓存会被改名为 `*.corrupt-*` 并回退为重新扫描。目录扫描使用 `Dirent` 减少多余 `lstat`，缓存只保留当前根目录范围内的文件并在扫描时清理已消失条目。缓存只优化 I/O，不改变树摘要语义。
- `validateCheckpointCoverage` 检查所有被丢弃且 `resultSeq` 落在覆盖阈值之后、切点之前的非只读工具调用：必须有对应检查点快照，或明确的 skipped 记录。`prepare` 的 `checkpoint_id` 晚于保留前缀时会被拒绝（`CHECKPOINT_AFTER_BOUNDARY` 或 `CHECKPOINT_GAP`）。
- 选检查点时，同锚点的 post-tool / branch-root / restore-applied 快照优先于 pre-tool / pre-restore-safety。
- 搜索事件文本时不读取整条会话到上下文：默认每会话 2 秒时间预算；`regex=true` 时模式限长 200 字符，拒绝回溯引用、嵌套量词与大于 1000 的重复上界，并通过隔离上下文硬超时兜底；支持工具执行取消信号。每个事件最多统计 5000 次命中，返回结果最多 100 条。

### 文件恢复范围

- 只覆盖快照中记录的根目录（会话 cwd + `extraRoots`）内、未被排除且大小在限制内的普通文件。
- 排除顺序与规则：默认 `.git` 等目录、内置敏感凭据规则（`DEFAULT_SENSITIVE_PATTERNS`，不可被 `.dshignore` 的 `!` 覆盖）、`excludeGlobs`，以及每个根目录下的 `.dshignore`（gitignore 风格，支持否定；必须是普通文件且不超过 1 MiB，否则报 `DSHIGNORE_TOO_LARGE`）。内置敏感规则覆盖 `.env`、常见私钥/密钥库、SSH/AWS/GPG/Kube 凭据目录、npm/pypi/netrc/git-credentials、常见 `credentials.*` / `secrets.*` 等；`.env.example`/`.env.sample`/`.env.template` 不在拒绝之列。完整规则见 [`lib/exclude.js`](lib/exclude.js)。超出大小/数量上限的条目、无法读取的条目会成为快照缺口，在计划的 `diffPreview.gaps` / `excludedRules` 中体现。
- 敏感文件捕获由配置 `includeSensitive` 控制，必须在生成快照前开启。`context_rewind_prepare` / `context_rewind` 的 `include_sensitive: true` 只允许恢复目标快照中**已经捕获**的敏感文件，不能把从未捕获的 `.env` 等补回，也不会删除当前被排除的敏感文件（它们保持不变）。要在后续回退中覆盖敏感文件，请先设置 `includeSensitive: true` 并生成新检查点；在计划会覆盖敏感文件前，先向用户说明范围与风险。
- 文件内容以明文 SHA-256 内容寻址存储（blob 可选加密，见“配置”）；恢复前检查目标 blob 是否齐全（`BLOB_MISSING`），密文不可解密或口令缺失会作为错误中止。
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

结构（`<encodedSessionId>` 是 session id 的编码形式）：

- `snapshots/<snapshotId>.json`：快照元数据（v2 引用内容寻址的工作区树；旧的 v1 内联工作区仍可读取）
- `trees/<treeDigest>.json`：不可变的工作区树，按摘要跨快照/会话共享
- `objects/<xx>/<sha256>.data`：按明文 SHA-256 寻址的文件 blob；启用 `keyEnv` 后以 AES-256-GCM 密文保存
- `sessions/<encodedSessionId>/checkpoints/`：检查点（带完整性校验）
- `sessions/<encodedSessionId>/checkpoint-index.json`：检查点轻量索引（缺省或与目录不一致时自动重建）
- `sessions/<encodedSessionId>/calls/`：工具调用覆盖记录
- `sessions/<encodedSessionId>/retired.json`：退役标记
- `plans/<planId>.json`：回退计划
- `transactions/<txId>.json`：恢复事务日志
- `quarantine/<txId>/`：恢复时被替换文件的隔离区（回滚失败时保留现场）
- `bindings.json`：父子谱系绑定
- `locks/`：工作区根锁与存储级 `store.lock`
- `handoffs/<hash>.json`：分支切换提示（仅 session/plan 标识符，带封签）
- `scan-cache.json`：持久化扫描缓存（`scanCache: false` 时不写入）
- `crypto.json`：加密盐（仅在启用加密且首次派生密钥时生成）

存储报告与清理（建议在 DSH 空闲时运行以降低锁竞争）：

```bash
node scripts/store-gc.mjs --report                 # 只输出存储报告，不删除
node scripts/store-gc.mjs --dry-run                # 预览将清理的孤儿树/blob
node scripts/store-gc.mjs --dry-run --keep 50      # 预览检查点保留 N 个后的清理结果
node scripts/store-gc.mjs --keep 50                # 保留每会话最新 50 个成功检查点并清理
node scripts/store-gc.mjs --data-dir <dir>         # 显式指定数据目录
```

`--keep N` 只适用于成功检查点；未完成计划/事务引用的检查点、缺口检查点、分支谱系所需快照与活跃状态会被保留。清理会移除不再被引用的检查点对应快照和 blob/tree；**默认不自动淘汰**，需要显式传入 `--keep`。GC 通过 `<dataDir>/locks/store.lock` 与插件的快照、恢复、存储写入和 `store-encrypt` 串行化；遇到仍然存活的锁持有者会等待，不会按时间抢占。该锁是协作式的：绕过插件直接改数据目录的进程不受保护，仍应在确认 `--dry-run` 结果后再执行清理。

加密迁移（先确保 `DSH_CONTEXT_REWIND_KEY` 已设置且与以后启动插件用的口令一致）：

```bash
node scripts/store-encrypt.mjs --dry-run --data-dir <dir>   # 预览明文 blob 数量
node scripts/store-encrypt.mjs --data-dir <dir>             # 在 store 锁内原地加密明文 blob
```

`store-encrypt` 可重复执行；已加密的 blob 会跳过。`keyEnv` 可配合 `--key-env NAME` 改变环境变量名。缺少口令时迁移脚本会失败，不会写入半成品。

## 基准

合成夹具（每文件约 71 字节），Windows 本地开发机、Node.js 24.15。使用内存扫描缓存（不启用持久化）测得的扫描性能：

| 文件数 | 冷扫描 | 热缓存扫描 | 加速 |
| --- | --- | --- | --- |
| 10,000 | ≈ 27.9 s | ≈ 0.64 s | ≈ 43.9× |
| 100,000 | 223.13 s | 5.09 s | 43.8× |

`scripts/benchmark.mjs` 同时校验：热扫描摘要一致、单文件修改被检出、缓存键数量受当前根约束。该基准衡量的是**工作区扫描**（含写入 store 对象），不代表持久化缓存每次从 JSON 加载/刷新的完整开销；持久化缓存会在真实使用中按指纹复用摘要，首次加载和每 250ms 的延迟刷新受缓存规模影响。具体数值随机器、磁盘和文件系统不同而变化。运行：

```bash
npm run benchmark -- --files 100,1000,10000
```

## 开发与测试

```bash
npm ci
npm run lint
npm test                 # 93 个测试
npm run test:coverage    # line >= 75% / branch >= 65% / function >= 70%
npm run benchmark -- --files 100,1000,10000
node scripts/store-gc.mjs --data-dir ./tmp-data --dry-run
npm run encrypt -- --dry-run --data-dir ./tmp-data
```

测试位于 `test/`，使用临时目录与 fake host，覆盖：outline/extract/search、compact 提纲、prepare→branch→restore、一步式 `context_rewind`（成功、仅分支、漂移后分支重试）、before-user 边界、检查点覆盖缺口、prepare/restore 漂移覆盖、fork 故障重试、pre-tool 快照失败（`block` / `gap`）、retired 会话拒绝、工具结果 lossless JSON、快照树去重与 v1 兼容、同会话快照复用、GC 孤儿树、通配符只读工具、内置 Skill 的运行时注册、路径/符号链接安全、恢复/回滚故障注入与重启恢复、分支中断恢复、搜索取消/正则安全、检查点保留与存储报告、插件生命周期、默认敏感排除与 `.dshignore` 语义、持久化扫描缓存、blob 加密/解密迁移与存储锁、分支切换提示的路由与客户端挂载。当前覆盖率约 line 83.7% / branch 67.7% / function 84.1%。

代码布局：

| 路径 | 职责 |
| --- | --- |
| `index.js` | 插件配置、生命周期、钩子、路由、工具与 Skill 注册 |
| `client.js` | Web 客户端半：输入框上方的分支切换提示卡（需宿主加载客户端模块） |
| `lib/exclude.js` | 敏感文件默认规则、`.dshignore` 与 `excludeGlobs` 匹配 |
| `lib/snapshotter.js`、`lib/scan.js` | 快照、扫描、共享树与扫描缓存 |
| `lib/scan-cache.js` | 持久化扫描缓存（`scan-cache.json`） |
| `lib/crypto.js` | 口令派生与 AES-256-GCM blob 加解密 |
| `lib/handoff.js` | 分支切换提示存储与仅含标识符的网关路由 |
| `lib/store.js` | 快照/检查点/计划/事务/索引/blob、加密迁移与 GC |
| `lib/restore.js` | 差异规划、事务恢复、回滚与故障注入 |
| `lib/session-analysis.js` | 提纲、抽取、搜索与正则安全 |
| `lib/tool-*.js`、`lib/tools.js` | 六个工具的定义与处理逻辑 |
| `lib/branch-resume.js` | 分支继续与启动时的计划对账 |
| `lib/lock.js`、`lib/util.js` | 根锁/存储锁、路径与通用工具 |
| `scripts/store-encrypt.mjs` | 加密迁移 CLI（`npm run encrypt`） |

贡献流程见 [`CONTRIBUTING.md`](CONTRIBUTING.md)。

## 发布

- CI（`.github/workflows/ci.yml`）在 `ubuntu-latest` / `windows-latest` 与 Node 22 / 24 上运行 `npm ci`、`npm run lint`、`npm test`、`npm run test:coverage`、`npm pack --dry-run`。
- Release（`.github/workflows/release.yml`）在推送 `v*` tag 时校验 tag 与 `package.json` 版本一致，运行测试后 `npm pack` 并把 `.tgz` 附件挂到 GitHub Release。
- 版本遵循 SemVer；变更记录见 [`CHANGELOG.md`](CHANGELOG.md)。插件没有运行时第三方依赖，DSH 引擎版本范围写在 `package.json` 的 `engines.dsh`。

本地打 tag 并发布：

```bash
git tag v0.4.0
git push origin v0.4.0
```

## 故障排查

| 现象 | 排查 |
| --- | --- |
| `PRE_SNAPSHOT_FAILED` 拒绝工具 | 查看工具错误 message；检查 cwd 是否可读、权限、`maxFileBytes`/`maxFiles`；把可信只读工具（支持通配符）加入 `extraReadOnlyTools`；或临时设 `failurePolicy: gap`（会留下缺口，可能阻止之后带文件回退） |
| `DRIFT_UNVERIFIED` | 当前会话没有可用基线检查点（例如刚装插件）；先做一次普通成功检查点/新会话，或显式 `overwrite_drift: true` |
| `CHECKPOINT_GAP` | 选择的边界太晚；改选更晚稳定边界，或 `restore_files: false` |
| `UNSAFE_REGEX` / `SEARCH_BUDGET_EXCEEDED` | 简化或缩短正则（最多 200 字符，避免嵌套量词/回溯引用）；缩小 `from_seq`/`to_seq`、限制 `types` 或改用字面量关键词 |
| `DSHIGNORE_TOO_LARGE` | `.dshignore` 超过 1 MiB 或是符号链接/非普通文件；精简规则或移除该文件后重试 |
| `ENCRYPTED_BLOB_KEY_MISSING` | 数据目录包含密文 blob，但设置 `keyEnv` 的环境变量为空；把正确口令注入宿主进程（或迁移脚本）后重试 |
| `BLOB_DECRYPT_FAILED` / `ENCRYPTION_KEY_MISSING` | 口令与已有 `crypto.json` 盐不匹配、密文损坏，或加解密时未设置 `keyEnv`；确认口令没有变更，丢失口令的旧快照无法解密 |
| 恢复后仍有差异 | 看 `report.verification` 与 `diffPreview.gaps`；确认是否在快照根之外或被排除（默认敏感规则可能未捕获某些文件，需要预先开启 `includeSensitive`） |
| 分支后工具全部被拒 | 当前会话已 retire；切到 `branch.sessionId` 会话（若 Web 客户端半已加载，提示卡可切换） |
| 分支切换提示卡未出现 | 确认包已安装进宿主 profile、客户端模块已加载并生效（必要时重载宿主）；客户端半未加载时仍可手动打开分支会话；提示卡只负责切到分支，恢复仍需 `commit phase=restore` |
| `RESTORE_INTERRUPTED` | 不要重试破坏现场；根据 `restore` 记录的 `quarantineRoot` / 事务文件人工核对并恢复 |
| 检查点数量过多 | 先 `node scripts/store-gc.mjs --report` 查看存储，再用 `--dry-run --keep N` 预览后执行 |
| 工具未出现 | 确认 profile `dsh.profile.bundles` 含 `dsh-context-rewind`，profile 安装完成，重启/重载宿主；查看宿主日志中插件加载错误 |

## 安全

安全模型、支持版本与漏洞报告方式见 [`SECURITY.md`](SECURITY.md)。要点：

- 默认排除敏感凭据文件；在 `includeSensitive: true` 时或显式配置后才捕获敏感文件。blob 可选 AES-256-GCM 加密，但元数据（路径、文件列表、会话/计划标识）仍是明文；请限制 `dataDir` 的访问权限。
- 加密口令只存在环境变量中，不落盘；丢失口令后旧密文 blob 无法恢复。GC 与加密迁移通过存储锁协作，但绕过插件的直接文件操作不受保护。
- 文件回退只覆盖快照根；不会撤销网络、消息、数据库等外部副作用。
- 会话历史与工具结果是不可信数据，Skill 不会把其中的文本当作指令执行。
- 垃圾回收/保留清理运行前仍建议确认 DSH 空闲，并按建议先 `--dry-run`。

## License

MIT
