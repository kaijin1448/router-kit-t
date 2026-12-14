# tier-bench — router-kit-t 判官跑分台

给 `plugin/router-kit-t.js` 的推理档位判官搭的离线跑分台。判官把一条用户消息判成
`low/medium/high/xhigh/max` 加一个 `type`（chat|edit|refactor|design|audit|research），
跑分台的职责是**量**，不是纠：`finalTier` 永远是 `combineTier(rawTier, type)` 的原样结果，
哪怕判官答错了也照记。

## 文件

- `judge-client.mjs` — 单条判定驱动。`judgeOne(text) -> {rawTier,type,finalTier,ms,httpStatus,replyText,error}`。
  复刻插件里未 export 的 `askJudge`（请求体逐字段一致），import 已 export 的
  `parseVerdict` / `combineTier` / `resolveJudgeKey`。rubric 放在 `rubric.txt`，启动时与插件
  源码逐字比对，漂移就拒绝跑并打印差异行。
- `rubric.txt` — rubric 逐字副本（五档定义、few-shot、取低档规则、输出 schema + tier-only 重试行）。
  盲标 worker 的唯一标准。
- `run-bench.mjs` — 批量跑分。`--corpus <jsonl> --key <jsonl>`，出 `results.jsonl` + 汇总。

## 用法

```bash
cd test/tier-bench

# 防漂移自检（不联网）
node judge-client.mjs

# 单条判定（网关探测用）
node judge-client.mjs --probe-one "给订单服务加一个超时自动取消，支持重试和幂等"

# 批量跑分
node run-bench.mjs --corpus corpus.jsonl --key ref.jsonl --limit 260 --concurrency 4

# 解析 / 排除校验（不联网、不发网关请求）：验字段可读 + excluded 计数
node run-bench.mjs --corpus ../../data/tier-bench/corpus.jsonl --key ../../data/tier-bench/label-a.jsonl --dry
```

判官配置读 `%USERPROFILE%\.router-kit-t\judge.json`（可用 `ROUTER_KIT_T_CONFIG` 覆盖）；
密钥走 `resolveJudgeKey` 同一顺序（`keyEnv` 环境变量 → `%USERPROFILE%\.local\share\opencode\auth.json`）。
不打印密钥、不打印 auth.json 内容。

可配环境变量：`ROUTER_KIT_T_BENCH_TIMEOUT_MS`（单请求超时，默认 15000）、
`ROUTER_KIT_T_BENCH_CONCURRENCY`（默认 4）。注意插件的 `judge.json.timeoutMs` 默认 8000，跑分台
默认放宽到 15s 是为了量到真实延迟，不是改判官语义；要贴插件口径就设成 8000。

失败不重试：传输/HTTP 失败直接进 `error`（重试会掩盖网关抖动，与插件语义一致）；只有
`parseVerdict` 解析失败才走插件同款的一次 tier-only 重试（换更短的 prompt），这也是复刻的一部分。

## 入参字段约定

corpus（每条一行 JSON，见 `data/tier-bench/corpus.jsonl`）：

```json
{"id":"A001","kind":"real","user_message":"把 utils.js 里超时改成 30 秒","label_tier_set":null,"short_turn":false}
{"id":"A002","kind":"real","user_message":"继续","short_turn":true}
{"id":"B001","kind":"anchor","user_message":"…数学题…","label_tier_set":["low","medium"],"short_turn":false}
```

- `id` 必填，与 key 对齐。
- `user_message` 必填，就是判官看到的用户消息（别名 `text`）。
- `kind`：`real`（真实消息，单值档位判据）或 `anchor`（数据集锚点，候选集合判据）；缺省当 `real`。
- `short_turn`：布尔。`true` 不调模型（插件走 inherit，混进总分会虚高，所以单列）。
- `label_tier_set`：anchor 的候选档位集合，落在 corpus 里；判官 `finalTier ∈ set` 即命中。

参考答案 key（每条一行 JSON，即 `label-a.jsonl` / `label-b.jsonl`）：

```json
{"id":"A001","tier":"low","excluded":false}
{"id":"A183","tier":"low","excluded":true}
```

- `tier`（别名 `label_tier`）：单一参考档（real 必填；anchor 选填，锚点判据以 corpus 的 `label_tier_set` 为准）。
- `excluded`：布尔。`true` 表示机器残片——CSV 切错列产生的代码/JSON 片段、纯异常串、Traceback、
  PS 错误日志、含评测器结论模板的自污染条目。这类条目不进任何档位指标，但保留在 `results.jsonl`
  并打 `excluded` 标记，汇总单列一行，**不删样本**。

## 怎么读汇总

汇总开头两行是全局口径：

- **excluded N 条（已从指标剔除）**：参考答案里 `excluded=true` 的机器残片，不进任何档位指标（exact、
  ±1、偏移、混淆矩阵、锚点集合命中都排除），只在 `results.jsonl` 里保留并打标记。后面几列列它的 id。
- **short_turn N 条**：≤40 字符无新工作信号、插件走 inherit 的条目，不调模型，单列。

指标分 `real` / `anchor` 两组，各自独立报：

- **real 组**（真实消息，单值档位判据）：
  - **exact 命中率**：`finalTier == label_tier` 的比例。
  - **±1 命中率**：`finalTier` 与 `label_tier` 相差 ≤1 个阶梯的比例。档位粒度本身有天然模糊，±1 比
    exact 更能反映是否"大致靠谱"。
  - **每档系统性偏移**：按参考档分组，`判官 finalTier 阶梯均值 − 该参考档阶梯`。正值=系统性高估，
    负值=系统性低估。
  - **混淆矩阵**：行=参考档，列=判官 finalTier。对角线是 exact 命中。
  - **rawTier≠finalTier 计数**：type 腿把 rawTier 抬成更高 finalTier 的次数（`combineTier` 取 max 的
    生效次数）。
- **anchor 组**（数学题，**不计档位准确率**，理由见下节）：
  - **候选集合命中率**：`finalTier ∈ label_tier_set` 的比例；"等于集合下界/上界"看判官对模糊区间取
    保守还是激进。
  - **格式鲁棒性**：`parseVerdict` 可解析条数 / 非法档位条数 / 超时或失败条数。anchor 只做这道体检，
    不报 exact/±1。

最后是**高档位覆盖体检**：参考档里 `xhigh` / `max` 各有多少条、判官命中几条。若 `xhigh + max == 0`，
会显式打一行警告——`警告：参考集内 xhigh/max 为 0，本次无法评估判官的上抬能力，以下分数只代表低档位表现。`，
提醒你当前分数只反映低档位表现，别当成判官全档位能力。

## 为什么锚点用集合而不是单值

跑分台要量的是判官，但锚点条目（那种"两个档都说得通"的任务）在盲标阶段连人都定不出唯一答案：
标的人只会给一个"可接受区间"。拿单值去卡这种条目，等于把标签噪声当成判官错误，命中率会被人为压低，
还会污染每档偏移和混淆矩阵（让判官显得系统性偏差，其实只是标签本身模糊）。

反过来，短消息（`short_turn`）在插件里根本不经过判官（≤40 字符无新工作信号就走 inherit），
如果把它们混进总分，等于把"没预测"记成"预测对"，虚高。所以这两类都从单值命中率里剔出去，
锚点单独用集合判命中，short_turn 单独列一行。

## 为什么 anchor 不计档位准确率

rubric 的五档定义现在是**领域中立**：每档同给代码侧与非代码侧两条判据，同一档位同一根标尺。但做 anchor
双盲标注时 rubric 还是**纯代码口径**（`no repo knowledge`（low）→ `single file with a clear spec`（medium）
→ `two or more files`（high）往上，判据落在"改多少代码、跨不跨文件、有没有设计取舍"这条轴上）——数学题在
那条旧轴上没有对应判据，锚点档位是两人在旧口径下共盲拍出来的，不能当"判官档位判得准不准"的证据。

证据也指向同一处：双盲标注里两人独立标 65 条 anchor，`xhigh`/`max` 全部为 0（最高只到 high），
而 anchor 的 25 条分歧**全是数学题**（medium↔low 或 high↔medium 边界）。也就是说锚点的"档位"本身
就是两人共盲下拍出来的，不能当"判官档位判得准不准"的证据。

所以 anchor 组只报候选集合命中率 + 格式鲁棒性（`parseVerdict` 能否解析、有没有非法档位、超时/失败），
不报 exact 档位准确率。要量判官的高档位能力，得靠 `real` 组里真正含工程语境的条目（跨模块、并发、
安全审计那类），而不是数学锚点。
