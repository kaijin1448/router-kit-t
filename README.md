# router-kit-t

给 OpenCode 2.x 用的档位路由与编排插件包（当前版本 3.6.4）。

## 快速开始

从仓库目录执行 `node ./bin/install.mjs`，再用 `node ./bin/verify.mjs` 检查安装文件和登记。打开「设置 → Router」核对运行版本与 Agent。要自动选档，把档位选择器放在 Default；要拆分任务，手动选择 `router` 或将它设为新会话默认。首次使用可直接复制设置页提供的只读示例到项目会话发送。

桌面端会话标题旁的 Router 入口显示本轮选档来源、档位和在途任务数。点开可看判定详情、任务进度和通知，复制账本路径，或停止已确认在途的直接子任务。工具错误可在宿主原生工具卡查看。状态保留在当前服务实例内，重连按会话读取；服务重载后可用磁盘上的会话账本核对产出。

### 遇到问题时

- 补丁找不到预期行：按最新文件的完整行重建上下文。只含上下文的空修改块会被预检提示。文件名相同不足以认定已恢复；同一轮、同一会话、单文件增删内容指纹一致且唯一的成功重试才会在后台关联。
- 写入后报错或多文件部分失败：先看实际文件、差异与 `.router/sessions/<会话ID>/proxy.log`，不要重复整份写入。插件会区分本次未应用、部分完成、已写入和待核对。
- 每轮很慢或未选档：先检查是否手选档位，再看会话详情的判官路径与耗时。设置页连接测试会发真实请求。`/judge` 是当天日志摘要，不代表本轮。
- 模型没有绑定：刷新清单，对比角色的主模型与插件绑定，再查 `/modelmap`。仅配置声明不等于服务已加载。无配置也可以跟随会话开始。
- 未派活或等待超时：核对当前 Agent、任务依赖和并行额度。预算提醒与记录回收不代表任务停止。确认停止后再续作。
- 分享问题：高级与诊断 → 预览并导出。导出使用字段白名单，判官原始日志另含用户文本，不包含在导出中。

每条消息进来，插件先判它的难度，把这一轮请求的推理档位改成 low / medium / high / xhigh / max 里对的那一档；另附一套编排 agent：`router` 拆活派活，4 个 worker（`rt-advisor` / `rt-scout` / `rt-builder` / `rt-verifier`）分工执行。配置全部在 OpenCode 的「设置 → Router」页里，没有独立面板，也不启后台常驻服务。

宿主确认的根 router 可自拟方案。`ROUTER_KIT_T_SELF_PLAN` 未设置或为 `auto` 时，自动白名单目前只识别指定本地 `.md` / `.txt` 文档的错别字修正和示例复查，例如「修正 README.md 错别字，复查 README.md 示例」；测试和其他小修不属于白名单。原始请求、账本和派工动作须一致，路径须具体且在项目内。`0` 或非法值关闭自动放行，`1` 使用账本表下独立标记的显式模式。身份未知或子会话、部署、权限、凭据、删除、越界、高风险、范围不明或含未知附加动作时交给 `rt-advisor`。预检和派工硬门及其他权限与编排门保持生效。

## 安装

这节解决：在一台新机器上把这个包装进 OpenCode，以及装完还要配什么。

前置：Node.js >= 20、OpenCode Desktop 2.x。

本包没有发布到 npm registry（只在 GitHub），所以要 clone 后本地安装：

```bash
git clone https://github.com/kaijin1448/router-kit-t.git
cd router-kit-t
node ./bin/install.mjs
```

不需要 `npm install`：`bin/` 下的脚本只用 Node 内置模块，设置页使用随仓库提供的 Psychoscript 插件 `plugin/gui/plugin.toml` 与 `init.js`。

安装器做四件事，重复执行只逐文件覆盖、不删文件、不动已有数据：

| 动作 | 目标 |
| --- | --- |
| 复制插件文件与 `package.json`（版本刷新） | `~/.config/opencode/router-kit-t/` |
| 复制 5 个 agent | `~/.config/opencode/agents/` |
| 复制 `fanout.md` | `~/.config/opencode/commands/` |
| 在全局 `opencode.jsonc` 的 `plugins` 数组登记 `"./router-kit-t"` | 改前写 `.bak-<时间戳>` 备份 |

`--dry-run` 只打印计划。首次接管和后续更新遇到同名冲突时，旧文件先复制到配置目录下的 `router-kit-t-files-backup-<时间戳>`；当前包的文件指纹记录在 `router-kit-t/.installed.json`。用 `/reload` 可请求宿主重新加载，实际加载以设置页的版本为准。

### 按用途选择配置

打开「OpenCode 设置 → Router」：

| 行 | 建议 |
| --- | --- |
| 判官模型 | 选一个在 `opencode.jsonc` 里写了 `apiKey` 的 provider（如 `deepseek-direct/deepseek-flash`）。走 HTTP 直连，约 300–500 ms。留空 = 跟随主对话；若主对话是内置 provider（凭据在 OpenCode 内部），判官只能走宿主生成，慢 5–18 秒 |
| Worker 模型 | 5 行主模型 + 1 行全局兜底。留空 = 跟随主对话 |
| 运行概况 → 新会话默认 Agent | 可选。选 `router` 让新会话默认使用编排模式 |

静态体检不发模型请求。脚本读 `OPENCODE_CONFIG_DIR`；插件优先读 `ROUTER_KIT_OPENCODE_DIR`，否则也接受 `OPENCODE_CONFIG_DIR`。使用自定义目录时请确认二者一致。

## 卸载

这节解决：怎么干净撤掉本包，以及哪些东西不会被顺手删掉。

```bash
node ./bin/uninstall.mjs              # 撤登记 + 删插件目录，data/ 先备份到旁边
node ./bin/uninstall.mjs --dry-run    # 只打印计划
node ./bin/uninstall.mjs --purge      # 连数据备份一起删
```

清理范围：

| 项 | 处理方式 |
| --- | --- |
| `opencode.jsonc` 的 `plugins` 条目 | 只删 `./router-kit-t` 那条（改前 `.bak-<时间戳>`） |
| `~/.config/opencode/router-kit-t/` | `data/` 另行备份，按安装清单清理包文件，保留额外文件和用户改动 |
| `agents/router.md`、`agents/rt-*.md` ×4、`commands/fanout.md` | 指纹一致才清理或恢复冲突备份。安装后改动、无清单的旧文件保留 |
| 数据备份目录 | 只有 `--purge` 才删 |

卸载完成后核对配置与保留文件；必要时使用 `/reload`。

## 体检

这节解决：装没装好，一眼看出来，不用翻日志。

```bash
node ./bin/verify.mjs
```

只读检查插件、Agent 和命令文件，顶层 `plugins` 登记及 `Plugin.define` 入口文本。退出码 0 表示静态检查通过，1 表示至少一项失败。实际连接看「运行概况」。

## 配置（OpenCode 设置页）

这节解决：参数去哪改、改完存在哪。

设置页在「OpenCode 设置 → Router」，分四块：

| 分区 | 行 | 说明 |
| --- | --- | --- |
| 运行概况 | 版本、默认 Agent、示例与刷新 | 默认 Agent 写入全局配置文件，改前确认并备份 |
| 推理档位 | 模型清单、判官模型与连接测试 | 未固定时跟随会话，手动选档跳过判官 |
| 任务编排 | 角色主模型、worker 档位、并行数与单任务预算 | 默认并行 4，上游预算 20 分钟，单片最多声明 12 分钟 |
| 高级与诊断 | 派活规则、请求超时、最大输出、激进上下文策略、环境设置、日志与诊断 | 默认判官超时 8 秒，输出 256 token；observe 只观察派活规则 |

插件设置使用 `ctx.storage` 的两个键。默认 Agent 单独修改全局 `opencode.jsonc` 或 `.json`。

| 键 | 内容 |
| --- | --- |
| `settings.v1` | 判官与判定参数（模型、超时、并行数、判定门、上游窗口、最大 token、激进判定、gateMode） |
| `models.v1` | `roles` 每个角色一个主模型（空 / `inherit` 表示跟随会话），以及独立 `workerVariants` |

storage 为空时用内置默认值（判官跟随主对话、超时 8 秒、并行 4、上游 20 分钟、最大 256 token）。在「设置 → Router」里改，保存成功后使用新配置。默认 Agent 影响新会话，已有在途任务按原请求核对。

**数据目录**：`~/.config/opencode/router-kit-t/data/`，可选，只有放 `variants.json`（档位覆盖）时才有内容。删掉它不影响运行。`%LOCALAPPDATA%\router-kit-t\ui.json` 的 `data_dir` 可改这个位置。

## 配置角色表（按角色绑 worker 模型）

这节解决：怎么让某个 agent 固定跑在某个主模型上，以及绑定不可用时如何获知。

在设置 → Router → 任务编排里只选择一个角色主模型。持久化成功后才更新内存并尝试绑定；新任务看插件绑定状态，已有请求以请求时的模型为准。

值的内部形式（仅供排障时读日志，不用手写）：

```json
{
  "roles": {
    "router": "",
    "rt-advisor": "",
    "rt-scout": "example-provider/<model>",
    "rt-builder": "example-provider/<model>",
    "rt-verifier": "example-provider/<model>"
  }
}
```

- 每个角色只保存一个 `<provider>/<modelID>` 主模型；旧数组迁移时只保留第一项并丢弃旧尾链与共用兜底。
- `""` 或 `"inherit"` = 跟随会话模型。
- 四个 worker 可在设置页分别选择固定推理档位；选项只来自其实际绑定模型的运行时清单。选择「自动」会清除固定档位；绑定或清单尚未确认时仍可清除。已保存档位不在当前清单时会显示不可用，刷新模型可重新核对。运行时还会检查实际请求模型及配置声明，固定档位不可用时不会强行应用，可在会话诊断中查看结果。
- 只对 `router` 与 4 个 `rt-*` 生效，其他 key 一律跳过并记日志。写和撤都只动插件自己写过的那条 ref，用户手设在 agent 上的 model 不接管。
- 没有任何角色值时，5 个 agent 全部跟随会话模型。
- `ROUTER_KIT_T_AGENT_MODELS=0` 整体关闭（不读 storage）。改完要重启 OpenCode。

### 主模型绑定检查

| # | 闸 | 不过的结果 |
| --- | --- | --- |
| 1 | 能解析成 `<provider>/<model>` | 主模型不可用，不绑定 |
| 2 | 在运行时 provider/model 清单里 | 未声明则不可用；已声明则等待清单确认并限次重试 |

第二个闸只认运行时清单：provider 写在 `opencode.jsonc` 里不代表 server 真加载了它，拿配置当"可用"会把运行时不可用的模型绑到 worker 上，首次派活就失败。只有运行时一个都没列出来时，才退回读 `opencode.jsonc` 的声明兜底。

主模型通过两项检查后绑定。已声明的模型暂时没进运行时清单时保留 pending 状态并有限重试；重试耗尽后通知该会话。格式错误、未声明或 pending 耗尽时不绑定该 ref，改由宿主按其默认模型处理；插件不会替用户选另一个模型。

### 诊断探针

默认不探活：未设置 `ROUTER_KIT_T_AGENT_PROBE`、设为空、`0` / `false` / `off` 或非法值都不发探测请求。仅显式设为 `1` / `true` / `on` 时启用，用于排障；探针会发真实请求，可能产生费用，结果只写诊断日志，不改变绑定。`ROUTER_KIT_T_AGENT_PROBE_MS` 设单次探测超时，默认 `2500` 毫秒。

### 运行时模型不可用

绑定 ref 的真实请求遇到 401 / 403 / 404、正文点名模型缺失的 400 / 5xx，或配额耗尽 429 时，插件会向失败会话发送一次可见通知，并在会话面板保留通知。它不切换模型、不改写宿主 retry；去 Router 设置页修改主模型，或改成「跟随会话」。普通限流 429、无模型缺失文案的 400 / 5xx 和网络传输错误不触发此通知。网络错误仍走独立退避策略。

## 判官与档位

这节解决：判官什么时候被调用、走哪条网络路径、失败了怎么兜、去哪里看判定结果。

**什么时候调判官**：档位选择器就是开关。停在 Default（或 auto / none）上时插件自己判；你手选了一个非 Default 档位，插件直接放手（日志 `source=pinned`），一次判官请求都不发。`rt-*` 子会话自己没有档位，主会话手选的档位由继承链传导下来。

同一会话每次输入最多触发一次自动判定。并发请求、工具调用后的续写和重试共享这次结果，判定失败也沿用本轮降级档位。再次输入相同内容仍算新一轮。单次判定内部的兼容重试和宿主兜底可能产生额外请求。

**判官用哪个模型**：设置页的「判官模型」这一行有值就固定用这个模型判官（`cfg.model`，日志 `judge path=... source=fixed`，baseURL 与档位都取该模型自己的）；这一行为空才跟随主对话——主会话用主会话模型，`rt-*` 子会话上溯到充当它 owner 的那个会话模型（最多 5 层，日志 `source=inherit`，baseURL 取自该 provider、请求钉在它自己声明的最低档）。设置页选中的值会真实生效。

判定来源按顺序取第一个命中的：

| 来源 | 含义 |
| --- | --- |
| `pinned` | 选择器已手选档位，插件放手 |
| `inherit` | 无任务文本，或 ≤40 字符且无新活信号 → 沿用本会话上一轮档位 |
| `probe` | `ROUTER_KIT_T_PROBE` / 探针文件强制指定 |
| `judge` | 真调判官，用判官的档位 |
| `fallback` | 判定超时或失败 → 沿用上一轮已生效档位，首轮用 `medium` |

另有 `none`（模型没声明任何档位，请求不改）和 `stale`（本判定落地时同会话已有更新的 turn，不回写）。

**判官走哪条路**：HTTP 优先。provider 在 `opencode.jsonc` 里有 `baseURL` + 能拿到密钥时，插件自己发一次 OpenAI 兼容的 `/chat/completions`，实测 300–500ms；拿不到（内置 provider 的凭据只在 OpenCode 内部）时退回宿主生成 `ctx.experimental.generate`，这条路 5–18 秒。密钥来源按顺序：`keyEnv` 指的环境变量 → `~/.local/share/opencode/auth.json` → `opencode.jsonc` 里 `provider.<id>.options.apiKey`（`ROUTER_KIT_T_ALLOW_CONFIG_KEY=0` 关掉最后一段）。密钥不写进配置、不落日志、不打印。

**判官看多少正文**：只取用户原文的头尾，默认 2000 字符（前 67% 取头、其余取尾，提问通常落在末尾）。上游宿主的原文本身已截到 2000 字符，再往上给只是浪费 token。`ROUTER_KIT_T_JUDGE_MAX_CHARS` 可改，最小 200。

**档位怎么写下去**：判官回的档位先按该模型盘上声明的 `variants` 钳一次，再写进这一轮请求的 `event.model.variant`。模型没声明档位就不写。anti-drop 只在"同一任务的重试"上生效：默认 10 分钟内、同任务、判出来的档比上一轮低时压在上一档；升级、同档、换任务一律照判。判定标尺是领域中立的：五档同时给出代码侧与非代码侧判据，`low` 要求"没有未知量要解、没有中间结果改变下一步"，而不是把"与代码无关"当免责条款——早先只按代码口径写的 rubric 会把需要多步推导的数学题判到最低档。

**失败不静默**：超时 / 非 200 / 解析不出都落一行 fail，带 `why=` 分类（`timeout` / `http-4xx` / `http-5xx` / `unparsable` / `other`），并按上一档继续；不会出现"日志看着活着、判定实际全在兜底"的假象。

## router 权限门（工具调用前）

这节解决：router 能做什么、不能做什么由谁裁决，以及被拦时看到什么。

默认 `inherit` 模式下，router 的 shell、write/edit/patch 和 websearch 由宿主及 front-matter 裁决。编排派活门和 worker 根账本守卫继续生效。显式设置 `ROUTER_KIT_T_EXEC_MODE=op` 或 `tier` 启用旧权限门；以下权限限制及软拒绝仅适用于旧模式：

- 管四类：写盘（edit/write/patch）、shell、websearch、subagent。`webfetch` 不在这道门里（直接放行）。
- `browser` 不在其列：它不是独立工具，是 Code Mode 的命名空间，这个钩子看不到，仍由 front-matter 的 `deny` 保留。
- 事后拦截，不杜绝越权调用本身：模型仍会先发出那次调用，钩子才把它打回；省掉的是那句 `Permission denied`。
- **软拒绝（默认开）**：仅 router 的 `shell` 和写盘工具（`edit` / `write` / `patch`）被这道门拦下时，改写成 `ledger_ack` 回执：`{ ok:false, rejected:true, gate:true, originalTool, reason, note }`，`content` 是拒绝原因原文（`未修改文件（门拒绝）：…` / `未执行命令（门拒绝）：…`），文件不动、命令不执行；`execute.after` 仍按 `gate:true` 记录 gate 类 issue。`ROUTER_KIT_T_SOFT_REJECT=0`、当前上下文未注册 `ledger_ack`（例如没有 `ctx.tool.transform`）或事件缺少 `id` 时，回退原来的 `throw`。拒绝文案只保留一层前缀。subagent 拒派走独立的同名重包装通路；websearch 和 worker 根账本拦截也不走此软拒绝。
- 与判定无关：关掉路由判定，这道门照旧注册并裁决；`ROUTER_KIT_T_GATE=0` 才是整门关闭。

**旧模式下账本按会话隔离**：router 使用 `write/edit` 操作 `.router/todo.md` 或 `.router/plan.md` 别名，插件重定向到 `.router/sessions/<会话ID>/`。补丁按实际路径校验。worker 不要写根账本。查找产出可从会话详情复制账本路径。

**旧模式的写盘面按 realpath 逐段判定**：`edit`/`write`/`patch` 的目标路径先逐段解析（每个存在的路径前缀单独 realpath，缺失的尾巴按字面保留，`..` 作用在解析后的位置上），再与放行面比较。放行面只有两处——`会话目录/.router` 整棵树（会话目录由宿主给，取不到就拒绝改写，不回退 `process.cwd()`），以及 `ROUTER_KIT_T_STATE_FILE` 这个文件本身（解析后精确相等），它所在目录不放行。`.router/../x.md`、`.router/link→别处/x.md` 这类字面像账本、解析后落在别处的路径都会被拒，日志写解析后路径与原因（`reason=越界` / `reason=命中根`）。

**旧模式的 router 账本破坏性保护**：`.router/plan.md`、`.router/todo.md` 被整份清空、大幅覆盖（旧 ≥512 字节而新 <20%）、`edit` 删空主体、`patch` 的 `*** Delete File` 一律打回并给改法；首次创建、追加、局部 edit 放行；读盘异常或内容认不出时 fail-open。整份重写前会把旧内容归档到 `.router/archive/`（保留最近 20 份）。逃生开关 `ROUTER_KIT_T_LEDGER_GUARD=0`。

**`op` 模式只读命令白名单**：`shell` 只放行只读命令链，按 `&&` / `;` / `|` 拆开逐段核对：

```text
ls  grep  head  tail  cat  wc  find  sed  echo  diff  file  stat
sort  uniq  cut  tr  nl  basename  dirname  realpath  which  type  pwd
git status|diff|log|show|rev-parse|describe|branch|tag|ls-files|blame|shortlog|count-objects
```

支持 `git -C <dir>` / `git -c <k=v>` 前缀。`sed` 只允许打印类用法（禁 `-i` / `--in-place`，禁 `w` / `e` 脚本命令）；`find` 只允许过滤与打印，删除类、执行子进程类、`-ok` / `-fprint` 一律拒；`cd` 只允许出现在链首且目录必须在会话目录内；可执行名带路径分隔符一律拒。上表之外的 shell 一律被拒。`write` / `edit` 文档类扩展名（`.md .txt .json .jsonc .jsonl .csv .tsv .log .yml .yaml .svg .html .ini .toml`）单文件 ≤256 KB、落在会话目录内时由插件直接代写（覆盖前备份到 `.router/sessions/<sid>/bak/`），不撞门；代码文件、超大文件、跑构建请派 `rt-builder`。

**编排表校验**：派活检查 `.router/sessions/<会话ID>/todo.md`。表头使用 `| # | 片 | worker | 可改文件 | 批次 | 依赖 |`，`worker` 列匹配目标角色，`片` 列不能为空。缺列或缺行会说明原因；无表、无表头或解析失败只记日志并提示补表。

**依赖片产出核对（只告警）**：依赖片标了 `done` 之后，若它「可改文件」声明的路径一个都不存在，只 `warnOnce` 一行，不拒派。

**预算声明（门 E）**：`prompt` 里写了「预算 N 分钟」就按它算提醒线与判死线；没写 / 写不成数字只记日志并放行，提醒线与判死线按单片上限（`floor(上游 × 0.6)`）继续。预算超过单片上限仍拒派。单片上限与判死线的派生关系见「环境变量清单」里 `upstreamMinutes` 的说明。

**worker 并发上限**：按父会话登记。优先级为「并行 worker 数」> `ROUTER_KIT_T_MAX_PARALLEL` > 默认 `4`；0 不限，合法 0–99。子会话结束时归还名额，巡检也会回收过期记录。记录回收不是停止确认。

**同指纹重试计数**：`agent` + `prompt` 完全相同算同一次任务，第 3 次起直接拒（提示改写任务或换 agent），30 分钟后自动解除。用来堵模型对同一个失败任务无限重派。

**空回执不重派**：worker 以空回执结束（无 assistant 文本、无工具调用）后，同一 `parent + 片号` 的下一次派活直接被拒，提示先检查该 worker 的主模型，30 分钟后自动解除。这两条与 `observe` 无关——它们判的是"这一轮会不会白烧"。

非空正文的首行若不符合 `STATUS:` 六态格式，记为 `failed(invalid-receipt)` 并保留原文供核对，不当作空回执，不自动重派或勾账。只有工具痕迹或缺少上下文时结果未知；宿主 completed 不代表业务成功。

**门拒文案前缀**：所有门拒文案统一加「未派活（门拒绝，任务未开始）：」，用来区分"派活被拦"与"任务失败"；前缀幂等。

**派活前辅助校验（`router_preflight`）**：`router` 调 `subagent` 前可以先调一个同名工具，拿 `{ok, rejection, gate}`；`ok=false` 时它改在普通回复里把 `rejection` 原文说给用户。它与硬门共用同一个裁决函数，同一输入下文案逐字相同；router 跳过 preflight、或 preflight 之后状态又变了，硬门仍会拒派，拒绝文案走 subagent 自身的包装通路，与软拒绝开关无关。

| 环境变量 | 默认 | 作用 |
| --- | --- | --- |
| `ROUTER_KIT_T_GATE` | 开（`0` 关） | 整门开关：关掉后不裁决越界，只保留派活留痕与在飞计数 |
| `ROUTER_KIT_T_ORCH_GATE` | 开（`0` 关） | 会话账本编排表校验开关 |
| `ROUTER_KIT_T_REQUIRE_TAG` | 关 | 显式设为 `1`、`true` 或 `on` 才要求 `[exec]`、`[verify]` 或 `[plan]` 前缀 |
| `ROUTER_KIT_T_LEDGER_GUARD` | 开（`0` 关） | 账本破坏性写入保护 |
| `ROUTER_KIT_T_PREFLIGHT` | 开（`0` 关） | 只关掉辅助工具 `router_preflight`，硬门不受影响 |
| `ROUTER_KIT_T_SOFT_REJECT` | 开（`0` 关） | 仅 router 的 `shell` 和 `edit` / `write` / `patch` 门拒改写为 `ledger_ack` 回执；`0`、当前上下文未注册回执或事件缺少 `id` 时回退 `throw`；subagent 拒派走独立通路 |
| `ROUTER_KIT_T_MAX_PARALLEL` | `4` | 在飞 worker 上限，见上文三级读取 |
| `ROUTER_KIT_T_STALE_MS` | `900000`（15 分钟） | 单条在飞派活超过这个时长只告警一次，不打断 |
| `ROUTER_KIT_T_RECOVERY` | 关（仅精确 `1` 启用） | 阶段 3 实验开关：执行权门、停止证据与容量分离、取消/失联保护、重启对账、需求修订；未设或非法值保持 3.6.1 行为；需同时 `ROUTER_KIT_T_GATE` 未关 |
| `ROUTER_KIT_T_RECOVERY_TIMEOUT_MS` | `300` | 实验恢复路径的 list/get/interrupt 查询超时（毫秒）；仅实验开启时生效 |
| `ROUTER_KIT_T_RECOVERY_SNAPSHOT` | 关（仅精确 `1` 启用） | 阶段 4 实验开关：重启对账读取父子会话关联快照（`<会话目录>/recovery.v1.json`），登记/强绑定尝试时写入、恢复 taskKey/attempt；须同时 `ROUTER_KIT_T_RECOVERY=1` 且 `ROUTER_KIT_T_GATE` 未关；未设或非法值保持 3.6.3 行为（不读快照内容、不写新格式） |

以上为阶段 3/4 实验能力，默认关闭；真实宿主故障注入与重启交换映射尚未验证，不宣称默认恢复安全。

**阶段 4 恢复限制**：快照只是重启后重建父子会话关联缓存的辅助，**不授权执行、不勾账、不证明停止、不自动重派**；通过校验才恢复映射与尝试代次，仅宿主明确本轮终态且无 busy/background 矛盾才可证停。快照损坏、未知版本、错父、重复、锁冲突或写失败时只读降级 unknown、不覆盖不清理旧字节，等人工核对。关掉开关即停止读写快照并保持旧字节原样；即使双开关关闭或恢复实验关闭，`sweepLedger` 仍按文件名保护含 `recovery.v1.json*`（含 `.prev`/锁/临时文件）的会话目录，不清未决、不删证据。回滚：先关闭 `ROUTER_KIT_T_RECOVERY_SNAPSHOT` 保留快照原样，人工核对在途，必要时再关闭 `ROUTER_KIT_T_RECOVERY`；不删历史、不自动恢复 `.prev`。

**阶段 5 评估结论（不实施）**：不实施嵌套 worker 或每任务 worktree 等隔离能力，保持扁平派发（独立片并行、冲突片串行）；`agents/rt-*.md` 继续 deny `subagent`，`agents/router.md` 明确禁止 router 自行嵌套派发及创建隔离资源。仅当真实任务证明扁平派发无法满足隔离需求，且宿主实测确认权限不扩大、深度与并发上限、同路径与合并冲突、取消传播、崩溃隔离、重启归属等条件后才另行审批；届时默认关闭，只清理本次创建且确认无活动使用者的资源，禁止 force。

### 并行策略与同一文件的改法

默认策略：跨文件直接并行；同文件只能串行。片按可改文件域切分，不同文件的片放同一条消息；撞同一份文件的片不并行，也不做隔离——同一份文件永远只有一个人写。

撞文件门的判据：同一批次里，本片与排在它前面的某一片「可改文件」相交、且前一片还没标 `done` → 拒派后到的那一片。两条过法，按代价从低到高：

| 路子 | 前提 | 代价 |
| --- | --- | --- |
| 串行 | 无。把两片并给同一个 worker 一次做完，或把本片排到前一片标 `done` 之后 | 少一路并行，没有额外文件和清理动作 |
| 分批 | 无。把本片写到另一个「批次」里，门只比同批次的行 | 批次内串行，跨批次仍可并行；要自己保证批次之间真有先后 |

撞文件门定位不到本片（该 worker 无行、片列为空或行都已标完成）时会拒派，并提示补上本片行或把该 worker 的行标回未完成；依赖门在相同情况下仍放行并告警。

## 权限在哪一层强制

这节解决：看到"权限被拒"或"没被拒"时，先搞清楚该找插件还是找 agent 的 md。

包里有互不知情的两套权限面：`router` 由插件代码裁决，4 个 `rt-*` 只靠 `agents/*.md` 的 front-matter 交给宿主执行。

| 角色 | 写盘与 shell 谁强制 | 关掉 `ROUTER_KIT_T_GATE=0` 后还剩什么 |
| --- | --- | --- |
| `router` | 插件钩子检查写盘、shell、websearch 和派活；browser 由宿主管理 | 关闭本插件门不会取消宿主和 Agent 自身的权限 |
| `rt-advisor` | front-matter：`read` / `glob` / `grep` / `webfetch` allow；`write` / `edit` / `shell` / `browser` / `websearch` / `subagent` deny。插件不参与 | 不变（与门开关无关） |
| `rt-scout` | front-matter：`read` / `glob` / `grep` / `webfetch` / `websearch` allow；`edit` / `shell` / `browser` / `subagent` deny | 不变 |
| `rt-builder` | front-matter：`edit` / `shell` / `browser` allow；`subagent` deny | 不变 |
| `rt-verifier` | front-matter：`shell` allow；`edit` / `subagent` / `webfetch` / `websearch` / `browser` deny | 不变 |

两点读法：`router` 是唯一"代码强制"的角色；其余 4 个改 md 立刻生效、插件里搜不到对应代码。所以 `ROUTER_KIT_T_GATE=0` 不是"关掉某个角色的权限"，只是把 `router` 从代码强制退回 prompt 声明。

## 命令

这节解决：有哪些斜杠命令、只读还是能改东西。

| 命令 | 来源 | 作用 |
| --- | --- | --- |
| `/restart` | 插件注册 | 重启 OpenCode（桌面版 + 后台服务），让插件 / agent 改动生效；`ROUTER_KIT_T_RESTART=0` 可关 |
| `/modelmap` | 插件注册 | 只读：打印角色主模型、绑定状态与推理档位 |
| `/judge` | 插件注册 | 只读：读今天的判官流水，汇总成功/失败与档位分布 |
| `/fanout` | `commands/fanout.md` | 让 router 把当前任务按可改文件域拆片并行派给 worker |

`/modelmap` / `/judge` 的答案以通知形式出现，同时写到 `%TEMP%\router-kit-t\<name>.txt`（`ROUTER_KIT_T_REPORT_DIR` 可改目录）；通知里带正文和该文件路径。没渲染出来就去那个文件读。

## 怎么确认真的生效

这节解决：改完配置或装完之后，用什么证据判断走了哪条路。

分两份日志，先看判官流水，再看决策流水。

**判官流水**（默认就写）：`%TEMP%\router-kit-t\judge-YYYYMMDD.log`，一次判定一行，按天分文件。行首是紧凑字段，行尾追加一段语料 JSON（形状示意）：

```text
2026-12-12T02:10:11.482Z ok why=ok raw=high type=edit final=high ms=412 {"session":"ses_...","turn":3,"agent":"self","judge":"example-provider/<model>","judge_source":"self","path":"http","text":"...","reply":"{\"tier\":\"high\",\"type\":\"edit\"}"}
```

`why=` 是失败分类标签：`timeout` / `http-4xx` / `http-5xx` / `unparsable` / `other`（成功记 `ok`；整轮跳过判官时记 `parent-unavailable` / `parent-no-model`）。行尾 JSON 里 `session` / `turn` / `judge` / `judge_source` / `text`（用户原文）/ `reply`（判官原始回复）/ `path`（`http` 或 `host`）可以直接当数据集用。解析侧按第一个 ` {` 切头/尾，所以要写脚本就照这个规则切。`ROUTER_KIT_T_JUDGE_LOG=0` 关掉它（`/judge` 也就没内容了）。

**决策流水**（默认开）：`%TEMP%\router-kit-t.log`，每次判定一行 JSON，固定字段是 `ts` / `session` / `turn` / `chars` / `source` / `tier` / `raw_tier` / `type` / `judge_source` / `ms`，另有可选字段（`degraded` / `applied_tier` / `score` / `held_tier` 等）在对应场景出现。`ROUTER_KIT_T_LOG=0` 关闭（只有配置缺失、告警这类 `warnOnce` 例外照记）。

读日志时的三个要点：

- `source=fallback` 表示沿用上一轮已生效档位，不是掉回最低档；连续多轮 `fallback` 才说明网关或密钥有问题。
- `tier` 是最终落到的档，`raw_tier` 是判定原值（按模型声明钳取之前），两者不同说明该模型没声明你判出来的那一档。
- `judge_source`：`self`（判官用的是本会话模型）、`parent`（`rt-*` 子会话自己没模型，判官用上溯到的 router 主会话模型，日志行里同时带 `judge=`）、`parent-unavailable`（找不到可用判官目标，本轮没发请求）、`fixed`（设置页「判官模型」有值，固定用该模型）。

决策日志的 `judge_source` 有四个取值：
- `fixed` — 设置页「判官模型」有值，固定用该模型
- `parent` — 跟随模式，判官用父会话（router 主会话）的模型
- `self` — 跟随模式，本会话自己就是目标（无父会话）
- `parent-unavailable` — 跟随模式但父链拿不到模型，本轮沿用上一档
同一条记录的 `judge` 字段是本轮实际发给判官的模型。

**轮转上限**（三条日志同一套机制）：决策流水到 1 MB、判官流水单文件到 512 KB、派活留痕到 256 KB 就把旧文件改名成 `.1`（只留一份）。分别由 `ROUTER_KIT_T_LOG_MAX` / `ROUTER_KIT_T_JUDGE_MAX` / `ROUTER_KIT_T_DISPATCH_MAX` 改。

**权限门与在飞派活也落在这份决策流水里**，几乎全是 `level: info`，只有滞留告警是 `warning`：

- `router gate: edit/write/patch outside the ledger -- <原路径> -> <解析后路径> reason=<越界|命中根>`：写盘被拒；
- `router gate: subagent cap -- session=<id> in flight=<N> limit=<k>`：并发上限拒了下一片；
- `inflight complete: parent=<父会话> child=<子会话> agent=<rt-*>`：子会话 ID 补进占位记录；
- `inflight release: idle child=<子会话> parent=<父会话> agent=<rt-*>`：子会话 idle 时销账、归还名额；
- `agent=<rt-*> 已运行 N 分钟未回收（session=<id>），只提示不打断。`（warning）：超过 `ROUTER_KIT_T_STALE_MS` 仍未销账，一条只告警一次；
- `gate=empty-reply` / `dispatch retry:`：空回执标记与同指纹重试计数。

**按角色绑模型**另有一条：`agent models: attempt=setup bound=4/4 ...`，首条消息时还会再试一次（`attempt=first prompt`）。绑定日志里的来源记 `from storage:models.v1`，真实读取结果由 `[roles] source=storage count=N` 说明（`count` 是读到的角色条数；storage 为空时改成 `[roles] source=default（storage 为空，角色表为空）`）。`bound=0/N` 附近有 `has no usable rung` 说明该角色 rung 全被拒，此时它跟随主对话；写 `inherit` 的角色直接记 `follows the session model (inherit)`；storage 里没有任何角色时记 `no role to bind`，属正常，不影响档位判定。

**一条消息装完就能验**：随便发一条消息，判官流水里应该立刻多一行（它默认就写）；决策流水里也会多一条判定记录。两份都没有才去怀疑没重启或插件目录不对。

## 已知限制

- **判官走宿主时慢**：HTTP 直连 300–500ms，宿主生成 5–18 秒。内置 provider 的凭据只在 OpenCode 内部，插件拿不到 `baseURL` / 密钥时只能走宿主，`opencode-go` 这类就是这条路——慢是结构性的，不是配置错了。
- **判定慢一拍**：每次判定是一次真实的模型调用，同步发生在请求开始前，所以第一条消息的响应会晚这么久。
- **网关不一定支持 `json_schema`**：判定结果靠文本解析，模型话多时可能判不出来 → 沿用上一档。
- **边界任务会漂一档**：模棱两可的任务（一句半长、看不出要不要动多文件），不同次调用可能给出相邻两档，这是小模型判定的固有抖动。要稳就写清楚任务范围。
- **能力上限取决于判定模型**：小模型够用但不精确，换大模型更准、更慢、更贵。
- **没有自动发现**：不存在"网关挂了自动切本地"这种机制，判定失败就按上一档走。
- **主模型不会自动切换**：不可用通知会指出失败会话和原因；用户需修改主模型或选择跟随会话。
- **诊断探针不是健康监控**：默认关闭，启用后也不改变绑定；探测失败或超时不能证明网关整体不可用。
- **`rt-builder` 跟随会话模型可能丢读图能力**：它兼「执行 + 视觉」，带图任务要求实际使用的模型能读图。可在设置页显式配置视觉模型；跟随的模型不具备视觉能力时，带图任务会 blocked，不猜图。
- **「同 worker 在飞相交拒」依赖宿主串行触发钩子**：这道兜底靠内存里的在飞账比对「可改文件」是否相交，两次调用必须先后进入才能互相看见。宿主若并行触发，该兜底失效（推断，未实证）。
- **不注册开机自启、不装服务、不写注册表**：卸载就是 `node ./bin/uninstall.mjs`。

## 测试

这节解决：怎么在本机跑用例，以及哪些用例值得单独跑。

```bash
node --test "test/*.test.mjs"                  # 全部用例
node test/router-kit-t.test.mjs                # 插件 hook 级测试
node test/tier-bench/variant-source.test.mjs   # 变体源优先级 + clamp 投影 + 硬下限
```

不要写成 `node --test test`——Node 24 会把 `test` 当模块路径，报 `Cannot find module ...\test`。条数随测试更新而变，以实跑输出为准。

`test/` 下另有 `provider-record-shape.test.mjs`（catalog record 形状兼容）、`agent-fallback.test.mjs`（主模型绑定 / 不可用通知 / 网络退避，自带本地假网关）、`data-dir-discovery.test.mjs`（数据目录发现）、`install-config.test.mjs`（安装器配置）。

`test/router-kit-t.test.mjs` 里那条 `catalog 永不 resolve` 是回归用例：宿主的 `ctx.provider.list()` 永不返回时，首次 `model.resolve` 必须在 `ROUTER_KIT_T_CATALOG_TIMEOUT_MS` 内落地并按盘上声明路由，不许挂住钩子（实测 84ms 通过）。单跑它：

```bash
node --test --test-name-pattern="catalog 永不 resolve" test/router-kit-t.test.mjs
```

## 环境变量清单

这节解决：哪些行为可以不开设置页就改。完整清单见 `plugin/router-kit-t.js` 文件头 `Env:` 注释，那里是唯一权威版本；下表是常用的一组，默认值以代码常量为准。

| 变量 | 默认 | 作用 |
| --- | --- | --- |
| `ROUTER_KIT_T_LOG` | 开 | `0` 关决策流水 `%TEMP%\router-kit-t.log` |
| `ROUTER_KIT_T_LOG_FILE` | `%TEMP%\router-kit-t.log` | 决策流水路径 |
| `ROUTER_KIT_T_LOG_MAX` | `1048576`（1 MB） | 决策流水轮转上限 |
| `ROUTER_KIT_T_JUDGE_LOG` | 开 | `0` 关判官流水 `judge-YYYYMMDD.log`；`/judge` 读它 |
| `ROUTER_KIT_T_JUDGE_LOG_DIR` | `%TEMP%\router-kit-t` | 判官流水目录 |
| `ROUTER_KIT_T_JUDGE_MAX` | `524288`（512 KB） | 判官流水单文件上限 |
| `ROUTER_KIT_T_JUDGE_MAX_CHARS` | `2000`（最小 200） | 判官看到的正文长度上限，按头尾保留 |
| `ROUTER_KIT_T_DISPATCH_LOG` | `%TEMP%\router-kit-t.dispatch.log` | 派活留痕路径 |
| `ROUTER_KIT_T_DISPATCH_MAX` | `262144`（256 KB） | 派活留痕上限 |
| `ROUTER_KIT_T_VARIANTS_FILE` | `<数据目录>/variants.json` | 档位声明人工覆盖 |
| `ROUTER_KIT_T_STATE_FILE` | `%TEMP%\router-kit-t.state.json` | 会话状态；旧权限门只放行这个文件本身，不放行它所在目录 |
| `ROUTER_KIT_T_EXEC_MODE` | `inherit` | 普通工具继承宿主权限；`op` 启用旧只读白名单和仅账本写模式；`tier` 启用旧档位模式；其他值按继承处理 |
| `ROUTER_KIT_T_GATE` | 开 | `0` 关整道权限门，只留派活留痕与在飞计数 |
| `ROUTER_KIT_T_GATE_MODE` | 取设置页 | `observe` / `enforce`，覆盖设置页的「判定门」 |
| `ROUTER_KIT_T_SUBAGENT_WRAP` | 开 | `0` 不做 `subagent` 包装：门拒绝直接抛出，UI 上是一张失败卡 |
| `ROUTER_KIT_T_SOFT_REJECT` | 开 | 仅 router 的 `shell` 和 `edit` / `write` / `patch` 门拒软落地；`0`、当前上下文未注册 `ledger_ack` 或事件缺少 `id` 时回退 `throw`；subagent 拒派不受此开关影响 |
| `ROUTER_KIT_T_PROBE` / `_PROBE_FILE` | 无 / `%TEMP%\router-kit-t.probe` | 强制指定一档（环境变量优先于探针文件） |
| `ROUTER_KIT_T_HOLD_MS` | `600000` | anti-drop 窗口，`0` 关闭 |
| `ROUTER_KIT_T_CATALOG_TIMEOUT_MS` | `1500` | 首次读模型/供应商清单的超时，超时改按盘上声明路由 |
| `ROUTER_KIT_T_ORCH_GATE` / `_LEDGER_GUARD` / `_PREFLIGHT` | 均开 | 编排表校验 / 账本保护 / 辅助工具，见权限门一节 |
| `ROUTER_KIT_T_MAX_PARALLEL` | `4` | 在飞 worker 上限（设置页的并行 worker 数优先） |
| `ROUTER_KIT_T_STALE_MS` | `900000` | 在飞派活告警阈值 |
| `ROUTER_KIT_T_AGENT_MODELS` | 开 | `0` 整体关闭按角色绑模型 |
| `ROUTER_KIT_T_AGENT_PROBE` / `_PROBE_MS` | 关 / `2500` | 可选诊断探针开关与超时；不改变绑定 |
| `ROUTER_KIT_T_ALLOW_CONFIG_KEY` | 开 | `0` 不读 `opencode.jsonc` 里的内联密钥 |
| `ROUTER_KIT_T_REASONING_EFFORT` | 开 | `0` 不在判官请求里发 `reasoning_effort` |
| `ROUTER_KIT_T_TYPE_LEG` | 关 | `1` 恢复旧的 type 腿抬档 |
| `ROUTER_KIT_T_REPORT_DIR` | `%TEMP%\router-kit-t` | `/modelmap`、`/judge` 落盘目录 |
| `ROUTER_KIT_T_RESTART` | 开 | `0` 不注册 `/restart` |
| `ROUTER_KIT_JUDGE_KEY` | 无 | 判官密钥（名字由配置里的 `keyEnv` 决定，这是默认名） |
| `ROUTER_KIT_AUTH_FILE` | `~/.local/share/opencode/auth.json` | 判官密钥回落的 auth 存储 |
| `ROUTER_KIT_OPENCODE_DIR` | `~/.config/opencode` | `opencode.jsonc/json` 所在目录 |

`upstreamMinutes` 对应「单任务时间预算」。单片上限 = `floor(上游 × 0.6)`（默认 20 → 12）；记录回收线 = `min(预算 + 5, 上游)`（无预算时 = 上游；上游 0 时有预算按预算 + 5，无预算按 25 分钟）；超时提醒 = `max(min(预算 × 1.25, 回收线 − 1), 预算 + 1)`。合法 5–240，0 表示不限制声明预算。

## 文件清单

这节解决：包里每个文件负责什么，出问题该翻哪个。

```text
package.json                 npm 包定义（bin / exports / files）
bin/install.mjs              安装：复制插件 + agents + commands，登记 opencode.jsonc（不创建 data/）
bin/uninstall.mjs            卸载：撤登记、删插件目录、备份或清理 data/、清理本包装的 md
bin/verify.mjs               只读体检
plugin/router-kit-t.js       插件本体（判定 + 权限门 + 命令 + 日志）
plugin/rpc.js                设置页与插件进程之间的 RPC 契约
plugin/config-storage.js     配置存储（只读 ctx.storage 的 settings.v1 / models.v1）
plugin/diagnostics.js        诊断记录
plugin/gui/plugin.toml、init.js  设置页与会话入口（Psychoscript）
agents/*.md                 5 个 agent：router / rt-advisor / rt-scout / rt-builder / rt-verifier
commands/fanout.md          /fanout（/modelmap 与 /judge 由插件注册，没有 md）
test/                       测试（随仓库提交，不发进 npm 包）
```

## 协议与许可

- 许可：见 `LICENSE`（`package.json` 的 `license` 指向它），第三方组件与出处见 `NOTICE`。
- 插件按 OpenCode 插件接口工作（`@opencode/plugin` 是 peer dependency），不改 OpenCode 本体、不 patch 宿主文件。
- 判定与派活的全部网络出口只有一处：你配的判官网关（或会话模型自己的 provider）。插件不向任何第三方上报数据、不含遥测。
