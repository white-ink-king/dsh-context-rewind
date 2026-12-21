# context-rewind 工具参考

所有工具返回 JSON 对象。成功时 `ok: true`；失败时 `ok: false` 且 `error` 为 `{ code, message, details?, hint? }`。工具只在顶层 agent 会话里工作，子代理会话会返回 `SUBAGENT_SESSION`。

## context_history_outline

只读查看当前会话所在谱系和可用回退位置。

参数（均可省略）：

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `session_id` | string | 谱系内的会话；默认当前会话 |
| `around_seq` | integer | 以该事件为中心显示窗口，用于定位附近边界 |
| `limit` | integer | outline 事件条数，1–200，默认 60 |
| `types` | string[] | 事件类型过滤，例如 `["message","tool"]` |
| `compact` | boolean | 精简返回（默认 `false`）：更少的记录/谱系/检查点/计划条目、更短的预览，边界与 seq 仍准确 |

主要返回字段：

- `currentSessionId`、`targetSessionId`
- `lineage.nodes[]`：每个会话的摘要（`sessionId`、角色、`eventCount`、`lastSeq`、检查点数、最近用户消息预览等）；`lineage.edges[]`：`parentSessionId → childSessionId`，含 `cutSeq`、`planId`
- `session`：`{ id, cwd, origin, delegationDepth, parentSession, isSeeded }`
- `turns[]`：`turn`、`startSeq`、`endSeq`、`userSeq`、`userPreview`
- `boundaries`：`aroundSeq` 对应的 `previous` / `current` / `next`，以及最多 60 条 `items`；每条含 `seq`、`kind`（如 `before-user`、`turn-end`、`after-tool-result`）、`stable`、`label`。**回退时 `target_seq` 必须取这里 `stable: true` 的项。**
- `outline`：`buildOutline` 的结果（`records[]`、`pendingToolCalls`、`window` 等）
- `checkpoints`：`total`、`ok`、`corrupt`、`gaps`、`recent[]`（最近 12 个，含 `id`、`anchorSeq`、`coversThroughSeq`、`snapshotId`、`trigger`、`state`）
- `plans[]`：与该谱系相关的计划摘要（`id`、`status`、`sourceSessionId`、`targetSeq`、`restoreFiles`、`branchSessionId` 等）
- `hint`

## context_history_search

只读搜索事件文本（消息文本、工具调用参数/结果、todo 写入；不包含模型推理内容）。搜索结果只返回匹配事件的 seq、命中次数和短片段，不返回完整正文；需要正文时对命中的 seq 调用 `context_history_extract`。

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `query` | string，必填 | 关键词；`regex: true` 时作为正则表达式。字面量长度 1–500；正则长度 1–200；不能全是空白 |
| `session_id` | string | 可选，搜索谱系内某个会话；不能与 `all_lineage` 同用 |
| `all_lineage` | boolean | 搜索当前谱系内最多 50 个会话；默认 `false` |
| `regex` | boolean | 把 `query` 当正则处理，默认 `false`（字面量、忽略大小写）。拒绝回溯引用、命名回溯引用、嵌套量词与大于 1000 的重复上界 |
| `case_sensitive` | boolean | 是否区分大小写，默认 `false` |
| `types` | string[] | 事件类型过滤，支持别名与精确类型 |
| `from_seq` / `to_seq` | integer | 可选的包含式 seq 范围 |
| `max_results` | integer | 返回的匹配事件上限，1–100，默认 20 |

成功返回 `{ ok: true, query, mode, allLineage, lineageSessionCount, lineageTruncated, searchedSessionIds, sessionErrors, totalMatches, returned, truncated, matches[], hint }`；每个 match 含 `sessionId`、`seq`、`type`、`matchCount`、`snippets[]`。`lineageTruncated` 为 true 表示谱系超过 50 个会话、只搜索了前 50 个（`lineageSessionCount` 是总数）；`sessionErrors` 记录无法读取的谱系会话；`truncated: true` 表示结果超过了 `max_results` 或单会话搜索上限。无效正则返回 `INVALID_REGEX`；不安全正则模式返回 `UNSAFE_REGEX`；空查询、超长查询或互斥参数组合返回 `INVALID_ARGUMENT`。默认只搜索当前会话（不会读取整条谱系）。`regex: true` 且 `query` 超过 200 字符返回 `INVALID_REGEX`；字面量 `query` 超过 500 字符或只有空白返回 `INVALID_ARGUMENT`。
搜索按会话执行：每个会话有默认 2 秒时间预算，超时返回 `SEARCH_BUDGET_EXCEEDED`（可缩小 `from_seq`/`to_seq`、限制 `types` 或简化查询后重试）；工具调用被取消时返回 `SEARCH_ABORTED`；每个事件最多统计 5000 次命中，返回结果最多 100 条。

## context_history_extract

只读抽取消息、决策、工具调用/结果等；不改变会话或文件。

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `session_id` | string | 谱系内会话；默认当前会话 |
| `seq` | integer | 抽取单条事件（与范围参数互斥） |
| `from_seq` | integer | 范围起点（包含） |
| `to_seq` | integer | 范围终点（包含）；只给 `from_seq` 时到会话末尾 |
| `types` | string[] | 类型过滤；支持别名（如 `message`、`tool`）与精确类型（`user/message`、`assistant/message`、`tool/call`、`tool/result` 等） |
| `max_chars` | integer | 返回文本上限，1–200000；服务器还会受配置 `maxExtractChars` 限制 |
| `char_offset` | integer | 从结果文本的第几个字符开始返回，用于分页 |

成功返回 `{ ok: true, sessionId, mode, maxChars, totalChars, truncated, items[], hint }`。每个 item 含 `seq`、`type`、`time`、`text` 等。`items[].text` 是结构化摘要；模型推理内容不包含在抽取文本中。`truncated: true` 时用 `char_offset` 继续读取。

## context_rewind_prepare

只读生成一份可审阅的回退计划，不创建分支、不改文件、不退役会话。

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `target_seq` | integer，必填 | 来自 outline 的稳定边界 seq |
| `restore_files` | boolean | 是否在分支后恢复文件，默认 `true`；`false` 表示只回退对话 |
| `checkpoint_id` | string | 可选，指定一个不晚于保留前缀的检查点；省略时自动选最新可用检查点 |
| `overwrite_drift` | boolean | 允许在检测到外部漂移或无法确认漂移时继续，默认 `false`；仅在用户明确同意覆盖时使用 |
| `include_sensitive` | boolean | 是否允许恢复目标快照中**已经捕获**的敏感文件，默认跟随配置 `includeSensitive`；无法补回从未捕获的敏感文件，也不会删除当前未被捕获的敏感文件。事后传入不能扩大快照覆盖范围 |
| `note` | string | 可选备注（最多 4000 字符） |

成功返回的关键字段：

- `planId`、`status: "prepared"`、`sourceSessionId`
- `boundary`：`{ seq, kind, label, stable }`
- `exclusions`：本次生效的排除摘要（规则数、敏感规则数、`includeSensitive`、`excludeGlobs` 等）；目标快照中未被捕获的敏感文件不会因 `include_sensitive` 事后补回
- `forkAtSeq` / `retainedThroughSeq`：新分支保留 `0..forkAtSeq`；before-user 边界会保留到 `target_seq - 1`
- `discarded`：`fromSeq`、`toSeq`、`eventCount`、`typeCounts`、`nonReadOnlyCalls[]`、`unknownToolCalls[]`
- `checkpoint`：`{ id, anchorSeq, coversThroughSeq, snapshotId, trigger }` 或 `null`（`restore_files:false`）
- `coverage`：`{ required, ok, checkedThroughSeq, threshold, relevantCalls[] }` 或说明跳过的原因
- `workspace`：`{ roots, targetTreeDigest, workspaceDigestAtPrepare }`
- `diffPreview`：`{ counts, totalEntries, sample[], gaps[], excludedRules[] }`
- `drift`：`{ checked, baselineCheckpointId, baselineSnapshotId, baselineAnchorSeq, hasDrift, counts, sample, overwritten }`
- `externalSideEffects`：被丢弃范围内的非文件/未知工具调用摘要
- `notes[]`、`next`、`hint`

常见拒绝：

- `UNSTABLE_BOUNDARY`：`target_seq` 不是稳定边界；按 `details.nearestStableBoundaries` 重选
- `EMPTY_PREFIX_UNSUPPORTED`：之前没有可保留前缀（如 `seq=0` 的 before-user）
- `CHECKPOINT_GAP`：现有检查点未覆盖被丢弃的所有可变调用；选更晚的稳定边界或 `restore_files:false`
- `WORKSPACE_DRIFT`：工作区相对最新检查点有外部变化；`details.drift` 给出 counts/sample
- `DRIFT_UNVERIFIED`：缺少可验证的基线检查点，无法确认是否漂移
- `CHECKPOINT_NOT_FOUND` / `CHECKPOINT_AFTER_BOUNDARY` / `CHECKPOINT_CORRUPT`：显式 `checkpoint_id` 无效

## context_rewind_commit

有副作用的提交阶段。

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `phase` | `"branch"` \| `"restore"`，必填 | 执行阶段 |
| `plan_id` | string | `branch` 必填；`restore` 通常必填，当前分支只有一个候选时可省略 |
| `overwrite_drift` | boolean | 仅 `restore`：允许覆盖 `prepare` 之后的工作区变化，默认 `false` |

### phase = "branch"

校验计划与当前会话前缀，调用宿主的 session fork 创建新分支，然后：

- 确认分支前缀完整，创建分支根快照；
- 把父会话在切点前的检查点与工具覆盖记录复制到分支；
- 写父子谱系绑定，并把父会话标记为 retired；
- `restore_files:true` 时状态为 `branched`，否则直接 `committed`。

返回 `{ ok: true, phase: "branch", planId, status, sourceSessionId, sourceRetired: true, branch: { sessionId, cutSeq, inheritedEventCount, branchRootSnapshotId, ... }, filesRestore, warnings[], next }`。

- 重复提交已创建的分支会返回 `ok: true, alreadyBranched: true`，不会再次 fork。
- 失败码：`FORK_FAILED`（计划退回 `prepared`，可重试）、`BRANCH_VERIFY_FAILED`、`PLAN_STALE`、`PREFIX_MISMATCH`、`PLAN_IN_PROGRESS`、`PLAN_STATE` 等。
- 成功后当前会话已 retired，会在 `<dataDir>/handoffs/` 写入一条只含会话/计划标识符的切换提示；**切换 `branch.sessionId` 对应的会话继续**，不要继续在当前会话执行可变操作。Web 客户端半加载时，输入框上方的提示卡可在源会话空闲后自动切到分支，或由用户手动点击；CLI/未加载客户端半时由用户手动切换。

### phase = "restore"

只能在匹配的分支会话里执行。会再次验证谱系、前缀摘要、目标检查点/blob 与工作区状态，然后：

1. 取得工作区锁并重新扫描当前工作区；
2. 如相对 `prepare` 时的工作区有变化且未允许 `overwrite_drift`，返回 `WORKSPACE_DRIFT`（计划保持不变）；
3. 保存恢复前安全快照；
4. 以事务方式应用目标快照（独立隔离目录、校验写入，失败时尝试回滚）；
5. 成功后计划 `committed`、`filesRestore: "restored"`，并返回 `report`。

返回成功时包含 `{ ok: true, phase: "restore", planId, status: "committed", filesRestore: "restored", report, next? }`。已提交计划再次调用返回 `{ ok: true, alreadyRestored: true, ... }`。

失败码：

- `WORKSPACE_DRIFT`：恢复前出现新漂移；确认后可带 `overwrite_drift:true` 重试
- `RESTORE_FAILED_ROLLED_BACK`：失败但已回滚，计划 `restore_failed`，修复原因后可重试
- `RESTORE_INTERRUPTED`：回滚不完整或恢复中断，计划 `restore_interrupted`；保留现场并检查 `details.quarantineRoot` / 事务文件，不要盲目重试
- `NOT_BRANCH_SESSION`、`LINEAGE_MISMATCH`、`PREFIX_MISMATCH`、`BINDING_MISSING`、`BINDING_MISMATCH`、`NOTHING_TO_RESTORE`、`BLOB_MISSING`、`RESTORE_IN_PROGRESS`、`RESTORE_STATE_UNCERTAIN`、`RESTORE_LOCK_FAILED` 等

## context_rewind

用户已明确确认目标后的一步式回退：在同一个工具调用内执行 `prepare` → `branch` → `restore`。写入副作用、退役当前会话和会话切换限制与上面的两阶段流程相同。Web 客户端半加载时，分支切换提示卡可在源会话空闲后把浏览器工作区切到新分支；否则仍需用户手动打开新会话。服务端不会自动切换当前 agent 的会话上下文。

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `target_seq` | integer，必填 | 稳定边界 seq（先用 outline 确定） |
| `restore_files` | boolean | 是否恢复文件，默认 `true`；`false` 只建分支 |
| `checkpoint_id` | string | 可选，显式指定不晚于保留前缀的检查点 |
| `overwrite_drift` | boolean | 允许在漂移/无法确认漂移时继续，默认 `false`；仅在用户确认后使用 |
| `include_sensitive` | boolean | 是否允许恢复目标快照中已捕获的敏感文件，默认跟随配置；不能补回从未捕获的文件 |
| `note` | string | 可选备注（最多 4000 字符） |

行为与返回：

- 先以当前会话执行 prepare；若返回 `UNSTABLE_BOUNDARY`、`CHECKPOINT_GAP`、`WORKSPACE_DRIFT`、`DRIFT_UNVERIFIED` 等错误，不创建分支，直接返回该错误对象。
- prepare 成功后执行 branch；分支失败返回 `{ ok: false, oneStep: true, phase: "branch_failed", planId, plan, error }`，其中 `error.code` 为 `FORK_FAILED` / `BRANCH_VERIFY_FAILED` 等。分支成功后如果 `restore_files: false`，返回 `{ ok: true, oneStep: true, phase: "branched", planId, sourceSessionId, branchSessionId, plan, branch, restore: null, next }`。
- 需要恢复文件时，在新分支会话上执行 restore：
  - 成功：`{ ok: true, oneStep: true, phase: "complete", planId, sourceSessionId, branchSessionId, branch, restore, next }`，计划状态 `committed`，文件已恢复；
  - 文件恢复被拒绝或失败：`{ ok: false, phase: "branch_created_restore_failed", planId, sourceSessionId, branchSessionId, branch, restore, error, next }`。此时分支已存在且父会话已退役，**不要再次调用 `context_rewind`**；切换到 `branchSessionId` 后用 `context_rewind_commit { phase: "restore", plan_id, overwrite_drift? }` 重试。典型错误：`WORKSPACE_DRIFT`（用户确认后带 `overwrite_drift:true` 重试）、`BLOB_MISSING`、`RESTORE_FAILED_ROLLED_BACK`、`RESTORE_INTERRUPTED`。
- 返回的 `next` 为 `{ action: "switch_session", branchSessionId, requiresSessionSwitch: true, instructions }`（分支成功时）；文件恢复失败时 `next.action` 为 `"switch_session_then_restore"`。
- 分支是本次新建的（`branch.alreadyBranched !== true`）时，会尝试调用当前工具的 `concludeTurn`（与 `commit phase=branch` 一致），随后才执行文件恢复；重复/幂等调用不再重复结轮。

## 数据目录

默认数据目录解析顺序：

1. 插件配置 `dataDir`
2. `$DSH_HOME/profiles/$DSH_PROFILE/context-rewind`（未设置时 `DSH_HOME` 默认为 `~/.dsh`，`DSH_PROFILE` 默认 `default`）
3. `$DSH_PROFILE_DIR/context-rewind`

目录结构：`snapshots/<snapshotId>.json`（快照元数据）、`trees/`（按 `treeDigest` 内容寻址的不可变工作区树，快照 v2 引用它；旧的 v1 内联工作区仍可读取）、`objects/<xx>/<sha256>.data`（文件 blob）、`sessions/<encodedSessionId>/checkpoints/`（检查点）、`sessions/<encodedSessionId>/checkpoint-index.json`（轻量索引）、`sessions/<encodedSessionId>/calls/`（工具覆盖记录）、`sessions/<encodedSessionId>/retired.json`（退役标记）、`plans/`（回退计划）、`transactions/`（恢复事务日志）、`quarantine/<txId>/`（恢复时被替换的文件；回滚失败时保留现场）、`bindings.json`（父子谱系绑定）、`locks/`（工作区根锁与存储级 `store.lock`）、`handoffs/<hash>.json`（分支切换提示，仅标识符）、`scan-cache.json`（持久化扫描缓存）、`crypto.json`（加密盐）。

快照去重：同一会话内工作区扫描摘要未变化时，检查点复用已有快照；不同快照共享相同的 `trees` 与 blob。并发写入同一内容寻址文件时容忍竞争。扫描缓存按文件绝对路径记录 `lstat` 元数据指纹与 SHA-256，指纹未变且 blob 存在时复用摘要；损坏的缓存会改名为 `*.corrupt-*` 并回退为重新扫描。

检查点列表使用每会话轻量索引 `checkpoint-index.json`（缺失或与检查点目录不一致时自动重建），不改变检查点数据格式。

默认排除 `.git` 等目录、内置敏感凭据规则、配置 `excludeGlobs` 与每根 `.dshignore`（限制 1 MiB）；只有配置 `includeSensitive: true` 后生成的快照才会捕获内置敏感规则匹配的文件。文件内容默认以明文 SHA-256 寻址存储；宿主设置 `keyEnv` 后新写入的 blob 以 AES-256-GCM 密文保存，元数据仍为明文。

`scripts/store-gc.mjs` 提供存储报告、检查点保留与清理；GC 经 `locks/store.lock` 与插件快照/恢复/存储写入及 `store-encrypt` 串行化，但仍建议 DSH 空闲时运行：

```bash
node scripts/store-gc.mjs --report              # 仅输出存储报告
node scripts/store-gc.mjs --dry-run             # 预览清理孤儿树/blob
node scripts/store-gc.mjs --dry-run --keep 50   # 预览每会话保留最新 50 个成功检查点的结果
node scripts/store-gc.mjs --keep 50             # 保留策略并清理
node scripts/store-gc.mjs --data-dir <dir>      # 显式数据目录
```

`--keep N` 仅作用于成功检查点；未完成计划/事务引用的检查点、缺口检查点、分支谱系所需快照与活跃状态会被保留。默认不自动淘汰检查点，必须显式传 `--keep`。清理会移除被淘汰检查点的快照以及不再被引用的 blobs 与孤儿树。

加密迁移在 `keyEnv` 口令已设置的前提下运行 `node scripts/store-encrypt.mjs --data-dir <dir>`（可先加 `--dry-run`），可重复执行，已加密 blob 会跳过；`--key-env NAME` 指定口令环境变量名。缺失密钥读取密文报 `ENCRYPTED_BLOB_KEY_MISSING`，口令不匹配/密文损坏报 `BLOB_DECRYPT_FAILED`，加解密时未配置口令报 `ENCRYPTION_KEY_MISSING`。`.dshignore` 超限或非普通文件报 `DSHIGNORE_TOO_LARGE`。

配置 `extraReadOnlyTools` 支持 `*` 通配符（例如 `context_history_*`）；通配符是调用方显式声明的只读策略。
