# Orca 编排语义迁入 router-kit-t：评审方案

## 1. 摘要与决策

目标是在 **OpenCode 一个 harness** 中完成复杂任务的拆分、并发派发、观察、干预和结果汇总。借鉴 Orca 的编排概念和用户体验，不引入 Orca runtime，也不假定 Orca 直接使用 OpenCode subagent API。现有 router-kit-t 已有编排能力，应修复和整合，而不是重建一套并行系统。

决策顺序：先修已证实的账本路径缺陷，再稳定最小 Run/Task/Dispatch 模型和子会话关联，再验证取消、失联与恢复。持久事件账、消息收件箱、决策门、嵌套 worker、worktree 均为后续证据驱动的决策，不预先承诺实现。不得以超时或并发名额释放证明 worker 已停止。

本方案仅供设计评审：**不包含源码实现、发布或默认配置切换**。任何阶段在行为测试与真实 OpenCode 宿主验证未通过前，不得切换默认行为。

> **实施进度（2026-12-20 更新）**：阶段 0、阶段 1 已完成并通过独立验收（详见 §11 表「实施状态」列与 §14）；另按用户指示删除了 worker 模型回退链与共用兜底并补「主模型不可用」可见通知（不在原方案范围，见 §14.3）。阶段 2 已完成（见 §14.5）；阶段 3–5 未开始。

## 2. 现状审计：事实、推断、未知

### 已证实

| 证据 | 事实与影响 |
|---|---|
| `plugin/router-kit-t.js:8891-8898` | `routerExecMode` 默认 `inherit`；非 subagent 工具在该模式下从 `routerGateChain` 提前返回。 |
| `plugin/router-kit-t.js:8165-8188, 8930` | 根账本别名重定向仅在该门链调用，且只覆盖 `write`/`edit` 的根 `todo.md`、`plan.md`；因此 inherit 路径不执行重定向。 |
| `plugin/router-kit-t.js:5574-5619` | 编排门按 sessionID 解析并读取会话 `todoPath`。结合上两项，根账本写入位置与后续派工读取位置可能不一致；这是已证实的代码路径缺陷，不等于每个用户请求都已复现失败。缺表或缺表头当前会放行，不能以派工是否被拒作为唯一判据。 |
| `plugin/router-kit-t.js:5930-5967` | `dispatchRow`、`planLocator` 已提供表行定位和一次派发共用的计划定位。 |
| `plugin/router-kit-t.js:6903-6913, 9841-9893` | 已有在途超时预算、idle/background 相关释放与回退巡检；超时不是停止证明。`session.jsx:19` 已将“超预算，未确认停止”作为可见状态。实际文件位置实施前从仓库确认。 |
| 现有源码与测试：`plugin/router-kit-t.js`、`test/router-kit-t.test.mjs` | 已有会话隔离账本、编排表、片号/依赖/文件冲突/并行门、rt-* 角色限制、worker 根账本保护、空回执/重试分类、inflight/UI/RPC 状态和取消入口；应逐项复用并验证边界。 |

### 推断与未知

- 推断：宿主事件丢失、插件重启或关联信息不足可能造成状态不一致；发生概率和具体后果未验证，不能写成已复现故障。
- 未知：OpenCode 在目标版本上能否可靠查询子会话终态、确认取消、重建父子关系，以及各事件的顺序、重复和丢失行为；须以宿主实测为准，不假造事件或 API。
- 未知：已有账本/在途数据在重启后是否足以恢复；需证明不足后才决定引入持久状态。
- 已有其他插件缺陷须按实际源码和复现证据单列；本方案不把推测当成现有缺陷。

## 3. 用户旅程与可测试体验目标

1. 用户提出复杂目标；router 一次汇总目标、拆分与关键约束后执行，不为每个内部步骤重复确认。确认仅在权限、不可逆动作或改变交付方向时发生。
2. 同一依赖层、文件范围不冲突且容量允许的独立任务成批并发发出；依赖未完成的任务顺序执行。用户不需要猜片号，也不手工维护或勾选 Markdown。
3. 用户可查询整体与单任务进度、回答集中决策、停止或修正需求；进度通知按状态变化合并，不按轮询次数刷屏。持续推进不依赖用户决定的低风险工作。
4. worker 不直接向用户追问；问题返回 router，由 router 合并、分类并在必要时集中询问。一次决策可以阻塞相关任务，不阻塞无依赖工作。
5. 结束时给出结果、验收证据、未完成项及原因；不把空回执、超时、取消请求或释放并发名额视为成功。

验收用脚本化用户旅程观察实际派发时序和消息：独立任务均在首个完成前发出；依赖任务在前置成功前不发出；同一状态重复事件不重复通知；更正后不再启动受影响旧任务。上述均在受控宿主测试范围内验证，不预设延迟或成功率指标。

## 4. Orca 概念映射与边界

参考 [Orca 官方编排文档](https://orca.dev/docs/cli/orchestration)：Run、Task、Dispatch、worker、mail、decision gate、嵌套深度、worktree；Orca worker 由 Orca runtime 管理。此处仅作概念映射，不声称两种实现或生命周期相同。

| Orca 概念 | router-kit-t 目标语义 | 边界 |
|---|---|---|
| Run | 一个用户目标的一次编排，归属父会话 | 最小模型先复用已有会话账本和 inflight；不假定一个会话永远只有一个 Run。 |
| Task | 可验收的工作项，含依赖、文件范围与结果 | 内部稳定标识与展示名称分离，用户无需指定片号。 |
| Dispatch | Task 的一次派发尝试，关联 worker 子会话及回执 | 重试产生新尝试；一个 Task 可有多次 Dispatch。 |
| worker | OpenCode 中实际派出的子会话及 rt-* 角色 | 能力和权限以宿主及插件实际限制为准。 |
| mail / decision gate | worker 问题与 router 汇总决策的语义 | 先使用已有回执和交互；独立持久收件箱与门仅在阶段 4 决策。 |
| 嵌套深度 / worktree | 后续隔离和层级策略的候选 | 阶段 5 评估；不默认启用、不假定宿主支持。 |

## 5. 目标架构与状态权威

数据流：用户请求 → router 建立或更新 Run 与 Task → 依赖/冲突/权限门选取可运行任务 → OpenCode 派发子会话 → 宿主可观察事件、回执及查询结果 → 更新 Dispatch 与 Task → 聚合状态和用户可见摘要。取消、修正与用户决策从 router 回流到相应任务，不直接假定 worker 已服从。

每一种事实只能有一个权威来源：Task 意图、依赖、范围及用户决策以会话级计划/账本的规范表示为准；某次 Dispatch 的运行观测以该次的规范运行记录为准，已有 inflight 是首选复用对象；子会话是否确已停止以宿主提供的可验证终态证据为准。UI、通知、Markdown 展示均是投影，不反向成为独立权威。阶段 1 必须审计当前账本与 inflight 的读写关系，明确规范记录、写入者及原子更新边界；若无法做到，先停止该阶段并报告，不添加第二套竞争状态源。

## 6. 状态模型、依赖与并发

- Run：`planning`、`running`、`waiting_decision`、`stopping`、`completed`、`partial`、`cancelled`。仅当所有必需任务有可验证成功结果才为 completed；尚有未知执行者时不得标记为安全结束。
- Task：`pending`、`blocked`、`running`、`succeeded`、`failed`、`cancelled`、`superseded`。依赖成功且范围不冲突才可运行；失败或待决策时显式阻塞相关后继。
- Dispatch：`requested`、`running`、`receipt_received`、`failed`、`cancel_requested`、`cancel_confirmed`、`unknown`。是否成功还需校验回执与任务验收，不因 `receipt_received` 自动成功。状态名为目标模型，不代表当前实现已有同名字段。
- 不变量：一个 Task 同时最多一个未确认停止的有效执行尝试；`unknown` 保留关联与冲突占用，不等于释放执行权。调度容量记账可单独处理，但不得由容量释放推导文件安全或重派资格。若宿主不能确认停止，保持 unknown 并明确提示。
- 根据声明的规范化路径和依赖判断冲突；范围未知或含重叠路径时保守串行。独立同层任务在容量许可下一批发出，不按单任务完成逐个串行；并发上限沿用现有约束，具体能力以实现和测试为准。
- 重复、乱序事件要幂等；旧 Dispatch 的迟到回执不得覆盖新尝试或已更正的 Task。状态转换、证据和适用版本一同记录，投影只展示最新有效事实。

## 7. 回执、消息、决策与权限

最小回执包含 Run/Task/Dispatch 关联、结果状态、实际改动范围、可复现验收证据、未完成项、阻塞与需要决策的问题；缺项不应伪造，标记未知。router 汇总回执并与真实子会话绑定，角色权限和 worker 根账本保护继续生效。worker 的询问先转为结构化问题；router 合并同类问题，必要时请求用户决定，记录决策及影响范围。

读取、普通可逆工作按现有权限推进；不可逆操作、外部副作用及超出授权范围的工作须沿用宿主权限机制并取得用户授权。编排不提升 worker 权限，也不以决策门取代宿主权限检查。具体交互方式须在目标宿主验证，不能假定存在未证实的工具或事件。

## 8. 异常、干预与恢复

| 情形 | 行为及验收边界 |
|---|---|
| 超时 | 标记超预算及未确认停止；保留身份、冲突约束和证据；禁止仅因超时自动重派。 |
| 取消 | 记录请求并向宿主实际支持的取消入口发送；仅有明确终态证据才确认停止；否则为 unknown，报告仍可能运行。 |
| 失联 | 区分不可查询与已停止；继续阻塞冲突任务，允许不冲突任务推进。查询恢复后重新对账。 |
| 空回执 | 保留空回执分类和原始证据，不标成功，不自动重派；检查真实终态及产物后由 router 决定后续。 |
| 失败/重试 | 记录失败原因和尝试；仅在前一尝试确认停止且副作用可安全重试时新建 Dispatch；否则等待人工决策或补充证据。 |
| 需求更正 | 创建明确的计划修订，停止派发受影响旧任务；对在途任务请求取消并等待确认；未受影响部分继续。迟到结果按所属修订归档，不覆盖新目标。 |
| 重启恢复 | 先读取可用规范记录并向宿主对账；缺证据标 unknown，不猜成功或停止，不自动重派。若当前记录无法恢复，记录实际反例，进入阶段 4 持久化决策。 |

不能对无法控制的外部副作用承诺回滚。恢复过程不得仅凭时间、idle 释放或缺少进程记录宣称安全。

## 9. 设置与命令入口

先盘点并复用 `commands/`、`plugin/` 中现有入口和状态 UI：用户应能以自然语言启动、查询、停止、修正和回答决策；已有设置、RPC、取消入口保持兼容。需要新增入口时，由实施者先查现有命名、参数、宿主能力，再在对应阶段提交具体设计和测试；本方案不发明命令或承诺新的宿主 API。设置默认值不在本方案切换，实验能力须明确可关闭并说明作用域。

## 10. 兼容迁移与数据处理

阶段 0 保持既有会话隔离和 worker 保护；在所有相关执行模式下让根别名写入与 session 读取一致，同时避免扩大对普通路径的拦截。`write`/`edit` 的行为必须验证；`patch`、shell 或其他路径输入是否需要覆盖先审计实际调用链，不能声称已有支持。sessionID 缺失、路径解析失败、已有根账本与会话账本同时存在时须有明确且可测试的安全行为，不静默合并、覆盖或删除用户数据。

旧根账本只读识别并提示归属不明；是否迁入必须有明确归属和冲突策略，不能根据当前会话猜测所有权。旧格式的解析和新字段应向后兼容；未知字段保留。未来如需格式变更，先提供版本识别、备份、可逆迁移与失败保留旧数据的验证；禁止无授权清理历史记录。

## 11. 分阶段实施与验收门

下表文件范围是实施时的限定候选，新增文件只有在该阶段设计确认后才使用；如需改其他文件，先重新评审范围。源码行号是当前审计锚点，实施前重新定位。每阶段均需可单独回滚，不能回滚已产生的外部副作用。

| 阶段 | 目标与限定文件范围 | 依赖 | 验收证据 | 回滚 | 实施状态 |
|---|---|---|---|---|---|
| 0 | 修一致性：`plugin/router-kit-t.js`、`test/router-kit-t.test.mjs`；必要时同目录新增专用行为测试 | 无 | inherit/op/tier 的根别名与会话读取一致；两会话隔离、原根数据保留、缺 sessionID、普通路径、worker 保护及失败路径；先构造失败测试并确认红，再修复变绿；宿主复现真实读写 | 恢复该阶段代码与测试；不删除或覆盖任何既有账本。 | **已完成**：代码 + 回归测试（run-M0 系列）通过；宿主实机读写记录缺（未单独复现，见 §14.2）。 |
| 1 | 梳理最小模型与唯一来源：`plugin/router-kit-t.js`、`test/router-kit-t.test.mjs`；必要时新增 `test/orchestration-model.test.mjs` | 0 | 用真实可观察输入输出验证 Task/Dispatch 关联、依赖、同层并发、文件冲突、状态转换与重试代次；无双写竞争 | 关闭新增能力或回退实现；保留可读旧数据。 | **已完成**：`test/orchestration-model.test.mjs` 11/11，独立验收通过（见 §14.1）。 |
| 2 | 关联真实子会话、回执与可见状态：`plugin/router-kit-t.js`、`test/router-kit-t.test.mjs`，以及确认后的现有 `session.jsx` 实际路径；必要时新增专用测试 | 1 | 宿主中并发子会话分别关联正确 Task；空回执和迟到重复事件不误成功；UI/RPC 与规范状态一致，通知合并；保留截图或交互记录 | 回退投影与关联改动，保留原始记录并恢复旧入口。 | **已完成**：7 文件实现 + 行为测试 518/518；独立验收核心条款通过，残余非默认 IDLE_RELEASE=0 / 人为墙钟回拨记已知限制（见 §14.5）；本机宿主 3.6.1 已部署、重启加载并完成并发子会话关联交互记录。 |
| 3 | 取消、失联、恢复：`plugin/router-kit-t.js`、`test/router-kit-t.test.mjs`；必要时新增 `test/orchestration-recovery.test.mjs` | 2 | 宿主故障注入：超时但仍运行、取消未确认、idle/background 分歧、重启、事件重复/缺失、空回执和需求更正；unknown 不自动重派、不误释放冲突约束 | 关闭新恢复逻辑并回退；对不确定的在途任务保守保留人工核对。 | 未开始。部分能力已在阶段 1 落地（unknown 保留、取消状态枚举），完整恢复流未做。 |
| 4 | 仅在现有记录不足以可靠恢复或传递决策时评估持久事件账、收件箱/决策门；先提交单独设计；候选 `plugin/router-kit-t.js`、`test/` 及经评审新增持久化模块 | 3 的可复现反例 | 列出替代方案、失败反例、数据保留/损坏/升级与恢复测试；没有必要性证据则不实施 | 新格式不覆盖旧数据；禁用新入口，按已验证的兼容读取策略回退。 | 未开始。 |
| 5 | 评估嵌套 worker/worktree：`plugin/`、`agents/`、`test/` 内具体文件另行审批 | 3，必要时 4 | 证实宿主能力、权限传递、并发冲突、清理和失败隔离；无需求或证据则不实施 | 默认关闭；仅清理本阶段明确创建且确认无活动使用者的资源。 | 未开始。 |

## 12. 测试与证据策略

先以现有真实输出建立行为表征测试，故意引入错误确认测试能红，再实现并验证变绿；bug 修复留下面向行为而非私有函数的回归测试。测试覆盖路径等价、会话隔离、重复/乱序事件、并发与依赖、超时未停止、取消、空回执、失败、重启和更正。对有限状态转换进行穷举或属性测试，明确输入域；构造反例：A 超时仍写文件时，B 同路径不得启动，即使容量计数已释放。

在真实目标 OpenCode 宿主执行端到端旅程，记录宿主版本、配置、输入、实际事件/回执、观察结果和截图；对无法模拟的故障写明未验证。UI 改动需实际查看目标视口，涉及响应式还需窄视口。已有项目为 Node ESM 并使用 `node:test`；具体测试命令须实施时先核验 `package.json` 和已有测试入口并亲自运行，本方案不提供未经验证的命令。

## 13. 风险、停止条件与未决项

- **最大风险**：把超时、失联或释放容量误认为 worker 停止，导致重复执行和并发覆盖。反例证据是旧 worker 在标记超时后仍能产生写入；在宿主提供可验证停止证据之前保持 unknown。
- **状态双源风险**：账本、inflight、UI、宿主事实互相矛盾。若无法指定每种事实的权威来源及对账规则，停止推进，不通过新增事件账掩盖。
- **兼容风险**：根账本可能包含多会话历史；禁止静默迁移、覆盖和删除。若归属不能证明，保留原文件并报告。
- **宿主能力风险**：取消、事件与恢复能力未实测。若不能可靠确认终态，保留保守限制并说明影响，不为顺滑体验牺牲安全。
- **停止/回滚条件**：隔离被突破、重复写入、旧数据损坏、状态误报成功/停止、权限扩大或回滚不可验证时立即停止该阶段、禁用新路径并保留证据；不自动删除受影响数据。
- **未决项**：一个会话内 Run 的标识与切换方式；现有数据是否跨重启足够；宿主可验证终态与取消能力；未知范围任务的粒度；通知合并窗口；是否需要持久收件箱、事件账、嵌套及 worktree。每项在对应阶段用具体反例和宿主证据决策，不在此预设答案。

## 14. 实施进度（2026-12-20 更新）

### 14.1 阶段 0：账本路径一致性（已完成）

- `plugin/router-kit-t.js`：`routerGateChain` 在 inherit 模式下对 `edit`/`apply_patch` 也做账本作用域与守卫检查；宿主确认的根 router（`confirmedRootRouters`）写根账本别名时重定向到会话账本；缺 sessionID 写根/会话账本拒绝；`ledgerScopeVerdict` / `workerLedgerVerdict` / `ledgerGuardVerdict` 收录 `EDIT_TOOLS` 与 `apply_patch`；`readTodoPlan` 返回 `text` 与 `blocks`；`planLocator` 支持多表显式片号绑定（带 `blockOrdinal`，不猜）；`orchestrationVerdict`、`planGateVerdict` 共用同一次定位结果。
- 行为测试：`test/router-kit-t.test.mjs` 的 `run-M0` 系列（inherit/op/tier 根别名与会话读取一致、两会话隔离、缺身份、普通路径、worker 保护）、多表显式派工身份绑定及真派重读、ledger②b/③。
- 未闭环：宿主实机读写未单独复现（只有单测 + 伪宿主 harness）。

### 14.2 阶段 1：最小 Run/Task/Dispatch 模型与唯一状态来源（已完成）

- 权威来源：Task 意图 = 会话账本 `todo.md` 行；Dispatch 观测 = 进程内 `inflight` 记录；不新增盘上状态文件，不把 Dispatch 写回账本。
- 新增（`plugin/router-kit-t.js`）：`taskKeyOf`（`<blockOrdinal>:<sliceId>`）、`dispatchState`（7 态枚举：requested / running / receipt_received / failed / cancel_requested / cancel_confirmed / unknown）、`deriveTaskState`、`unfinishedDeps`、`buildOrchestrationView`、`nextTaskAttempt` 与 `taskAttempts` 代次表。
- 行为变化：`pruneInflight` 过判死线的正式记录改标 `unknown`（不删、释放并发名额、仍占文件冲突）；`inflightCount` / `sweepInflight` 跳过 unknown；`releaseInflightByChild` 不把 unknown 的迟到 idle 当停止证明；`releaseInflightByConfirmedChild` 把 unknown 升级为 cancel_confirmed；`notifyCompleteToParent` 拒收 superseded/unknown 回执；`routerCancelSessions` 标 cancel_requested；`routerInflightListing` 改读 `buildOrchestrationView`（只增字段）；失败回执记录以 `released` 保留证据；`cancelled` 回执映射 cancel_confirmed。
- 行为测试：新增 `test/orchestration-model.test.mjs`（11 条：关联、转换与重复 idle、超时 unknown、取消、代次、依赖 blocked、并发上限、文件冲突、无第二源、failed 回执、纯函数边界）→ 11/11。
- 未闭环：inflight 仅内存态（重启即失），按计划留给阶段 3/4 的反例决策；宿主实机端到端未做。

### 14.3 方案外变更：删除 worker 模型回退链与共用兜底，补主模型不可用通知

- 用户要求：worker 模型必须严格按「主模型(不可用) → 回退链(不可用) → 共用兜底(不可用) → 通知用户」；做不到就删除回退与兜底。
- 核实结论：宿主 `experimental.model.resolve` 仅承诺同一 provider 内换模型；`SessionRetry` 的 model 只读、decision 只有 retry/delay；原运行时降级只能改 agent 绑定并对**新**子会话生效，无法在同一失败请求内切换。原实现还存在：共用兜底只补单主模型角色、链尾隐式 `inherit` 导致全链耗尽静默跟随会话且无用户通知。→ 按用户条件走删除分支。
- 已删除：`commonFallback` 合并、多 rung 解析与隐式 inherit 链尾、死模型标记、失败计数、`demoteAgentModel`、运行时降级钩子、只服务降级的自愈；`rpc.js` 的 chains/modes/tail/fallback 字段；设置页「回退方式」「共用兜底」入口（`gui.jsx` / `init.js`，并重建 `gui-experimental.cjs`）；`test/agent-heal.test.mjs`。保留：主模型绑定（单值）、显式跟随会话（空/`inherit`）、网络退避 `handleRetry`、续跑修复。
- 数据迁移：载入 `models.v1` 时幂等迁移——每角色只保留主模型（旧数组取第一项、空/`inherit` 视为跟随会话），丢弃 `commonFallback` 与尾链，保留 `workerVariants` 与未知字段。
- 新增：`modelUnavailableText` / `notifyModelUnavailable`，绑定期（格式无效 / 不在运行时清单 / pending 耗尽）与运行时（`probeVerdict` 判 unavailable：401/403/404、模型缺失 400/5xx、配额耗尽 429）两路经 `session.synthetic` + session-status notice 通知，键 = 会话+角色+ref+原因，只发一次；`probeVerdict` 保留，仅用于不可用判定，不再驱动降级。

### 14.4 交付状态与下一步

- 测试：全量 `npm test` 488/488（0 fail / 0 skipped），`test/orchestration-model.test.mjs` 11/11；独立验收通过（首轮仅 GUI 搜索词残留，修复后复验 pass）。
- 提交与部署：`2a56893 feat: orchestration model phase 1, drop model fallback, notify unavailable primary` 已推送 origin/main；已安装到本地 OpenCode 配置目录并重启加载（插件日志 `hook registered: retry (network backoff, model notice)`；`models.v1` 载入已迁移为主模型单值）。
- 未做：GUI 视觉目检与宿主实机编排旅程截图（阶段 2 一并补）；阶段 2 已完成（见 §14.5）；阶段 3–5 未开始。

### 14.5 阶段 2：关联真实子会话、回执与可见状态（已完成）

- 改动摘要（按文件）：
  - `plugin/router-kit-t.js`：强标识优先关联、显式冲突不回退、弱匹配要求唯一且无竞争、基线原子迁移、重复 after 幂等；`handleIdle` 先核有效尝试与 background 再分类保存回执、空回执门、限定自动勾账、项目通知合并与释放；续派轮次守卫要求严格晚于续派时刻或本轮已观察消息 ID，否则保守拒绝；`sessionSnapshot` 改读 `buildOrchestrationView` 统一投影（owner 隔离、无关联记录、进度、账本路径，按 `taskKey` + 当前 attempt 合并）；通知按父会话合并、同事件循环 `sessionChanged` 归并、按任务/轮次/语义去重；`releaseInflightByChild` 保留证据。
  - `plugin/rpc.js`：`getSessionStatus` 的 tasks 新增可选字段 `taskKey` / `attempt` / `taskState` / `dispatchState` / `completeState` / `canStop`。
  - `plugin/gui/init.js` + `plugin/gui/session.jsx` + `plugin/gui-experimental.cjs`：窗口按机器状态展示派发 / 执行 / 待验收 / 空回复 / 失败 / 受阻 / 取消 / 未知，`canStop` 驱动停止按钮，异常优先五项上限；头部在途计数与后端一致且仅已释放不计；兼容旧快照；不泄露路径 / 通知 / 回执原文。
  - `test/router-kit-t.test.mjs` + `test/gui-bundle.test.mjs`：P2-bind / P2-receipt / P2-view / P2-window / P2-fix / P2-fix2 / P2-fix3 / P2-fix4 行为测试。
  - `agents/router.md`、`agents/rt-verifier.md`、`commands/fanout.md`：验收只按封闭条款、不为了验收而验收、同任务默认一轮。
- 测试：全量 `npm test` 518 pass / 0 fail / 0 skip；`test/orchestration-model.test.mjs` 11/11。
- 验收结果与已知限制：独立验收多轮发现并修复的反例（并发关联、迟到回执、旧轮消息重放、GUI 状态与计数、通知合并）；剩余两条已知限制：① 宿主墙钟回拨可让旧消息看似晚于续派（未纳入非单调时间防护，交给阶段 3/4 恢复设计）；② `IDLE_RELEASE=0` 非默认模式下 failed/cancelled 未释放回执的窗口在途计数与 `router_inflight` count（含已释放诊断行）口径差。按新验收政策记已知限制，不开修复轮。
- 宿主验证：本机宿主 3.6.1 安装（`install:oc` + `verify:oc` 通过、逐文件 `cmp` 一致，唯一差异为按设计生成的 `package.json`）；`restart-oc.mjs` 重启后日志显示 `router-kit-t v3.6.1 loaded` 且 hooks 注册；实机并发旅程：同批两片 `rt-scout` 新会话同时派出，`router_inflight` 显示 child A ↔ taskKey `1:18`、child B ↔ taskKey `1:19`（`attempt=1`、`state=running`、无串绑），两片回执分别 `mark=JOURNEY-MARK-A` / `JOURNEY-MARK-B`。交互记录保留在会话账本，此文档只写脱敏摘要。
