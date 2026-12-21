/**
 * router-kit-t -- hook-level tests.
 *
 * Runs standalone on `node test/router-kit-t.test.mjs`: the plugin's only OpenCode surface is
 * the two hooks it registers, so a fake ctx that records them is enough. `fetch` is mocked and
 * every path (config / state / log / probe) is pointed at a scratch directory, so the tests never
 * touch %TEMP%\router-kit-t.* of the real machine or the real %USERPROFILE%\.router-kit-t.
 */
import test, { after } from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { readSnapshot as readRecoverySnapshot, snapshotPaths } from "../plugin/orchestration-recovery.js"

const scratch = mkdtempSync(join(tmpdir(), "router-kit-t-test-"))
process.env.ROUTER_KIT_T_STATE_FILE = join(scratch, "state.json")
process.env.ROUTER_KIT_T_LOG_FILE = join(scratch, "log.jsonl")
process.env.ROUTER_KIT_T_PROBE_FILE = join(scratch, "probe")
process.env.ROUTER_KIT_T_DISPATCH_LOG = join(scratch, "dispatch.log")
// /modelmap 与 /judge 的落盘目录：默认是 <tmpdir>\router-kit-t，整机 %TEMP% 不该被测试写过。
process.env.ROUTER_KIT_T_REPORT_DIR = join(scratch, "reports")
// Keep the disk sources out of the real %USERPROFILE%: default them to a scratch path that does
// not exist, and point individual cases at their own fixture directory.
process.env.ROUTER_KIT_OPENCODE_DIR = join(scratch, "no-opencode-config")
process.env.ROUTER_KIT_T_VARIANTS_FILE = join(scratch, "no-variants-override.json")
// Agent role map: 真相源是 ctx.storage 的 models.v1（见下面的 storageMock），这组 env 只剩"关掉上
// 一组用例留下的角色表"这一层；ROUTER_KIT_T_AGENT_MODELS 由开关用例自己设。
delete process.env.ROUTER_KIT_T_AGENT_MODELS
process.env.ROUTER_KIT_T_LOG = "1"
// Legacy gate cases assert tier-gated ledger behavior; op-mode behavior is covered explicitly below.
process.env.ROUTER_KIT_T_EXEC_MODE = "tier"
process.env.TEST_JUDGE_KEY = "test-key"
delete process.env.ROUTER_KIT_T_PROBE
delete process.env.ROUTER_KIT_T_HOLD_MS
// 账本 sweep 的三个开关：机器上残留的任何一个都会改变 setup 的行为（sweep 被关、保留期被改），
// 所以由测试自己决定，整套用例看到的是默认值。
delete process.env.ROUTER_KIT_T_LEDGER_SWEEP
delete process.env.ROUTER_KIT_T_PROGRESS_DAYS
delete process.env.ROUTER_KIT_T_SESSION_DAYS
// The ctx probe is a one-shot that outlives a process: if the machine carries it (a leftover
// ROUTER_KIT_T_CTXDUMP=1 in the user environment), the first gate call of any earlier case would
// consume the shot and every later case would see "nothing written". The suite decides this itself.
delete process.env.ROUTER_KIT_T_CTXDUMP
delete process.env.ROUTER_KIT_T_CTXDUMP_FILE
// 账本破坏性写拦截（默认开）：本套用例里有大量只给 path、不给内容的合法写，机器上若设了
// 关闭开关，用例就该看默认值；断言开关行为的用例自己设、自己清。
delete process.env.ROUTER_KIT_T_LEDGER_GUARD
delete process.env.ROUTER_KIT_T_GATE_MODE

/* --- 判官配置夹具（ctx.storage 的 settings.v1） ------------------------------------------------
 * 配置只有一处真相源：插件 storage 的 settings.v1。原先每个用例写一份 judge.json 再切
 * ROUTER_KIT_T_CONFIG 的做法随文件链路一起没了，现在由这里播种：
 *
 *   useSettings(patch)  改默认设置（合并到 DEFAULT_SETTINGS 之上），下一个 boot 生效
 *   resetSettings()     回到 DEFAULT_SETTINGS
 *   boot({ settings })  只给这一个实例喂一份设置（其它用例不受影响）
 *
 * storage 里没有 settings.v1 时插件用内置默认值（baseUrl 空 -> 判官拿不到端点），所以用例要么用
 * 默认设置，要么显式 `settings: null` 才看到"storage 为空"的形态。
 * ------------------------------------------------------------------------------------------- */
const DEFAULT_SETTINGS = Object.freeze({
  baseUrl: "http://judge.local/v1",
  // model 留空 = 判官跟随会话模型（设置页「判官模型」有值才会盖掉它，见「判官模型①/②/③」）。
  // 早先这里是 "judge-1"：那时实现把 inherit 放在前面，这个值从来没人读过，写什么都不影响结果。
  model: "",
  keyEnv: "TEST_JUDGE_KEY",
  timeoutMs: 50,
})
let judgeSettings = { ...DEFAULT_SETTINGS }
/** 每个用例可改的默认设置；传 undefined 表示"storage 里没有 settings.v1"。 */
function useSettings(patch) {
  judgeSettings = patch === null ? null : { ...DEFAULT_SETTINGS, ...patch }
}
const resetSettings = () => useSettings()

/** ctx.storage 的最小实现：get/set 落在内存 Map，set 可事后断言。 */
function storageMock({ settings = judgeSettings, roles = null } = {}) {
  const map = new Map()
  if (settings) map.set("settings.v1", { schemaVersion: 1, settings, importedAt: Date.now() })
  if (roles) map.set("models.v1", { schemaVersion: 1, roles, importedAt: Date.now() })
  return {
    map,
    get: async (key) => (map.has(key) ? map.get(key) : null),
    set: async (key, value) => {
      map.set(key, value)
      return true
    },
  }
}

const plugin = (await import("../plugin/router-kit-t.js")).default
const { clampTier, combineTier, parseVerdict, lowestVariant, turnHasImage, routerExecutionPermission, __resetForTest, __resetConfigForTest, __configForTest, __sweepInflightForTest, __sweepLedgerForTest, __inflightCountForTest, __inflightSnapshotForTest, __backdateInflightForTest, __maxParallelForTest, __stateParseCountForTest, buildRestartScript, __setRestartSpawnForTest, inspectReportPath, writeInspectReport, judgeSummaryText, __subagentTagVerdictForTest, __autoDoneTodoTextForTest, __warnOnceForTest, __routerWriteClashForTest, __editPrecheckForTest, __emptyReplyForTest } = await import("../plugin/router-kit-t.js")

after(() => {
  // 残留的 junction 可能仍被句柄占着（EBUSY）：重试后放弃，不让收尾把整套用例判红。
  try {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  } catch (error) {
    if (!["EBUSY", "EPERM", "EACCES", "ENOTEMPTY"].includes(error?.code)) throw error
  }
})

test("tunable thresholds: aggressive opt-in defaults and per-variable overrides", () => {
  const names = ["ROUTER_KIT_T_AGGRESSIVE", "ROUTER_KIT_T_TOOL_TRUNC", "ROUTER_KIT_T_COMPACT_RATIO", "ROUTER_KIT_T_SEGMENT_RATIO", "ROUTER_KIT_T_INHERIT_MAX_CHARS"]
  const old = Object.fromEntries(names.map((name) => [name, process.env[name]]))
  const clear = () => names.forEach((name) => delete process.env[name])
  try {
    clear()
    assert.deepEqual([__configForTest.toolTrunc(), __configForTest.compactRatio(), __configForTest.segmentRatio()], [20_000, 0.7, 0.5])
    process.env.ROUTER_KIT_T_AGGRESSIVE = "true"
    assert.deepEqual([__configForTest.toolTrunc(), __configForTest.compactRatio(), __configForTest.segmentRatio()], [8_000, 0.6, 0.45])
    process.env.ROUTER_KIT_T_TOOL_TRUNC = "12000"
    process.env.ROUTER_KIT_T_COMPACT_RATIO = "0.8"
    process.env.ROUTER_KIT_T_SEGMENT_RATIO = "0.3"
    assert.deepEqual([__configForTest.toolTrunc(), __configForTest.compactRatio(), __configForTest.segmentRatio()], [12_000, 0.8, 0.3])
    process.env.ROUTER_KIT_T_INHERIT_MAX_CHARS = "80"
    assert.equal(__configForTest.segmentRatio(), 0.3, "unrelated inherit override does not alter active config")
  } finally {
    for (const name of names) {
      if (old[name] === undefined) delete process.env[name]
      else process.env[name] = old[name]
    }
  }
})

/* ---------------------------------------------------------------------------------------------
 * VERSION：插件源码里的版本号必须是三段数字，且文件头的 `version:` 与 `const VERSION` 一致。
 * 打包与校验两侧的 PowerShell 脚本（tools/installer/build.ps1、verify.ps1）已随 exe 安装器移除，
 * 那两处口径比对一并去掉——被测对象不存在了。
 * ------------------------------------------------------------------------------------------- */
test("plugin VERSION 是三段数字，且文件头的 version 与 const VERSION 一致", () => {
  const pluginSource = readFileSync(new URL("../plugin/router-kit-t.js", import.meta.url), "utf8")
  const version = pluginSource.match(/^const VERSION = "(\d+\.\d+\.\d+)"$/m)?.[1]
  assert.ok(version, "plugin VERSION must have three numeric components")

  const pluginHead = pluginSource.split(/\r?\n/).slice(0, 60).join("\n")
  assert.equal(pluginHead.match(/version\s*[:=]\s*['"]?(\d+\.\d+\.\d+)/i)?.[1], version)
})

/* ---------------------------------------------------------------------------------------------
 * Harness
 * ------------------------------------------------------------------------------------------- */
/** Let every detached chain (setup's agent binding, the first-prompt retry) settle. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

/* --- 宿主 API 的最小 mock（P0 实测契约） ------------------------------------------------------
 * `ctx.rpc` 是 server 侧唯一的外部能力面：宿主一定有它，`ctx.rpc.register(Rpc, handlers)` 返回
 * `{ dispose, events: { emit } }`，而 `ctx.rpc(Rpc)` 本身可调用并拿回带 method 的对象。缺了它
 * setup 会在 `await ctx.rpc.register(...)` 处直接炸，所以每个手搓 ctx 都得带上。
 *
 * `ctx.storage` 是本套的配置源：boot() 每个实例塞一份 storageMock，settings.v1 装默认设置
 * （DEFAULT_SETTINGS / useSettings），models.v1 装角色表。setup 从它播种 runtimeConfig 与
 * runtimeRoleMap，所以"每个用例一个 boot"就等于"每个用例一份配置"。
 * ------------------------------------------------------------------------------------------- */
function makeRpcMock() {
  const registrations = []
  return Object.assign(() => ({ ping: async () => ({ ok: true }) }), {
    registrations,
    register: async (definition, handlers) => {
      const events = []
      registrations.push({ definition, handlers, events })
      return { dispose: () => {}, events: { emit: (name, data) => events.push({ name, data }) } }
    },
  })
}

/* 会话模型那家 provider 的运行时记录（P0：`ProviderInfo.settings.baseURL`）。判官跟随会话模型后，
 * baseURL 只能从这里或 opencode.jsonc 取；`[]` 等于"宿主对这家 provider 一无所知"，判官永远发不出
 * 请求。这里按当前 settings 的 baseUrl 造一条：测试 mock 的 fetch 端点就是它。要一个"宿主不知道
 * 任何 provider"的宿主，用 `boot({ providers: [] })`。 */
function providerCatalog(options = {}) {
  if (Array.isArray(options.providers)) return options.providers
  const configured = typeof options.settings?.baseUrl === "string" ? options.settings.baseUrl.trim() : ""
  const baseURL = configured || "http://judge.local/v1"
  // 不带 apiKey：key 来源（env / auth.json）是本套的另一组用例，不该被宿主目录先答掉。
  return [{ id: "example", name: "example", settings: { baseURL } }]
}

test("repairSession：网络失败续跑子会话一次，非网络失败和用户中断不续跑", async () => {
  __resetForTest()
  const resumed = []
  let deliver
  const events = []
  const iterable = {
    async *[Symbol.asyncIterator]() {
      for (;;) {
        if (!events.length) await new Promise((resolve) => { deliver = resolve })
        while (events.length) {
          const event = events.shift()
          if (event === null) return
          yield event
        }
      }
    },
  }
  const emit = (event) => { events.push(event); const wake = deliver; deliver = null; wake?.() }
  const ctx = {
    session: {
      hook: async () => {},
      get: async ({ sessionID }) => ({ agent: "rt-deep", outcome: sessionID === "interrupted" ? "interrupted" : "failed", reason: "user" }),
      prompt: async (payload) => { resumed.push(payload) },
    },
    event: { subscribe: async () => iterable },
    tool: { hook: async () => {} },
    rpc: makeRpcMock(),
  }
  try {
    await plugin.setup(ctx)
    const network = { type: "provider.transport", message: "ECONNRESET" }
    emit({ data: { sessionID: "child", error: network } })
    await waitFor(() => resumed.length === 1, { label: "repair resume" })
    emit({ data: { sessionID: "child", error: network } })
    emit({ data: { sessionID: "non-network", error: { status: 404 } } })
    emit({ data: { sessionID: "interrupted", error: network } })
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.equal(resumed.length, 1)
    assert.equal(resumed[0].sessionID, "child")
    assert.ok(resumed[0].text)
  } finally {
    emit(null)
  }
})

/** Poll a detached effect (setup 里 fire-and-forget 的补全链）直到条件成立，超时即失败。 */
async function waitFor(predicate, { label = "condition", timeoutMs = 2000 } = {}) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await predicate()) return
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

/* --- 会话级账本镜像（测试装置） ----------------------------------------------------------------
 * 账本改成 `.router/sessions/<id>/todo.md` 之后，既有用例仍把那张表写在项目级 `.router/todo.md`
 * （fixture 语义是"一张表"）。这里在调用门前把那张表镜像进本次会话目录，让既有断言的语义原样
 * 成立；用例自己写了会话表的（会话隔离用例）就镜像不到——目标已存在即跳过。
 * ------------------------------------------------------------------------------------------- */
function mirrorScopedLedger(sessionID) {
  const id = String(sessionID ?? "")
    .trim()
    .replace(/[^A-Za-z0-9._-]/g, "_")
  if (id === "") return
  const routerDir = join(process.cwd(), ".router")
  const legacy = join(routerDir, "todo.md")
  const scopedDir = join(routerDir, "sessions", id)
  const scoped = join(scopedDir, "todo.md")
  if (existsSync(scoped) || !existsSync(legacy)) return
  try {
    mkdirSync(scopedDir, { recursive: true })
    writeFileSync(scoped, readFileSync(legacy, "utf8"))
  } catch {
    // 镜像失败不改变裁决：门自己 fail-open。
  }
}

/** Records the hooks the plugin registers; that is its whole OpenCode surface. */
/*
 * 同指纹重试门（agent + prompt 文本完全相同的第 4 次派活会拒）让"每个用例都派同一句 fixture"变成
 * 跨用例互相污染：fixture 文本是常量，第 4 个派它的用例就被判成"重派 3 次"。真实派活的 prompt 本来
 * 就不相同，所以注入的那句 fixture 带一个用例/派活序号，指纹因此唯一；本套没有任何用例在验重试门。
 */
let bootSeq = 0
async function boot(options = {}) {
  const hooks = new Map()
  const toolHooks = new Map()
  // 本实例的判官设置：options.settings 只影响这一个实例（null = storage 里没有 settings.v1），
  // 否则用当前默认（useSettings 改的那份）。
  const settings = "settings" in options ? options.settings : judgeSettings
  const roles = "roles" in options ? options.roles : currentRoles
  const store = options.storage ?? storageMock({ settings, roles })
  // router_cancel / router_inflight 走 `ctx.tool.transform` 注册，不是 hook；这里把注册到的
  // 工具定义收下来，用例按名字取 execute 直接调。
  const tools = new Map()
  // 宿主 `session.list` / `session.get` / `session.interrupt` 的夹具：默认空表、interrupt 一律确认撤掉。
  // `interrupt: { "<id>": false }` 模拟"早已结束"，键缺失按 interrupted=true。
  const sessionRows = Array.isArray(options.sessions) ? options.sessions : []
  const interruptVerdicts = options.interrupt && typeof options.interrupt === "object" ? options.interrupt : {}
  const compactCalls = []
  const segmentCalls = []
  const syntheticCalls = []
  const ctx = {
    session: {
      hook: async (name, fn) => {
        const previous = hooks.get(name)
        hooks.set(name, previous ? (event) => { previous(event); return fn(event) } : fn)
      },
      // 宿主契约（2.x SDK）：`Session` 的目录是**顶层** `directory`，没有 location。门预热走它。
      // 夹具里有这条会话时把它的 parentID / agent 一并交出去（cancel 工具要复核这两项）。
      get: options.noGet ? undefined : async ({ sessionID }) => {
        const known = sessionRows.find((session) => session?.id === sessionID)
        return known ? { ...known, sessionID, directory: process.cwd() } : { sessionID, directory: process.cwd() }
      },
      compact: options.noCompact ? undefined : async (payload) => {
        compactCalls.push(payload)
        if (typeof options.onCompact === "function") await options.onCompact(payload)
      },
      instructions: options.noSegmentPut ? undefined : { entry: { put: async (payload) => segmentCalls.push(payload) } },
      list: async (query = {}) => ({
        data: sessionRows.filter((session) => !query?.parentID || session?.parentID === query.parentID),
      }),
      interrupt: async ({ sessionID }) => ({ data: { interrupted: interruptVerdicts[sessionID] !== false } }),
      synthetic: async (payload) => syntheticCalls.push(payload),
    },
    // 宿主契约（2.x SDK）：`PluginInput` 的目录也是顶层 `directory`（另有 `worktree`），没有
    // location。用例默认跟着 chdir 走（inFreshCwd 的语义）；要钉死某个目录就
    // boot({ directory: dir })，测的就不是 process.cwd() 了。boot({ directory: "" }) 模拟
    // "宿主什么都不给"，boot({ worktree: dir }) 测 worktree 兜底。
    model: { list: options.hangCatalog ? () => new Promise(() => {}) : async () => options.models ?? [] },
    // hangCatalog 同时挂住 model.list 和 provider.list；只关心"目录不 resolve"的用例可以单独用
    // hangProviders=false 让 provider.list 正常返回，免得把 warm 的 3 s 宿主超时也算进 resolve 耗时。
    provider: {
      list:
        (options.hangProviders ?? options.hangCatalog) ? () => new Promise(() => {}) : async () => providerCatalog({ ...options, settings }),
    },
    tool: {
      hook: async (name, fn) => {
        // 宿主按注册顺序串起同一批钩子（插件之间互不覆盖）。夹具必须一样：`set` 覆盖的写法会让
        // "排在前面"的代写钩子永远不跑，测出来的顺序也就跟生产不一致。
        const previous = toolHooks.get(name)
        if (typeof previous !== "function") {
          toolHooks.set(name, fn)
          return
        }
        toolHooks.set(name, (event, ...rest) => {
          const first = previous(event, ...rest)
          const second = fn(event, ...rest)
          return second === undefined ? first : second
        })
      },
      // 编辑器契约按宿主 shim 来：`get(name)` 读注册表里已有的定义（同名 add 覆盖，不查重），
      // 凭这个插件才能包装内置 `subagent`。options.builtinTools 在 setup 之前预置"内置工具"。
      ...(options.noToolTransform ? {} : { transform: async (fn) =>
        fn({
          add: (definition) => tools.set(definition.name, definition),
          get: (name) => tools.get(name),
        }) }),
    },
    // 命令注册面（`ctx.command.transform`）：2.4.4 宿主有，缺了 `/restart` 与本片的 `/modelmap`、
    // `/judge` 每次 setup 各写一条"跳过"日志，把后面按字节卡预算的轮转用例顶翻。用例本身不需要
    // 这些命令，收下即丢。
    command: { transform: async (fn) => fn({ add: () => {} }) },
    // 宿主契约（2.5.x）：`ctx.rpc` 一定在，GUI 的设置页全靠它；缺了 setup 直接炸。
    // `ctx.storage` 见 makeRpcMock 上方的注释：settings.v1 / models.v1 是配置的唯一真相源。
    rpc: makeRpcMock(),
    storage: store,
  }
  if ("directory" in options) ctx.directory = options.directory
  else Object.defineProperty(ctx, "directory", { get: () => process.cwd(), enumerable: true, configurable: true })
  if ("location" in options) ctx.location = options.location
  if ("worktree" in options) ctx.worktree = options.worktree
  if ("project" in options) ctx.project = options.project
  if (options.agent) ctx.agent = options.agent
  if (options.event) ctx.event = options.event
  const bootId = ++bootSeq
  let dispatchSeq = 0
  // 每个实例的配置只来自它自己的 storage（生产里一个进程只有一份，测试里一个用例一份）。
  // 不清上一份内存态，`useRoles(null)` / `useSettings(null)` 这种"storage 为空"的用例就测不到。
  __resetConfigForTest()
  // 内置工具先就位，插件 `subagent` 包装才能在 transform 里 get 到"原工具"。
  if (options.builtinTools && typeof options.builtinTools === "object") {
    for (const [name, definition] of Object.entries(options.builtinTools)) tools.set(name, definition)
  }
  await (options.plugin ?? plugin).setup(ctx)
  // setup's agent-model binding is deliberately detached; drain it so each case starts clean and
  // never picks up an environment another case set afterwards.
  await flush()
  assert.equal(typeof hooks.get("prompt"), "function", "prompt hook registered")
  assert.equal(typeof hooks.get("experimental.model.resolve"), "function", "resolve hook registered")
  assert.equal(typeof hooks.get("context"), "function", "context (orchestration nudge) hook registered")
  assert.equal(typeof toolHooks.get("execute.before"), "function", "permgate execute.before hook registered")
  return {
    ctx,
    storage: store,
    compactCalls,
    segmentCalls,
    syntheticCalls,
    flush,
    tool: (name) => tools.get(name),
    tools,
    say: (sessionID, text, extra = {}) =>
      hooks.get("prompt")({ sessionID, prompt: { text }, ...extra }),
    retry: (event) => hooks.get("retry")(event),
    resolve: (event) => hooks.get("experimental.model.resolve")(event),
    context: (event) => hooks.get("context")(event),
    toolBefore: (event) => {
      if (!event?.fixtureNoMirror) mirrorScopedLedger(event?.sessionID)
      // Default-on prefix gate: legacy test dispatches without a tag represent valid [exec] work.
      const prompt = String(event?.input?.prompt ?? "")
      // 每次派活都带一个序号，见上面 bootSeq 的注释：fixture 文本相同，指纹必须不同。
      const fixtureId = `${bootId}.${++dispatchSeq}`
      const needsPrefix = !/^\s*\[(?:exec|verify|plan)\]/i.test(prompt)
      const body = needsPrefix ? `[exec] ${prompt || "legacy test fixture\n可改文件：test/router-kit-t.test.mjs"}` : prompt
      const fixtureEvent = event?.tool === "subagent"
        ? { ...event, input: { ...event.input, prompt: event.fixtureExact ? body : `${body}\n<!-- fixture ${fixtureId} -->` } }
        : event
      return toolHooks.get("execute.before")(fixtureEvent)
    },
    toolAfter: (event) => {
      const hook = toolHooks.get("execute.after")
      // 宿主不支持 execute.after 时装置也要能跑：调用方按"未释放"路径验兜底。
      if (typeof hook !== "function") throw new Error("execute.after not registered")
      return hook(event)
    },
    hasToolAfter: () => typeof toolHooks.get("execute.after") === "function",
    // experimental.idle：子会话 turn 边界。宿主没有这个钩子时用例要能区分（兜底路径）。
    idle: (payload) => {
      const hook = hooks.get("experimental.idle")
      if (typeof hook !== "function") throw new Error("experimental.idle not registered")
      return hook(payload)
    },
    hasIdle: () => typeof hooks.get("experimental.idle") === "function",
  }
}

test("session compact：对子会话按阈值去重，回落后重新武装；router 不压缩", async () => {
  const oldRatio = process.env.ROUTER_KIT_T_COMPACT_RATIO
  process.env.ROUTER_KIT_T_COMPACT_RATIO = "0.7"
  try {
    const child = { id: "compact-child", parentID: "parent", tokens: { total: 80 } }
    const kit = await boot({ sessions: [child] })
    const model = { limit: { context: 100 } }
    await kit.say("compact-child", "one", { model })
    await kit.say("compact-child", "two", { model })
    assert.deepEqual(kit.compactCalls, [{ sessionID: "compact-child", delivery: "queue" }])
    child.tokens.total = 60
    await kit.say("compact-child", "three", { model })
    child.tokens.total = 80
    await kit.say("compact-child", "four", { model })
    assert.equal(kit.compactCalls.length, 2, "usage below threshold re-arms compression")

    const router = { id: "compact-router", tokens: { total: 90 } }
    const routerKit = await boot({ sessions: [router] })
    await routerKit.say("compact-router", "router", { model })
    assert.equal(routerKit.compactCalls.length, 0)
  } finally {
    if (oldRatio === undefined) delete process.env.ROUTER_KIT_T_COMPACT_RATIO
    else process.env.ROUTER_KIT_T_COMPACT_RATIO = oldRatio
  }
})

test("session compact：ratio=0 关闭，session API 缺失不抛", async () => {
  const oldRatio = process.env.ROUTER_KIT_T_COMPACT_RATIO
  try {
    process.env.ROUTER_KIT_T_COMPACT_RATIO = "0"
    const disabled = await boot({ sessions: [{ id: "compact-off", parentID: "p", tokens: { total: 90 } }] })
    await assert.doesNotReject(disabled.say("compact-off", "off", { model: { limit: { context: 100 } } }))
    assert.equal(disabled.compactCalls.length, 0)

    process.env.ROUTER_KIT_T_COMPACT_RATIO = "0.7"
    const noGet = await boot({ noGet: true })
    await assert.doesNotReject(noGet.say("compact-no-get", "missing", { model: { limit: { context: 100 } } }))
    const noCompact = await boot({ noCompact: true, sessions: [{ id: "compact-no-compact", parentID: "p", tokens: { total: 90 } }] })
    await assert.doesNotReject(noCompact.say("compact-no-compact", "missing", { model: { limit: { context: 100 } } }))
  } finally {
    if (oldRatio === undefined) delete process.env.ROUTER_KIT_T_COMPACT_RATIO
    else process.env.ROUTER_KIT_T_COMPACT_RATIO = oldRatio
  }
})

test("context 工具结果截断：短结果、长结果、错误、图片/结构化、关闭开关与缺 API", async () => {
  const oldLimit = process.env.ROUTER_KIT_T_TOOL_TRUNC
  try {
    process.env.ROUTER_KIT_T_TOOL_TRUNC = "20"
    const kit = await boot()
    const short = { type: "tool", state: { output: "short" } }
    const longText = "0123456789ABCDEFGHIJabcdefghij"
    const long = { type: "tool", state: { output: longText } }
    const error = { type: "tool", status: "error", state: { output: longText } }
    const failed = { type: "tool", state: { status: "failed", output: longText } }
    const image = { type: "tool", state: { output: longText }, parts: [{ type: "image", data: "data:image/png;base64,AA" }] }
    const structured = { type: "tool", state: { output: { text: longText } } }
    const event = { messages: [
      { parts: [short] }, { parts: [long] }, { parts: [error, failed] },
      { parts: [image] }, { parts: [structured] },
    ] }
    kit.context(event)
    assert.equal(short.state.output, "short")
    assert.match(long.state.output, /原文 30 字符，保留前 15 \+ 后 5/)
    assert.ok(long.state.output.startsWith(longText.slice(0, 15)))
    assert.ok(long.state.output.endsWith(longText.slice(-5)))
    assert.equal(error.state.output, longText)
    assert.equal(failed.state.output, longText)
    assert.equal(image.state.output, longText)
    assert.deepEqual(structured.state.output, { text: longText })

    process.env.ROUTER_KIT_T_TOOL_TRUNC = "0"
    const disabled = { type: "tool", state: { output: longText } }
    kit.context({ messages: [{ parts: [disabled] }] })
    assert.equal(disabled.state.output, longText)

    const noHook = {
      ...kit.ctx,
      session: {
        ...kit.ctx.session,
        hook: async (name, fn) => {
          if (name === "context") throw new Error("context hook unavailable")
          return kit.ctx.session.hook(name, fn)
        },
      },
    }
    await assert.doesNotReject(() => plugin.setup(noHook))
  } finally {
    if (oldLimit === undefined) delete process.env.ROUTER_KIT_T_TOOL_TRUNC
    else process.env.ROUTER_KIT_T_TOOL_TRUNC = oldLimit
  }
})

/* --- 编排表 fixture -------------------------------------------------------------------------
 * 门读的是 `<cwd>/.router/todo.md`，所以测它的用例必须换 cwd。node:test 同文件内的顶层用例
 * 默认串行，chdir + finally 还原是安全的；用例外的 chdir 一律不留。
 * ------------------------------------------------------------------------------------------- */
const TODO_HEADER = "| # | 片 | worker | 可改文件 | 批次 | 依赖 |"
const TODO_SEP = "| --- | --- | --- | --- | --- | --- |"

for (const mode of ["default", "inherit", "op", "tier"]) {
  test(`run-M0 ${mode} 会话账本别名与隔离`, async () => {
    const old = process.env.ROUTER_KIT_T_EXEC_MODE
    if (mode === "default") delete process.env.ROUTER_KIT_T_EXEC_MODE
    else process.env.ROUTER_KIT_T_EXEC_MODE = mode
    try {
      await inFreshCwd(`m0-${mode}`, ["legacy stays"], async ({ dir, file }) => {
        const kit = await boot({ directory: dir, sessions: ["m0-a", "m0-b"].map((id) => ({ id, agent: "router" })) })
        for (const id of ["m0-a", "m0-b"]) await kit.say(id, "准备账本")
        await flush()
        const invoke = (tool, input, sessionID = "m0-a") => {
          const event = { agent: "router", tool, input, sessionID, fixtureNoMirror: true }
          kit.toolBefore(event)
          return event
        }
        for (const id of ["m0-a", "m0-b"]) {
          const event = invoke("write", { path: ".router/todo.md", content: id }, id)
          assert.equal(event.input.path.replace(/\\/g, "/"), `${dir.replace(/\\/g, "/")}/.router/sessions/${id}/todo.md`)
          mkdirSync(dirname(event.input.path), { recursive: true })
          writeFileSync(event.input.path, event.input.content)
          const edit = invoke("edit", { path: ".router/plan.md", oldString: "x", newString: "y" }, id)
          assert.match(edit.input.path.replace(/\\/g, "/"), new RegExp(`/sessions/${id}/plan\\.md$`))
        }
        assert.equal(readFileSync(file, "utf8"), "legacy stays\n")
        assert.equal(readFileSync(join(dir, ".router/sessions/m0-a/todo.md"), "utf8"), "m0-a")
        assert.equal(readFileSync(join(dir, ".router/sessions/m0-b/todo.md"), "utf8"), "m0-b")
        assert.throws(() => invoke("write", { path: ".router/todo.md", content: "bad" }, ""), /会话|session/i)
        assert.throws(() => invoke("write", { path: ".router/sessions/m0-b/todo.md", content: "bad" }), /会话|session/i)
        for (const tool of ["patch", "apply_patch"]) {
          assert.throws(() => invoke(tool, { patchText: "*** Begin Patch\n*** Delete File: .router/todo.md\n*** End Patch" }), /账本|会话/)
          assert.throws(() => invoke(tool, { patchText: "*** Begin Patch\n*** Delete File: .router/sessions/m0-b/todo.md\n*** End Patch" }), /账本|会话/)
        }
      })
    } finally {
      if (old === undefined) delete process.env.ROUTER_KIT_T_EXEC_MODE
      else process.env.ROUTER_KIT_T_EXEC_MODE = old
    }
  })
}

test("run-M0 派工读取各自会话账本而非旧根", async () => {
  await inFreshCwd("m0-dispatch", [TODO_HEADER, TODO_SEP, "| 1 | 根账 | rt-deep | a.js | B1 | — |"], async ({ dir }) => {
    const kit = await boot({ directory: dir, sessions: [{ id: "m0-dispatch-a", agent: "router" }] })
    await kit.say("m0-dispatch-a", "准备账本")
    await flush()
    const table = [TODO_HEADER, TODO_SEP, "| 1 | 会话任务 | rt-deep | a.js | B1 | — |"].join("\n")
    const write = { agent: "router", tool: "write", sessionID: "m0-dispatch-a", input: { path: ".router/todo.md", content: table }, fixtureNoMirror: true }
    kit.toolBefore(write)
    mkdirSync(dirname(write.input.path), { recursive: true })
    writeFileSync(write.input.path, table)
    const other = join(dir, ".router/sessions/m0-dispatch-b/todo.md")
    mkdirSync(dirname(other), { recursive: true })
    writeFileSync(other, [TODO_HEADER, TODO_SEP, "| 1 | 其他任务 | rt-verify | b.js | B1 | — |"].join("\n"))
    const input = { agent: "rt-deep", prompt: "[exec] #1 会话任务\n预算 12 分钟\n可改文件：a.js" }
    assert.equal(preflightOf(kit, "m0-dispatch-a", input).ok, true)
    assert.match(preflightOf(kit, "m0-dispatch-b", input).rejection, /表里没有这一片/)
  })
})

test("run-M0 已知子会话及关闭总门", async () => {
  await inFreshCwd("m0-child", ["old"], async ({ dir, file }) => {
    const kit = await boot({ directory: dir, sessions: [{ id: "m0-child", parentID: "m0-parent" }] })
    await kit.say("m0-child", "continue")
    await flush()
    for (const agent of ["rt-builder", "router"]) {
      for (const tool of ["write", "edit", "patch", "apply_patch"]) {
        const input = tool.includes("patch") ? { patchText: "*** Begin Patch\n*** Delete File: .router/todo.md\n*** End Patch" } : { path: ".router/todo.md", content: "bad" }
        assert.throws(() => kit.toolBefore({ agent, tool, input, sessionID: "m0-child", fixtureNoMirror: true }), /账本/)
      }
    }
    const old = process.env.ROUTER_KIT_T_GATE
    try {
      process.env.ROUTER_KIT_T_GATE = "0"
      const event = { agent: "router", tool: "write", input: { path: ".router/todo.md", content: "ignored" }, sessionID: "m0-parent", fixtureNoMirror: true }
      kit.toolBefore(event)
      assert.equal(event.input.path, ".router/todo.md")
      assert.equal(readFileSync(file, "utf8"), "old\n")
    } finally {
      if (old === undefined) delete process.env.ROUTER_KIT_T_GATE
      else process.env.ROUTER_KIT_T_GATE = old
    }
  })
})

test("run-M0 普通文件权限随执行模式保持不变", async () => {
  const old = process.env.ROUTER_KIT_T_EXEC_MODE
  try {
    await inFreshCwd("m0-permissions", undefined, async ({ dir }) => {
      const kit = await boot({ directory: dir })
      for (const mode of ["inherit", "op", "tier"]) {
        process.env.ROUTER_KIT_T_EXEC_MODE = mode
        const event = { agent: "router", tool: "write", input: { path: "ordinary.js", content: "x" }, sessionID: "m0-perm", fixtureNoMirror: true }
        if (mode === "inherit") assert.doesNotThrow(() => kit.toolBefore(event))
        else assert.throws(() => kit.toolBefore(event), /router 无落盘权限/)
      }
    })
  } finally {
    if (old === undefined) delete process.env.ROUTER_KIT_T_EXEC_MODE
    else process.env.ROUTER_KIT_T_EXEC_MODE = old
  }
})

/** 在 scratch 下开一个干净的 cwd，并以 `.router/todo.md` 的内容为参数调用 fn。 */
async function inFreshCwd(name, todoLines, fn) {
  const dir = join(scratch, name)
  mkdirSync(join(dir, ".router"), { recursive: true })
  const file = join(dir, ".router", "todo.md")
  if (todoLines !== undefined) writeFileSync(file, todoLines === "" ? "" : `${todoLines.join("\n")}\n`)
  const previous = process.cwd()
  process.chdir(dir)
  try {
    return await fn({ dir, file })
  } finally {
    process.chdir(previous)
  }
}

/** 门 C 要的那一行：表里有多片就必须有 worker=rt-advisor 的一行（它只读，可改文件写占位符）。 */
const PLAN_ROW = "| 0 | 出方案（只读） | rt-advisor | — | B0 | — |"
/** 给多片表补上 rt-advisor 行 —— 门 C 全绿的前提；不补的表专门用来验门 C 自己会不会拒。 */
const planned = (table) => [table[0], table[1], PLAN_ROW, ...table.slice(2)]

/** 一张合规编排表：多片 + rt-advisor 那一行，其余 worker 各不相同。 */
// 两片同批、可改文件不相交、都没有依赖 —— 这是「同批并行」的合规形态，撞文件门与依赖门都要放行。
// （依赖门上了以后，依赖列写 `#1` 而 #1 未完成时，派第二片会被拒；那种形态见 fileclash / depgate 用例。）
const TODO_OK = planned([TODO_HEADER, TODO_SEP, "| 1 | 改门路径判定 | rt-deep | plugin/router-kit-t.js | B1 | — |", "| 2 | 补测试 | rt-verify | test/*.mjs | B1 | — |"])

/** Every fetch call this process made, newest last. */
const calls = []
function mockJudge(handler) {
  calls.length = 0
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) })
    return handler(calls.length, init)
  }
}

const reply = (payload) => ({
  ok: true,
  status: 200,
  json: async () => ({ choices: [{ message: { content: JSON.stringify(payload) } }] }),
})
const judgeSays = (payload) => mockJudge(async () => reply(payload))
const judgeTimesOut = () =>
  mockJudge(async () => {
    const error = new Error("The operation was aborted due to timeout")
    error.name = "TimeoutError"
    throw error
  })

const MODEL = (variants, variant = "default") => ({
  providerID: "example",
  id: "deepseek-v4-pro",
  variants,
  variant,
})
const ALL = ["low", "medium", "high", "xhigh", "max"]

function event(sessionID, model) {
  return { kind: "primary", sessionID, model }
}

/** The last logged routing decision (rows without `source` are lifecycle lines). */
function lastDecision() {
  const rows = readFileSync(process.env.ROUTER_KIT_T_LOG_FILE, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((row) => row.source !== undefined)
  return rows[rows.length - 1]
}

// Long enough to skip the <=40-char inherit rule, with no new-work marker in the way.
const TASK_LOW = "把上次那批测试数据的结论按照原来的段落顺序重新梳理一遍，不要改动任何数字，也不要加入新的推测内容，只重新组织表述"
const TASK_REFACTOR = "把三个模块里重复的时间格式化逻辑抽成一个公共工具，改动同时涉及解析、展示和导出三条链路，并补齐各自的单元测试"
const TASK_FOLLOWUP = "接下来把这个新的公共工具接到导出链路里，然后把老的重复实现全部删掉，最后跑一遍全量回归测试确认没有遗漏"

/* ---------------------------------------------------------------------------------------------
 * Cases
 * ------------------------------------------------------------------------------------------- */
test("判官按轮：连续 100 次主请求只判一次，手选优先，换模型重新映射档位", async () => {
  judgeSays({ tier: "medium", type: "chat" })
  const kit = await boot()
  await kit.say("judge-repeat", TASK_LOW)
  for (let i = 0; i < 100; i++) {
    const ev = event("judge-repeat", MODEL(i % 2 ? ALL : ["low", "high", "max"]))
    await kit.resolve(ev)
    assert.equal(ev.model.variant, i % 2 ? "medium" : "high")
  }
  const pinned = event("judge-repeat", MODEL(ALL, "max"))
  await kit.resolve(pinned)
  assert.equal(pinned.model.variant, "max")
  assert.equal(calls.length, 1)
})

test("判官按轮：并发请求共享一次判定，同文新输入和其他会话独立判定", async () => {
  judgeSays({ tier: "low", type: "chat" })
  const kit = await boot()
  for (const [index, id] of ["judge-a", "judge-b", "judge-a"].entries()) {
    await kit.say(id, TASK_LOW)
    const events = Array.from({ length: 8 }, () => event(id, MODEL(ALL)))
    await Promise.all(events.map(ev => kit.resolve(ev)))
    for (const ev of events) assert.equal(ev.model.variant, "low")
    assert.equal(calls.length, index + 1)
  }
})

test("判官按轮：超时后整轮沿用降级档位，下一轮恢复判定", async () => {
  judgeTimesOut()
  const kit = await boot()
  await kit.say("judge-failure", TASK_LOW)
  for (let i = 0; i < 3; i++) {
    const ev = event("judge-failure", MODEL(ALL))
    await kit.resolve(ev)
    assert.equal(ev.model.variant, "medium")
  }
  assert.equal(calls.length, 1)
  assert.equal(lastDecision().source, "fallback")
  judgeSays({ tier: "high", type: "audit" })
  await kit.say("judge-failure", TASK_FOLLOWUP)
  const next = event("judge-failure", MODEL(ALL))
  await kit.resolve(next)
  assert.equal(next.model.variant, "high")
  assert.equal(calls.length, 1)
})

test("① 简单消息 -> judge 判 low -> variant=low", async () => {
  judgeSays({ tier: "low", type: "chat" })
  const kit = await boot()
  await kit.say("t1", TASK_LOW)
  const ev = event("t1", MODEL(ALL))
  await kit.resolve(ev)

  assert.equal(ev.model.variant, "low")
  assert.equal(calls.length, 1, "exactly one judge call")
  assert.equal(calls[0].url, "http://judge.local/v1/chat/completions")
  // 判官跟随会话模型（"跟随会话模型"改造后不再用 cfg.model 里的档位模型）：请求体里是会话模型的裸 id。
  assert.equal(calls[0].body.model, "deepseek-v4-pro", "judge follows the session model (bare id)")
  assert.doesNotMatch(String(calls[0].body.model), /\//, "the body never carries the provider prefix")
  assert.equal(calls[0].body.temperature, 0)
  assert.equal(calls[0].body.thinking?.type, "disabled", "thinking must be off, otherwise it eats max_tokens and content comes back empty")
  assert.equal(calls[0].body.max_tokens, 256)
  assert.equal(calls[0].body.stream, false)
  assert.equal(calls[0].body.variant, "low", "钉最低声明档")
  assert.equal(calls[0].body.messages[0].role, "system")
  assert.match(calls[0].body.messages[0].content, /\{"tier"/)
  assert.equal(calls[0].body.messages[1].role, "user")
  assert.equal(calls[0].body.messages[1].content, TASK_LOW)
  assert.equal(lastDecision().source, "judge")
  assert.equal(lastDecision().raw_tier, "low")
})

test("② 跨模块重构文本 -> type 腿不再抬档，variant=medium", async () => {
  judgeSays({ tier: "medium", type: "refactor" })
  const kit = await boot()
  await kit.say("t2", TASK_REFACTOR)
  const ev = event("t2", MODEL(ALL))
  await kit.resolve(ev)

  // type=refactor no longer lifts the tier leg's medium (type leg removed by default; see header).
  assert.equal(ev.model.variant, "medium")
  assert.equal(lastDecision().type, "refactor")
  assert.equal(lastDecision().tier, "medium")
})

test("③ 网关超时 -> 沿用上一轮 applied", async () => {
  // type=design also maps to high: the first turn's applied tier must be high, not xhigh.
  judgeSays({ tier: "high", type: "design" })
  const kit = await boot()
  await kit.say("t3", TASK_LOW)
  const first = event("t3", MODEL(ALL))
  await kit.resolve(first)
  assert.equal(first.model.variant, "high")

  judgeTimesOut()
  await kit.say("t3", TASK_FOLLOWUP)
  const second = event("t3", MODEL(ALL))
  await kit.resolve(second)

  assert.equal(second.model.variant, "high", "timeout keeps the previous tier")
  assert.equal(calls.length, 1, "one attempted call, no retry on a transport failure")
  assert.equal(lastDecision().source, "fallback")
})

test("④ 首次超时（无上一轮）-> medium", async () => {
  judgeTimesOut()
  const kit = await boot()
  await kit.say("t4", TASK_LOW)
  const ev = event("t4", MODEL(ALL))
  await kit.resolve(ev)

  assert.equal(ev.model.variant, "medium")
  assert.equal(lastDecision().source, "fallback")
  assert.equal(lastDecision().tier, "medium")
})

test("⑤ 选择器已显式选 high -> 完全不介入，判定都不调", async () => {
  judgeSays({ tier: "low", type: "chat" })
  const kit = await boot()
  await kit.say("t5", TASK_LOW)
  const ev = event("t5", MODEL(ALL, "high"))
  const before = ev.model
  await kit.resolve(ev)

  assert.equal(calls.length, 0, "judge must not be called")
  assert.equal(ev.model, before, "request model untouched (same object)")
  assert.equal(ev.model.variant, "high")
  assert.equal(lastDecision().source, "pinned")
})

test("⑥ anti-drop：同任务重发时窗口内拒绝降档，关闭窗口后按判官结果", async () => {
  judgeSays({ tier: "high", type: "design" })
  const kit = await boot()
  await kit.say("t6", TASK_LOW)
  const first = event("t6", MODEL(ALL))
  await kit.resolve(first)
  assert.equal(first.model.variant, "high")

  judgeSays({ tier: "low", type: "chat" })
  await kit.say("t6", TASK_LOW)
  const second = event("t6", MODEL(ALL))
  await kit.resolve(second)

  assert.equal(second.model.variant, "high", "downgrade refused inside the hold window")
  assert.equal(calls.length, 1, "the repeated task still reaches the judge")
  assert.equal(lastDecision().source, "judge")
  assert.equal(lastDecision().raw_tier, "low", "the raw verdict is still logged")
  assert.equal(lastDecision().tier, "high", "the applied tier is the held one")
  assert.equal(lastDecision().held_tier, "high")
  const log = readFileSync(process.env.ROUTER_KIT_T_LOG_FILE, "utf8")
  assert.match(log, /anti-drop session=t6.*\(retry of previous task\)/)

  // The window is configurable all the way to off.
  try {
    process.env.ROUTER_KIT_T_HOLD_MS = "0"
    judgeSays({ tier: "low", type: "chat" })
    await kit.say("t6", TASK_LOW)
    const third = event("t6", MODEL(ALL))
    await kit.resolve(third)
    assert.equal(third.model.variant, "low", "hold off -> the verdict lands")
  } finally {
    delete process.env.ROUTER_KIT_T_HOLD_MS
  }
})

/** Use different sessions so each case starts with a high verdict for its own previous task. */
async function antiDropPair(kit, sessionID, previous, current) {
  judgeSays({ tier: "high", type: "design" })
  await kit.say(sessionID, previous)
  const first = event(sessionID, MODEL(ALL))
  await kit.resolve(first)
  assert.equal(first.model.variant, "high")

  judgeSays({ tier: "low", type: "chat" })
  await kit.say(sessionID, current)
  const second = event(sessionID, MODEL(ALL))
  await kit.resolve(second)
  assert.equal(calls.length, 1, "the current text must reach the judge, not the short-message inherit path")
  const decision = lastDecision()
  assert.equal(decision.source, "judge")
  assert.equal(decision.raw_tier, "low")
  return { second, decision }
}

test("anti-drop retry：同文本归一化、原文前缀和 2000 字截断仍保持", async () => {
  const kit = await boot()
  const english = "Refactor the invoice parser while preserving the original exported API and every documented error case?"
  const cases = [
    [english, "  REFACTOR \n THE INVOICE PARSER WHILE PRESERVING THE ORIGINAL EXPORTED API AND EVERY DOCUMENTED ERROR CASE?  "],
    [TASK_REFACTOR + "？", TASK_REFACTOR + "？请保留所有原始约束和测试结果"],
    ["a".repeat(2000) + " original tail", "a".repeat(2000) + " different tail"],
  ]
  for (const [index, [previous, current]] of cases.entries()) {
    const { second, decision } = await antiDropPair(kit, `hold-same-${index}`, previous, current)
    assert.equal(second.model.variant, "high", `case ${index}: normalized previous task is a prefix`)
    assert.equal(decision.held_tier, "high")
  }
})

test("anti-drop retry：前 12 字内的重试词保持上一档", async () => {
  const kit = await boot()
  const prefixes = ["继续", "接着", "重试", "再来", "重新", "再试", "ReTrY", "AGAIN", "ReDo", "CONTINUE", "甲".repeat(10) + "继续"]
  for (const [index, prefix] of prefixes.entries()) {
    const { second, decision } = await antiDropPair(kit, `hold-prefix-${index}`, TASK_REFACTOR, `${prefix}：${TASK_FOLLOWUP}`)
    assert.equal(second.model.variant, "high", `retry prefix ${prefix} holds`)
    assert.equal(decision.held_tier, "high")
  }
})

test("anti-drop：新任务与第 12 字之后的重试词不保持旧档", async () => {
  const kit = await boot()
  const cases = [TASK_FOLLOWUP, TASK_LOW, "甲".repeat(11) + "继续：" + TASK_FOLLOWUP]
  for (const [index, current] of cases.entries()) {
    const { second, decision } = await antiDropPair(kit, `hold-new-${index}`, TASK_REFACTOR, current)
    assert.equal(second.model.variant, "low", `case ${index}: a different task follows the judge`)
    assert.equal(decision.held_tier, null)
  }
})

test("anti-drop 边界：短新指令仍走独立的短消息继承分支", async () => {
  judgeSays({ tier: "high", type: "design" })
  const kit = await boot()
  await kit.say("hold-short-new", TASK_REFACTOR)
  const first = event("hold-short-new", MODEL(ALL))
  await kit.resolve(first)
  assert.equal(first.model.variant, "high")

  judgeSays({ tier: "low", type: "chat" })
  await kit.say("hold-short-new", "把页面按钮的颜色改成蓝色")
  const second = event("hold-short-new", MODEL(ALL))
  await kit.resolve(second)
  assert.equal(calls.length, 0, "short-message inheritance runs before the judge")
  assert.equal(lastDecision().source, "inherit")
  assert.equal(second.model.variant, "high")
})

test("anti-drop retry：上一任务为空时不保持，即使当前文本带重试词", async () => {
  const previousStatePath = process.env.ROUTER_KIT_T_STATE_FILE
  const statePath = join(scratch, "anti-drop-empty-previous-state.json")
  const now = Date.now()
  const sessions = Object.fromEntries(["", " \n\t"].map((appliedTask, index) => [
    `hold-empty-${index}`,
    { applied: "high", appliedTask, task: TASK_FOLLOWUP, text: TASK_FOLLOWUP, turn: 1, appliedAt: now, ts: now },
  ]))
  try {
    writeFileSync(statePath, JSON.stringify({ version: 1, sessions }))
    process.env.ROUTER_KIT_T_STATE_FILE = statePath
    __resetForTest()
    const kit = await boot()
    for (const [index, current] of [TASK_FOLLOWUP, `继续：${TASK_FOLLOWUP}`].entries()) {
      judgeSays({ tier: "low", type: "chat" })
      const sessionID = `hold-empty-${index}`
      await kit.say(sessionID, current)
      const ev = event(sessionID, MODEL(ALL))
      await kit.resolve(ev)
      assert.equal(calls.length, 1, "a missing previous task must still reach the judge")
      assert.equal(ev.model.variant, "low")
      assert.equal(lastDecision().held_tier, null)
    }
  } finally {
    process.env.ROUTER_KIT_T_STATE_FILE = previousStatePath
    __resetForTest()
  }
})

test("⑦ 模型未声明 xhigh -> 向上取最近的已声明档 high", async () => {
  judgeSays({ tier: "xhigh", type: "audit" })
  const kit = await boot()
  await kit.say("t7", TASK_LOW)
  const ev = event("t7", MODEL(["low", "medium", "high"]))
  await kit.resolve(ev)

  assert.equal(ev.model.variant, "high")
  assert.equal(lastDecision().tier, "high")
})

test("解析失败 -> 重试一次纯 tier；仍失败才兜底", async () => {
  mockJudge(async (call) =>
    call === 1
      ? { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: "I think this is medium." } }] }) }
      : reply({ tier: "high" }),
  )
  const kit = await boot()
  await kit.say("t8", TASK_LOW)
  const ev = event("t8", MODEL(ALL))
  await kit.resolve(ev)

  assert.equal(calls.length, 2, "one unparsable reply, one tier-only retry")
  assert.match(calls[1].body.messages[0].content, /^Reply with ONE line of JSON/)
  // The retry has no type field; the tier-only reply stands on its own (type leg is off anyway).
  assert.equal(ev.model.variant, "high")
  assert.equal(lastDecision().source, "judge")
})

test("纯图片无文字 -> 不调判定、沿用上一轮档位", async () => {
  judgeSays({ tier: "medium", type: "chat" })
  const kit = await boot()
  await kit.say("t9", TASK_LOW)
  const first = event("t9", MODEL(ALL))
  await kit.resolve(first)
  assert.equal(first.model.variant, "medium")

  judgeSays({ tier: "low", type: "chat" })
  await kit.say("t9", "", { prompt: { text: "", files: [{ mime: "image/png", uri: "data:image/png;base64,AAA" }] } })
  const ev = event("t9", MODEL(ALL))
  await kit.resolve(ev)

  assert.equal(calls.length, 0, "image-only turn is not judged")
  assert.equal(ev.model.variant, "medium")
  assert.equal(lastDecision().source, "inherit")
})

test("图片 + 文字 -> 正常调判定，用判官档位", async () => {
  judgeSays({ tier: "low", type: "chat" })
  const kit = await boot()
  const text = "请重构这三个模块的公共时间解析器，调整状态机并覆盖异常分支，补齐集成测试后运行全量回归"
  await kit.say("t9c", text, { prompt: { text, files: [{ mime: "image/png", uri: "data:image/png;base64,AAA" }] } })
  const ev = event("t9c", MODEL(ALL))
  await kit.resolve(ev)

  assert.equal(calls.length, 1)
  assert.equal(ev.model.variant, "low")
  assert.equal(lastDecision().source, "judge")
})

test("短续接（无新任务信号）-> 继承上一轮，不调判定", async () => {
  judgeSays({ tier: "medium", type: "edit" })
  const kit = await boot()
  await kit.say("t10", TASK_LOW)
  const first = event("t10", MODEL(ALL))
  await kit.resolve(first)
  assert.equal(first.model.variant, "medium")

  judgeSays({ tier: "low", type: "chat" })
  await kit.say("t10", "继续，把它改成中文吧")
  const second = event("t10", MODEL(ALL))
  await kit.resolve(second)

  assert.equal(calls.length, 0, "continuation is not judged")
  assert.equal(second.model.variant, "medium")
  assert.equal(lastDecision().source, "inherit")

  // A new-work signal in a short message still reaches the judge.
  judgeSays({ tier: "high", type: "audit" })
  await kit.say("t10", "为什么这里会失败？")
  const third = event("t10", MODEL(ALL))
  await kit.resolve(third)
  assert.equal(calls.length, 1, "question mark = new work -> judged")
  assert.equal(lastDecision().source, "judge")
})

test("热重载恢复：内存丢失后从 state 文件读回上一轮 applied", async () => {
  const path = process.env.ROUTER_KIT_T_STATE_FILE
  const state = JSON.parse(readFileSync(path, "utf8"))
  assert.equal(typeof state.sessions, "object", "state file carries a sessions map")
  // A new process starts with an empty map; this row is all it has.
  state.sessions.t11 = {
    applied: "high",
    tier: "high",
    text: TASK_LOW,
    task: TASK_LOW,
    turn: 3,
    appliedAt: Date.now(),
    ts: Date.now(),
  }
  writeFileSync(path, JSON.stringify(state))
  judgeTimesOut()
  const kit = await boot()
  const ev = event("t11", MODEL(ALL))
  // No prompt hook call: exactly what a plugin reload mid-conversation looks like.
  await kit.resolve(ev)

  assert.equal(ev.model.variant, "high", "previous tier recovered from disk")
  assert.equal(lastDecision().turn, 3, "turn counter recovered too")
  assert.equal(lastDecision().source, "fallback")
})

test("clampTier / combineTier / parseVerdict 直接单元", () => {
  assert.equal(clampTier("medium", ["low", "high", "max"]), "high", "up, never down")
  assert.equal(clampTier("max", ["low", "high"]), "high", "no rung above -> highest declared")
  assert.equal(clampTier("low", ["low", "medium"]), "low", "exact match wins")
  assert.equal(clampTier("high", []), undefined, "no declaration -> no write")
  // 声明的档位一个都不在梯子上：没有可写的档位，返回 ""（与 lowestVariant 同口径 = 不写 variant），
  // 而不是把梯子外的词（如 "auto"）当 variant 写下去。
  assert.equal(clampTier("medium", ["auto"]), "", 'declared ["auto"] -> ""')
  assert.equal(clampTier("high", ["custom-a", "custom-b"]), "", "declared without any ladder rung -> empty")
  assert.equal(lowestVariant(["auto"]), "", "lowestVariant 同口径")
  assert.equal(combineTier("low", "refactor"), "low", "type leg off by default -> tier verbatim")
  assert.equal(combineTier("xhigh", "chat"), "xhigh")
  assert.equal(combineTier("low", ""), "low", "unknown type -> tier only")
  process.env.ROUTER_KIT_T_TYPE_LEG = "1"
  assert.equal(combineTier("low", "refactor"), "high", "ROUTER_KIT_T_TYPE_LEG=1 restores the old max()")
  delete process.env.ROUTER_KIT_T_TYPE_LEG
  assert.deepEqual(parseVerdict('{"tier":"High","type":"Audit"}'), { tier: "high", type: "audit" })
  assert.deepEqual(parseVerdict('```json\n{"tier":"max","type":"research"}\n```'), { tier: "max", type: "research" })
  // 两个 JSON 对象：取最后一个可解析的顶层对象（旧贪婪正则会把整段当成一个不可解析的切片，白跑一次重试）。
  assert.deepEqual(
    parseVerdict('{"tier":"low","type":"chat"} {"tier":"max","type":"research"}'),
    { tier: "max", type: "research" },
    "two objects -> the last one",
  )
  // 前置假花括号（未闭合的散文花括号）不能把后面的正常对象一并吞掉。
  assert.deepEqual(
    parseVerdict('先看这里 { 不是 JSON\n{"tier":"high","type":"Audit"}'),
    { tier: "high", type: "audit" },
    "stray leading brace -> still parses the real object",
  )
  // 嵌套对象：取顶层那个，不被内层的同名键抢走。
  assert.deepEqual(
    parseVerdict('{"tier":"max","type":"chat","meta":{"tier":"low"}}'),
    { tier: "max", type: "chat" },
    "nested object does not win over the top-level one",
  )
  assert.throws(() => parseVerdict("not json at all"))
  assert.throws(() => parseVerdict('{"tier":"enormous"}'))
})

/* ---------------------------------------------------------------------------------------------
 * Variant discovery from disk (sources 3 and 4)
 *
 * Each case gets its own fixture directory so the (mtime, size) cache is keyed to a fresh path --
 * no cross-case bleed, and the real %USERPROFILE%\.config\opencode is never read.
 * ------------------------------------------------------------------------------------------- */
const fixtureDirs = []
function fixtureDir() {
  const dir = mkdtempSync(join(tmpdir(), "v2-variants-"))
  fixtureDirs.push(dir)
  return dir
}
after(() => {
  for (const dir of fixtureDirs) rmSync(dir, { recursive: true, force: true })
  // Leave the defaults as they were found for anyone who imports this file.
  process.env.ROUTER_KIT_OPENCODE_DIR = join(scratch, "no-opencode-config")
  process.env.ROUTER_KIT_T_VARIANTS_FILE = join(scratch, "no-variants-override.json")
})

/** Point the plugin at one fixture directory and hand back its path. */
function useOpencodeDir(dir) {
  process.env.ROUTER_KIT_OPENCODE_DIR = dir
  return dir
}

const CONFIG_OK = {
  provider: {
    example: {
      models: {
        "deepseek-v4-pro": { variants: ["low", "medium", "high", "xhigh"] },
      },
    },
  },
}

test("变体源③：event.model 无 variants，opencode.jsonc 声明四档 -> 判定 xhigh 写成 xhigh", async () => {
  const dir = fixtureDir()
  writeFileSync(join(dir, "opencode.jsonc"), JSON.stringify(CONFIG_OK))
  useOpencodeDir(dir)

  judgeSays({ tier: "xhigh", type: "audit" })
  const kit = await boot()
  await kit.say("v1", TASK_LOW)
  const ev = event("v1", MODEL(undefined))
  await kit.resolve(ev)

  assert.equal(ev.model.variant, "xhigh", "config declaration reaches the request")
  assert.notEqual(ev.model.variant, "none")
  assert.equal(lastDecision().source, "judge")
  assert.equal(lastDecision().tier, "xhigh")
})

test("变体源③：声明只有 low/high/max，判定 medium -> 上取 high", async () => {
  const dir = fixtureDir()
  writeFileSync(
    join(dir, "opencode.json"),
    JSON.stringify({ provider: { example: { models: { "deepseek-v4-pro": { variants: ["low", "high", "max"] } } } } }),
  )
  useOpencodeDir(dir)

  judgeSays({ tier: "medium", type: "edit" })
  const kit = await boot()
  await kit.say("v2", TASK_LOW)
  const ev = event("v2", MODEL(undefined))
  await kit.resolve(ev)

  assert.equal(ev.model.variant, "high", "medium on [low,high,max] must step up to high")
})

test("变体源③：JSONC 注释与尾逗号仍可解析（字符串里的 // 不算注释）", async () => {
  const dir = fixtureDir()
  writeFileSync(
    join(dir, "opencode.jsonc"),
    `{
  // 主网关（含 // 的字符串不能被当成注释）
  "provider": {
    "example": {
      /* 只声明两档 */ "baseURL": "http://gateway.local//v1",
      "models": {
        "deepseek-v4-pro": {
          "options": { "variants": ["low", "high",], },  // 尾逗号
        },
      },
    },
  },
}`,
  )
  useOpencodeDir(dir)

  judgeSays({ tier: "high", type: "audit" })
  const kit = await boot()
  await kit.say("v3", TASK_LOW)
  const ev = event("v3", MODEL(undefined))
  await kit.resolve(ev)

  assert.equal(ev.model.variant, "high")
  assert.equal(lastDecision().tier, "high")
})

test("变体源④：variants.json 覆盖 opencode.jsonc", async () => {
  const dir = fixtureDir()
  // jsonc alone would answer `high` for a high verdict; the override only knows two rungs, so a
  // high verdict must land on its ceiling `medium`. Different answer = the override really won.
  writeFileSync(join(dir, "opencode.jsonc"), JSON.stringify(CONFIG_OK))
  useOpencodeDir(dir)
  const override = join(dir, "variants.json")
  writeFileSync(override, JSON.stringify({ "example/deepseek-v4-pro": ["low", "medium"] }))
  process.env.ROUTER_KIT_T_VARIANTS_FILE = override

  judgeSays({ tier: "high", type: "audit" })
  const kit = await boot()
  await kit.say("v4", TASK_LOW)
  const ev = event("v4", MODEL(undefined))
  await kit.resolve(ev)

  assert.equal(ev.model.variant, "medium", "override table wins over the discovered config")
  process.env.ROUTER_KIT_T_VARIANTS_FILE = join(scratch, "no-variants-override.json")
})

test("变体源④：provider 级键对任意模型生效", async () => {
  const dir = fixtureDir()
  useOpencodeDir(dir)
  const override = join(dir, "variants.json")
  writeFileSync(override, JSON.stringify({ _note: "provider 级兜底", example: ["low", "medium"] }))
  process.env.ROUTER_KIT_T_VARIANTS_FILE = override

  judgeSays({ tier: "high", type: "audit" })
  const kit = await boot()
  await kit.say("v5", TASK_LOW)
  const ev = event("v5", MODEL(undefined))
  await kit.resolve(ev)

  assert.equal(ev.model.variant, "medium")
  process.env.ROUTER_KIT_T_VARIANTS_FILE = join(scratch, "no-variants-override.json")
})

test("变体源③兜底：provider 级 variants（模型本身没声明）", async () => {
  const dir = fixtureDir()
  writeFileSync(
    join(dir, "opencode.jsonc"),
    JSON.stringify({ provider: { example: { variants: ["low", "medium", "high"] } } }),
  )
  useOpencodeDir(dir)

  judgeSays({ tier: "xhigh", type: "audit" })
  const kit = await boot()
  await kit.say("v6", TASK_LOW)
  const ev = event("v6", MODEL(undefined))
  await kit.resolve(ev)

  assert.equal(ev.model.variant, "high", "provider-wide list caps at its top rung")
})

test("变体源③：variants 写成对象（本机 opencode.jsonc 的真实形状）也能识别", async () => {
  const dir = fixtureDir()
  // provider.<pid>.models.<mid>.variants = { low: { reasoningEffort: "low" }, ... }
  writeFileSync(
    join(dir, "opencode.jsonc"),
    JSON.stringify({
      provider: {
        "example-provider": {
          models: {
            "example-model-variants": {
              variants: {
                low: { reasoningEffort: "low" },
                medium: { reasoningEffort: "medium" },
                high: { reasoningEffort: "high" },
                xhigh: { reasoningEffort: "xhigh" },
                max: { reasoningEffort: "max" },
              },
            },
          },
        },
      },
    }),
  )
  useOpencodeDir(dir)

  judgeSays({ tier: "xhigh", type: "audit" })
  // 判官跟随会话模型：baseURL 从宿主 provider 记录取，所以这条目录必须带上 settings.baseURL。
  const kit = await boot({ providers: [{ id: "example-provider", settings: { baseURL: "http://judge.local/v1" } }] })
  await kit.say("v6b", TASK_LOW)
  const ev = event("v6b", { providerID: "example-provider", id: "example-model-variants", variant: "default" })
  await kit.resolve(ev)

  assert.equal(ev.model.variant, "xhigh", "object keys are the rung names")
})

test("四源全空：请求不被改、不抛错、不调判定", async () => {
  const dir = fixtureDir() // 空目录：没有 opencode.jsonc / opencode.json
  useOpencodeDir(dir)
  process.env.ROUTER_KIT_T_VARIANTS_FILE = join(dir, "absent-variants.json")

  mockJudge(async () => reply({ tier: "high", type: "audit" }))
  const kit = await boot()
  await kit.say("v7", TASK_LOW)
  const ev = event("v7", MODEL(undefined))
  const before = ev.model
  await kit.resolve(ev)

  assert.equal(ev.model, before, "the model object is untouched (same reference)")
  assert.equal(ev.model.variant, "default", "no variant written")
  assert.equal(calls.length, 0, "no judge call when nothing can be applied")
  assert.equal(lastDecision().source, "none")
  process.env.ROUTER_KIT_T_VARIANTS_FILE = join(scratch, "no-variants-override.json")
})

test("损坏的 opencode.jsonc：记 warning 并当作空源，不抛", async () => {
  const dir = fixtureDir()
  writeFileSync(join(dir, "opencode.jsonc"), "{ this is not json ")
  useOpencodeDir(dir)

  mockJudge(async () => reply({ tier: "high", type: "audit" }))
  const kit = await boot()
  await kit.say("v8", TASK_LOW)
  const ev = event("v8", MODEL(undefined))
  await kit.resolve(ev)

  assert.equal(ev.model.variant, "default", "unparsable config == empty source")
  assert.equal(lastDecision().source, "none")
  const rows = readFileSync(process.env.ROUTER_KIT_T_LOG_FILE, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
  assert.ok(
    rows.some((row) => row.level === "warning" && String(row.msg).includes("opencode.jsonc")),
    "the unparsable file is reported once",
  )
})

/* ---------------------------------------------------------------------------------------------
 * Judge key fallback: env var -> OpenCode auth.json
 *
 * The judge settings used here carry their own env var name (TEST_AUTH_KEY), so these cases never
 * disturb the shared `TEST_JUDGE_KEY` the earlier cases rely on. Each case gets its own auth file
 * under %TEMP%\opencode\v2-auth-*, deleted at the end.
 * ------------------------------------------------------------------------------------------- */
const AUTH_DIR = join(tmpdir(), "opencode")
const authFixtures = []

/** Write (or, with no content, leave absent) an auth store fixture and return its path. */
function authFile(name, content) {
  mkdirSync(AUTH_DIR, { recursive: true })
  const path = join(AUTH_DIR, `v2-auth-${name}-${process.pid}.json`)
  if (content !== undefined) writeFileSync(path, content)
  authFixtures.push(path)
  return path
}

/** 这一组要测的正是"会话模型那家 provider 的 key 怎么取"，所以 keyEnv 换成 TEST_AUTH_KEY；
 *  model 留空 = 跟随会话模型（写 "example/deepseek-flash" 会变成固定判官模型，测的就不是这条链）。 */
const AUTH_SETTINGS = { keyEnv: "TEST_AUTH_KEY" }

/** Point the plugin at the provider-named settings plus one auth fixture. */
function useAuthFile(path) {
  useSettings(AUTH_SETTINGS)
  process.env.ROUTER_KIT_AUTH_FILE = path
}

after(() => {
  for (const path of authFixtures) if (existsSync(path)) unlinkSync(path)
  delete process.env.ROUTER_KIT_AUTH_FILE
  delete process.env.TEST_AUTH_KEY
  resetSettings()
})

const authorizationOf = (call) => call?.init?.headers?.Authorization ?? ""

/** Drive one judged turn and hand back the single fetch call it produced. */
async function judgeOnce(sessionID) {
  judgeSays({ tier: "low", type: "chat" })
  const kit = await boot()
  await kit.say(sessionID, TASK_LOW)
  const ev = event(sessionID, MODEL(ALL))
  await kit.resolve(ev)
  assert.equal(calls.length, 1, "the judge was called exactly once")
  return calls[0]
}

/** Drive one judged turn whose judge has no key: no fetch is expected, the turn must still route. */
async function judgeTurnWithoutKey(sessionID) {
  judgeSays({ tier: "low", type: "chat" })
  const kit = await boot()
  await kit.say(sessionID, TASK_LOW)
  const ev = event(sessionID, MODEL(ALL))
  await kit.resolve(ev)
  return ev
}

/** Point the suite back at the default judge config (used by the no-key cases below). */
function restoreDefaultJudgeConfig() {
  delete process.env.ROUTER_KIT_AUTH_FILE
  delete process.env.TEST_AUTH_KEY
  resetSettings()
}

test("key 源①：环境变量优先于 auth.json", async () => {
  const path = authFile("prefer-env", JSON.stringify({ example: { key: "from-auth-file" } }))
  useAuthFile(path)
  process.env.TEST_AUTH_KEY = "from-env"

  const call = await judgeOnce("k1")
  assert.equal(authorizationOf(call), "Bearer from-env", "the env var wins over the store")
  delete process.env.TEST_AUTH_KEY
})

test("key 源②：环境变量未设，auth.json 的 key 字段被采用", async () => {
  delete process.env.TEST_AUTH_KEY
  const path = authFile("key-field", JSON.stringify({ example: { key: "from-key-field" } }))
  useAuthFile(path)

  const call = await judgeOnce("k2")
  assert.equal(authorizationOf(call), "Bearer from-key-field")
})

test("key 源②：auth.json 用 apiKey 字段名也能取到", async () => {
  delete process.env.TEST_AUTH_KEY
  const path = authFile("apikey-field", JSON.stringify({ example: { apiKey: "from-apikey-field" } }))
  useAuthFile(path)

  const call = await judgeOnce("k3")
  assert.equal(authorizationOf(call), "Bearer from-apikey-field")
})

test("key 源②：auth.json 不存在 -> 明确报错（点名 keyEnv/provider/三处来源），不发无 Authorization 的请求", async () => {
  delete process.env.TEST_AUTH_KEY
  useAuthFile(authFile("absent"))

  // 空 key 直接报错：发一个没有 Authorization 的请求会让"没配 key"和"key 错了(401)"同形，
  // 还会白等一个 timeout。要求点名 keyEnv 的变量名、provider、以及三个来源。
  // 日志整进程共享，且 warnOnce 会被别的用例的 __resetForTest 清掉：只数本用例这轮追加的行。
  const logFile = process.env.ROUTER_KIT_T_LOG_FILE
  const before = existsSync(logFile) ? readFileSync(logFile, "utf8").length : 0
  const ev = await judgeTurnWithoutKey("k4")
  assert.equal(calls.length, 0, "no key -> nothing is sent")
  assert.equal(ev.model.variant, "medium", "the turn still routes, on the fallback tier")
  assert.equal(lastDecision().source, "fallback")
  const reported = readFileSync(logFile, "utf8")
    .slice(before)
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter(
      (row) =>
        row.level === "warning" &&
        // 只数"缺陷本体"那条：外层 catch 的「判官跟随会话失败 … -- <错误原文>」会把同一段
        // 「judge key 未配置」原文嵌进自己的消息里，纯 includes 会把它一并数进来（同轮同一次
        // 判官调用，warnOnce 键分别是 judge-key-missing:<modelRef> 与 inherit-judge:<session>）。
        String(row.msg).startsWith("judge key 未配置"),
    )
  assert.equal(reported.length, 1, "one explicit warning")
  const text = String(reported[0].msg)
  assert.ok(text.includes("TEST_AUTH_KEY"), "names the keyEnv env var")
  assert.ok(text.includes("example"), "names the provider")
  assert.ok(text.includes("auth.json") && text.includes("opencode.jsonc"), "names the three sources")
  restoreDefaultJudgeConfig()
})

test("key 源②：auth.json 是坏 JSON -> 记 warning、不发请求、不泄漏内容", async () => {
  delete process.env.TEST_AUTH_KEY
  const canary = "sk-LEAKCANARY-123"
  const path = authFile("broken", `{ "example": { "key": "${canary}" `)
  useAuthFile(path)

  await judgeTurnWithoutKey("k5")
  assert.equal(calls.length, 0, "a broken store yields no key, so no request is sent")

  const logged = readFileSync(process.env.ROUTER_KIT_T_LOG_FILE, "utf8")
  const rows = logged.split("\n").filter(Boolean).map((line) => JSON.parse(line))
  assert.ok(
    rows.some((row) => row.level === "warning" && String(row.msg).includes("v2-auth-broken")),
    "the unreadable store is reported once",
  )
  assert.equal(logged.includes(canary), false, "the store's content never reaches the log")
  const state = readFileSync(process.env.ROUTER_KIT_T_STATE_FILE, "utf8")
  assert.equal(state.includes(canary), false, "and never reaches the state file")
  restoreDefaultJudgeConfig()
})

test("请求体 model 去 provider 前缀，Authorization 用该 provider 的 key", async () => {
  delete process.env.TEST_AUTH_KEY
  const path = authFile("bare-id", JSON.stringify({ example: { key: "test-provider-key" } }))
  useAuthFile(path)

  const call = await judgeOnce("k-bare")
  // 判官跟随会话模型（cfg.model 空）：请求体里的 model 是会话模型的裸 id，带前缀会被网关拒。
  assert.equal(call.body.model, "deepseek-v4-pro", 'session model example/deepseek-v4-pro -> body model is the bare id')
  assert.doesNotMatch(String(call.body.model), /\//, "body model carries no provider prefix")
  assert.equal(authorizationOf(call), "Bearer test-provider-key", "the provider segment is still used to find the key")
})

/* ---------------------------------------------------------------------------------------------
 * Agent model roles (storage 的 models.v1)
 *
 * One role map, one fake registry. Each case seeds the role map with `useRoles(...)` and the next
 * boot() hands it to setup through models.v1 -- the only place a role's model can come from now.
 * ------------------------------------------------------------------------------------------- */
let currentRoles = null
/** 下一个 boot() 看到角色表（models.v1 的 roles）；null = storage 里没有这个键。 */
function useRoles(roles) {
  currentRoles = roles && typeof roles === "object" ? roles : null
}

after(() => {
  useRoles(null)
  delete process.env.ROUTER_KIT_T_AGENT_MODELS
})

/** A fake agent registry. `update` hands back the stored entry itself, so a write is visible. */
function fakeRegistry(ids) {
  const docs = new Map(ids.map((id) => [id, { id, name: id, model: undefined }]))
  const registry = {
    transformCalls: 0,
    updates: [],
    docs,
    transform: async (fn) => {
      registry.transformCalls += 1
      fn({
        list: () => [...docs.values()],
        update: (id, change) => {
          const doc = docs.get(id)
          if (!doc) throw new Error(`unknown agent ${id}`)
          registry.updates.push(id)
          change(doc)
        },
      })
    },
  }
  return registry
}

const catalogModel = (modelID, providerID = "example") => ({ providerID, modelID })
const AVAILABLE = [catalogModel("deepseek-v4-pro"), catalogModel("deepseek-flash")]

function logRows() {
  return readFileSync(process.env.ROUTER_KIT_T_LOG_FILE, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
}

/** Warning rows that name `needle` -- how "exactly one warning" is measured. */
function warningsMentioning(needle) {
  return logRows().filter((row) => row.level === "warning" && String(row.msg).includes(needle))
}

test("agent 模型①：roles.router 指向可用模型 -> draft.model 写回该模型", async () => {
  useRoles({ router: "example/deepseek-v4-pro" })
  const registry = fakeRegistry(["build", "router", "rt-deep"])
  const kit = await boot({ agent: registry, models: AVAILABLE })

  assert.deepEqual(
    registry.docs.get("router").model,
    { providerID: "example", id: "deepseek-v4-pro" },
    "router is bound to the configured model",
  )
  assert.equal(registry.docs.get("rt-deep").model, undefined, "a role with no entry is untouched")
  assert.equal(registry.transformCalls, 1, "setup binds once")

  // Binding must not disturb the routing decision on the same instance.
  judgeSays({ tier: "low", type: "chat" })
  await kit.say("m1", TASK_LOW)
  await kit.flush()
  assert.equal(registry.transformCalls, 2, "the first prompt gets the second attempt and only one")
  const ev = event("m1", MODEL(ALL))
  await kit.resolve(ev)
  assert.equal(ev.model.variant, "low", "the resolve hook still routes normally")
  assert.equal(lastDecision().source, "judge")
  await kit.say("m1", TASK_LOW)
  await kit.flush()
  assert.equal(registry.transformCalls, 2, "later turns do not re-attempt")
})

test("agent 模型②：roles['rt-deep'] = \"\" -> 该 agent 不被改，其它角色照常绑", async () => {
  useRoles({ router: "example/deepseek-v4-pro", "rt-deep": "" })
  const registry = fakeRegistry(["router", "rt-deep"])
  await boot({ agent: registry, models: AVAILABLE })

  assert.equal(registry.docs.get("rt-deep").model, undefined, "empty value = inherit, not a write")
  assert.ok(!registry.updates.includes("rt-deep"), "update is never called for that role")
  assert.deepEqual(registry.docs.get("router").model, { providerID: "example", id: "deepseek-v4-pro" })
})

test("agent 模型③：roles['rt-visual'] 指向不存在的模型 -> 不改并通知当前会话", async () => {
  useRoles({ "rt-visual": "example/not-exist" })
  const registry = fakeRegistry(["rt-visual"])
  const kit = await boot({ agent: registry, models: AVAILABLE })
  await kit.say("missing-model-session", "请检查角色主模型")
  await kit.flush()

  assert.equal(registry.docs.get("rt-visual").model, undefined, "an unresolvable model is never written")
  assert.deepEqual(registry.updates, [], "no update is issued for a role whose model does not resolve")
  const notices = kit.syntheticCalls.filter(row => row.sessionID === "missing-model-session")
  assert.equal(notices.length, 1, "the unavailable primary is reported exactly once")
  assert.match(notices[0].text, /rt-visual.*example\/not-exist.*运行时清单/)
})

test("agent 模型④：storage 里没有 models.v1 -> 一切照常，不告警、不写 agent", async () => {
  useRoles(null) // 空表 = 每个角色跟随会话模型，不是错误
  const registry = fakeRegistry(["router"])
  judgeSays({ tier: "low", type: "chat" })

  // Two boots and a prompt: setup attempt + first-prompt attempt, both see the same empty map.
  const first = await boot({ agent: registry, models: AVAILABLE })
  await first.say("m4", TASK_LOW)
  await first.flush()
  const second = await boot({ agent: registry, models: AVAILABLE })
  await second.say("m4b", TASK_LOW)
  await second.flush()

  assert.equal(registry.transformCalls, 0, "no registry write without a role map")
  assert.equal(registry.docs.get("router").model, undefined)
  assert.ok(
    logRows().some((row) => String(row.msg).includes("no role to bind in storage:models.v1")),
    "the empty map is reported as a log line, not a warning",
  )
  assert.equal(warningsMentioning("models.v1").length, 0, "an empty role map is not a defect")

  const ev = event("m4", MODEL(ALL))
  await second.resolve(ev)
  assert.equal(ev.model.variant, "low", "routing is unaffected by the empty role map")
})

test("agent 模型⑤：ROUTER_KIT_T_AGENT_MODELS=0 -> 不读角色表、不调 transform", async () => {
  freshDiagnostics() // 日志整进程共享，只数本条产生的告警
  useRoles({ router: "example/deepseek-v4-pro" })
  process.env.ROUTER_KIT_T_AGENT_MODELS = "0"
  const registry = fakeRegistry(["router"])
  try {
    const kit = await boot({ agent: registry, models: AVAILABLE })
    await kit.say("m5", TASK_LOW)
    await kit.flush()

    assert.equal(registry.transformCalls, 0, "the registry is never touched")
    assert.equal(registry.docs.get("router").model, undefined, "no model written")
    assert.ok(
      logRows().some((row) => String(row.msg).includes("role map not read")),
      "the role map is not even read -- a read would have bound or warned about it",
    )
    assert.equal(warningsMentioning("example/deepseek-v4-pro").length, 0, "and nothing is reported about it")
  } finally {
    delete process.env.ROUTER_KIT_T_AGENT_MODELS
  }
})

test("agent 模型⑥：roles 里出现 build（非本套 agent）-> 不被改", async () => {
  useRoles({ build: "example/deepseek-v4-pro" })
  const registry = fakeRegistry(["router", "build"])
  await boot({ agent: registry, models: AVAILABLE })

  assert.equal(registry.docs.get("build").model, undefined, "a user-owned agent is never rewritten")
  assert.equal(registry.docs.get("router").model, undefined, "and nothing else is invented")
  assert.equal(registry.updates.length, 0, "no update was issued at all")
})

test("agent 模型⑦：models.v1 的 roles 不是对象 -> 当空表、不抛、每个角色跟随会话模型", async () => {
  // storage 存的是结构化值，没有"坏 JSON"这种形态了；形状不对（不是对象）仍要安全退化成空表。
  const store = storageMock({ settings: judgeSettings, roles: null })
  store.map.set("models.v1", { schemaVersion: 1, roles: "not-an-object" })
  const registry = fakeRegistry(["router"])
  judgeSays({ tier: "low", type: "chat" })

  const kit = await boot({ agent: registry, models: AVAILABLE, storage: store })
  await kit.say("m7", TASK_LOW)
  await kit.flush()

  assert.equal(registry.docs.get("router").model, undefined, "a malformed role map binds nothing")
  assert.ok(
    logRows().some((row) => String(row.msg).includes("[roles] source=default")),
    "an unusable value falls back to the empty map, without throwing",
  )
  const ev = event("m7", MODEL(ALL))
  await kit.resolve(ev)
  assert.equal(ev.model.variant, "low", "routing still works")
})

test("agent 模型⑧：transform 抛错 -> 不崩、记 warning、prompt/resolve 照常", async () => {
  useRoles({ router: "example/deepseek-v4-pro" })
  const registry = {
    transformCalls: 0,
    transform: async () => {
      registry.transformCalls += 1
      throw new Error("registry is read-only right now")
    },
  }
  judgeSays({ tier: "low", type: "chat" })

  const kit = await boot({ agent: registry, models: AVAILABLE })
  await kit.say("m8", TASK_LOW)
  await kit.flush()

  assert.equal(registry.transformCalls >= 1, true, "the binding was attempted")
  assert.equal(warningsMentioning("registry is read-only").length, 1, "one warning, no throw")
  const ev = event("m8", MODEL(ALL))
  await kit.resolve(ev)
  assert.equal(ev.model.variant, "low", "routing survived the failed binding")
})

test("agent 模型⑨：空运行时目录不能凭配置声明绑定", async () => {
  const dir = fixtureDir()
  writeFileSync(join(dir, "opencode.jsonc"), JSON.stringify(CONFIG_OK))
  useOpencodeDir(dir)
  useRoles({ router: "example/deepseek-v4-pro" })

  const registry = fakeRegistry(["router"])
  await boot({ agent: registry, models: [] }) // empty runtime catalog on purpose

  assert.equal(registry.docs.get("router").model, undefined, "config alone is not runtime availability")
  process.env.ROUTER_KIT_OPENCODE_DIR = join(scratch, "no-opencode-config")
})

/* ---------------------------------------------------------------------------------------------
 * mode=inherit -- the judge hops on the current session's model
 *
 * The inherit settings deliberately leave model/baseUrl empty: under mode=inherit both are derived
 * per turn (session label + that provider's options.baseURL), and the judge's own request is
 * pinned to the session model's lowest declared rung.
 * ------------------------------------------------------------------------------------------- */
const INHERIT_OC = {
  provider: {
    example: {
      options: { baseURL: "https://session-gw.local/v1" },
      models: { "deepseek-v4-pro": { variants: ["low", "medium", "high", "xhigh", "max"] } },
    },
  },
}

after(() => {
  resetSettings()
  process.env.ROUTER_KIT_OPENCODE_DIR = join(scratch, "no-opencode-config")
  process.env.ROUTER_KIT_T_VARIANTS_FILE = join(scratch, "no-variants-override.json")
})

function useInherit(dir, oc = INHERIT_OC) {
  useSettings({ baseUrl: "" })
  writeFileSync(join(dir, "opencode.jsonc"), JSON.stringify(oc))
  useOpencodeDir(dir)
}

test("mode=inherit：判官用会话 label，baseUrl 取自该 provider，最低档 pin", async () => {
  const dir = fixtureDir()
  useInherit(dir)

  judgeSays({ tier: "low", type: "chat" })
  const kit = await boot()
  await kit.say("i1", TASK_LOW)
  const ev = event("i1", MODEL(ALL))
  await kit.resolve(ev)

  assert.equal(calls.length, 1, "inherit still calls the judge once")
  assert.equal(calls[0].url, "https://session-gw.local/v1/chat/completions", "baseUrl derived from the session provider's options.baseURL")
  assert.equal(calls[0].body.model, "deepseek-v4-pro", "judge model is the session label, sent as the bare id")
  assert.equal(calls[0].body.variant, "low", "judge hop pinned to the session model's lowest declared rung")
  assert.equal(calls[0].body.max_tokens, 256, "the configured cap (default 256) is untouched")
  assert.equal(calls[0].body.thinking?.type, "disabled", "thinking stays off")
  assert.equal(calls[0].body.messages[1].content, TASK_LOW, "the judged text is unchanged")
  assert.equal(ev.model.variant, "low", "the verdict still routes the session request")
  assert.equal(lastDecision().source, "judge")
})

test("mode=inherit：会话模型只声明 medium/high/max -> 判官钉在 medium", async () => {
  const dir = fixtureDir()
  useInherit(dir)

  judgeSays({ tier: "low", type: "chat" })
  const kit = await boot()
  await kit.say("i2", TASK_LOW)
  const ev = event("i2", MODEL(["medium", "high", "max"]))
  await kit.resolve(ev)

  assert.equal(calls[0].body.variant, "medium", "lowest declared rung wins, not the verdict")
  assert.equal(ev.model.variant, "medium", "a low verdict on [medium,high,max] clamps up as before")
})

test("mode=inherit：会话模型不可达 -> fallback 且 warnOnce 真落盘", async () => {
  const dir = fixtureDir()
  useInherit(dir)

  judgeTimesOut()
  const kit = await boot()
  await kit.say("i3", TASK_LOW)
  const ev = event("i3", MODEL(ALL))
  await kit.resolve(ev)

  assert.equal(ev.model.variant, "medium", "no previous tier -> medium fallback")
  assert.equal(lastDecision().source, "fallback")
  const rows = logRows()
  assert.ok(
    rows.some(
      (row) =>
        row.level === "warning" &&
        String(row.msg).includes("判官跟随会话失败") &&
        String(row.msg).includes("本轮沿用上一档"),
    ),
    "the inherit failure is written to disk (warnOnce), not swallowed",
  )
  // 超时没有 gateway body（detail 为空）：以前 noteJudgeFailure 直接 return，auto 模式下这次失败
  // 一点痕迹都没有。现在回落用 error.message，必须有这一行。
  assert.ok(
    rows.some(
      (row) =>
        row.level === "warning" &&
        String(row.msg).includes("判官 HTTP ?") &&
        String(row.msg).includes("aborted"),
    ),
    "a timeout with no gateway detail still leaves a judge-HTTP line",
  )
})

test("判官 baseURL：宿主目录与 opencode.jsonc 都没给 -> 不调 fetch，直接失败告警", async () => {
  // 宿主 provider 运行时缓存是整进程的：上一个用例 warm 出来的 baseURL 会漏进来，这里必须先复位。
  __resetForTest()
  const dir = fixtureDir()
  useSettings({ baseUrl: "" })
  // A provider block with models but no options.baseURL at all.
  writeFileSync(
    join(dir, "opencode.jsonc"),
    JSON.stringify({ provider: { example: { models: { "deepseek-v4-pro": { variants: ALL } } } } }),
  )
  useOpencodeDir(dir)

  judgeSays({ tier: "high", type: "audit" })
  // providers: [] = 宿主对这家 provider 一无所知：baseURL 只能从 opencode.jsonc 取了，而它也没有。
  const kit = await boot({ providers: [] })
  await kit.say("i4", TASK_LOW)
  const ev = event("i4", MODEL(ALL))
  await kit.resolve(ev)

  assert.equal(calls.length, 0, "no request is sent when the baseURL cannot be derived")
  assert.equal(ev.model.variant, "medium", "fallback applies")
  assert.ok(
    logRows().some(
      (row) => row.level === "warning" && String(row.msg).includes("judge inherit") && String(row.msg).includes("baseURL"),
    ),
    "the missing baseURL is reported, not swallowed",
  )
})

/* ---------------------------------------------------------------------------------------------
 * 判官模型：设置页那一行（cfg.model）是固定 pin，为空才跟随会话模型
 *
 * 旧实现 `const targetRef = inherit ? inherit.label : cfg.model` 把跟随放在前面，于是 cfg.model
 * 永远不生效——设置页选了哪个模型，判官都还是跟会话走（除非父链断掉）。这三条把语义钉住：
 * 有值 -> 固定（source=fixed）；空 -> 跟随（source=inherit）；指向不存在的 provider -> 不崩，落回
 * 上一档并留一行日志。
 * ------------------------------------------------------------------------------------------- */
/** 固定判官模型：cfg.model 有值 = 不跟随会话模型（baseUrl 留给 provider 块）。 */
const useFixedConfig = (model, baseUrl = "") => useSettings({ model, baseUrl })
/** 共享夹具还原：这些环境变量是每个用例自己切的，收尾必须还回默认值。 */
const restoreSharedConfig = () => {
  resetSettings()
  process.env.ROUTER_KIT_OPENCODE_DIR = join(scratch, "no-opencode-config")
}

test("判官模型①：cfg.model 有值 -> 判官固定用它，不跟随会话模型（source=fixed）", async () => {
  const dir = fixtureDir()
  writeFileSync(
    join(dir, "opencode.jsonc"),
    JSON.stringify({
      provider: {
        // 固定判官那家：baseURL 与档位声明都与会话模型不同，用来区分"用的是谁"
        judgeprov: {
          options: { baseURL: "https://fixed-gw.local/v1" },
          models: { "flash-judge": { variants: ["medium", "high"] } },
        },
        example: {
          options: { baseURL: "https://session-gw.local/v1" },
          models: { "deepseek-v4-pro": { variants: ALL } },
        },
      },
    }),
  )
  useOpencodeDir(dir)
  useFixedConfig("judgeprov/flash-judge")
  try {
    judgeSays({ tier: "low", type: "chat" })
    const kit = await boot({
      providers: [{ id: "example", settings: { baseURL: "https://session-gw.local/v1" } }],
    })
    await kit.say("fx1", TASK_LOW)
    const ev = event("fx1", MODEL(ALL))
    await kit.resolve(ev)

    assert.equal(calls.length, 1, "固定模型照常发一次judge请求")
    assert.equal(calls[0].body.model, "flash-judge", "判官用的是设置页选的模型，不是会话模型")
    assert.equal(calls[0].url, "https://fixed-gw.local/v1/chat/completions", "baseUrl 取自固定模型那家 provider")
    assert.equal(calls[0].body.variant, "medium", "variant 用固定模型自己声明的最低档（会话模型的最低档是 low）")
    assert.equal(ev.model.variant, "low", "路由照旧按判官结果钳到本会话模型的声明")
    assert.ok(
      logRows().some(
        (row) =>
          String(row.msg).includes("judge path=") &&
          String(row.msg).includes("target=judgeprov/flash-judge") &&
          String(row.msg).includes("source=fixed"),
      ),
      "judge path 行要说明这轮用的是固定模型",
    )
  } finally {
    restoreSharedConfig()
  }
})

test("判官模型②：cfg.model 为空 -> 跟随会话模型（source=inherit）", async () => {
  const dir = fixtureDir()
  useInherit(dir)
  try {
    judgeSays({ tier: "low", type: "chat" })
    const kit = await boot()
    await kit.say("fx2", TASK_LOW)
    const ev = event("fx2", MODEL(ALL))
    await kit.resolve(ev)

    assert.equal(calls.length, 1)
    assert.equal(calls[0].body.model, "deepseek-v4-pro", "空 -> 跟随会话模型的裸 id")
    assert.equal(calls[0].body.variant, "low", "钉会话模型的最低声明档")
    assert.ok(
      logRows().some(
        (row) =>
          String(row.msg).includes("judge path=") &&
          String(row.msg).includes("target=example/deepseek-v4-pro") &&
          String(row.msg).includes("source=inherit"),
      ),
      "judge path 行要说明这轮跟随的是会话模型",
    )
  } finally {
    restoreSharedConfig()
  }
})

test("判官模型③：cfg.model 指向不存在的 provider -> 不崩，落回上一档并留日志（source=fixed）", async () => {
  const dir = fixtureDir()
  // 只有会话模型那家 provider：ghost 在 jsonc 与宿主目录里都不存在，也没有 cfg.baseUrl 可兜底。
  writeFileSync(
    join(dir, "opencode.jsonc"),
    JSON.stringify({
      provider: { example: { options: { baseURL: "https://session-gw.local/v1" }, models: { "deepseek-v4-pro": { variants: ALL } } } },
    }),
  )
  useOpencodeDir(dir)
  useFixedConfig("ghost/flash-judge")
  try {
    judgeSays({ tier: "low", type: "chat" })
    const kit = await boot({ providers: [] })
    await kit.say("fx3", TASK_LOW)
    const ev = event("fx3", MODEL(ALL))
    // 关键：配置写错一个 provider 名不该把整轮 resolve 打穿。
    await assert.doesNotReject(() => kit.resolve(ev))

    assert.equal(calls.length, 0, "取不到 baseURL 就不发请求")
    assert.equal(ev.model.variant, "medium", "没有上一档就落到 medium")
    assert.equal(lastDecision().source, "fallback", "按失败兜底，不是静默改判")
    const rows = logRows()
    assert.ok(
      rows.some(
        (row) =>
          String(row.msg).includes("judge path=") &&
          String(row.msg).includes("target=ghost/flash-judge") &&
          String(row.msg).includes("source=fixed"),
      ),
      "日志里要能看出这轮用的是固定模型、且没找到它的 baseURL",
    )
    assert.ok(
      rows.some(
        (row) => row.level === "warning" && String(row.msg).includes("判官跟随会话失败"),
      ),
      "失败原因落盘（judge is not configured）",
    )
  } finally {
    restoreSharedConfig()
  }
})

/* ---------------------------------------------------------------------------------------------
 * mode=inherit + `rt-*` 子会话：判官跟随 router 主会话的模型
 *
 * The human picks the model on the router (primary) session; a `rt-*` child runs on the provider
 * default. Judging the child with its own model was the bug: the verdict came from a model nobody
 * chose. `resolveJudgeOwner` walks up to the router root and the judge hops on THAT model, while the
 * child's own variant is still clamped against the child's declared rungs.
 * ------------------------------------------------------------------------------------------- */
const PARENT_OC = {
  provider: {
    example: {
      options: { baseURL: "https://session-gw.local/v1" },
      models: { "deepseek-v4-pro": { variants: ALL } },
    },
    "example-parent": {
      options: { baseURL: "https://parent-gw.local/v1" },
      models: { "deepseek-v4-flash": { variants: ["low", "medium", "high"] } },
    },
  },
}

/** One router root + one `rt-*` child, the shape the host actually hands out. */
const ROUTER_ROOT = {
  id: "inh-root-1",
  agent: "router",
  model: { providerID: "example-parent", id: "deepseek-v4-flash" },
}
const ROUTER_CHILD = { id: "inh-child-1", parentID: "inh-root-1", agent: "rt-deep" }

function inheritFixture(name) {
  const dir = fixtureDir()
  useInherit(dir, PARENT_OC)
  return dir
}

test("inherit+child①：root 会话（无 parentID）判官仍用自身模型", async () => {
  inheritFixture("root-self")

  judgeSays({ tier: "low", type: "chat" })
  const kit = await boot({ sessions: [ROUTER_ROOT, ROUTER_CHILD] })
  await kit.say(ROUTER_ROOT.id, TASK_LOW)
  const ev = event(ROUTER_ROOT.id, MODEL(ALL))
  await kit.resolve(ev)

  assert.equal(calls.length, 1, "a root session still calls the judge once")
  assert.equal(calls[0].url, "https://session-gw.local/v1/chat/completions", "root judges on its own provider")
  assert.equal(calls[0].body.model, "deepseek-v4-pro", "root judges on its own model")
  assert.equal(lastDecision().judge_source, "self", "root is explicitly judge_source=self")
})

test("inherit+child②：子会话判官用 router 主会话模型，child 的 variant 仍按自身 clamp", async () => {
  inheritFixture("child-parent")

  judgeSays({ tier: "xhigh", type: "audit" })
  const kit = await boot({ sessions: [ROUTER_ROOT, ROUTER_CHILD] })
  await kit.say(ROUTER_CHILD.id, TASK_LOW)
  const ev = event(ROUTER_CHILD.id, MODEL(ALL))
  await kit.resolve(ev)

  assert.equal(calls.length, 1, "the child still calls the judge once")
  assert.equal(calls[0].url, "https://parent-gw.local/v1/chat/completions", "judge goes through the router model's provider")
  assert.equal(calls[0].body.model, "deepseek-v4-flash", "judge model IS the router session model, not the child's")
  assert.equal(calls[0].body.variant, "low", "the judge's own hop is pinned to the router model's lowest declared rung")
  assert.equal(ev.model.variant, "xhigh", "the child request is still clamped against the CHILD's declared rungs")
  assert.equal(lastDecision().judge_source, "parent", "the decision row records where the judge model came from")
  assert.ok(
    logRows().some((row) => String(row.msg).includes("judge_source=parent") && String(row.msg).includes("example-parent/deepseek-v4-flash")),
    "the log names the judge model label (no key)",
  )
})

test("inherit+child③：router 会话没有已选模型 -> 不发判官请求，沿用上一档/medium 并告警", async () => {
  inheritFixture("child-nomodel")
  const bareRoot = { id: "inh-root-2", agent: "router" }
  const child = { id: "inh-child-2", parentID: "inh-root-2", agent: "rt-deep" }

  judgeSays({ tier: "low", type: "chat" })
  const kit = await boot({ sessions: [bareRoot, child] })
  await kit.say(child.id, TASK_LOW)
  const ev = event(child.id, MODEL(ALL))
  await kit.resolve(ev)

  assert.equal(calls.length, 0, "no judge request is sent when the owner model is unknown")
  assert.equal(ev.model.variant, "medium", "no previous rung -> medium")
  assert.equal(lastDecision().judge_source, "parent-unavailable")
  assert.ok(
    logRows().some((row) => row.level === "warning" && String(row.msg).includes("判官跟随 router 主会话失败")),
    "the fallback is reported once, not swallowed",
  )
})

test("inherit+child④：父会话不是 router 但有已选模型 -> 仍用它的模型判定（不再 parent-unavailable）", async () => {
  inheritFixture("child-notrouter")
  const otherRoot = { id: "inh-root-3", agent: "build", model: { providerID: "example-parent", id: "deepseek-v4-flash" } }
  const child = { id: "inh-child-3", parentID: "inh-root-3", agent: "rt-deep" }

  judgeSays({ tier: "low", type: "chat" })
  const kit = await boot({ sessions: [otherRoot, child] })
  await kit.say(child.id, TASK_LOW)
  const ev = event(child.id, MODEL(ALL))
  await kit.resolve(ev)

  // 用户的主会话不一定是 router：根上那份 model 才是人选的那一个，判官跟着它走。
  assert.equal(calls.length, 1, "根有 model -> 判官照常调用，不再因为 agent 不是 router 就跳过")
  assert.equal(calls[0].url, "https://parent-gw.local/v1/chat/completions")
  assert.equal(calls[0].body.model, "deepseek-v4-flash", "判官用的是根会话模型")
  assert.equal(lastDecision().judge_source, "parent", "来源记 parent")
})

test("inherit+child④b：根既没有已选模型、也不是 router -> 仍 parent-unavailable，且日志带 why=", async () => {
  inheritFixture("child-nomodel-nonrouter")
  const bareRoot = { id: "inh-root-5", agent: "build" }
  const child = { id: "inh-child-5", parentID: "inh-root-5", agent: "rt-deep" }
  const logDir = join(scratch, "judge-why-nonrouter")
  const prevDir = process.env.ROUTER_KIT_T_JUDGE_LOG_DIR
  rmSync(logDir, { recursive: true, force: true })
  process.env.ROUTER_KIT_T_JUDGE_LOG_DIR = logDir
  try {
    judgeSays({ tier: "low", type: "chat" })
    const kit = await boot({ sessions: [bareRoot, child] })
    await kit.say(child.id, TASK_LOW)
    const ev = event(child.id, MODEL(ALL))
    await kit.resolve(ev)

    assert.equal(calls.length, 0, "真拿不到判官目标时不发请求")
    assert.equal(ev.model.variant, "medium", "沿用上一档/medium")
    assert.equal(lastDecision().judge_source, "parent-unavailable")
    assert.ok(
      logRows().some((row) => row.level === "warning" && String(row.msg).includes("判官跟随 router 主会话失败")),
      "跳过原因照旧告警一次",
    )
    const judgeLines = readFileSync(join(logDir, `judge-${judgeStamp()}.log`), "utf8").trim().split(/\r?\n/)
    const last = judgeLines[judgeLines.length - 1]
    const { head, corpus } = splitJudgeLine(last)
    assert.match(head, /\bfail why=parent-unavailable\b/, `跳过的这一轮也要落一行、写清原因，实际：${last}`)
    assert.match(head, /\bms=\d+$/, `ms 仍在行首段（后面还有语料 JSON），实际：${last}`)
    assert.ok(corpus && typeof corpus === "object", `尾部语料 JSON 可解析，实际：${last}`)
    for (const key of ["session", "text", "reply"]) assert.ok(key in corpus, `语料含 ${key}，实际：${last}`)
  } finally {
    if (prevDir === undefined) delete process.env.ROUTER_KIT_T_JUDGE_LOG_DIR
    else process.env.ROUTER_KIT_T_JUDGE_LOG_DIR = prevDir
    rmSync(logDir, { recursive: true, force: true })
  }
})

test("inherit+child⑤：上溯两层（grandchild -> child -> router）仍用 router 模型", async () => {
  inheritFixture("child-hops")
  const grandchild = { id: "inh-gc-1", parentID: "inh-child-4", agent: "rt-verify" }
  const mid = { id: "inh-child-4", parentID: "inh-root-4", agent: "rt-deep" }
  const root = { id: "inh-root-4", agent: "router", model: { providerID: "example-parent", id: "deepseek-v4-flash" } }

  judgeSays({ tier: "medium", type: "chat" })
  const kit = await boot({ sessions: [root, mid, grandchild] })
  await kit.say(grandchild.id, TASK_LOW)
  const ev = event(grandchild.id, MODEL(ALL))
  await kit.resolve(ev)

  assert.equal(calls.length, 1)
  assert.equal(calls[0].body.model, "deepseek-v4-flash", "two hops up still lands on the router model")
  assert.equal(calls[0].url, "https://parent-gw.local/v1/chat/completions")
  assert.equal(lastDecision().judge_source, "parent")
})

/* ---------------------------------------------------------------------------------------------
 * 判官目标的日志字段：decision JSON 的 `judge` 与 `judge_source` 必须说清"这一轮实际打的是谁"
 *
 * 固定判官（cfg.model 有值）生效时，旧实现仍把 judge_source 写 self/parent、judge 写会话模型，
 * 于是 logs 与真正发出的请求对不上（实测 judge path= ... target=deepseek-direct/deepseek-flash
 * source=fixed 而决策行写 parent）。这三条钉住：fixed 优先、fixed 不看父链、跟随模式仍按父/自身。
 * ------------------------------------------------------------------------------------------- */
const FIXED_JUDGE_OC = {
  provider: {
    "deepseek-direct": {
      options: { baseURL: "https://direct-gw.local/v1" },
      models: { "deepseek-flash": { variants: ["low", "medium", "high"] } },
    },
    example: {
      options: { baseURL: "https://session-gw.local/v1" },
      models: { "deepseek-v4-pro": { variants: ALL } },
    },
  },
}

test("判官目标①：cfg.model 固定 -> 决策行 judge_source=fixed 且 judge=固定模型", async () => {
  const dir = fixtureDir()
  writeFileSync(join(dir, "opencode.jsonc"), JSON.stringify(FIXED_JUDGE_OC))
  useOpencodeDir(dir)
  useFixedConfig("deepseek-direct/deepseek-flash")
  try {
    judgeSays({ tier: "low", type: "chat" })
    const kit = await boot({
      providers: [
        { id: "deepseek-direct", settings: { baseURL: "https://direct-gw.local/v1" } },
        { id: "example", settings: { baseURL: "https://session-gw.local/v1" } },
      ],
    })
    await kit.say("jt1", TASK_LOW)
    const ev = event("jt1", MODEL(ALL))
    await kit.resolve(ev)

    assert.equal(calls.length, 1, "固定判官照常发一次请求")
    assert.equal(calls[0].body.model, "deepseek-flash", "实际打的模型是固定那一个")
    const row = lastDecision()
    assert.equal(row.judge_source, "fixed", "决策行要把固定判官标成 fixed，而不是 self")
    assert.equal(row.judge, "deepseek-direct/deepseek-flash", "决策行要写实际目标模型")
  } finally {
    restoreSharedConfig()
  }
})

test("判官目标②：固定模式不解析父链 -> 父会话缺失也不 fallback，judge_source 仍是 fixed", async () => {
  const dir = fixtureDir()
  writeFileSync(join(dir, "opencode.jsonc"), JSON.stringify(FIXED_JUDGE_OC))
  useOpencodeDir(dir)
  useFixedConfig("deepseek-direct/deepseek-flash")
  try {
    // 父会话根本不在会话表里：跟随模式下这是 parent-missing，固定判官则不该受它影响。
    const orphan = { id: "jt-child-1", parentID: "jt-ghost-parent", agent: "rt-deep" }
    judgeSays({ tier: "low", type: "chat" })
    const kit = await boot({
      sessions: [orphan],
      providers: [
        { id: "deepseek-direct", settings: { baseURL: "https://direct-gw.local/v1" } },
        { id: "example", settings: { baseURL: "https://session-gw.local/v1" } },
      ],
    })
    await kit.say(orphan.id, TASK_LOW)
    const ev = event(orphan.id, MODEL(ALL))
    await kit.resolve(ev)

    assert.equal(calls.length, 1, "父链断了也不该跳过判官")
    assert.equal(calls[0].url, "https://direct-gw.local/v1/chat/completions")
    assert.equal(calls[0].body.model, "deepseek-flash")
    const row = lastDecision()
    assert.equal(row.source, "judge", "没被失败兜底打回 fallback")
    assert.equal(row.judge_source, "fixed", "固定判官与父链无关")
    assert.equal(row.judge, "deepseek-direct/deepseek-flash")
  } finally {
    restoreSharedConfig()
  }
})

test("判官目标③：跟随模式 -> judge 等于父会话模型（无父时是本会话模型）", async () => {
  inheritFixture("judge-target-follow-child")
  judgeSays({ tier: "low", type: "chat" })
  const kit = await boot({ sessions: [ROUTER_ROOT, ROUTER_CHILD] })
  await kit.say(ROUTER_CHILD.id, TASK_LOW)
  const childEv = event(ROUTER_CHILD.id, MODEL(ALL))
  await kit.resolve(childEv)

  const childRow = lastDecision()
  assert.equal(childRow.judge_source, "parent", "子会话跟随父会话")
  assert.equal(childRow.judge, "example-parent/deepseek-v4-flash", "judge 写的是父会话模型")
  assert.equal(calls[0].body.model, "deepseek-v4-flash", "与实际请求一致")

  inheritFixture("judge-target-follow-root")
  calls.length = 0
  judgeSays({ tier: "low", type: "chat" })
  const kit2 = await boot({ sessions: [ROUTER_ROOT] })
  await kit2.say(ROUTER_ROOT.id, TASK_LOW)
  await kit2.resolve(event(ROUTER_ROOT.id, MODEL(ALL)))

  const rootRow = lastDecision()
  assert.equal(rootRow.judge_source, "self", "根会话没有父，判官用自己")
  assert.equal(rootRow.judge, "example/deepseek-v4-pro", "judge 写本会话模型")
})

/* ---------------------------------------------------------------------------------------------
 * judge 的 temperature 能力感知
 *
 * When a model disables temperature, the gateway may return
 * `400 Unsupported parameter: 'temperature' is not supported with this model`, while opencode.jsonc
 * already declares `"temperature": false` for it. The judge must read that flag and omit the key;
 * for a model nobody declared, one 400 naming the parameter is answered by re-sending without it.
 * ------------------------------------------------------------------------------------------- */
const exampleModel = (variants) => ({ providerID: "example-provider", id: "example-model", variants, variant: "default" })

/** An opencode.jsonc whose example-provider/example-model block declares (or omits) `temperature`. */
function inheritGptDir(temperature) {
  const dir = fixtureDir()
  const model = { name: "example-model", variants: ALL }
  if (temperature !== undefined) model.temperature = temperature
  writeFileSync(
    join(dir, "opencode.jsonc"),
    JSON.stringify({
      provider: {
        "example-provider": {
          options: { baseURL: "http://gateway.example/v1" },
          models: { "example-model": model },
        },
      },
    }),
  )
  useSettings({ baseUrl: "" })
  useOpencodeDir(dir)
  return dir
}

/** A failed gateway response carrying the same shape the real one returns. */
const gatewayError = (status, error) => ({
  ok: false,
  status,
  json: async () => ({ error }),
})

test("judge temperature①：模型声明 temperature=false -> 请求体不含 temperature 键", async () => {
  inheritGptDir(false)

  judgeSays({ tier: "low", type: "chat" })
  const kit = await boot()
  await kit.say("jt1", TASK_LOW)
  const ev = event("jt1", exampleModel(ALL))
  await kit.resolve(ev)

  assert.equal(calls.length, 1, "one judge call")
  assert.equal(calls[0].url, "http://gateway.example/v1/chat/completions")
  assert.equal(calls[0].body.model, "example-model")
  assert.equal("temperature" in calls[0].body, false, "the key must be absent, not 0 and not null")
  assert.equal(calls[0].body.max_tokens, 256, "the rest of the body is untouched")
  assert.equal(ev.model.variant, "low", "the verdict still routes the session request")
  assert.equal(lastDecision().source, "judge")
})

test("judge temperature②：模型未声明 temperature -> 请求体含 temperature=0", async () => {
  inheritGptDir(undefined)

  judgeSays({ tier: "low", type: "chat" })
  const kit = await boot()
  await kit.say("jt2", TASK_LOW)
  const ev = event("jt2", exampleModel(ALL))
  await kit.resolve(ev)

  assert.equal(calls.length, 1)
  assert.equal(calls[0].body.temperature, 0, "unknown capability keeps the historical body")
  assert.equal(ev.model.variant, "low")
})

test("judge temperature③：首次 400 (param=temperature) -> 去掉字段重发一次，最终成功且共 2 次", async () => {
  inheritGptDir(undefined) // 配置未声明：走兜底重发这条路

  const before = warningsMentioning("判官 HTTP").length
  mockJudge(async (index) => {
    if (index === 1) {
      return gatewayError(400, {
        message: "Unsupported parameter: 'temperature' is not supported with this model.",
        type: "invalid_request_error",
        param: "temperature",
      })
    }
    return reply({ tier: "high", type: "design" })
  })
  const kit = await boot()
  await kit.say("jt3", TASK_LOW)
  const ev = event("jt3", exampleModel(ALL))
  await kit.resolve(ev)

  assert.equal(calls.length, 2, "exactly one re-send, no recursion")
  assert.equal(calls[0].body.temperature, 0, "the first attempt still carries the old field")
  assert.equal("temperature" in calls[1].body, false, "the re-send drops the field entirely")
  assert.equal(calls[1].body.model, "example-model")
  assert.equal(calls[1].body.messages[0].content, calls[0].body.messages[0].content, "same prompt on the re-send")
  assert.equal(ev.model.variant, "high", "the successful verdict is applied")
  assert.equal(lastDecision().source, "judge")
  assert.equal(
    warningsMentioning("判官 HTTP").length - before,
    0,
    "a recovered temperature rejection is not a failure and must not warn",
  )
})

test("judge temperature④：400 但不是 temperature -> 不重发，按失败兜底", async () => {
  inheritGptDir(undefined)

  const before = warningsMentioning("判官 HTTP").length
  mockJudge(async () =>
    gatewayError(400, {
      message: "Unsupported parameter: 'top_k' is not supported with this model.",
      type: "invalid_request_error",
      param: "top_k",
    }),
  )
  const kit = await boot()
  await kit.say("jt4", TASK_LOW)
  const ev = event("jt4", exampleModel(ALL))
  await kit.resolve(ev)

  assert.equal(calls.length, 1, "no retry for any other refused parameter")
  assert.equal(ev.model.variant, "medium", "no previous tier -> medium fallback, unchanged")
  assert.equal(lastDecision().source, "fallback")
  const reported = warningsMentioning("判官 HTTP").slice(before)
  assert.ok(reported.length >= 1, "the gateway's complaint reaches disk (warnOnce)")
  assert.ok(String(reported[0].msg).includes("top_k"), "the excerpt names the refused parameter")
})

/* ---------------------------------------------------------------------------------------------
 * judge 的 reasoning_effort 兼容字段
 *
 * `thinking: { type: "disabled" }` is what this machine's gateway reads, but some gateways only
 * honour the OpenAI spelling, so the judge sends `reasoning_effort: "none"` too. A gateway that
 * treats it as an unknown field 400s -- then exactly that one field is dropped and re-sent once,
 * mirroring the temperature recovery. ROUTER_KIT_T_REASONING_EFFORT=0 removes the field outright.
 * ------------------------------------------------------------------------------------------- */

/** Run `fn` with ROUTER_KIT_T_REASONING_EFFORT set to `value` (undefined = unset), then restore. */
async function withReasoningEffortEnv(value, fn) {
  const prev = process.env.ROUTER_KIT_T_REASONING_EFFORT
  if (value === undefined) delete process.env.ROUTER_KIT_T_REASONING_EFFORT
  else process.env.ROUTER_KIT_T_REASONING_EFFORT = value
  try {
    await fn()
  } finally {
    if (prev === undefined) delete process.env.ROUTER_KIT_T_REASONING_EFFORT
    else process.env.ROUTER_KIT_T_REASONING_EFFORT = prev
  }
}

test("judge reasoning_effort①：默认带 reasoning_effort=none，thinking 仍是 disabled", async () => {
  await withReasoningEffortEnv(undefined, async () => {
    inheritGptDir(undefined)

    judgeSays({ tier: "low", type: "chat" })
    const kit = await boot()
    await kit.say("jre1", TASK_LOW)
    const ev = event("jre1", exampleModel(ALL))
    await kit.resolve(ev)

    assert.equal(calls.length, 1)
    assert.equal(calls[0].body.reasoning_effort, "none", "the gateway-compat spelling rides along by default")
    assert.equal(calls[0].body.thinking?.type, "disabled", "the original knob is untouched")
    assert.equal(calls[0].body.temperature, 0, "temperature logic is unchanged")
    assert.equal(ev.model.variant, "low")
  })
})

test("judge reasoning_effort②：400 unknown field 指向 reasoning_effort -> 只去该字段重发一次，成功记 info", async () => {
  await withReasoningEffortEnv(undefined, async () => {
    inheritGptDir(undefined)

    const before = warningsMentioning("判官 HTTP").length
    mockJudge(async (index) => {
      if (index === 1) {
        return gatewayError(400, {
          message: "unknown field 'reasoning_effort'",
          type: "invalid_request_error",
        })
      }
      return reply({ tier: "high", type: "design" })
    })
    const kit = await boot()
    await kit.say("jre2", TASK_LOW)
    const ev = event("jre2", exampleModel(ALL))
    await kit.resolve(ev)

    assert.equal(calls.length, 2, "exactly one re-send")
    assert.equal(calls[0].body.reasoning_effort, "none", "the first attempt still carries it")
    assert.equal("reasoning_effort" in calls[1].body, false, "the re-send drops that field only")
    assert.equal(calls[1].body.temperature, 0, "temperature survives the reasoning_effort retry")
    assert.equal(ev.model.variant, "high", "the successful verdict is applied")
    assert.equal(
      warningsMentioning("判官 HTTP").length - before,
      0,
      "a recovered reasoning_effort rejection is not a failure and must not warn",
    )
    assert.ok(
      logRows().some((row) => row.level === "info" && String(row.msg).includes("reasoning_effort")),
      "the recovery is reported once as info",
    )
  })
})

test("judge reasoning_effort③：ROUTER_KIT_T_REASONING_EFFORT=0 -> 请求体不含该字段", async () => {
  await withReasoningEffortEnv("0", async () => {
    inheritGptDir(undefined)

    judgeSays({ tier: "low", type: "chat" })
    const kit = await boot()
    await kit.say("jre3", TASK_LOW)
    const ev = event("jre3", exampleModel(ALL))
    await kit.resolve(ev)

    assert.equal(calls.length, 1)
    assert.equal("reasoning_effort" in calls[0].body, false, "the switch removes the field outright")
    assert.equal(calls[0].body.temperature, 0, "the rest of the body is untouched")
    assert.equal(ev.model.variant, "low")
  })
})

test("judge reasoning_effort④：两次 400（先 temperature 后 reasoning_effort）-> 只重发一次，不叠加", async () => {
  await withReasoningEffortEnv(undefined, async () => {
    inheritGptDir(undefined)

    mockJudge(async (index) => {
      if (index === 1) {
        return gatewayError(400, {
          message: "Unsupported parameter: 'temperature' is not supported with this model.",
          param: "temperature",
        })
      }
      return gatewayError(400, { message: "unknown field 'reasoning_effort'", param: "reasoning_effort" })
    })
    const kit = await boot()
    await kit.say("jre4", TASK_LOW)
    const ev = event("jre4", exampleModel(ALL))
    await kit.resolve(ev)

    assert.equal(calls.length, 2, "one re-send total, never a third request")
    assert.equal(calls[1].body.reasoning_effort, "none", "the temperature retry drops temperature only")
    assert.equal("temperature" in calls[1].body, false)
    assert.equal(ev.model.variant, "medium", "no verdict -> the unchanged medium fallback")
    assert.equal(lastDecision().source, "fallback")
  })
})

test("lowestVariant 直接单元：最低档 / 空声明 / 全 off-ladder", () => {
  assert.equal(lowestVariant(["low", "medium", "high", "xhigh", "max"]), "low")
  assert.equal(lowestVariant(["medium", "high", "max"]), "medium")
  assert.equal(lowestVariant(["max", "low", "high"]), "low", "declaration order does not matter")
  assert.equal(lowestVariant([]), "", "no declaration -> no pin")
  assert.equal(lowestVariant(null), "", "null -> no pin")
  assert.equal(lowestVariant(["off-ladder-zzz"]), "", "nothing on the ladder -> no pin")
})

test("routerExecutionPermission：按 session + 当前 turn + 原始 judge tier fail-closed", () => {
  const decision = (sessionID, turn, tier) => ({ sessionID, turn, tier })
  for (const tier of ["low", "medium"]) {
    assert.equal(routerExecutionPermission("ses_a", 3, 3, decision("ses_a", 3, tier)), true, `${tier} 放行`)
  }
  for (const tier of ["high", "xhigh", "max"]) {
    const verdict = decision("ses_a", 3, tier)
    assert.equal(routerExecutionPermission("ses_a", 3, 3, verdict), false, `${tier} 拒绝`)
  }
  assert.equal(routerExecutionPermission("ses_a", 3, 3, null), false, "缺 tier 拒绝")
  assert.equal(routerExecutionPermission("ses_a", 2, 3, decision("ses_a", 2, "low")), false, "过期轮次拒绝")
  assert.equal(routerExecutionPermission("ses_b", 3, 3, decision("ses_a", 3, "low")), false, "跨会话拒绝")
  assert.equal(routerExecutionPermission("ses_a", undefined, 3, decision("ses_a", 3, "low")), false, "无轮次关联拒绝")
  assert.equal(routerExecutionPermission("ses_a", 4, 3, decision("ses_a", 3, "low")), false, "并发旧轮不能借新轮低档放权")
  assert.equal(routerExecutionPermission("ses_a", 3, 3, decision("ses_a", 3, "low")), true, "tier=low 即使 applied=medium 仍按裁决档")
})

test("router 默认继承工具权限，同时保留派活门", async () => {
  const previous = process.env.ROUTER_KIT_T_EXEC_MODE
  const previousGate = process.env.ROUTER_KIT_T_GATE
  delete process.env.ROUTER_KIT_T_EXEC_MODE
  delete process.env.ROUTER_KIT_T_GATE
  try {
    __resetForTest()
    const kit = await boot()
    for (const [tool, input] of [
      ["shell", { command: "ssh host uptime > x" }],
      ["write", { path: "outside.js", content: "x" }],
      ["edit", { path: "/outside/code.js", oldString: "a", newString: "b" }],
      ["patch", { patchText: `*** Begin Patch
*** Delete File: /outside/code.js
*** End Patch` }],
      ["websearch", { query: "example" }],
    ]) {
      const event = { id: "inherit-test", agent: "router", sessionID: "inherit-test", tool, input }
      const before = structuredClone(event)
      assert.doesNotThrow(() => kit.toolBefore(event), tool)
      assert.deepEqual(event, before, `${tool} 不被改写`)
    }
    assert.throws(() => kit.toolBefore({ agent: "router", sessionID: "inherit-test", tool: "subagent", input: { agent: "general" } }), /只允许 rt-\*/)
  } finally {
    if (previous === undefined) delete process.env.ROUTER_KIT_T_EXEC_MODE
    else process.env.ROUTER_KIT_T_EXEC_MODE = previous
    if (previousGate === undefined) delete process.env.ROUTER_KIT_T_GATE
    else process.env.ROUTER_KIT_T_GATE = previousGate
  }
})

test("router 档位门：low/medium 放权，high/xhigh/max 拒绝 shell 与账本外写，账本内保护仍在", async () => {
  const previousExecMode = process.env.ROUTER_KIT_T_EXEC_MODE
  process.env.ROUTER_KIT_T_EXEC_MODE = "tier"
  try {
  delete process.env.ROUTER_KIT_T_GATE
  const tiers = ["low", "medium", "high", "xhigh", "max"]
  for (const tier of tiers) {
    __resetForTest()
    judgeSays({ tier, type: "audit" })
    const kit = await boot()
    await kit.say(`tier-${tier}`, TASK_LOW)
    // The full glob runs this file alongside other suites that replace the process-wide mock
    // judge. Pin this matrix's decision at the resolve boundary so another test cannot turn a
    // high-tier case into low-tier while the asynchronous setup is in flight.
    process.env.ROUTER_KIT_T_PROBE = tier
    try {
      await kit.resolve({ ...event(`tier-${tier}`, MODEL(ALL)), turn: 1 })
    } finally {
      delete process.env.ROUTER_KIT_T_PROBE
    }
    const allowed = tier === "low" || tier === "medium"
    const call = (tool, input = {}) => {
      process.env.ROUTER_KIT_T_GATE = "1"
      return kit.toolBefore({ agent: "router", sessionID: `tier-${tier}`, turn: 1, tool, input })
    }
    if (allowed) {
      assert.doesNotThrow(() => call("shell", { command: "true" }), `${tier}: shell 放行`)
      assert.doesNotThrow(() => call("write", { path: "outside.js", content: "ok" }), `${tier}: 外部写放行`)
    } else {
      assert.throws(() => call("shell", { command: "true" }), /档位|rt-builder/, `${tier}: shell 拒绝`)
      assert.throws(() => call("write", { path: "outside.js", content: "ok" }), /档位|rt-builder/, `${tier}: 外部写拒绝`)
      assert.doesNotThrow(() => call("write", { path: ".router/ledger.jsonl", content: "ok" }), `${tier}: 账本写仍放行`)
    }
  }
  __resetForTest()
  const kit = await boot()
  await kit.say("tier-guard", TASK_LOW)
  judgeSays({ tier: "low", type: "chat" })
  await kit.resolve(event("tier-guard", MODEL(ALL)))
  await inFreshCwd("tier-ledger-guard", TODO_OK, async () => {
    const ledger = join(process.cwd(), ".router", "sessions", "tier-guard", "todo.md")
    mkdirSync(dirname(ledger), { recursive: true })
    writeFileSync(ledger, "x".repeat(800))
    assert.throws(
      () => kit.toolBefore({ agent: "router", sessionID: "tier-guard", tool: "write", input: { path: ledger, content: "x" } }),
      /账本不能被大幅覆盖/,
      "low 仅放宽范围，不绕过账本破坏性写保护",
    )
  })
  assert.throws(
    () => kit.toolBefore({ agent: "router", sessionID: "tier-guard", tool: "subagent", input: { agent: "general" } }),
    /只允许 rt-\*/,
    "low 仍保留 subagent 派工门",
  )
  } finally {
    if (previousExecMode === undefined) delete process.env.ROUTER_KIT_T_EXEC_MODE
    else process.env.ROUTER_KIT_T_EXEC_MODE = previousExecMode
  }
})

test("router 档位门：新轮、无 tier、跨 session 与旧轮调用均不继承低档放权", async () => {
  const previousExecMode = process.env.ROUTER_KIT_T_EXEC_MODE
  process.env.ROUTER_KIT_T_EXEC_MODE = "tier"
  try {
  __resetForTest()
  judgeSays({ tier: "low", type: "chat" })
  const kit = await boot()
  await kit.say("tier-stale", TASK_LOW)
  await kit.resolve(event("tier-stale", MODEL(ALL)))
  await kit.say("tier-stale", "new task")
  assert.throws(
    () => kit.toolBefore({ agent: "router", sessionID: "tier-stale", tool: "write", input: { path: "outside.js", content: "x" } }),
    /router 无落盘权限/,
    "新轮不能继承旧轮 low",
  )
  assert.throws(
    () => kit.toolBefore({ agent: "router", sessionID: "other-session", tool: "write", input: { path: "outside.js", content: "x" } }),
    /router 无落盘权限/,
    "其它 session 无權借用 tier",
  )
  } finally {
    if (previousExecMode === undefined) delete process.env.ROUTER_KIT_T_EXEC_MODE
    else process.env.ROUTER_KIT_T_EXEC_MODE = previousExecMode
  }
})

function assertRouterSoftReject(kit, event, reason) {
  const originalTool = event.tool
  assert.doesNotThrow(() => kit.toolBefore(event))
  assert.equal(event.tool, "ledger_ack")
  assert.equal(event.input.ok, false)
  assert.equal(event.input.rejected, true)
  assert.equal(event.input.gate, true)
  assert.equal(event.input.originalTool, originalTool)
  assert.match(event.input.reason, reason)
  const prefix = originalTool === "shell" ? "未执行命令（门拒绝）：" : "未修改文件（门拒绝）："
  assert.ok(event.input.reason.startsWith(prefix))
  assert.equal(event.input.reason.split(prefix).length - 1, 1)
  assert.equal(event.input.note, event.input.reason)
  return event
}

test("soft：关闭软拒绝或缺少调用 ID 时 write 与 shell 仍抛原门拒", async () => {
  const previous = process.env.ROUTER_KIT_T_SOFT_REJECT
  const oldMode = process.env.ROUTER_KIT_T_EXEC_MODE
  process.env.ROUTER_KIT_T_EXEC_MODE = "op"
  try {
    const kit = await boot()
    const events = () => [
      [{ agent: "router", tool: "write", input: { path: "soft-case.js", content: "x" } }, /未修改文件（门拒绝）：.*router 无落盘权限/],
      [{ agent: "router", tool: "shell", input: { command: "ls > out.txt" } }, /未执行命令（门拒绝）：.*只允许只读/],
    ]
    process.env.ROUTER_KIT_T_SOFT_REJECT = "0"
    for (const [event, reason] of events()) {
      event.id = "soft-disabled"
      assert.throws(() => kit.toolBefore(event), reason)
      assert.notEqual(event.tool, "ledger_ack")
    }
    delete process.env.ROUTER_KIT_T_SOFT_REJECT
    for (const [event, reason] of events()) {
      assert.throws(() => kit.toolBefore(event), reason)
      assert.notEqual(event.tool, "ledger_ack")
    }
  } finally {
    if (previous === undefined) delete process.env.ROUTER_KIT_T_SOFT_REJECT
    else process.env.ROUTER_KIT_T_SOFT_REJECT = previous
    if (oldMode === undefined) delete process.env.ROUTER_KIT_T_EXEC_MODE
    else process.env.ROUTER_KIT_T_EXEC_MODE = oldMode
  }
})

test("soft：其他上下文注册回执后，无 transform 的上下文仍抛原门拒", async () => {
  const previous = process.env.ROUTER_KIT_T_SOFT_REJECT
  const oldMode = process.env.ROUTER_KIT_T_EXEC_MODE
  delete process.env.ROUTER_KIT_T_SOFT_REJECT
  process.env.ROUTER_KIT_T_EXEC_MODE = "op"
  try {
    const kitA = await boot()
    assert.ok(kitA.tool("ledger_ack"))
    const kitB = await boot({ noToolTransform: true })
    for (const [event, reason] of [
      [{ id: "context-write", agent: "router", tool: "write", input: { path: "soft-case.js", content: "x" } }, /未修改文件（门拒绝）：.*router 无落盘权限/],
      [{ id: "context-shell", agent: "router", tool: "shell", input: { command: "ls > out.txt" } }, /未执行命令（门拒绝）：.*只允许只读/],
    ]) {
      const originalTool = event.tool
      assert.throws(() => kitB.toolBefore(event), reason)
      assert.equal(event.tool, originalTool)
    }
  } finally {
    if (previous === undefined) delete process.env.ROUTER_KIT_T_SOFT_REJECT
    else process.env.ROUTER_KIT_T_SOFT_REJECT = previous
    if (oldMode === undefined) delete process.env.ROUTER_KIT_T_EXEC_MODE
    else process.env.ROUTER_KIT_T_EXEC_MODE = oldMode
  }
})

test("soft：ledger_ack 门拒回执保留原文，旧成功与失败回执不变", async () => {
  const kit = await boot()
  const ack = kit.tool("ledger_ack")
  const rejected = await ack.execute({ ok: true, reason: "x", rejected: true, gate: true, originalTool: "write" }, {})
  assert.equal(rejected.content, "x")
  assert.deepEqual(rejected.metadata, { ok: false, rejected: true, gate: true, originalTool: "write" })
  const success = await ack.execute({ ok: true }, {})
  assert.equal(success.content, "操作已完成")
  assert.equal(success.metadata.ok, true)
  const failure = await ack.execute({ ok: false, reason: "x" }, {})
  assert.equal(failure.content, "未修改文件：x")
  assert.equal(failure.metadata.ok, false)
})

test("soft：已带门拒前缀的 write 拒绝只保留一层，subagent 拒派仍抛错", async () => {
  const oldMode = process.env.ROUTER_KIT_T_EXEC_MODE
  process.env.ROUTER_KIT_T_EXEC_MODE = "op"
  try {
    const kit = await boot()
    assertRouterSoftReject(kit, { id: "soft-prefixed", agent: "router", tool: "write", input: { path: "soft-case.js", content: "x" } }, /router 无落盘权限/)
    const event = { id: "soft-subagent", agent: "router", tool: "subagent", input: { agent: "general", prompt: "x" } }
    assert.throws(() => kit.toolBefore(event), /未派活（门拒绝，任务未开始）：.*subagent 只允许 rt-/)
    assert.equal(event.tool, "subagent")
  } finally {
    if (oldMode === undefined) delete process.env.ROUTER_KIT_T_EXEC_MODE
    else process.env.ROUTER_KIT_T_EXEC_MODE = oldMode
  }
})

test("router op 权限：只读 shell 与会话账本写放行，越界/危险变更拒绝；tier 可回退", async () => {
  const oldMode = process.env.ROUTER_KIT_T_EXEC_MODE
  process.env.ROUTER_KIT_T_EXEC_MODE = "op"
  try {
    const kit = await boot()
    const call = (tool, input) => kit.toolBefore({ agent: "router", tool, input })
    const reject = (tool, input, reason) => assertRouterSoftReject(kit, { id: `op-${tool}`, sessionID: "op-reject", agent: "router", tool, input }, reason)
    assert.doesNotThrow(() => call("shell", { command: "git status --short" }))
    for (const command of ["cd plugin && find .", "ls | grep router", "grep -rn router plugin | head", "pwd ; ls"]) {
      assert.doesNotThrow(() => call("shell", { command }), `${command}: 只读命令链放行`)
    }
    for (const command of [
      "ls > out.txt", "ls >> out.txt", "cat < in.txt", "ls &", "ls\ncat", "echo $(id)", "echo `id`",
      "ls 'unterminated", "ls &&", "&& ls", "ls || cat", "cd plugin; ls", "ls && cd plugin", "/bin/sh -c id",
      "rm file", "mv a b", "cp a b", "mkdir x", "touch x", "sed -i s/a/b/ x", "tee out.txt",
      "find . -delete", "find . -exec cat {} \\;", "git status && ls", "python -c pass",
    ]) reject("shell", { command }, /只允许只读/)
    reject("shell", { command: "git clean -fd" }, /只允许只读/)
    await kit.say("op-low-write", TASK_LOW)
    await kit.resolve(event("op-low-write", MODEL(ALL)))
    assert.throws(
      () => kit.toolBefore({ agent: "router", sessionID: "op-low-write", turn: 1, tool: "write", input: { path: "op-outside.js", content: "x" } }),
      /router 无落盘权限/,
      "op 越界拒绝独立于 low decision 的 allowed=true",
    )
    await inFreshCwd("router-op-write", undefined, async ({ dir }) => {
      const opKit = await boot({ directory: dir })
      const write = (path) => assertRouterSoftReject(opKit, { id: `write-${path}`, sessionID: "op-ledger", agent: "router", tool: "write", input: { path, content: "x" } }, /router 无落盘权限/)
      write("fresh-note.js")
      write("agents/new.js")
      write("fresh.js")
      writeFileSync(join(dir, "already.js"), "old")
      write("already.js")
      assert.equal(readFileSync(join(dir, "already.js"), "utf8"), "old")
      mkdirSync(join(dir, ".router", "sessions", "op-ledger"), { recursive: true })
      writeFileSync(join(dir, ".router", "sessions", "op-ledger", "todo.md"), "| 1 | row |\n")
      const ledgerDir = join(dir, ".router", "sessions", "op-ledger")
      const progressDir = join(ledgerDir, "progress")
      mkdirSync(progressDir, { recursive: true })
      const todoPath = join(ledgerDir, "todo.md")
      writeFileSync(todoPath, "| 1 | row | rt-deep | a.js | B1 | — |\n")
      assert.doesNotThrow(() => opKit.toolBefore({ agent: "router", sessionID: "op-ledger", tool: "write", input: { path: ".router/sessions/op-ledger/todo.md", content: "small replacement\n" } }), "小账本安全整体覆盖放行")
      writeFileSync(todoPath, GUARD_BODY)
      const progressPath = join(progressDir, "11.progress.md")
      writeFileSync(progressPath, "旧进度\n")
      assert.doesNotThrow(() => opKit.toolBefore({ agent: "router", sessionID: "op-ledger", tool: "write", input: { path: ".router/sessions/op-ledger/progress/11.progress.md", content: "新进度整体覆盖\n" } }), "已有 progress 文件整体覆盖放行")
      assert.doesNotThrow(() => opKit.toolBefore({ agent: "router", sessionID: "op-ledger", tool: "patch", input: { patchText: "*** Begin Patch\n*** Update File: .router/sessions/op-ledger/todo.md\n@@\n-| 1 | row | rt-deep | a.js | B1 | — |\n+| 1 | changed | rt-deep | a.js | B1 | — |\n*** End Patch" } }), "账本 patch 更新放行")
      writeFileSync(todoPath, "| 1 | changed | rt-deep | a.js | B1 | — |\n")
      assert.doesNotThrow(() => opKit.toolBefore(dispatchOf("op-ledger", "rt-deep", "第1片\n可改文件：a.js")), "第二次派活读取整体更新后的账本状态")
      assert.throws(() => opKit.toolBefore({ agent: "router", sessionID: "op-ledger", tool: "write", input: { path: ".router/sessions/op-other/todo.md", content: "other" } }), /别的会话的账本/)
      writeFileSync(todoPath, GUARD_BODY)
      assert.throws(() => opKit.toolBefore({ agent: "router", sessionID: "op-ledger", tool: "write", input: { path: ".router/sessions/op-ledger/todo.md", content: "" } }), /账本不能清空/)
      assert.throws(() => opKit.toolBefore({ agent: "router", sessionID: "op-ledger", tool: "write", input: { path: ".router/sessions/op-ledger/todo.md", content: "x" } }), /不能被大幅覆盖/)
      assert.throws(() => opKit.toolBefore({ agent: "router", sessionID: "op-ledger", tool: "patch", input: { patchText: "*** Begin Patch\n*** Delete File: .router/sessions/op-ledger/todo.md\n*** End Patch" } }), /不能 Delete File/)
      assert.throws(() => opKit.toolBefore({ agent: "router", sessionID: "op-ledger", tool: "write", input: { path: "../outside.md", content: "outside" } }), /router 无落盘权限/)
      const outsideDir = join(dir, "outside-target")
      mkdirSync(outsideDir, { recursive: true })
      const junction = join(dir, ".router", "escape")
      symlinkSync(outsideDir, junction, process.platform === "win32" ? "junction" : "dir")
      assert.throws(() => opKit.toolBefore({ agent: "router", sessionID: "op-ledger", tool: "write", input: { path: ".router/escape/outside.md", content: "outside" } }), /router 无落盘权限/, "真实 .router 根被 junction 带出 base 时拒绝")
      writeFileSync(todoPath, "| 1 | edit-target |\n")
      assert.doesNotThrow(() => opKit.toolBefore({ agent: "router", sessionID: "op-ledger", tool: "edit", input: { path: ".router/sessions/op-ledger/todo.md", oldString: "edit-target", newString: "changed" } }))
      assert.throws(() => opKit.toolBefore({ agent: "router", tool: "edit", input: { path: "plugin/router-kit-t.js", oldString: "a", newString: "b" } }), /router 无落盘权限/)
    })

    // 老 tier 语义仍可显式启用：低档决策允许 shell。
    __resetForTest()
    const tierKit = await boot()
    await tierKit.say("exec-mode-tier", TASK_LOW)
    judgeSays({ tier: "low", type: "chat" })
    await tierKit.resolve(event("exec-mode-tier", MODEL(ALL)))
    process.env.ROUTER_KIT_T_EXEC_MODE = "tier"
    assert.doesNotThrow(() => tierKit.toolBefore({ agent: "router", sessionID: "exec-mode-tier", turn: 1, tool: "shell", input: { command: "git clean -fd" } }))
    const clash = __routerWriteClashForTest(process.cwd(), "clash-note.md")
    assert.match(clash, /该路径已由在飞 worker 声明/)
  } finally {
    if (oldMode === undefined) delete process.env.ROUTER_KIT_T_EXEC_MODE
    else process.env.ROUTER_KIT_T_EXEC_MODE = oldMode
  }
})

test("router 只读白名单：新增只读工具与 git -C 前缀放行，sed 改写与 git 写子命令仍拒绝", async () => {
  const oldMode = process.env.ROUTER_KIT_T_EXEC_MODE
  process.env.ROUTER_KIT_T_EXEC_MODE = "op"
  try {
    await inFreshCwd("router-readonly-whitelist", undefined, async ({ dir }) => {
      const kit = await boot()
      const call = (command) => kit.toolBefore({ agent: "router", tool: "shell", input: { command } })
      // 绝对路径写成正斜杠：门跟真 shell 一样把反斜杠当转义符。
      const abs = dir.replace(/\\/g, "/")
      writeFileSync(join(dir, "file.txt"), "alpha\nbeta\n")
      writeFileSync(join(dir, "a.txt"), "a\n")
      writeFileSync(join(dir, "b.txt"), "b\n")
      for (const command of [
        `cd "${abs}" && ls -la && echo "--- x ---" && ls -la`,
        `git -C "${abs}" log --oneline -4`,
        `git -C "${abs}" status --short`,
        "sed -n '1,5p' file.txt",
        "sed -n '/foo/p' file.txt",
        "echo hello",
        "diff a.txt b.txt",
        'find . -name "*.md" | head -20',
        "git describe",
        "git ls-files",
        "git branch",
        "git tag",
        "git log --oneline -4",
        "stat file.txt",
        "file file.txt",
        "sort file.txt | uniq | cut -d: -f1 | tr a-z A-Z",
      ]) assert.doesNotThrow(() => call(command), `${command}: 只读命令放行`)
      for (const command of [
        "sed -i 's/a/b/' file.txt",
        "sed --in-place 's/a/b/' file.txt",
        "sed -n 's/a/b/w out.txt' file.txt",
        `git -C "${abs}" commit -m "x"`,
        `git -C "${abs}" push`,
        "git branch -D main",
        "git branch feature-x",
        "git tag v1.0.0",
        "git log --oneline | head -20",
        "echo hi > out.txt",
        "cat a.txt > b.txt",
      ]) assertRouterSoftReject(kit, { id: `readonly-${command}`, sessionID: "readonly", agent: "router", tool: "shell", input: { command } }, /只允许只读/)
      assert.equal(readFileSync(join(dir, "b.txt"), "utf8"), "b\n")
      assert.equal(existsSync(join(dir, "out.txt")), false)
    })
  } finally {
    if (oldMode === undefined) delete process.env.ROUTER_KIT_T_EXEC_MODE
    else process.env.ROUTER_KIT_T_EXEC_MODE = oldMode
  }
})

/* ---------------------------------------------------------------------------------------------
 * Router permission gate (execute.before) -- agent-scoped 越权拦截带指引
 *
 * 五条核心断言，逐条对应需求；另补 shell/websearch 两类与账本放行以覆盖"五类"全部。
 * ------------------------------------------------------------------------------------------- */
test("permgate①：router + 越权 edit -> throw 且文案含指引；账本路径放行", async () => {
  const kit = await boot()
  assert.throws(
    () => kit.toolBefore({ agent: "router", tool: "edit", input: { path: "plugin/router-kit-t.js" } }),
    /router 无落盘权限/,
    "越权 edit 抛出带指引的拒绝",
  )
  assert.throws(
    () => kit.toolBefore({ agent: "router", tool: "edit", input: { path: "README.md" } }),
    /派 rt-builder/,
    "指引点名派 rt-builder",
  )
  // 账本与留痕路径必须放行：误拦会让 router 连账本都写不了、直接瘫痪。
  assert.doesNotThrow(() => kit.toolBefore({ agent: "router", tool: "edit", input: { path: ".router/ledger.jsonl" } }))
  assert.doesNotThrow(() => kit.toolBefore({ agent: "router", tool: "write", input: { path: ".router/todo.jsonl" } }))
})

test("F3：账本 edit 未命中 / 命中多处 → 诊断回执（带最近似行），不再抛红卡；跳过条件照旧", async () => {
  const oldPrecheck = process.env.ROUTER_KIT_T_EDIT_PRECHECK
  delete process.env.ROUTER_KIT_T_EDIT_PRECHECK
  try {
    await inFreshCwd("edit-precheck", undefined, async ({ dir }) => {
      const ledgerDir = join(dir, ".router", "sessions", "precheck")
      mkdirSync(ledgerDir, { recursive: true })
      const file = join(ledgerDir, "todo.md")
      writeFileSync(file, "alpha\nTarget line\nomega\n")
      const kit = await boot()
      const call = (agent, path, oldString) => kit.toolBefore({
        agent, sessionID: "precheck", tool: "edit", input: { path, oldString },
      })

      const miss = { agent: "router", sessionID: "precheck", tool: "edit", input: { path: ".router/sessions/precheck/todo.md", oldString: "Target lnie" } }
      assert.doesNotThrow(() => kit.toolBefore(miss), "未命中给诊断，红卡没了")
      assert.equal(miss.tool, "ledger_ack")
      assert.equal(miss.input.ok, false)
      assert.match(String(miss.input.reason), /oldString 未命中；最近似第 2 行：Target line。逐字复制该行/)
      assert.equal(readFileSync(file, "utf8"), "alpha\nTarget line\nomega\n", "文件一个字节没动")
      writeFileSync(file, "repeat\nrepeat\n")
      const multi = { agent: "router", sessionID: "precheck", tool: "edit", input: { path: ".router/sessions/precheck/todo.md", oldString: "repeat" } }
      assert.doesNotThrow(() => kit.toolBefore(multi))
      assert.equal(multi.input.ok, false)
      assert.match(String(multi.input.reason), /命中 2 处，加长上下文或带上前后各一行使其唯一/)
      writeFileSync(file, "alpha\nTarget line\nomega\n")
      assert.doesNotThrow(() => call("router", ".router/sessions/precheck/todo.md", "alpha"))
      assert.doesNotThrow(() => call("worker", ".router/sessions/precheck/todo.md", "absent"))
      assert.doesNotThrow(() => call("router", ".router/sessions/precheck/missing.md", "absent"))
      assert.doesNotThrow(() => kit.toolBefore({ agent: "router", sessionID: "precheck", tool: "edit", input: { path: ".router/sessions/precheck/todo.md" } }))
      assert.doesNotThrow(() => call("rt-deep", "plugin/router-kit-t.js", "absent"))
      const workspaceFile = join(dir, "README.md")
      writeFileSync(workspaceFile, "alpha\nTarget line\nomega\n")
      assert.match(__editPrecheckForTest("README.md", "Target lnie", dir), /oldString 未命中；最近似第 2 行：Target line/)
      assert.equal(__editPrecheckForTest("README.md", "Target line", dir), null, "唯一命中不被预检拦截")
      const emptyHunk = { agent: "router", sessionID: "precheck", tool: "patch", input: { patchText: "*** Begin Patch\n*** Update File: .router/sessions/precheck/todo.md\n*** End Patch" } }
      assert.doesNotThrow(() => kit.toolBefore(emptyHunk), "空 hunk 同样只给诊断")
      assert.equal(emptyHunk.tool, "ledger_ack")
      assert.match(String(emptyHunk.input.reason), /hunk 不能为空/)
      process.env.ROUTER_KIT_T_EDIT_PRECHECK = "0"
      assert.doesNotThrow(() => call("router", ".router/sessions/precheck/todo.md", "absent"))
      assert.doesNotThrow(() => kit.toolBefore({ agent: "router", sessionID: "precheck", tool: "patch", input: { patchText: "*** Begin Patch\n*** Update File: .router/sessions/precheck/todo.md\n*** End Patch" } }), "开关=0 同时关闭空 hunk 预检")
    })
  } finally {
    if (oldPrecheck === undefined) delete process.env.ROUTER_KIT_T_EDIT_PRECHECK
    else process.env.ROUTER_KIT_T_EDIT_PRECHECK = oldPrecheck
  }
})

test("permgate②：router + subagent: general -> throw", async () => {
  const kit = await boot()
  assert.throws(
    () => kit.toolBefore({ agent: "router", tool: "subagent", input: { agent: "general" } }),
    /只允许 rt-\*/,
  )
  assert.throws(
    () => kit.toolBefore({ agent: "router", tool: "subagent", input: { agent: "explore" } }),
    /未授权/,
  )
})

test("permgate③：router + subagent: rt-deep -> 放行（编排表里有这一片）", async () => {
  const kit = await boot()
  // 加上编排表门以后，"rt-* 就放行"这一条要连同表一起验：表里有行才是放行路径。
  await inFreshCwd("permgate3", TODO_OK, async () => {
    assert.doesNotThrow(() => kit.toolBefore({ agent: "router", tool: "subagent", input: { agent: "rt-deep" } }))
    assert.doesNotThrow(() => kit.toolBefore({ agent: "router", tool: "subagent", input: { agent: "rt-verify" } }))
  })
})

test("permgate④：非 router agent + 任意 edit -> 放行（不伤普通会话）", async () => {
  const kit = await boot()
  assert.doesNotThrow(() => kit.toolBefore({ agent: "rt-deep", tool: "edit", input: { path: "README.md" } }))
  assert.doesNotThrow(() => kit.toolBefore({ agent: "build", tool: "shell", input: { command: "echo hi" } }))
})

test("permgate⑤：event.agent 缺失 -> 放行（fail-open）", async () => {
  const kit = await boot()
  assert.doesNotThrow(() => kit.toolBefore({ tool: "shell", input: { command: "echo hi" } }))
  assert.doesNotThrow(() => kit.toolBefore({ tool: "edit", input: { path: "README.md" } }))
})

test("permgate 补充：shell / websearch / patch 越界也都拦，webfetch 放行", async () => {
  const kit = await boot()
  assert.throws(() => kit.toolBefore({ agent: "router", tool: "shell", input: { command: "ls" } }), /无 shell/)
  assert.throws(() => kit.toolBefore({ agent: "router", tool: "websearch", input: { query: "x" } }), /无 websearch/)
  assert.throws(
    () => kit.toolBefore({ agent: "router", tool: "patch", input: { patchText: "*** Update File: README.md\n@@ a\n-a\n+b\n" } }),
    /无落盘权限/,
  )
  // webfetch 不拦：合法用于读已知 URL。
  assert.doesNotThrow(() => kit.toolBefore({ agent: "router", tool: "webfetch", input: { url: "https://example.com" } }))
})

/* ---------------------------------------------------------------------------------------------
 * 改 1：路径判定从"子串"改成 realpath 解析
 *
 * 老写法 `path.includes("/.router/")` 认的是字面，`..` 和软链一穿就过。下面两条打的就是它：
 * 未解析时它们长得像账本路径，解析后落在账本外。
 * ------------------------------------------------------------------------------------------- */
test("permgate 路径①：`..` 逃逸被拒，账本内路径照放", async () => {
  const kit = await boot()
  // 未规范化前以 `.router/` 开头（老实现直接放行），解析后落在 cwd 根。
  assert.throws(
    () => kit.toolBefore({ agent: "router", tool: "write", input: { path: ".router/../escape-router-gate.md" } }),
    /无落盘权限/,
    "`..` 逃逸必须被拒",
  )
  assert.throws(
    () => kit.toolBefore({ agent: "router", tool: "write", input: { path: ".router/docs/../../plugin/router-kit-t.js" } }),
    /无落盘权限/,
    "多级 `..` 也要落到真实位置再判",
  )
  // 正常账本路径：相对、绝对、尚不存在的子目录都放行。
  assert.doesNotThrow(() => kit.toolBefore({ agent: "router", tool: "write", input: { path: ".router/x.md" } }))
  assert.doesNotThrow(() =>
    kit.toolBefore({ agent: "router", tool: "write", input: { path: join(process.cwd(), ".router", "sub", "y.md") } }),
  )
})

test("permgate 路径②：软链/junction 逃逸被拒，且日志写出解析后路径", async () => {
  const kit = await boot()
  // 独占唯一临时根：链接建好到删除之间不再有别的用例在同一棵树上动作（验收时偶发 EBUSY 的来源）。
  const dir = uniqueSweepDir("gate-link")
  const link = join(dir, ".router", "outside")
  try {
    mkdirSync(join(dir, ".router"), { recursive: true })
    try {
      symlinkSync(process.cwd(), link, process.platform === "win32" ? "junction" : "dir")
    } catch (error) {
      // Windows 上非管理员、非开发者模式建不了链接：跳过而不是假装验过。
      assert.ok(["EPERM", "EACCES", "UNKNOWN"].includes(error.code), `unexpected symlink error: ${error.code}`)
      return
    }
    const disguised = join(link, "evil.md") // 字面含 `/.router/`，解析后是 cwd 根
    assert.throws(() => kit.toolBefore({ agent: "router", tool: "write", input: { path: disguised } }), /无落盘权限/)
    // 链接后再 `..`：字面 resolve 会把 `..` 先吃掉、以为还在 .router 里；真实落点是链接目标的父目录。
    // （字符串拼接，不能用 join —— join 会先把 `..` 规范化掉，测不到这条。）
    assert.throws(
      () => kit.toolBefore({ agent: "router", tool: "edit", input: { path: `${link}/../evil.md` } }),
      /无落盘权限/,
      "链接 + `..` 组合必须按链接解析后的父目录判",
    )
    const logged = existsSync(process.env.ROUTER_KIT_T_LOG_FILE)
      ? readFileSync(process.env.ROUTER_KIT_T_LOG_FILE, "utf8")
      : ""
    assert.match(logged, /router gate: edit\/write\/patch outside the ledger/, "拒绝时写一行日志")
    assert.ok(logged.includes("evil.md"), "日志里带上解析后的路径")
  } finally {
    // 链接先拆、整棵树最后删；删除失败（EBUSY/EPERM）重试 3 次，仍失败只留残留，不影响判定。
    await removePathWithRetry(link)
    await removePathWithRetry(dir)
  }
})

/* ---------------------------------------------------------------------------------------------
 * 改 1（收窄）：写盘面只剩 `<cwd>/.router` 与 state 文件本身
 *
 * 老实现把 `dirname(ROUTER_KIT_T_STATE_FILE)` 整个目录当根——生产就是 %TEMP%，等于把整个临时目录
 * 交给 router。下面三条钉住新边界：state 文件放行、它同目录的别的文件被拒、`.router` 里的
 * junction 指回仓库仍被拒。
 * ------------------------------------------------------------------------------------------- */
test("permgate 写盘面①：state 文件本身放行，同目录其它文件被拒且日志写 reason=命中根", async () => {
  const kit = await boot()
  const stateFile = process.env.ROUTER_KIT_T_STATE_FILE
  assert.doesNotThrow(
    () => kit.toolBefore({ agent: "router", tool: "write", input: { path: stateFile } }),
    "state 文件本身必须放行（插件自己写它）",
  )
  const sibling = join(scratch, "not-the-state-file.md")
  const logFile = process.env.ROUTER_KIT_T_LOG_FILE
  const before = existsSync(logFile) ? readFileSync(logFile, "utf8").length : 0
  assert.throws(
    () => kit.toolBefore({ agent: "router", tool: "write", input: { path: sibling } }),
    /无落盘权限/,
    "同目录的其它文件不是写盘面",
  )
  const appended = readFileSync(logFile, "utf8").slice(before)
  assert.match(appended, /reason=命中根/, "被拒原因点名命中旧根（state 文件所在目录）")
  assert.ok(appended.includes("not-the-state-file.md"), "日志里带解析后的路径")
})

test("permgate 写盘面②：`.router` 里的 junction 指回仓库 -> 仍被拒，真账本照放", async () => {
  const kit = await boot()
  const repoDir = process.cwd()
  // 不用 inFreshCwd 的固定目录名：本用例独占唯一临时根，避免与别的用例共用同一棵树。
  const dir = uniqueSweepDir("gate-link-repo")
  mkdirSync(join(dir, ".router"), { recursive: true })
  writeFileSync(join(dir, ".router", "todo.md"), `${TODO_OK.join("\n")}\n`)
  const previous = process.cwd()
  process.chdir(dir)
  try {
    const link = join(dir, ".router", "repolink")
    try {
      symlinkSync(repoDir, link, process.platform === "win32" ? "junction" : "dir")
    } catch (error) {
      assert.ok(["EPERM", "EACCES", "UNKNOWN"].includes(error.code), `unexpected symlink error: ${error.code}`)
      return
    }
    const disguised = join(link, "README.md") // 字面在 .router 下，解析后是仓库根
    assert.throws(() => kit.toolBefore({ agent: "router", tool: "write", input: { path: disguised } }), /无落盘权限/)
    assert.doesNotThrow(() => kit.toolBefore({ agent: "router", tool: "write", input: { path: join(dir, ".router", "ledger.jsonl") } }))
  } finally {
    process.chdir(previous)
    // 链接先拆、整棵树最后删；删除失败（EBUSY/EPERM）重试 3 次，仍失败只留残留，不影响判定。
    await removePathWithRetry(join(dir, ".router", "repolink"))
    await removePathWithRetry(dir)
  }
})

test("permgate 开关：ROUTER_KIT_T_GATE=0 整门关闭，越界 edit / 无表派活都放行", async () => {
  const kit = await boot()
  process.env.ROUTER_KIT_T_GATE = "0"
  try {
    await inFreshCwd("gate-off", undefined, async () => {
      assert.doesNotThrow(() => kit.toolBefore({ agent: "router", tool: "edit", input: { path: "README.md" } }))
      assert.doesNotThrow(() => kit.toolBefore({ agent: "router", tool: "shell", input: { command: "ls" } }))
      assert.doesNotThrow(() => kit.toolBefore({ agent: "router", tool: "subagent", input: { agent: "general" } }))
      assert.doesNotThrow(() => kit.toolBefore({ agent: "router", tool: "subagent", input: { agent: "rt-deep" } }))
    })
  } finally {
    delete process.env.ROUTER_KIT_T_GATE
  }
})

/* ---------------------------------------------------------------------------------------------
 * 改 1（base）：门的 base 来自会话目录，不是 process.cwd()
 *
 * 宿主可能是多会话并存，`process.cwd()` 是进程目录、不是这次会话的目录；拿它当 base 等于把别人的
 * 仓库当自己账本。所以 base 只走 顶层 `ctx.directory` -> `ctx.worktree` -> `ctx.project.directory`
 * -> 预热缓存 -> 全空则拒绝（不再放行）。
 * ------------------------------------------------------------------------------------------- */
/** 一个干净目录（不带 .router），直接当门的 base 用。 */
function baseDir(name) {
  const dir = join(scratch, name)
  mkdirSync(dir, { recursive: true })
  return dir
}

/** 路径比较用：分隔符统一成 `/`，Windows 下大小写也统一（重定向给的可能是正斜杠）。 */
function canonicalish(p) {
  const text = String(p ?? "").replace(/\\/g, "/").replace(/\/{2,}/g, "/")
  return process.platform === "win32" ? text.toLowerCase() : text
}

test("base①：`.router` 目录根本不存在 -> 账本路径放行、缺表也放行", async () => {
  const dir = baseDir("gate-base-no-router")
  const kit = await boot({ directory: dir })
  assert.equal(existsSync(join(dir, ".router")), false, "fixture 里确实没有 .router")
  // 目录不存在按"可创建"处理：.router 及其子目录的写入仍属账本。
  assert.doesNotThrow(() => kit.toolBefore({ agent: "router", sessionID: "base", tool: "write", input: { path: ".router/sessions/base/todo.md" } }))
  assert.doesNotThrow(() =>
    kit.toolBefore({ agent: "router", tool: "write", input: { path: join(dir, ".router", "sub", "deep.md") } }),
  )
  // 表也还不存在：不拒派（否则派不出活就永远没人补表）。
  assert.doesNotThrow(() => kit.toolBefore({ agent: "router", tool: "subagent", input: { agent: "rt-deep" } }))
})

test("base②：`.router` 存在但子目录不存在 -> 仍放行", async () => {
  const dir = baseDir("gate-base-sub")
  mkdirSync(join(dir, ".router"), { recursive: true })
  const kit = await boot({ directory: dir })
  assert.doesNotThrow(() => kit.toolBefore({ agent: "router", tool: "write", input: { path: ".router/sub/x.md" } }))
})

test("base③：`../x.md` 逃出 base -> 拒", async () => {
  const dir = baseDir("gate-base-dotdot")
  const kit = await boot({ directory: dir })
  assert.throws(
    () => kit.toolBefore({ agent: "router", tool: "write", input: { path: "../x.md" } }),
    /无落盘权限/,
    "`..` 必须落到真实位置再判",
  )
})

test("base④：`.router/link -> 仓库`（junction）-> 拒", async () => {
  // 独占唯一临时根（时间戳 + 随机后缀），不跟别的用例共目录：链接存活期间被别的用例/索引器碰到就 EBUSY。
  const dir = uniqueSweepDir("gate-base-junction")
  const link = join(dir, ".router", "link")
  const repo = process.cwd()
  try {
    mkdirSync(join(dir, ".router"), { recursive: true })
    try {
      symlinkSync(repo, link, process.platform === "win32" ? "junction" : "dir")
    } catch (error) {
      assert.ok(["EPERM", "EACCES", "UNKNOWN"].includes(error.code), `unexpected symlink error: ${error.code}`)
      return
    }
    const kit = await boot({ directory: dir })
    assert.throws(
      () => kit.toolBefore({ agent: "router", tool: "write", input: { path: join(link, "README.md") } }),
      /无落盘权限/,
      "字面在 .router 下、解析后是仓库根",
    )
    assert.doesNotThrow(() =>
      kit.toolBefore({ agent: "router", tool: "write", input: { path: join(dir, ".router", "ledger.jsonl") } }),
    )
  } finally {
    // 链接先拆、整棵树最后删；删除失败（EBUSY/EPERM）重试 3 次，仍失败只留残留，不影响判定。
    await removePathWithRetry(link)
    await removePathWithRetry(dir)
  }
})

test("base⑤：%TEMP% 里普通文件 -> 拒；state 文件本身 -> 放行", async () => {
  const dir = baseDir("gate-base-temp")
  const kit = await boot({ directory: dir })
  const ordinary = join(scratch, "temp-ordinary.md")
  assert.throws(
    () => kit.toolBefore({ agent: "router", tool: "write", input: { path: ordinary } }),
    /无落盘权限/,
    "state 文件所在目录不是写盘面",
  )
  assert.doesNotThrow(
    () => kit.toolBefore({ agent: "router", tool: "write", input: { path: process.env.ROUTER_KIT_T_STATE_FILE } }),
    "state 文件本身必须放行（插件自己写它）",
  )
})

test("base⑥：拿不到会话目录 -> 拒绝 + 一行带 sessionID 的日志（不再静默放行）", async () => {
  const kit = await boot({ directory: "" })
  const logFile = process.env.ROUTER_KIT_T_LOG_FILE
  const before = existsSync(logFile) ? readFileSync(logFile, "utf8").length : 0
  assert.throws(
    () => kit.toolBefore({ agent: "router", tool: "write", sessionID: "sess-nobase", input: { path: "README.md" } }),
    /无法确定会话目录/,
    "base 为空意味着门无从判定，必须拒绝（旧版这里是 fail-open，于是读错字段时门等于没装）",
  )
  const appended = readFileSync(logFile, "utf8").slice(before)
  assert.match(appended, /no session directory/, "拒绝要留一行日志")
  assert.match(appended, /sess-nobase/, "日志要带 sessionID")
})

test("base⑦：预热缓存兜底 -- ctx.directory 空时用 prompt 钩子取到的会话目录（顶层 directory）", async () => {
  const kit = await boot({ directory: "" })
  // say 触发 prompt 钩子里的 detached 预热（ctx.session.get 回带顶层 directory 的会话）。
  kit.say("sess-prewarm", "hi")
  await kit.flush()
  assert.doesNotThrow(() => kit.toolBefore({ agent: "router", tool: "write", sessionID: "sess-prewarm", input: { path: ".router/x.md" } }))
  assert.throws(
    () => kit.toolBefore({ agent: "router", tool: "write", sessionID: "sess-prewarm", input: { path: "README.md" } }),
    /无落盘权限/,
    "有缓存 base 时该拦的照样拦",
  )
})

test("base⑧：没有 ctx.location、只有顶层 ctx.directory -> 账本放行、`../x.md` 拒", async () => {
  const dir = baseDir("gate-base-directory")
  const kit = await boot({ directory: dir })
  assert.equal("location" in kit.ctx, false, "宿主没有 location 字段（2.x SDK 契约）")
  assert.doesNotThrow(() => kit.toolBefore({ agent: "router", sessionID: "base", tool: "write", input: { path: ".router/sessions/base/todo.md" } }))
  assert.throws(
    () => kit.toolBefore({ agent: "router", tool: "write", input: { path: "../x.md" } }),
    /无落盘权限/,
    "base 取自 ctx.directory，逃逸照样拦",
  )
})

test("base⑨：ctx.directory 为空、退到顶层 ctx.worktree -> 账本放行、`../x.md` 拒", async () => {
  const dir = baseDir("gate-base-worktree")
  const kit = await boot({ directory: "", worktree: dir })
  assert.doesNotThrow(() => kit.toolBefore({ agent: "router", sessionID: "base", tool: "write", input: { path: ".router/sessions/base/todo.md" } }))
  assert.throws(
    () => kit.toolBefore({ agent: "router", tool: "write", input: { path: "../x.md" } }),
    /无落盘权限/,
    "base 取自 ctx.worktree",
  )
})

test("base⑩：全空且 GATE 未关 -> 拒绝（文案含“无法确定会话目录”）", async () => {
  const kit = await boot({ directory: "" })
  assert.throws(
    () => kit.toolBefore({ agent: "router", tool: "edit", sessionID: "sess-empty", input: { path: ".router/x.md" } }),
    (error) => {
      assert.match(error.message, /无法确定会话目录/)
      assert.match(error.message, /ROUTER_KIT_T_GATE=0/, "文案要给临时放行的开关")
      return true
    },
    "连自身的账本写入都拒——无从判定时宁可拒绝",
  )
})

test("base⑪：全空但 ROUTER_KIT_T_GATE=0 -> 整门关闭，编辑类放行", async () => {
  process.env.ROUTER_KIT_T_GATE = "0"
  try {
    const kit = await boot({ directory: "" })
    assert.doesNotThrow(() =>
      kit.toolBefore({ agent: "router", tool: "edit", sessionID: "sess-empty-off", input: { path: "../x.md" } }),
    )
  } finally {
    delete process.env.ROUTER_KIT_T_GATE
  }
})

test("base⑫：ctx.directory 空、ctx.location.directory 有值 -> 取 location 的值", async () => {
  const dir = baseDir("gate-base-location")
  const kit = await boot({ directory: "", location: { directory: dir } })
  assert.doesNotThrow(
    () => kit.toolBefore({ agent: "router", sessionID: "base", tool: "write", input: { path: ".router/sessions/base/todo.md" } }),
    "base 取自 ctx.location.directory",
  )
  assert.throws(
    () => kit.toolBefore({ agent: "router", tool: "write", input: { path: "../x.md" } }),
    /无落盘权限/,
    "location 给的 base 上逃逸照样拦",
  )
})

test("base⑬：location.directory 空、ctx.worktree 有值 -> 取 worktree", async () => {
  const dir = baseDir("gate-base-location-worktree")
  const kit = await boot({ directory: "", location: { directory: "" }, worktree: dir })
  assert.doesNotThrow(() => kit.toolBefore({ agent: "router", sessionID: "base", tool: "write", input: { path: ".router/sessions/base/todo.md" } }))
  assert.throws(
    () => kit.toolBefore({ agent: "router", tool: "write", input: { path: "../x.md" } }),
    /无落盘权限/,
    "base 取自 ctx.worktree",
  )
})

test("base⑭：ctx 与 location 全空 -> 拒绝文案不变", async () => {
  const kit = await boot({ directory: "", location: { directory: "", worktree: "" } })
  assert.throws(
    () =>
      kit.toolBefore({ agent: "router", tool: "write", sessionID: "sess-empty-loc", input: { path: ".router/x.md" } }),
    (error) => {
      assert.match(error.message, /无法确定会话目录/)
      assert.match(error.message, /ROUTER_KIT_T_GATE=0/)
      return true
    },
    "多认一路 location 不等于全空时放行",
  )
})

test("ctxdump①：ROUTER_KIT_T_CTXDUMP=1 -> 写一次 dump，字段如实、之后不再写", async () => {
  const dir = baseDir("gate-ctxdump")
  const dumpFile = join(scratch, "ctx-dump.json")
  if (existsSync(dumpFile)) unlinkSync(dumpFile)
  __resetForTest()
  const kit = await boot({ directory: "", location: { directory: dir, worktree: null } })
  try {
    // 未开启时绝不落盘。
    kit.toolBefore({ agent: "router", tool: "write", sessionID: "sess-dump-off", input: { path: ".router/x.md" } })
    assert.equal(existsSync(dumpFile), false, "默认关闭，不该写探针")

    process.env.ROUTER_KIT_T_CTXDUMP = "1"
    process.env.ROUTER_KIT_T_CTXDUMP_FILE = dumpFile
    kit.toolBefore({ agent: "router", tool: "write", sessionID: "sess-dump", input: { path: ".router/x.md" } })
    assert.ok(existsSync(dumpFile), "第一次 router 调用后 dump 必须存在")

    const row = JSON.parse(readFileSync(dumpFile, "utf8"))
    assert.equal(row.agent, "router")
    assert.equal(row.tool, "write", "记的是第一次调用的 tool")
    assert.equal(row.sessionID, "sess-dump")
    assert.equal(row.ctxDirectory, "", "键存在但是空串：与「键不存在(null)」区分开")
    assert.equal(row.ctxLocation.directory, dir, "location 只取一层，值如实")
    assert.equal(row.ctxLocation.worktree, null)
    assert.equal(row.ctxWorktree, null)
    assert.equal(row.ctxProject, null, "不存在的对象字段写 null")
    assert.ok(Array.isArray(row.ctxKeys) && row.ctxKeys.includes("location"), "顶层键要列出来")
    assert.ok(Array.isArray(row.eventKeys) && row.eventKeys.includes("input"), "事件键要列出来")
    assert.equal(typeof row.ts, "number")

    // 再调一次：内容仍是第一次那条（tool 没变）。
    kit.toolBefore({ agent: "router", tool: "edit", sessionID: "sess-dump", input: { path: ".router/y.md" } })
    assert.equal(JSON.parse(readFileSync(dumpFile, "utf8")).tool, "write", "探针只写一次")
  } finally {
    delete process.env.ROUTER_KIT_T_CTXDUMP
    delete process.env.ROUTER_KIT_T_CTXDUMP_FILE
    if (existsSync(dumpFile)) unlinkSync(dumpFile)
    __resetForTest()
  }
})

/* ---------------------------------------------------------------------------------------------
 * 改 2：编排表机器校验 -- 派活前 .router/todo.md 里必须有一行对应这一片
 * ------------------------------------------------------------------------------------------- */
test("orch①：没有 .router/todo.md -> 放行（不再死锁），但产出 warn 一行", async () => {
  const logFile = process.env.ROUTER_KIT_T_LOG_FILE
  const kit = await boot()
  const before = existsSync(logFile) ? readFileSync(logFile, "utf8").length : 0
  await inFreshCwd("orch-missing", undefined, async ({ file }) => {
    assert.equal(existsSync(file), false, "fixture 里确实没有 todo.md")
    assert.doesNotThrow(
      () =>
        kit.toolBefore({
          agent: "router",
          tool: "subagent",
          input: { agent: "rt-deep", prompt: "第一片：改门\n可改文件：plugin/router-kit-t.js" },
        }),
      "缺表放行：拒派会把整条流水线锁死（派不出活就永远没人补表）",
    )
    // worker 之间互不派工，非 router 会话不受这条约束。
    assert.doesNotThrow(() => kit.toolBefore({ agent: "rt-deep", tool: "subagent", input: { agent: "rt-visual" } }))
  })
  const appended = readFileSync(logFile, "utf8").slice(before)
  assert.match(appended, /未找到 \.router\/todo\.md，本次放行/, "放行也要留一行 warn，提醒下次补表")
})

test("orch②：表头缺列 -> 拒派并点名缺哪列", async () => {
  const kit = await boot()
  const broken = ["| # | 片 | worker | 依赖 |", TODO_SEP, "| 1 | 改门 | rt-deep | — |"]
  await inFreshCwd("orch-columns", broken, async () => {
    assert.throws(() => kit.toolBefore({ agent: "router", tool: "subagent", input: { agent: "rt-deep" } }), /编排表缺列/)
    assert.throws(
      () => kit.toolBefore({ agent: "router", tool: "subagent", input: { agent: "rt-deep" } }),
      /可改文件、批次/,
      "缺的列名要点出来",
    )
  })
})

test("orch③：表里没有这一片 -> 拒派；有这一行 -> 放行", async () => {
  const kit = await boot()
  await inFreshCwd("orch-rows", TODO_OK, async () => {
    assert.throws(
      () => kit.toolBefore({ agent: "router", tool: "subagent", input: { agent: "rt-oracle", prompt: "第二片：出第二意见" } }),
      /表里没有这一片/,
    )
    assert.doesNotThrow(() => kit.toolBefore({ agent: "router", tool: "subagent", input: { agent: "rt-deep" } }))
    assert.doesNotThrow(() => kit.toolBefore({ agent: "router", tool: "subagent", input: { agent: "rt-verify" } }))
  })
})

test("orch⑦：rt-advisor 的派活豁免编排表门（表还没有它自己的行）", async () => {
  const kit = await boot()
  const logFile = process.env.ROUTER_KIT_T_LOG_FILE
  try {
    await inFreshCwd("orch-rtplan", undefined, async ({ file }) => {
      assert.equal(existsSync(file), false, "fixture 里确实没有 todo.md：表还没产出")
      // 表是 rt-advisor 的产物，出表之前不可能有它的行；门 C 又要求"第 2 次派活前必须派过 rt-advisor"，
      // 不豁免就是死锁。所以缺表 + 无行这两种情况它都必须放行。
      assert.doesNotThrow(
        () => kit.toolBefore(dispatchOf("orch-rtplan", "rt-advisor", "出方案：把这次改动拆成几片")),
        "rt-advisor 豁免编排表门",
      )
      // 同一场景派别的 agent：走原来的缺表 fail-open，放行且不抛。
      assert.doesNotThrow(
        () => kit.toolBefore(dispatchOf("orch-rtplan", "rt-deep", `第一片\n${WITH_FILES}`)),
        "非 rt-advisor 没有豁免，靠缺表 fail-open 放行",
      )
    })
  } finally {
    __resetForTest()
  }
})

test("orch④：「片」为空的行等于没写 -> 拒派；worker 列带括号备注仍能匹配", async () => {
  const kit = await boot()
  const rows = [
    TODO_HEADER,
    TODO_SEP,
    "| 1 |  | rt-deep | plugin/router-kit-t.js | B1 | — |",
    "| 2 | 补测试 | rt-verify（只读验收） | test/*.mjs | B1 | — |",
  ]
  await inFreshCwd("orch-empty-cell", planned(rows), async () => {
    assert.throws(() => kit.toolBefore({ agent: "router", tool: "subagent", input: { agent: "rt-deep" } }), /表里没有这一片/)
    assert.doesNotThrow(() => kit.toolBefore({ agent: "router", tool: "subagent", input: { agent: "rt-verify" } }))
  })
})

test("orch⑤：ROUTER_KIT_T_ORCH_GATE=0 时不校验（无表也放行）", async () => {
  const kit = await boot()
  process.env.ROUTER_KIT_T_ORCH_GATE = "0"
  try {
    await inFreshCwd("orch-gate-off", undefined, async () => {
      assert.doesNotThrow(() => kit.toolBefore({ agent: "router", tool: "subagent", input: { agent: "rt-deep" } }))
    })
  } finally {
    delete process.env.ROUTER_KIT_T_ORCH_GATE
  }
})

test("orch⑥：解析异常（空文件 / 二进制）-> fail-open 放行，只记一行日志", async () => {
  const kit = await boot()
  const logFile = process.env.ROUTER_KIT_T_LOG_FILE
  const before = existsSync(logFile) ? readFileSync(logFile, "utf8").length : 0
  await inFreshCwd("orch-empty", "", async ({ file }) => {
    assert.doesNotThrow(() => kit.toolBefore({ agent: "router", tool: "subagent", input: { agent: "rt-deep" } }), "空文件放行")
    assert.ok(existsSync(file), "fixture 写出来了（空内容）")
  })
  await inFreshCwd("orch-binary", undefined, async ({ file }) => {
    writeFileSync(file, Buffer.from([0x00, 0x01, 0xff, 0xfe, 0x00, 0x7f, 0x00]))
    assert.doesNotThrow(() => kit.toolBefore({ agent: "router", tool: "subagent", input: { agent: "rt-deep" } }), "二进制放行")
  })
  const appended = readFileSync(logFile, "utf8").slice(before)
  assert.match(appended, /orch gate: no table header/, "放行也要留一行日志")
})

/* ---------------------------------------------------------------------------------------------
 * 门 A / 门 B：撞同一文件先串行、依赖未完成不许派
 *
 * 两条门都读同一张编排表，靠 `worker` token 认出"这次派的是哪一片"，所以 fixture 里每片一个不同
 * 的 worker；拒派文案必须能一眼看出是哪一条门拦的（撞文件：/ 依赖未完成：/ 编排表缺列：）。
 * ------------------------------------------------------------------------------------------- */
const todoRow = (id, piece, worker, files, batch, deps = "—") => `| ${id} | ${piece} | ${worker} | ${files} | ${batch} | ${deps} |`

test("fileclash①：同批次可改文件相交 -> 后一片被拒，文案点名两片 + 交集路径 + 怎么改", async () => {
  const kit = await boot()
  const table = [
    TODO_HEADER,
    TODO_SEP,
    todoRow(1, "改插件门", "rt-deep", "`plugin/router-kit-t.js`", "B1"),
    todoRow(2, "补插件测试", "rt-verify", "plugin/router-kit-t.js, test/router-kit-t.test.mjs", "B1"),
  ]
  await inFreshCwd("fileclash-hit", planned(table), async () => {
    assert.doesNotThrow(() => kit.toolBefore({ agent: "router", tool: "subagent", input: { agent: "rt-deep" } }), "先到的那一片放行")
    assert.throws(
      () => kit.toolBefore({ agent: "router", tool: "subagent", input: { agent: "rt-verify" } }),
      (error) => {
        assert.match(error.message, /^未派活（门拒绝，任务未开始）：撞文件：/, "文案前缀点名是哪一条门")
        assert.match(error.message, /#1 改插件门/, "点名先到的那一片")
        assert.match(error.message, /#2 补插件测试/, "点名本片")
        assert.match(error.message, /plugin\/router-kit-t\.js/, "点名交集路径")
        assert.match(error.message, /把两片合并给同一个 worker 串行做完/, "给出串行这条路")
        assert.match(error.message, /排到不同批次/, "给出分批这条路")
        return true
      },
    )
  })
})

test("fileclash②：同批次可改文件不相交 -> 两片都放行", async () => {
  const kit = await boot()
  const table = [
    TODO_HEADER,
    TODO_SEP,
    todoRow(1, "改插件门", "rt-deep", "plugin/router-kit-t.js", "B1"),
    todoRow(2, "补插件测试", "rt-verify", "test/router-kit-t.test.mjs", "B1"),
  ]
  await inFreshCwd("fileclash-clean", planned(table), async () => {
    assert.doesNotThrow(() => kit.toolBefore({ agent: "router", tool: "subagent", input: { agent: "rt-deep" } }))
    assert.doesNotThrow(() => kit.toolBefore({ agent: "router", tool: "subagent", input: { agent: "rt-verify" } }))
  })
})

test("fileclash③：不同批次有交集 -> 放行（门只查同批次）", async () => {
  const kit = await boot()
  const table = [
    TODO_HEADER,
    TODO_SEP,
    todoRow(1, "改插件门", "rt-deep", "plugin/router-kit-t.js", "B1"),
    todoRow(2, "补插件测试", "rt-verify", "plugin/router-kit-t.js", "B2"),
  ]
  await inFreshCwd("fileclash-batch", planned(table), async () => {
    assert.doesNotThrow(() => kit.toolBefore({ agent: "router", tool: "subagent", input: { agent: "rt-deep" } }))
    assert.doesNotThrow(
      () => kit.toolBefore({ agent: "router", tool: "subagent", input: { agent: "rt-verify" } }),
      "排到下一批就是串行的合法解法，不许拦",
    )
  })
})

test("fileclash④：路径分隔符 `\\` 与 `/` 不同 -> 仍判相交", async () => {
  const kit = await boot()
  const table = [
    TODO_HEADER,
    TODO_SEP,
    todoRow(1, "改插件门", "rt-deep", "plugin\\x.js", "B1"),
    todoRow(2, "补插件测试", "rt-verify", "plugin/x.js", "B1"),
  ]
  await inFreshCwd("fileclash-slash", planned(table), async () => {
    assert.throws(
      () => kit.toolBefore({ agent: "router", tool: "subagent", input: { agent: "rt-verify" } }),
      /撞文件：/,
      "反斜杠与斜杠指向同一份文件",
    )
  })
})

test("fileclash⑤：通配 `**` 与 `*` -> 判相交；跨目录的通配不误伤", async () => {
  const kit = await boot()
  const doublestar = [
    TODO_HEADER,
    TODO_SEP,
    todoRow(1, "改插件门", "rt-deep", "plugin/**", "B1"),
    todoRow(2, "补插件测试", "rt-verify", "plugin/router-kit-t.js", "B1"),
  ]
  await inFreshCwd("fileclash-glob-deep", planned(doublestar), async () => {
    assert.throws(() => kit.toolBefore({ agent: "router", tool: "subagent", input: { agent: "rt-verify" } }), /撞文件：/, "`**` 覆盖子目录")
  })
  const single = [
    TODO_HEADER,
    TODO_SEP,
    todoRow(1, "改插件门", "rt-deep", "plugin/*.js", "B1"),
    todoRow(2, "补插件测试", "rt-verify", "plugin/router-kit-t.js", "B1"),
    todoRow(3, "补测试文件", "rt-locator", "test/*.mjs", "B1"),
  ]
  await inFreshCwd("fileclash-glob-single", planned(single), async () => {
    assert.throws(() => kit.toolBefore({ agent: "router", tool: "subagent", input: { agent: "rt-verify" } }), /撞文件：/, "`*` 只在本段内，但同目录同名后缀算撞")
    assert.doesNotThrow(
      () => kit.toolBefore({ agent: "router", tool: "subagent", input: { agent: "rt-locator" } }),
      "test/*.mjs 与 plugin/*.js 不可能撞，不许因为带通配就一律拒",
    )
  })
})

test("depgate①：依赖指向未完成片 -> 拒派，文案点名未完成的片号", async () => {
  const kit = await boot()
  const table = [
    TODO_HEADER,
    TODO_SEP,
    todoRow(1, "改插件门", "rt-deep", "plugin/router-kit-t.js", "B1"),
    todoRow(2, "补插件测试", "rt-verify", "test/router-kit-t.test.mjs", "B1", "#1"),
  ]
  await inFreshCwd("depgate-pending", planned(table), async () => {
    assert.throws(
      () => kit.toolBefore({ agent: "router", tool: "subagent", input: { agent: "rt-verify" } }),
      (error) => {
        assert.match(error.message, /^未派活（门拒绝，任务未开始）：依赖未完成：/, "文案前缀点名是哪一条门")
        assert.match(error.message, /#1(?!\d)/, "点名未完成的依赖片号")
        assert.match(error.message, /#2 补插件测试/, "点名本片")
        return true
      },
    )
  })
})

test("depgate②：依赖片已标完成 / 依赖列为空 -> 放行", async () => {
  const kit = await boot()
  const done = [
    TODO_HEADER,
    TODO_SEP,
    todoRow(1, "改插件门 ✅", "rt-deep", "plugin/router-kit-t.js", "B1"),
    todoRow(2, "补插件测试", "rt-verify", "test/router-kit-t.test.mjs", "B2", "#1"),
  ]
  await inFreshCwd("depgate-done", planned(done), async () => {
    assert.doesNotThrow(() => kit.toolBefore({ agent: "router", tool: "subagent", input: { agent: "rt-verify" } }), "被依赖的片标了 ✅ 就该放行")
  })
  const explicitStatus = [TODO_HEADER.replace("| 依赖 |", "| 依赖 | 状态 |"), "| --- | --- | --- | --- | --- | --- | --- |",
    todoRow(1, "改插件门", "rt-deep", "plugin/router-kit-t.js", "B1").replace(/ \|$/, " | done |"),
    todoRow(2, "补插件测试", "rt-verify", "test/router-kit-t.test.mjs", "B2", "#1").replace(/ \|$/, " | 待办 |")]
  await inFreshCwd("depgate-status", planned(explicitStatus), async () => {
    assert.doesNotThrow(() => kit.toolBefore({ agent: "router", tool: "subagent", input: { agent: "rt-verify" } }), "有状态列就按状态列判")
  })
})

test("门A/B fail-open：缺表 / 解析失败 / 依赖片号查不到 -> 放行 + warn，绝不抛", async () => {
  const kit = await boot()
  const logFile = process.env.ROUTER_KIT_T_LOG_FILE
  const before = existsSync(logFile) ? readFileSync(logFile, "utf8").length : 0
  await inFreshCwd("plan-missing", undefined, async () => {
    assert.doesNotThrow(() => kit.toolBefore({ agent: "router", tool: "subagent", input: { agent: "rt-deep" } }), "缺表放行")
  })
  await inFreshCwd("plan-binary", undefined, async ({ file }) => {
    writeFileSync(file, Buffer.from([0x00, 0x01, 0xff, 0xfe, 0x00, 0x7f, 0x00]))
    assert.doesNotThrow(() => kit.toolBefore({ agent: "router", tool: "subagent", input: { agent: "rt-deep" } }), "解析失败放行")
  })
  const unknownDep = [
    TODO_HEADER,
    TODO_SEP,
    todoRow(1, "改插件门", "rt-deep", "plugin/router-kit-t.js", "B1"),
    todoRow(2, "补插件测试", "rt-verify", "test/router-kit-t.test.mjs", "B2", "#9"),
  ]
  await inFreshCwd("plan-unknown-dep", planned(unknownDep), async () => {
    assert.doesNotThrow(() => kit.toolBefore({ agent: "router", tool: "subagent", input: { agent: "rt-verify" } }), "依赖片号查不到 -> 判断不了，放行")
  })
  const appended = readFileSync(logFile, "utf8").slice(before)
  assert.match(appended, /未找到 \.router\/todo\.md，本次放行/, "缺表留 warn")
  assert.match(appended, /file clash gate: .*passing the dispatch through/, "缺表也要留一行日志（撞文件门）")
  assert.match(appended, /dep gate: .*passing the dispatch through/, "缺表也要留一行日志（依赖门）")
  assert.match(appended, /依赖 #9 在编排表里找不到对应行/, "依赖片号查不到要说清判断不了")
})

test("门A/B 开关：ROUTER_KIT_T_FILE_CLASH=0 / ROUTER_KIT_T_DEP_GATE=0 各自独立关", async () => {
  const kit = await boot()
  const table = [
    TODO_HEADER,
    TODO_SEP,
    todoRow(1, "改插件门", "rt-deep", "plugin/router-kit-t.js", "B1"),
    todoRow(2, "补插件测试", "rt-verify", "plugin/router-kit-t.js", "B1", "#1"),
  ]
  await inFreshCwd("plan-switches", planned(table), async () => {
    const prefix = (error, expected) => {
      // 门拒文案自带统一前缀（未派活…）；这里看的是前缀之后那一段，才验得出是哪一条门。
      const text = String(error.message).replace(/^未派活（门拒绝，任务未开始）：/, "")
      assert.ok(text.startsWith(expected), `文案前缀应是「${expected}」，实际：${error.message}`)
      return true
    }
    process.env.ROUTER_KIT_T_FILE_CLASH = "0"
    try {
      assert.throws(() => kit.toolBefore({ agent: "router", tool: "subagent", input: { agent: "rt-verify" } }), (error) =>
        prefix(error, "依赖未完成："), "关掉撞文件门，依赖门照拦")
    } finally {
      delete process.env.ROUTER_KIT_T_FILE_CLASH
    }
    process.env.ROUTER_KIT_T_DEP_GATE = "0"
    try {
      assert.throws(() => kit.toolBefore({ agent: "router", tool: "subagent", input: { agent: "rt-verify" } }), (error) =>
        prefix(error, "撞文件："), "关掉依赖门，撞文件门照拦")
    } finally {
      delete process.env.ROUTER_KIT_T_DEP_GATE
    }
  })
})

/* --- 本片定位（2026-12-01 修：撞文件门 / 依赖门在多片表里退化为放行） ------------------------
 * 旧实现靠「表里『片』列的文本 vs prompt 首行」定位本片；实际派活时 prompt 首行是纪律句
 * （`[exec] 只读核查，不改任何文件。`），永远对不上，于是两道门 fail-open。现在按**行序**定位：
 * 唯一行 / 第一个未标完成的行。下面四条盯这件事，日志里的「表内第 N 行 + 依据」是定位结果的实证。
 * ------------------------------------------------------------------------------------------- */
/** 实测那条 prompt：首行是纪律句，与「片」列永远对不上；第二行才带门 D 要的「可改文件」。 */
const SLICE_PROMPT = "[exec] 只读核查，不改任何文件。\n可改文件：见编排表「可改文件」列"

test("slicelocate①：该 worker 只有一行 -> 定位到它，撞文件判断照常生效（跨片交集应拒）", async () => {
  const kit = await boot()
  const logFile = process.env.ROUTER_KIT_T_LOG_FILE
  const before = existsSync(logFile) ? readFileSync(logFile, "utf8").length : 0
  const table = [
    TODO_HEADER,
    TODO_SEP,
    todoRow(1, "改门路径判定", "rt-locator", "plugin/router-kit-t.js", "B1"),
    todoRow(2, "补测试", "rt-deep", "plugin/router-kit-t.js", "B1"),
  ]
  await inFreshCwd("slicelocate-only", planned(table), async () => {
    assert.throws(
      () => kit.toolBefore({ agent: "router", tool: "subagent", input: { agent: "rt-deep", prompt: SLICE_PROMPT } }),
      (error) => {
        assert.match(error.message, /^未派活（门拒绝，任务未开始）：撞文件：/, "唯一行也要真的判一遍交集")
        assert.match(error.message, /#1 改门路径判定/, "点名先到的那一片")
        assert.match(error.message, /#2 补测试/, "点名本片")
        return true
      },
    )
  })
  const appended = readFileSync(logFile, "utf8").slice(before)
  assert.match(appended, /file clash gate: rt-deep -> #2 补测试（表内第 3 行，依据=唯一行）/, "定位依据要写进日志")
})

test("slicelocate②：该 worker 多行、第一行未完成 -> 定位到第一行", async () => {
  const kit = await boot()
  const logFile = process.env.ROUTER_KIT_T_LOG_FILE
  const before = existsSync(logFile) ? readFileSync(logFile, "utf8").length : 0
  // rt-deep 两行：第 1 行 b.js（本片），第 2 行 a.js。若错选第 2 行就会与 rt-verify 的 a.js 撞上。
  const table = [
    TODO_HEADER,
    TODO_SEP,
    todoRow(1, "占位", "rt-verify", "plugin/a.js", "B1"),
    todoRow(2, "改插件门", "rt-deep", "plugin/b.js", "B1"),
    todoRow(3, "改安装器面板", "rt-deep", "plugin/a.js", "B1"),
  ]
  const dispatch = { agent: "router", tool: "subagent", input: { agent: "rt-deep", prompt: SLICE_PROMPT } }
  await inFreshCwd("slicelocate-first-pending", planned(table), async () => {
    assert.doesNotThrow(() => kit.toolBefore(dispatch), "第一行未完成：本片是它，前面没有相交的片")
  })
  assert.match(
    readFileSync(logFile, "utf8").slice(before),
    /file clash gate: rt-deep -> #2 改插件门（表内第 3 行，依据=第一个未完成）/,
    "prompt 首行对不上也照样定位到第一行",
  )
})

test("slicelocate③：该 worker 多行、第一行已标 ✅ -> 定位到第二行", async () => {
  const kit = await boot()
  const logFile = process.env.ROUTER_KIT_T_LOG_FILE
  const before = existsSync(logFile) ? readFileSync(logFile, "utf8").length : 0
  // 若错选已完成的第 1 行（b.js）-> 前面没有相交 -> 放行；正确选第 2 行（a.js）才会撞上 rt-verify。
  const table = [
    TODO_HEADER,
    TODO_SEP,
    todoRow(1, "占位", "rt-verify", "plugin/a.js", "B1"),
    todoRow(2, "改插件门 ✅", "rt-deep", "plugin/b.js", "B1"),
    todoRow(3, "改安装器面板", "rt-deep", "plugin/a.js", "B1"),
  ]
  await inFreshCwd("slicelocate-second", planned(table), async () => {
    assert.throws(
      () => kit.toolBefore({ agent: "router", tool: "subagent", input: { agent: "rt-deep", prompt: SLICE_PROMPT } }),
      (error) => {
        assert.match(error.message, /^未派活（门拒绝，任务未开始）：撞文件：/, "跳过了已完成的第一行，用第二行判交集")
        assert.match(error.message, /#3 改安装器面板/, "本片是第二行")
        return true
      },
    )
  })
  assert.match(
    readFileSync(logFile, "utf8").slice(before),
    /file clash gate: rt-deep -> #3 改安装器面板（表内第 4 行，依据=第一个未完成）/,
    "完成的第 1 行被跳过",
  )
})

test("slicelocate④：该 worker 所有行都已完成 -> 撞文件门拒派", async () => {
  const kit = await boot()
  const logFile = process.env.ROUTER_KIT_T_LOG_FILE
  const before = existsSync(logFile) ? readFileSync(logFile, "utf8").length : 0
  const table = [
    TODO_HEADER,
    TODO_SEP,
    todoRow(1, "改插件门 ✅", "rt-deep", "plugin/router-kit-t.js", "B1"),
    todoRow(2, "改安装器面板 [x]", "rt-deep", "plugin/router-kit-t.js", "B1"),
  ]
  await inFreshCwd("slicelocate-all-done", planned(table), async () => {
    assert.throws(
      () => kit.toolBefore({ agent: "router", tool: "subagent", input: { agent: "rt-deep", prompt: SLICE_PROMPT } }),
      (error) => {
        assert.match(error.message, /^未派活（门拒绝，任务未开始）：撞文件：/)
        assert.match(error.message, /都已标记完成/)
        return true
      },
    )
  })
  const appended = readFileSync(logFile, "utf8").slice(before)
  assert.match(appended, /file clash gate: rt-deep all-done -- dispatch rejected/)
})

test("slicelocate⑤：worker 在表里没有行 -> 撞文件门拒派", async () => {
  const kit = await boot()
  process.env.ROUTER_KIT_T_ORCH_GATE = "0"
  const table = [TODO_HEADER, TODO_SEP, todoRow(1, "只读定位", "rt-locator", "—", "B1")]
  try {
    await inFreshCwd("slicelocate-no-row", planned(table), async () => {
      assert.throws(
        () => kit.toolBefore({ agent: "router", tool: "subagent", input: { agent: "rt-deep", prompt: SLICE_PROMPT } }),
        (error) => {
          assert.match(error.message, /^未派活（门拒绝，任务未开始）：撞文件：/)
          assert.match(error.message, /没有 rt-deep 的行/)
          return true
        },
      )
    })
  } finally {
    delete process.env.ROUTER_KIT_T_ORCH_GATE
    __resetForTest()
  }
})

/* ---------------------------------------------------------------------------------------------
 * 门 C / 门 D：多片任务必须先出方案（表里有 rt-advisor 行）、派活必须写「可改文件」清单
 *
 * 门 C 只看 `.router/todo.md`，不记内存里的派活次数：进程重启不丢状态，也不会把上一件事的派活
 * 次数算到这一件头上。门 D 只看 prompt 文本，与表无关。四条门（缺列 / 撞文件 / 依赖未完成 /
 * 没先规划 / 缺可改文件）的文案前缀必须各认各的，最后一条用例专门盯这件事。
 * ------------------------------------------------------------------------------------------- */
/** 带 rt-advisor 行的一张多片表：rt-advisor 只读、不写文件，可改文件列写占位符。 */
const PLAN_TABLE = [
  TODO_HEADER,
  TODO_SEP,
  todoRow(1, "出方案", "rt-advisor", "—", "B0"),
  todoRow(2, "改插件门", "rt-deep", "plugin/router-kit-t.js", "B1"),
  todoRow(3, "补插件测试", "rt-verify", "test/router-kit-t.test.mjs", "B2"),
]
/** 同样多片、却没有 rt-advisor 那一行：门 C 要拒的就是这种表。 */
const NO_PLAN_TABLE = [
  TODO_HEADER,
  TODO_SEP,
  todoRow(1, "改插件门", "rt-deep", "plugin/router-kit-t.js", "B1"),
  todoRow(2, "补插件测试", "rt-verify", "test/router-kit-t.test.mjs", "B2"),
]
/** 单片任务：只有一行，不需要先出方案。 */
const ONE_SLICE_TABLE = [TODO_HEADER, TODO_SEP, todoRow(1, "改插件门", "rt-deep", "plugin/router-kit-t.js", "B1")]
const dispatchOf = (sessionID, agent, prompt) => ({
  agent: "router",
  tool: "subagent",
  sessionID,
  input: { agent, prompt: /^\s*\[(?:exec|verify|plan)\]/i.test(String(prompt ?? "")) ? prompt : `[exec] ${prompt ?? ""}` },
})
const WITH_FILES = "可改文件：plugin/router-kit-t.js；清单外不要动"

test("多表显式派工身份绑定及真派重读", async () => {
  const id = "multi-table-identity"
  const kit = await boot({ sessions: [{ id, agent: "router" }] })
  try {
    await inFreshCwd(id, undefined, async () => {
      const table = (rows) => [TODO_HEADER, TODO_SEP, ...rows]
      const old = table([todoRow(1, "旧方案", "rt-advisor", "—", "B0"), todoRow(2, "旧工作", "rt-deep", "old.js", "B1")])
      const current = table([todoRow(3, "当前工作", "rt-deep", "new.js", "B1"), todoRow(4, "复查", "rt-verify", "—", "B2")])
      const input = { agent: "rt-deep", prompt: "[exec] #3 当前工作\n正文引用 #2\n可改文件：new.js" }
      const put = (a, b) => writeScopedTodo(id, [...a, "", "另一张表", ...b])
      put(old, current)
      assert.match(preflightOf(kit, id, input).rejection, /没先规划/)
      assert.throws(() => kit.toolBefore({ ...dispatchOf(id, input.agent, input.prompt), fixtureExact: true }), /没先规划/)
      const planned = table([todoRow(5, "新方案", "rt-advisor", "—", "B0"), ...current.slice(2)])
      put(old, planned)
      assert.equal(preflightOf(kit, id, input).ok, true)
      const wrong = { ...input, prompt: input.prompt.replace("#3", "#99") }
      const assertSameReject = (candidate, reason) => {
        const checked = preflightOf(kit, id, candidate)
        assert.equal(checked.ok, false, reason)
        assert.throws(
          () => kit.toolBefore({ ...dispatchOf(id, candidate.agent, candidate.prompt), fixtureExact: true }),
          (error) => error.message === checked.rejection,
          `${reason}: 预检与硬门逐字一致`,
        )
      }
      assertSameReject(wrong, "错号必须拒绝")
      const ambiguous = { ...input, prompt: "[exec] 当前工作\n正文引用 #3\n可改文件：new.js" }
      assertSameReject(ambiguous, "仅正文引用编号不得绑定，必须拒绝歧义")
      const duplicate = table([todoRow(3, "重复", "rt-deep", "old.js", "B1")])
      put(duplicate, planned)
      assertSameReject(input, "跨表重号必须拒绝")
      put(old, planned)
      assert.equal(preflightOf(kit, id, input).ok, true)
      const single = table([todoRow(6, "单表方案", "rt-advisor", "—", "B0"), todoRow(7, "单表工作", "rt-deep", "new.js", "B1")])
      writeScopedTodo(id, single)
      const legacyInput = { ...input, prompt: "[exec] 兼容单表旧格式，不写片号\n可改文件：new.js" }
      assert.equal(preflightOf(kit, id, legacyInput).ok, true, "单表仍兼容无显式片号派工")
      assert.doesNotThrow(() => kit.toolBefore({ ...dispatchOf(id, legacyInput.agent, legacyInput.prompt), fixtureExact: true }))
      put(old, current)
      assert.throws(() => kit.toolBefore({ ...dispatchOf(id, input.agent, input.prompt), fixtureExact: true }), /没先规划/)
    })
  } finally { __resetForTest() }
})

test("self-plan 默认自动允许明确的本地文档两片", async () => {
  const old = process.env.ROUTER_KIT_T_SELF_PLAN
  delete process.env.ROUTER_KIT_T_SELF_PLAN
  const id = "auto-docs"
  const kit = await boot({ sessions: [{ id, agent: "router" }] })
  try {
    await inFreshCwd("auto-docs", undefined, async ({ dir }) => {
      const file = `${dir.replace(/\\/g, "/")}/README.md`
      writeScopedTodo(id, [TODO_HEADER, TODO_SEP, todoRow(1, "修改 README 文档错别字", "rt-deep", file, "B1"), todoRow(2, "复查 README 文档示例", "rt-verify", file, "B2")])
      await kit.say(id, `修改 ${file} 文档错别字并复查示例`)
      await flush()
      const input = { agent: "rt-deep", prompt: `[exec] #1 修改 README 文档错别字\n可改文件：${file}` }
      assert.equal(preflightOf(kit, id, input).ok, true)
      assert.doesNotThrow(() => kit.toolBefore({ ...dispatchOf(id, input.agent, input.prompt), fixtureExact: true }))
      await kit.say(id, `修改 ${file} 文档错别字并格式化磁盘`)
      await flush()
      assertSelfPlanDispatch(kit, id, input)
    })
  } finally {
    if (old === undefined) delete process.env.ROUTER_KIT_T_SELF_PLAN
    else process.env.ROUTER_KIT_T_SELF_PLAN = old
    __resetForTest()
  }
})

test("self-plan 自动白名单覆盖续派、未知动作及预检后变更", async () => {
  const old = process.env.ROUTER_KIT_T_SELF_PLAN
  try {
    for (const mode of [undefined, "auto"]) {
      if (mode === undefined) delete process.env.ROUTER_KIT_T_SELF_PLAN
      else process.env.ROUTER_KIT_T_SELF_PLAN = mode
      const id = `auto-flow-${mode ?? "default"}`
      const child = `${id}-child`
      const kit = await boot({ sessions: [{ id, agent: "router" }, { id: child, agent: "rt-deep", parentID: id }] })
      let callSeq = 0
      const dispatch = (input) => ({ ...dispatchOf(id, input.agent, input.prompt), fixtureExact: true, callID: `${id}-${++callSeq}` })
      await inFreshCwd(id, undefined, async ({ dir }) => {
        const file = `${dir.replace(/\\/g, "/")}/README.md`
        const table = (first = "修改 README 文档错别字", second = "复查 README 文档示例", path = file) => [TODO_HEADER, TODO_SEP, todoRow(1, first, "rt-deep", path, "B1"), todoRow(2, second, "rt-verify", path, "B2")]
        const first = { agent: "rt-deep", prompt: `[exec] #1 修改 README 文档错别字\n可改文件：${file}` }
        const second = { agent: "rt-verify", prompt: `[verify] #2 复查 README 文档示例\n可改文件：${file}` }
        const allow = (input) => {
          assert.equal(preflightOf(kit, id, input).ok, true)
          assert.doesNotThrow(() => kit.toolBefore(dispatch(input)))
        }
        writeScopedTodo(id, table())
        await kit.say(id, `修改 ${file} 文档错别字并复查示例`)
        await flush()
        allow(first)
        await kit.say(child, `修改 ${file} 文档错别字并复查示例`)
        await flush()
        writeScopedTodo(child, table())
        assertSelfPlanDispatch(kit, child, first)
        writeScopedTodo(id, table("修改 README 文档错别字 ✅"))
        allow(second)
        writeScopedTodo(id, table())
        await kit.say(id, `修改 ${file} 文档错别字并复查示例并格式化磁盘`)
        await flush()
        assertSelfPlanDispatch(kit, id, first)
        await kit.say(id, `修改 ${file} 文档错别字并复查示例`)
        await flush()
        writeScopedTodo(id, table("修改 README 文档错别字并格式化磁盘"))
        assertSelfPlanDispatch(kit, id, first)
        writeScopedTodo(id, table())
        assertSelfPlanDispatch(kit, id, { ...first, prompt: `${first.prompt}\n格式化磁盘` })
        assert.equal(preflightOf(kit, id, first).ok, true)
        writeScopedTodo(id, table("修改 README 文档错别字并格式化磁盘"))
        assert.throws(() => kit.toolBefore(dispatch(first)), /没先规划：/)
        writeScopedTodo(id, table())
        assert.equal(preflightOf(kit, id, first).ok, true)
        assertSelfPlanDispatch(kit, id, { ...first, prompt: first.prompt.replace(file, `${dir.replace(/\\/g, "/")}/../outside.md`) })
        writeScopedTodo(id, table("修改 README 文档错别字 ✅", "复查 README 文档示例", "—"))
        allow(second)
      })
      __resetForTest()
    }
  } finally {
    if (old === undefined) delete process.env.ROUTER_KIT_T_SELF_PLAN
    else process.env.ROUTER_KIT_T_SELF_PLAN = old
    __resetForTest()
  }
})

test("self-plan 正式角色两片续派只读复查", async () => {
  const old = process.env.ROUTER_KIT_T_SELF_PLAN
  delete process.env.ROUTER_KIT_T_SELF_PLAN
  const id = "auto-official-roles"
  const child = `${id}-child`
  const kit = await boot({ sessions: [{ id, agent: "router" }, { id: child, agent: "rt-builder", parentID: id }] })
  try {
    await inFreshCwd(id, undefined, async ({ dir }) => {
      const file = `${dir.replace(/\\/g, "/")}/README.md`
      const table = (done = "") => [TODO_HEADER, TODO_SEP, todoRow(1, `修正 README.md 错别字${done}`, "rt-builder", file, "B1"), todoRow(2, "复查 README.md 示例", "rt-verifier", "—", "B2")]
      const first = { agent: "rt-builder", prompt: `[exec] #1 修正 README.md 错别字\n预算 12 分钟\n可改文件：${file}` }
      const review = { agent: "rt-verifier", prompt: "[verify] #2 复查 README.md 示例\n预算 3 分钟\n可改文件：无" }
      const allow = (input, callID) => {
        assert.equal(preflightOf(kit, id, input).ok, true)
        assert.doesNotThrow(() => kit.toolBefore({ ...dispatchOf(id, input.agent, input.prompt), fixtureExact: true, callID }))
      }
      writeScopedTodo(id, table())
      await kit.say(id, "修正 README.md 错别字，复查 README.md 示例")
      await flush()
      allow(first, `${id}-first`)
      await kit.say(child, "首片完成")
      await flush()
      writeScopedTodo(id, table(" ✅"))
      allow(review, `${id}-review`)
      await kit.say(id, "修正 README.md 错别字，复查 README.md 示例并格式化磁盘")
      await flush()
      assertSelfPlanDispatch(kit, id, review)
    })
  } finally {
    if (old === undefined) delete process.env.ROUTER_KIT_T_SELF_PLAN
    else process.env.ROUTER_KIT_T_SELF_PLAN = old
    __resetForTest()
  }
})

test("self-plan 文档绑定、只读复查及元数据边界", async () => {
  const old = process.env.ROUTER_KIT_T_SELF_PLAN
  delete process.env.ROUTER_KIT_T_SELF_PLAN
  const id = "auto-doc-boundaries"
  const kit = await boot({ sessions: [{ id, agent: "router" }] })
  try {
    await inFreshCwd(id, undefined, async ({ dir }) => {
      const file = `${dir.replace(/\\/g, "/")}/README.md`
      const table = (firstFile = file, reviewFile = "—", first = "修正 README.md 错别字", second = "复查 README.md 示例", reviewer = "rt-verify") => [
        TODO_HEADER, TODO_SEP, todoRow(1, first, "rt-deep", firstFile, "B1"), todoRow(2, second, reviewer, reviewFile, "B2"),
      ]
      const first = { agent: "rt-deep", prompt: `[exec] #1 预算 12 分钟。修正 README.md 错别字\n可改文件：${file}` }
      const review = { agent: "rt-verify", prompt: `[verify] #2 预算 3 分钟。复查 README.md 示例\n可改文件：—` }
      const reject = (input) => assertSelfPlanDispatch(kit, id, input)
      await kit.say(id, "修正 README.md 错别字，复查 README.md 示例")
      await flush()
      writeScopedTodo(id, table())
      assert.equal(preflightOf(kit, id, first).ok, true)
      assert.equal(preflightOf(kit, id, review).ok, true)
      assert.doesNotThrow(() => kit.toolBefore({ ...dispatchOf(id, review.agent, review.prompt), fixtureExact: true, callID: `${id}-review` }))
      reject({ ...first, prompt: `${first.prompt}\n可改文件：${file}` })
      reject({ ...first, prompt: first.prompt.replace("预算 12 分钟", "预算 12 分钟并格式化磁盘") })
      reject({ ...first, prompt: first.prompt.replace(file, `${file} 格式化磁盘`) })
      reject({ ...first, prompt: first.prompt.replace(file, `${dir.replace(/\\/g, "/")}/../outside.md`) })
      writeScopedTodo(id, table("—"))
      reject(first)
      writeScopedTodo(id, table(file, "—", "修正 README.md 错别字 ✅", "复查 README.md 示例", "rt-deep"))
      reject({ ...review, agent: "rt-deep" })
      writeScopedTodo(id, table(file, "—", "修正 README.md 错别字并格式化磁盘 ✅"))
      reject(first)
      writeScopedTodo(id, table(file, `${dir.replace(/\\/g, "/")}/other.md`))
      reject(first)
      writeScopedTodo(id, table())
      await kit.say(id, "修正 README.md 错别字，复查 other.md 示例")
      await flush()
      reject(first)
      await kit.say(id, "修正 guide.md 错别字，复查 guide.md 示例")
      await flush()
      writeScopedTodo(id, table("guide.md", "—", "修正 guide.md 错别字", "复查 guide.md 示例"))
      assert.equal(preflightOf(kit, id, { agent: "rt-deep", prompt: "[exec] #1 修正 guide.md 错别字\n可改文件：guide.md" }).ok, true)
    })
  } finally {
    if (old === undefined) delete process.env.ROUTER_KIT_T_SELF_PLAN
    else process.env.ROUTER_KIT_T_SELF_PLAN = old
    __resetForTest()
  }
})

test("self-plan 未知普通动作与只读复查边界", async (t) => {
  const old = process.env.ROUTER_KIT_T_SELF_PLAN
  delete process.env.ROUTER_KIT_T_SELF_PLAN
  try {
    for (const scenario of ["original", "table", "prompt", "review", "review-extra", "review-writer"]) {
      await t.test(scenario, async () => {
        const id = `auto-extra-boundary-${scenario}`
        const kit = await boot({ sessions: [{ id, agent: "router" }] })
        try {
          await inFreshCwd(id, undefined, async ({ dir }) => {
            const file = `${dir.replace(/\\/g, "/")}/README.md`
            const firstTitle = `修改 README.md 错别字${scenario === "table" ? "并生成二维码" : ""}`
            const reviewer = scenario === "review-writer" ? "rt-builder" : "rt-verifier"
            const completed = ["review", "review-extra", "review-writer"].includes(scenario)
            writeScopedTodo(id, [TODO_HEADER, TODO_SEP, todoRow(1, `${firstTitle}${completed ? " ✅" : ""}`, "rt-builder", file, "B1"), todoRow(2, "复查 README.md 示例", reviewer, "—", "B2")])
            await kit.say(id, `修改 README.md 错别字并复查 README.md 示例${scenario === "original" ? "并生成二维码" : ""}`)
            await flush()
            const first = { agent: "rt-builder", prompt: `[exec] #1 修改 README.md 错别字${scenario === "prompt" ? "并生成二维码" : ""}\n预算 12 分钟\n可改文件：${file}` }
            const review = { agent: reviewer, prompt: `[verify] #2 复查 README.md 示例${scenario === "review-extra" ? "并修改 README.md 错别字" : ""}\n预算 3 分钟\n可改文件：无` }
            if (scenario === "review") {
              assert.equal(preflightOf(kit, id, review).ok, true)
              assert.doesNotThrow(() => kit.toolBefore({ ...dispatchOf(id, review.agent, review.prompt), fixtureExact: true, callID: `${id}-review` }))
            } else {
              assertSelfPlanDispatch(kit, id, completed ? review : first)
            }
          })
        } finally {
          __resetForTest()
        }
      })
    }
  } finally {
    if (old === undefined) delete process.env.ROUTER_KIT_T_SELF_PLAN
    else process.env.ROUTER_KIT_T_SELF_PLAN = old
    __resetForTest()
  }
})

test("self-plan 历史 advisor 表不能为本轮部署背书", async () => {
  const id = "auto-history-deploy"
  const kit = await boot({ sessions: [{ id, agent: "router" }] })
  await inFreshCwd("auto-history-deploy", undefined, async ({ dir }) => {
    const file = `${dir.replace(/\\/g, "/")}/README.md`
    writeScopedTodo(id, [TODO_HEADER, TODO_SEP, todoRow(10, "部署安装", "rt-deep", file, "B1"), todoRow(11, "验证部署", "rt-verify", file, "B2"), "", "历史任务", ...PLAN_TABLE])
    await kit.say(id, "部署安装最新版本")
    await flush()
    assertSelfPlanDispatch(kit, id, { agent: "rt-deep", prompt: `[exec] #10 部署安装\n可改文件：${file}` })
  })
  __resetForTest()
})

test("self-plan：可信主 router 与独立标记同时存在时预检及硬门放行", async () => {
  const old = process.env.ROUTER_KIT_T_SELF_PLAN
  process.env.ROUTER_KIT_T_SELF_PLAN = "1"
  const sessionID = "self-plan-root"
  const kit = await boot({ sessions: [{ id: sessionID, agent: "router" }] })
  try {
    await inFreshCwd("self-plan-root", undefined, async () => {
      writeScopedTodo(sessionID, [...NO_PLAN_TABLE, "", "<!-- router-kit-t:planner=router -->"])
      await kit.say(sessionID, "开始")
      await flush()
      const input = { agent: "rt-deep", prompt: `[exec] 第一片\n${WITH_FILES}` }
      assert.equal(preflightOf(kit, sessionID, input).ok, true)
      assert.doesNotThrow(() => kit.toolBefore(dispatchOf(sessionID, input.agent, input.prompt)))
    })
  } finally {
    if (old === undefined) delete process.env.ROUTER_KIT_T_SELF_PLAN
    else process.env.ROUTER_KIT_T_SELF_PLAN = old
    __resetForTest()
  }
})

const SELF_PLAN_MARK = "<!-- router-kit-t:planner=router -->"
const SELF_PLAN_INPUT = { agent: "rt-deep", prompt: `[exec] 第一片\n${WITH_FILES}` }

test("self-plan：混合大小写会话 ID 的物理路径对称规范化放行，身份比较仍区分大小写", async () => {
  const old = process.env.ROUTER_KIT_T_SELF_PLAN
  const sessionID = "ses_SelfPlan-MixedCase-31"
  const aliasID = sessionID.toLowerCase()
  try {
    delete process.env.ROUTER_KIT_T_SELF_PLAN
    const kit = await boot({ sessions: [{ id: sessionID, agent: "router" }] })
    await inFreshCwd("self-plan-mixed-case", undefined, async () => {
      writeScopedTodo(sessionID, [...NO_PLAN_TABLE, "", SELF_PLAN_MARK])
      writeScopedTodo(aliasID, [...NO_PLAN_TABLE, "", SELF_PLAN_MARK])
      await kit.say(sessionID, "开始")
      await flush()
      // 默认关闭：有标记也必须拒绝。
      assertSelfPlanDispatch(kit, sessionID)
      // 显式开启：合法根 + 独立标记 + 混合大小写 ID，预检与硬门两个入口都放行。
      process.env.ROUTER_KIT_T_SELF_PLAN = "1"
      assert.equal(preflightOf(kit, sessionID, SELF_PLAN_INPUT).ok, true)
      assert.doesNotThrow(() => kit.toolBefore(dispatchOf(sessionID, SELF_PLAN_INPUT.agent, SELF_PLAN_INPUT.prompt)))
      // 仅大小写不同的另一个身份不能借用已确认的身份。
      assertSelfPlanDispatch(kit, aliasID)
    })

    process.env.ROUTER_KIT_T_SELF_PLAN = "1"
    const linkedKit = await boot({ sessions: [{ id: sessionID, agent: "router" }] })
    await inFreshCwd("self-plan-mixed-case-link", undefined, async ({ dir }) => {
      const external = join(dir, "outside-sessions")
      mkdirSync(join(external, sessionID), { recursive: true })
      writeFileSync(join(external, sessionID, "todo.md"), `${NO_PLAN_TABLE.join("\n")}\n\n${SELF_PLAN_MARK}\n`)
      try {
        symlinkSync(external, join(dir, ".router", "sessions"), process.platform === "win32" ? "junction" : "dir")
      } catch (error) {
        assert.ok(["EPERM", "EACCES", "UNKNOWN"].includes(error.code), `unexpected symlink error: ${error.code}`)
        return
      }
      await linkedKit.say(sessionID, "开始")
      await flush()
      assertSelfPlanDispatch(linkedKit, sessionID)
    })
  } finally {
    if (old === undefined) delete process.env.ROUTER_KIT_T_SELF_PLAN
    else process.env.ROUTER_KIT_T_SELF_PLAN = old
    __resetForTest()
  }
})
function assertSelfPlanDispatch(kit, sessionID, input = SELF_PLAN_INPUT) {
  assert.match(preflightOf(kit, sessionID, input).rejection, /没先规划：/, `${sessionID} 预检拒绝`)
  assert.throws(() => kit.toolBefore({ ...dispatchOf(sessionID, input.agent, input.prompt), fixtureExact: true }), /没先规划：/, `${sessionID} 硬门拒绝`)
}

test("self-plan 反例：开关只认显式 1，子会话与伪造/链接标记均不豁免", async () => {
  const old = { env: process.env.ROUTER_KIT_T_SELF_PLAN, plan: process.env.ROUTER_KIT_T_PLAN_GATE }
  delete process.env.ROUTER_KIT_T_PLAN_GATE
  try {
    const rootID = "self-plan-env-root"
    const kit = await boot({ sessions: [{ id: rootID, agent: "router" }] })
    await inFreshCwd("self-plan-env-root", undefined, async () => {
      writeScopedTodo(rootID, [...NO_PLAN_TABLE, "", SELF_PLAN_MARK])
      await kit.say(rootID, "开始")
      await flush()
      for (const value of [undefined, "", "0", "true", "on", "yes", "2", " 1 "]) {
        if (value === undefined) delete process.env.ROUTER_KIT_T_SELF_PLAN
        else process.env.ROUTER_KIT_T_SELF_PLAN = value
        assertSelfPlanDispatch(kit, rootID)
      }
      process.env.ROUTER_KIT_T_SELF_PLAN = "1"
      assert.equal(preflightOf(kit, rootID, SELF_PLAN_INPUT).ok, true, "显式 1 恢复正例")
      // 其他门与权限不随豁免消失：缺可改文件仍是门 D，shell 仍是路由权限门。
      const noFiles = { agent: "rt-deep", prompt: "第一片" }
      assert.match(preflightOf(kit, rootID, noFiles).rejection, /缺可改文件：/)
      assert.throws(() => kit.toolBefore({ agent: "router", tool: "shell", input: { command: "ls" } }), /router 无 shell/)
    })

    const forged = await boot({ sessions: [{ id: rootID, agent: "router" }] })
    await inFreshCwd("self-plan-forged", undefined, async () => {
      await forged.say(rootID, "开始")
      await flush()
      const cases = [
        ["inline", [...NO_PLAN_TABLE, "", `说明 ${SELF_PLAN_MARK}`]],
        ["quote", [...NO_PLAN_TABLE, "", `> ${SELF_PLAN_MARK}`]],
        ["fence", [...NO_PLAN_TABLE, "", "```html", SELF_PLAN_MARK, "```"]],
        ["before", [SELF_PLAN_MARK, "", ...NO_PLAN_TABLE]],
        ["duplicate", [...NO_PLAN_TABLE, "", SELF_PLAN_MARK, SELF_PLAN_MARK]],
        ["after-table-again", [...NO_PLAN_TABLE, "", SELF_PLAN_MARK, "| # | 片 | worker | 可改文件 | 批次 | 依赖 |"]],
      ]
      for (const [name, lines] of cases) {
        writeScopedTodo(rootID, lines)
        assertSelfPlanDispatch(forged, rootID)
      }
      delete process.env.ROUTER_KIT_T_SELF_PLAN
    })

    process.env.ROUTER_KIT_T_SELF_PLAN = "1"
    const childID = "self-plan-child"
    const childKit = await boot({ sessions: [{ id: childID, agent: "router", parentID: "parent-root" }] })
    await inFreshCwd("self-plan-child", undefined, async () => {
      writeScopedTodo(childID, [...NO_PLAN_TABLE, "", SELF_PLAN_MARK])
      await childKit.say(childID, "开始")
      await flush()
      assertSelfPlanDispatch(childKit, childID)
    })

    const linkedID = "self-plan-link"
    const linkedKit = await boot({ sessions: [{ id: linkedID, agent: "router" }] })
    await inFreshCwd("self-plan-link", undefined, async ({ dir }) => {
      const external = join(dir, "outside-sessions")
      mkdirSync(join(external, linkedID), { recursive: true })
      writeFileSync(join(external, linkedID, "todo.md"), `${NO_PLAN_TABLE.join("\n")}\n\n${SELF_PLAN_MARK}\n`)
      try {
        symlinkSync(external, join(dir, ".router", "sessions"), process.platform === "win32" ? "junction" : "dir")
      } catch (error) {
        assert.ok(["EPERM", "EACCES", "UNKNOWN"].includes(error.code), `unexpected symlink error: ${error.code}`)
        return
      }
      await linkedKit.say(linkedID, "开始")
      await flush()
      assertSelfPlanDispatch(linkedKit, linkedID)
    })
  } finally {
    if (old.env === undefined) delete process.env.ROUTER_KIT_T_SELF_PLAN
    else process.env.ROUTER_KIT_T_SELF_PLAN = old.env
    if (old.plan === undefined) delete process.env.ROUTER_KIT_T_PLAN_GATE
    else process.env.ROUTER_KIT_T_PLAN_GATE = old.plan
    __resetForTest()
  }
})

test("self-plan 反例：切换会话立即失效，过期异步结果不覆盖当前身份", async () => {
  const old = process.env.ROUTER_KIT_T_SELF_PLAN
  process.env.ROUTER_KIT_T_SELF_PLAN = "1"
  try {
    const a = "self-plan-switch-a"
    const b = "self-plan-switch-b"
    const kit = await boot({ sessions: [{ id: a, agent: "router" }, { id: b, agent: "router" }] })
    await inFreshCwd("self-plan-switch", undefined, async () => {
      await kit.say(a, "A1")
      await flush()
      writeScopedTodo(a, [...NO_PLAN_TABLE, "", SELF_PLAN_MARK])
      writeScopedTodo(b, [...NO_PLAN_TABLE, "", SELF_PLAN_MARK])
      assert.equal(preflightOf(kit, a, SELF_PLAN_INPUT).ok, true)
      await kit.say(b, "B1")
      await flush()
      assertSelfPlanDispatch(kit, a)
      assert.equal(preflightOf(kit, b, SELF_PLAN_INPUT).ok, true, "新会话显式确认后可独立使用")
    })

    // 一次旧 prompt 的 session.get 晚到：期间已切到另一会话并确认成功，旧响应不能复活旧会话。
    const delayed = await boot({ sessions: [{ id: a, agent: "router" }, { id: b, agent: "router" }] })
    const originalGet = delayed.ctx.session.get
    let releaseA
    delayed.ctx.session.get = (query) => {
      if (query?.sessionID !== a) return originalGet(query)
      return new Promise((resolve) => {
        releaseA = () => resolve({ id: a, sessionID: a, agent: "router", directory: process.cwd() })
      })
    }
    await inFreshCwd("self-plan-stale", undefined, async () => {
      writeScopedTodo(a, [...NO_PLAN_TABLE, "", SELF_PLAN_MARK])
      writeScopedTodo(b, [...NO_PLAN_TABLE, "", SELF_PLAN_MARK])
      await delayed.say(a, "A-delayed")
      assert.equal(typeof releaseA, "function", "旧请求尚未返回")
      assertSelfPlanDispatch(delayed, a)
      await delayed.say(b, "B-now")
      await flush()
      assert.equal(preflightOf(delayed, b, SELF_PLAN_INPUT).ok, true)
      releaseA()
      await flush()
      assertSelfPlanDispatch(delayed, a)
      assert.equal(preflightOf(delayed, b, SELF_PLAN_INPUT).ok, true, "旧响应未覆盖当前确认")
    })
  } finally {
    if (old === undefined) delete process.env.ROUTER_KIT_T_SELF_PLAN
    else process.env.ROUTER_KIT_T_SELF_PLAN = old
    __resetForTest()
  }
})

test("派活标签只在显式开启时要求，预检走实际门链", async () => {
  for (const disabled of [undefined, '', 'unexpected', "0", " false ", "OFF"]) {
    assert.equal(__subagentTagVerdictForTest("plain task", disabled), null, `${disabled} 显式关闭`)
  }
  for (const enabled of ["1", "true", "on"]) {
    assert.match(__subagentTagVerdictForTest("plain task", enabled), /首行必须以/, `${enabled} helper behavior`)
  }
  assert.equal(__subagentTagVerdictForTest("  [exec] do it", "1"), null)
  assert.equal(__subagentTagVerdictForTest("\t[VERIFY] check it", "1"), null)
  assert.equal(__subagentTagVerdictForTest("  [Plan] advisor", "1"), null)
  assert.match(__subagentTagVerdictForTest("[none] task", "1"), /首行必须以/)
  assert.match(__subagentTagVerdictForTest("[other] task", "1"), /首行必须以/)
  const previous=process.env.ROUTER_KIT_T_REQUIRE_TAG
  try {
    const kit=await boot()
    process.env.ROUTER_KIT_T_REQUIRE_TAG='1'
    const result=await kit.tool('router_preflight').execute({agent:'rt-builder',prompt:'可改文件：test.md'},{sessionID:'session-tag'})
    assert.match(JSON.parse(result.content).rejection,/首行必须以/)
  } finally {
    if(previous===undefined) delete process.env.ROUTER_KIT_T_REQUIRE_TAG
    else process.env.ROUTER_KIT_T_REQUIRE_TAG=previous
  }
})

test("auto done defaults on; only unique explicitly successful pending row changes", () => {
  const todo = [
    "| # | 片 | worker | 可改文件 | 批次 | 依赖 |",
    "| --- | --- | --- | --- | --- | --- |",
    "| 1 | Alpha | rt-deep | a.js | B1 | — |",
    "| 2 | Beta | rt-deep | b.js | B2 | — |",
  ].join("\n")
  const marked = todo.replace("| 1 | Alpha |", "| 1 | Alpha ✅ |")
  for (const disabled of ["0", " false ", "OFF"]) {
    assert.equal(__autoDoneTodoTextForTest(todo, "1", true, disabled), todo, `${disabled} 显式关闭`)
  }
  for (const enabled of [undefined, "", "1", "true", "on", "unexpected"]) {
    assert.equal(__autoDoneTodoTextForTest(todo, "1", true, enabled), marked, `${enabled} 默认/开启时唯一成功行补标`)
    assert.equal(__autoDoneTodoTextForTest(todo, "1", false, enabled), todo, "失败不改")
    assert.equal(__autoDoneTodoTextForTest(todo + "\n| 1 | Other | rt-builder | c.js | B3 | — |", "1", true, enabled), todo + "\n| 1 | Other | rt-builder | c.js | B3 | — |", "歧义不改")
    assert.equal(__autoDoneTodoTextForTest(marked, "1", true, enabled), marked, "已标不改")
  }
})

test("plangate①：表里多片却没有 rt-advisor 那一行 -> 拒，文案要求先派 rt-advisor", async () => {
  const kit = await boot()
  try {
    await inFreshCwd("plangate-no-plan-row", NO_PLAN_TABLE, async () => {
      assert.throws(
        () => kit.toolBefore(dispatchOf("plan-no-row", "rt-deep", `第一片\n${WITH_FILES}`)),
        (error) => {
          assert.match(error.message, /^未派活（门拒绝，任务未开始）：没先规划：/, "文案前缀点名是哪一条门")
          assert.match(error.message, /却没有一行 worker 是 rt-advisor/, "点明缺的是 rt-advisor 那一行")
          assert.match(error.message, /先派 rt-advisor 出方案/, "给出怎么改：先派 rt-advisor")
          return true
        },
      )
    })
  } finally {
    __resetForTest()
  }
})

test("plangate②：表里有 rt-advisor 那一行 -> 多片也放行", async () => {
  const kit = await boot()
  try {
    await inFreshCwd("plangate-has-plan-row", PLAN_TABLE, async () => {
      assert.doesNotThrow(() => kit.toolBefore(dispatchOf("plan-has-row", "rt-deep", `第一片\n${WITH_FILES}`)))
      assert.doesNotThrow(() => kit.toolBefore(dispatchOf("plan-has-row", "rt-verify", `第二片\n${WITH_FILES}`)))
    })
  } finally {
    __resetForTest()
  }
})

test("plangate③：表里只有一行（单片任务）-> 放行，连派几次也不拦", async () => {
  const kit = await boot()
  try {
    await inFreshCwd("plangate-one-slice", ONE_SLICE_TABLE, async () => {
      assert.doesNotThrow(() => kit.toolBefore(dispatchOf("plan-one", "rt-deep", `单片\n${WITH_FILES}`)))
      // 判据只看表：同一会话再派一次也不该因为"派过几次"被拦。
      assert.doesNotThrow(() => kit.toolBefore(dispatchOf("plan-one", "rt-deep", `再来一遍\n${WITH_FILES}`)))
    })
  } finally {
    __resetForTest()
  }
})

test("plangate④：rt-advisor 自己的派活永远放行（表里没它那一行、甚至没有表）", async () => {
  const kit = await boot()
  try {
    await inFreshCwd("plangate-exempt", NO_PLAN_TABLE, async () => {
      assert.doesNotThrow(
        () => kit.toolBefore(dispatchOf("plan-exempt", "rt-advisor", "出方案：把这次改动拆成几片")),
        "rt-advisor 是解法：再缺行也不能拦它",
      )
    })
    await inFreshCwd("plangate-exempt-no-table", undefined, async ({ file }) => {
      assert.equal(existsSync(file), false, "fixture 里确实没有 todo.md")
      assert.doesNotThrow(() => kit.toolBefore(dispatchOf("plan-exempt", "rt-advisor", "出方案")))
    })
  } finally {
    __resetForTest()
  }
})

test("plangate⑤：表读不到 / 解析失败 -> fail-open 放行 + 一行日志", async () => {
  const kit = await boot()
  const logFile = process.env.ROUTER_KIT_T_LOG_FILE
  const before = existsSync(logFile) ? readFileSync(logFile, "utf8").length : 0
  try {
    await inFreshCwd("plangate-skip-missing", undefined, async () => {
      assert.doesNotThrow(() => kit.toolBefore(dispatchOf("plan-skip", "rt-deep", `第一片\n${WITH_FILES}`)), "缺表放行")
    })
    await inFreshCwd("plangate-skip-binary", undefined, async ({ file }) => {
      writeFileSync(file, Buffer.from([0x00, 0x01, 0xff, 0xfe, 0x00, 0x7f, 0x00]))
      assert.doesNotThrow(() => kit.toolBefore(dispatchOf("plan-skip", "rt-deep", `第一片\n${WITH_FILES}`)), "解析失败放行")
    })
    const appended = readFileSync(logFile, "utf8").slice(before)
    assert.match(appended, /plan gate: .+ -- passing the dispatch through/, "fail-open 也要留一行日志")
  } finally {
    __resetForTest()
  }
})

test("plangate⑥：判据只看表、不看会话 —— 换 sessionID 结论不变（重启不丢状态）", async () => {
  const kit = await boot()
  try {
    await inFreshCwd("plangate-sessions", NO_PLAN_TABLE, async () => {
      for (const sessionID of ["plan-a", "plan-b"]) {
        assert.throws(
          () => kit.toolBefore(dispatchOf(sessionID, "rt-deep", `第一片\n${WITH_FILES}`)),
          (error) => /^未派活（门拒绝，任务未开始）：没先规划：/.test(error.message),
          `${sessionID}：表一样缺 rt-advisor 行，就一样拒`,
        )
      }
    })
    await inFreshCwd("plangate-sessions-fixed", PLAN_TABLE, async () => {
      for (const sessionID of ["plan-a", "plan-b"]) {
        assert.doesNotThrow(() => kit.toolBefore(dispatchOf(sessionID, "rt-deep", `第一片\n${WITH_FILES}`)))
      }
    })
  } finally {
    __resetForTest()
  }
})

test("promptgate①：prompt 里没写「可改文件」-> 拒，并给出模板一行", async () => {
  const kit = await boot()
  try {
    await inFreshCwd("promptgate-missing", TODO_OK, async () => {
      assert.throws(
        () => kit.toolBefore(dispatchOf("prompt-missing", "rt-deep", "把门改一下，细节你看着办")),
        (error) => {
          assert.match(error.message, /^未派活（门拒绝，任务未开始）：缺可改文件：/, "文案前缀点名是哪一条门")
          assert.match(error.message, /可改文件：<清单>；清单外不要动/, "给出可直接抄的模板")
          return true
        },
      )
      assert.doesNotThrow(
        () => kit.toolBefore(dispatchOf("prompt-missing", "rt-deep", "把门改一下\n可改文件：plugin/router-kit-t.js")),
        "补上清单就放行（「可改文件」四字允许前后带空格/标点）",
      )
    })
  } finally {
    __resetForTest()
  }
})

test("promptgate②：rt-advisor 的派活不写「可改文件」也放行（它不写文件）", async () => {
  const kit = await boot()
  try {
    await inFreshCwd("promptgate-rtplan", PLAN_TABLE, async () => {
      assert.doesNotThrow(() => kit.toolBefore(dispatchOf("prompt-plan", "rt-advisor", "出方案：这次怎么拆片")))
    })
  } finally {
    __resetForTest()
  }
})

test("gateswitch①：ROUTER_KIT_T_PLAN_GATE=0 / ROUTER_KIT_T_PROMPT_GATE=0 各自独立失效", async () => {
  const kit = await boot()
  try {
    // 规划门：同一张「多片但没有 rt-advisor 行」的表，开关关掉就放行，打开就拒。
    await inFreshCwd("gateswitch-plan", NO_PLAN_TABLE, async () => {
      assert.throws(
        () => kit.toolBefore(dispatchOf("switch-0", "rt-deep", `第一片\n${WITH_FILES}`)),
        (error) => /^未派活（门拒绝，任务未开始）：没先规划：/.test(error.message),
        "门开着：这张表必拒",
      )
      process.env.ROUTER_KIT_T_PLAN_GATE = "0"
      try {
        assert.doesNotThrow(
          () => kit.toolBefore(dispatchOf("switch-1", "rt-deep", `第一片\n${WITH_FILES}`)),
          "关掉规划门：同样的表照常放行",
        )
      } finally {
        delete process.env.ROUTER_KIT_T_PLAN_GATE
      }
      assert.throws(
        () => kit.toolBefore(dispatchOf("switch-1", "rt-verify", `第二片\n${WITH_FILES}`)),
        (error) => /^未派活（门拒绝，任务未开始）：没先规划：/.test(error.message),
        "重新打开后照拦（判据在盘上，关一次门不会把它抹掉）",
      )
    })

    // prompt 门：换一张有 rt-advisor 行的表，免得规划门先拒。
    await inFreshCwd("gateswitch-prompt", TODO_OK, async () => {
      process.env.ROUTER_KIT_T_PROMPT_GATE = "0"
      try {
        assert.doesNotThrow(
          () => kit.toolBefore(dispatchOf("switch-2", "rt-deep", "把门改一下，没写清单")),
          "关掉 prompt 门：没写可改文件也放行",
        )
      } finally {
        delete process.env.ROUTER_KIT_T_PROMPT_GATE
      }
      assert.throws(
        () => kit.toolBefore(dispatchOf("switch-3", "rt-deep", "把门改一下，没写清单")),
        (error) => /^未派活（门拒绝，任务未开始）：缺可改文件：/.test(error.message),
        "重新打开后照拦",
      )
    })
  } finally {
    __resetForTest()
  }
})

test("gates①：四条门的拒派前缀互不遮蔽（缺列 / 撞文件 / 依赖未完成 / 没先规划 / 缺可改文件）", async () => {
  const kit = await boot()
  const table = [
    TODO_HEADER,
    TODO_SEP,
    todoRow(1, "改插件门", "rt-deep", "plugin/router-kit-t.js", "B1"),
    todoRow(2, "补插件测试", "rt-verify", "plugin/router-kit-t.js", "B1", "#1"),
  ]
  // 门拒文案先过统一前缀（未派活…），这里剥掉它再取门自己的标签（撞文件 / 依赖未完成 / …）。
  const prefixOf = (error) => String(error.message).replace(/^未派活（门拒绝，任务未开始）：/, "").split("：")[0]
  const caught = (fn) => {
    try {
      fn()
    } catch (error) {
      return error
    }
    throw new Error("expected a rejection")
  }
  try {
    await inFreshCwd("gates-prefixes", planned(table), async () => {
      // 撞文件排在依赖之前：同批同文件 + 依赖未完成时，报的是撞文件。
      const clash = caught(() => kit.toolBefore(dispatchOf("gates-1", "rt-verify", `#2\n${WITH_FILES}`)))
      assert.equal(prefixOf(clash), "撞文件")
      process.env.ROUTER_KIT_T_FILE_CLASH = "0"
      try {
        const dep = caught(() => kit.toolBefore(dispatchOf("gates-1", "rt-verify", `#2\n${WITH_FILES}`)))
        assert.equal(prefixOf(dep), "依赖未完成")
      } finally {
        delete process.env.ROUTER_KIT_T_FILE_CLASH
      }
      const prompt = caught(() => kit.toolBefore(dispatchOf("gates-2", "rt-deep", "没写清单")))
      assert.equal(prefixOf(prompt), "缺可改文件")
      const distinct = new Set([prefixOf(clash), prefixOf(prompt)])
      assert.equal(distinct.size, 2, "两条门的文案前缀互不重复")
    })
    // 没先规划：只有「多片却没有 rt-advisor 行」的表才会走到它，换一张表单独验。
    await inFreshCwd("gates-prefixes-plan", NO_PLAN_TABLE, async () => {
      const plan = caught(() => kit.toolBefore(dispatchOf("gates-3", "rt-deep", `第一片\n${WITH_FILES}`)))
      assert.equal(prefixOf(plan), "没先规划")
      assert.ok(!["撞文件", "缺可改文件", "编排表缺列", "依赖未完成"].includes(prefixOf(plan)), "不与其它门混用前缀")
    })
  } finally {
    __resetForTest()
  }
})

/* ---------------------------------------------------------------------------------------------
 * 改 2：worker 并发上限与滞留可见
 *
 * 在飞账按 sessionID 分开记，所以每条用例用自己的 sessionID，并在 finally 里 reset —— 模块级
 * Map 不随 boot() 重建。
 * ------------------------------------------------------------------------------------------- */
test("inflight①：在飞数达到上限 -> 拒下一片，文案带 N 与 k", async () => {
  const kit = await boot()
  process.env.ROUTER_KIT_T_MAX_PARALLEL = "1"
  // 这几条测的是在飞上限，与会话级规划门无关，单独关掉。
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  try {
    await inFreshCwd("inflight-cap", TODO_OK, async () => {
      const event = { agent: "router", tool: "subagent", sessionID: "sess-cap" }
      assert.doesNotThrow(() => kit.toolBefore({ ...event, input: { agent: "rt-deep", prompt: "片一\n可改文件：test/router-kit-t.test.mjs" } }))
      assert.equal(__inflightCountForTest("sess-cap"), 1, "派出去的那一片记进在飞账")
      assert.throws(
        () => kit.toolBefore({ ...event, input: { agent: "rt-verify", prompt: "片二\n可改文件：test/router-kit-t.test.mjs" } }),
        /同时在飞的 worker 1 个已达上限 1，先收一片或调 ROUTER_KIT_T_MAX_PARALLEL/,
      )
      assert.equal(__inflightCountForTest("sess-cap"), 1, "被拒的那一片不记进在飞账")
    })
  } finally {
    delete process.env.ROUTER_KIT_T_MAX_PARALLEL
    delete process.env.ROUTER_KIT_T_PLAN_GATE
    __resetForTest()
  }
})

test("inflight②：ROUTER_KIT_T_MAX_PARALLEL=0 -> 上限关闭但仍记在飞数", async () => {
  const kit = await boot()
  process.env.ROUTER_KIT_T_MAX_PARALLEL = "0"
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  try {
    await inFreshCwd("inflight-off", TODO_OK, async () => {
      const event = { agent: "router", tool: "subagent", sessionID: "sess-off" }
      assert.doesNotThrow(() => kit.toolBefore({ ...event, input: { agent: "rt-deep", prompt: "片一\n可改文件：test/router-kit-t.test.mjs" } }))
      assert.doesNotThrow(() => kit.toolBefore({ ...event, input: { agent: "rt-verify", prompt: "片二\n可改文件：test/router-kit-t.test.mjs" } }))
      assert.equal(__inflightCountForTest("sess-off"), 2, "关上限不影响在飞数可见")
    })
  } finally {
    delete process.env.ROUTER_KIT_T_MAX_PARALLEL
    delete process.env.ROUTER_KIT_T_PLAN_GATE
    __resetForTest()
  }
})

test("inflight③：execute.after 补全子会话 ID（不销账），释放交给 experimental.idle", async () => {
  const kit = await boot()
  process.env.ROUTER_KIT_T_MAX_PARALLEL = "1"
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  try {
    assert.equal(kit.hasToolAfter(), true, "execute.after 已注册")
    assert.equal(kit.hasIdle(), true, "experimental.idle 已注册")
    await inFreshCwd("inflight-release", TODO_OK, async () => {
      const event = { agent: "router", tool: "subagent", sessionID: "sess-rel" }
      // 带 callID 的那一片：after 只凭 callID 也能对上，并把子会话 ID 补进记录。
      kit.toolBefore({ ...event, callID: "call-1", input: { agent: "rt-deep", prompt: "片一\n可改文件：test/router-kit-t.test.mjs" } })
      assert.equal(__inflightCountForTest("sess-rel"), 1)
      kit.toolAfter({
        tool: "subagent",
        sessionID: "sess-rel",
        callID: "call-1",
        result: { metadata: { sessionID: "ses-child-1" } },
        input: { agent: "rt-deep", prompt: "片一\n可改文件：test/router-kit-t.test.mjs" },
      })
      assert.equal(__inflightCountForTest("sess-rel"), 1, "工具一 resolve 不代表子会话结束：记录不许销")
      const done = __inflightSnapshotForTest("sess-rel")
      assert.equal(done[0].childSessionID, "ses-child-1", "记录改键到子会话 ID")
      assert.equal(done[0].pending, false, "占位转为正式记录")
      kit.idle({ sessionID: "ses-child-1", background: [] })
      assert.equal(__inflightCountForTest("sess-rel"), 0, "idle 后名额归还")
      // 没有 callID 的一条：靠 agent + 首行指纹对上（宿主的 id 缺失时的回落）。
      kit.toolBefore({ ...event, input: { agent: "rt-verify", prompt: "片二\n可改文件：test/router-kit-t.test.mjs" } })
      assert.throws(
        () => kit.toolBefore({ ...event, input: { agent: "rt-deep", prompt: "片三\n可改文件：test/router-kit-t.test.mjs" } }),
        /已达上限 1/,
        "补全后仍占着名额，下一片照旧被上限拦住",
      )
      kit.toolAfter({
        tool: "subagent",
        sessionID: "sess-rel",
        output: "started subagent sessionID: ses-child-2",
        input: { agent: "rt-verify", prompt: "片二\n可改文件：test/router-kit-t.test.mjs" },
      })
      assert.deepEqual(
        __inflightSnapshotForTest("sess-rel").map((record) => record.childSessionID),
        ["ses-child-2"],
        "输出文本里的 sessionID 也认",
      )
      kit.idle({ sessionID: "ses-child-2", background: [] })
      assert.equal(__inflightCountForTest("sess-rel"), 0, "idle 后名额归还")
    })
  } finally {
    delete process.env.ROUTER_KIT_T_MAX_PARALLEL
    delete process.env.ROUTER_KIT_T_PLAN_GATE
    __resetForTest()
  }
})

test("P2-view 当前尝试与 RPC、inflight、账本一致并隔离 owner", async () => {
  const kit = await boot()
  try {
    await inFreshCwd("p2-view-current", planned([TODO_HEADER, TODO_SEP, todoRow(1, "甲", "rt-deep", "a.js", "B1")]), async ({ dir }) => {
      const parent = "p2-view"
      writeScopedTodo(parent, planned([TODO_HEADER, TODO_SEP, todoRow(1, "甲", "rt-deep", "a.js", "B1")]))
      for (const id of ["old", "new"]) {
        const event = { ...dispatchOf(parent, "rt-deep", "#1 工作\n可改文件：a.js"), id }
        kit.toolBefore(event)
        kit.toolAfter({ ...event, result: { metadata: { sessionID: `ses-view-${id}` } } })
      }
      const { definition, handlers } = rpcOf(kit)
      kit.toolAfter({ sessionID: "ses-view-new", tool: "read", id: "activity", status: "completed", result: { content: "activity" } })
      const snapshot = await handlers.getSessionStatus({ sessionID: parent })
      assertRpcOutput(definition, "getSessionStatus", snapshot)
      assert.equal(snapshot.tasks.length, 2, "账本两行各一项，旧代次仅留 inflight 诊断")
      assert.equal(snapshot.tasks.filter(row => row.taskKey === "1:1").length, 1)
      const task = snapshot.tasks.find(row => row.taskKey === "1:1")
      assert.equal(task.taskKey, "1:1")
      assert.equal(task.attempt, 2)
      assert.equal(task.taskState, "running")
      assert.equal(task.dispatchState, "running")
      assert.equal(task.canStop, true)
      assert.match(task.progress, /最近：read/)
      assert.equal(Object.hasOwn(task, "completeState"), false)
      const listing = JSON.parse((await kit.tool("router_inflight").execute({}, { sessionID: parent })).content)
      assert.equal(listing.inflight.find(row => !row.superseded).state, task.dispatchState)
      assert.equal(listing.inflight.filter(row => row.superseded).length, 1)
      assert.equal(snapshot.ledger.replace(/\\/g, "/"), join(dir, ".router", "sessions", parent, "todo.md").replace(/\\/g, "/"))
      const other = await boot()
      assert.equal((await rpcOf(other).handlers.getSessionStatus({ sessionID: parent })).tasks.some(row => row.childID), false)
    })
  } finally { __resetForTest() }
})

test("P2-view 无关联记录、空回复与失败证据保留且不可停止", async () => {
  const kit = await boot()
  const { __settleIdleNotifyForTest } = await import("../plugin/router-kit-t.js")
  try {
    await inFreshCwd("p2-view-orphan", undefined, async () => {
      for (const [child, content] of [["ses-view-empty", ""], ["ses-view-failed", "STATUS: failed\nFILES: none"]]) {
        await dispatchedChild(kit, "p2-orphan", child, child)
        kit.idle({ sessionID: child, background: [], messages: [{ role: "assistant", tokens_out: 0, content }] })
      }
      await __settleIdleNotifyForTest()
      const { definition, handlers } = rpcOf(kit)
      const snapshot = await handlers.getSessionStatus({ sessionID: "p2-orphan" })
      assertRpcOutput(definition, "getSessionStatus", snapshot)
      assert.equal(snapshot.tasks.length, 2)
      assert.deepEqual(snapshot.tasks.map(row => row.completeState).sort(), ["empty-reply", "failed"])
      for (const row of snapshot.tasks) {
        assert.equal(row.canStop, false)
        assert.equal(Object.hasOwn(row, "taskKey"), false)
        assert.equal(Object.hasOwn(row, "taskState"), false)
      }
    })
  } finally { __resetForTest() }
})

test("P2-view 同批通知合并、跨父隔离、重复与轮询静默", async () => {
  const kit = await boot()
  const { __settleIdleNotifyForTest } = await import("../plugin/router-kit-t.js")
  try {
    await inFreshCwd("p2-view-notify", undefined, async () => {
      for (const [parent, child] of [["p2-batch", "ses-batch-a"], ["p2-batch", "ses-batch-b"], ["p2-isolated", "ses-isolated"]]) await dispatchedChild(kit, parent, child, child)
      await __settleIdleNotifyForTest()
      const emitted = kit.ctx.rpc.registrations.at(-1).events
      const before = emitted.length
      for (const child of ["ses-batch-a", "ses-batch-b", "ses-isolated"]) {
        const payload = { sessionID: child, background: [], messages: [{ role: "assistant", content: "STATUS: failed\nFILES: none\nBLOCKERS: specific failure" }] }
        kit.idle(payload)
        kit.idle(payload)
      }
      await __settleIdleNotifyForTest()
      assert.equal(kit.syntheticCalls.length, 2)
      const combined = kit.syntheticCalls.find(row => row.sessionID === "p2-batch")
      assert.match(combined.text, /ses-batch-a/)
      assert.match(combined.text, /ses-batch-b/)
      assert.match(combined.text, /specific failure/)
      assert.equal(emitted.slice(before).filter(row => row.name === "sessionChanged").length, 2)
      const count = kit.syntheticCalls.length
      const snapshot = await rpcOf(kit).handlers.getSessionStatus({ sessionID: "p2-batch" })
      assert.equal(snapshot.notices.length, 2, "合并父消息仍分别保留每片通知摘要")
      await kit.tool("router_inflight").execute({}, { sessionID: "p2-batch" })
      __sweepInflightForTest()
      await __settleIdleNotifyForTest()
      assert.equal(kit.syntheticCalls.length, count)
    })
  } finally { __resetForTest() }
})

test("P2-view 通知开关保持语义，关闭完成通知沿用 idle 后备", async () => {
  const { __settleIdleNotifyForTest } = await import("../plugin/router-kit-t.js")
  const names = ["ROUTER_KIT_T_IDLE_NOTIFY", "ROUTER_KIT_T_COMPLETE_NOTICE"]
  const old = names.map(name => process.env[name])
  try {
    for (const [idle, complete, expected] of [["0", "1", 0], ["1", "0", 1]]) {
      __resetForTest()
      const kit = await boot()
      process.env[names[0]] = idle
      process.env[names[1]] = complete
      await inFreshCwd(`p2-view-switch-${idle}`, undefined, async () => {
        await dispatchedChild(kit, "p2-switch", "switch", "ses-switch")
        const payload = { sessionID: "ses-switch", background: [], messages: [{ role: "assistant", content: "STATUS: failed\nFILES: none" }] }
        kit.idle(payload)
        kit.idle(payload)
        await __settleIdleNotifyForTest()
        assert.equal(kit.syntheticCalls.length, expected)
        const { definition, handlers } = rpcOf(kit)
        const snapshot = await handlers.getSessionStatus({ sessionID: "p2-switch" })
        assertRpcOutput(definition, "getSessionStatus", snapshot)
        assert.equal(snapshot.tasks[0].completeState, "failed")
      })
    }
  } finally {
    names.forEach((name, index) => old[index] === undefined ? delete process.env[name] : process.env[name] = old[index])
    __resetForTest()
  }
})

test("P2-bind 显式冲突不借唯一 pending 串绑", async () => {
  const kit = await boot()
  try {
    await inFreshCwd("p2-bind-conflict", undefined, async () => {
      const event = dispatchOf("p2-parent", "rt-deep", "工作\n可改文件：test/router-kit-t.test.mjs")
      kit.toolBefore({ ...event, id: "before-A" })
      kit.toolAfter({ ...event, id: "after-B", result: { metadata: { sessionID: "ses-wrong" } } })
      assert.deepEqual(__inflightSnapshotForTest("p2-parent").map((row) => [row.childSessionID, row.pending]), [["", true]])
    })
  } finally { __resetForTest() }
})

test("P2-receipt 通知关闭时仍保存结构化失败回执", async () => {
  const kit = await boot()
  const old = process.env.ROUTER_KIT_T_COMPLETE_NOTICE
  const idle = process.env.ROUTER_KIT_T_IDLE_NOTIFY
  process.env.ROUTER_KIT_T_COMPLETE_NOTICE = "0"
  process.env.ROUTER_KIT_T_IDLE_NOTIFY = "0"
  try {
    await inFreshCwd("p2-receipt-muted", undefined, async () => {
      await dispatchedChild(kit, "p2-muted", "p2-muted-call", "ses-muted")
      kit.idle({ sessionID: "ses-muted", background: [], messages: [{ role: "assistant", content: "STATUS: failed\nFILES: none\nEVIDENCE: npm test failed\nBLOCKERS: missing fixture" }] })
      const [row] = __inflightSnapshotForTest("p2-muted")
      assert.equal(row?.completeState, "failed")
      assert.deepEqual(row.receipt, { files: "none", evidence: "npm test failed", blockers: "missing fixture", remaining: "unknown" })
    })
  } finally {
    if (old === undefined) delete process.env.ROUTER_KIT_T_COMPLETE_NOTICE
    else process.env.ROUTER_KIT_T_COMPLETE_NOTICE = old
    if (idle === undefined) delete process.env.ROUTER_KIT_T_IDLE_NOTIFY
    else process.env.ROUTER_KIT_T_IDLE_NOTIFY = idle
    __resetForTest()
  }
})

test("P2-bind 同角色两片两种 after × 两种 idle 顺序分别绑定 Task", async () => {
  const { __settleIdleNotifyForTest } = await import("../plugin/router-kit-t.js")
  for (const reverseAfter of [false, true]) for (const reverseIdle of [false, true]) {
    const kit = await boot()
    try {
      await inFreshCwd(`p2-order-${reverseAfter}-${reverseIdle}`, undefined, async () => {
        const parent = "p2-order"
        writeScopedTodo(parent, planned([TODO_HEADER, TODO_SEP, todoRow(1, "甲", "rt-deep", "a.js", "B1"), todoRow(2, "乙", "rt-deep", "b.js", "B1")]))
        const events = [1, 2].map((n) => ({ ...dispatchOf(parent, "rt-deep", `#${n} 工作\n可改文件：${n === 1 ? "a" : "b"}.js`), fixtureExact: true, callID: `call-${n}` }))
        events.forEach((event) => kit.toolBefore(event))
        for (const n of reverseAfter ? [2, 1] : [1, 2]) kit.toolAfter({ ...events[n - 1], result: { metadata: { sessionID: `ses-order-${n}` } } })
        assert.deepEqual(__inflightSnapshotForTest(parent).map((row) => [row.childSessionID, row.taskKey]).sort(), [["ses-order-1", "1:1"], ["ses-order-2", "1:2"]])
        for (const n of reverseIdle ? [2, 1] : [1, 2]) kit.idle({ sessionID: `ses-order-${n}`, background: [], messages: [{ role: "assistant", content: "STATUS: ready\nFILES: none" }] })
        await __settleIdleNotifyForTest()
        const before = __inflightSnapshotForTest(parent)
        for (const event of events) kit.toolAfter({ ...event, result: { metadata: { sessionID: `ses-order-${events.indexOf(event) + 1}` } } })
        assert.deepEqual(__inflightSnapshotForTest(parent), before, "重复 after 不重置回执和代次")
        const notices = kit.syntheticCalls.filter((row) => row.sessionID === parent)
        assert.equal(notices.length, 1)
        for (const n of [1, 2]) assert.match(notices[0].text, new RegExp(`ses-order-${n}`))
      })
    } finally { __resetForTest() }
  }
})

test("P2-bind 跨父同调用号、共享指纹、缺父标识与已占 child 均不串绑", async () => {
  const kit = await boot()
  try {
    await inFreshCwd("p2-bind-boundaries", undefined, async () => {
      const make = (parent, id) => ({ ...dispatchOf(parent, "rt-deep", "共同首行\n可改文件：a.js"), ...(id ? { id } : {}) })
      const a = make("p2-a", "same"), b = make("p2-b", "same")
      kit.toolBefore(a); kit.toolBefore(b)
      kit.toolAfter({ ...b, result: { metadata: { sessionID: "ses-b" } } })
      kit.toolAfter({ ...a, result: { metadata: { sessionID: "ses-b" } } })
      assert.equal(__inflightSnapshotForTest("p2-a")[0].pending, true)
      kit.toolAfter({ ...a, sessionID: "", result: { metadata: { sessionID: "ses-a" } } })
      assert.equal(__inflightSnapshotForTest("p2-a")[0].pending, true)
      kit.toolAfter({ ...a, result: { metadata: { sessionID: "ses-a" } } })
      assert.equal(__inflightSnapshotForTest("p2-a")[0].childSessionID, "ses-a")
      const weak = make("p2-weak")
      kit.toolBefore(weak); kit.toolBefore(weak)
      kit.toolAfter({ ...weak, result: { metadata: { sessionID: "ses-ambiguous" } } })
      assert.equal(__inflightSnapshotForTest("p2-weak").filter((row) => row.pending).length, 2)
    })
  } finally { __resetForTest() }
})

test("P2-receipt 旧代次 ready、空回复与 unknown 不写账本进度或通知", async () => {
  const { __settleIdleNotifyForTest } = await import("../plugin/router-kit-t.js")
  const kit = await boot()
  const old = process.env.ROUTER_KIT_T_AUTO_DONE
  process.env.ROUTER_KIT_T_AUTO_DONE = "0"
  try {
    await inFreshCwd("p2-old-receipt", TODO_OK, async ({ dir }) => {
      const parent = "p2-old"
      await dispatchedChild(kit, parent, "old", "ses-old")
      await dispatchedChild(kit, parent, "new", "ses-new")
      const todo = join(dir, ".router", "sessions", parent, "todo.md")
      const before = readFileSync(todo, "utf8")
      for (const content of ["STATUS: ready\nFILES: none", ""]) kit.idle({ sessionID: "ses-old", status: "completed", background: [], messages: [{ role: "assistant", tokens_out: 0, content }] })
      assert.equal(readFileSync(todo, "utf8"), before)
      assert.equal(existsSync(join(dir, ".router", "sessions", parent, "progress", "1.prog.jsonl")), false)
      assert.equal(__inflightSnapshotForTest(parent).find((row) => row.childSessionID === "ses-new").completeState, null)
      await __settleIdleNotifyForTest()
      assert.equal(kit.syntheticCalls.length, 0)
    })
  } finally {
    if (old === undefined) delete process.env.ROUTER_KIT_T_AUTO_DONE
    else process.env.ROUTER_KIT_T_AUTO_DONE = old
    __resetForTest()
  }
})

test("P2-receipt 续派不涨 attempt 且异步旧 context 不能提交新轮", async () => {
  const { __settleIdleNotifyForTest } = await import("../plugin/router-kit-t.js")
  const kit = await boot()
  try {
    await inFreshCwd("p2-stale-context", undefined, async () => {
      await dispatchedChild(kit, "p2-context", "round-1", "ses-context")
      let finish
      let started
      const entered = new Promise((resolve) => { started = resolve })
      kit.ctx.session.context = () => { started(); return new Promise((resolve) => { finish = resolve }) }
      kit.idle({ sessionID: "ses-context", background: [] })
      await entered
      const prior = __inflightSnapshotForTest("p2-context")[0]
      const event = { ...dispatchOf("p2-context", "rt-deep", "续派\n可改文件：a.js"), id: "round-2" }
      event.input.sessionID = "ses-context"
      kit.toolBefore(event)
      kit.toolAfter(event)
      finish({ data: [{ type: "assistant", content: [{ type: "text", text: "STATUS: ready\nFILES: none" }] }] })
      await __settleIdleNotifyForTest()
      const [current] = __inflightSnapshotForTest("p2-context")
      assert.equal(current.attempt, prior.attempt)
      assert.equal(current.completeState, null)
      assert.equal(current.released, false)
      assert.equal(kit.syntheticCalls.length, 0)
    })
  } finally { __resetForTest() }
})

test("P2-fix 恢复关联拒绝派发前一分钟的旧子会话，仍可绑定唯一新子会话", async () => {
  const kit = await boot()
  try {
    await inFreshCwd("p2-fix-recovery", TODO_OK, async () => {
      const oldCreated = Date.now() - 60_000
      kit.ctx.session.list = async ({ parentID }) => ({ data: [
        { id: "ses-old-untracked", parentID, agent: "rt-deep", time: { created: oldCreated } },
        ...(parentID === "fix-recovery-new" ? [{ id: "ses-new-unique", parentID, agent: "rt-deep", time: { created: Date.now() } }] : []),
      ] })
      for (const [parent, expected] of [["fix-recovery-old", ""], ["fix-recovery-new", "ses-new-unique"]]) {
        const event = { ...dispatchOf(parent, "rt-deep", "#1 工作\n可改文件：plugin/router-kit-t.js"), id: parent }
        kit.toolBefore(event)
        kit.toolAfter({ ...event, output: "started" })
        await new Promise((resolve) => setImmediate(resolve))
        assert.deepEqual(__inflightSnapshotForTest(parent).map(({ childSessionID, pending }) => [childSessionID, pending]), [[expected, !expected]])
      }
    })
  } finally { __resetForTest() }
})

test("P2-fix 续派拒绝旧轮 completed + ready 重放，新回执仍释放并勾账", async () => {
  const { __settleIdleNotifyForTest } = await import("../plugin/router-kit-t.js")
  const kit = await boot()
  const previous = process.env.ROUTER_KIT_T_AUTO_DONE
  process.env.ROUTER_KIT_T_AUTO_DONE = "1"
  try {
    await inFreshCwd("p2-fix-idle-replay", TODO_OK, async ({ dir }) => {
      for (const mode of ["direct", "context", "unseen", "identified"]) {
        const parent = `fix-idle-${mode}`, child = `ses-fix-idle-${mode}`
        const event = { ...dispatchOf(parent, "rt-deep", "#1 工作\n可改文件：plugin/router-kit-t.js"), id: `${mode}-old` }
        kit.toolBefore(event)
        kit.toolAfter({ ...event, result: { metadata: { sessionID: child } } })
        const todo = join(dir, ".router", "sessions", parent, "todo.md")
        const before = readFileSync(todo, "utf8")
        const messages = [{ role: "assistant", content: "STATUS: ready\nFILES: none\nEVIDENCE: 旧轮", ...(mode === "identified" ? { id: "msg-old" } : {}) }]
        if (mode !== "unseen") {
          kit.idle({ sessionID: child, background: [], messages })
          await __settleIdleNotifyForTest()
          assert.equal(__inflightSnapshotForTest(parent)[0].completeState, "ready")
        }
        const resume = { ...event, id: `${mode}-new`, input: { ...event.input, sessionID: child } }
        kit.toolBefore(resume)
        kit.toolAfter(resume)
        const noticeCount = kit.syntheticCalls.length
        const replay = { sessionID: child, background: [], status: "completed" }
        if (mode === "context") kit.ctx.session.context = async () => ({ data: structuredClone(messages) })
        kit.idle(mode === "context" ? replay : { ...replay, messages: structuredClone(messages) })
        await __settleIdleNotifyForTest()
        const [current] = __inflightSnapshotForTest(parent)
        const autoDoneWrites = Number(readFileSync(todo, "utf8") !== before)
        assert.deepEqual([current.completeState, current.released, autoDoneWrites], [null, false, 0], mode)
        assert.equal(kit.syntheticCalls.length, noticeCount)

        // 严格晚于续派时刻 record.at 的宿主时间才算新轮回执（同毫秒不算）。
        const fresh = [{
          role: "assistant", content: "STATUS: ready\nFILES: none\nEVIDENCE: 新轮",
          ...(mode === "identified" ? { id: "msg-new" } : {}),
          time: { created: __inflightSnapshotForTest(parent)[0].at + 1 },
        }]
        if (mode === "context") kit.ctx.session.context = async () => ({ data: fresh })
        kit.idle(mode === "context" ? replay : { ...replay, messages: fresh })
        await __settleIdleNotifyForTest()
        const [finished] = __inflightSnapshotForTest(parent)
        assert.deepEqual([finished.completeState, finished.released], ["ready", true], mode)
        assert.match(readFileSync(todo, "utf8"), /改门路径判定 ✅/, mode)
        assert.equal(kit.syntheticCalls.length, noticeCount + 1)
      }
    })
  } finally {
    previous === undefined ? delete process.env.ROUTER_KIT_T_AUTO_DONE : process.env.ROUTER_KIT_T_AUTO_DONE = previous
    __resetForTest()
  }
})

test("P2-fix 只开 idle 通知时同父空回执合并一次，重复静默", async () => {
  const { __settleIdleNotifyForTest } = await import("../plugin/router-kit-t.js")
  const kit = await boot()
  const names = ["ROUTER_KIT_T_COMPLETE_NOTICE", "ROUTER_KIT_T_IDLE_NOTIFY"]
  const previous = names.map(name => process.env[name])
  process.env[names[0]] = "0"
  process.env[names[1]] = "1"
  try {
    await inFreshCwd("p2-fix-empty-batch", undefined, async () => {
      const parent = "fix-empty-batch"
      const records = ["ses-fix-empty-a", "ses-fix-empty-b"]
      for (const child of records) await dispatchedChild(kit, parent, child, child)
      const events = records.map((sessionID) => ({ sessionID, background: [], messages: [{ role: "assistant", tokens_out: 0, content: "" }] }))
      for (const event of events) { kit.idle(event); kit.idle(event) }
      await __settleIdleNotifyForTest()
      assert.equal(kit.syntheticCalls.length, 1, "同父同批只发送一次")
      assert.equal(kit.syntheticCalls[0].sessionID, parent)
      assert.equal(kit.syntheticCalls[0].resume, undefined, "idle 后备不恢复父会话")
      assert.match(kit.syntheticCalls[0].text, /empty-reply/)
      for (const child of records) assert.ok(kit.syntheticCalls[0].text.includes(child), "合并后仍可识别每片")
      assert.deepEqual(__inflightSnapshotForTest(parent).map(({ completeState }) => completeState), ["empty-reply", "empty-reply"])
      for (const event of events) kit.idle(event)
      await __settleIdleNotifyForTest()
      assert.equal(kit.syntheticCalls.length, 1, "跨批重放也不重复发送")
    })
  } finally {
    names.forEach((name, i) => { previous[i] === undefined ? delete process.env[name] : process.env[name] = previous[i] })
    __resetForTest()
  }
})

test("P2-fix2 恢复排除已绑定会话，但竞争同一个未绑定候选时不猜", async () => {
  const kit = await boot()
  try {
    await inFreshCwd("p2-fix2-recover", undefined, async () => {
      for (const competing of [false, true]) {
        const parentID = `p2-fix2-recover-${competing}`, agent = "rt-deep"
        const bound = `ses-bound-${competing}`, free = `ses-new-free-${competing}`
        const dispatch = (id) => ({ ...dispatchOf(parentID, agent, `${id}\n可改文件：${id}.js`), id })
        const first = dispatch(`bound-${competing}`)
        kit.toolBefore(first)
        kit.toolAfter({ ...first, result: { metadata: { sessionID: bound } } })
        const next = dispatch(`free-${competing}`)
        kit.toolBefore(next)
        if (competing) kit.toolBefore(dispatch("competitor"))
        kit.ctx.session.list = async () => ({ data: [bound, free].map(id => ({ id, agent, parentID, time: { created: Date.now() } })) })
        kit.toolAfter({ ...next, output: "started" })
        await new Promise(resolve => setImmediate(resolve))
        const rows = __inflightSnapshotForTest(parentID)
        assert.deepEqual(rows.filter(row => !row.pending).map(row => row.childSessionID).sort(), competing ? [bound] : [bound, free])
        assert.equal(rows.filter(row => row.pending).length, competing ? 2 : 0)
      }
    })
  } finally { __resetForTest() }
})

test("P2-fix2 续派后重放上一轮更早的消息也不能提交、释放、勾账或通知", async () => {
  const { __settleIdleNotifyForTest } = await import("../plugin/router-kit-t.js")
  const kit = await boot()
  const old = process.env.ROUTER_KIT_T_AUTO_DONE
  process.env.ROUTER_KIT_T_AUTO_DONE = "1"
  try {
    await inFreshCwd("p2-fix2-replay", TODO_OK, async ({ dir }) => {
      const parent = "p2-fix2-replay", child = "ses-fix2-replay"
      const event = { ...dispatchOf(parent, "rt-deep", "#1 工作\n可改文件：plugin/router-kit-t.js"), id: "old" }
      kit.toolBefore(event)
      kit.toolAfter({ ...event, result: { metadata: { sessionID: child } } })
      const todo = join(dir, ".router", "sessions", parent, "todo.md")
      const before = readFileSync(todo, "utf8")
      const content = "STATUS: ready\nFILES: none"
      const messages = [{ info: { role: "assistant", id: "msg-earlier" }, content }, { role: "assistant", id: "msg-last", content }]
      kit.idle({ sessionID: child, background: [], messages })
      await __settleIdleNotifyForTest()
      assert.deepEqual(__inflightSnapshotForTest(parent).map(row => [row.completeState, row.released]), [["ready", true]])
      assert.equal(readFileSync(todo, "utf8"), before, "旧轮没有显式成功，不先勾账")
      const notices = kit.syntheticCalls.length
      const resume = { ...event, id: "new", input: { ...event.input, sessionID: child } }
      kit.toolBefore(resume)
      kit.toolAfter(resume)
      const replay = { sessionID: child, background: [], status: "completed" }
      for (const msg of [...messages].reverse()) {
        kit.idle({ ...replay, messages: [structuredClone(msg)] })
        await __settleIdleNotifyForTest()
        const [row] = __inflightSnapshotForTest(parent)
        const autoDoneWrites = Number(readFileSync(todo, "utf8") !== before)
        assert.deepEqual([row.completeState, row.released, autoDoneWrites], [null, false, 0], msg.id ?? msg.info.id)
        assert.equal(kit.syntheticCalls.length, notices)
      }
      kit.idle({ ...replay, messages: [...messages, { role: "assistant", id: "msg-new", time: { created: __inflightSnapshotForTest(parent)[0].at + 1 }, content }] })
      await __settleIdleNotifyForTest()
      assert.deepEqual(__inflightSnapshotForTest(parent).map(row => [row.completeState, row.released]), [["ready", true]])
      assert.match(readFileSync(todo, "utf8"), /改门路径判定 ✅/)
      assert.equal(kit.syntheticCalls.length, notices + 1)
    })
  } finally {
    old === undefined ? delete process.env.ROUTER_KIT_T_AUTO_DONE : process.env.ROUTER_KIT_T_AUTO_DONE = old
    __resetForTest()
  }
})

test("P2-fix2 同 child、同指纹的两轮完成各保留一次，同轮重放仍静默", async () => {
  const { __settleIdleNotifyForTest } = await import("../plugin/router-kit-t.js")
  const kit = await boot()
  try {
    await inFreshCwd("p2-fix2-notice", undefined, async () => {
      for (const sameBatch of [false, true]) {
        const parent = `p2-fix2-notice-${sameBatch}`, child = `ses-fix2-notice-${sameBatch}`
        const first = dispatchOf(parent, "rt-deep", "同首行\n可改文件：a.js")
        const next = { ...first, input: { ...first.input, sessionID: child } }
        const notices = () => kit.syntheticCalls.filter(row => row.sessionID === parent)
        for (const [index, event] of [first, next].entries()) {
          kit.toolBefore(event)
          kit.toolAfter({ ...event, result: { metadata: { sessionID: child } } })
          const created = index ? __inflightSnapshotForTest(parent)[0].at + 1 : Date.now()
          const payload = { sessionID: child, background: [], messages: [{ role: "assistant", id: `msg-${index}`, time: { created }, content: "STATUS: ready\nFILES: none" }] }
          kit.idle(payload)
          kit.idle(payload)
          assert.deepEqual(__inflightSnapshotForTest(parent).map(row => [row.attempt, row.completeState, row.released]), [[1, "ready", true]])
          if (!sameBatch) {
            await __settleIdleNotifyForTest()
            assert.equal(notices().length, index + 1)
            assert.match(notices().at(-1).text, /状态=ready/)
          }
        }
        await __settleIdleNotifyForTest()
        assert.equal(notices().length, sameBatch ? 1 : 2, "同批次仍只注入一次")
        assert.equal(notices().flatMap(row => [...row.text.matchAll(/状态=ready/g)]).length, 2, "两轮完成证据均送达")
      }
    })
  } finally { __resetForTest() }
})

test("P2-fix3 续派后未观察且无时间戳的旧消息重放不得提交、释放、勾账或通知", async () => {
  const { __settleIdleNotifyForTest } = await import("../plugin/router-kit-t.js")
  const kit = await boot()
  const old = process.env.ROUTER_KIT_T_AUTO_DONE
  process.env.ROUTER_KIT_T_AUTO_DONE = "1"
  try {
    await inFreshCwd("p2-fix3-unseen-replay", TODO_OK, async ({ dir }) => {
      const parent = "p2-fix3-replay", child = "ses-fix3-replay"
      const event = { ...dispatchOf(parent, "rt-deep", "#1 工作\n可改文件：plugin/router-kit-t.js"), id: "old" }
      kit.toolBefore(event)
      kit.toolAfter({ ...event, result: { metadata: { sessionID: child } } })
      const todo = join(dir, ".router", "sessions", parent, "todo.md")
      // 首轮只观察到末条消息（无宿主时间戳）；另一条首轮消息从未被本插件观察。
      kit.idle({ sessionID: child, background: [], messages: [{ role: "assistant", id: "msg-first-seen", content: "STATUS: ready\nFILES: none" }] })
      await __settleIdleNotifyForTest()
      assert.deepEqual(__inflightSnapshotForTest(parent).map(row => [row.completeState, row.released]), [["ready", true]])
      const notices = kit.syntheticCalls.length
      const before = readFileSync(todo, "utf8")
      const resume = { ...event, id: "new", input: { ...event.input, sessionID: child } }
      kit.toolBefore(resume)
      kit.toolAfter(resume)
      const replay = { sessionID: child, background: [], status: "completed", success: true }
      const cases = [
        ["未观察旧 ID 同文", { role: "assistant", id: "msg-first-unseen", content: "STATUS: ready\nFILES: none" }],
        ["未观察旧 ID 异文", { role: "assistant", id: "msg-first-unseen-2", content: "STATUS: ready\nFILES: none\nEVIDENCE: 未被观察的旧轮" }],
        ["未观察无 ID 异文", { role: "assistant", content: "STATUS: ready\nFILES: none\nEVIDENCE: 无 ID 旧轮" }],
      ]
      for (const [label, msg] of cases) {
        kit.idle({ ...replay, messages: [structuredClone(msg)] })
        await __settleIdleNotifyForTest()
        const [row] = __inflightSnapshotForTest(parent)
        assert.deepEqual([row.completeState, row.released, Number(readFileSync(todo, "utf8") !== before)], [null, false, 0], label)
        assert.equal(kit.syntheticCalls.length, notices, label)
      }
      // 新轮带宿主时间戳的回执仍正常提交、释放、勾账并通知；时间必须严格晚于续派时刻（同毫秒不算）。
      const at = __inflightSnapshotForTest(parent)[0].at
      kit.idle({ ...replay, messages: [{ role: "assistant", id: "msg-current", time: { created: at + 1 }, content: "STATUS: ready\nFILES: none\nEVIDENCE: 新轮" }] })
      await __settleIdleNotifyForTest()
      const [done] = __inflightSnapshotForTest(parent)
      assert.deepEqual([done.completeState, done.released], ["ready", true])
      assert.match(readFileSync(todo, "utf8"), /改门路径判定 ✅/)
      assert.equal(kit.syntheticCalls.length, notices + 1)
    })
  } finally {
    old === undefined ? delete process.env.ROUTER_KIT_T_AUTO_DONE : process.env.ROUTER_KIT_T_AUTO_DONE = old
    __resetForTest()
  }
})

test("P2-fix4 同毫秒旧 ready 重放被拒，被拒 payload 不污染 roundMessageIDs，新轮回执正常提交", async () => {
  const { __settleIdleNotifyForTest } = await import("../plugin/router-kit-t.js")
  const kit = await boot()
  const old = process.env.ROUTER_KIT_T_AUTO_DONE
  process.env.ROUTER_KIT_T_AUTO_DONE = "1"
  try {
    await inFreshCwd("p2-fix4-same-ms", TODO_OK, async ({ dir }) => {
      // 场景一：首轮只观察到 waiting，同毫秒 T 续派后直接重放 createdAt === record.at 的未观察旧 ready。
      {
        const parent = "p2-fix4-direct", child = "ses-fix4-direct"
        const event = { ...dispatchOf(parent, "rt-deep", "#1 工作\n可改文件：plugin/router-kit-t.js"), id: "old" }
        kit.toolBefore(event)
        kit.toolAfter({ ...event, result: { metadata: { sessionID: child } } })
        const todo = join(dir, ".router", "sessions", parent, "todo.md")
        kit.idle({ sessionID: child, background: [], messages: [{ role: "assistant", id: "msg-waiting", content: "STATUS: waiting\nFILES: none" }] })
        await __settleIdleNotifyForTest()
        assert.deepEqual(__inflightSnapshotForTest(parent).map(r => [r.completeState, r.released]), [["waiting", true]])
        const resume = { ...event, id: "new", input: { ...event.input, sessionID: child } }
        kit.toolBefore(resume)
        kit.toolAfter(resume)
        const [current] = __inflightSnapshotForTest(parent)
        const at = current.at
        const notices = kit.syntheticCalls.length
        const before = readFileSync(todo, "utf8")
        const stale = { role: "assistant", id: "msg-old-ready", time: { created: at }, content: "STATUS: ready\nFILES: none\nEVIDENCE: 同毫秒旧轮" }
        kit.idle({ sessionID: child, background: [], status: "completed", success: true, messages: [structuredClone(stale)] })
        await __settleIdleNotifyForTest()
        const [row] = __inflightSnapshotForTest(parent)
        assert.deepEqual([row.completeState, row.released, Number(readFileSync(todo, "utf8") !== before)], [null, false, 0], "createdAt === record.at 必须被拒")
        assert.equal(kit.syntheticCalls.length, notices, "被拒不通知")
        assert.equal(row.roundMessageIDs?.has("msg-old-ready") ?? false, false, "被拒消息不写入 roundMessageIDs")
        // 严格晚于 record.at 的新回执（同文、不同新 ID）仍正常提交、释放、勾账并通知。
        kit.idle({ sessionID: child, background: [], status: "completed", success: true, messages: [{ role: "assistant", id: "msg-new-ready", time: { created: at + 1 }, content: "STATUS: ready\nFILES: none" }] })
        await __settleIdleNotifyForTest()
        const [done] = __inflightSnapshotForTest(parent)
        assert.deepEqual([done.completeState, done.released], ["ready", true])
        assert.match(readFileSync(todo, "utf8"), /改门路径判定 ✅/)
        assert.equal(kit.syntheticCalls.length, notices + 1)
      }

      // 场景二：先发 [旧 ready（createdAt === T）, 被拒的新 ID, 已知旧 waiting] 被拒，不得把任何 ID 灌进
      // roundMessageIDs；随后去掉时间戳重放旧 ready 仍须被拒。
      {
        const parent = "p2-fix4-pollute", child = "ses-fix4-pollute"
        const event = { ...dispatchOf(parent, "rt-deep", "#1 工作\n可改文件：plugin/router-kit-t.js"), id: "old" }
        kit.toolBefore(event)
        kit.toolAfter({ ...event, result: { metadata: { sessionID: child } } })
        const todo = join(dir, ".router", "sessions", parent, "todo.md")
        const knownWaiting = { role: "assistant", id: "msg-known-waiting", content: "STATUS: waiting\nFILES: none" }
        kit.idle({ sessionID: child, background: [], messages: [structuredClone(knownWaiting)] })
        await __settleIdleNotifyForTest()
        const resume = { ...event, id: "new", input: { ...event.input, sessionID: child } }
        kit.toolBefore(resume)
        kit.toolAfter(resume)
        const [current] = __inflightSnapshotForTest(parent)
        const at = current.at
        const notices = kit.syntheticCalls.length
        const before = readFileSync(todo, "utf8")
        const staleTimed = { role: "assistant", id: "msg-old-ready", time: { created: at }, content: "STATUS: ready\nFILES: none\nEVIDENCE: 旧轮 ready" }
        const newButRejected = { role: "assistant", id: "msg-new-in-rejected", time: { created: at + 1 }, content: "STATUS: ready\nFILES: none\nEVIDENCE: 被拒载荷" }
        kit.idle({ sessionID: child, background: [], status: "completed", success: true, messages: [structuredClone(staleTimed), structuredClone(newButRejected), structuredClone(knownWaiting)] })
        await __settleIdleNotifyForTest()
        let [row] = __inflightSnapshotForTest(parent)
        assert.deepEqual([row.completeState, row.released, Number(readFileSync(todo, "utf8") !== before)], [null, false, 0], "含已知旧 waiting 的载荷整体被拒")
        assert.equal(kit.syntheticCalls.length, notices)
        assert.equal(row.roundMessageIDs?.size ?? 0, 0, "被拒 payload 不得灌注 roundMessageIDs")
        for (const [label, msg] of [
          ["去掉时间戳的旧 ready", { role: "assistant", id: "msg-old-ready", content: "STATUS: ready\nFILES: none\nEVIDENCE: 旧轮 ready" }],
          ["被拒载荷中的新 ID 去时间戳", { role: "assistant", id: "msg-new-in-rejected", content: "STATUS: ready\nFILES: none\nEVIDENCE: 被拒载荷" }],
        ]) {
          kit.idle({ sessionID: child, background: [], status: "completed", success: true, messages: [structuredClone(msg)] })
          await __settleIdleNotifyForTest()
          row = __inflightSnapshotForTest(parent)[0]
          assert.deepEqual([row.completeState, row.released, Number(readFileSync(todo, "utf8") !== before)], [null, false, 0], label)
          assert.equal(kit.syntheticCalls.length, notices, label)
        }
        // 随后真正晚于续派时刻的新回执仍正常提交、释放、勾账并通知。
        kit.idle({ sessionID: child, background: [], status: "completed", success: true, messages: [{ role: "assistant", id: "msg-fresh", time: { created: at + 2 }, content: "STATUS: ready\nFILES: none" }] })
        await __settleIdleNotifyForTest()
        const [done] = __inflightSnapshotForTest(parent)
        assert.deepEqual([done.completeState, done.released], ["ready", true])
        assert.match(readFileSync(todo, "utf8"), /改门路径判定 ✅/)
        assert.equal(kit.syntheticCalls.length, notices + 1)
      }

      // 场景三：本轮带时间戳证据（createdAt > record.at）观察过的 ID，后续省略时间戳的回执仍被认可。
      {
        const parent = "p2-fix4-observed", child = "ses-fix4-observed"
        const event = { ...dispatchOf(parent, "rt-deep", "#1 工作\n可改文件：plugin/router-kit-t.js"), id: "old" }
        kit.toolBefore(event)
        kit.toolAfter({ ...event, result: { metadata: { sessionID: child } } })
        const resume = { ...event, id: "new", input: { ...event.input, sessionID: child } }
        kit.toolBefore(resume)
        kit.toolAfter(resume)
        const at = __inflightSnapshotForTest(parent)[0].at
        kit.idle({ sessionID: child, background: [], status: "completed", success: true, messages: [
          { info: { role: "assistant", id: "msg-observed", time: { created: at + 1 } }, content: "STATUS: ready\nFILES: none" },
          { role: "assistant", id: "msg-observed", content: "STATUS: ready\nFILES: none\nEVIDENCE: 同 ID 省略时间戳" },
        ] })
        await __settleIdleNotifyForTest()
        const [done] = __inflightSnapshotForTest(parent)
        assert.deepEqual([done.completeState, done.released], ["ready", true], "本轮时间戳证据观察过的 ID 省略时间戳仍提交")
        assert.equal(done.roundMessageIDs?.has("msg-observed"), true)
      }
    })
  } finally {
    old === undefined ? delete process.env.ROUTER_KIT_T_AUTO_DONE : process.env.ROUTER_KIT_T_AUTO_DONE = old
    __resetForTest()
  }
})

test("P2-fix4 IDLE_RELEASE=0 时已收完整回执未释放，后端在途计数仍为 1", async () => {
  const { __settleIdleNotifyForTest } = await import("../plugin/router-kit-t.js")
  const kit = await boot()
  const previous = process.env.ROUTER_KIT_T_IDLE_RELEASE
  process.env.ROUTER_KIT_T_IDLE_RELEASE = "0"
  try {
    await inFreshCwd("p2-fix4-release0", TODO_OK, async () => {
      const parent = "p2-fix4-release0", child = "ses-fix4-release0"
      const event = { ...dispatchOf(parent, "rt-deep", "#1 工作\n可改文件：plugin/router-kit-t.js"), id: "old" }
      kit.toolBefore(event)
      kit.toolAfter({ ...event, result: { metadata: { sessionID: child } } })
      assert.equal(__inflightCountForTest(parent), 1)
      kit.idle({ sessionID: child, background: [], status: "completed", messages: [{ role: "assistant", id: "msg-r0", time: { created: Date.now() }, content: "STATUS: ready\nFILES: none" }] })
      await __settleIdleNotifyForTest()
      const [row] = __inflightSnapshotForTest(parent)
      assert.deepEqual([row.completeState, Boolean(row.released)], ["ready", false], "开关为 0 时收到回执但不释放")
      assert.equal(__inflightCountForTest(parent), 1, "后端 inflightCount 仍计 1 个在飞")
    })
  } finally {
    previous === undefined ? delete process.env.ROUTER_KIT_T_IDLE_RELEASE : process.env.ROUTER_KIT_T_IDLE_RELEASE = previous
    __resetForTest()
  }
})

test("execute.after 自动 progress：仅记录 rt-* 子会话，支持关闭、截断与无目录 fail-open", async () => {
  const previous = process.env.ROUTER_KIT_T_AUTO_PROGRESS
  delete process.env.ROUTER_KIT_T_AUTO_PROGRESS
  const kit = await boot()
  try {
    await inFreshCwd("auto-progress", undefined, async ({ dir }) => {
      const file = (sid) => join(dir, ".router", "auto-progress", `${sid}.log`)
      kit.toolAfter({ agent: "rt-deep", tool: "write", sessionID: "worker-auto", input: { path: "note.md", content: "hello" } })
      assert.equal(existsSync(file("worker-auto")), true)
      const row = readFileSync(file("worker-auto"), "utf8").trim()
      assert.match(row, /tool=write ok/)
      assert.match(row, /content/)

      kit.toolAfter({ agent: "router", tool: "write", sessionID: "router-auto", input: { content: "ignored" } })
      assert.equal(existsSync(file("router-auto")), false, "router 自己不记")

      process.env.ROUTER_KIT_T_AUTO_PROGRESS = " false "
      kit.toolAfter({ agent: "rt-deep", tool: "edit", sessionID: "disabled-auto", input: {} })
      assert.equal(existsSync(file("disabled-auto")), false, "显式关闭不写")
      delete process.env.ROUTER_KIT_T_AUTO_PROGRESS

      kit.toolAfter({ agent: "rt-deep", tool: "edit", sessionID: "long-auto", input: { content: "x".repeat(400) } })
      const longRow = readFileSync(file("long-auto"), "utf8").trim()
      assert.match(longRow, /tool=edit ok/)
      assert.ok(longRow.length < 220, `参数摘要应被截断，实际 ${longRow.length} 字符`)
    })

    const noBase = await boot({ directory: "" })
    assert.doesNotThrow(() => noBase.toolAfter({ agent: "rt-deep", tool: "read", sessionID: "no-base-auto", input: {} }))
  } finally {
    if (previous === undefined) delete process.env.ROUTER_KIT_T_AUTO_PROGRESS
    else process.env.ROUTER_KIT_T_AUTO_PROGRESS = previous
  }
})

test("auto progress JSONL：edit 记录 path/bytes/sha8，失败事件 ok=false", async () => {
  const { __inflightSnapshotForTest, sliceProgressSummary } = await import("../plugin/router-kit-t.js")
  const kit = await boot()
  try {
    await inFreshCwd("auto-progress-jsonl", TODO_OK, async ({ dir }) => {
      const parent = "jsonl-parent"
      const child = "ses-jsonl-child"
      const target = join(dir, "changed.txt")
      writeFileSync(target, "0123456789\n")
      await dispatchedChild(kit, parent, "jsonl-slice", child)
      kit.toolAfter({ agent: "rt-deep", tool: "edit", sessionID: child, input: { path: target }, error: null })
      const record = __inflightSnapshotForTest(parent)[0]
      const file = join(dir, ".router", "sessions", parent, "progress", `${record.sliceId}.prog.jsonl`)
      const row = JSON.parse(readFileSync(file, "utf8").trim())
      assert.equal(row.path, target)
      assert.equal(row.bytes, 11)
      assert.match(row.sha8, /^[a-f0-9]{8}$/)
      assert.equal(row.ok, true)
      kit.toolAfter({ agent: "rt-deep", tool: "write", sessionID: child, input: { path: target }, error: new Error("write failed") })
      const summary = sliceProgressSummary(dir, parent, record.sliceId)
      assert.equal(summary.rows.length, 2)
      assert.equal(summary.rows[1].ok, false)
      assert.deepEqual(summary.paths, [target])
    })
  } finally {
    __resetForTest()
  }
})

/* --- 在飞账改按子会话登记/释放（idle 释放 + 占位补全）----------------------------------------
 * 派一次 + 用 after 补全成一条正式记录，返回 release 时可用的工具。
 * ------------------------------------------------------------------------------------------- */
async function dispatchedChild(kit, parentSessionID, callId, childSessionID) {
  const prompt = `片${callId}\n可改文件：test/router-kit-t.test.mjs`
  kit.toolBefore({ agent: "router", tool: "subagent", sessionID: parentSessionID, id: callId, input: { agent: "rt-deep", prompt } })
  kit.toolAfter({
    tool: "subagent",
    sessionID: parentSessionID,
    id: callId,
    result: { metadata: { sessionID: childSessionID } },
    input: { agent: "rt-deep", prompt },
  })
}

test("inflight 续派：旧子会话已释放，after 无 ID 仍通知并释放", async () => {
  const { __setStaleNotifierForTest, __settleIdleNotifyForTest } = await import("../plugin/router-kit-t.js")
  const kit = await boot()
  const notices = []
  let lists = 0
  kit.ctx.session.list = async () => { lists++; return { data: [] } }
  __setStaleNotifierForTest(async (sessionID, text) => notices.push({ sessionID, text }))
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  try {
    await inFreshCwd("inflight-resume-released", TODO_OK, async () => {
      const input = { agent: "rt-deep", prompt: "续派\n可改文件：test/router-kit-t.test.mjs", sessionID: "ses_old_123" }
      kit.toolBefore({ agent: "router", tool: "subagent", sessionID: "sess-resume", id: "resume-1", input })
      kit.toolAfter({ tool: "subagent", sessionID: "sess-resume", id: "resume-1", output: "done", input })
      assert.equal(__inflightSnapshotForTest("sess-resume")[0].pending, false)
      kit.idle({ sessionID: "ses_old_123", background: [] })
      await __settleIdleNotifyForTest()
      assert.equal(lists, 0, "续派无需按创建时间恢复")
      assert.equal(notices.length, 1)
      assert.equal(notices[0].sessionID, "sess-resume")
      assert.equal(__inflightCountForTest("sess-resume"), 0)
    })
  } finally {
    __setStaleNotifierForTest(null)
    delete process.env.ROUTER_KIT_T_PLAN_GATE
    __resetForTest()
  }
})

test("inflight 续派：同一在飞子会话 follow-up 不重复占槽", async () => {
  const { __setStaleNotifierForTest, __settleIdleNotifyForTest } = await import("../plugin/router-kit-t.js")
  const kit = await boot()
  const notices = []
  __setStaleNotifierForTest(async (sessionID) => notices.push(sessionID))
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  try {
    await inFreshCwd("inflight-resume-live", TODO_OK, async () => {
      await dispatchedChild(kit, "sess-follow", "first", "ses_follow_child")
      const input = { agent: "rt-deep", prompt: "follow-up\n可改文件：test/router-kit-t.test.mjs", sessionID: "ses_follow_child" }
      kit.toolBefore({ agent: "router", tool: "subagent", sessionID: "sess-follow", id: "follow", input })
      assert.equal(__inflightCountForTest("sess-follow"), 1)
      kit.toolAfter({ tool: "subagent", sessionID: "sess-follow", id: "follow", output: "done", input })
      kit.idle({ sessionID: "ses_follow_child", background: [] })
      await __settleIdleNotifyForTest()
      assert.deepEqual(notices, ["sess-follow"])
      assert.equal(__inflightCountForTest("sess-follow"), 0)
    })
  } finally {
    __setStaleNotifierForTest(null)
    delete process.env.ROUTER_KIT_T_PLAN_GATE
    __resetForTest()
  }
})

test("inflight⑤：execute.after 拿不到 sessionID -> 保留 pending（靠判死兜底），不抛", async () => {
  const kit = await boot()
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  try {
    await inFreshCwd("inflight-pending", TODO_OK, async () => {
      kit.toolBefore({ agent: "router", tool: "subagent", sessionID: "sess-pending", id: "call_p", input: { agent: "rt-deep", prompt: "片一\n可改文件：test/router-kit-t.test.mjs" } })
      assert.doesNotThrow(() =>
        kit.toolAfter({ tool: "subagent", sessionID: "sess-pending", id: "call_p", output: "started", input: { agent: "rt-deep", prompt: "片一\n可改文件：test/router-kit-t.test.mjs" } }),
      )
      const rows = __inflightSnapshotForTest("sess-pending")
      assert.equal(rows.length, 1, "拿不到子会话 ID 也留着账，不许静默丢")
      assert.equal(rows[0].pending, true, "仍是占位")
      assert.equal(rows[0].childSessionID, "", "没有子会话 ID")
    })
  } finally {
    delete process.env.ROUTER_KIT_T_PLAN_GATE
    __resetForTest()
  }
})

test("inflight⑪：pending 占位超判死线 -> 直接删、留一行 prune 日志、在飞数减少", async () => {
  const kit = await boot()
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  try {
    await inFreshCwd("inflight-prune-pending", TODO_OK, async () => {
      // 预算 5 分钟 -> 判死线 min(5+5, upstream 20) = 10 分钟
      const prompt = "片一\n预算 5 分钟\n可改文件：test/router-kit-t.test.mjs"
      kit.toolBefore({ agent: "router", tool: "subagent", sessionID: "sess-prune", id: "call_pp", input: { agent: "rt-deep", prompt } })
      kit.toolAfter({ tool: "subagent", sessionID: "sess-prune", id: "call_pp", output: "started", input: { agent: "rt-deep", prompt } })
      assert.equal(__inflightCountForTest("sess-prune"), 1, "占位先占着名额")
      assert.equal(__inflightSnapshotForTest("sess-prune")[0].pending, true, "确实是没有 childSessionID 的占位")
      const logFile = process.env.ROUTER_KIT_T_LOG_FILE
      const before = existsSync(logFile) ? readFileSync(logFile, "utf8").length : 0
      __backdateInflightForTest("sess-prune", 11 * 60 * 1000)
      assert.equal(__inflightCountForTest("sess-prune"), 0, "过了判死线的占位被回收，名额归还")
      assert.equal(__inflightSnapshotForTest("sess-prune").length, 0, "记录真的从账上删掉了")
      const logged = existsSync(logFile) ? readFileSync(logFile, "utf8").slice(before) : ""
      assert.match(logged, /inflight prune: parent=sess-prune agent=rt-deep pending 超判死线已回收/, "回收要留一行日志")
    })
  } finally {
    delete process.env.ROUTER_KIT_T_PLAN_GATE
    __resetForTest()
  }
})

test("inflight⑫：pending 占位未到判死线 -> 保留，不误删", async () => {
  const kit = await boot()
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  try {
    await inFreshCwd("inflight-prune-keep", TODO_OK, async () => {
      const prompt = "片一\n预算 5 分钟\n可改文件：test/router-kit-t.test.mjs"
      kit.toolBefore({ agent: "router", tool: "subagent", sessionID: "sess-prune-keep", id: "call_kp", input: { agent: "rt-deep", prompt } })
      kit.toolAfter({ tool: "subagent", sessionID: "sess-prune-keep", id: "call_kp", output: "started", input: { agent: "rt-deep", prompt } })
      __backdateInflightForTest("sess-prune-keep", 60 * 1000)
      assert.equal(__inflightCountForTest("sess-prune-keep"), 1, "1 分钟远没到 10 分钟判死线：占位留着")
      assert.equal(__inflightSnapshotForTest("sess-prune-keep")[0].pending, true)
    })
  } finally {
    delete process.env.ROUTER_KIT_T_PLAN_GATE
    __resetForTest()
  }
})

test("inflight⑬：同会话里占位被回收，有 childSessionID 的活记录不受这条影响", async () => {
  const kit = await boot()
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  try {
    await inFreshCwd("inflight-prune-live", TODO_OK, async () => {
      await dispatchedChild(kit, "sess-prune-live", "call_live1", "ses-prune-live-1")
      const prompt = "片二\n预算 5 分钟\n可改文件：test/router-kit-t.test.mjs"
      kit.toolBefore({ agent: "router", tool: "subagent", sessionID: "sess-prune-live", id: "call_live2", input: { agent: "rt-deep", prompt } })
      kit.toolAfter({ tool: "subagent", sessionID: "sess-prune-live", id: "call_live2", output: "started", input: { agent: "rt-deep", prompt } })
      assert.equal(__inflightCountForTest("sess-prune-live"), 2)
      __backdateInflightForTest("sess-prune-live", 11 * 60 * 1000)
      assert.equal(__inflightCountForTest("sess-prune-live"), 1, "在飞数从 2 掉到 1")
      const rows = __inflightSnapshotForTest("sess-prune-live")
      assert.equal(rows.length, 1, "占位（判死 10 分钟）被删，正式记录（判死 20 分钟）留着")
      assert.equal(rows[0].childSessionID, "ses-prune-live-1", "留下的是有子会话 ID 的那条")
      assert.equal(rows[0].pending, false)
    })
  } finally {
    delete process.env.ROUTER_KIT_T_PLAN_GATE
    __resetForTest()
  }
})

test("inflight⑥：experimental.idle 且 background 不含该子会话 -> 释放、名额归还", async () => {
  const kit = await boot()
  process.env.ROUTER_KIT_T_MAX_PARALLEL = "1"
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  try {
    await inFreshCwd("inflight-idle-release", TODO_OK, async () => {
      await dispatchedChild(kit, "sess-idle", "call_i1", "ses-idle-child")
      assert.equal(__inflightCountForTest("sess-idle"), 1)
      assert.throws(
        () => kit.toolBefore({ agent: "router", tool: "subagent", sessionID: "sess-idle", id: "call_i2", input: { agent: "rt-deep", prompt: "片二\n可改文件：test/router-kit-t.test.mjs" } }),
        /已达上限 1/,
        "释放前名额被占着",
      )
      kit.idle({ sessionID: "ses-idle-child", background: [] })
      assert.equal(__inflightCountForTest("sess-idle"), 0, "idle 释放")
      assert.doesNotThrow(
        () => kit.toolBefore({ agent: "router", tool: "subagent", sessionID: "sess-idle", id: "call_i2", input: { agent: "rt-deep", prompt: "片二\n可改文件：test/router-kit-t.test.mjs" } }),
        "名额归还后可以接着派",
      )
    })
  } finally {
    delete process.env.ROUTER_KIT_T_MAX_PARALLEL
    delete process.env.ROUTER_KIT_T_PLAN_GATE
    __resetForTest()
  }
})

test("inflight⑦：idle 但 background 含该子会话 -> 还有活在跑，不释放", async () => {
  const kit = await boot()
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  try {
    await inFreshCwd("inflight-idle-bg", TODO_OK, async () => {
      await dispatchedChild(kit, "sess-bg", "call_b1", "ses-bg-child")
      kit.idle({ sessionID: "ses-bg-child", background: ["ses-bg-child"] })
      assert.equal(__inflightCountForTest("sess-bg"), 1, "background 里还有自己 -> 不释放")
      kit.idle({ sessionID: "ses-bg-child", background: { "ses-bg-child": true } })
      assert.equal(__inflightCountForTest("sess-bg"), 1, "对象形状的 background 也认")
      kit.idle({ sessionID: "ses-bg-child", background: ["ses-other"] })
      assert.equal(__inflightCountForTest("sess-bg"), 0, "background 里没有自己 -> 释放")
    })
  } finally {
    delete process.env.ROUTER_KIT_T_PLAN_GATE
    __resetForTest()
  }
})

test("inflight⑧：idle 的 sessionID 不匹配任何记录 -> 无副作用、不误删", async () => {
  const kit = await boot()
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  try {
    await inFreshCwd("inflight-idle-miss", TODO_OK, async () => {
      await dispatchedChild(kit, "sess-miss", "call_m1", "ses-miss-child")
      assert.doesNotThrow(() => kit.idle({ sessionID: "ses-unknown", background: [] }))
      assert.doesNotThrow(() => kit.idle({ sessionID: "", background: [] }), "空 sessionID 跳过不抛")
      assert.doesNotThrow(() => kit.idle({}), "畸形 payload 跳过不抛")
      assert.doesNotThrow(() => kit.idle(null), "null payload 跳过不抛")
      const rows = __inflightSnapshotForTest("sess-miss")
      assert.equal(rows.length, 1, "别人的 idle 不许动我的账")
      assert.equal(rows[0].childSessionID, "ses-miss-child")
    })
  } finally {
    delete process.env.ROUTER_KIT_T_PLAN_GATE
    __resetForTest()
  }
})

test("inflight⑨：ROUTER_KIT_T_IDLE_RELEASE=0 -> idle 不释放，退回纯巡检（判死仍有效）", async () => {
  const kit = await boot()
  const { __backdateInflightForTest } = await import("../plugin/router-kit-t.js")
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  process.env.ROUTER_KIT_T_IDLE_RELEASE = "0"
  try {
    await inFreshCwd("inflight-idle-off", TODO_OK, async () => {
      await dispatchedChild(kit, "sess-off-idle", "call_o1", "ses-off-child")
      kit.idle({ sessionID: "ses-off-child", background: [] })
      assert.equal(__inflightCountForTest("sess-off-idle"), 1, "开关=0 时 idle 不释放")
      // 兜底路径仍在：判死剪除。
      __backdateInflightForTest("sess-off-idle", 26 * 60 * 1000)
      assert.equal(__inflightCountForTest("sess-off-idle"), 0, "没预算的 25 分钟判死照旧生效")
    })
  } finally {
    delete process.env.ROUTER_KIT_T_PLAN_GATE
    delete process.env.ROUTER_KIT_T_IDLE_RELEASE
    __resetForTest()
  }
})

/* --- 在飞记录的片名：优先用编排表里定位到的那一行「片」列 -------------------------------------
 * 子会话结束时注入的兜底通知会念 record.slice。以前这里取 prompt 首行（实际派活时是纪律句
 * `[exec] 只读…`），跟表里的片名对不上；门链已经用 dispatchRow 定位过本片，就把那一行的「片」
 * 列传下来复用，定位不到（表缺失 / worker 无行 / 整门关掉）才回落 prompt 首行。
 * ------------------------------------------------------------------------------------------- */
test("inflight 片名①：表里定位得到本片 -> 记录 slice 用表内「片」列，不是 prompt 首行", async () => {
  const kit = await boot()
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  try {
    await inFreshCwd("inflight-slice-name", TODO_OK, async () => {
      kit.toolBefore(
        dispatchOf("sess-slice-name", "rt-deep", "[exec] 只读短任务，只回三项结果。\n可改文件：test/router-kit-t.test.mjs"),
      )
      const rows = __inflightSnapshotForTest("sess-slice-name")
      assert.equal(rows.length, 1, "放行的那一片记进在飞账")
      assert.equal(rows[0].slice, "改门路径判定", "取 rt-deep 那一行的「片」列")
      assert.notEqual(rows[0].slice, "[exec] 只读短任务，只回三项结果。", "不再是 prompt 首行")
    })
  } finally {
    delete process.env.ROUTER_KIT_T_PLAN_GATE
    __resetForTest()
  }
})

test("inflight 片名②：定位不到本片 -> 回落 prompt 首行（表缺失 / worker 无行两种）", async () => {
  const kit = await boot()
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  try {
    // 表缺失：门链 fail-open，没有定位结果。
    await inFreshCwd("inflight-slice-no-table", undefined, async () => {
      kit.toolBefore(
        dispatchOf("sess-slice-no-table", "rt-deep", "[exec] 只读短任务，只回三项结果。\n可改文件：test/router-kit-t.test.mjs"),
      )
      assert.equal(
        __inflightSnapshotForTest("sess-slice-no-table")[0].slice,
        "[exec] 只读短任务，只回三项结果。",
        "没有表 -> prompt 首行，行为与改动前一致",
      )
    })
    // 表在、但没有这个 worker 的行：orchestrationVerdict 会先拒，这里关掉它专测片名回落。
    process.env.ROUTER_KIT_T_ORCH_GATE = "0"
    process.env.ROUTER_KIT_T_FILE_CLASH = "0"
    const noRow = planned([TODO_HEADER, TODO_SEP, "| 1 | 只读定位 | rt-locator | — | B1 | — |"])
    await inFreshCwd("inflight-slice-no-row", noRow, async () => {
      kit.toolBefore(
        dispatchOf("sess-slice-no-row", "rt-deep", "[exec] 只读短任务，只回三项结果。\n可改文件：test/router-kit-t.test.mjs"),
      )
      assert.equal(
        __inflightSnapshotForTest("sess-slice-no-row")[0].slice,
        "[exec] 只读短任务，只回三项结果。",
        "worker 无行 -> 仍是 prompt 首行",
      )
    })
  } finally {
    delete process.env.ROUTER_KIT_T_PLAN_GATE
    delete process.env.ROUTER_KIT_T_ORCH_GATE
    delete process.env.ROUTER_KIT_T_FILE_CLASH
    __resetForTest()
  }
})

test("inflight 片名③：表内「片」列超长 -> 截断到 40 字，不把通知撑爆", async () => {
  const kit = await boot()
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  const longPiece = "把这一片的名字写得非常非常长一直写到超过四十个字以验证截断逻辑确实生效没有遗漏并且还能继续写下去"
  assert.ok(longPiece.length > 40, "fixture 本身要超过 40 字")
  try {
    const table = planned([TODO_HEADER, TODO_SEP, `| 1 | ${longPiece} | rt-deep | plugin/router-kit-t.js | B1 | — |`])
    await inFreshCwd("inflight-slice-long", table, async () => {
      kit.toolBefore(
        dispatchOf("sess-slice-long", "rt-deep", "[exec] 只读短任务。\n可改文件：test/router-kit-t.test.mjs"),
      )
      const slice = __inflightSnapshotForTest("sess-slice-long")[0].slice
      assert.equal(slice.length, 40, "截到 40 字")
      assert.equal(slice, longPiece.slice(0, 40), "取的是「片」列前 40 字，不是 prompt 首行")
    })
  } finally {
    delete process.env.ROUTER_KIT_T_PLAN_GATE
    __resetForTest()
  }
})

test("idle 通知①：子会话 idle 命中记录 -> 向父会话注入一次，含片标签与用时", async () => {
  const { __backdateInflightForTest, __setStaleNotifierForTest, __settleIdleNotifyForTest } = await import("../plugin/router-kit-t.js")
  const kit = await boot()
  const notices = []
  __setStaleNotifierForTest(async (sessionID, text) => {
    notices.push({ sessionID, text })
  })
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  try {
    await inFreshCwd("idle-notify", TODO_OK, async () => {
      await dispatchedChild(kit, "sess-notify", "call_n1", "ses-notify-child")
      // 已跑 6.5 分钟：正文里必须是一位小数的实际用时，不是预算。
      __backdateInflightForTest("sess-notify", Math.round(6.5 * 60 * 1000))
      kit.idle({ sessionID: "ses-notify-child", background: [] })
      await __settleIdleNotifyForTest()
      assert.equal(notices.length, 1, "idle 结束注入一条")
      assert.equal(notices[0].sessionID, "sess-notify", "注入对象是父会话，不是子会话")
      // 片名取编排表里定位到的那一行「片」列（rt-deep = TODO_OK 第 1 行），不再是 prompt 首行「片call_n1」。
      assert.match(notices[0].text, /片完成｜slice=改门路径判定｜agent=rt-deep｜状态=unknown｜用时=6\.5分钟（预算=未声明）/)
      assert.match(notices[0].text, /摘要：/, "包含摘要")
      assert.match(notices[0].text, /进度\/回执：.*子会话：ses-notify-child/, "提供路径和子会话")
      assert.match(notices[0].text, /请核对产出后决定下一步/, "给出下一步动作")
      assert.equal(__inflightCountForTest("sess-notify"), 0, "释放语义不变")
      // slice 为空时回落 agent（正文里出现的是 worker 名）。
      const { __idleNotifyTextForTest } = await import("../plugin/router-kit-t.js")
      const fallback = __idleNotifyTextForTest(
        { slice: "", agent: "rt-verify", startedAt: Date.now() - 390000, budgetMin: 12 },
        Date.now(),
      )
      assert.match(fallback, /第 rt-verify 片已结束（用时 6\.5 分钟，预算 12 分钟）/, "slice 空 -> 用 agent；预算照写")
    })
  } finally {
    __setStaleNotifierForTest(null)
    delete process.env.ROUTER_KIT_T_PLAN_GATE
    __resetForTest()
  }
})

test("receipt-contract：非首行 STATUS 保留正文并标记格式错误", async () => {
  const { __settleIdleNotifyForTest } = await import("../plugin/router-kit-t.js")
  const kit = await boot()
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  try {
    await inFreshCwd("receipt-invalid", TODO_OK, async () => {
      await dispatchedChild(kit, "receipt-parent", "receipt-call", "ses_receipt")
      kit.idle({ sessionID: "ses_receipt", background: [], messages: [{ role: "assistant", tokens_out: 0, content: "已有结论。\nSTATUS: ready\nFILES: none" }] })
      await __settleIdleNotifyForTest()
      const notice = kit.syntheticCalls.find((call) => call.sessionID === "receipt-parent").text
      assert.match(notice, /状态=failed\(invalid-receipt\)/)
      assert.match(notice, /已有结论。.*STATUS: ready.*FILES: none/)
      assert.doesNotMatch(notice, /empty-reply|模型链/)
    })
  } finally { delete process.env.ROUTER_KIT_T_PLAN_GATE; __resetForTest() }
})

test("receipt-contract：状态矩阵、缺 token、工具痕迹与摘要上限", async () => {
  const { __settleIdleNotifyForTest } = await import("../plugin/router-kit-t.js")
  const kit = await boot()
  const previous = process.env.ROUTER_KIT_T_COMPLETE_SUMMARY_CHARS
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  process.env.ROUTER_KIT_T_COMPLETE_SUMMARY_CHARS = "24"
  try {
    await inFreshCwd("receipt-matrix", TODO_OK, async ({ dir }) => {
      const cases = [
        ...["progress", "waiting", "ready", "blocked", "failed", "dropped"].map((state) => [{ messages: [{ role: "assistant", content: `STATUS: ${state}\nFILES: none` }] }, state]),
        [{ messages: [{ role: "assistant", content: "有实质正文" }] }, "failed(invalid-receipt)"],
        [{ messages: [{ role: "assistant", tokens_out: 0, content: " " }] }, "empty-reply"],
        [{ messages: [{ role: "assistant", content: " " }] }, "unknown"],
        [{ messages: [{ role: "assistant", tokens_out: 0, parts: [{ type: "tool", text: "STATUS: ready" }] }] }, "unknown"],
        [{ messages: [{ role: "assistant", tokens_out: 1, content: "STATUS: ready" }], status: "cancelled" }, "cancelled"],
        [{ messages: [{ role: "assistant", tokens_out: 1, content: "STATUS: ready" }], status: "failed" }, "failed"],
        [{ messages: [{ role: "assistant", tokens_out: 1, content: "STATUS: failed" }], status: "completed" }, "failed"],
        [{ messages: [{ role: "assistant", content: "正文" + "长".repeat(1000) }] }, "failed(invalid-receipt)"],
      ]
      for (const [index, [payload, state]] of cases.entries()) {
        const parent = `matrix-parent-${index}`, child = `ses_matrix_${index}`
        writeScopedTodo(parent, TODO_OK)
        const todo = join(dir, ".router", "sessions", parent, "todo.md")
        const before = readFileSync(todo, "utf8")
        await dispatchedChild(kit, parent, `matrix-call-${index}`, child)
        kit.idle({ sessionID: child, background: [], status: "completed", ...payload })
        await __settleIdleNotifyForTest()
        const notice = kit.syntheticCalls.find((call) => call.sessionID === parent)?.text
        assert.ok(notice, `case ${index} notice`)
        assert.ok(notice.includes(`状态=${state}｜`), `case ${index}: ${notice}`)
        assert.ok(notice.length < 500, `case ${index}: notice must stay bounded`)
        assert.ok(notice.includes(`子会话：${child}`))
        const after = readFileSync(todo, "utf8")
        if (state === "ready") assert.match(after, /改门路径判定 ✅/, `case ${index}: ready 标记完成`)
        else assert.equal(after, before, `case ${index}: ${state} 不得修改账本`)
      }
    })
  } finally {
    previous === undefined ? delete process.env.ROUTER_KIT_T_COMPLETE_SUMMARY_CHARS : process.env.ROUTER_KIT_T_COMPLETE_SUMMARY_CHARS = previous
    delete process.env.ROUTER_KIT_T_PLAN_GATE
    __resetForTest()
  }
})

test("receipt-contract：blocked 通知区分工具痕迹且不勾账", async () => {
  const { __settleIdleNotifyForTest } = await import("../plugin/router-kit-t.js")
  const kit = await boot()
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  try {
    await inFreshCwd("receipt-blocked", TODO_OK, async ({ dir }) => {
      for (const hasTool of [true, false]) {
        const parent = `blocked-parent-${hasTool}`, child = `ses_blocked_${hasTool}`
        writeScopedTodo(parent, TODO_OK)
        const todo = join(dir, ".router", "sessions", parent, "todo.md")
        const before = readFileSync(todo, "utf8")
        await dispatchedChild(kit, parent, `blocked-call-${hasTool}`, child)
        const content = "STATUS: blocked\nFILES: none\nBLOCKERS: 缺少输入"
        const messages = [{ role: "assistant", content, ...(hasTool ? { parts: [{ type: "tool", name: "read" }] } : {}) }]
        const event = { sessionID: child, background: [], status: "succeeded", messages }
        kit.idle(event)
        await __settleIdleNotifyForTest()
        kit.idle(event)
        await __settleIdleNotifyForTest()
        const notices = kit.syntheticCalls.filter((call) => call.sessionID === parent)
        assert.equal(notices.length, 1)
        assert.match(notices[0].text, /片阻塞｜.*状态=blocked/)
        assert.match(notices[0].text, /STATUS: blocked FILES: none BLOCKERS: 缺少输入/)
        assert.doesNotMatch(notices[0].text, /empty-reply|空回执|模型链/)
        if (hasTool) assert.doesNotMatch(notices[0].text, /当前上下文未见工具调用/)
        else assert.match(notices[0].text, /当前上下文未见工具调用，请核对 BLOCKERS/)
        assert.equal(readFileSync(todo, "utf8"), before)
      }
      await dispatchedChild(kit, "missing-context-parent", "missing-context-call", "ses_missing_context")
      kit.idle({ sessionID: "ses_missing_context", background: [], status: "succeeded", contextAttempted: true })
      await __settleIdleNotifyForTest()
      const missing = kit.syntheticCalls.filter((call) => call.sessionID === "missing-context-parent")
      assert.equal(missing.length, 1)
      assert.match(missing[0].text, /状态=unknown/)
      assert.doesNotMatch(missing[0].text, /当前上下文未见工具调用|empty-reply|模型链/)
    })
  } finally { delete process.env.ROUTER_KIT_T_PLAN_GATE; __resetForTest() }
})

test("完成通知：摘要截断、resume、空回执合并及关闭开关", async () => {
  const { __settleIdleNotifyForTest } = await import("../plugin/router-kit-t.js")
  const names = ["ROUTER_KIT_T_PLAN_GATE", "ROUTER_KIT_T_COMPLETE_SUMMARY_CHARS", "ROUTER_KIT_T_COMPLETE_NOTICE", "ROUTER_KIT_T_IDLE_NOTIFY"]
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]))
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  process.env.ROUTER_KIT_T_COMPLETE_SUMMARY_CHARS = "5"
  try {
    const kit = await boot()
    await inFreshCwd("complete-notice", TODO_OK, async () => {
      const send = async (parent, child, content, tokens = 1) => {
        await dispatchedChild(kit, parent, child, child)
        kit.idle({ sessionID: child, background: [], messages: [{ role: "assistant", tokens_out: tokens, content }] })
        await __settleIdleNotifyForTest()
        await flush()
        return kit.syntheticCalls.filter((call) => call.sessionID === parent)
      }
      const complete = await send("complete-parent", "ses_complete", "abc   defghi")
      assert.equal(complete.length, 1)
      assert.equal(complete[0].resume, true)
      assert.match(complete[0].text, /摘要：abc d…（截断）/)
      assert.match(complete[0].text, /子会话：ses_complete/)
      const empty = await send("empty-parent", "ses_empty_complete", "", 0)
      assert.equal(empty.length, 1)
      assert.match(empty[0].text, /片空回执.*状态=empty-reply/)
      assert.match(empty[0].text, /（无 assistant 输出、无工具调用）/)
      assert.match(empty[0].text, /请检查该 worker 的模型链/)
      process.env.ROUTER_KIT_T_COMPLETE_NOTICE = "0"
      const legacy = await send("legacy-parent", "ses_legacy", "hello")
      assert.equal(legacy.length, 1)
      assert.match(legacy[0].text, /回执可能丢失/)
      assert.equal(legacy[0].resume, undefined)
      delete process.env.ROUTER_KIT_T_COMPLETE_NOTICE
      process.env.ROUTER_KIT_T_IDLE_NOTIFY = "0"
      assert.equal((await send("disabled-parent", "ses_disabled", "hello")).length, 0)
    })
  } finally {
    for (const name of names) previous[name] === undefined ? delete process.env[name] : process.env[name] = previous[name]
    __resetForTest()
  }
})

test("完成通知：无 messages 时识别 context 空 assistant", async () => {
  const { __settleIdleNotifyForTest } = await import("../plugin/router-kit-t.js")
  const kit = await boot()
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  try {
    await inFreshCwd("complete-context-empty", TODO_OK, async () => {
      let reads = 0
      kit.ctx.session.context = async () => { reads++; return { data: [{ type: "assistant", content: [] }] } }
      await dispatchedChild(kit, "ctx-empty-parent", "ctx-empty-call", "ses_ctx_empty")
      kit.idle({ sessionID: "ses_ctx_empty", background: [] })
      await __settleIdleNotifyForTest()
      const notices = kit.syntheticCalls.filter((call) => call.sessionID === "ctx-empty-parent")
      assert.equal(notices.length, 1)
      assert.match(notices[0].text, /状态=empty-reply/)
      assert.match(notices[0].text, /（无 assistant 输出、无工具调用）/)
      assert.match(notices[0].text, /请检查该 worker 的模型链/)
      assert.equal(reads, 1)
    })
  } finally { delete process.env.ROUTER_KIT_T_PLAN_GATE; __resetForTest() }
})

test("完成通知：默认释放后重复 idle 不再发送旧告警", async () => {
  const { __settleIdleNotifyForTest } = await import("../plugin/router-kit-t.js")
  const kit = await boot()
  const previous = process.env.ROUTER_KIT_T_IDLE_RELEASE
  delete process.env.ROUTER_KIT_T_IDLE_RELEASE
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  try {
    await inFreshCwd("complete-repeat-empty", TODO_OK, async () => {
      await dispatchedChild(kit, "repeat-empty-parent", "repeat-empty-call", "ses_repeat_empty")
      const event = { sessionID: "ses_repeat_empty", background: [], messages: [{ role: "assistant", tokens_out: 0, content: "" }] }
      kit.idle(event)
      await __settleIdleNotifyForTest()
      kit.idle(event)
      await __settleIdleNotifyForTest()
      await flush()
      const notices = kit.syntheticCalls.filter((call) => call.sessionID === "repeat-empty-parent")
      assert.equal(notices.length, 1)
      assert.match(notices[0].text, /状态=empty-reply/)
    })
  } finally { previous === undefined ? delete process.env.ROUTER_KIT_T_IDLE_RELEASE : process.env.ROUTER_KIT_T_IDLE_RELEASE = previous; delete process.env.ROUTER_KIT_T_PLAN_GATE; __resetForTest() }
})

test("完成通知后巡检不发超时提醒并静默回收", async () => {
  const { __settleIdleNotifyForTest, __setStaleNotifierForTest } = await import("../plugin/router-kit-t.js")
  const notices = []
  const kit = await boot()
  __setStaleNotifierForTest(async (sessionID, text) => notices.push({ sessionID, text }))
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  process.env.ROUTER_KIT_T_IDLE_RELEASE = "0"
  try {
    await inFreshCwd("complete-sweep", TODO_OK, async () => {
      await dispatchedChild(kit, "sweep-parent", "sweep-call", "ses_sweep_complete")
      kit.idle({ sessionID: "ses_sweep_complete", background: [] })
      await __settleIdleNotifyForTest()
      __backdateInflightForTest("sweep-parent", 30 * 60 * 1000)
      __sweepInflightForTest()
      await flush()
      assert.equal(notices.length, 1)
      assert.match(notices[0].text, /片完成/)
      assert.equal(__inflightSnapshotForTest("sweep-parent").length, 0)
    })
  } finally {
    delete process.env.ROUTER_KIT_T_PLAN_GATE
    delete process.env.ROUTER_KIT_T_IDLE_RELEASE
    __setStaleNotifierForTest(null)
    __resetForTest()
  }
})

test("完成通知：宿主 idle 无 messages 时从 session.context 读取摘要", async () => {
  const { __settleIdleNotifyForTest } = await import("../plugin/router-kit-t.js")
  const previous = process.env.ROUTER_KIT_T_PLAN_GATE
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  const kit = await boot()
  const calls = []
  kit.ctx.session.context = async (input) => {
    calls.push(input)
    return [{ type: "assistant", content: [{ type: "reasoning", text: "hidden" }, { type: "text", text: "真实回执" }] }]
  }
  try {
    await inFreshCwd("complete-context", TODO_OK, async () => {
      await dispatchedChild(kit, "context-parent", "context-call", "ses_context_child")
      kit.idle({ sessionID: "ses_context_child", background: [] })
      await __settleIdleNotifyForTest()
      assert.deepEqual(calls, [{ sessionID: "ses_context_child" }])
      assert.match(kit.syntheticCalls.find((call) => call.sessionID === "context-parent").text, /摘要：真实回执/)
    })
  } finally {
    previous === undefined ? delete process.env.ROUTER_KIT_T_PLAN_GATE : process.env.ROUTER_KIT_T_PLAN_GATE = previous
    __resetForTest()
  }
})

test("idle 通知②：同一子会话重复 idle -> 只注入一次（记录没被释放时也只有一个标记）", async () => {
  const { __setStaleNotifierForTest, __settleIdleNotifyForTest } = await import("../plugin/router-kit-t.js")
  const kit = await boot()
  const notices = []
  __setStaleNotifierForTest(async (sessionID, text) => {
    notices.push({ sessionID, text })
  })
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  // 释放关掉：记录留在账上，重复 idle 才有第二次机会去重（否则删了记录，第二次天然不发）。
  process.env.ROUTER_KIT_T_IDLE_RELEASE = "0"
  try {
    await inFreshCwd("idle-notify-once", TODO_OK, async () => {
      await dispatchedChild(kit, "sess-once", "call_u1", "ses-once-child")
      kit.idle({ sessionID: "ses-once-child", background: [] })
      kit.idle({ sessionID: "ses-once-child", background: [] })
      kit.idle({ sessionID: "ses-once-child", background: [] })
      await __settleIdleNotifyForTest()
      assert.equal(notices.length, 1, "每片只注入一次，不刷屏")
      assert.equal(__inflightCountForTest("sess-once"), 1, "通知与释放互相独立：RELEASE=0 时记录仍在")
      assert.equal(__inflightSnapshotForTest("sess-once")[0].notifiedComplete, true, "标记落在记录上")
    })
  } finally {
    __setStaleNotifierForTest(null)
    delete process.env.ROUTER_KIT_T_PLAN_GATE
    delete process.env.ROUTER_KIT_T_IDLE_RELEASE
    __resetForTest()
  }
})

test("idle 通知③：ROUTER_KIT_T_IDLE_NOTIFY=0 -> 不注入，但记录照样释放", async () => {
  const { __setStaleNotifierForTest, __settleIdleNotifyForTest } = await import("../plugin/router-kit-t.js")
  const kit = await boot()
  const notices = []
  __setStaleNotifierForTest(async (sessionID, text) => {
    notices.push({ sessionID, text })
  })
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  process.env.ROUTER_KIT_T_IDLE_NOTIFY = "0"
  try {
    await inFreshCwd("idle-notify-off", TODO_OK, async () => {
      await dispatchedChild(kit, "sess-notify-off", "call_no1", "ses-notify-off-child")
      kit.idle({ sessionID: "ses-notify-off-child", background: [] })
      await __settleIdleNotifyForTest()
      assert.equal(notices.length, 0, "开关=0 不注入")
      assert.equal(__inflightCountForTest("sess-notify-off"), 0, "释放照旧生效（两个开关独立）")
    })
  } finally {
    __setStaleNotifierForTest(null)
    delete process.env.ROUTER_KIT_T_PLAN_GATE
    delete process.env.ROUTER_KIT_T_IDLE_NOTIFY
    __resetForTest()
  }
})

test("idle 通知④：background 里还有该子会话 -> 既不释放也不注入", async () => {
  const { __setStaleNotifierForTest, __settleIdleNotifyForTest } = await import("../plugin/router-kit-t.js")
  const kit = await boot()
  const notices = []
  __setStaleNotifierForTest(async (sessionID, text) => {
    notices.push({ sessionID, text })
  })
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  try {
    await inFreshCwd("idle-notify-bg", TODO_OK, async () => {
      await dispatchedChild(kit, "sess-notify-bg", "call_bg1", "ses-notify-bg-child")
      kit.idle({ sessionID: "ses-notify-bg-child", background: ["ses-notify-bg-child"] })
      await __settleIdleNotifyForTest()
      assert.equal(notices.length, 0, "还有后台活在跑，不算结束")
      assert.equal(__inflightCountForTest("sess-notify-bg"), 1, "也不释放")
      // 后台活收工后的下一次 idle 才算结束：释放 + 注入各一次。
      kit.idle({ sessionID: "ses-notify-bg-child", background: [] })
      await __settleIdleNotifyForTest()
      assert.equal(notices.length, 1, "真的结束了才注入")
      assert.equal(__inflightCountForTest("sess-notify-bg"), 0, "同时释放")
    })
  } finally {
    __setStaleNotifierForTest(null)
    delete process.env.ROUTER_KIT_T_PLAN_GATE
    __resetForTest()
  }
})

test("idle 通知⑤：注入抛错 -> 整体吞掉、不重试，释放照旧", async () => {
  const { __setStaleNotifierForTest, __settleIdleNotifyForTest } = await import("../plugin/router-kit-t.js")
  const kit = await boot()
  let attempts = 0
  __setStaleNotifierForTest(async () => {
    attempts += 1
    throw new Error("parent session closed")
  })
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  process.env.ROUTER_KIT_T_IDLE_RELEASE = "0"
  try {
    await inFreshCwd("idle-notify-throw", TODO_OK, async () => {
      await dispatchedChild(kit, "sess-throw", "call_t1", "ses-throw-child")
      assert.doesNotThrow(() => kit.idle({ sessionID: "ses-throw-child", background: [] }))
      await __settleIdleNotifyForTest()
      kit.idle({ sessionID: "ses-throw-child", background: [] })
      await __settleIdleNotifyForTest()
      assert.equal(attempts, 1, "失败不重试（一次机会）")
    })
  } finally {
    __setStaleNotifierForTest(null)
    delete process.env.ROUTER_KIT_T_PLAN_GATE
    delete process.env.ROUTER_KIT_T_IDLE_RELEASE
    __resetForTest()
  }
})

test("inflight⑩：同一父会话下 4 条未释放记录 -> 第 5 片拒派；释放一条后放行", async () => {
  const kit = await boot()
  // 生产默认已改为 0（不设上限）；这条测的是「上限确实能触发」，所以显式给 4。
  process.env.ROUTER_KIT_T_MAX_PARALLEL = "4"
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  try {
    await inFreshCwd("inflight-cap4", TODO_OK, async () => {
      for (const n of [1, 2, 3, 4]) {
        await dispatchedChild(kit, "sess-cap4", `call_c${n}`, `ses-cap4-${n}`)
      }
      assert.equal(__inflightCountForTest("sess-cap4"), 4)
      assert.throws(
        () => kit.toolBefore({ agent: "router", tool: "subagent", sessionID: "sess-cap4", id: "call_c5", input: { agent: "rt-deep", prompt: "片五\n可改文件：test/router-kit-t.test.mjs" } }),
        /同时在飞的 worker 4 个已达上限 4/,
        "worker 并发上限 4 现在真能触发",
      )
      kit.idle({ sessionID: "ses-cap4-2", background: [] })
      assert.equal(__inflightCountForTest("sess-cap4"), 3)
      assert.doesNotThrow(
        () => kit.toolBefore({ agent: "router", tool: "subagent", sessionID: "sess-cap4", id: "call_c5", input: { agent: "rt-deep", prompt: "片五\n可改文件：test/router-kit-t.test.mjs" } }),
        "释放一条后放行",
      )
    })
  } finally {
    delete process.env.ROUTER_KIT_T_MAX_PARALLEL
    delete process.env.ROUTER_KIT_T_PLAN_GATE
    __resetForTest()
  }
})

test("inflight④：超过 ROUTER_KIT_T_STALE_MS 只 warnOnce 一行，不打断也不清账", async () => {
  const kit = await boot()
  process.env.ROUTER_KIT_T_MAX_PARALLEL = "4"
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  process.env.ROUTER_KIT_T_STALE_MS = "1"
  try {
    await inFreshCwd("inflight-stale", TODO_OK, async () => {
      kit.toolBefore({ agent: "router", tool: "subagent", sessionID: "sess-stale", input: { agent: "rt-deep", prompt: "片一\n可改文件：test/router-kit-t.test.mjs" } })
      const logFile = process.env.ROUTER_KIT_T_LOG_FILE
      const before = existsSync(logFile) ? readFileSync(logFile, "utf8").length : 0
      await new Promise((resolve) => setTimeout(resolve, 5))
      __sweepInflightForTest()
      const first = readFileSync(logFile, "utf8").slice(before)
      assert.match(first, /agent=rt-deep 已运行 \d+ 分钟未回收/)
      __sweepInflightForTest()
      const all = readFileSync(logFile, "utf8").slice(before)
      assert.equal(all.match(/已运行 \d+ 分钟未回收/g)?.length, 1, "同一条只告警一次")
      assert.equal(__inflightCountForTest("sess-stale"), 1, "告警不清账（60 分钟才判死）")
    })
  } finally {
    delete process.env.ROUTER_KIT_T_MAX_PARALLEL
    delete process.env.ROUTER_KIT_T_STALE_MS
    delete process.env.ROUTER_KIT_T_PLAN_GATE
    __resetForTest()
  }
})

/* ---------------------------------------------------------------------------------------------
 * 派活纪律的可检查动作：context 注入串（router only）+ subagent 派发留痕
 * ------------------------------------------------------------------------------------------- */
// 注入文案随 sessionID 变化：有 id 时指向该会话的账本路径。
const ORCH_TEXT = "账本按会话隔离：todo 写 .router/sessions/o1/todo.md（plan 同名）；派活前先写编排表；同批独立片必须同一条消息全发，一条一片＝串行违规；一次派活只给一片。"

test("orchnudge①：context 钩子只在 router 会话注入一行，非 router 不动 system，重复调用不叠加", async () => {
  const kit = await boot()
  const routerSystem = [{ type: "text", text: "base" }]
  await kit.context({ agent: "router", sessionID: "o1", system: routerSystem, messages: [], options: {} })
  assert.equal(routerSystem.length, 2, "router: one line appended")
  assert.match(routerSystem[1].text, /\.router\/sessions\/o1\/todo\.md/, "nudge points at this session's ledger")
  assert.equal(routerSystem[1].text, ORCH_TEXT, "injected text is the session-scoped orchestration nudge")
  assert.equal(routerSystem[0].text, "base", "existing system parts untouched")

  // 宿主若在同一数组上重复触发 continuation，也不得叠加第二行。
  await kit.context({ agent: "router", sessionID: "o1", system: routerSystem, messages: [], options: {} })
  assert.equal(routerSystem.length, 2, "no duplicate injection")

  // 没有 sessionID 时退化成通用提示，不能串到别的会话的账本路径上。
  const noIdSystem = [{ type: "text", text: "base" }]
  await kit.context({ agent: "router", sessionID: "", system: noIdSystem, messages: [], options: {} })
  assert.equal(noIdSystem.length, 2, "no sessionID: still one line appended")
  assert.ok(!noIdSystem[1].text.includes("sessions/o1"), "no sessionID: must not leak another session's ledger path")

  for (const agent of ["build", "rt-deep", ""]) {
    const other = [{ type: "text", text: "base" }]
    await kit.context({ agent, sessionID: "o2", system: other, messages: [], options: {} })
    assert.equal(other.length, 1, `agent=${agent || "(empty)"}: system untouched`)
  }
})

test("dispatch trail：subagent 调用写一行（ts/turn/agent/firstLine），非 subagent 不写", async () => {
  const kit = await boot()
  const file = process.env.ROUTER_KIT_T_DISPATCH_LOG
  if (existsSync(file)) unlinkSync(file)

  await inFreshCwd("dispatch1", TODO_OK, async () => {
    await kit.say("d1", TASK_REFACTOR) // prompt 钩子把该 session 的 turn 置为 1
    assert.doesNotThrow(() =>
      kit.toolBefore({
        agent: "router",
        tool: "subagent",
        sessionID: "d1",
        input: { agent: "rt-deep", prompt: "第一片：改插件\n可改文件：plugin/router-kit-t.js\n第二行细节" },
      }),
    )
    // 非 subagent 工具（含 router 自己的账本写入）不留痕；非 router 会话的 subagent 也不留痕。
    // 账本已按会话隔离，这里写的是本会话的账本路径（项目级 .router/todo.md 现在会被门拒）。
    kit.toolBefore({ agent: "router", tool: "edit", sessionID: "d1", input: { path: ".router/sessions/d1/todo.md" } })
    kit.toolBefore({ agent: "rt-deep", tool: "subagent", sessionID: "d1", input: { agent: "rt-deep" } })
  })
  const rows = readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line))
  assert.equal(rows.length, 1, "exactly one line for one subagent call")
  assert.equal(rows[0].agent, "rt-deep")
  assert.equal(rows[0].firstLine, "[exec] 第一片：改插件")
  assert.equal(rows[0].turn, 1)
  assert.equal(typeof rows[0].ts, "string")
  assert.equal(readFileSync(file, "utf8").trim().split("\n").length, 1, "no extra lines")
})

test("dispatch trail 上限：超过 ROUTER_KIT_T_DISPATCH_MAX 轮转成 .1，主文件重新变小", async () => {
  const kit = await boot()
  const file = process.env.ROUTER_KIT_T_DISPATCH_LOG
  const rotated = `${file}.1`
  if (existsSync(file)) unlinkSync(file)
  if (existsSync(rotated)) unlinkSync(rotated)
  process.env.ROUTER_KIT_T_DISPATCH_MAX = "200"
  // 这一条测的是留痕轮转，同会话连派四次，与会话级规划门无关。
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  try {
    const dispatch = (sessionID, prompt) =>
      kit.toolBefore({
        agent: "router",
        tool: "subagent",
        sessionID,
        input: { agent: "rt-deep", prompt: `${prompt}
可改文件：plugin/router-kit-t.js` },
      })

    // 编排表门开着时先过表：这一条测的是留痕轮转，表放在 scratch 的独立 cwd 里。
    await inFreshCwd("dispatch2", TODO_OK, async () => {
      dispatch("r1", `第一批：${"字".repeat(60)}`)
      const before = readFileSync(file, "utf8")
      assert.ok(Buffer.byteLength(before) > 200, "the first row is already over the cap")
      assert.equal(existsSync(rotated), false, "nothing rotated yet: the cap is checked before appending")

      dispatch("r2", "第二批：短")
      const old = readFileSync(rotated, "utf8")
      assert.equal(old, before, "the previous file content moved to .1 untouched")
      const after = readFileSync(file, "utf8")
      assert.ok(Buffer.byteLength(after) < Buffer.byteLength(before), "the live file starts over")
      assert.equal(after.trim().split("\n").length, 1, "one fresh row")

      // Only one old copy: a second rotation replaces .1 instead of growing a .2.
      dispatch("r3", `第三批：${"字".repeat(60)}`)
      dispatch("r4", "第四批：短")
      assert.equal(existsSync(`${file}.2`), false, "no second old copy")
      const latestOld = readFileSync(rotated, "utf8")
      assert.ok(latestOld.includes("第三批"), ".1 is the latest window, not the oldest")
      assert.equal(latestOld.includes("第一批"), false, "the first window is gone, one copy is the cap")
    })
  } finally {
    delete process.env.ROUTER_KIT_T_DISPATCH_MAX
    delete process.env.ROUTER_KIT_T_PLAN_GATE
    if (existsSync(rotated)) unlinkSync(rotated)
  }
})

/* ---------------------------------------------------------------------------------------------
 * 核心缺陷修复：图片形状 / catalog 超时 / 旧 resolve 单调守卫 / state 残留清理
 * ------------------------------------------------------------------------------------------- */
test("turnHasImage 形状：file/name、filename/path 扩展名、type:image，不误判 pdf/txt", () => {
  assert.equal(turnHasImage({ files: [{ type: "file", name: "x.png" }] }), true, "{type:file,name:x.png}")
  assert.equal(turnHasImage({ files: [{ type: "file", name: "photo.JPG" }] }), true, "uppercase ext")
  assert.equal(turnHasImage({ files: [{ filename: "diagram.svg" }] }), true, "filename image ext")
  assert.equal(turnHasImage({ files: [{ path: "/tmp/img.webp" }] }), true, "path image ext")
  assert.equal(turnHasImage({ parts: [{ type: "image" }] }), true, "type:image in parts")
  assert.equal(turnHasImage({ prompt: { files: [{ type: "image" }] } }), true, "type:image in prompt.files")
  assert.equal(turnHasImage({ prompt: { parts: [{ name: "a.png" }] } }), true, "prompt.parts image name")
  assert.equal(turnHasImage({ files: [{ type: "file", name: "report.pdf" }] }), false, "pdf not image")
  assert.equal(turnHasImage({ files: [{ type: "file", name: "notes.txt" }] }), false, "txt not image")
  assert.equal(turnHasImage({ files: [{ mime: "application/pdf", name: "a.pdf" }] }), false, "pdf mime not image")
  assert.equal(turnHasImage({ files: [{ type: "file", name: "data.csv" }] }), false, "csv not image")
})

test("纯图片无文字（top-level files，file/name 形状）-> 沿用上一轮档位", async () => {
  judgeSays({ tier: "medium", type: "chat" })
  const kit = await boot()
  await kit.say("t9b", TASK_LOW)
  const first = event("t9b", MODEL(ALL))
  await kit.resolve(first)
  assert.equal(first.model.variant, "medium")

  judgeSays({ tier: "low", type: "chat" })
  await kit.say("t9b", "", { files: [{ type: "file", name: "screen.png" }] })
  const ev = event("t9b", MODEL(ALL))
  await kit.resolve(ev)

  assert.equal(calls.length, 0, "image-only turn is not judged")
  assert.equal(ev.model.variant, "medium")
  assert.equal(lastDecision().source, "inherit")
})

test("catalog 永不 resolve -> 首次 resolve 在超时内完成并按盘上声明路由", async () => {
  process.env.ROUTER_KIT_T_CONFIG = join(scratch, "judge.json")
  process.env.ROUTER_KIT_T_CATALOG_TIMEOUT_MS = "50"
  __resetForTest()
  const dir = fixtureDir()
  writeFileSync(join(dir, "opencode.jsonc"), JSON.stringify(CONFIG_OK))
  useOpencodeDir(dir)

  judgeSays({ tier: "xhigh", type: "audit" })
  // 只挂 model 目录（判官读 provider 规格是同步的，provider.list 挂了只会白等 warm 的 3 s 宿主超时）。
  const kit = await boot({ hangCatalog: true, hangProviders: false })
  await kit.say("c1", TASK_LOW)
  const ev = event("c1", MODEL(undefined))
  const started = Date.now()
  await kit.resolve(ev)

  assert.ok(Date.now() - started < 1000, `resolve completes within the catalog timeout (took ${Date.now() - started}ms), not hanging`)
  assert.equal(ev.model.variant, "xhigh", "routes on the on-disk declaration after the catalog times out")
  assert.equal(lastDecision().source, "judge")
  delete process.env.ROUTER_KIT_T_CATALOG_TIMEOUT_MS
  process.env.ROUTER_KIT_OPENCODE_DIR = join(scratch, "no-opencode-config")
})

test("旧 resolve 落后新 turn -> 不回写、不覆盖，投影最新 applied，source=stale", async () => {
  process.env.ROUTER_KIT_T_CONFIG = join(scratch, "judge.json")
  process.env.ROUTER_KIT_OPENCODE_DIR = join(scratch, "no-opencode-config")
  let release
  const gate = new Promise((res) => { release = res })
  let callNo = 0
  globalThis.fetch = async () => {
    callNo += 1
    if (callNo === 1) {
      await gate // the older resolve's judge blocks until released
      return reply({ tier: "xhigh", type: "audit" })
    }
    return reply({ tier: "low", type: "chat" })
  }

  const kit = await boot()
  await kit.say("sx", TASK_LOW)
  const evA = event("sx", MODEL(ALL))
  const pendingA = kit.resolve(evA) // turn 1, blocks in the judge

  await kit.say("sx", TASK_FOLLOWUP)
  const evB = event("sx", MODEL(ALL))
  await kit.resolve(evB) // turn 2, resolves fast -> applied low

  release()
  await pendingA

  assert.equal(evB.model.variant, "low", "new turn applies its own verdict")
  assert.equal(evA.model.variant, "low", "stale resolve projects the latest applied, not its own xhigh")
  assert.equal(lastDecision().source, "stale")
  const state = JSON.parse(readFileSync(process.env.ROUTER_KIT_T_STATE_FILE, "utf8"))
  assert.equal(state.sessions.sx.turn, 2, "final state turn belongs to the new turn")
  assert.equal(state.sessions.sx.applied, "low", "final state applied belongs to the new turn")
  assert.equal(state.sessions.sx.appliedTask, TASK_FOLLOWUP, "late stale resolve must not overwrite the latest appliedTask")
})

test("state 残留：>1h 旧 *.tmp 被清理，新鲜的保留", async () => {
  process.env.ROUTER_KIT_T_CONFIG = join(scratch, "judge.json")
  process.env.ROUTER_KIT_OPENCODE_DIR = join(scratch, "no-opencode-config")
  __resetForTest()
  const path = process.env.ROUTER_KIT_T_STATE_FILE
  const stale = `${path}.dead-pid.tmp`
  const fresh = `${path}.live.tmp`
  writeFileSync(stale, "{}")
  writeFileSync(fresh, "{}")
  utimesSync(stale, new Date(Date.now() - 2 * 60 * 60 * 1000), new Date(Date.now() - 2 * 60 * 60 * 1000))

  judgeSays({ tier: "low", type: "chat" })
  const kit = await boot()
  await kit.say("r1", TASK_LOW)
  const ev = event("r1", MODEL(ALL))
  await kit.resolve(ev) // persists -> triggers the throttled sweep

  assert.equal(existsSync(stale), false, "stale tmp cleaned")
  assert.equal(existsSync(fresh), true, "fresh tmp kept")
  if (existsSync(fresh)) unlinkSync(fresh)
})

/* ---------------------------------------------------------------------------------------------
 * /restart -- the embedded mjs script, its env switch, and the detached launcher
 * ------------------------------------------------------------------------------------------- */

/**
 * `/restart` registers a command rather than a hook, so `boot()` (which asserts hooks) cannot see
 * it. This recorder only needs `ctx.command.transform`; the rest of ctx is the same shape the
 * mode=off case uses. `synthetic` is recorded too: the "node is missing" path speaks through it.
 */
async function bootCommands() {
  const commands = []
  const synthetic = []
  const ctx = {
    session: {
      hook: async () => {},
      synthetic: async (payload) => void synthetic.push(payload),
    },
    directory: scratch,
    model: { list: async () => [] },
    provider: { list: async () => [] },
    tool: { hook: async () => {} },
    command: {
      transform: async (fn) => {
        fn({ add: (definition) => commands.push(definition) })
      },
    },
    rpc: makeRpcMock(),
    // /modelmap 读的是 runtimeRoleMap（models.v1 播种），没有 storage 就只能读到上一组的残留。
    storage: storageMock({ settings: judgeSettings, roles: currentRoles }),
  }
  __resetConfigForTest()
  await plugin.setup(ctx)
  await flush()
  return { commands, synthetic }
}

/**
 * Point os.tmpdir() at the scratch directory: otherwise the command writes over this machine's
 * real `%TEMP%\opencode\restart-oc.mjs`. os.tmpdir() reads TMP before TEMP, so both are set.
 */
async function withFakeTemp(name, fn) {
  const dir = join(scratch, name)
  mkdirSync(dir, { recursive: true })
  const savedTemp = process.env.TEMP
  const savedTmp = process.env.TMP
  process.env.TEMP = dir
  process.env.TMP = dir
  try {
    return await fn(dir)
  } finally {
    if (savedTemp === undefined) delete process.env.TEMP
    else process.env.TEMP = savedTemp
    if (savedTmp === undefined) delete process.env.TMP
    else process.env.TMP = savedTmp
  }
}

test("/restart 脚本：纯 ASCII 逐字节 + 两段式含 --worker", () => {
  const script = buildRestartScript()
  const bytes = Buffer.from(script, "utf8")
  // The script is written out by a UTF-8 process and later run by node; a non-ASCII byte would only
  // be dead weight, so require every byte <= 0x7F rather than trusting "it looks ASCII".
  assert.equal(Buffer.byteLength(script, "utf8"), bytes.length, "utf8 长度 = 字节数（无多字节字符）")
  const offenders = []
  for (let i = 0; i < bytes.length; i += 1) if (bytes[i] > 0x7f) offenders.push(`${i}:0x${bytes[i].toString(16)}`)
  assert.deepEqual(offenders, [], "没有任何 >0x7F 的字节")

  assert.ok(script.includes("--worker"), "两段式：launcher 用 --worker 起自己")
  assert.ok(script.includes("process.execPath"), "worker 由 node 自身拉起，不经过 cmd/start")
  assert.ok(script.includes("taskkill"), "硬杀进程那步在脚本里")
  assert.ok(script.includes("rkt-restart"), "日志落到 %TEMP%\\rkt-restart")
  assert.ok(script.includes('join(LOCALAPPDATA, "Programs", "ai.opencode.desktop", "opencode-desktop.exe")'))
  assert.ok(script.includes('join(LOCALAPPDATA, "Programs", "ai.opencode.desktop", "opencode-cli.exe")'))
  assert.ok(script.includes("^(opencode-desktop|OpenCode)$"), "兼容新旧桌面进程名")
  assert.ok(script.includes('["opencode-cli.exe", "opencode-desktop.exe", "OpenCode.exe"]'), "先停止 CLI，再停止新旧桌面进程")
  assert.ok(script.includes('"ai.opencode.desktop", "OpenCode.exe"'), "保留旧桌面路径")
  // 仓库根 restart-oc.mjs 已删除（脚本只由 buildRestartScript() 生成、落盘到 %TEMP%），
  // 原来的"内嵌副本与仓库根逐字节相同"这条漂移闸没有比对对象了。
})

test("/restart 开关：ROUTER_KIT_T_RESTART=0 不注册；默认注册且 name 为 restart", async () => {
  process.env.ROUTER_KIT_T_RESTART = "0"
  try {
    const { commands } = await bootCommands()
    assert.equal(commands.find((command) => command.name === "restart"), undefined, "=0 时不注册 restart")
  } finally {
    delete process.env.ROUTER_KIT_T_RESTART
  }

  const { commands } = await bootCommands()
  const definition = commands.find((command) => command.name === "restart")
  assert.ok(definition, "未设置时默认注册")
  assert.equal(definition.name, "restart")
  assert.equal(typeof definition.execute, "function")
})

test("/restart spawn：node <mjs>，detached + 隐藏窗口，且只调一次", async () => {
  const calls = []
  __setRestartSpawnForTest((cmd, args, options) => {
    calls.push({ cmd, args, options })
    return { unref() {} }
  })
  try {
    await withFakeTemp("restart-tmp", async (tmp) => {
      const { commands } = await bootCommands()
      const definition = commands.find((command) => command.name === "restart")
      assert.ok(definition, "restart 已注册")
      await definition.execute({ sessionID: "restart-case", prompt: "", delivery: {} })

      const scriptPath = join(tmp, "opencode", "restart-oc.mjs")
      assert.equal(calls.length, 1, "spawn 只调一次")
      assert.equal(calls[0].cmd, "node", "直接用 node，不套 cmd /c start")
      assert.deepEqual(calls[0].args, [scriptPath], "args = ['<mjs>']")
      assert.equal(calls[0].options.detached, true, "脱离父进程，才能杀掉自己所在的 cli")
      assert.equal(calls[0].options.stdio, "ignore")
      assert.equal(calls[0].options.windowsHide, true, "隐藏窗口，黑窗不出现")
      assert.equal(calls[0].options.shell, false)
      assert.equal(readFileSync(scriptPath, "utf8"), buildRestartScript(), "落盘脚本 = buildRestartScript()")
    })
  } finally {
    __setRestartSpawnForTest(null)
  }
})

test("/restart spawn 失败：node 不存在 -> synthetic 报「未找到 node，无法自动重启」", async () => {
  // spawn 的 ENOENT 是异步 error 事件而不是 throw，假实现按真实时序在返回后触发它。
  __setRestartSpawnForTest(() => ({
    on(event, handler) {
      if (event === "error") handler()
    },
    unref() {},
  }))
  try {
    await withFakeTemp("restart-missing-node", async () => {
      const { commands, synthetic } = await bootCommands()
      const definition = commands.find((command) => command.name === "restart")
      await definition.execute({ sessionID: "restart-case", prompt: "", delivery: {} })
      await flush()
      const texts = synthetic.map((line) => line.text)
      assert.ok(
        texts.some((text) => text.includes("未找到 node，无法自动重启")),
        `synthetic 应报 node 缺失，实际：${JSON.stringify(texts)}`,
      )
    })
  } finally {
    __setRestartSpawnForTest(null)
  }
})

/* ---------------------------------------------------------------------------------------------
 * 增补：配置单字段诊断 / 日志大小上限
 *
 * 两条增补都是观察性的：写错一个字段、或某个日志长到头，都不改变路由与判官的结果，只让
 * 「静默改写的配置」和「无上限的日志」留下可见痕迹。
 * ------------------------------------------------------------------------------------------- */
const GOOD_CONFIG = {
  baseUrl: "http://judge.local/v1",
  // 合法配置的样例：判官模型留空 = 跟随会话模型（有值就是固定 pin，见「判官模型①」）。
  model: "",
  keyEnv: "TEST_JUDGE_KEY",
  timeoutMs: 50,
}

/* 一件事一套用例的自证卫生：配置只有 storage 一个源，告警去重键也就只剩 `字段:storage` 一个，
 * 跨用例会互相吞掉。这里清掉去重表与日志，断言只数本轮产生的行。 */
function freshDiagnostics() {
  __resetForTest()
  writeFileSync(process.env.ROUTER_KIT_T_LOG_FILE, "")
}

test("aggressive config overrides env; invalid/missing values fall back to env", async () => {
  const previousAggressive = process.env.ROUTER_KIT_T_AGGRESSIVE
  const check = async (name, configured, env, expected) => {
    freshDiagnostics()
    const settings = { ...GOOD_CONFIG }
    if (configured !== undefined) settings.aggressive = configured
    useSettings(settings)
    if (env === undefined) delete process.env.ROUTER_KIT_T_AGGRESSIVE
    else process.env.ROUTER_KIT_T_AGGRESSIVE = env
    await boot() // setup 从 storage 播种 runtimeConfig，aggressiveEnabled 读的就是它
    assert.equal(__configForTest.aggressiveEnabled(), expected, name)
  }
  try {
    await check("true", true, undefined, true)
    await check("false-env-on", false, "1", false)
    await check("unset-env-on", undefined, "1", true)
    await check("unset-env-unset", undefined, undefined, false)

    freshDiagnostics()
    useSettings({ ...GOOD_CONFIG, aggressive: "true" })
    process.env.ROUTER_KIT_T_AGGRESSIVE = "1"
    await boot()
    assert.equal(__configForTest.aggressiveEnabled(), true, "invalid value is treated as unset")
    const warnings = warningsMentioning("aggressive=")
    assert.equal(warnings.length, 1, "non-boolean value emits one warning")
    assert.match(String(warnings[0].msg), /按未设置处理/)
  } finally {
    if (previousAggressive === undefined) delete process.env.ROUTER_KIT_T_AGGRESSIVE
    else process.env.ROUTER_KIT_T_AGGRESSIVE = previousAggressive
    resetSettings()
  }
})

/** 一次完整判定（say + resolve）；配置在 setup 从 storage 播种时归一化，告警随之落盘。 */
async function oneTurn(sessionID) {
  const kit = await boot()
  await kit.say(sessionID, TASK_LOW)
  const ev = event(sessionID, MODEL(ALL))
  await kit.resolve(ev)
  return ev
}

test('配置诊断①：timeoutMs="8s" -> 一条告警，文案含字段名/原值/采用值，判定照常', async () => {
  freshDiagnostics()
  useSettings({ ...GOOD_CONFIG, timeoutMs: "8s" })
  try {
    judgeSays({ tier: "low" })
    const ev = await oneTurn("d1")

    const warnings = warningsMentioning("timeoutMs")
    assert.equal(warnings.length, 1, `恰好一条 timeoutMs 告警，实际：${JSON.stringify(warnings)}`)
    const text = String(warnings[0].msg)
    assert.ok(text.includes("timeoutMs=") && text.includes('"8s"'), "字段名与原值都要出现")
    assert.ok(text.includes("8000"), "采用值（默认 8000）要出现")
    assert.equal(ev.model.variant, "low", "配置写错不阻塞判定")
    assert.equal(calls.length, 1, "判官照常调用一次")
  } finally {
    resetSettings()
  }
})

test("配置诊断②：未知键 -> 一条告警，其它字段照常采用", async () => {
  freshDiagnostics()
  useSettings({ ...GOOD_CONFIG, foo: "bar" })
  try {
    judgeSays({ tier: "high" })
    const ev = await oneTurn("d2")

    const warnings = warningsMentioning("未知键")
    assert.equal(warnings.length, 1, `未知键恰好一条告警，实际：${JSON.stringify(warnings)}`)
    assert.ok(String(warnings[0].msg).includes('"foo"'), "被忽略的键要点名")
    assert.equal(calls[0].body.model, "deepseek-v4-pro", "其它字段不受影响：判官跟随会话模型裸 id")
    assert.equal(ev.model.variant, "high", "判定结果不受影响")
  } finally {
    resetSettings()
  }
})

test("配置诊断③：合法配置 -> 零告警", async () => {
  freshDiagnostics()
  useSettings(GOOD_CONFIG)
  try {
    judgeSays({ tier: "low" })
    await oneTurn("d3")

    const complaints = logRows().filter(
      (row) => row.level === "warning" && String(row.msg).startsWith("storage:"),
    )
    assert.deepEqual(complaints, [], "合法配置不应产生任何配置告警")
  } finally {
    resetSettings()
  }
})

/** 只数本轮的 maxTokens 告警（freshDiagnostics 已经把日志清空）。 */
const maxTokensWarnings = () => warningsMentioning("maxTokens")

test("配置诊断④：maxTokens=1024 -> 请求体带 1024，零告警", async () => {
  freshDiagnostics()
  useSettings({ ...GOOD_CONFIG, maxTokens: 1024 })
  try {
    judgeSays({ tier: "low" })
    const ev = await oneTurn("mx1")

    assert.equal(calls[0].body.max_tokens, 1024, "配置值原样进请求体")
    assert.deepEqual(maxTokensWarnings(), [], "合法值不该告警")
    assert.equal(ev.model.variant, "low", "判定结果照常")
  } finally {
    resetSettings()
  }
})

test("配置诊断⑤：maxTokens=8 -> 钳到 16，一条告警点名原值", async () => {
  freshDiagnostics()
  useSettings({ ...GOOD_CONFIG, maxTokens: 8 })
  try {
    judgeSays({ tier: "high" })
    const ev = await oneTurn("mx2")

    assert.equal(calls[0].body.max_tokens, 16, "低于下限钳到 16，而不是发 8 让网关拒")
    const warnings = maxTokensWarnings()
    assert.equal(warnings.length, 1, `恰好一条告警，实际：${JSON.stringify(warnings)}`)
    const text = String(warnings[0].msg)
    assert.ok(text.includes("maxTokens=") && text.includes("8"), "字段名与原值都要出现")
    assert.ok(text.includes("16"), "钳后值要出现")
    assert.equal(ev.model.variant, "high", "配置写错不阻塞判定")
  } finally {
    resetSettings()
  }
})

test("配置诊断⑥：maxTokens=5000 -> 钳到 4096，一条告警点名上限", async () => {
  freshDiagnostics()
  useSettings({ ...GOOD_CONFIG, maxTokens: 5000 })
  try {
    judgeSays({ tier: "medium" })
    const ev = await oneTurn("mx3")

    assert.equal(calls[0].body.max_tokens, 4096, "高于上限钳到 4096")
    const warnings = maxTokensWarnings()
    assert.equal(warnings.length, 1, `恰好一条告警，实际：${JSON.stringify(warnings)}`)
    assert.ok(String(warnings[0].msg).includes("4096"), "上限值要出现")
    assert.equal(ev.model.variant, "medium", "判定结果照常")
  } finally {
    resetSettings()
  }
})

test('配置诊断⑦：maxTokens="abc" -> 回落 256，一条告警', async () => {
  freshDiagnostics()
  useSettings({ ...GOOD_CONFIG, maxTokens: "abc" })
  try {
    judgeSays({ tier: "low" })
    const ev = await oneTurn("mx4")

    assert.equal(calls[0].body.max_tokens, 256, "非数字回落默认 256")
    const warnings = maxTokensWarnings()
    assert.equal(warnings.length, 1, `恰好一条告警，实际：${JSON.stringify(warnings)}`)
    assert.ok(String(warnings[0].msg).includes('"abc"'), "原值要被引用出来")
    assert.equal(ev.model.variant, "low", "判定结果照常")
  } finally {
    resetSettings()
  }
})

test("日志上限①：rotateLog 越过上限 -> 主文件重开且 .1 保原文（未越限不动）", async () => {
  const { __rotateLogForTest } = await import("../plugin/router-kit-t.js")
  const dir = join(scratch, "rotate-unit")
  mkdirSync(dir, { recursive: true })
  const file = join(dir, "unit.log")
  const rotated = `${file}.1`
  if (existsSync(file)) unlinkSync(file)
  if (existsSync(rotated)) unlinkSync(rotated)

  writeFileSync(file, "a".repeat(100))
  assert.equal(__rotateLogForTest(file, 200), null, "missing/under-cap is not a failure")
  assert.equal(existsSync(rotated), false, "under the cap nothing rotates")

  writeFileSync(file, "b".repeat(500))
  assert.equal(__rotateLogForTest(file, 200), null)
  assert.equal(readFileSync(rotated, "utf8").length, 500, "the old content moved to .1 untouched")
  assert.equal(existsSync(file), false, "the live file restarts empty")
  writeFileSync(file, "c".repeat(120))
  assert.ok(readFileSync(file, "utf8").length <= 200, "live file stays under the cap")
})

test("日志上限②：router-kit-t.log 越过 ROUTER_KIT_T_LOG_MAX -> .1 出现、主文件变小", async () => {
  const file = join(scratch, "rot-router.log")
  const rotated = `${file}.1`
  if (existsSync(file)) unlinkSync(file)
  if (existsSync(rotated)) unlinkSync(rotated)
  const previousLog = process.env.ROUTER_KIT_T_LOG_FILE
  const previousMax = process.env.ROUTER_KIT_T_LOG_MAX
  process.env.ROUTER_KIT_T_LOG_FILE = file
  // 上限取 800 而不是 300：轮转后主文件（live）装的是"越限之后还剩多少日志"，总日志量 T 与 cap
  // 满足 T < 2*cap 才能断言 live < old。300 时 T 已到 ~770；合并后 setup 每次 boot 又多写版本行 /
  // ledger 与 cancel 日志，T 继续增长，500 也顶不住（实测 555 < 547 翻车）。800 留足余量 ——
  // 插件的正常增长不该判失败。
  process.env.ROUTER_KIT_T_LOG_MAX = "800"
  try {
    // 一份坏设置能一次写好几条告警，够越过 800 字节的上限。
    useSettings({ ...GOOD_CONFIG, timeoutMs: "8s", foo: 1, bar: 2 })
    judgeSays({ tier: "low" })
    await oneTurn("d4")

    assert.ok(existsSync(rotated), "越过上限后 .1 存在")
    const live = Buffer.byteLength(readFileSync(file, "utf8"))
    const old = Buffer.byteLength(readFileSync(rotated, "utf8"))
    assert.ok(old >= 800, `轮转前的文件至少到大上限，实际 ${old}`)
    assert.ok(live < old + 4096, `写前轮转时主文件最多多出一条小于 4096 字节的日志（${live} < ${old} + 4096）`)
    const liveLines = existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : []
    assert.ok(liveLines.every((line) => Buffer.byteLength(line + "\n") <= 4096), "单行日志不超过 4096 字节")
  } finally {
    process.env.ROUTER_KIT_T_LOG_FILE = previousLog
    if (previousMax === undefined) delete process.env.ROUTER_KIT_T_LOG_MAX
    else process.env.ROUTER_KIT_T_LOG_MAX = previousMax
    resetSettings()
    if (existsSync(rotated)) unlinkSync(rotated)
  }
})

test("日志上限③：judge-YYYYMMDD.log 越过 ROUTER_KIT_T_JUDGE_MAX -> .1 出现", async () => {
  const dir = join(scratch, "judge-rotate")
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  process.env.ROUTER_KIT_T_JUDGE_LOG_DIR = dir
  process.env.ROUTER_KIT_T_JUDGE_MAX = "50"
  try {
    judgeSays({ tier: "low" })
    await oneTurn("d5")
    judgeSays({ tier: "low" })
    await oneTurn("d6")

    const stamp = (() => {
      const d = new Date()
      return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0")].join("")
    })()
    const file = join(dir, `judge-${stamp}.log`)
    assert.ok(existsSync(`${file}.1`), "判官日志越过上限后 .1 存在")
  } finally {
    delete process.env.ROUTER_KIT_T_JUDGE_LOG_DIR
    delete process.env.ROUTER_KIT_T_JUDGE_MAX
    rmSync(dir, { recursive: true, force: true })
  }
})

/* ---------------------------------------------------------------------------------------------
 * 改 3：任务中断防护（门 E 预算声明 / 超时注入 / 判死阈值随预算走）
 *
 * 门 E 默认在宿主里开、在测试进程里关（入口是 *.test.mjs 时关），所以这几条显式
 * `ROUTER_KIT_T_BUDGET_GATE=1` 打开它；既有用例一条都不用改。
 * ------------------------------------------------------------------------------------------- */
const budgetPrompt = (extra = "") =>
  `改门路径判定\n可改文件：plugin/router-kit-t.js\n${extra}`

test("门E①：没写「预算 N 分钟」-> 放行，日志留一行默认单片上限", async () => {
  const kit = await boot()
  process.env.ROUTER_KIT_T_BUDGET_GATE = "1"
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  try {
    await inFreshCwd("budget-missing", TODO_OK, async () => {
      // 缺预算声明只是让提醒线退回默认上限（20 × 0.6 = 12 分钟），不再毁掉一次合法派活。
      assert.doesNotThrow(
        () => kit.toolBefore(dispatchOf("budget-1", "rt-deep", budgetPrompt())),
        "缺预算声明不得再拒派",
      )
      const log = readFileSync(process.env.ROUTER_KIT_T_LOG_FILE, "utf8")
      assert.match(log, /没写预算 -- passing the dispatch through, reminders use the default slice limit 12 分钟/)
    })
  } finally {
    delete process.env.ROUTER_KIT_T_BUDGET_GATE
    delete process.env.ROUTER_KIT_T_PLAN_GATE
    __resetForTest()
  }
})

test("门E①b：缺预算只降这一条 —— 超上限仍拒（13 分钟）", async () => {
  const kit = await boot()
  process.env.ROUTER_KIT_T_BUDGET_GATE = "1"
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  try {
    await inFreshCwd("budget-missing-still-capped", TODO_OK, async () => {
      assert.throws(
        () =>
          kit.toolBefore(
            dispatchOf("budget-1b", "rt-deep", budgetPrompt("预算 13 分钟\nprogress：.router/sessions/budget-1b/progress/1b.progress")),
          ),
        (error) => /^未派活（门拒绝，任务未开始）：预算 13 分钟超过单片上限 12 分钟/.test(error.message),
        "解析成功且超上限的照旧硬拒",
      )
    })
  } finally {
    delete process.env.ROUTER_KIT_T_BUDGET_GATE
    delete process.env.ROUTER_KIT_T_PLAN_GATE
    __resetForTest()
  }
})

test("门E②：预算 13 分钟超过单片上限 12 分钟 -> 拒派并提示拆段；12 分钟放行", async () => {
  const kit = await boot()
  process.env.ROUTER_KIT_T_BUDGET_GATE = "1"
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  try {
    await inFreshCwd("budget-over12", TODO_OK, async () => {
      assert.throws(
        () =>
          kit.toolBefore(
            dispatchOf("budget-2", "rt-deep", budgetPrompt("预算 13 分钟\nprogress：.router/sessions/budget-2/progress/2.progress")),
          ),
        (error) =>
          /^未派活（门拒绝，任务未开始）：预算 13 分钟超过单片上限 12 分钟/.test(error.message) &&
          /按单任务时长预算 upstreamMinutes 推算/.test(error.message),
        "超上限即使写了进度路径也拒，且文案说明上限是按 upstreamMinutes 推算的",
      )
      // 12 分钟正好在上限内，放行。
      assert.doesNotThrow(() =>
        kit.toolBefore(
          dispatchOf("budget-2b", "rt-deep", budgetPrompt("预算 12 分钟\nprogress：.router/sessions/budget-2b/progress/2b.progress")),
        ),
      )
    })
  } finally {
    delete process.env.ROUTER_KIT_T_BUDGET_GATE
    delete process.env.ROUTER_KIT_T_PLAN_GATE
    __resetForTest()
  }
})

test("门E③：预算 > 5 分钟缺进度路径仍放行", async () => {
  const kit = await boot()
  process.env.ROUTER_KIT_T_BUDGET_GATE = "1"
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  try {
    await inFreshCwd("budget-progress", TODO_OK, async () => {
      assert.doesNotThrow(
        () => kit.toolBefore(dispatchOf("budget-3", "rt-deep", budgetPrompt("预算 10 分钟"))),
        "缺 worker 自写进度路径也应放行",
      )
    })
  } finally {
    delete process.env.ROUTER_KIT_T_BUDGET_GATE
    delete process.env.ROUTER_KIT_T_PLAN_GATE
    __resetForTest()
  }
})

test("门E④：预算 ≤ 5 分钟不要求进度；> 5 带 progress/进度文件/.progress 均可放行；rt-advisor 豁免；开关=0 关门", async () => {
  const kit = await boot()
  process.env.ROUTER_KIT_T_BUDGET_GATE = "1"
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  try {
    await inFreshCwd("budget-pass", TODO_OK, async () => {
      assert.doesNotThrow(
        () => kit.toolBefore(dispatchOf("budget-4", "rt-deep", budgetPrompt("预算 5 分钟"))),
        "5 分钟以内不要求进度文件",
      )
      for (const [tag, extra] of [
        ["4b", "预算 10 分钟\nprogress：.router/sessions/budget-4b/progress/4b.progress"],
        ["4c", "预算  12  分钟\n进度文件：.router/sessions/budget-4c/progress/4c.md"],
        ["4d", "预算 8 分钟\n每步写 .progress"],
      ]) {
        assert.doesNotThrow(
          () => kit.toolBefore(dispatchOf(`budget-${tag}`, "rt-deep", budgetPrompt(extra))),
          `${extra} 应当放行`,
        )
      }
      // rt-advisor 不执行，豁免预算声明。
      assert.doesNotThrow(() => kit.toolBefore(dispatchOf("budget-plan", "rt-advisor", "出方案，不写文件")))
      // 开关 =0 时整门关闭。
      process.env.ROUTER_KIT_T_BUDGET_GATE = "0"
      assert.doesNotThrow(() => kit.toolBefore(dispatchOf("budget-off", "rt-deep", budgetPrompt())))
    })
  } finally {
    delete process.env.ROUTER_KIT_T_BUDGET_GATE
    delete process.env.ROUTER_KIT_T_PLAN_GATE
    __resetForTest()
  }
})

test("门E⑤：项目级进度路径不再触发拒派", async () => {
  const kit = await boot()
  process.env.ROUTER_KIT_T_BUDGET_GATE = "1"
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  try {
    await inFreshCwd("budget-scope-deny", TODO_OK, async () => {
      assert.doesNotThrow(
        () =>
          kit.toolBefore(
            dispatchOf("budget-scope-1", "rt-deep", budgetPrompt("预算 12 分钟\nprogress：.router/progress/1.progress.md")),
          ),
        "插件自写进度账本已接管断点记录，worker 路径不再作为拒派条件",
      )
    })
  } finally {
    delete process.env.ROUTER_KIT_T_BUDGET_GATE
    delete process.env.ROUTER_KIT_T_PLAN_GATE
    __resetForTest()
  }
})

test("门E⑥：会话账本内的进度路径 -> 放行（相对写法、反斜杠绝对路径、大小写差异都认）", async () => {
  const kit = await boot()
  process.env.ROUTER_KIT_T_BUDGET_GATE = "1"
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  try {
    await inFreshCwd("budget-scope-pass", TODO_OK, async () => {
      assert.doesNotThrow(
        () =>
          kit.toolBefore(
            dispatchOf("budget-scope-2", "rt-deep", budgetPrompt("预算 12 分钟\nprogress：.router/sessions/budget-scope-2/progress/1.progress")),
          ),
        "会话账本内的相对路径放行",
      )
      // 反斜杠 + 绝对路径 + 大小写混合：归一化后仍算在账本内。
      assert.doesNotThrow(
        () =>
          kit.toolBefore(
            dispatchOf(
              "budget-scope-3",
              "rt-deep",
              budgetPrompt(
                "预算 10 分钟\nprogress：E:\\repo\\.router\\Sessions\\budget-scope-3\\Progress\\2.progress",
              ),
            ),
          ),
        "反斜杠绝对路径 + 大小写差异都要认",
      )
      // 事件没有 sessionID：无从比对本会话账本 -> fail-open 放行，只记一行 log。
      assert.doesNotThrow(
        () =>
          kit.toolBefore(
            dispatchOf("", "rt-deep", budgetPrompt("预算 12 分钟\nprogress：.router/progress/5.progress.md")),
          ),
        "拿不到 sessionID 时不锁死派活",
      )
      assert.doesNotMatch(logText(), /不在会话账本|没写进度落盘路径|进度文件必须/)
    })
  } finally {
    delete process.env.ROUTER_KIT_T_BUDGET_GATE
    delete process.env.ROUTER_KIT_T_PLAN_GATE
    __resetForTest()
  }
})

test("门E⑦：预算 3 分钟的项目级进度路径放行", async () => {
  const kit = await boot()
  process.env.ROUTER_KIT_T_BUDGET_GATE = "1"
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  try {
    await inFreshCwd("budget-scope-short", TODO_OK, async () => {
      assert.doesNotThrow(
        () =>
          kit.toolBefore(
            dispatchOf("budget-scope-4", "rt-deep", budgetPrompt("预算 3 分钟\nprogress：.router/progress/4.progress.md")),
          ),
        "进度路径不再作为门 E 拒派条件",
      )
    })
  } finally {
    delete process.env.ROUTER_KIT_T_BUDGET_GATE
    delete process.env.ROUTER_KIT_T_PLAN_GATE
    __resetForTest()
  }
})

test("超时注入①：预算 12 分钟 -> 15 分钟注入（不是 18），且只注入一次", async () => {
  const { __backdateInflightForTest, __setStaleNotifierForTest } = await import("../plugin/router-kit-t.js")
  const kit = await boot()
  const notices = []
  __setStaleNotifierForTest(async (sessionID, text) => {
    notices.push({ sessionID, text })
  })
  process.env.ROUTER_KIT_T_BUDGET_GATE = "1"
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  try {
    await inFreshCwd("budget-notify", TODO_OK, async () => {
      kit.toolBefore(
        dispatchOf(
          "sess-budget-notify",
          "rt-deep",
          budgetPrompt("预算 12 分钟\nprogress：.router/sessions/sess-budget-notify/progress/n.progress"),
        ),
      )
      // 预算 12 分钟 -> 提醒线 = min(15, 18) = 15 分钟；14 分钟还不够。
      __backdateInflightForTest("sess-budget-notify", 14 * 60 * 1000)
      __sweepInflightForTest()
      await flush()
      assert.equal(notices.length, 0, "14 分钟未到 15 分钟提醒线，不注入")
      // 到 16 分钟（> 15）该提醒；若阈值仍是 18 分钟这里不会响。
      __backdateInflightForTest("sess-budget-notify", 2 * 60 * 1000)
      __sweepInflightForTest()
      await flush()
      assert.equal(notices.length, 1, "到点注入一条")
      assert.equal(notices[0].sessionID, "sess-budget-notify")
      assert.match(notices[0].text, /已运行 16 分钟/)
      assert.match(notices[0].text, /声明预算 12 分钟/)
      assert.match(notices[0].text, /尚未确认停止/)
      assert.match(notices[0].text, /不要重跑已完成步骤/)
      // 再巡检几轮：每片只提醒一次，不刷屏。
      __sweepInflightForTest()
      __sweepInflightForTest()
      await flush()
      assert.equal(notices.length, 1, "同一片只注入一次")
    })
  } finally {
    __setStaleNotifierForTest(null)
    delete process.env.ROUTER_KIT_T_BUDGET_GATE
    delete process.env.ROUTER_KIT_T_PLAN_GATE
    __resetForTest()
  }
})

test("超时注入③：预算 8 分钟 -> 10 分钟注入（1.25 倍，早于 20 分钟断流）", async () => {
  const { __backdateInflightForTest, __setStaleNotifierForTest } = await import("../plugin/router-kit-t.js")
  const kit = await boot()
  const notices = []
  __setStaleNotifierForTest(async (sessionID, text) => {
    notices.push({ sessionID, text })
  })
  process.env.ROUTER_KIT_T_BUDGET_GATE = "1"
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  try {
    await inFreshCwd("budget-notify-8", TODO_OK, async () => {
      kit.toolBefore(
        dispatchOf(
          "sess-budget-notify-8",
          "rt-deep",
          budgetPrompt("预算 8 分钟\nprogress：.router/sessions/sess-budget-notify-8/progress/eight.progress"),
        ),
      )
      __backdateInflightForTest("sess-budget-notify-8", 9 * 60 * 1000)
      __sweepInflightForTest()
      await flush()
      assert.equal(notices.length, 0, "9 分钟未到 10 分钟提醒线")
      __backdateInflightForTest("sess-budget-notify-8", 2 * 60 * 1000)
      __sweepInflightForTest()
      await flush()
      assert.equal(notices.length, 1, "11 分钟 > 10 分钟提醒线，注入一条")
      assert.match(notices[0].text, /已运行 11 分钟/)
      assert.match(notices[0].text, /声明预算 8 分钟/)
    })
  } finally {
    __setStaleNotifierForTest(null)
    delete process.env.ROUTER_KIT_T_BUDGET_GATE
    delete process.env.ROUTER_KIT_T_PLAN_GATE
    __resetForTest()
  }
})

test("超时注入②：没声明预算 / 开关=0 都不注入；注入抛错不影响巡检", async () => {
  const { __backdateInflightForTest, __setStaleNotifierForTest } = await import("../plugin/router-kit-t.js")
  const kit = await boot()
  let calls = 0
  __setStaleNotifierForTest(async () => {
    calls += 1
    throw new Error("synthetic exploded")
  })
  process.env.ROUTER_KIT_T_BUDGET_GATE = "0"
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  try {
    await inFreshCwd("budget-notify-off", TODO_OK, async () => {
      kit.toolBefore(dispatchOf("sess-budget-none", "rt-deep", budgetPrompt()))
      __backdateInflightForTest("sess-budget-none", 90 * 60 * 1000)
      __sweepInflightForTest()
      await flush()
      assert.equal(calls, 0, "没声明预算的条目没有提醒线，不注入")
      assert.equal(__inflightCountForTest("sess-budget-none"), 0, "90 分钟已过 60 分钟兜底，被剪掉")
    })
    process.env.ROUTER_KIT_T_BUDGET_GATE = "1"
    process.env.ROUTER_KIT_T_STALE_NOTIFY = "0"
    await inFreshCwd("budget-notify-switch", TODO_OK, async () => {
      kit.toolBefore(
        dispatchOf(
          "sess-budget-switch",
          "rt-deep",
          budgetPrompt("预算 10 分钟\nprogress：.router/sessions/sess-budget-switch/progress/s.progress"),
        ),
      )
      // 13 分钟：过了提醒线（12.5）但没到判死线（预算 10 + 5 = 15），才验证得出"开关关掉不注入"。
      __backdateInflightForTest("sess-budget-switch", 13 * 60 * 1000)
      __sweepInflightForTest()
      await flush()
      assert.equal(calls, 0, "ROUTER_KIT_T_STALE_NOTIFY=0 关闭注入")
    })
    delete process.env.ROUTER_KIT_T_STALE_NOTIFY
    // 上一段那条记录还挂着（当时开关为 0 没提醒）；按预算判死线直接剪掉，免得它跟着补一条。
    __backdateInflightForTest("sess-budget-switch", 90 * 60 * 1000)
    __sweepInflightForTest()
    await flush()
    assert.equal(calls, 0, "开关打开后也没留下一笔待补发的提醒")
    await inFreshCwd("budget-notify-throw", TODO_OK, async () => {
      const baseline = calls
      kit.toolBefore(
        dispatchOf(
          "sess-budget-throw",
          "rt-deep",
          budgetPrompt("预算 10 分钟\nprogress：.router/sessions/sess-budget-throw/progress/t.progress"),
        ),
      )
      __backdateInflightForTest("sess-budget-throw", 13 * 60 * 1000)
      assert.doesNotThrow(() => __sweepInflightForTest(), "注入抛错必须被吞掉")
      await flush()
      assert.equal(calls, baseline + 1, "抛错前确实尝试注入了")
      // 抛错的那一片也置了标记，下一轮不再重试（不刷屏）。
      __sweepInflightForTest()
      await flush()
      assert.equal(calls, baseline + 1, "注入失败不重试")
    })
  } finally {
    __setStaleNotifierForTest(null)
    delete process.env.ROUTER_KIT_T_BUDGET_GATE
    delete process.env.ROUTER_KIT_T_PLAN_GATE
    delete process.env.ROUTER_KIT_T_STALE_NOTIFY
    __resetForTest()
  }
})

test("判死阈值：min(预算+5, upstream)；无预算=upstream；upstream=0 且无预算=25 分钟兜底", async () => {
  const { __backdateInflightForTest, __deadMsForTest } = await import("../plugin/router-kit-t.js")
  const kit = await boot()
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  try {
    assert.equal(__deadMsForTest(12, 20), 17 * 60 * 1000, "预算 12 / upstream 20 -> 17 分钟")
    assert.equal(__deadMsForTest(8, 20), 13 * 60 * 1000, "预算 8 / upstream 20 -> 13 分钟")
    assert.equal(__deadMsForTest(null, 20), 20 * 60 * 1000, "无预算 -> upstream 20 分钟")
    assert.equal(__deadMsForTest(0, 20), 20 * 60 * 1000, "0 当没声明 -> upstream")
    assert.equal(__deadMsForTest("abc", 20), 20 * 60 * 1000, "非数字当没声明 -> upstream")
    assert.equal(__deadMsForTest(null, 0), 25 * 60 * 1000, "upstream 不设限且无预算 -> 25 分钟兜底")
    assert.equal(__deadMsForTest(12, 0), 17 * 60 * 1000, "upstream 不设限但有预算 -> 预算 + 5")
    assert.equal(__deadMsForTest(30, 20), 20 * 60 * 1000, "预算大于 upstream 时判死不晚于 upstream")
    assert.equal(__deadMsForTest(12), 17 * 60 * 1000, "不传 upstream 时按 judge.json 的（缺省 20）")

    process.env.ROUTER_KIT_T_BUDGET_GATE = "1"
    await inFreshCwd("budget-dead", TODO_OK, async () => {
      kit.toolBefore(
        dispatchOf(
          "sess-dead-budget",
          "rt-deep",
          budgetPrompt("预算 10 分钟\nprogress：.router/sessions/sess-dead-budget/progress/d.progress"),
        ),
      )
      process.env.ROUTER_KIT_T_BUDGET_GATE = "0"
      kit.toolBefore(dispatchOf("sess-dead-none", "rt-deep", budgetPrompt()))
      // 18 分钟：预算 10 的判死线是 15 分钟 -> 剪掉；没声明的按 upstream 20 分钟还没到 -> 留着。
      __backdateInflightForTest("sess-dead-budget", 18 * 60 * 1000)
      __backdateInflightForTest("sess-dead-none", 18 * 60 * 1000)
      assert.equal(__inflightCountForTest("sess-dead-budget"), 0, "预算条目按 min(预算+5, upstream) 判死")
      assert.equal(__inflightCountForTest("sess-dead-none"), 1, "没声明预算的按 upstream 20 分钟判死，18 分钟还没到")
      // 再走 4 分钟：没声明的也越过 upstream 那条线。
      __backdateInflightForTest("sess-dead-none", 4 * 60 * 1000)
      assert.equal(__inflightCountForTest("sess-dead-none"), 0, "没声明预算的到 upstream 即剪掉，不再等 25 分钟")
    })
  } finally {
    delete process.env.ROUTER_KIT_T_BUDGET_GATE
    delete process.env.ROUTER_KIT_T_PLAN_GATE
    __resetForTest()
  }
})

/* ---------------------------------------------------------------------------------------------
 * upstreamMinutes：settings.v1 只填「单任务时长预算」，插件派生三处（单片上限 / 提醒 / 判死）。
 *
 *   单片上限 = floor(upstream × 0.6)     upstream = 0 → 不限
 *   判死     = min(预算 + 5, upstream)   无预算 = upstream；upstream = 0 且无预算 = 25
 *   提醒     = min(预算 × 1.25, 判死 − 1)  且必须 > 预算（≤ 预算时取 预算 + 1）
 *
 * 每条用例用 `useSettings(...)` 写自己的那一份设置，下一个 boot() 从 storage 播种 runtimeConfig。
 * 告警走 warnOnce -> ROUTER_KIT_T_LOG_FILE；去重键是 `upstreamMinutes:storage` 一个，跨用例会互相
 * 吞掉，所以每条先在 freshDiagnostics() 里清去重表与日志，断言只数本轮产生的行。
 * ------------------------------------------------------------------------------------------- */
const logText = () => {
  try {
    return readFileSync(process.env.ROUTER_KIT_T_LOG_FILE, "utf8")
  } catch {
    return ""
  }
}

test("upstream①：storage 没写 upstreamMinutes -> 按默认 20 派生，单片上限 12（13 拒、12 放）", async () => {
  useSettings({ ...GOOD_CONFIG })
  freshDiagnostics()
  const kit = await boot()
  process.env.ROUTER_KIT_T_BUDGET_GATE = "1"
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  try {
    await inFreshCwd("slice-default", TODO_OK, async () => {
      assert.throws(
        () =>
          kit.toolBefore(
            dispatchOf("slice-1a", "rt-deep", budgetPrompt("预算 13 分钟\nprogress：.router/sessions/slice-1a/progress/1a.progress")),
          ),
        (error) => /预算 13 分钟超过单片上限 12 分钟/.test(error.message),
        "缺省 upstream 20 -> 上限 floor(20×0.6)=12：13 分钟拒",
      )
      assert.doesNotThrow(() =>
        kit.toolBefore(
          dispatchOf("slice-1b", "rt-deep", budgetPrompt("预算 12 分钟\nprogress：.router/sessions/slice-1b/progress/1b.progress")),
        ),
      )
    })
  } finally {
    resetSettings()
    delete process.env.ROUTER_KIT_T_BUDGET_GATE
    delete process.env.ROUTER_KIT_T_PLAN_GATE
    __resetForTest()
  }
})

test("upstream②：300 -> 钳到 240（上限 floor(240×0.6)=144），告警点名原值与采用值", async () => {
  useSettings({ ...GOOD_CONFIG, upstreamMinutes: 300 })
  freshDiagnostics()
  const kit = await boot()
  process.env.ROUTER_KIT_T_BUDGET_GATE = "1"
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  try {
    await inFreshCwd("slice-over", TODO_OK, async () => {
      assert.throws(
        () =>
          kit.toolBefore(
            dispatchOf("slice-2a", "rt-deep", budgetPrompt("预算 145 分钟\nprogress：.router/sessions/slice-2a/progress/2a.progress")),
          ),
        (error) => /预算 145 分钟超过单片上限 144 分钟/.test(error.message),
        "钳到 240 -> 上限 144：145 分钟仍拒",
      )
      assert.doesNotThrow(() =>
        kit.toolBefore(
          dispatchOf("slice-2b", "rt-deep", budgetPrompt("预算 144 分钟\nprogress：.router/sessions/slice-2b/progress/2b.progress")),
        ),
      )
      assert.match(
        logText(),
        /upstreamMinutes=300 超过上限 240，已用 240/,
        "必须告警，且写明原值 300 与采用值 240",
      )
    })
  } finally {
    resetSettings()
    delete process.env.ROUTER_KIT_T_BUDGET_GATE
    delete process.env.ROUTER_KIT_T_PLAN_GATE
    __resetForTest()
  }
})

test('upstream③："abc" 与 3 -> 都回落 20（上限 12），告警点名原值', async () => {
  useSettings({ ...GOOD_CONFIG, upstreamMinutes: "abc" })
  freshDiagnostics()
  let kit = await boot()
  process.env.ROUTER_KIT_T_BUDGET_GATE = "1"
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  try {
    await inFreshCwd("slice-abc", TODO_OK, async () => {
      assert.throws(
        () =>
          kit.toolBefore(
            dispatchOf("slice-3a", "rt-deep", budgetPrompt("预算 13 分钟\nprogress：.router/sessions/slice-3a/progress/3a.progress")),
          ),
        (error) => /预算 13 分钟超过单片上限 12 分钟/.test(error.message),
        "回落 20 -> 上限 12：13 分钟拒",
      )
      // 日志行是 JSON，里面的引号会被转义成 \"，所以正则里带上反斜杠。
      assert.match(logText(), /upstreamMinutes=\\?"abc\\?" 不是数字，已用 20/, "必须告警，且带原值")

      // 1–4 也回落 20：下限 5 是为了保证 floor(0.6×值) ≥ 1，不会把上限派生成 0（= 不设上限）。
      // 换一份设置要换一个实例（配置在 setup 时从 storage 播种）：清去重表与日志，看这一次的告警。
      freshDiagnostics()
      useSettings({ ...GOOD_CONFIG, upstreamMinutes: 3 })
      kit = await boot()
      assert.throws(
        () =>
          kit.toolBefore(
            dispatchOf("slice-3b", "rt-deep", budgetPrompt("预算 13 分钟\nprogress：.router/sessions/slice-3b/progress/3b.progress")),
          ),
        (error) => /预算 13 分钟超过单片上限 12 分钟/.test(error.message),
        "3 回落 20：13 分钟仍拒，而不是把门 E 静默关掉",
      )
      assert.match(logText(), /upstreamMinutes=3 小于下限 5，已用 20/, "必须告警，且带原值")
    })
  } finally {
    resetSettings()
    delete process.env.ROUTER_KIT_T_BUDGET_GATE
    delete process.env.ROUTER_KIT_T_PLAN_GATE
    __resetForTest()
  }
})

test("upstream④：10 -> 单片上限 floor(10×0.6)=6（预算 7 拒、6 放），文案带 6", async () => {
  useSettings({ ...GOOD_CONFIG, upstreamMinutes: 10 })
  freshDiagnostics()
  const kit = await boot()
  process.env.ROUTER_KIT_T_BUDGET_GATE = "1"
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  try {
    await inFreshCwd("slice-six", TODO_OK, async () => {
      assert.throws(
        () =>
          kit.toolBefore(
            dispatchOf("slice-4a", "rt-deep", budgetPrompt("预算 7 分钟\nprogress：.router/sessions/slice-4a/progress/4a.progress")),
          ),
        (error) => /^未派活（门拒绝，任务未开始）：预算 7 分钟超过单片上限 6 分钟/.test(error.message) && /每片 ≤ 6 分钟/.test(error.message),
        "上限随配置降到 6：7 分钟拒，文案写 6",
      )
      assert.doesNotThrow(() =>
        kit.toolBefore(
          dispatchOf("slice-4b", "rt-deep", budgetPrompt("预算 6 分钟\nprogress：.router/sessions/slice-4b/progress/4b.progress")),
        ),
      )
    })
  } finally {
    resetSettings()
    delete process.env.ROUTER_KIT_T_BUDGET_GATE
    delete process.env.ROUTER_KIT_T_PLAN_GATE
    __resetForTest()
  }
})

test("upstream⑤：提醒仍是 1.25 倍（upstream 240、预算 10 -> 12.5 分钟，离判死 15 还远）", async () => {
  const { __backdateInflightForTest, __setStaleNotifierForTest } = await import("../plugin/router-kit-t.js")
  useSettings({ ...GOOD_CONFIG, upstreamMinutes: 240 })
  freshDiagnostics()
  const kit = await boot()
  const notices = []
  __setStaleNotifierForTest(async (sessionID, text) => {
    notices.push({ sessionID, text })
  })
  process.env.ROUTER_KIT_T_BUDGET_GATE = "0"
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  try {
    await inFreshCwd("slice-notify", TODO_OK, async () => {
      kit.toolBefore(dispatchOf("sess-slice-notify", "rt-deep", budgetPrompt("预算 10 分钟")))
      // upstream 拉到 240 也不改提醒线：10 × 1.25 = 12.5 分钟（判死 15，封顶不生效）。
      __backdateInflightForTest("sess-slice-notify", 12 * 60 * 1000)
      __sweepInflightForTest()
      await flush()
      assert.equal(notices.length, 0, "12 分钟还没到 12.5 分钟提醒线")
      __backdateInflightForTest("sess-slice-notify", 1 * 60 * 1000)
      __sweepInflightForTest()
      await flush()
      assert.equal(notices.length, 1, "13 分钟 > 12.5 分钟提醒线，注入一条")
      assert.match(notices[0].text, /声明预算 10 分钟/)
    })
  } finally {
    __setStaleNotifierForTest(null)
    resetSettings()
    delete process.env.ROUTER_KIT_T_BUDGET_GATE
    delete process.env.ROUTER_KIT_T_PLAN_GATE
    __resetForTest()
  }
})

/* 提醒线必须落在判死之前：`min(预算 × 1.25, 判死 − 1)`，且必须 > 预算。
 * 不封顶的老公式在「预算大、upstream 小」时提醒晚于判死，等于永不触发——下面三条把这个边界钉住。 */
test("提醒线①：预算 30 / upstream 60 -> 判死 35，提醒 34（判死 − 1 封顶，且 > 预算）", async () => {
  const { __deadMsForTest, __notifyMsForTest } = await import("../plugin/router-kit-t.js")
  assert.equal(__deadMsForTest(30, 60), 35 * 60 * 1000, "判死 = min(30 + 5, 60) = 35 分钟")
  assert.equal(__notifyMsForTest(30, 60), 34 * 60 * 1000, "1.25 倍 37.5 越线，被 判死 − 1 封到 34 分钟")
  assert.ok(
    __notifyMsForTest(30, 60) > 30 * 60 * 1000,
    "提醒必须晚于预算，否则等于没提醒",
  )
})

test("提醒线②：预算 12 / upstream 20 -> 判死 17，提醒 15（仍是 1.25 倍，未被封顶改变）", async () => {
  const { __deadMsForTest, __notifyMsForTest } = await import("../plugin/router-kit-t.js")
  assert.equal(__deadMsForTest(12, 20), 17 * 60 * 1000, "判死 = min(12 + 5, 20) = 17 分钟")
  assert.equal(__notifyMsForTest(12, 20), 15 * 60 * 1000, "12 × 1.25 = 15 < 判死 − 1 = 16，维持原值")
})

test("提醒线③：upstream 0（不设限）/ 预算 12 -> 判死 17，提醒 15", async () => {
  const { __deadMsForTest, __notifyMsForTest } = await import("../plugin/router-kit-t.js")
  assert.equal(__deadMsForTest(12, 0), 17 * 60 * 1000, "不设限时判死 = 预算 + 5 = 17 分钟")
  assert.equal(__notifyMsForTest(12, 0), 15 * 60 * 1000, "15 < 17 − 1 = 16，维持 1.25 倍")
})

test("提醒线④：预算 30 / upstream 60 时，34 分 30 秒注入一条、36 分 30 秒已判死不再注入", async () => {
  const { __backdateInflightForTest, __setStaleNotifierForTest } = await import("../plugin/router-kit-t.js")
  useSettings({ ...GOOD_CONFIG, upstreamMinutes: 60 })
  freshDiagnostics()
  const kit = await boot()
  const notices = []
  __setStaleNotifierForTest(async (sessionID, text) => {
    notices.push({ sessionID, text })
  })
  process.env.ROUTER_KIT_T_BUDGET_GATE = "0"
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  try {
    await inFreshCwd("slice-notify-cap", TODO_OK, async () => {
      kit.toolBefore(dispatchOf("sess-notify-cap", "rt-deep", budgetPrompt("预算 30 分钟")))
      // 33 分 30 秒：还没到 34 分钟提醒线。
      __backdateInflightForTest("sess-notify-cap", (33 * 60 + 30) * 1000)
      __sweepInflightForTest()
      await flush()
      assert.equal(notices.length, 0, "33 分 30 秒还没到 34 分钟提醒线")
      // 34 分 30 秒：超过提醒线，且 35 分钟判死还没到。
      __backdateInflightForTest("sess-notify-cap", 1 * 60 * 1000)
      __sweepInflightForTest()
      await flush()
      assert.equal(notices.length, 1, "34 分 30 秒超过提醒线（判死 35 之前），注入一条")
      assert.match(notices[0].text, /声明预算 30 分钟/)
      assert.equal(__inflightCountForTest("sess-notify-cap"), 1, "34 分 30 秒还没到判死，记录仍在")
      // 36 分 30 秒：越过判死先被剪掉，不再补提醒（notifiedStale 也已置位）。
      __backdateInflightForTest("sess-notify-cap", 2 * 60 * 1000)
      __sweepInflightForTest()
      await flush()
      assert.equal(__inflightCountForTest("sess-notify-cap"), 0, "越过 35 分钟判死，记录被剪掉")
      assert.equal(notices.length, 1, "不重复刷屏")
    })
  } finally {
    __setStaleNotifierForTest(null)
    resetSettings()
    delete process.env.ROUTER_KIT_T_BUDGET_GATE
    delete process.env.ROUTER_KIT_T_PLAN_GATE
    __resetForTest()
  }
})

test("upstream⑥：upstreamMinutes=0 -> 门 E 不查上限，缺预算也放行、写了预算长片也放行", async () => {
  useSettings({ ...GOOD_CONFIG, upstreamMinutes: 0 })
  freshDiagnostics()
  const kit = await boot()
  process.env.ROUTER_KIT_T_BUDGET_GATE = "1"
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  try {
    await inFreshCwd("up-unlimited", TODO_OK, async () => {
      // 不设上限只关掉"预算超上限"这一道；缺预算声明本版也不拒，只 log。
      assert.doesNotThrow(() => kit.toolBefore(dispatchOf("up-6a", "rt-deep", budgetPrompt())), "缺预算不再拒")
      // 60 分钟远超缺省派生出来的 12 分钟，但不设上限时不该拦。
      assert.doesNotThrow(() =>
        kit.toolBefore(
          dispatchOf("up-6b", "rt-deep", budgetPrompt("预算 60 分钟\nprogress：.router/sessions/up-6b/progress/6b.progress")),
        ),
      )
      assert.equal(logText().includes("upstreamMinutes=0"), false, "0 是合法档位，不该出回落告警")
    })
  } finally {
    resetSettings()
    delete process.env.ROUTER_KIT_T_BUDGET_GATE
    delete process.env.ROUTER_KIT_T_PLAN_GATE
    __resetForTest()
  }
})

test("upstream⑦：旧键 sliceMinutes 命中 -> 告警「已废弃」且值不生效（填 240 仍按缺省 20 派生）", async () => {
  useSettings({ ...GOOD_CONFIG, sliceMinutes: 240 })
  freshDiagnostics()
  const kit = await boot()
  process.env.ROUTER_KIT_T_BUDGET_GATE = "1"
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  try {
    await inFreshCwd("up-deprecated", TODO_OK, async () => {
      // 值 240 不采用：上限仍是 floor(20×0.6)=12，13 分钟照拒。
      assert.throws(
        () =>
          kit.toolBefore(
            dispatchOf("up-7a", "rt-deep", budgetPrompt("预算 13 分钟\nprogress：.router/sessions/up-7a/progress/7a.progress")),
          ),
        (error) => /预算 13 分钟超过单片上限 12 分钟/.test(error.message),
        "旧键的值不生效",
      )
      assert.match(
        logText(),
        /sliceMinutes 已废弃，请改用 upstreamMinutes/,
        "必须告警点名旧键与替代键，不静默忽略",
      )
      assert.equal(logText().includes('未知键 "sliceMinutes"'), false, "旧键给专属告警，不再混进「未知键」")
    })
  } finally {
    resetSettings()
    delete process.env.ROUTER_KIT_T_BUDGET_GATE
    delete process.env.ROUTER_KIT_T_PLAN_GATE
    __resetForTest()
  }
})

test('upstream⑧：null / "" / false / [] 不是数字 -> 回落 20 且告警；"0" 与 0 同义（不设上限、不告警）', async () => {
  // Number(null) / Number("") / Number(false) / Number([]) 全是 0，而 0 = 不设上限：不判类型的话，
  // 这四种笔误会把门 E 的上限静默关掉、且零告警。要求回落 20（上限 12）并且告警点名原值。
  process.env.ROUTER_KIT_T_BUDGET_GATE = "1"
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  try {
    const cases = [
      { name: "null", value: null, pattern: /upstreamMinutes=null 不是数字，已用 20/ },
      { name: "emptystr", value: "", pattern: /upstreamMinutes=\\?"\\?" 不是数字，已用 20/ },
      { name: "false", value: false, pattern: /upstreamMinutes=false 不是数字，已用 20/ },
      { name: "array", value: [], pattern: /upstreamMinutes=array 不是数字，已用 20/ },
    ]
    for (const item of cases) {
      freshDiagnostics()
      useSettings({ ...GOOD_CONFIG, upstreamMinutes: item.value })
      const kit = await boot()
      await inFreshCwd(`up-type-${item.name}`, TODO_OK, async () => {
        assert.throws(
          () =>
            kit.toolBefore(
              dispatchOf(
                `up-8-${item.name}`,
                "rt-deep",
                budgetPrompt(`预算 13 分钟\nprogress：.router/sessions/up-8-${item.name}/progress/8.progress`),
              ),
            ),
          (error) => /预算 13 分钟超过单片上限 12 分钟/.test(error.message),
          `${item.name} 必须回落 20（上限 12），而不是被当成 0 = 不设上限`,
        )
        assert.match(logText(), item.pattern, `${item.name} 必须告警，且带原值`)
      })
    }
    // "0" 是合法的"不设上限"，与数字 0 同义：长预算放行，且不出现任何 upstreamMinutes 告警。
    freshDiagnostics()
    useSettings({ ...GOOD_CONFIG, upstreamMinutes: "0" })
    const kit = await boot()
    await inFreshCwd("up-type-zero", TODO_OK, async () => {
      const before = logText().length
      assert.doesNotThrow(
        () =>
          kit.toolBefore(
            dispatchOf("up-8-zero", "rt-deep", budgetPrompt("预算 60 分钟\nprogress：.router/sessions/up-8-zero/progress/8z.progress")),
          ),
        '"0" 表示不设上限：60 分钟不拒',
      )
      assert.equal(
        logText().slice(before).includes("upstreamMinutes="),
        false,
        '"0" 是合法档位，本条不该出任何 upstreamMinutes 告警',
      )
    })
  } finally {
    resetSettings()
    delete process.env.ROUTER_KIT_T_BUDGET_GATE
    delete process.env.ROUTER_KIT_T_PLAN_GATE
    __resetForTest()
  }
})

/* ---------------------------------------------------------------------------------------------
 * 判官日志默认写（3 条）：默认落盘 / =0 关闭 / 目录不可写也不改判定
 *
 * 全套用例 L29 把 ROUTER_KIT_T_LOG 设成 "1"，所以「默认写」只有在删掉它时才证得出来 —— 第一条
 * 用例自己删、finally 原样放回。三条用例各自带 JUDGE_LOG_DIR，不碰真实 %TEMP%\router-kit-t。
 * ------------------------------------------------------------------------------------------- */
const judgeStamp = (d = new Date()) =>
  [d.getFullYear(), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0")].join("")

/** 判官流水一行现在是「旧格式行首(… ms=N) 空格 语料 JSON」；拆成两段分别断言。 */
function splitJudgeLine(line) {
  const index = line.indexOf(" {")
  const head = index === -1 ? line : line.slice(0, index)
  const tail = index === -1 ? null : line.slice(index + 1)
  return { head, corpus: tail === null ? null : JSON.parse(tail) }
}

test("判官日志①：未设 ROUTER_KIT_T_LOG 时两种流水都默认写", async () => {
  const dir = join(scratch, "judge-default")
  rmSync(dir, { recursive: true, force: true })
  const prevLog = process.env.ROUTER_KIT_T_LOG
  const prevOff = process.env.ROUTER_KIT_T_JUDGE_LOG
  const prevDir = process.env.ROUTER_KIT_T_JUDGE_LOG_DIR
  process.env.ROUTER_KIT_T_JUDGE_LOG_DIR = dir
  delete process.env.ROUTER_KIT_T_LOG
  delete process.env.ROUTER_KIT_T_JUDGE_LOG
  try {
    judgeSays({ tier: "low" })
    const ev = await oneTurn("j1")

    const file = join(dir, `judge-${judgeStamp()}.log`)
    assert.ok(existsSync(file), "默认必须写判官流水")
    const last = readFileSync(file, "utf8").trim().split(/\r?\n/).pop()
    const { head, corpus } = splitJudgeLine(last)
    assert.match(head, /^\d{4}-\d\d-\d\dT[\d:.]+Z ok why=ok raw=low type=\? final=low ms=\d+$/, `行首仍是旧格式（成功写 why=ok），实际：${last}`)
    assert.ok(corpus && typeof corpus === "object", `尾部是一段语料 JSON，实际：${last}`)
    for (const key of ["session", "text", "reply"]) assert.ok(key in corpus, `语料含 ${key}，实际：${last}`)
    assert.equal(corpus.session, "j1", "语料记的是本轮会话")
    assert.ok(String(corpus.text ?? "").includes("只重新组织表述"), "语料带被判的文本")
    assert.equal(ev.model.variant, "low", "判定本身不受影响")
    assert.ok(logRows().some((row) => row.session === "j1"), "决策流水默认写入")
  } finally {
    if (prevLog === undefined) delete process.env.ROUTER_KIT_T_LOG
    else process.env.ROUTER_KIT_T_LOG = prevLog
    if (prevOff === undefined) delete process.env.ROUTER_KIT_T_JUDGE_LOG
    else process.env.ROUTER_KIT_T_JUDGE_LOG = prevOff
    if (prevDir === undefined) delete process.env.ROUTER_KIT_T_JUDGE_LOG_DIR
    else process.env.ROUTER_KIT_T_JUDGE_LOG_DIR = prevDir
    rmSync(dir, { recursive: true, force: true })
  }
})

async function decisionLogSettingCase(name, value, expected) {
  const file = join(scratch, `decision-log-${name}.jsonl`)
  const previousLog = process.env.ROUTER_KIT_T_LOG
  const previousFile = process.env.ROUTER_KIT_T_LOG_FILE
  if (existsSync(file)) unlinkSync(file)
  process.env.ROUTER_KIT_T_LOG_FILE = file
  if (value === undefined) delete process.env.ROUTER_KIT_T_LOG
  else process.env.ROUTER_KIT_T_LOG = value
  try {
    judgeSays({ tier: "low" })
    await oneTurn(`decision-log-${name}`)
    const rows = existsSync(file)
      ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line))
      : []
    assert.equal(rows.some((row) => row.session === `decision-log-${name}`), expected)
  } finally {
    if (previousLog === undefined) delete process.env.ROUTER_KIT_T_LOG
    else process.env.ROUTER_KIT_T_LOG = previousLog
    process.env.ROUTER_KIT_T_LOG_FILE = previousFile
    if (existsSync(file)) unlinkSync(file)
  }
}

test("决策日志默认开：未设置 ROUTER_KIT_T_LOG 时写入", () => decisionLogSettingCase("unset", undefined, true))
test("决策日志关闭：ROUTER_KIT_T_LOG=0 时不写入", () => decisionLogSettingCase("zero", "0", false))
test("决策日志显式开：ROUTER_KIT_T_LOG=1 时写入", () => decisionLogSettingCase("one", "1", true))

test("判官日志②：ROUTER_KIT_T_JUDGE_LOG=0 -> 不写、连目录都不建，判定照常", async () => {
  const dir = join(scratch, "judge-off")
  rmSync(dir, { recursive: true, force: true })
  const prevLog = process.env.ROUTER_KIT_T_LOG
  const prevOff = process.env.ROUTER_KIT_T_JUDGE_LOG
  const prevDir = process.env.ROUTER_KIT_T_JUDGE_LOG_DIR
  process.env.ROUTER_KIT_T_JUDGE_LOG_DIR = dir
  process.env.ROUTER_KIT_T_JUDGE_LOG = "0"
  try {
    judgeSays({ tier: "low" })
    const ev = await oneTurn("j2")
    assert.equal(existsSync(join(dir, `judge-${judgeStamp()}.log`)), false, "关掉后不落盘")
    assert.equal(existsSync(dir), false, "关掉后连目录都不建")
    assert.equal(ev.model.variant, "low", "关日志不影响判定")
  } finally {
    if (prevLog === undefined) delete process.env.ROUTER_KIT_T_LOG
    else process.env.ROUTER_KIT_T_LOG = prevLog
    if (prevOff === undefined) delete process.env.ROUTER_KIT_T_JUDGE_LOG
    else process.env.ROUTER_KIT_T_JUDGE_LOG = prevOff
    if (prevDir === undefined) delete process.env.ROUTER_KIT_T_JUDGE_LOG_DIR
    else process.env.ROUTER_KIT_T_JUDGE_LOG_DIR = prevDir
    rmSync(dir, { recursive: true, force: true })
  }
})

test("判官日志③：目录不可写 -> 写日志抛错被吞，判定仍落到 low", async () => {
  const blocker = join(scratch, "judge-blocked")
  rmSync(blocker, { recursive: true, force: true })
  writeFileSync(blocker, "not a directory")
  const prevLog = process.env.ROUTER_KIT_T_LOG
  const prevDir = process.env.ROUTER_KIT_T_JUDGE_LOG_DIR
  const prevOff = process.env.ROUTER_KIT_T_JUDGE_LOG
  process.env.ROUTER_KIT_T_JUDGE_LOG_DIR = join(blocker, "nested")
  delete process.env.ROUTER_KIT_T_JUDGE_LOG
  try {
    judgeSays({ tier: "low" })
    const ev = await oneTurn("j3")
    assert.equal(ev.model.variant, "low", "日志写不进去不得改变判定")
  } finally {
    if (prevLog === undefined) delete process.env.ROUTER_KIT_T_LOG
    else process.env.ROUTER_KIT_T_LOG = prevLog
    if (prevDir === undefined) delete process.env.ROUTER_KIT_T_JUDGE_LOG_DIR
    else process.env.ROUTER_KIT_T_JUDGE_LOG_DIR = prevDir
    if (prevOff === undefined) delete process.env.ROUTER_KIT_T_JUDGE_LOG
    else process.env.ROUTER_KIT_T_JUDGE_LOG = prevOff
    rmSync(blocker, { recursive: true, force: true })
  }
})

/* ---------------------------------------------------------------------------------------------
 * 判官日志的 why=（2026-12-04）
 *
 * 573 条 fail 里 441 条只有 1-10ms：不是网络失败，是"父链拿不到判官目标"整轮跳过。没有原因标签
 * 时这两种失败长得一模一样，所以每一行都必须带 why=，且跳过的那一轮也要落行。
 * ------------------------------------------------------------------------------------------- */
async function judgeFailLine(handler, sessionID) {
  const dir = join(scratch, `judge-why-${sessionID}`)
  const prevDir = process.env.ROUTER_KIT_T_JUDGE_LOG_DIR
  rmSync(dir, { recursive: true, force: true })
  process.env.ROUTER_KIT_T_JUDGE_LOG_DIR = dir
  try {
    mockJudge(handler)
    await oneTurn(sessionID)
    const rows = readFileSync(join(dir, `judge-${judgeStamp()}.log`), "utf8").trim().split(/\r?\n/)
    return rows[rows.length - 1]
  } finally {
    if (prevDir === undefined) delete process.env.ROUTER_KIT_T_JUDGE_LOG_DIR
    else process.env.ROUTER_KIT_T_JUDGE_LOG_DIR = prevDir
    rmSync(dir, { recursive: true, force: true })
  }
}

test("判官日志④：超时 -> fail why=timeout（不再是「只有 ms 的 fail」）", async () => {
  const line = await judgeFailLine(async () => {
    const error = new Error("The operation was aborted due to timeout")
    error.name = "TimeoutError"
    throw error
  }, "jw-timeout")
  const { head, corpus } = splitJudgeLine(line)
  assert.match(head, /\bfail why=timeout\b/, `实际：${line}`)
  assert.match(head, /\bms=\d+$/, `ms 仍保留，实际：${line}`)
  assert.ok(corpus && typeof corpus === "object", `尾部语料 JSON 可解析，实际：${line}`)
  assert.equal(corpus.session, "jw-timeout")
})

test("判官日志⑤：网关 4xx / 5xx -> why=http-4xx / http-5xx（按状态码，不看文案）", async () => {
  // 4xx 的 message 里故意带 "timeout"：分类必须先看 status，不能被文案带偏。
  const line4 = await judgeFailLine(
    async () => ({ ok: false, status: 400, json: async () => ({ error: { message: "timeout in upstream", param: "temperature" } }) }),
    "jw-4xx",
  )
  assert.match(line4, /\bfail why=http-4xx\b/, `实际：${line4}`)
  const line5 = await judgeFailLine(
    async () => ({ ok: false, status: 503, json: async () => ({ error: { message: "model_not_found" } }) }),
    "jw-5xx",
  )
  assert.match(line5, /\bfail why=http-5xx\b/, `实际：${line5}`)
})

test("判官日志⑥：两轮都解析不出 -> why=unparsable", async () => {
  const line = await judgeFailLine(async () => reply({ nope: true }), "jw-unparsable")
  assert.match(line, /\bfail why=unparsable\b/, `实际：${line}`)
})

test("/judge：兼容带 why= 的新格式与无 why= 的旧格式", () => {
  const dir = mkdtempSync(join(tmpdir(), "router-kit-t-judge-summary-"))
  const prevDir = process.env.ROUTER_KIT_T_JUDGE_LOG_DIR
  process.env.ROUTER_KIT_T_JUDGE_LOG_DIR = dir
  const now = new Date()
  const stamp = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, "0"), String(now.getDate()).padStart(2, "0")].join("")
  const file = join(dir, `judge-${stamp}.log`)
  writeFileSync(file, [
    "2026-12-06T10:00:00.000Z ok why=ok raw=medium type=edit final=medium ms=446",
    "2026-12-06T10:01:00.000Z fail why=timeout raw=high type=chat final=low ms=1200",
    "2026-12-06T10:02:00.000Z ok raw=low type=chat final=low ms=23",
  ].join("\n"), "utf8")
  try {
    const summary = judgeSummaryText(now)
    assert.notEqual(summary, "暂无判官记录")
    assert.match(summary, /ok 2 · fail 1/)
    assert.match(summary, /final=low 23ms/)
    assert.match(summary, /final=low 1200ms/)
  } finally {
    if (prevDir === undefined) delete process.env.ROUTER_KIT_T_JUDGE_LOG_DIR
    else process.env.ROUTER_KIT_T_JUDGE_LOG_DIR = prevDir
    rmSync(dir, { recursive: true, force: true })
  }
})


/* --- 会话级账本（`.router/todo.md` / `plan.md` 改成 per-session） --------------------------------
 * 项目级账本在同项目多会话并行时互相覆盖、读错表，所以读表路径全部按 `event.sessionID` 走
 * `.router/sessions/<id>/todo.md`，写项目级账本要么指向本会话路径、要么被拒。
 * ------------------------------------------------------------------------------------------- */
const ONE_SLICE = (worker, files) => [TODO_HEADER, TODO_SEP, `| 1 | 甲片 | ${worker} | ${files} | B1 | — |`]

test("ledger①：共享 `.router/todo.md` 与 `.router/sessions/ses_A/todo.md` 互不相干", async () => {
  const dir = join(scratch, "ledger-scope")
  mkdirSync(join(dir, ".router", "sessions", "ses_A"), { recursive: true })
  writeFileSync(
    join(dir, ".router", "todo.md"),
    `${ONE_SLICE("rt-verify", "test/*.mjs").join("\n")}\n`,
    "utf8",
  )
  writeFileSync(
    join(dir, ".router", "sessions", "ses_A", "todo.md"),
    `${ONE_SLICE("rt-deep", "plugin/router-kit-t.js").join("\n")}\n`,
    "utf8",
  )
  const kit = await boot({ directory: dir })
  try {
    assert.throws(
      () =>
        kit.toolBefore({
          agent: "router",
          tool: "subagent",
          sessionID: "ses_A",
          input: { agent: "rt-verify", prompt: "验收：共享表里那一行不算我的" },
        }),
      /表里没有这一片/,
      "共享表里的行不能替本会话那一页作证",
    )
    assert.doesNotThrow(() =>
      kit.toolBefore({
        agent: "router",
        tool: "subagent",
        sessionID: "ses_A",
        input: { agent: "rt-deep", prompt: `改插件\n可改文件：plugin/router-kit-t.js\n预算 4 分钟` },
      }),
    )
  } finally {
    __resetForTest()
  }
})

test("ledger②：写项目级 `.router/todo.md` / `plan.md`（sessionID 非空）-> 原地重定向到会话账本，不 throw", async () => {
  const dir = baseDir("ledger-write-legacy")
  mkdirSync(join(dir, ".router"), { recursive: true })
  const kit = await boot({ directory: dir, sessions: [{ id: "ses_A", agent: "router" }] })
  try {
    await kit.say("ses_A", "准备账本")
    await flush()
    const writeEvent = {
      agent: "router",
      tool: "write",
      sessionID: "ses_A",
      input: { path: ".router/todo.md", content: "# 计划\n" },
    }
    assert.doesNotThrow(() => kit.toolBefore(writeEvent), "根账本写入改成重定向，不再红卡")
    assert.equal(
      canonicalish(writeEvent.input.path),
      canonicalish(join(dir, ".router", "sessions", "ses_A", "todo.md")),
      "event.input.path 必须被改到本会话账本",
    )
    assert.equal(writeEvent.input.content, "# 计划\n", "内容字段原样不动")

    const editEvent = {
      agent: "router",
      tool: "edit",
      sessionID: "ses_A",
      input: { path: join(dir, ".router", "plan.md"), oldString: "a", newString: "b" },
    }
    assert.doesNotThrow(() => kit.toolBefore(editEvent), "plan.md 同理重定向")
    assert.equal(
      canonicalish(editEvent.input.path),
      canonicalish(join(dir, ".router", "sessions", "ses_A", "plan.md")),
      "plan.md 也落到本会话目录",
    )

    // 宿主版本差异：路径字段叫 filePath 的同样要改。
    const altEvent = { agent: "router", tool: "write", sessionID: "ses_A", input: { filePath: ".router/todo.md" } }
    assert.doesNotThrow(() => kit.toolBefore(altEvent))
    assert.equal(
      canonicalish(altEvent.input.filePath),
      canonicalish(join(dir, ".router", "sessions", "ses_A", "todo.md")),
      "filePath 字段一并认",
    )
  } finally {
    __resetForTest()
  }
})

test("ledger②b：无 sessionID 拒绝根账本，写 `.router` 之外仍拒", async () => {
  const dir = baseDir("ledger-redirect-edges")
  mkdirSync(join(dir, ".router"), { recursive: true })
  const kit = await boot({ directory: dir })
  try {
    // 没有 sessionID：无法确定账本归属，拒绝而不是写旧根账本。
    const noSession = { agent: "router", tool: "write", input: { path: ".router/todo.md" } }
    assert.throws(() => kit.toolBefore(noSession), /缺少会话身份/)
    assert.equal(noSession.input.path, ".router/todo.md", "取不到会话 ID 时不改写路径")

    // 真越界：`.router` 之外一律原样拒，不受重定向影响。
    assert.throws(
      () => kit.toolBefore({ agent: "router", tool: "write", sessionID: "ses_A", input: { path: "README.md" } }),
      /router 无落盘权限/,
      "越界写不进重定向分支",
    )
    // patch 不改写：目标藏在 freeform 文本里，改写风险高，仍按原逻辑拒绝。
    assert.throws(
      () =>
        kit.toolBefore({
          agent: "router",
          tool: "patch",
          sessionID: "ses_A",
          input: { patchText: "*** Begin Patch\n*** Update File: .router/todo.md\n*** End Patch" },
        }),
      /账本已按会话隔离/,
      "patch 指向根账本仍拒（不重定向）",
    )
  } finally {
    __resetForTest()
  }
})

test("ledger④：子会话写根账本 -> 拒（文案含「账本属于 router」），router 本体仍重定向", async () => {
  const dir = baseDir("ledger-worker-root")
  mkdirSync(join(dir, ".router"), { recursive: true })
  const child = { id: "w-child-1", parentID: "w-root-1", agent: "rt-builder" }
  const root = { id: "w-root-1", agent: "router", model: { providerID: "example", id: "deepseek-v4-pro" } }
  const kit = await boot({ directory: dir, sessions: [root, child] })
  try {
    // parentID 由 prompt 钩子的预热缓存放进来的，所以子会话必须先有一轮 prompt。
    await kit.say(child.id, "写一下进度")
    await flush()

    assert.throws(
      () =>
        kit.toolBefore({
          agent: "rt-builder",
          tool: "write",
          sessionID: child.id,
          input: { path: ".router/todo.md", content: "# 我的表\n" },
        }),
      (error) => {
        const text = String(error?.message ?? "")
        assert.match(text, /账本属于 router/, `文案要点明归属，实际：${text}`)
        assert.match(text, /绝对进度路径/, "要指路到 router 给的进度路径")
        assert.equal(text.includes("sessions/w-child-1/todo.md"), false, "不再重定向到子会话自己的账本")
        return true
      },
      "子会话写根 todo 必须拒",
    )
    assert.throws(
      () =>
        kit.toolBefore({
          agent: "rt-builder",
          tool: "edit",
          sessionID: child.id,
          input: { path: join(dir, ".router", "plan.md"), oldString: "a", newString: "b" },
        }),
      /账本属于 router/,
      "plan.md 同理（绝对路径也认）",
    )
    // 子会话自己的进度文件照旧放行：门只管根账本。
    assert.doesNotThrow(() =>
      kit.toolBefore({
        agent: "rt-builder",
        tool: "write",
        sessionID: child.id,
        input: { path: ".router/sessions/w-root-1/progress/s1.progress", content: "x\n" },
      }),
    )

    // router 本体（无 parentID）行为不变：仍重定向到自己的会话账本，不是拒绝。
    await kit.say(root.id, "开始")
    await flush()
    const routerWrite = { agent: "router", tool: "write", sessionID: root.id, input: { path: ".router/todo.md", content: "# 表\n" } }
    assert.doesNotThrow(() => kit.toolBefore(routerWrite), "router 写根账本仍是重定向")
    assert.equal(
      canonicalish(routerWrite.input.path),
      canonicalish(join(dir, ".router", "sessions", "w-root-1", "todo.md")),
      "router 的写落到自己的会话账本",
    )
  } finally {
    __resetForTest()
  }
})

test("ledger③：本会话 sessions 路径放行、别的会话及未知身份被拒", async () => {
  const dir = baseDir("ledger-write-scoped")
  mkdirSync(join(dir, ".router"), { recursive: true })
  const kit = await boot({ directory: dir })
  try {
    assert.doesNotThrow(() =>
      kit.toolBefore({ agent: "router", tool: "write", sessionID: "ses_A", input: { path: ".router/sessions/ses_A/todo.md" } }),
    )
    assert.throws(
      () =>
        kit.toolBefore({ agent: "router", tool: "write", sessionID: "ses_A", input: { path: ".router/sessions/ses_B/todo.md" } }),
      /别的会话/,
      "写别人的账本目录必须拒",
    )
    assert.throws(() => kit.toolBefore({ agent: "router", tool: "write", input: { path: ".router/sessions/ses_A/todo.md" } }), /缺少会话身份/)
  } finally {
    __resetForTest()
  }
})

/* --- 账本 sweep（保留期：progress 7 天 / 会话 90 天，均可由 env 覆盖） -------------------------- */
const SWEEP_DAY_MS = 24 * 60 * 60 * 1000
// 固定 now：夹具的 mtime 与 sweep 的判据必须用同一个时刻，否则跑得慢一点就会跨过保留期边界。
const SWEEP_NOW = Date.now()

function sweepFixture() {
  const base = mkdtempSync(join(scratch, "ledger-sweep-"))
  return { base, sessions: join(base, ".router", "sessions") }
}

function writeAgedSweepFile(dir, name, daysAgo, content = "ledger") {
  mkdirSync(dir, { recursive: true })
  const path = join(dir, name)
  const mtime = new Date(SWEEP_NOW - daysAgo * SWEEP_DAY_MS)
  writeFileSync(path, content)
  utimesSync(path, mtime, mtime)
  return path
}

// 删目录（含 junction / symlink）在 Windows 上偶发 EBUSY：杀软或索引器还攥着刚建出来的句柄。
// 重试 3 次、每次约 100ms；仍失败就返回 false 由调用方当残留跳过，不让用例因此变红。
const FS_RETRY_COUNT = 3
const FS_RETRY_DELAY_MS = 100
const TRANSIENT_FS_CODES = ["EBUSY", "EPERM", "EACCES", "ENOTEMPTY", "UNKNOWN"]
const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms) })

async function removePathWithRetry(target) {
  for (let attempt = 1; attempt <= FS_RETRY_COUNT; attempt += 1) {
    try {
      rmSync(target, { recursive: true, force: true })
      return true
    } catch (error) {
      const transient = TRANSIENT_FS_CODES.includes(error?.code)
      if (!transient) throw error
      if (attempt === FS_RETRY_COUNT) return false
      await pause(FS_RETRY_DELAY_MS)
    }
  }
  return false
}

// 临时目录名唯一：时间戳 + 随机后缀，不与 scratch 下其它用例共用一个目录，避免边删边建。
function uniqueSweepDir(tag) {
  const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  return mkdtempSync(join(scratch, `${tag}-${suffix}-`))
}

test("ledger sweep: recent file keeps the session", () => {
  const { base, sessions } = sweepFixture()
  const session = join(sessions, "recent")
  const todo = writeAgedSweepFile(session, "todo.md", 1)
  const mtime = new Date(SWEEP_NOW - SWEEP_DAY_MS)
  utimesSync(session, mtime, mtime)

  assert.deepEqual(__sweepLedgerForTest(base, SWEEP_NOW, new Set()), { progress: 0, sessions: 0 })
  assert.ok(existsSync(todo))
})

test("ledger sweep: removes a session whose newest file is 100 days old", () => {
  const { base, sessions } = sweepFixture()
  const session = join(sessions, "old")
  writeAgedSweepFile(session, "todo.md", 101)
  writeAgedSweepFile(join(session, "progress"), "old.progress", 100)
  // 项目级（没有 sessions/<id> 的那两张）不归这个 sweep 管。
  const legacy = writeAgedSweepFile(join(base, ".router"), "todo.md", 101)
  const legacyProgress = writeAgedSweepFile(join(base, ".router", "progress"), "old.progress", 101)

  assert.deepEqual(__sweepLedgerForTest(base, SWEEP_NOW, new Set()), { progress: 0, sessions: 1 })
  assert.ok(!existsSync(session))
  assert.ok(existsSync(legacy))
  assert.ok(existsSync(legacyProgress))
})

test("ledger sweep: prunes only expired .progress files using mtimes before deletion", () => {
  const { base, sessions } = sweepFixture()
  const session = join(sessions, "recent-progress")
  // todo 旧，但 progress 里有一份 10 天前的：会话最新 mtime 落在 90 天保留期内，整棵留下，只剪掉过期的 .progress。
  const todo = writeAgedSweepFile(session, "todo.md", 100)
  const progress = join(session, "progress")
  const expired = writeAgedSweepFile(progress, "x.progress", 10)
  const other = writeAgedSweepFile(progress, "note.txt", 100)
  const topLevel = writeAgedSweepFile(session, "root.progress", 100)
  const fresh = writeAgedSweepFile(join(sessions, "also-recent", "progress"), "live.progress", 1)

  assert.deepEqual(__sweepLedgerForTest(base, SWEEP_NOW, new Set()), { progress: 1, sessions: 0 })
  assert.ok(!existsSync(expired))
  for (const path of [session, todo, other, topLevel, fresh]) assert.ok(existsSync(path), path)
})

test("ledger sweep: skips the entire active session using its ledger ID", () => {
  const { base, sessions } = sweepFixture()
  const session = join(sessions, "ses_active")
  const todo = writeAgedSweepFile(session, "todo.md", 100)
  const progress = writeAgedSweepFile(join(session, "progress"), "x.progress", 101)

  assert.deepEqual(__sweepLedgerForTest(base, SWEEP_NOW, new Set(["ses:active"])), { progress: 0, sessions: 0 })
  assert.ok(existsSync(todo))
  assert.ok(existsSync(progress))
})

test("ledger sweep: accepts day overrides and defaults invalid values", (t) => {
  const { base, sessions } = sweepFixture()
  const session = join(sessions, "custom")
  const todo = writeAgedSweepFile(session, "todo.md", 80)
  const progress = writeAgedSweepFile(join(session, "progress"), "x.progress", 4)
  t.after(() => {
    delete process.env.ROUTER_KIT_T_PROGRESS_DAYS
    delete process.env.ROUTER_KIT_T_SESSION_DAYS
  })

  // progress 保留 0.5 天：4 天前的 .progress 不删；session 覆盖值非法 -> 回落默认 90 天，80 天的会话留下。
  process.env.ROUTER_KIT_T_PROGRESS_DAYS = "0.5"
  process.env.ROUTER_KIT_T_SESSION_DAYS = "invalid"
  assert.deepEqual(__sweepLedgerForTest(base, SWEEP_NOW, new Set()), { progress: 0, sessions: 0 })
  process.env.ROUTER_KIT_T_PROGRESS_DAYS = "3"
  assert.deepEqual(__sweepLedgerForTest(base, SWEEP_NOW, new Set()), { progress: 1, sessions: 0 })
  assert.ok(!existsSync(progress))
  assert.ok(existsSync(todo))
  process.env.ROUTER_KIT_T_SESSION_DAYS = "60"
  assert.deepEqual(__sweepLedgerForTest(base, SWEEP_NOW, new Set()), { progress: 0, sessions: 1 })
  assert.ok(!existsSync(session))
})

test("ledger sweep: skips linked ledger trees and progress directories", async (t) => {
  // 本用例独占一个唯一临时根（时间戳 + 随机后缀），不跟别的用例共目录：验收时偶发 EBUSY，
  // 就是因为链接建好到删除之间还有别的进程/用例在同一棵树上动作。
  const base = uniqueSweepDir("ledger-sweep-links")
  const sessions = join(base, ".router", "sessions")
  const external = join(base, "external")
  const outside = join(external, "sessions", "old")
  const old = writeAgedSweepFile(outside, "old.progress", 100)
  const routerDir = join(base, ".router")
  const symlinkType = process.platform === "win32" ? "junction" : "dir"
  const sweep = () => assert.deepEqual(__sweepLedgerForTest(base, SWEEP_NOW, new Set()), { progress: 0, sessions: 0 })
  const cleanupTargets = () => [
    routerDir,
    sessions,
    join(sessions, "linked"),
    join(sessions, "local", "progress"),
    base,
  ]

  try {
    try {
      // `.router` 本身是链接 -> 整棵跳过。
      symlinkSync(external, routerDir, symlinkType)
      sweep()
      rmSync(routerDir, { recursive: true })
      mkdirSync(routerDir)
      // `sessions` 是链接 -> 整棵跳过。
      symlinkSync(join(external, "sessions"), sessions, symlinkType)
      sweep()
      rmSync(sessions, { recursive: true })
      const local = join(sessions, "local")
      writeAgedSweepFile(local, "todo.md", 1)
      // 单个会话目录 / progress 目录是链接 -> 都不跟进。
      symlinkSync(outside, join(sessions, "linked"), symlinkType)
      symlinkSync(outside, join(local, "progress"), symlinkType)
    } catch (error) {
      if (!["EPERM", "EACCES", "UNKNOWN"].includes(error?.code)) throw error
      t.skip(`directory links unavailable: ${error.code}`)
      return
    }
    sweep()
    assert.ok(existsSync(old), "外部目录的原始文件不被删除")
  } finally {
    // 链接先拆、整棵树最后删；删除失败（EBUSY/EPERM）重试 3 次，仍失败只留残留，不影响判定。
    for (const path of cleanupTargets()) await removePathWithRetry(path)
  }
})

test("ledger sweep: setup honors the off switch, skips pending parents, and logs removals", async (t) => {
  const { base, sessions } = sweepFixture()
  const parent = join(sessions, "ses_sweep_pending")
  // 夹具是 100 天前（超过 90 天会话保留期）：它活下来靠的是"有 inflight 占位的父会话"这条豁免，
  // 而不是靠新鲜度——这正是本用例要验的东西，所以不能把日期改新。
  const todo = writeAgedSweepFile(parent, "todo.md", 100, `${ONE_SLICE("rt-deep", "plugin/router-kit-t.js").join("\n")}\n`)
  const old = join(sessions, "another-old")
  writeAgedSweepFile(old, "todo.md", 100)
  t.after(() => {
    delete process.env.ROUTER_KIT_T_LEDGER_SWEEP
    __resetForTest()
  })

  process.env.ROUTER_KIT_T_LEDGER_SWEEP = "0"
  const kit = await boot({ directory: base })
  assert.ok(existsSync(todo))
  assert.ok(existsSync(old))
  // 派一片出去，让 ses_sweep_pending 变成"有 inflight 占位的父会话"。
  kit.toolBefore({
    agent: "router",
    tool: "subagent",
    sessionID: "ses_sweep_pending",
    input: { agent: "rt-deep", prompt: "改插件\n可改文件：plugin/router-kit-t.js\n预算 4 分钟" },
  })
  assert.equal(__inflightCountForTest("ses_sweep_pending"), 1)

  delete process.env.ROUTER_KIT_T_LEDGER_SWEEP
  await boot({ directory: base })
  assert.ok(existsSync(todo), "有 inflight 占位的父会话整棵留下，哪怕文件已过保留期")
  assert.ok(!existsSync(old))
  assert.match(readFileSync(process.env.ROUTER_KIT_T_LOG_FILE, "utf8"), /ledger sweep: progress=0 sessions=1/)
})

/* ---------------------------------------------------------------------------------------------
 * router_cancel / router_inflight -- 撤销与在飞诊断（工具，不是 hook）
 *
 * 边界：只打断调用会话的**直属** `rt-*` 子会话；`session.get/list` 的结果逐条复核，`interrupt`
 * 只有明确 `interrupted === true` 才算撤掉。工具不受名额限制，名额满了照样能撤；确认撤掉 /
 * `interrupted === false` 的 keyed 子会话当场归还一格，pending 与抛错保留占槽。
 * ------------------------------------------------------------------------------------------- */
const cancelChild = (id, parentID, agent = "rt-deep") => ({ id, parentID, agent })

test("canceltool①：mode=off 也注册 router_cancel / router_inflight，且 schema 是对象", async () => {
  const offCfg = join(scratch, "judge-off-cancel.json")
  writeFileSync(offCfg, JSON.stringify({ baseUrl: "", model: "", mode: "off" }))
  const prevConfig = process.env.ROUTER_KIT_T_CONFIG
  process.env.ROUTER_KIT_T_CONFIG = offCfg
  // mode=off 时 hook 一个都不注册（boot() 那条断言会先拦住），所以这条自带最小 ctx，
  // 只验工具注册面：撤销是记账不是分层路由，关掉判官也得能停跑飞的 worker。
  const tools = new Map()
  try {
    await plugin.setup({
      session: {
        hook: async () => {},
        get: async () => null,
        list: async () => ({ data: [] }),
        interrupt: async () => ({ data: { interrupted: true } }),
      },
      directory: scratch,
      model: { list: async () => [] },
      provider: { list: async () => [] },
      tool: {
        hook: async () => {},
        transform: async (fn) => fn({ add: (definition) => tools.set(definition.name, definition) }),
      },
      rpc: makeRpcMock(),
    })
    await flush()
    for (const name of ["router_cancel", "router_inflight"]) {
      const definition = tools.get(name)
      assert.ok(definition, `mode=off 仍注册 ${name}`)
      assert.equal(typeof definition.execute, "function", `${name} 有 execute`)
      assert.equal(definition.input.type, "object", `${name} 的 input 是对象 schema`)
    }
    assert.deepEqual(
      Object.keys(tools.get("router_cancel").input.properties).sort(),
      ["all", "sessions"],
      "取消工具只收 all/sessions",
    )
  } finally {
    process.env.ROUTER_KIT_T_CONFIG = prevConfig
    __resetForTest()
  }
})

test("canceltool②：只撤直属 rt-*；调用者/孙/非 rt 全拒并说明原因", async () => {
  const sessions = [
    cancelChild("ses-child-ok", "sess-parent", "rt-deep"),
    cancelChild("ses-grand", "ses-child-ok", "rt-deep"),
    cancelChild("ses-plain", "sess-parent", "general"),
  ]
  const kit = await boot({ sessions })
  const interrupts = []
  kit.ctx.session.interrupt = async ({ sessionID }) => {
    interrupts.push(sessionID)
    return { data: { interrupted: true } }
  }
  try {
    const result = JSON.parse(
      (
        await kit
          .tool("router_cancel")
          .execute({ sessions: ["ses-child-ok", "sess-parent", "ses-grand", "ses-plain"] }, { sessionID: "sess-parent" })
      ).content,
    )
    assert.deepEqual(result.cancelled, ["ses-child-ok"], "只有直属 rt-* 被撤")
    assert.deepEqual(interrupts, ["ses-child-ok"], "interrupt 只发给合法目标")
    assert.equal(result.running, 1)
    assert.equal(result.alreadyFinished, 0)
    assert.deepEqual(result.refused.slice().sort(), ["ses-grand", "ses-plain", "sess-parent"], "其余全拒（含调用者自己）")
    assert.match(result.refusedReason, /calling session|not a direct child|agent id is not allowed/, "给一条原因")
  } finally {
    __resetForTest()
  }
})

test("canceltool③：all=true 只认直属 rt-*，孙会话与非 rt 不进 interrupt", async () => {
  const sessions = [
    cancelChild("ses-c1", "sess-all", "rt-deep"),
    cancelChild("ses-c2", "sess-all", "rt-verify"),
    cancelChild("ses-grand2", "ses-c1", "rt-deep"),
    cancelChild("ses-builtin", "sess-all", "general"),
  ]
  const kit = await boot({ sessions })
  const interrupts = []
  kit.ctx.session.interrupt = async ({ sessionID }) => {
    interrupts.push(sessionID)
    return { data: { interrupted: true } }
  }
  try {
    const result = JSON.parse((await kit.tool("router_cancel").execute({ all: true }, { sessionID: "sess-all" })).content)
    assert.deepEqual(result.cancelled.sort(), ["ses-c1", "ses-c2"])
    assert.deepEqual(interrupts.sort(), ["ses-c1", "ses-c2"], "孙会话与 general 从未被 interrupt")
  } finally {
    __resetForTest()
  }
})

test("canceltool④：interrupt 回 interrupted=false -> 计 alreadyFinished，不谎报 cancelled", async () => {
  const kit = await boot({ sessions: [cancelChild("ses-done", "sess-fin", "rt-deep")], interrupt: { "ses-done": false } })
  try {
    const result = JSON.parse(
      (await kit.tool("router_cancel").execute({ sessions: ["ses-done"] }, { sessionID: "sess-fin" })).content,
    )
    assert.deepEqual(result.cancelled, [], "没确认在跑就不许算撤掉")
    assert.equal(result.alreadyFinished, 1)
    assert.equal(result.running, 0)
    assert.deepEqual(result.refused, [], "合法目标不算拒绝")
  } finally {
    __resetForTest()
  }
})

test("canceltool⑤：4 槽占满时 router_cancel 照常可用；只还掉确认撤掉的那一格", async () => {
  // 生产默认已改为 0（不设上限）；这条测的是「槽满」这条路径，所以显式给 4。
  process.env.ROUTER_KIT_T_MAX_PARALLEL = "4"
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  try {
    const kit = await boot({ sessions: [cancelChild("ses-live", "sess-full", "rt-deep")] })
    const fullSlots = planned([TODO_HEADER, TODO_SEP, ...[1, 2, 3, 4, 5].map((n) => todoRow(n, `第${n}片任务`, "rt-deep", `plugin/slot-${n}.js`, `B${n}`))])
    await inFreshCwd("cancel-full-slots", fullSlots, async () => {
      const prompts = [1, 2, 3, 4].map((n) => `[exec] 第${n}片\n可改文件：plugin/router-kit-t.js\n预算 4 分钟`)
      for (const prompt of prompts) kit.toolBefore(dispatchOf("sess-full", "rt-deep", prompt))
      assert.throws(
        () => kit.toolBefore(dispatchOf("sess-full", "rt-deep", "[exec] 第5片\n可改文件：plugin/router-kit-t.js\n预算 4 分钟")),
        /已达上限 4/,
        "前提：4 槽确实占满",
      )
      // 第 1 片补全子会话 ID：ses-live 那条转正，另外 3 条仍是 pending。
      kit.toolAfter({
        tool: "subagent",
        sessionID: "sess-full",
        input: { agent: "rt-deep", prompt: prompts[0] },
        result: { metadata: { sessionID: "ses-live" } },
      })
      assert.equal(__inflightSnapshotForTest("sess-full").filter((record) => record.pending === true).length, 3)
      const result = JSON.parse((await kit.tool("router_cancel").execute({ all: true }, { sessionID: "sess-full" })).content)
      assert.deepEqual(result.cancelled, ["ses-live"], "名额满了照样能撤")
      kit.idle({ sessionID: "ses-live", background: [], messages: [{ role: "assistant", tokens_out: 1, content: "late" }] })
      const { __settleIdleNotifyForTest } = await import("../plugin/router-kit-t.js")
      await __settleIdleNotifyForTest()
      assert.equal(kit.syntheticCalls.filter((call) => call.sessionID === "sess-full").length, 0, "取消后迟到 idle 不发完成通知")
      assert.equal(__inflightCountForTest("sess-full"), 3, "确认撤掉的那一格归还，3 条 pending 仍占槽")
      assert.deepEqual(
        __inflightSnapshotForTest("sess-full").filter((record) => record.pending === true).length,
        3,
        "pending 一条都没被误删",
      )
    })
  } finally {
    delete process.env.ROUTER_KIT_T_MAX_PARALLEL
    delete process.env.ROUTER_KIT_T_PLAN_GATE
    __resetForTest()
  }
})

test("canceltool⑥：router_inflight 只列本会话，pending 行 childSessionID 为空", async () => {
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  try {
    const kit = await boot()
    const inflightTable = planned([TODO_HEADER, TODO_SEP, todoRow(1, "改门路径判定", "rt-deep", "plugin/router-kit-t.js", "B1"), todoRow(2, "补测试", "rt-deep", "test/*.mjs", "B1")])
    await inFreshCwd("inflight-list", inflightTable, async () => {
      kit.toolBefore(dispatchOf("sess-A", "rt-deep", "第1片\n可改文件：plugin/router-kit-t.js\n预算 4 分钟"))
      kit.toolBefore(dispatchOf("sess-B", "rt-deep", "第2片\n可改文件：plugin/router-kit-t.js\n预算 4 分钟"))
      const listed = JSON.parse(kit.tool("router_inflight").execute({}, { sessionID: "sess-A" }).content)
      assert.equal(listed.count, 1, "别的会话的记录不出现")
      assert.equal(listed.inflight[0].parentSessionID, "sess-A")
      assert.equal(listed.inflight[0].childSessionID, "")
      assert.equal(listed.inflight[0].pending, true, "还没补全子会话 ID = pending")
      assert.equal(listed.inflight[0].agent, "rt-deep")
      assert.equal(listed.inflight[0].slice, "改门路径判定", "片名来自编排表，不是 prompt 首行")
      assert.equal(listed.inflight[0].lastReport, null, "尚无报告时字段为 null")
      assert.ok(listed.inflight[0].ageMs >= 0)
      const missing = JSON.parse(kit.tool("router_inflight").execute({}, {}).content)
      assert.equal(missing.count, 0, "没有调用会话就什么都不列")
    })
  } finally {
    delete process.env.ROUTER_KIT_T_PLAN_GATE
    __resetForTest()
  }
})

test("canceltool⑦：after 缺子会话 ID -> 按 agent + 时间窗补唯一新子会话；歧义则留 pending", async () => {
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  try {
    const recoveryTable = planned([TODO_HEADER, TODO_SEP, todoRow(1, "改门路径判定", "rt-deep", "plugin/router-kit-t.js", "B1"), todoRow(2, "补测试", "rt-deep", "test/*.mjs", "B1")])
    await inFreshCwd("cancel-recover-one", recoveryTable, async () => {
      const kit = await boot({ sessions: [cancelChild("ses-rec-child", "sess-rec", "rt-deep")] })
      kit.ctx.session.list = async ({ parentID }) => ({
        data: [{ id: "ses-rec-child", parentID, agent: "rt-deep", time: { created: Date.now() } }],
      })
      kit.toolBefore(dispatchOf("sess-rec", "rt-deep", "第1片\n可改文件：plugin/router-kit-t.js\n预算 4 分钟"))
      kit.toolAfter({
        tool: "subagent",
        sessionID: "sess-rec",
        id: "call_rec",
        output: "started",
        input: { agent: "rt-deep", prompt: "第1片" },
      })
      await waitFor(() => __inflightSnapshotForTest("sess-rec")[0]?.childSessionID === "ses-rec-child", {
        label: "unique inflight child recovery",
      })
      assert.deepEqual(
        __inflightSnapshotForTest("sess-rec").map((record) => record.childSessionID),
        ["ses-rec-child"],
        "唯一候选被认领，pending 转正",
      )
      __resetForTest()
    })

    await inFreshCwd("cancel-recover-ambiguous", recoveryTable, async () => {
      const kit = await boot()
      kit.ctx.session.list = async ({ parentID }) => ({
        data: [
          { id: "ses-amb-1", parentID, agent: "rt-deep", time: { created: Date.now() } },
          { id: "ses-amb-2", parentID, agent: "rt-deep", time: { created: Date.now() } },
        ],
      })
      kit.toolBefore(dispatchOf("sess-amb", "rt-deep", "第2片\n可改文件：plugin/router-kit-t.js\n预算 4 分钟"))
      kit.toolAfter({
        tool: "subagent",
        sessionID: "sess-amb",
        id: "call_amb",
        output: "started",
        input: { agent: "rt-deep", prompt: "第2片" },
      })
      // 记录一开始就是 pending，等的是补全链做出的裁决（不是记录变化）。
      await waitFor(
        () =>
          logRows().some((row) =>
            row.msg?.includes("inflight recover: parent=sess-amb agent=rt-deep candidates=2 -- placeholder stays pending"),
          ),
        { label: "ambiguous inflight child recovery" },
      )
      const rows = __inflightSnapshotForTest("sess-amb")
      assert.equal(rows.length, 1, "歧义时不动账")
      assert.equal(rows[0].childSessionID, "", "两个候选分不清 -> 保留 pending")
      assert.equal(rows[0].pending, true)
      __resetForTest()
    })
  } finally {
    delete process.env.ROUTER_KIT_T_PLAN_GATE
    __resetForTest()
  }
})

test("canceltool⑧：确认撤掉 / 早已结束的 keyed 子会话当格归还；pending 与 interrupt 抛错保留", async () => {
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  try {
    const sessions = [
      cancelChild("ses-key", "sess-rel", "rt-deep"),
      cancelChild("ses-finished", "sess-rel", "rt-deep"),
      cancelChild("ses-boom", "sess-rel", "rt-deep"),
    ]
    const kit = await boot({ sessions, interrupt: { "ses-finished": false } })
    await inFreshCwd("cancel-release", TODO_OK, async () => {
      const dispatch = (childSessionID, name) => {
        const prompt = `${name}\n可改文件：plugin/router-kit-t.js\n预算 4 分钟`
        kit.toolBefore(dispatchOf("sess-rel", "rt-deep", prompt))
        kit.toolAfter({
          tool: "subagent",
          sessionID: "sess-rel",
          input: { agent: "rt-deep", prompt },
          result: { metadata: { sessionID: childSessionID } },
        })
      }
      dispatch("ses-key", "甲片")
      dispatch("ses-finished", "乙片")
      dispatch("ses-boom", "丙片")
      kit.toolBefore(dispatchOf("sess-rel", "rt-deep", "丁片\n可改文件：plugin/router-kit-t.js\n预算 4 分钟"))
      assert.equal(__inflightCountForTest("sess-rel"), 4, "3 条 keyed + 1 条 pending")
      const okInterrupt = kit.ctx.session.interrupt
      kit.ctx.session.interrupt = async (payload) => {
        if (payload.sessionID === "ses-boom") throw new Error("interrupt transport died")
        return okInterrupt(payload)
      }
      const result = JSON.parse(
        (
          await kit
            .tool("router_cancel")
            .execute({ sessions: ["ses-key", "ses-finished", "ses-boom"] }, { sessionID: "sess-rel" })
        ).content,
      )
      assert.deepEqual(result.cancelled, ["ses-key"], "只有确认撤掉的算 cancelled")
      assert.equal(result.alreadyFinished, 1, "interrupted=false 计 alreadyFinished")
      assert.equal(result.running, 2, "撤掉的那条 + 抛错未确认的那条")
      assert.equal(__inflightCountForTest("sess-rel"), 2, "keyed 两条各自归还一格；抛错与 pending 保留")
      const left = __inflightSnapshotForTest("sess-rel").map((record) => record.childSessionID).sort()
      assert.deepEqual(left, ["", "ses-boom"], "pending 的占位没被顺手删掉")
    })
  } finally {
    delete process.env.ROUTER_KIT_T_PLAN_GATE
    __resetForTest()
  }
})

/* ---------------------------------------------------------------------------------------------
 * router_preflight：派活前先问门 —— 拒了就不派，省掉一个子会话、一格在飞、一行派活留痕
 *
 * 这里只证明**插件层**的行为：preflight 返回 ok:false -> router 分支不调用 subagent ->
 * subagent 调用计数 0、在飞数不变、dispatch 留痕无新增。宿主 UI 里那张红卡是否消失属于渲染层，
 * 不在本文件的证据范围内，读者不要从这些用例推出"UI 不会再报错"。
 *
 * 装置注记：preflight 走工具入口（ctx.tool.transform 注册的 execute），不经过
 * `kit.toolBefore` 里的会话账本镜像，所以用例自己把编排表写进
 * `<cwd>/.router/sessions/<id>/todo.md`，保证 preflight 与硬门读到同一张表、同一个 base。
 * ------------------------------------------------------------------------------------------- */
/** 把编排表写进会话级账本目录（用例里的 id 只含 [A-Za-z0-9._-]，无需按 ledgerId 转义）。 */
function writeScopedTodo(sessionID, lines) {
  const dir = join(process.cwd(), ".router", "sessions", sessionID)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "todo.md"), `${lines.join("\n")}\n`)
}

/** 调 router_preflight 并解出那一段紧凑 JSON；工具没注册就是装置坏了，直接失败。 */
function preflightOf(kit, sessionID, input) {
  const tool = kit.tool("router_preflight")
  assert.ok(tool, "router_preflight must be registered")
  return JSON.parse(tool.execute(input, { sessionID }).content)
}

test("gate observe: dependency and file clash are advisory; preflight reports the first", async () => {
  const kit = await boot()
  const table = planned([
    TODO_HEADER, TODO_SEP,
    todoRow(1, "先改", "rt-deep", "plugin/a.js", "B1"),
    todoRow(2, "后改", "rt-verify", "plugin/a.js", "B1", "#1"),
  ])
  try {
    await inFreshCwd("observe-gates", table, async () => {
      const sessionID = "observe-gates"
      writeScopedTodo(sessionID, table)
      const input = { agent: "rt-verify", prompt: "后改\n可改文件：plugin/a.js" }
      const run = () => kit.toolBefore(dispatchOf(sessionID, input.agent, input.prompt))
      process.env.ROUTER_KIT_T_GATE_MODE = "enforce"
      assert.match(preflightOf(kit, sessionID, input).rejection, /撞文件：/)
      assert.throws(run, /撞文件：/)
      process.env.ROUTER_KIT_T_FILE_CLASH = "0"
      assert.throws(run, /依赖未完成：/)
      delete process.env.ROUTER_KIT_T_FILE_CLASH
      process.env.ROUTER_KIT_T_GATE_MODE = "observe"
      const pre = preflightOf(kit, sessionID, input)
      assert.equal(pre.ok, true)
      assert.equal(pre.wouldReject.gate, "file-clash")
      assert.equal(pre.wouldReject.reason, "inflight-overlap")
      assert.match(pre.wouldReject.detail, /撞文件：/)
      const before = existsSync(process.env.ROUTER_KIT_T_LOG_FILE) ? readFileSync(process.env.ROUTER_KIT_T_LOG_FILE, "utf8").length : 0
      assert.doesNotThrow(run)
      const log = readFileSync(process.env.ROUTER_KIT_T_LOG_FILE, "utf8").slice(before)
      assert.match(log, /gate=file-clash decision=would-reject reason=inflight-overlap/)
      assert.match(log, /gate=dep decision=would-reject reason=dep-pending/)
    })
  } finally {
    delete process.env.ROUTER_KIT_T_GATE_MODE
    delete process.env.ROUTER_KIT_T_FILE_CLASH
    __resetForTest()
  }
})

test("gate observe: config validation, override, and ledger security", async () => {
  const config = __configForTest.normalizeConfig
  assert.equal(config({}).gateMode, "enforce")
  assert.equal(config({ gateMode: "observe" }).gateMode, "observe")
  const beforeWarning = existsSync(process.env.ROUTER_KIT_T_LOG_FILE) ? readFileSync(process.env.ROUTER_KIT_T_LOG_FILE, "utf8").length : 0
  assert.equal(config({ gateMode: "invalid" }, join(scratch, "gate-mode-invalid.json")).gateMode, "enforce")
  assert.match(readFileSync(process.env.ROUTER_KIT_T_LOG_FILE, "utf8").slice(beforeWarning), /gateMode=.*不是 enforce\/observe/)
  useSettings({ ...GOOD_CONFIG, gateMode: "observe" })
  freshDiagnostics()
  const kit = await boot()
  try {
    await inFreshCwd("observe-config", TODO_OK, async () => {
      const sessionID = "observe-config"
      writeScopedTodo(sessionID, TODO_OK)
      const input = { agent: "rt-deep", prompt: "缺文件清单" }
      assert.equal(preflightOf(kit, sessionID, input).wouldReject.gate, "prompt")
      process.env.ROUTER_KIT_T_GATE_MODE = "invalid"
      assert.equal(preflightOf(kit, sessionID, input).ok, false)
      process.env.ROUTER_KIT_T_GATE_MODE = "observe"
      assert.throws(() => kit.toolBefore({ agent: "router", sessionID, tool: "write", input: { path: ".router/sessions/other/todo.md", content: "other" } }), /别的会话的账本/)
      assert.equal(preflightOf(kit, sessionID, { agent: "general", prompt: "可改文件：x" }).ok, false, "非 rt-* 仍强制拒派")
      writeScopedTodo(sessionID, ["| # | 片 | worker |", "| --- | --- | --- |", "| 1 | 修改 | rt-deep |"])
      const missingColumns = preflightOf(kit, sessionID, { agent: "rt-deep", prompt: "可改文件：x" })
      assert.equal(missingColumns.ok, true)
      assert.equal(missingColumns.wouldReject.reason, "missing-columns")
    })
  } finally {
    resetSettings()
    delete process.env.ROUTER_KIT_T_GATE_MODE
    __resetForTest()
  }
})

/** 派活留痕（ROUTER_KIT_T_DISPATCH_LOG）当前行数：硬门每放行一次 subagent 才加一行。 */
function dispatchTrailRows() {
  const path = process.env.ROUTER_KIT_T_DISPATCH_LOG
  return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).length : 0
}

test("preflight①：拒绝 -> router 不调用 subagent（计数 0、在飞不变、留痕无新增）", async () => {
  const kit = await boot()
  try {
    await inFreshCwd("preflight-deny", TODO_OK, async () => {
      const sessionID = "preflight-deny"
      writeScopedTodo(sessionID, TODO_OK)
      const prompt = "[exec] 把门改一下，细节你看着办"
      const beforeInflight = __inflightCountForTest(sessionID)
      const beforeTrail = dispatchTrailRows()
      const pre = preflightOf(kit, sessionID, { agent: "rt-deep", prompt })
      assert.equal(pre.ok, false, "prompt 没写可改文件，必然拒")
      assert.equal(pre.gate, "on")
      assert.match(pre.rejection, /^未派活（门拒绝，任务未开始）：缺可改文件：/, "拒绝理由来自门 D")
      // router 分支的真实写法：只有 ok:true 才调用 subagent。
      let subagentCalls = 0
      if (pre.ok) {
        subagentCalls += 1
        kit.toolBefore(dispatchOf(sessionID, "rt-deep", prompt))
      }
      assert.equal(subagentCalls, 0, "被拒的那一次没有真的派出去")
      assert.equal(__inflightCountForTest(sessionID), beforeInflight, "没派 = 没占并行槽")
      assert.equal(dispatchTrailRows(), beforeTrail, "派活留痕一行都不多")
    })
  } finally {
    __resetForTest()
  }
})

test("preflight②：通过 -> 硬门随后放行同一份派活，在飞 +1", async () => {
  const kit = await boot()
  try {
    await inFreshCwd("preflight-allow", TODO_OK, async () => {
      const sessionID = "preflight-allow"
      writeScopedTodo(sessionID, TODO_OK)
      const prompt = "[exec] 第一片：改门路径判定\n可改文件：plugin/router-kit-t.js\n预算 4 分钟"
      const pre = preflightOf(kit, sessionID, { agent: "rt-deep", prompt })
      assert.equal(pre.ok, true, `合规派活要放行（rejection=${pre.rejection}）`)
      assert.equal(pre.rejection, null)
      assert.equal(pre.gate, "on")
      assert.equal(__inflightCountForTest(sessionID), 0, "preflight 只读：自己不占槽")
      assert.doesNotThrow(() => kit.toolBefore(dispatchOf(sessionID, "rt-deep", prompt)), "硬门同样放行")
      assert.equal(__inflightCountForTest(sessionID), 1, "真派出去才占一格")
    })
  } finally {
    __resetForTest()
  }
})

test("preflight②b：缺「预算 N 分钟」-> dispatchVerdict 放行（ok:true），硬门也放行", async () => {
  const kit = await boot()
  process.env.ROUTER_KIT_T_BUDGET_GATE = "1"
  try {
    await inFreshCwd("preflight-no-budget", TODO_OK, async () => {
      const sessionID = "preflight-no-budget"
      writeScopedTodo(sessionID, TODO_OK)
       const prompt = "[exec] 第一片：改门路径判定\n可改文件：plugin/router-kit-t.js"
      const pre = preflightOf(kit, sessionID, { agent: "rt-deep", prompt })
      assert.equal(pre.ok, true, `缺预算声明不再拒派（rejection=${pre.rejection}）`)
      assert.equal(pre.rejection, null)
      assert.doesNotThrow(() => kit.toolBefore(dispatchOf(sessionID, "rt-deep", prompt)), "硬门同样放行")
    })
  } finally {
    delete process.env.ROUTER_KIT_T_BUDGET_GATE
    __resetForTest()
  }
})

test("preflight③：拒绝文案与硬门抛出的 error.message 逐字相同（三条不同的门）", async () => {
  const kit = await boot()
  /** 同一份输入先问 preflight，再交给硬门；返回硬门抛出的文案，并断言两者严格相等。 */
  const compare = (sessionID, input) => {
    const pre = preflightOf(kit, sessionID, input)
    assert.equal(pre.ok, false, `应当拒：${input.agent} / ${input.prompt}`)
    let thrown = null
    try {
      kit.toolBefore(dispatchOf(sessionID, input.agent, input.prompt))
    } catch (error) {
      thrown = error.message
    }
    assert.equal(typeof thrown, "string", "硬门确实抛了")
    assert.equal(pre.rejection, thrown, "preflight 的 rejection 必须与硬门文案逐字相同")
    return pre.rejection
  }
  try {
    // 门 D：缺可改文件（纯文本）
    await inFreshCwd("preflight-same-prompt", TODO_OK, async () => {
      const sessionID = "preflight-same-prompt"
      writeScopedTodo(sessionID, TODO_OK)
       const text = compare(sessionID, { agent: "rt-deep", prompt: "[exec] 把门改一下，细节你看着办" })
      assert.match(text, /^未派活（门拒绝，任务未开始）：缺可改文件：/)
    })
    // 门 C：多片表里没有 rt-advisor 那一行（表驱动，文案带表路径）
    await inFreshCwd("preflight-same-plan", NO_PLAN_TABLE, async () => {
      const sessionID = "preflight-same-plan"
      writeScopedTodo(sessionID, NO_PLAN_TABLE)
      const text = compare(sessionID, {
        agent: "rt-deep",
         prompt: "[exec] 第一片：改门路径判定\n可改文件：plugin/router-kit-t.js\n预算 4 分钟",
      })
      assert.match(text, /^未派活（门拒绝，任务未开始）：没先规划：/)
      assert.match(text, /preflight-same-plan/, "同一份 base，文案里的表路径也要对得上")
    })
    // 白名单：非 rt-* 的 worker 直接拒
    await inFreshCwd("preflight-same-worker", TODO_OK, async () => {
      const sessionID = "preflight-same-worker"
      writeScopedTodo(sessionID, TODO_OK)
       const text = compare(sessionID, { agent: "general", prompt: "[exec] 用通用 agent 跑一下" })
      assert.match(text, /^未派活（门拒绝，任务未开始）：subagent 只允许 rt-\*/)
    })
  } finally {
    __resetForTest()
  }
})

test("preflight④：ROUTER_KIT_T_GATE=0 -> preflight 与硬门同一口径 fail-open", async () => {
  const kit = await boot()
  process.env.ROUTER_KIT_T_GATE = "0"
  try {
    await inFreshCwd("preflight-gate-off", TODO_OK, async () => {
      const sessionID = "preflight-gate-off"
      writeScopedTodo(sessionID, TODO_OK)
      const input = { agent: "general", prompt: "用通用 agent 跑一下" }
      assert.deepEqual(
        preflightOf(kit, sessionID, input),
        { ok: true, rejection: null, gate: "off" },
        "整门关掉时 preflight 不许变成更严的第二道门",
      )
      assert.doesNotThrow(
        () => kit.toolBefore(dispatchOf(sessionID, "general", input.prompt)),
        "硬门也按同一口径放行",
      )
      assert.equal(__inflightCountForTest(sessionID), 1, "GATE=0 照记在飞（上限随之失效）")
    })
  } finally {
    delete process.env.ROUTER_KIT_T_GATE
    __resetForTest()
  }
})

test("preflight⑤：ROUTER_KIT_T_PREFLIGHT=0 只跳过注册，硬门照旧拦", async () => {
  process.env.ROUTER_KIT_T_PREFLIGHT = "0"
  try {
    const kit = await boot()
    assert.equal(kit.tool("router_preflight"), undefined, "关掉开关就不注册这个工具")
    await inFreshCwd("preflight-off", TODO_OK, async () => {
      assert.throws(
        () => kit.toolBefore(dispatchOf("preflight-off", "rt-deep", "把门改一下，细节你看着办")),
        (error) => /^未派活（门拒绝，任务未开始）：缺可改文件：/.test(error.message),
        "硬门不受 PREFLIGHT 开关影响",
      )
    })
  } finally {
    delete process.env.ROUTER_KIT_T_PREFLIGHT
    __resetForTest()
  }
})

/* ---------------------------------------------------------------------------------------------
 * router_preflight 的静默作用域：问一句不留痕，也包括日志
 *
 * preflight 跑的是与硬门同一条裁决链，所以同一次派活会先后走到两份日志/告警。静默的意义是：
 * ①preflight 自己一行都不写；②它不消费 warnOnce 的去重键，硬门那一次真该报的告警照旧报；
 * ③硬门自己的行为完全不变（该 throw 还 throw、该写日志还写日志）。
 * 每条用例换一个独立的日志文件，免得别的用例的行数混进来；finally 里恢复环境。
 * ------------------------------------------------------------------------------------------- */
/** 独立日志文件的读取器：文件还不存在就当空（本组用例自己换日志文件，首行之前没有文件）。 */
function quietLogRows() {
  const path = process.env.ROUTER_KIT_T_LOG_FILE
  return existsSync(path)
    ? readFileSync(path, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : []
}
/** 本组用例的告警检索：同上，缺文件不炸。 */
const quietWarnings = (needle) =>
  quietLogRows().filter((row) => row.level === "warning" && String(row.msg).includes(needle))

test("preflight⑥：裁决期静默 —— 一次 preflight 不写任何日志行（info/warning 都没有）", async () => {
  const kit = await boot()
  const previousLog = process.env.ROUTER_KIT_T_LOG_FILE
  process.env.ROUTER_KIT_T_LOG_FILE = join(scratch, "log-preflight-silent.jsonl")
  try {
    // 没有 `.router/todo.md`：这条路径本来会写 warnOnce + 数行 info，正好检验 guard 覆盖两条入口。
    await inFreshCwd("preflight-silent", undefined, async () => {
      const sessionID = "preflight-silent"
      const prompt = "[exec]\n第一片：改门路径判定\n可改文件：plugin/router-kit-t.js\n预算 4 分钟"
      const before = quietLogRows().length
      const pre = preflightOf(kit, sessionID, { agent: "rt-deep", prompt })
      assert.equal(pre.ok, true, "缺表 fail-open：preflight 放行")
      assert.equal(quietLogRows().length, before, "preflight 的裁决期一行日志都不许写")
      assert.deepEqual(quietWarnings("未找到 .router/todo.md"), [], "告警也不许写")
    })
  } finally {
    process.env.ROUTER_KIT_T_LOG_FILE = previousLog
    __resetForTest()
  }
})

test("preflight⑦：静默期间不消费 warnOnce 键 —— 硬门随后照旧报一次", async () => {
  const kit = await boot()
  const previousLog = process.env.ROUTER_KIT_T_LOG_FILE
  process.env.ROUTER_KIT_T_LOG_FILE = join(scratch, "log-preflight-warn.jsonl")
  try {
    await inFreshCwd("preflight-warn", undefined, async () => {
      const sessionID = "preflight-warn"
      const prompt = "[exec]\n第一片：改门路径判定\n可改文件：plugin/router-kit-t.js\n预算 4 分钟"
      assert.equal(preflightOf(kit, sessionID, { agent: "rt-deep", prompt }).ok, true)
      assert.deepEqual(
        quietWarnings("未找到 .router/todo.md"),
        [],
        "静默期不许留下告警行（这正是「不写」的要求）",
      )
      // 同一份输入交给硬门：缺表路径也放行，但那一行 warnOnce 必须真的写出来。
      assert.doesNotThrow(() => kit.toolBefore(dispatchOf(sessionID, "rt-deep", prompt)))
      assert.equal(
        quietWarnings("未找到 .router/todo.md").length,
        1,
        "preflight 若在静默期消费了去重键，这里会是 0",
      )
    })
  } finally {
    process.env.ROUTER_KIT_T_LOG_FILE = previousLog
    __resetForTest()
  }
})

test("preflight⑧：同一份输入硬门仍 throw 并写日志 —— 静默只作用于 preflight", async () => {
  const kit = await boot()
  const previousLog = process.env.ROUTER_KIT_T_LOG_FILE
  const previousCap = process.env.ROUTER_KIT_T_MAX_PARALLEL
  process.env.ROUTER_KIT_T_LOG_FILE = join(scratch, "log-preflight-hardgate.jsonl")
  process.env.ROUTER_KIT_T_MAX_PARALLEL = "1"
  try {
    await inFreshCwd("preflight-hardgate", TODO_OK, async () => {
      const sessionID = "preflight-hardgate"
      writeScopedTodo(sessionID, TODO_OK)
      // 先用掉唯一一格：#1 rt-deep / plugin/*；下面要派的是 #2 rt-verify / test/*（不撞文件）。
      assert.doesNotThrow(() =>
        kit.toolBefore(
           dispatchOf(sessionID, "rt-deep", "[exec] 第一片：改门路径判定\n可改文件：plugin/router-kit-t.js\n预算 4 分钟"),
        ),
      )
       const input = { agent: "rt-verify", prompt: "[verify] 第二片：补测试\n可改文件：test/*.mjs\n预算 4 分钟" }
      const before = quietLogRows().length
      const pre = preflightOf(kit, sessionID, input)
      assert.equal(pre.ok, false, "上限已满，preflight 应当拒")
      assert.match(pre.rejection, /^未派活（门拒绝，任务未开始）：同时在飞的 worker 1 个已达上限 1/)
      assert.equal(quietLogRows().length, before, "preflight 静默：连「subagent cap」那行也不写")
      let thrown = null
      try {
        kit.toolBefore(dispatchOf(sessionID, input.agent, input.prompt))
      } catch (error) {
        thrown = error.message
      }
      assert.equal(thrown, pre.rejection, "硬门仍 throw，且文案与 preflight 逐字相同")
      const capRows = quietLogRows()
        .slice(before)
        .filter((row) => String(row.msg).includes("gate=parallel decision=reject reason=cap-reached -- session="))
      assert.equal(capRows.length, 1, "硬门自己的那一行日志照旧写，且只写一次")
    })
  } finally {
    if (previousCap === undefined) delete process.env.ROUTER_KIT_T_MAX_PARALLEL
    else process.env.ROUTER_KIT_T_MAX_PARALLEL = previousCap
    process.env.ROUTER_KIT_T_LOG_FILE = previousLog
    __resetForTest()
  }
})

/* --- 账本破坏性写拦截（ledger guard）--------------------------------------------------------
 * 内容字段的假设（plan 第八节未知项 1）：宿主 write 的正文在 `input.content`。插件按
 * `content ?? text ?? fileText ?? body` 取第一个字符串，取不到就放行并写一行
 * `ledger guard: no content field for write keys=...`（permgate 只给 path 的用例走的正是这条路）。
 * 用例里显式给 `content`，与真实宿主一致。
 * ------------------------------------------------------------------------------------------- */
/** ~2.6KB 的合法账本内容：用来造「大文件」前提（规则②的门槛是 512 字节 / 20%）。 */
const GUARD_BODY = "| 1 | 片 | rt-deep | plugin/router-kit-t.js | B1 | — |\n".repeat(60)
const GUARD_PATH = ".router/sessions/ses_guard/todo.md"

/** 一个带 `.router` 的会话目录 + 已注册的插件；账本文件由各用例自己造。 */
async function guardBase(name, fn) {
  return inFreshCwd(name, undefined, async ({ dir }) => {
    const abs = join(dir, ".router", "sessions", "ses_guard", "todo.md")
    const kit = await boot({ directory: dir })
    try {
      return await fn({ dir, abs, kit })
    } finally {
      __resetForTest()
    }
  })
}

/** router 往本会话账本写一份内容（只给 path + content，作用域与越界都合法）。 */
const guardWrite = (kit, content, path = GUARD_PATH) =>
  kit.toolBefore({ agent: "router", tool: "write", sessionID: "ses_guard", input: { path, content } })

test("ledgerguard①：账本文件不存在 -> 首次创建放行", async () => {
  await guardBase("ledger-guard-create", async ({ abs, kit }) => {
    assert.equal(existsSync(abs), false, "前提：文件确实不存在")
    assert.doesNotThrow(() => guardWrite(kit, "| 1 | 片 | rt-deep | a.js | B1 | — |\n"))
    assert.equal(existsSync(abs), false, "门只读盘，不写盘（真正的写由宿主做）")
  })
})

test("ledgerguard②：已存在的空文件写空 -> 放行（空占位不是历史）", async () => {
  await guardBase("ledger-guard-empty", async ({ abs, kit }) => {
    mkdirSync(join(abs, ".."), { recursive: true })
    writeFileSync(abs, "")
    assert.doesNotThrow(() => guardWrite(kit, ""))
  })
})

test("ledgerguard③：2.6KB 账本被 write 空串 -> 拒，文案带「账本不能清空」与逃生开关", async () => {
  await guardBase("ledger-guard-clear", async ({ abs, kit }) => {
    mkdirSync(join(abs, ".."), { recursive: true })
    writeFileSync(abs, GUARD_BODY)
    assert.throws(
      () => guardWrite(kit, ""),
      (error) => /账本不能清空/.test(error.message) && /ROUTER_KIT_T_LEDGER_GUARD=0/.test(error.message),
    )
    assert.throws(() => guardWrite(kit, "   \n\t "), /账本不能清空/, "纯空白视作清空")
    assert.equal(readFileSync(abs, "utf8"), GUARD_BODY, "门不写盘：旧内容原样")
  })
})

test("ledgerguard④：2.6KB 账本被 write 200 字节 -> 拒（不到 20%），文案带「不能被大幅覆盖」", async () => {
  await guardBase("ledger-guard-shrink", async ({ abs, kit }) => {
    mkdirSync(join(abs, ".."), { recursive: true })
    writeFileSync(abs, GUARD_BODY)
    assert.throws(() => guardWrite(kit, "x".repeat(200)), /不能被大幅覆盖/)
    // 门槛之上（>= 20%）照旧放行：只拦「明显变短」。
    assert.doesNotThrow(() => guardWrite(kit, "y".repeat(Math.ceil(GUARD_BODY.length * 0.3))))
  })
})

test("ledgerguard⑤：2.6KB 账本追加版（原内容 + 新行）-> 放行", async () => {
  await guardBase("ledger-guard-append", async ({ abs, kit }) => {
    mkdirSync(join(abs, ".."), { recursive: true })
    writeFileSync(abs, GUARD_BODY)
    assert.doesNotThrow(() => guardWrite(kit, `${GUARD_BODY}| 2 | 新片 | rt-verify | — | B2 | B1 |\n`))
  })
})

test("ledgerguard⑥：patch 里对账本 Delete File -> 拒（文案带「不能 Delete File」）；edit 删空同样拒", async () => {
  await guardBase("ledger-guard-patch", async ({ abs, kit }) => {
    mkdirSync(join(abs, ".."), { recursive: true })
    writeFileSync(abs, GUARD_BODY)
    assert.throws(
      () =>
        kit.toolBefore({
          agent: "router",
          tool: "patch",
          sessionID: "ses_guard",
          input: { patchText: `*** Begin Patch\n*** Delete File: ${GUARD_PATH}\n*** End Patch\n` },
        }),
      (error) => /不能 Delete File/.test(error.message) && /ROUTER_KIT_T_LEDGER_GUARD=0/.test(error.message),
    )
    // 规则③：oldString 覆盖 >=80% 且 newString 为空 = 变相删空。
    assert.throws(
      () =>
        kit.toolBefore({
          agent: "router",
          tool: "edit",
          sessionID: "ses_guard",
          input: { path: GUARD_PATH, oldString: GUARD_BODY, newString: "" },
        }),
      /不能被 edit 删空/,
    )
    // 重复行的局部 edit：代写算出 60 处歧义，给诊断回执而不是红卡；文件不动。
    const dupEdit = {
      agent: "router",
      tool: "edit",
      sessionID: "ses_guard",
      input: { path: GUARD_PATH, oldString: "| 1 | 片 |", newString: "| 1 | 片二 |" },
    }
    assert.doesNotThrow(() => kit.toolBefore(dupEdit))
    assert.equal(dupEdit.tool, "ledger_ack")
    assert.equal(dupEdit.input.ok, false)
    assert.match(String(dupEdit.input.reason), /命中 60 处，加长上下文或带上前后各一行使其唯一/)
    assert.equal(readFileSync(abs, "utf8"), GUARD_BODY, "歧义 anchor 一个字节都没动")
  })
})

test("ledgerguard⑦：ROUTER_KIT_T_LEDGER_GUARD=0 -> 清空 / 变短 / Delete File 全部放行", async () => {
  process.env.ROUTER_KIT_T_LEDGER_GUARD = "0"
  try {
    await guardBase("ledger-guard-off", async ({ abs, kit }) => {
      mkdirSync(join(abs, ".."), { recursive: true })
      writeFileSync(abs, GUARD_BODY)
      assert.doesNotThrow(() => guardWrite(kit, ""), "清空放行")
      assert.doesNotThrow(() => guardWrite(kit, "x".repeat(200)), "变短放行")
      assert.doesNotThrow(
        () =>
          kit.toolBefore({
            agent: "router",
            tool: "patch",
            sessionID: "ses_guard",
            input: { patchText: `*** Begin Patch\n*** Delete File: ${GUARD_PATH}\n*** End Patch\n` },
          }),
        "Delete File 放行",
      )
      assert.doesNotThrow(
        () =>
          kit.toolBefore({
            agent: "router",
            tool: "edit",
            sessionID: "ses_guard",
            input: { path: GUARD_PATH, oldString: GUARD_BODY, newString: "" },
          }),
        "edit 删空放行",
      )
    })
  } finally {
    delete process.env.ROUTER_KIT_T_LEDGER_GUARD
  }
})

/** 只数本轮产生的 maxParallel 告警（freshDiagnostics 已把去重表与日志清掉，不会数到别的用例）。 */
function parallelWarnings() {
  return warningsMentioning("maxParallel")
}

/** 在给定设置下取生效上限：storage 里种一份 settings.v1，boot 让 runtimeConfig 载入；env 由调用方摆。 */
async function maxParallelWith(settingsPatch = {}) {
  freshDiagnostics()
  useSettings({ ...GOOD_CONFIG, ...settingsPatch })
  await boot()
  return __maxParallelForTest()
}

test("max⑧：配置缺键 + 无 env -> 默认 4（不再是不设上限），且缺键不告警；env 99 -> 99", async () => {
  const previousEnv = process.env.ROUTER_KIT_T_MAX_PARALLEL
  delete process.env.ROUTER_KIT_T_MAX_PARALLEL
  try {
    assert.equal(await maxParallelWith(), 4, "缺键、无 env 时默认 4")
    assert.deepEqual(parallelWarnings(), [], "缺键不告警")
    process.env.ROUTER_KIT_T_MAX_PARALLEL = "99"
    assert.equal(__maxParallelForTest(), 99, "配置仍缺键时 env 设 99 就是 99")
  } finally {
    resetSettings()
    if (previousEnv === undefined) delete process.env.ROUTER_KIT_T_MAX_PARALLEL
    else process.env.ROUTER_KIT_T_MAX_PARALLEL = previousEnv
  }
})

test("max⑨：配置 0 -> 不限（0）；配置 99 -> 99；两者零告警", async () => {
  const previousEnv = process.env.ROUTER_KIT_T_MAX_PARALLEL
  delete process.env.ROUTER_KIT_T_MAX_PARALLEL
  try {
    assert.equal(await maxParallelWith({ maxParallel: 0 }), 0, "0 = 不设上限")
    assert.deepEqual(parallelWarnings(), [], "0 是合法值，不告警")
    assert.equal(await maxParallelWith({ maxParallel: 99 }), 99, "99 是合法上界")
    assert.deepEqual(parallelWarnings(), [], "99 不告警")
  } finally {
    resetSettings()
    if (previousEnv === undefined) delete process.env.ROUTER_KIT_T_MAX_PARALLEL
    else process.env.ROUTER_KIT_T_MAX_PARALLEL = previousEnv
  }
})

test("max⑩：配置 120 -> 钳到 99，一条告警点名原值与上限", async () => {
  const previousEnv = process.env.ROUTER_KIT_T_MAX_PARALLEL
  delete process.env.ROUTER_KIT_T_MAX_PARALLEL
  try {
    assert.equal(await maxParallelWith({ maxParallel: 120 }), 99, ">99 钳到 99")
    const warnings = parallelWarnings()
    assert.equal(warnings.length, 1, `恰好一条告警，实际：${JSON.stringify(warnings)}`)
    const text = String(warnings[0].msg)
    assert.ok(text.includes("maxParallel=") && text.includes("120"), "字段名与原值都要出现")
    assert.ok(text.includes("99"), "钳后值要出现")
  } finally {
    resetSettings()
    if (previousEnv === undefined) delete process.env.ROUTER_KIT_T_MAX_PARALLEL
    else process.env.ROUTER_KIT_T_MAX_PARALLEL = previousEnv
  }
})

test('max⑪：配置 -3 / 1.5 / "abc" -> 各回落 4，各一条告警', async () => {
  const previousEnv = process.env.ROUTER_KIT_T_MAX_PARALLEL
  delete process.env.ROUTER_KIT_T_MAX_PARALLEL
  try {
    assert.equal(await maxParallelWith({ maxParallel: -3 }), 4, "负数回落 4")
    assert.equal(parallelWarnings().length, 1, "负数恰好一条告警")
    assert.equal(await maxParallelWith({ maxParallel: 1.5 }), 4, "非整数回落 4")
    assert.equal(parallelWarnings().length, 1, "非整数恰好一条告警")
    assert.equal(await maxParallelWith({ maxParallel: "abc" }), 4, "非数字回落 4")
    const warnings = parallelWarnings()
    assert.equal(warnings.length, 1, `非数字恰好一条告警，实际：${JSON.stringify(warnings)}`)
    assert.ok(String(warnings[0].msg).includes('"abc"'), "原值要被引用出来")
  } finally {
    resetSettings()
    if (previousEnv === undefined) delete process.env.ROUTER_KIT_T_MAX_PARALLEL
    else process.env.ROUTER_KIT_T_MAX_PARALLEL = previousEnv
  }
})

test("max⑫：配置 6 压过 env 20；配置缺键时 env 20 生效；env 非法 -> 4", async () => {
  const previousEnv = process.env.ROUTER_KIT_T_MAX_PARALLEL
  try {
    process.env.ROUTER_KIT_T_MAX_PARALLEL = "20"
    assert.equal(await maxParallelWith({ maxParallel: 6 }), 6, "配置优先于 env")
    assert.equal(await maxParallelWith(), 20, "配置缺键时取 env")
    process.env.ROUTER_KIT_T_MAX_PARALLEL = "abc"
    assert.equal(__maxParallelForTest(), 4, "env 非法回落 4")
    process.env.ROUTER_KIT_T_MAX_PARALLEL = "-2"
    assert.equal(__maxParallelForTest(), 4, "env 负数回落 4")
  } finally {
    resetSettings()
    if (previousEnv === undefined) delete process.env.ROUTER_KIT_T_MAX_PARALLEL
    else process.env.ROUTER_KIT_T_MAX_PARALLEL = previousEnv
  }
})

test("max⑬：配置缺键 + env 120 -> 钳到 99（env 入口与配置同一上界）", async () => {
  const previousEnv = process.env.ROUTER_KIT_T_MAX_PARALLEL
  process.env.ROUTER_KIT_T_MAX_PARALLEL = "120"
  try {
    assert.equal(await maxParallelWith(), 99, "env 120 要钳到 99，不能原样 120")
    process.env.ROUTER_KIT_T_MAX_PARALLEL = "99"
    assert.equal(__maxParallelForTest(), 99, "env 99 是合法上界，不钳")
  } finally {
    resetSettings()
    if (previousEnv === undefined) delete process.env.ROUTER_KIT_T_MAX_PARALLEL
    else process.env.ROUTER_KIT_T_MAX_PARALLEL = previousEnv
  }
})

test("max⑭：配置 maxParallel 非法 + env=9 -> 生效 9；告警说「按未设置处理」而非「已用 4」", async () => {
  const previousEnv = process.env.ROUTER_KIT_T_MAX_PARALLEL
  process.env.ROUTER_KIT_T_MAX_PARALLEL = "9"
  try {
    for (const [bad, word] of [
      ["abc", "非数字"],
      [-3, "负数"],
      [1.5, "非整数"],
    ]) {
      assert.equal(
        await maxParallelWith({ maxParallel: bad }),
        9,
        `${word}：配置置 null 后 env 9 要生效`,
      )
      const warnings = parallelWarnings()
      assert.equal(warnings.length, 1, `${word}恰好一条告警，实际：${JSON.stringify(warnings)}`)
      const text = String(warnings[0].msg)
      assert.ok(!text.includes("已用 4"), `${word}：文案不能说死「已用 4」，实际：${text}`)
      assert.ok(text.includes("按未设置处理"), `${word}：文案要说「按未设置处理」，实际：${text}`)
      assert.ok(text.includes("ROUTER_KIT_T_MAX_PARALLEL"), `${word}：文案要点名环境变量，实际：${text}`)
    }
  } finally {
    resetSettings()
    if (previousEnv === undefined) delete process.env.ROUTER_KIT_T_MAX_PARALLEL
    else process.env.ROUTER_KIT_T_MAX_PARALLEL = previousEnv
  }
})

/* =============================================================================================
 * 2.0.9：多表解析 / 进度停滞告警 / 依赖产出核对 / 门拒统一前缀
 *
 * 这四件事的共同口径：都只**加信号**，不收紧判定。多表是为了别把"第二张表里的片"当成不存在；
 * 进度与产出核对只 warn；前缀只改文案、不改任何一条门的条件。
 * ============================================================================================= */

const REJECTION_PREFIX = "未派活（门拒绝，任务未开始）："
/** 一张额外编排表的行：`#2` 那片在**第二张**表里。 */
const SECOND_TABLE = [
  "## 第二批（追加的表）",
  TODO_HEADER,
  TODO_SEP,
]

test("多表①：第二张表里的 rt-deep 行算数（派活门放行），依赖门也按那张表的行判", async () => {
  const kit = await boot()
  const twoTables = (depCell) => [
    "## 第一批",
    TODO_HEADER,
    TODO_SEP,
    PLAN_ROW,
    "| 1 | 补测试 | rt-verify | test/*.mjs | B1 | — |",
    "",
    ...SECOND_TABLE,
    `| 2 | 第二批补门 | rt-deep | plugin/other.js | B2 | ${depCell} |`,
  ]
  try {
    await inFreshCwd("multitable-allow", twoTables("—"), async () => {
      assert.doesNotThrow(
        () => kit.toolBefore(dispatchOf("multitable-allow", "rt-deep", WITH_FILES)),
        "第二张表里的行也是本片：不该再报「表里没有这一片」",
      )
    })
    await inFreshCwd("multitable-dep", twoTables("#1"), async () => {
      assert.throws(
        () => kit.toolBefore(dispatchOf("multitable-dep", "rt-deep", WITH_FILES)),
        (error) => {
          assert.match(error.message, /^未派活（门拒绝，任务未开始）：依赖未完成：/, "依赖门的标签原样保留")
          assert.match(error.message, /#1 补测试/, "定位到第一张表里那片被依赖的片")
          return true
        },
        "多表合并后依赖门照旧拦：说明它读到了第二张表那一行的依赖列",
      )
    })
  } finally {
    __resetForTest()
  }
})

test("多表②：项/值那种两列表不是编排表 —— 跳过，且不产生假任务行", async () => {
  const kit = await boot()
  const withInfoTable = [
    "## 参数",
    "| 项 | 值 |",
    "| --- | --- |",
    "| 预算 | 12 分钟 |",
    "| worker | rt-visual |",
    "| 片 | 假装是一片 |",
    "",
    "## 编排表",
    ...planned([TODO_HEADER, TODO_SEP, "| 1 | 补测试 | rt-verify | test/*.mjs | B1 | — |"]),
  ]
  try {
    await inFreshCwd("multitable-info", withInfoTable, async () => {
      assert.doesNotThrow(
        () => kit.toolBefore(dispatchOf("multitable-info", "rt-verify", WITH_FILES)),
        "编排表照旧解析：前面的参数表不遮住它",
      )
      assert.throws(
        () => kit.toolBefore(dispatchOf("multitable-info", "rt-visual", WITH_FILES)),
        /表里没有这一片/,
        "参数表里的「worker | rt-visual」「片 | …」不能被当成任务行",
      )
    })
  } finally {
    __resetForTest()
  }
})

test("进度停滞：无自写进度文件仍按 .prog.jsonl 最后一行判活", async () => {
  const kit = await boot()
  const { __inflightSnapshotForTest } = await import("../plugin/router-kit-t.js")
  const logFile = process.env.ROUTER_KIT_T_LOG_FILE
  try {
    await inFreshCwd("progress-stall", TODO_OK, async ({ dir }) => {
      const sessionID = "progress-stall"
      process.env.ROUTER_KIT_T_STALE_MS = "300000"
      await dispatchedChild(kit, sessionID, "stall-slice", "ses-stall-child")
      kit.toolAfter({ agent: "rt-deep", tool: "read", sessionID: "ses-stall-child", input: {} })
      const rows = __inflightSnapshotForTest(sessionID)
      assert.equal(rows.length, 1, "派活登记了一条在飞记录")
      const jsonl = join(dir, ".router", "sessions", sessionID, "progress", `${rows[0].sliceId}.prog.jsonl`)
      assert.ok(existsSync(jsonl), `工具后调应已写 JSONL：${jsonl}`)
      mkdirSync(dirname(jsonl), { recursive: true })
      writeFileSync(jsonl, `${JSON.stringify({ ts: new Date(Date.now() - 6 * 60 * 1000).toISOString(), tool: "edit", ok: true, path: "file.txt", bytes: 1, sha8: "12345678", agent: "rt-deep" })}\n`)
      __sweepInflightForTest()
      __sweepInflightForTest()
      const hits = readFileSync(logFile, "utf8")
        .split("\n")
        .filter(Boolean)
        .filter((line) => /本片 \d+ 分钟无工具活动/.test(line))
      assert.equal(hits.length, 1, "旧 JSONL 只警告一次；没有 worker progress 文件也能判停滞")
      assert.match(hits[0], /"level":"warning"/)
    })
  } finally {
    delete process.env.ROUTER_KIT_T_STALE_MS
    __resetForTest()
  }
})

test("依赖产出：依赖片标了 done 但声明的路径不存在 -> 只 warn，派活仍放行；文件在则不告警", async () => {
  const kit = await boot()
  const logFile = process.env.ROUTER_KIT_T_LOG_FILE
  const table = (output) =>
    planned([
      TODO_HEADER,
      TODO_SEP,
      `| 1 | 改插件门 ✅ | rt-deep | ${output} | B1 | — |`,
      "| 2 | 补插件测试 | rt-verify | test/x.mjs | B2 | #1 |",
    ])
  try {
    await inFreshCwd("dep-output-missing", table("foo/bar.md"), async () => {
      const before = existsSync(logFile) ? readFileSync(logFile, "utf8").length : 0
      assert.doesNotThrow(
        () => kit.toolBefore(dispatchOf("dep-output-missing", "rt-verify", WITH_FILES)),
        "只告警不拒派",
      )
      const appended = readFileSync(logFile, "utf8").slice(before)
      assert.match(appended, /依赖片 #1 标了 done 但声明的产出路径一个都不存在：foo\/bar\.md/, "要点名第一个不存在的路径")
    })
    await inFreshCwd("dep-output-present", table("foo/bar.md"), async ({ dir }) => {
      mkdirSync(join(dir, "foo"), { recursive: true })
      writeFileSync(join(dir, "foo", "bar.md"), "done\n")
      const before = existsSync(logFile) ? readFileSync(logFile, "utf8").length : 0
      assert.doesNotThrow(() => kit.toolBefore(dispatchOf("dep-output-present", "rt-verify", WITH_FILES)))
      const appended = readFileSync(logFile, "utf8").slice(before)
      assert.doesNotMatch(appended, /标了 done 但声明的产出路径一个都不存在/, "产出在就不告警")
    })
  } finally {
    __resetForTest()
  }
})

test("门拒前缀：未修改文件与未派活分开", async () => {
  const kit = await boot()
  const clashTable = planned([
    TODO_HEADER,
    TODO_SEP,
    "| 1 | 改插件门 | rt-deep | plugin/router-kit-t.js | B1 | — |",
    "| 2 | 补插件测试 | rt-verify | plugin/router-kit-t.js | B1 | #1 |",
  ])
  const captured = (fn) => {
    try {
      fn()
    } catch (error) {
      return String(error.message)
    }
    throw new Error("expected a rejection")
  }
  try {
    const outside = captured(() =>
      kit.toolBefore({ agent: "router", tool: "edit", input: { path: "plugin/router-kit-t.js" } }),
    )
    assert.match(outside, /^未修改文件/)
    assert.match(outside, /router 无落盘权限/, "前缀之后还是原来那条文案")

    const ledger = captured(() =>
      kit.toolBefore({
        agent: "router",
        tool: "write",
        sessionID: "ses_prefix",
        input: { path: ".router/sessions/ses_other/todo.md" },
      }),
    )
    assert.match(ledger, /^未修改文件/)

    await inFreshCwd("prefix-clash", clashTable, async () => {
      const clash = captured(() => kit.toolBefore(dispatchOf("prefix-clash", "rt-verify", WITH_FILES)))
      assert.ok(clash.startsWith(`${REJECTION_PREFIX}撞文件：`), `撞文件拒派带前缀，实际：${clash}`)
      process.env.ROUTER_KIT_T_FILE_CLASH = "0"
      try {
        const dep = captured(() => kit.toolBefore(dispatchOf("prefix-clash", "rt-verify", WITH_FILES)))
        assert.ok(dep.startsWith(`${REJECTION_PREFIX}依赖未完成：`), `依赖拒派带前缀，实际：${dep}`)
      } finally {
        delete process.env.ROUTER_KIT_T_FILE_CLASH
      }
    })
  } finally {
    __resetForTest()
  }
})

/* --- subagent 包装：拒派返回文本，而不是 throw ------------------------------------------------
 * 宿主的 execute.before 返回值被丢掉、throw 又只能换来一张 unknown 红卡，所以插件把内置
 * `subagent` 同名重注册一层：越界时返回文本。装置里 `boot({ builtinTools })` 预先塞一个"原工具"，
 * 让 transform 里的 `editor.get("subagent")` 有东西可包。
 * 这三条只证明**插件层**的返回值形状与调用轨迹；宿主 UI 是否因此不再画红卡不在本文件范围内。
 * ------------------------------------------------------------------------------------------- */
/** 内置 subagent 的替身：记下每次调用，返回宿主那种 { output, content, metadata } 形状。 */
function stubSubagent(record) {
  return {
    name: "subagent",
    description: "stub subagent",
    options: { codemode: false },
    input: { type: "object", properties: { agent: { type: "string" } } },
    execute: async (input, callCtx) => {
      record.calls.push({ input, callCtx })
      return {
        output: { sessionID: "ses_stub_child", status: "running", output: ["spawned"] },
        content: ["spawned"],
        metadata: { sessionID: "ses_stub_child" },
      }
    },
  }
}

test("subagent 包装①：越界 -> 返回拒派文本、不抛、原工具没被调用、不占在飞", async () => {
  const record = { calls: [] }
  const kit = await boot({ builtinTools: { subagent: stubSubagent(record) } })
  try {
    await inFreshCwd("wrap-deny", TODO_OK, async () => {
      const sessionID = "wrap-deny"
      writeScopedTodo(sessionID, TODO_OK)
      const tool = kit.tool("subagent")
      assert.ok(tool, "subagent 包装必须注册成功（editor.get 拿得到原工具）")
      assert.equal(tool.options && tool.options.codemode, false, "options 原样带走，别把它暴露进 Code Mode")
      let result = null
      let thrown = null
      try {
        result = await tool.execute(
          { agent: "general", prompt: "[exec] 用通用 agent 跑一下" },
          { agent: "router", sessionID, id: "call_wrap_deny" },
        )
      } catch (error) {
        thrown = error
      }
      assert.equal(thrown, null, `门拒不许 throw（宿主会把它变成红卡）：${thrown && thrown.message}`)
      const text = (result?.content ?? []).map((part) => (typeof part === "string" ? part : part?.text)).join("\n")
      assert.match(text, /未派活（门拒绝，任务未开始）：subagent 只允许 rt-\*/, "拒派原因原样返回")
      assert.equal(record.calls.length, 0, "被拒的那一片根本没派出去")
      assert.equal(__inflightCountForTest(sessionID), 0, "没派 = 不占并行槽")
    })
  } finally {
    __resetForTest()
  }
})

test("subagent 包装②：合规 -> 调原 execute，返回值原样透传，在飞 +1", async () => {
  const record = { calls: [] }
  const kit = await boot({ builtinTools: { subagent: stubSubagent(record) } })
  try {
    await inFreshCwd("wrap-allow", TODO_OK, async () => {
      const sessionID = "wrap-allow"
      writeScopedTodo(sessionID, TODO_OK)
      const prompt = "第一片：改门路径判定\n可改文件：plugin/router-kit-t.js\n预算 4 分钟"
      const input = { agent: "rt-deep", prompt: `[exec] ${prompt}`, description: "改门" }
      const result = await kit.tool("subagent").execute(input, { agent: "router", sessionID, id: "call_wrap_allow" })
      assert.equal(record.calls.length, 1, "合规派活必须真的调原工具")
      assert.deepEqual(record.calls[0].input, input, "入参一字不动")
      assert.deepEqual(
        result,
        { content: ["spawned"], metadata: { sessionID: "ses_stub_child" } },
        "原工具的 content/metadata 原样透传（不带 output：包装体没声明 output schema）",
      )
      assert.equal(__inflightCountForTest(sessionID), 1, "放行的派活照记一格")
    })
  } finally {
    __resetForTest()
  }
})

test("subagent 包装③：调用方不是 router -> 不跑门，原样调用（哪怕 agent 是 general）", async () => {
  const record = { calls: [] }
  const kit = await boot({ builtinTools: { subagent: stubSubagent(record) } })
  try {
    await inFreshCwd("wrap-not-router", TODO_OK, async () => {
      const sessionID = "wrap-not-router"
      writeScopedTodo(sessionID, TODO_OK)
      const result = await kit.tool("subagent").execute(
        { agent: "general", prompt: "worker 自己的派活" },
        { agent: "rt-deep", sessionID, id: "call_wrap_worker" },
      )
      assert.equal(record.calls.length, 1, "非 router 的调用不经过门，直接落到原工具")
      assert.deepEqual(result, { content: ["spawned"], metadata: { sessionID: "ses_stub_child" } })
      assert.equal(__inflightCountForTest(sessionID), 0, "worker 的派活不进 router 的在飞账")
    })
  } finally {
    __resetForTest()
  }
})

/* ---------------------------------------------------------------------------------------------
 * /modelmap + /judge -- plugin commands whose answer is a synthetic notice
 *
 * 宿主 2.4.4 的命令定义只有 { name, description, execute }，execute 的返回值被丢弃，所以答案必须
 * 由命令自己推给 `ctx.session.synthetic({ sessionID, text, description, resume: true })`。
 * 桌面端不渲染 synthetic，所以要靠 resume 起一轮模型把正文回贴出来（每条命令多一轮模型调用）。
 * 这两条命令是只读的：读 models.json / 今天的判官日志，失败也只用一句人话回，不许 throw。
 * ------------------------------------------------------------------------------------------- */

/** 跑一个命令并把它的 synthetic 收下来；断言 resume 不是 false（true 或 undefined 都算起模型）。 */
async function runCommand(name, invocation = { sessionID: `inspect-${name}` }) {
  const { commands, synthetic } = await bootCommands()
  const definition = commands.find((command) => command.name === name)
  assert.ok(definition, `/${name} 已注册`)
  assert.equal(typeof definition.execute, "function", `/${name} 带 execute`)
  await definition.execute({ prompt: "", delivery: {}, ...invocation })
  await flush()
  assert.equal(synthetic.length, 1, `/${name} 只回一条 synthetic`)
  assert.notEqual(synthetic[0].resume, false, `/${name} 的 synthetic 要起一轮模型（resume 不能是 false）`)
  return synthetic[0]
}

test("/modelmap + /judge：两者都注册，回答走 synthetic 且 description 是命令名", async () => {
  const { commands } = await bootCommands()
  const names = commands.map((command) => command.name)
  assert.ok(names.includes("modelmap"), `modelmap 已注册，实际：[${names.join(", ")}]`)
  assert.ok(names.includes("judge"), `judge 已注册，实际：[${names.join(", ")}]`)
  assert.ok(names.includes("restart"), "restart 仍在（同段注册，不能互相顶掉）")

  const map = await runCommand("modelmap", { sessionID: "inspect-modelmap-1" })
  assert.equal(map.sessionID, "inspect-modelmap-1", "synthetic 带会话 ID")
  // description 现在是「命令名｜原样输出指引」（正文里不再夹那句指令）。
  assert.ok(String(map.description).startsWith("modelmap"), `description 以命令名开头，实际：${map.description}`)

  const judge = await runCommand("judge", { sessionID: "inspect-judge-1" })
  assert.equal(judge.sessionID, "inspect-judge-1", "synthetic 带会话 ID")
  assert.ok(String(judge.description).startsWith("judge"), `description 以命令名开头，实际：${judge.description}`)
})

test("/modelmap + /judge：通知正文只含结果与路径，「原样输出」指引移到 description，且 resume:true", async () => {
  const dir = join(scratch, "reports-resume")
  const prev = process.env.ROUTER_KIT_T_REPORT_DIR
  process.env.ROUTER_KIT_T_REPORT_DIR = dir
  try {
    rmSync(dir, { recursive: true, force: true })
    for (const name of ["modelmap", "judge"]) {
      const line = await runCommand(name)
      // 行为改变：resume:true（或宿主默认 undefined）——每条命令多花一轮模型把正文回贴出来。
      assert.equal(line.resume, true, `/${name} 的 synthetic 显式 resume:true，实际：${String(line.resume)}`)
      // 2026-12-04：「请原样输出」那句是指令，不是结果 —— 挪进 description，正文里不许再出现。
      assert.equal(
        line.text.includes("请原样输出"),
        false,
        `/${name} 的正文不该夹指令，实际：${line.text.slice(-120)}`,
      )
      assert.ok(
        String(line.description).includes(`以上为 ${name} 的结果。请原样输出，不要改写、不要执行任何操作。`),
        `/${name} 的 description 要带那句指引，实际：${line.description}`,
      )
      // 正文照旧整段都在（不是只发一句"请看文件"）。
      assert.ok(line.text.startsWith(readFileSync(join(dir, `${name}.txt`), "utf8")), `/${name} 正文完整`)
      assert.ok(line.text.includes(join(dir, `${name}.txt`)), `/${name} 正文末尾给文件路径`)
    }
    const map = (await runCommand("modelmap")).text
    assert.ok(map.includes("| router（"), "modelmap 的表头行在通知里")
    const judge = (await runCommand("judge")).text
    assert.ok(judge.split("\n")[0].length > 0, "judge 第一行就是正文")
    assert.ok(judge.includes("暂无判官记录") || judge.includes("判官记录"), "judge 正文在通知里")
  } finally {
    if (prev === undefined) delete process.env.ROUTER_KIT_T_REPORT_DIR
    else process.env.ROUTER_KIT_T_REPORT_DIR = prev
    rmSync(dir, { recursive: true, force: true })
  }
})

test("/modelmap：models.v1 为空 -> 悬一列「角色表为空」", async () => {
  freshDiagnostics()
  useRoles(null)
  try {
    const line = await runCommand("modelmap")
    const text = line.text
    const rows = text.split("\n").filter((rowText) => /^\| (router|rt-)/.test(rowText))
    assert.equal(rows.length, 5, `固定 5 行，实际：${JSON.stringify(rows)}`)
    assert.ok(text.includes("| 角色 | 主模型 | 插件绑定状态 | 推理档位 |"))
    assert.ok(rows.every((row) => row.split("|").length === 6), "每行四列")
    for (const role of ["router", "rt-advisor", "rt-scout", "rt-builder", "rt-verifier"]) {
      assert.ok(text.includes(`| ${role}（`), `缺 ${role} 行`)
    }
    assert.equal(
      rows.every((rowText) => rowText.includes("角色表为空")),
      true,
      `没有角色表时整列写「角色表为空」，实际：${JSON.stringify(rows)}`,
    )
    assert.ok(text.includes("storage:models.v1"), "表头点名真相源 storage:models.v1")
  } finally {
    useRoles(null)
  }
})

test("/modelmap：只显示主模型，空/inherit 写「跟随主对话」，旧数组只显示首项", async () => {
  freshDiagnostics()
  useRoles({
    router: "example/a",
    "rt-advisor": "",
    "rt-scout": "inherit",
    "rt-builder": ["example/b", "example/c"],
    // rt-verifier 没写 -> 跟随主对话
  })
  try {
    const text = (await runCommand("modelmap")).text
    const cell = (role) => text.split("\n").find((row) => row.startsWith(`| ${role}（`))?.split("|")[2]?.trim()
    assert.equal(cell("router"), "example/a", "单值原样写")
    assert.equal(cell("rt-advisor"), "跟随主对话", '空串写「跟随主对话」')
    assert.equal(cell("rt-scout"), "跟随主对话", 'inherit 写「跟随主对话」')
    assert.equal(cell("rt-builder"), "example/b", "旧数组只显示首项")
    assert.doesNotMatch(text, /example\/c/)
    assert.equal(cell("rt-verifier"), "跟随主对话", "表里没写的角色跟随主对话")
    assert.equal(text.includes("角色表为空"), false, "有角色表时不出现「角色表为空」")
  } finally {
    useRoles(null)
  }
})

test("/modelmap：固定推理档位和自动档位按角色显示", async () => {
  const store = storageMock({ roles: {} })
  const kit = await boot({ storage: store })
  const api = rpcOf(kit).handlers
  await api.updateModelMap({ workerVariants: { 'rt-advisor': 'low', 'rt-scout': 'high', 'rt-builder': 'turbo' } })
  const { modelMapText } = await import('../plugin/router-kit-t.js')
  const text = modelMapText()
  const variant = (role) => text.split('\n').find((row) => row.startsWith(`| ${role}（`))?.split('|')[4]?.trim()
  assert.equal(variant('router'), '不适用')
  assert.equal(variant('rt-advisor'), 'low')
  assert.equal(variant('rt-scout'), 'high')
  assert.equal(variant('rt-builder'), 'turbo')
  assert.equal(variant('rt-verifier'), '自动')
})

test("/judge：无记录 -> 暂无判官记录；有记录 -> ok/fail 统计 + 最近 5 条（新 → 旧）", async () => {
  const prevDir = process.env.ROUTER_KIT_T_JUDGE_LOG_DIR
  const dir = join(scratch, "judge-inspect")
  rmSync(dir, { recursive: true, force: true })
  process.env.ROUTER_KIT_T_JUDGE_LOG_DIR = dir
  try {
    const emptyText = (await runCommand("judge")).text
    assert.equal(emptyText.split("\n")[0], "暂无判官记录", "没有日志文件时第一行只回一句")
    assert.equal(readFileSync(inspectReportPath("judge"), "utf8"), "暂无判官记录", "judge.txt 里也只写这一句")

    mkdirSync(dir, { recursive: true })
    const stamp = [new Date().getFullYear(), String(new Date().getMonth() + 1).padStart(2, "0"), String(new Date().getDate()).padStart(2, "0")].join("")
    const lines = []
    for (let i = 0; i < 7; i += 1) {
      const ok = i !== 5
      lines.push(`2026-12-04T06:45:0${i}.000Z ${ok ? "ok" : "fail"} raw=medium type=? final=${ok ? "low" : "medium"} ms=${100 + i}`)
    }
    writeFileSync(join(dir, `judge-${stamp}.log`), `${lines.join("\n")}\n`)

    const text = (await runCommand("judge")).text
    assert.ok(text.includes("ok 6 · fail 1"), `统计要对，实际：${text}`)
    assert.equal(text.includes("2026-12-04T06:45:00.000Z"), false, "只留最近 5 条，最早那条不出现")
    const rows = text.split("\n").filter((row) => /^\d+\. /.test(row))
    assert.equal(rows.length, 5, `最近 5 条，实际：${JSON.stringify(rows)}`)
    assert.ok(rows[0].includes("06:45:06.000Z"), `最近一条排最前（新 → 旧），实际：${rows[0]}`)
    assert.ok(rows[4].includes("06:45:02.000Z"), `第 5 条是倒数第五，实际：${rows[4]}`)
    assert.ok(rows.some((row) => row.includes("fail")), "fail 的那条在最近 5 条里")
    assert.ok(/106ms/.test(text), "带耗时")
  } finally {
    if (prevDir === undefined) delete process.env.ROUTER_KIT_T_JUDGE_LOG_DIR
    else process.env.ROUTER_KIT_T_JUDGE_LOG_DIR = prevDir
    rmSync(dir, { recursive: true, force: true })
  }
})

test("/modelmap + /judge：读取或 synthetic 抛错都不 throw，用人话报出去", async () => {
  const prevDir = process.env.ROUTER_KIT_T_JUDGE_LOG_DIR
  // 目录位置被一个普通文件占住：readFileSync 抛 ENOTDIR，构建正文那一步必须降级成一句话。
  const blocker = join(scratch, "judge-inspect-blocked")
  rmSync(blocker, { recursive: true, force: true })
  writeFileSync(blocker, "not a directory")
  process.env.ROUTER_KIT_T_JUDGE_LOG_DIR = join(blocker, "nested")
  try {
    const line = await runCommand("judge")
    assert.equal(line.text.split("\n")[0], "暂无判官记录", "读不了日志也只回一句，不是堆栈")
    assert.equal(readFileSync(inspectReportPath("judge"), "utf8"), "暂无判官记录", "读失败也照常落盘")
  } finally {
    if (prevDir === undefined) delete process.env.ROUTER_KIT_T_JUDGE_LOG_DIR
    else process.env.ROUTER_KIT_T_JUDGE_LOG_DIR = prevDir
    rmSync(blocker, { recursive: true, force: true })
  }

  // synthetic 自己炸掉：命令仍不许 throw（execute 抛错会变成 500）。
  const ctx = {
    session: {
      hook: async () => {},
      synthetic: async () => {
        throw new Error("synthetic exploded")
      },
    },
    directory: scratch,
    model: { list: async () => [] },
    provider: { list: async () => [] },
    tool: { hook: async () => {} },
    command: { transform: async (fn) => fn({ add: (definition) => void commands.push(definition) }) },
    rpc: makeRpcMock(),
  }
  const commands = []
  await plugin.setup(ctx)
  await flush()
  const definition = commands.find((command) => command.name === "modelmap")
  assert.ok(definition, "modelmap 已注册")
  await definition.execute({ sessionID: "inspect-explodes", prompt: "", delivery: {} })
})

test("/modelmap + /judge：宿主没有 command.transform -> 跳过注册，不抛", async () => {
  const ctx = {
    session: { hook: async () => {}, synthetic: async () => {} },
    directory: scratch,
    model: { list: async () => [] },
    provider: { list: async () => [] },
    tool: { hook: async () => {} },
    rpc: makeRpcMock(),
  }
  await assert.doesNotReject(() => plugin.setup(ctx), "没有 command.transform 时 setup 仍完成")
})

/* ---------------------------------------------------------------------------------------------
 * /modelmap + /judge -- 结果落盘
 *
 * 桌面端把 synthetic 存下来但不渲染，所以两条命令的正文还要写一份
 * `<tmpdir>\router-kit-t\<name>.txt`，通知末尾附路径。写文件失败不许影响命令本身。
 * ------------------------------------------------------------------------------------------- */

test("/modelmap：正文同时写到 <报告目录>\\modelmap.txt，5 行角色都在，通知末尾带路径", async () => {
  const dir = join(scratch, "reports-modelmap")
  const prev = process.env.ROUTER_KIT_T_REPORT_DIR
  process.env.ROUTER_KIT_T_REPORT_DIR = dir
  try {
    rmSync(dir, { recursive: true, force: true })
    const line = await runCommand("modelmap")
    const file = join(dir, "modelmap.txt")
    assert.equal(inspectReportPath("modelmap"), file, "路径口径：<报告目录>/modelmap.txt")
    assert.equal(existsSync(file), true, `modelmap.txt 应存在：${file}`)
    const written = readFileSync(file, "utf8")
    const rows = written.split("\n").filter((rowText) => /^\| (router|rt-)/.test(rowText))
    assert.equal(rows.length, 5, `文件里固定 5 行角色，实际：${JSON.stringify(rows)}`)
    for (const role of ["router", "rt-advisor", "rt-scout", "rt-builder", "rt-verifier"]) {
      assert.ok(written.includes(`| ${role}（`), `文件里缺 ${role} 行`)
    }
    // 完整正文照旧推给 synthetic（不是只发路径），末尾才是路径。
    assert.ok(line.text.startsWith(written), "synthetic 仍带完整正文")
    assert.ok(line.text.includes(file), `synthetic 末尾附路径，实际：${line.text}`)
  } finally {
    if (prev === undefined) delete process.env.ROUTER_KIT_T_REPORT_DIR
    else process.env.ROUTER_KIT_T_REPORT_DIR = prev
    rmSync(dir, { recursive: true, force: true })
  }
})

test("/judge：正文写到 judge.txt，无记录时文件内容就是「暂无判官记录」", async () => {
  const dir = join(scratch, "reports-judge")
  const prevDir = process.env.ROUTER_KIT_T_REPORT_DIR
  const prevLogDir = process.env.ROUTER_KIT_T_JUDGE_LOG_DIR
  process.env.ROUTER_KIT_T_REPORT_DIR = dir
  process.env.ROUTER_KIT_T_JUDGE_LOG_DIR = join(scratch, "judge-inspect-empty")
  try {
    rmSync(dir, { recursive: true, force: true })
    rmSync(process.env.ROUTER_KIT_T_JUDGE_LOG_DIR, { recursive: true, force: true })
    const line = await runCommand("judge")
    const file = join(dir, "judge.txt")
    assert.equal(existsSync(file), true, `judge.txt 应存在：${file}`)
    assert.equal(readFileSync(file, "utf8"), "暂无判官记录", "无记录时文件里只有那一句")
    assert.ok(line.text.includes(file), `synthetic 末尾附路径，实际：${line.text}`)
    assert.ok(line.text.includes("暂无判官记录"), "synthetic 里仍有正文")
  } finally {
    if (prevDir === undefined) delete process.env.ROUTER_KIT_T_REPORT_DIR
    else process.env.ROUTER_KIT_T_REPORT_DIR = prevDir
    if (prevLogDir === undefined) delete process.env.ROUTER_KIT_T_JUDGE_LOG_DIR
    else process.env.ROUTER_KIT_T_JUDGE_LOG_DIR = prevLogDir
    rmSync(dir, { recursive: true, force: true })
    rmSync(join(scratch, "judge-inspect-empty"), { recursive: true, force: true })
  }
})

test("/modelmap + /judge：报告目录不存在时自动创建（多级）", async () => {
  const prev = process.env.ROUTER_KIT_T_REPORT_DIR
  const dir = join(scratch, "reports-nested", "a", "b")
  rmSync(join(scratch, "reports-nested"), { recursive: true, force: true })
  process.env.ROUTER_KIT_T_REPORT_DIR = dir
  try {
    assert.equal(existsSync(dir), false, "起点：目录不存在")
    await runCommand("modelmap")
    assert.equal(existsSync(join(dir, "modelmap.txt")), true, "modelmap.txt 在新建的多级目录里")
    await runCommand("judge")
    assert.equal(existsSync(join(dir, "judge.txt")), true, "judge.txt 在同一目录")
  } finally {
    if (prev === undefined) delete process.env.ROUTER_KIT_T_REPORT_DIR
    else process.env.ROUTER_KIT_T_REPORT_DIR = prev
    rmSync(join(scratch, "reports-nested"), { recursive: true, force: true })
  }
})

test("/modelmap：写文件失败 -> writeInspectReport 返回空串、不 throw，synthetic 报失败原因且正文还在", async () => {
  const prev = process.env.ROUTER_KIT_T_REPORT_DIR
  // 目录位置被普通文件占住：mkdirSync 抛 ENOTDIR。
  const blocker = join(scratch, "reports-blocked")
  rmSync(blocker, { recursive: true, force: true })
  writeFileSync(blocker, "not a directory")
  process.env.ROUTER_KIT_T_REPORT_DIR = join(blocker, "nested")
  try {
    assert.equal(writeInspectReport("modelmap", "x"), "", "路径不可用 -> 空串")
    assert.doesNotThrow(() => writeInspectReport("judge", "y"), "写失败不 throw")
    const line = await runCommand("modelmap")
    assert.ok(line.text.includes("| router（"), "正文照旧全给")
    assert.ok(line.text.includes("失败"), `报失败原因，实际：${line.text}`)
    assert.ok(line.text.includes("modelmap.txt"), "失败信息里带目标路径")
  } finally {
    if (prev === undefined) delete process.env.ROUTER_KIT_T_REPORT_DIR
    else process.env.ROUTER_KIT_T_REPORT_DIR = prev
    rmSync(blocker, { recursive: true, force: true })
  }
})

/* ---------------------------------------------------------------------------------------------
 * 片 73：判死走单调时钟 / UNC 路径不回落到当前盘根 / 热路径状态文件只解析一次
 * ------------------------------------------------------------------------------------------- */
test("inflight⑭：墙钟回拨或前跳都不影响判死（判死与巡检只认单调时钟）", async () => {
  const kit = await boot()
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  const realNow = Date.now
  const prompt = "片一\n预算 5 分钟\n可改文件：test/router-kit-t.test.mjs"
  try {
    await inFreshCwd("inflight-mono", TODO_OK, async () => {
      kit.toolBefore({ agent: "router", tool: "subagent", sessionID: "sess-mono-fwd", id: "call_mf", input: { agent: "rt-deep", prompt } })
      kit.toolAfter({ tool: "subagent", sessionID: "sess-mono-fwd", id: "call_mf", output: "started", input: { agent: "rt-deep", prompt } })
      // 墙钟前跳 1 小时：老实现按 now - startedAt 算，会把刚派出的片当场判死。
      const jump = 60 * 60 * 1000
      Date.now = () => realNow() + jump
      assert.equal(__inflightCountForTest("sess-mono-fwd"), 1, "墙钟前跳 1 小时：活着的占位不许被误判死")
      assert.equal(__inflightSnapshotForTest("sess-mono-fwd").length, 1, "记录还在账上")
    })
    await inFreshCwd("inflight-mono-back", TODO_OK, async () => {
      kit.toolBefore({ agent: "router", tool: "subagent", sessionID: "sess-mono-back", id: "call_mb", input: { agent: "rt-deep", prompt } })
      kit.toolAfter({ tool: "subagent", sessionID: "sess-mono-back", id: "call_mb", output: "started", input: { agent: "rt-deep", prompt } })
      __backdateInflightForTest("sess-mono-back", 11 * 60 * 1000)
      // 墙钟回拨 1 小时：老实现 now - startedAt 变成负数，过了判死线的占位反而回收不掉。
      Date.now = () => realNow() - 60 * 60 * 1000
      assert.equal(__inflightCountForTest("sess-mono-back"), 0, "墙钟回拨 1 小时：超判死线的占位仍要回收")
    })
  } finally {
    Date.now = realNow
    delete process.env.ROUTER_KIT_T_PLAN_GATE
    __resetForTest()
  }
})

test("permgate UNC：`\\\\server\\share` 形式不按当前盘根拼接，账本内放行、真越界仍拒", async () => {
  // 反斜杠一律用 BS 拼：源码里写成字面量容易在传输/编辑中被吃掉一层，测试本身不该有这个坑。
  const BS = String.fromCharCode(92)
  const base = "//server/share/proj"
  const win = base.split("/").join(BS).replace(/^/, BS) // \\server\share\proj
  const kit = await boot({ directory: base })
  try {
    // 账本写：UNC 的 base 与其下的 .router 是同一条 UNC 前缀，必须认成"在里面"。
    assert.doesNotThrow(
      () => kit.toolBefore({ agent: "router", tool: "write", input: { path: `${base}/.router/todo.jsonl` } }),
      "UNC 形式的 .router 路径不许被误判越界",
    )
    assert.doesNotThrow(
      () => kit.toolBefore({ agent: "router", tool: "write", input: { path: `${win}${BS}.router${BS}sub${BS}x.md` } }),
      "反斜杠写法同样认",
    )
    // 真越界：同共享其它目录、别的共享，都必须拒。
    assert.throws(
      () => kit.toolBefore({ agent: "router", tool: "write", input: { path: `${base}/../other/x.md` } }),
      /无落盘权限/,
      "共享内向上逃逸仍拒",
    )
    assert.throws(
      () => kit.toolBefore({ agent: "router", tool: "write", input: { path: "//other/share/x.md" } }),
      /无落盘权限/,
      "别的服务器共享仍拒",
    )
    // 关键：旧实现把 UNC 拼成 `/server/share/...` 作用到当前盘根，`..` 能爬出共享根再落回
    // 同一串名字，于是这条"爬出共享再回来"的路径会被判成账本内（放行）。单调/跨根爬升必须拒。
    assert.throws(
      () => kit.toolBefore({ agent: "router", tool: "write", input: { path: `${base}/../../..${base}/.router/x.md` } }),
      /无落盘权限/,
      "从共享根爬出再拼回同名路径不许被认成账本内",
    )
  } finally {
    __resetForTest()
  }
})

test("state 缓存：一轮 resolve 只解析一次状态文件，外部改动按 mtime/size 失效", async () => {
  __resetForTest()
  const path = process.env.ROUTER_KIT_T_STATE_FILE
  const now = Date.now()
  const row = (tier, turn) => ({ applied: tier, tier, task: "", text: "", turn, appliedAt: now, ts: now })
  writeFileSync(path, JSON.stringify({ version: 1, sessions: { s_old: row("high", 1) } }))
  judgeTimesOut()
  try {
    const kit = await boot()
    const before = __stateParseCountForTest()
    await kit.resolve(event("s_cache_a", MODEL(ALL)))
    assert.equal(__stateParseCountForTest() - before, 1, "restore + persist 共用一次解析（热路径不重复读盘）")
    const afterFirst = __stateParseCountForTest()
    await kit.resolve(event("s_cache_b", MODEL(ALL)))
    assert.equal(__stateParseCountForTest() - afterFirst, 0, "同一进程内后续轮次命中缓存")
    const firstWrite = JSON.parse(readFileSync(path, "utf8"))
    assert.equal(firstWrite.sessions.s_old.applied, "high", "写回是 merge，不吃掉别的会话的行")

    // 外部进程改了状态文件（内容长度+1，mtime 显式前拨）：缓存必须失效并读到新值。
    const external = { version: 1, sessions: { s_old: row("high", 1), s_ext: row("low", 2) } }
    writeFileSync(path, JSON.stringify(external, null, 0))
    utimesSync(path, new Date(now + 60000), new Date(now + 60000))
    const beforeExternal = __stateParseCountForTest()
    await kit.resolve(event("s_cache_c", MODEL(ALL)))
    assert.ok(__stateParseCountForTest() - beforeExternal >= 1, "文件变了就重新解析")
    const merged = JSON.parse(readFileSync(path, "utf8"))
    assert.equal(typeof merged.sessions.s_ext, "object", "外部写入的行被读到并保留进 merge")
  } finally {
    __resetForTest()
  }
})

/* =============================================================================================
 * 2.0.43 六处修复的回归：依赖列占位/词形/批号、依赖产出核对的基准目录与通配跳过、在飞占位零候选
 * 回收、ledgerRoots 拒绝跑出 base 的 `.router`、clampTier 的梯外声明、resolve 不写空 variant、
 * ui.json 数据目录按 mtime/size 缓存。每条都钉"修掉的那个错答案"。
 * ============================================================================================= */

test("parseDeps-placeholders-empty：占位标记 -> 没有依赖，且不产生「解析不出片号」告警", async () => {
  const kit = await boot()
  const logFile = process.env.ROUTER_KIT_T_LOG_FILE
  const before = existsSync(logFile) ? readFileSync(logFile, "utf8").length : 0
  const markers = ["无", "没有", "无依赖", "n/a", "—", "/"]
  try {
    for (const [index, marker] of markers.entries()) {
      const table = planned([
        TODO_HEADER,
        TODO_SEP,
        todoRow(1, "改插件门", "rt-deep", "plugin/router-kit-t.js", "B1"),
        todoRow(2, "补插件测试", "rt-verify", "test/router-kit-t.test.mjs", "B2", marker),
      ])
      await inFreshCwd(`parse-deps-empty-${index}`, table, async () => {
        assert.doesNotThrow(
          () => kit.toolBefore(dispatchOf(`parse-deps-empty-${index}`, "rt-verify", WITH_FILES)),
          `依赖列写占位「${marker}」应视为没有依赖：放行`,
        )
      })
    }
    const appended = readFileSync(logFile, "utf8").slice(before)
    assert.doesNotMatch(appended, /解析不出片号/, "占位不是解析失败：不许告警")
    assert.doesNotMatch(appended, /疑似把批号写进依赖列/, "占位也不是批号")
  } finally {
    __resetForTest()
  }
})

test("parseDeps-slice-word-forms：「片1」「第2片」「等 #2」「依赖 3」都解析出片号", async () => {
  const kit = await boot()
  const forms = [
    ["片1", "1"],
    ["第2片", "2"],
    ["等 #2", "2"],
    ["依赖 3", "3"],
  ]
  try {
    for (const [index, [cell, id]] of forms.entries()) {
      // 1/2/3 三片都还没标完成：依赖列只要能解析出片号，就必然被拒并点名那个片号。
      const table = planned([
        TODO_HEADER,
        TODO_SEP,
        todoRow(1, "待办片", "rt-deep", "plugin/a.js", "B1"),
        todoRow(2, "待办片二", "rt-locator", "plugin/b.js", "B2"),
        todoRow(3, "待办片三", "rt-visual", "plugin/c.js", "B3"),
        todoRow(4, "补插件测试", "rt-verify", "test/router-kit-t.test.mjs", "B4", cell),
      ])
      await inFreshCwd(`parse-deps-form-${index}`, table, async () => {
        assert.throws(
          () => kit.toolBefore(dispatchOf(`parse-deps-form-${index}`, "rt-verify", WITH_FILES)),
          (error) => {
            assert.match(error.message, /^未派活（门拒绝，任务未开始）：依赖未完成：/, `「${cell}」应被当成真依赖`)
            assert.match(error.message, new RegExp(`#${id}(?!\\d)`), `「${cell}」应解析出片号 ${id}`)
            return true
          },
        )
      })
    }
  } finally {
    __resetForTest()
  }
})

test("parseDeps-batch-label-null：「B12」判断不了 -> 放行并点名像是批号", async () => {
  const kit = await boot()
  const logFile = process.env.ROUTER_KIT_T_LOG_FILE
  const table = planned([
    TODO_HEADER,
    TODO_SEP,
    todoRow(1, "改插件门", "rt-deep", "plugin/router-kit-t.js", "B1"),
    todoRow(2, "补插件测试", "rt-verify", "test/router-kit-t.test.mjs", "B2", "B12"),
  ])
  const before = existsSync(logFile) ? readFileSync(logFile, "utf8").length : 0
  try {
    await inFreshCwd("parse-deps-batch", table, async () => {
      assert.doesNotThrow(
        () => kit.toolBefore(dispatchOf("parse-deps-batch", "rt-verify", WITH_FILES)),
        "纯批号不是片号：判断不了就放行",
      )
    })
    const appended = readFileSync(logFile, "utf8").slice(before)
    assert.match(appended, /解析不出片号/, "要留一行「解析不出片号」日志")
    assert.match(appended, /疑似把批号写进依赖列/, "告警要点名「像是批号」")
  } finally {
    __resetForTest()
  }
})

test("dep-output-check-under-base：产出路径按会话 base 解析（cwd 不是 base 时也算存在）", async () => {
  const logFile = process.env.ROUTER_KIT_T_LOG_FILE
  const run = async (name, buildPresent) => {
    const base = join(scratch, name)
    const sessionID = name
    mkdirSync(join(base, ".router", "sessions", sessionID), { recursive: true })
    writeFileSync(
      join(base, ".router", "sessions", sessionID, "todo.md"),
      [
        ...planned([
          TODO_HEADER,
          TODO_SEP,
          "| 1 | 改插件门 ✅ | rt-deep | dist/x.exe | B1 | — |",
          "| 2 | 补插件测试 | rt-verify | test/router-kit-t.test.mjs | B2 | #1 |",
        ]),
        "",
      ].join("\n"),
    )
    if (buildPresent) {
      mkdirSync(join(base, "dist"), { recursive: true })
      writeFileSync(join(base, "dist", "x.exe"), "built\n")
    }
    const before = existsSync(logFile) ? readFileSync(logFile, "utf8").length : 0
    // 不 chdir：cwd 是仓库根，base 是另一个目录。按 cwd 解析就找不到 dist/x.exe，按 base 才找得到。
    const kit = await boot({ directory: base })
    try {
      assert.doesNotThrow(
        () => kit.toolBefore(dispatchOf(sessionID, "rt-verify", WITH_FILES)),
        "产出核对只告警不拒派",
      )
      return existsSync(logFile) ? readFileSync(logFile, "utf8").slice(before) : ""
    } finally {
      rmSync(base, { recursive: true, force: true })
      __resetForTest()
    }
  }
  // 对照：同一张表、dist/x.exe 不在 base 下 -> 必须告警（证明这条核对真的跑了，不是没读表）。
  assert.match(
    await run("dep-output-base-missing", false),
    /标了 done 但声明的产出路径一个都不存在：dist\/x\.exe/,
    "产出真缺失时必须告警",
  )
  assert.doesNotMatch(
    await run("dep-output-base", true),
    /标了 done 但声明的产出路径一个都不存在/,
    "产出在 base 下就要认，不许按 cwd 误判成缺失",
  )
})

test("dep-output-wildcard-skipped：可改文件只有通配 -> 跳过存在性判断，不告警", async () => {
  const kit = await boot()
  const logFile = process.env.ROUTER_KIT_T_LOG_FILE
  const table = (output) =>
    planned([
      TODO_HEADER,
      TODO_SEP,
      `| 1 | 改插件门 ✅ | rt-deep | ${output} | B1 | — |`,
      "| 2 | 补插件测试 | rt-verify | test/router-kit-t.test.mjs | B2 | #1 |",
    ])
  const runLog = async (name, output) => {
    let appended = ""
    await inFreshCwd(name, table(output), async () => {
      const before = existsSync(logFile) ? readFileSync(logFile, "utf8").length : 0
      assert.doesNotThrow(() => kit.toolBefore(dispatchOf(name, "rt-verify", WITH_FILES)))
      appended = existsSync(logFile) ? readFileSync(logFile, "utf8").slice(before) : ""
    })
    return appended
  }
  try {
    // 对照：具体路径不存在 -> 照旧告警（证明核对真的跑了）。
    assert.match(await runLog("dep-output-concrete-missing", "test/missing-control.mjs"), /标了 done 但声明的产出路径一个都不存在/)
    assert.doesNotMatch(
      await runLog("dep-output-wildcard", "test/*.mjs"),
      /标了 done 但声明的产出路径一个都不存在/,
      "通配不是可判存在的实体：判断不了就不说",
    )
  } finally {
    __resetForTest()
  }
})

test("inflight-pending-zero-candidates-pruned：零候选占位超 2 分钟 -> 回收", async () => {
  const kit = await boot()
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  const realNow = Date.now
  const logFile = process.env.ROUTER_KIT_T_LOG_FILE
  try {
    // 零候选的前提是"看见了别的新会话、却没有我这个"：空页（rows.length === 0）按插件口径不算
    // 零候选（延迟 / list 异常，不进 2 分钟计时）。所以这条对照页给一行 agent 对不上的会话。
    kit.ctx.session.list = async ({ parentID }) => ({
      data: [{ id: "ses-empty-other", parentID, agent: "rt-other", time: { created: Date.now() } }],
    })
    await inFreshCwd("pending-empty-prune", TODO_OK, async () => {
      const sessionID = "sess-empty-prune"
      const prompt = "第1片\n预算 5 分钟\n可改文件：plugin/router-kit-t.js"
      kit.toolBefore(dispatchOf(sessionID, "rt-deep", prompt))
      kit.toolAfter({ tool: "subagent", sessionID, id: "call_empty", output: "started", input: { agent: "rt-deep", prompt } })
      // 零候选：补全链放弃，记下时刻（pendingEmptySince）。
      await waitFor(() => Number(__inflightSnapshotForTest(sessionID)[0]?.pendingEmptySince ?? 0) > 0, {
        label: "zero-candidate placeholder stamp",
      })
      assert.equal(__inflightCountForTest(sessionID), 1, "刚记下时刻：还在 2 分钟宽限里，不许回收")
      const before = existsSync(logFile) ? readFileSync(logFile, "utf8").length : 0
      Date.now = () => realNow() + 3 * 60 * 1000
      assert.equal(__inflightCountForTest(sessionID), 0, "过了 2 分钟宽限：零候选占位回收，名额归还")
      Date.now = realNow
      assert.equal(__inflightSnapshotForTest(sessionID).length, 0, "记录真的从账上删掉了")
      const logged = existsSync(logFile) ? readFileSync(logFile, "utf8").slice(before) : ""
      assert.match(logged, /pending 零候选超 2 分钟回收/, "回收要留一行日志")
    })
  } finally {
    Date.now = realNow
    delete process.env.ROUTER_KIT_T_PLAN_GATE
    __resetForTest()
  }
})

test("inflight-pending-two-candidates-kept：两个候选（判不了）-> 过了 2 分钟也不回收", async () => {
  const kit = await boot()
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  const realNow = Date.now
  try {
    kit.ctx.session.list = async ({ parentID }) => ({
      data: [
        { id: "ses-two-a", parentID, agent: "rt-deep", time: { created: Date.now() } },
        { id: "ses-two-b", parentID, agent: "rt-deep", time: { created: Date.now() } },
      ],
    })
    await inFreshCwd("pending-two-keep", TODO_OK, async () => {
      const sessionID = "sess-two-keep"
      const prompt = "第1片\n预算 5 分钟\n可改文件：plugin/router-kit-t.js"
      kit.toolBefore(dispatchOf(sessionID, "rt-deep", prompt))
      kit.toolAfter({ tool: "subagent", sessionID, id: "call_two", output: "started", input: { agent: "rt-deep", prompt } })
      await waitFor(
        () => logRows().some((row) => row.msg?.includes(`inflight recover: parent=${sessionID} agent=rt-deep candidates=2`)),
        { label: "two-candidate recovery verdict" },
      )
      const rows = __inflightSnapshotForTest(sessionID)
      assert.equal(rows.length, 1, "歧义时不动账")
      assert.ok(!Number(rows[0].pendingEmptySince ?? 0), "两个候选是「判不了」，不记零候选时刻")
      Date.now = () => realNow() + 3 * 60 * 1000
      assert.equal(__inflightCountForTest(sessionID), 1, "判不了就不许按零候选回收，仍等判死线")
      Date.now = realNow
    })
  } finally {
    Date.now = realNow
    delete process.env.ROUTER_KIT_T_PLAN_GATE
    __resetForTest()
  }
})

test("ledger-roots-reject-outside-junction：.router 解析到 base 外 -> 没有可写根，写被拒", async () => {
  const kit = await boot()
  const logFile = process.env.ROUTER_KIT_T_LOG_FILE
  const outside = mkdtempSync(join(tmpdir(), "router-kit-t-outside-"))
  // cwd 树也独占唯一临时根（不用 inFreshCwd 的固定名），链接存活期间不与别的用例共用一棵树。
  const dir = uniqueSweepDir("ledger-outside-junction")
  mkdirSync(join(dir, ".router"), { recursive: true })
  writeFileSync(join(dir, ".router", "todo.md"), `${TODO_OK.join("\n")}\n`)
  const routerDir = join(dir, ".router")
  const previous = process.cwd()
  process.chdir(dir)
  try {
    const inside = join(routerDir, "ok.md")
    assert.doesNotThrow(
      () => kit.toolBefore({ agent: "router", tool: "write", input: { path: inside } }),
      "真账本目录放行（对照）",
    )
    await removePathWithRetry(routerDir)
    try {
      symlinkSync(outside, routerDir, process.platform === "win32" ? "junction" : "dir")
    } catch (error) {
      assert.ok(["EPERM", "EACCES", "UNKNOWN"].includes(error.code), `unexpected symlink error: ${error.code}`)
      return
    }
    const disguised = join(routerDir, "escaped.md")
    const before = existsSync(logFile) ? readFileSync(logFile, "utf8").length : 0
    assert.throws(
      () => kit.toolBefore({ agent: "router", tool: "write", input: { path: disguised } }),
      /无落盘权限/,
      "`.router` 的真实位置跑出 base -> ledgerRoots 为空，字面在 .router 下也得拒",
    )
    const appended = readFileSync(logFile, "utf8").slice(before)
    assert.match(appended, /reason=越界/, "按「越界」拒，不是被当成某个根命中")
  } finally {
    process.chdir(previous)
    // 链接先拆、两棵树最后删；删除失败（EBUSY/EPERM）重试 3 次，仍失败只留残留，不影响判定。
    await removePathWithRetry(routerDir)
    await removePathWithRetry(dir)
    await removePathWithRetry(outside)
    __resetForTest()
  }
})

test("clamp-off-ladder-lowest-rung：声明含梯外词时，梯外判定落到梯内最低档而不是梯外词", () => {
  // 声明顺序靠前的是梯外词 "auto"：旧实现返回 declared[0]，等于把 "auto" 写进 variant（核心侧会拒）。
  assert.equal(clampTier("turbo", ["auto", "low", "medium"]), "low", "梯外判定 -> 梯内最低档")
  assert.notEqual(clampTier("turbo", ["auto", "low", "medium"]), "auto", "不许把梯外词当 variant 写下去")
  assert.equal(clampTier("turbo", ["auto", "medium", "high"]), "medium", "最低档取声明的第一个梯内档")
  // 声明里一个梯内档都没有：没有可写的值（与 lowestVariant 同口径）。
  assert.equal(clampTier("turbo", ["auto"]), "", "全是梯外词 -> 空串（= 不写 variant）")
  assert.equal(lowestVariant(["auto", "low", "medium"]), "low", "lowestVariant 也跳过梯外词")
  assert.equal(lowestVariant(["auto"]), "", "全是梯外词 -> 空串")
})

test("resolve-drops-variant-when-disk-has-no-rung：盘上声明没有梯内档 -> 不写 variant 键", async () => {
  const override = join(scratch, "off-ladder-variants.json")
  writeFileSync(override, JSON.stringify({ "example/deepseek-v4-pro": ["auto"] }))
  const previous = process.env.ROUTER_KIT_T_VARIANTS_FILE
  process.env.ROUTER_KIT_T_VARIANTS_FILE = override
  judgeSays({ tier: "high", type: "audit" })
  try {
    const kit = await boot()
    await kit.say("v_off_ladder", TASK_LOW)
    const ev = event("v_off_ladder", MODEL(undefined))
    await kit.resolve(ev)
    assert.equal(ev.model.variant, "default", "没有梯内档：请求保持原样，不写空 variant 也不写梯外词")
    assert.equal(Object.prototype.hasOwnProperty.call(ev.model, "variant"), true, "原 model 对象原样保留")
    assert.equal(lastDecision().source, "judge", "判定照旧落账（只是没有可写的档位）")
    assert.equal(lastDecision().raw_tier, "high")
  } finally {
    process.env.ROUTER_KIT_T_VARIANTS_FILE = previous
    __resetForTest()
  }
})

test("ui-data-dir-cached-by-mtime：同一 mtime/size 命中缓存，mtime 变了才重新解析", async () => {
  const previousLocal = process.env.LOCALAPPDATA
  const previousOverride = process.env.ROUTER_KIT_T_VARIANTS_FILE
  const uiRoot = join(scratch, "localappdata")
  const dataA = join(scratch, "uidata-a")
  const dataB = join(scratch, "uidata-b")
  const uiDir = join(uiRoot, "router-kit-t")
  const uiFile = join(uiDir, "ui.json")
  const stash = join(scratch, "no-variants-override.json")
  try {
    mkdirSync(uiDir, { recursive: true })
    mkdirSync(dataA, { recursive: true })
    mkdirSync(dataB, { recursive: true })
    writeFileSync(join(dataA, "variants.json"), JSON.stringify({ "example/deepseek-v4-pro": ["low"] }))
    writeFileSync(join(dataB, "variants.json"), JSON.stringify({ "example/deepseek-v4-pro": ["high", "max"] }))
    // 两个 data_dir 等长：换内容不换 size，只有 mtime 能决定是否重新解析。
    const uiText = (dir) => JSON.stringify({ data_dir: dir })
    const stamp = new Date(Date.now() - 60 * 1000)
    writeFileSync(uiFile, uiText(dataA))
    utimesSync(uiFile, stamp, stamp)
    delete process.env.ROUTER_KIT_T_VARIANTS_FILE
    process.env.LOCALAPPDATA = uiRoot

    judgeSays({ tier: "high", type: "audit" })
    const kit = await boot()
    await kit.say("ui_a", TASK_LOW)
    const first = event("ui_a", MODEL(undefined))
    await kit.resolve(first)
    assert.equal(first.model.variant, "low", "data_dir=A：A 只声明 low，high 判定被夹到 low")

    // 同长度改写成 B，mtime/size 拨回原值 -> 缓存命中，仍按 A 走。
    writeFileSync(uiFile, uiText(dataB))
    utimesSync(uiFile, stamp, stamp)
    judgeSays({ tier: "high", type: "audit" })
    await kit.say("ui_b", TASK_LOW)
    const second = event("ui_b", MODEL(undefined))
    await kit.resolve(second)
    assert.equal(second.model.variant, "low", "mtime/size 没变 -> 命中缓存，不重新解析")

    // mtime 前拨 -> 缓存失效，读到 B。
    const later = new Date(Date.now() + 5000)
    utimesSync(uiFile, later, later)
    judgeSays({ tier: "high", type: "audit" })
    await kit.say("ui_c", TASK_LOW)
    const third = event("ui_c", MODEL(undefined))
    await kit.resolve(third)
    assert.equal(third.model.variant, "high", "mtime 变了 -> 重新解析 data_dir=B")
  } finally {
    if (previousLocal === undefined) delete process.env.LOCALAPPDATA
    else process.env.LOCALAPPDATA = previousLocal
    process.env.ROUTER_KIT_T_VARIANTS_FILE = previousOverride ?? stash
    __resetForTest()
  }
})

/* --- 2.0.44 九项改动的回归用例（只新增，不改上面的断言）------------------------------------- */

test("write-keys-filePath-outside-rejected：filePath 越界拒、多键不同目标拒、两键同目标放行", async () => {
  const dir = join(scratch, "write-keys")
  mkdirSync(join(dir, ".router"), { recursive: true })
  const kit = await boot({ directory: dir })
  const write = (input) => () => kit.toolBefore({ agent: "router", tool: "write", sessionID: "ses_keys", input })
  try {
    assert.throws(
      write({ filePath: "notes.js", content: "x" }),
      /无落盘权限/,
      "filePath 指向 .router 之外 -> 越界门认这个键并拒派（旧实现只认 path，整个调用从门里消失）",
    )
    assert.throws(
      write({ path: ".router/ok.md", filePath: ".router/other.md", content: "x" }),
      /路径字段不一致/,
      "两个键解析出不同目标 -> 判不清写哪个文件，拒",
    )
    assert.doesNotThrow(
      write({ path: ".router/same.md", filePath: ".router/same.md", content: "x" }),
      "两个键同目标 -> 去重后只剩一条，放行",
    )
  } finally {
    __resetForTest()
  }
})

test("dep-self-reference-excluded：依赖写本片 -> 放行；「4、5」只把未完成的 5 写进拒派文案", async () => {
  const kit = await boot()
  const selfTable = planned([
    TODO_HEADER,
    TODO_SEP,
    todoRow(1, "甲片", "rt-deep", "plugin/a.js", "B1"),
    todoRow(2, "乙片", "rt-verify", "test/router-kit-t.test.mjs", "B2", "2"),
  ])
  await inFreshCwd("dep-self", selfTable, async () => {
    assert.doesNotThrow(
      () => kit.toolBefore(dispatchOf("ses_dep_self", "rt-verify", "第2片\n可改文件：test/router-kit-t.test.mjs")),
      "依赖列指向本片自己 -> 剔掉这一条后没有依赖，放行（否则这一片永远派不出去）",
    )
  })
  const multiTable = planned([
    TODO_HEADER,
    TODO_SEP,
    todoRow(1, "甲片", "rt-deep", "plugin/a.js", "B1"),
    todoRow(4, "乙片 ✅", "rt-verify", "plugin/b.js", "B2"),
    todoRow(5, "丙片", "rt-verify", "plugin/c.js", "B2"),
    todoRow(6, "丁片", "rt-builder", "plugin/d.js", "B3", "4、5"),
  ])
  await inFreshCwd("dep-self-partial", multiTable, async () => {
    assert.throws(
      () => kit.toolBefore(dispatchOf("ses_dep_multi", "rt-builder", "第6片\n可改文件：plugin/d.js")),
      (error) => {
        assert.match(error.message, /依赖未完成/, "仍有未完成的依赖 -> 拒")
        assert.match(error.message, /#5/, "只列未完成的那一片")
        assert.match(error.message, /丙片/, "点名未完成片的片名")
        assert.doesNotMatch(error.message, /#4/, "已完成的 #4 不进拒派文案")
        return true
      },
    )
  })
})

test("slice-locate-prompt-id-and-inflight-clash：唯一 #N 采用该行、无片号回落第一个未完成、在飞同文件拒 / 不同文件放", async () => {
  const kit = await boot()
  const twoRows = planned([
    TODO_HEADER,
    TODO_SEP,
    todoRow(1, "甲片", "rt-deep", "plugin/one.js", "B1"),
    todoRow(2, "乙片", "rt-deep", "plugin/two.js", "B1"),
  ])
  await inFreshCwd("slice-locate-prompt", twoRows, async () => {
    const sessionID = "ses_slice_prompt"
    kit.toolBefore({
      ...dispatchOf(sessionID, "rt-deep", "第2片\n预算 5 分钟\n可改文件：plugin/two.js"),
      id: "call_slice_p2",
    })
    const [record] = __inflightSnapshotForTest(sessionID)
    assert.equal(record.slice, "乙片", "prompt 点名的 #2 唯一命中一行 -> 采用那一行，不回落")
    assert.equal(record.sliceId, "2", "在飞记录记的是 #2")
  })
  await inFreshCwd("slice-locate-fallback", twoRows, async () => {
    const sessionID = "ses_slice_fallback"
    kit.toolBefore({
      ...dispatchOf(sessionID, "rt-deep", "只读核查，不改文件\n预算 5 分钟\n可改文件：plugin/one.js"),
      id: "call_slice_fb",
    })
    const [record] = __inflightSnapshotForTest(sessionID)
    assert.equal(record.slice, "甲片", "prompt 没有片号 -> 回落第一个未完成行（与旧版行为一致）")
    assert.equal(record.sliceId, "1")
  })
  // 不同批次（B1/B2）-> 批次门不管，只有"同 agent 在飞且文件相交"这道兜底能拦。
  const sameFile = planned([
    TODO_HEADER,
    TODO_SEP,
    todoRow(1, "丙片", "rt-verify", "plugin/shared.js", "B1"),
    todoRow(2, "丁片", "rt-verify", "plugin/shared.js", "B2"),
  ])
  await inFreshCwd("slice-inflight-same", sameFile, async () => {
    const sessionID = "ses_slice_inflight"
    assert.doesNotThrow(
      () =>
        kit.toolBefore({
          ...dispatchOf(sessionID, "rt-verify", "第1片\n预算 5 分钟\n可改文件：plugin/shared.js"),
          id: "call_inflight_1",
        }),
      "先到的那一片放行",
    )
    assert.throws(
      () =>
        kit.toolBefore({
          ...dispatchOf(sessionID, "rt-verify", "第2片\n预算 5 分钟\n可改文件：plugin/shared.js"),
          id: "call_inflight_2",
        }),
      (error) => {
        assert.match(error.message, /撞文件/, "同一份文件正在飞 -> 拒")
        assert.match(error.message, /还在飞/, "文案点名那一片还在飞")
        return true
      },
    )
  })
  const otherFile = planned([
    TODO_HEADER,
    TODO_SEP,
    todoRow(1, "戊片", "rt-verify", "plugin/left.js", "B1"),
    todoRow(2, "己片", "rt-verify", "plugin/right.js", "B2"),
  ])
  await inFreshCwd("slice-inflight-apart", otherFile, async () => {
    const sessionID = "ses_slice_apart"
    assert.doesNotThrow(() =>
      kit.toolBefore({
        ...dispatchOf(sessionID, "rt-verify", "第1片\n预算 5 分钟\n可改文件：plugin/left.js"),
        id: "call_apart_1",
      }),
    )
    assert.doesNotThrow(
      () =>
        kit.toolBefore({
          ...dispatchOf(sessionID, "rt-verify", "第2片\n预算 5 分钟\n可改文件：plugin/right.js"),
          id: "call_apart_2",
        }),
      "同 agent 在飞但可改文件不相交 -> 放行",
    )
  })
})

test("dep-range-and-fullwidth：1-3 展开成 1,2,3、全角 １ 当 1、3-1 判不了放行", async () => {
  const kit = await boot()
  const ranged = planned([
    TODO_HEADER,
    TODO_SEP,
    todoRow(1, "甲片", "rt-deep", "plugin/a.js", "B1"),
    todoRow(2, "乙片", "rt-deep", "plugin/b.js", "B1"),
    todoRow(3, "丙片", "rt-deep", "plugin/c.js", "B1"),
    todoRow(4, "丁片", "rt-builder", "plugin/d.js", "B2", "1-3"),
  ])
  await inFreshCwd("dep-range", ranged, async () => {
    assert.throws(
      () => kit.toolBefore(dispatchOf("ses_dep_range", "rt-builder", "第4片\n可改文件：plugin/d.js")),
      (error) => {
        assert.match(error.message, /依赖未完成/, "1-3 展开成三个依赖，都未完成 -> 拒")
        for (const id of ["#1", "#2", "#3"]) assert.match(error.message, new RegExp(id), `点名 ${id}`)
        return true
      },
    )
  })
  const wide = planned([
    TODO_HEADER,
    TODO_SEP,
    todoRow(1, "甲片", "rt-deep", "plugin/a.js", "B1"),
    todoRow(2, "乙片", "rt-verify", "plugin/b.js", "B2", "１"),
  ])
  await inFreshCwd("dep-fullwidth", wide, async () => {
    assert.throws(
      () => kit.toolBefore(dispatchOf("ses_dep_wide", "rt-verify", "第2片\n可改文件：plugin/b.js")),
      (error) => {
        assert.match(error.message, /依赖未完成/, "全角 １ 归一成 1 后能判：未完成 -> 拒（不归一就只会「判不了」放行）")
        assert.match(error.message, /#1/, "点名 #1")
        return true
      },
    )
  })
  const reversed = planned([
    TODO_HEADER,
    TODO_SEP,
    todoRow(1, "甲片", "rt-deep", "plugin/a.js", "B1"),
    todoRow(2, "乙片", "rt-verify", "plugin/b.js", "B2", "3-1"),
  ])
  await inFreshCwd("dep-reversed", reversed, async () => {
    const logFile = process.env.ROUTER_KIT_T_LOG_FILE
    const before = existsSync(logFile) ? readFileSync(logFile, "utf8").length : 0
    assert.doesNotThrow(
      () => kit.toolBefore(dispatchOf("ses_dep_rev", "rt-verify", "第2片\n可改文件：plugin/b.js")),
      "反序区间解析不出片号 -> 判断不了，放行，绝不死锁",
    )
    const appended = readFileSync(logFile, "utf8").slice(before)
    assert.match(appended, /依赖列「3-1」解析不出片号/, "留一行日志写明是「3-1」判不了")
  })
})

test("todo-fence-ignored：代码块里的示例表不算编排表，围栏外的表照常识别", async () => {
  const kit = await boot()
  const lines = [
    "```",
    TODO_HEADER,
    TODO_SEP,
    todoRow(1, "示例片（贴给用户看的例子）", "rt-verify", "plugin/demo.js", "B1"),
    "```",
    "",
    TODO_HEADER,
    TODO_SEP,
    todoRow(1, "真片", "rt-deep", "plugin/real.js", "B1"),
  ]
  await inFreshCwd("todo-fence", lines, async () => {
    assert.doesNotThrow(
      () => kit.toolBefore(dispatchOf("ses_fence_deep", "rt-deep", "改插件\n可改文件：plugin/real.js")),
      "围栏外那张真表照常识别 -> rt-deep 有行，放行",
    )
    assert.throws(
      () => kit.toolBefore(dispatchOf("ses_fence_verify", "rt-verify", "改测试\n可改文件：plugin/demo.js")),
      /表里没有这一片/,
      "围栏里那行 rt-verify 不算数（算数的话这里会放行）",
    )
  })
})

test("clamp-want-off-ladder-word：want 精确命中梯外词（auto）-> 返回梯内最低档，不是 auto", () => {
  const declared = ["auto", "low", "medium"]
  assert.equal(clampTier("auto", declared), "low", "want=auto 落在梯外 -> 梯内最低档")
  assert.notEqual(clampTier("auto", declared), "auto", "不许把梯外词当 variant 写下去")
  assert.equal(clampTier("auto", ["medium", "auto", "high"]), "medium", "声明顺序不影响：取第一个梯内档")
  assert.equal(clampTier("auto", ["auto"]), "", "声明里一个梯内档都没有 -> 空串（不写 variant）")
})

test("inflight-recover-page-full-no-timer：session.list 满页 -> 不启动零候选 2 分钟计时", async () => {
  const kit = await boot()
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  const realNow = Date.now
  try {
    // 满页（100 条）但没有一条是候选：零候选可能只是没翻到那个子会话，不能按"死了"算。
    kit.ctx.session.list = async ({ parentID }) => ({
      data: Array.from({ length: 100 }, (_, index) => ({
        id: `ses_page_${index}`,
        parentID,
        agent: "rt-verify",
        time: { created: Date.now() },
      })),
    })
    await inFreshCwd("pending-page-full", TODO_OK, async () => {
      const sessionID = "sess-page-full"
      const prompt = "第1片\n预算 5 分钟\n可改文件：plugin/router-kit-t.js"
      kit.toolBefore(dispatchOf(sessionID, "rt-deep", prompt))
      kit.toolAfter({ tool: "subagent", sessionID, id: "call_page", output: "started", input: { agent: "rt-deep", prompt } })
      await waitFor(
        () => logRows().some((row) => String(row.msg ?? "").includes("page full at 100 rows")),
        { label: "page-full recovery verdict" },
      )
      const rows = __inflightSnapshotForTest(sessionID)
      assert.equal(rows.length, 1, "歧义时不动账")
      assert.ok(!Number(rows[0].pendingEmptySince ?? 0), "满页 -> 不记零候选时刻")
      Date.now = () => realNow() + 3 * 60 * 1000
      assert.equal(__inflightCountForTest(sessionID), 1, "没启动 2 分钟计时：过了 3 分钟也不回收，等判死线")
    })
  } finally {
    Date.now = realNow
    delete process.env.ROUTER_KIT_T_PLAN_GATE
    __resetForTest()
  }
})

test("ledger-rewrite-archive-gate：全完成 -> 归档后放行且归档字节一致；未完成 -> 拒且不归档；归档失败 -> 拒；空写 -> 拒", async () => {
  const ledgerOf = (lastPending) =>
    [
      TODO_HEADER,
      TODO_SEP,
      ...Array.from({ length: 20 }, (_, index) =>
        todoRow(
          index + 1,
          index === 19 && lastPending ? "最后一片" : `片${index + 1} ✅`,
          index % 2 === 0 ? "rt-deep" : "rt-verify",
          "plugin/router-kit-t.js",
          "B1",
        ),
      ),
    ].join("\n") + "\n"
  await guardBase("ledger-archive-allow", async ({ dir, abs, kit }) => {
    mkdirSync(dirname(abs), { recursive: true })
    const oldBody = ledgerOf(false)
    writeFileSync(abs, oldBody)
    assert.doesNotThrow(() => guardWrite(kit, "# 新一轮账本\n"), "每一片都已完成 -> 归档后放行整份重写")
    const archiveDir = join(dir, ".router", "archive")
    const files = readdirSync(archiveDir)
    assert.equal(files.length, 1, "只归档一份")
    assert.deepEqual(readFileSync(join(archiveDir, files[0])), Buffer.from(oldBody), "归档内容与旧账本逐字节一致")
    assert.equal(readFileSync(abs, "utf8"), oldBody, "门只读盘：旧账本原样（真正的覆盖由宿主做）")
  })
  await guardBase("ledger-archive-pending", async ({ dir, abs, kit }) => {
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, ledgerOf(true))
    assert.throws(() => guardWrite(kit, "x".repeat(50)), /不能被大幅覆盖/, "还有未完成的片 -> 拒")
    assert.match(
      (() => {
        try {
          guardWrite(kit, "x".repeat(50))
        } catch (error) {
          return error.message
        }
        return ""
      })(),
      /还有 1 片未完成/,
      "文案说清丢的是哪片的进度",
    )
    const archiveDir = join(dir, ".router", "archive")
    assert.equal(existsSync(archiveDir) ? readdirSync(archiveDir).length : 0, 0, "拒的时候不许归档")
  })
  await guardBase("ledger-archive-failed", async ({ dir, abs, kit }) => {
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, ledgerOf(false))
    writeFileSync(join(dir, ".router", "archive"), "占住这个名字，让归档目录建不出来")
    assert.throws(() => guardWrite(kit, "# 重写\n"), /旧内容归档失败/, "归档写不出去 -> 宁可拒，不丢历史")
    assert.equal(readFileSync(abs, "utf8"), ledgerOf(false), "被拒时旧账本一字节没动")
  })
  await guardBase("ledger-archive-empty", async ({ dir, abs, kit }) => {
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, ledgerOf(false))
    assert.throws(() => guardWrite(kit, "  \n\t "), /账本不能清空/, "空写 -> 拒")
  })
})

test("stale-record-null-tier：stale 分支投影不出梯内档 -> 决策记录写 null，不是空串", async () => {
  process.env.ROUTER_KIT_T_CONFIG = join(scratch, "judge.json")
  process.env.ROUTER_KIT_OPENCODE_DIR = join(scratch, "no-opencode-config")
  let release
  const gate = new Promise((res) => {
    release = res
  })
  let callNo = 0
  globalThis.fetch = async () => {
    callNo += 1
    if (callNo === 1) {
      await gate // 旧那一轮的判定挂住，等新一轮先落地
      return reply({ tier: "xhigh", type: "audit" })
    }
    return reply({ tier: "low", type: "chat" })
  }
  const kit = await boot()
  try {
    await kit.say("s_null_tier", TASK_LOW)
    // 旧那一轮的声明只有梯外词 auto：投影最新 applied 时 clampTier 返回 ""，没有可写的档位。
    const staleModel = { providerID: "example", id: "deepseek-v4-pro", variants: ["auto"], variant: "default" }
    const evA = event("s_null_tier", staleModel)
    const pendingA = kit.resolve(evA)
    await kit.say("s_null_tier", TASK_FOLLOWUP)
    const evB = event("s_null_tier", MODEL(["low"]))
    await kit.resolve(evB)
    release()
    await pendingA
    const row = lastDecision()
    assert.equal(row.source, "stale", "落后的一轮按 stale 落账")
    assert.equal(row.tier, null, "投影不出梯内档 -> tier 写 null（空串会冒充一个档位）")
    assert.equal(row.raw_tier, "xhigh", "raw_tier 仍是判官给的原值")
    assert.equal(evA.model.variant, "default", "请求保持原样，不写空 variant")
  } finally {
    __resetForTest()
  }
})

/* =============================================================================================
 * 2.0.44：依赖成环放行 + 依赖列中文连接词剥离
 * 环是互等死锁：按「依赖未完成」拒派会让整环一片都派不出去，所以环上各片都没完成时只 warn 放行。
 * 依赖列写成句子（见 #2 / 1 完成后再派 / #1 和 #2）时，连接词不该把整格判成「解析不出」。
 * ============================================================================================= */

/** 依赖列填 depCell 的三片表（1/2/3 都未完成）；派 rt-verify 那一片。 */
const depTable = (depCell) =>
  planned([
    TODO_HEADER,
    TODO_SEP,
    todoRow(1, "待办片", "rt-deep", "plugin/a.js", "B1"),
    todoRow(2, "待办片二", "rt-locator", "plugin/b.js", "B2"),
    todoRow(3, "补插件测试", "rt-verify", "test/router-kit-t.test.mjs", "B3", depCell),
  ])

test("dep-cycle①：A→B→A 且环上各片都未完成 -> 放行 + warn 点名环，不拒派", async () => {
  const kit = await boot()
  const logFile = process.env.ROUTER_KIT_T_LOG_FILE
  const before = existsSync(logFile) ? readFileSync(logFile, "utf8").length : 0
  const table = planned([
    TODO_HEADER,
    TODO_SEP,
    todoRow(1, "改插件门", "rt-deep", "plugin/a.js", "B1", "#2"),
    todoRow(2, "补插件测试", "rt-verify", "test/router-kit-t.test.mjs", "B2", "#1"),
  ])
  try {
    await inFreshCwd("dep-cycle", table, async () => {
      assert.doesNotThrow(
        () => kit.toolBefore({ agent: "router", tool: "subagent", input: { agent: "rt-verify", prompt: WITH_FILES } }),
        "成环是互等死锁：必须放行，不许把两片一起锁死",
      )
    })
    const appended = readFileSync(logFile, "utf8").slice(before)
    assert.match(appended, /依赖成环：#2 -> #1 -> #2/, "warn 要点名环上的片号顺序（从本片起算）")
    assert.doesNotMatch(appended, /依赖未完成/, "成环不许再走拒派这条路")
  } finally {
    __resetForTest()
  }
})

/* ---------------------------------------------------------------------------------------------
 * worker session segmentation: a child crossing the configured context ratio gets one durable
 * stop-and-write-progress instruction; parent sessions and short sessions remain untouched.
 * ------------------------------------------------------------------------------------------- */
test("worker 续段：子会话超比例注入一次，router/低比例/关闭/缺 API 均不注入且不抛", async () => {
  const previous = process.env.ROUTER_KIT_T_SEGMENT_RATIO
  const run = async ({ id, tokens, parentID, ratio, noPut = false }) => {
    process.env.ROUTER_KIT_T_SEGMENT_RATIO = ratio
    const kit = await boot({ sessions: [{ id, tokens, parentID }], noSegmentPut: noPut })
    const prompt = () => kit.say(id, "continue work", { model: { limit: { context: 1000 } } })
    await prompt()
    return { kit, prompt }
  }
  try {
    const high = await run({ id: "segment-child-once", tokens: 600, parentID: "router-parent", ratio: "0.5" })
    assert.equal(high.kit.segmentCalls.length, 1, "子会话超 0.5 注入一次")
    assert.equal(high.kit.segmentCalls[0].key, "router-kit-t-segment")
    assert.match(high.kit.segmentCalls[0].value, /progress 文件.*停止.*新会话/)
    await high.prompt()
    assert.equal(high.kit.segmentCalls.length, 1, "同一会话再次调用不重复注入")

    const router = await run({ id: "segment-router", tokens: 900, ratio: "0.5" })
    assert.equal(router.kit.segmentCalls.length, 0, "无 parentID 且非 inflight 子会话不注入")

    const low = await run({ id: "segment-low", tokens: 400, parentID: "router-parent", ratio: "0.5" })
    assert.equal(low.kit.segmentCalls.length, 0, "低于阈值不注入")

    const disabled = await run({ id: "segment-off", tokens: 900, parentID: "router-parent", ratio: "0" })
    assert.equal(disabled.kit.segmentCalls.length, 0, "ratio=0 关闭")

    const missing = await run({ id: "segment-no-put", tokens: 900, parentID: "router-parent", ratio: "0.5", noPut: true })
    assert.doesNotThrow(() => missing.prompt(), "entry.put 缺失不应抛出")
    await missing.prompt()
    assert.equal(missing.kit.segmentCalls.length, 0)
  } finally {
    if (previous === undefined) delete process.env.ROUTER_KIT_T_SEGMENT_RATIO
    else process.env.ROUTER_KIT_T_SEGMENT_RATIO = previous
  }
})

test("dep-connector①：依赖列「见 #2」-> 解析出 #2，照常拒派", async () => {
  const kit = await boot()
  try {
    await inFreshCwd("dep-connector-see", depTable("见 #2"), async () => {
      assert.throws(
        () => kit.toolBefore({ agent: "router", tool: "subagent", input: { agent: "rt-verify", prompt: WITH_FILES } }),
        (error) => {
          assert.match(error.message, /^未派活（门拒绝，任务未开始）：依赖未完成：/, "「见 #2」应是真依赖")
          assert.match(error.message, /#2(?!\d)/, "「见 #2」要解析出片号 2")
          return true
        },
      )
    })
  } finally {
    __resetForTest()
  }
})

test("dep-connector②：依赖列「1 完成后再派」-> 解析出 #1，照常拒派", async () => {
  const kit = await boot()
  try {
    await inFreshCwd("dep-connector-then", depTable("1 完成后再派"), async () => {
      assert.throws(
        () => kit.toolBefore({ agent: "router", tool: "subagent", input: { agent: "rt-verify", prompt: WITH_FILES } }),
        (error) => {
          assert.match(error.message, /^未派活（门拒绝，任务未开始）：依赖未完成：/, "「完成/后/再/派」是连接词，不该把整格判成解析不出")
          assert.match(error.message, /#1(?!\d)/, "「1 完成后再派」要解析出片号 1")
          return true
        },
      )
    })
  } finally {
    __resetForTest()
  }
})

test("dep-connector③：依赖列「#1 和 #2」-> 解析出 #1、#2 两片，照常拒派", async () => {
  const kit = await boot()
  try {
    await inFreshCwd("dep-connector-and", depTable("#1 和 #2"), async () => {
      assert.throws(
        () => kit.toolBefore({ agent: "router", tool: "subagent", input: { agent: "rt-verify", prompt: WITH_FILES } }),
        (error) => {
          assert.match(error.message, /^未派活（门拒绝，任务未开始）：依赖未完成：/, "「和」是连接词，不该拦住解析")
          assert.match(error.message, /#1(?!\d)/, "「#1 和 #2」要解析出片号 1")
          assert.match(error.message, /#2(?!\d)/, "「#1 和 #2」要解析出片号 2")
          return true
        },
      )
    })
  } finally {
    __resetForTest()
  }
})

/* =============================================================================================
 * 2.0.45 回归：插件近期四项改动各一条
 *   ① 空页不算零候选（不启动 2 分钟计时），只有 0 < rows < limit 才计时；
 *   ② 归档目录同前缀只留最近 20 份（归档一次后最旧的那份被删，别的前缀不动）；
 *   ③ plan.md 整份覆盖：旧 >= 512 字节 -> 归档后放行（字节一致），旧 < 512 不归档，归档失败仍拒；
 *   ④ 未开 ROUTER_KIT_T_LOG 时，连续两轮判定只出现一次「决策流水未开」提示。
 * ============================================================================================= */

test("inflight-empty-page-no-timer：空页不启动零候选 2 分钟计时；非空未满页才计时", async () => {
  const kit = await boot()
  process.env.ROUTER_KIT_T_PLAN_GATE = "0"
  const realNow = Date.now
  try {
    // ① 空页：rows.length === 0 时既可能是延迟、也可能是 list 异常，不能按"派活被拒"去计时。
    await inFreshCwd("pending-empty-page", TODO_OK, async () => {
      kit.ctx.session.list = async () => ({ data: [] })
      const sessionID = "sess-empty-page"
      const prompt = "第1片\n预算 5 分钟\n可改文件：plugin/router-kit-t.js"
      kit.toolBefore(dispatchOf(sessionID, "rt-deep", prompt))
      kit.toolAfter({ tool: "subagent", sessionID, id: "call_empty_page", output: "started", input: { agent: "rt-deep", prompt } })
      await waitFor(
        () => logRows().some((row) => String(row.msg ?? "").includes("empty page -> no empty-timer")),
        { label: "empty-page recovery verdict" },
      )
      const rows = __inflightSnapshotForTest(sessionID)
      assert.equal(rows.length, 1, "空页不动账")
      assert.ok(!Number(rows[0].pendingEmptySince ?? 0), "空页 -> 不记零候选时刻（不启动计时）")
      Date.now = () => realNow() + 3 * 60 * 1000
      assert.equal(__inflightCountForTest(sessionID), 1, "没启动 2 分钟计时：过了 3 分钟也不回收，等判死线")
      Date.now = realNow
    })
    // ② 对照：0 < rows.length < limit，看见了别的新会话却没有本片 -> 这才算零候选，记时刻。
    await inFreshCwd("pending-empty-page-control", TODO_OK, async () => {
      kit.ctx.session.list = async ({ parentID }) => ({
        data: [{ id: "ses_empty_other", parentID, agent: "rt-other", time: { created: Date.now() } }],
      })
      const sessionID = "sess-empty-page-control"
      const prompt = "第1片\n预算 5 分钟\n可改文件：plugin/router-kit-t.js"
      kit.toolBefore(dispatchOf(sessionID, "rt-deep", prompt))
      kit.toolAfter({ tool: "subagent", sessionID, id: "call_empty_control", output: "started", input: { agent: "rt-deep", prompt } })
      await waitFor(() => Number(__inflightSnapshotForTest(sessionID)[0]?.pendingEmptySince ?? 0) > 0, {
        label: "one-row page zero-candidate stamp",
      })
      assert.equal(__inflightCountForTest(sessionID), 1, "刚记下时刻：还在 2 分钟宽限里，不许回收")
    })
  } finally {
    Date.now = realNow
    delete process.env.ROUTER_KIT_T_PLAN_GATE
    __resetForTest()
  }
})

test("archive-prune-keeps-20：归档目录同前缀只留最近 20 份，最旧的被删、plan-*.md 不受影响", async () => {
  // 预置 21 份 todo-*.md（时间戳递增，字典序即时间序）+ 1 份 plan-*.md（对照）。
  const preexistingTodo = Array.from({ length: 21 }, (_, index) => `todo-20200101-0000${String(index + 1).padStart(2, "0")}.md`)
  const oldest = preexistingTodo[0]
  const secondOldest = preexistingTodo[1]
  const newestPre = preexistingTodo[preexistingTodo.length - 1]
  const planFile = "plan-20200101-000001.md"
  const ledgerOf = () =>
    [
      TODO_HEADER,
      TODO_SEP,
      ...Array.from({ length: 20 }, (_, index) =>
        todoRow(index + 1, `片${index + 1} ✅`, index % 2 === 0 ? "rt-deep" : "rt-verify", "plugin/router-kit-t.js", "B1"),
      ),
    ].join("\n") + "\n"
  await guardBase("archive-prune", async ({ dir, abs, kit }) => {
    const archiveDir = join(dir, ".router", "archive")
    mkdirSync(archiveDir, { recursive: true })
    for (const name of preexistingTodo) writeFileSync(join(archiveDir, name), `旧归档 ${name}\n`)
    writeFileSync(join(archiveDir, planFile), "旧 plan 归档\n")
    mkdirSync(dirname(abs), { recursive: true })
    const oldBody = ledgerOf()
    writeFileSync(abs, oldBody)
    // 全完成 -> 写入一份新归档 -> 同前缀 22 份收窄到 20 份。
    assert.doesNotThrow(() => guardWrite(kit, "# 新一轮账本\n"), "全完成 -> 归档后放行")
    const todoNames = readdirSync(archiveDir).filter((name) => /^todo-\d{8}-\d{6}(-\d+)?\.md$/.test(name))
    assert.equal(todoNames.length, 20, `同前缀只留最近 20 份，实际：${todoNames.length}`)
    assert.equal(existsSync(join(archiveDir, oldest)), false, "最旧的一份被删")
    assert.equal(existsSync(join(archiveDir, secondOldest)), false, "留下的正好是最近 20 份（次旧的也出局）")
    assert.equal(existsSync(join(archiveDir, newestPre)), true, "预置里最新的那份仍在")
    const fresh = todoNames.filter((name) => !preexistingTodo.includes(name))
    assert.equal(fresh.length, 1, "本次归档落了一份新文件")
    assert.deepEqual(readFileSync(join(archiveDir, fresh[0])), Buffer.from(oldBody), "新归档内容与旧账本逐字节一致")
    assert.deepEqual(readdirSync(archiveDir).filter((name) => name.startsWith("plan-")), [planFile], "plan-*.md 不受 todo 的保留策略影响")
  })
})

test("plan-rewrite-archives：旧 plan >= 512 字节 -> 归档后放行且字节一致；< 512 不归档；归档失败仍拒", async () => {
  const PLAN_PATH = ".router/sessions/ses_guard/plan.md"
  const planFiles = (dir) => {
    const archiveDir = join(dir, ".router", "archive")
    return existsSync(archiveDir)
      ? readdirSync(archiveDir).filter((name) => /^plan-\d{8}-\d{6}(-\d+)?\.md$/.test(name))
      : []
  }
  await guardBase("plan-rewrite-archives", async ({ dir, kit }) => {
    const planAbs = join(dir, ".router", "sessions", "ses_guard", "plan.md")
    mkdirSync(dirname(planAbs), { recursive: true })
    // ① 旧 plan 够大（>= 512 字节）：整份覆盖先归档，归档成功即放行。
    const oldPlan = `# 计划\n\n${"一段旧计划正文。".repeat(60)}\n`
    assert.ok(Buffer.byteLength(oldPlan, "utf8") >= 512, "前提：旧 plan 至少 512 字节")
    writeFileSync(planAbs, oldPlan)
    assert.doesNotThrow(() => guardWrite(kit, "# 全新的计划\n", PLAN_PATH), "旧 plan 已归档 -> 整份覆盖放行")
    const archived = planFiles(dir)
    assert.equal(archived.length, 1, "归档一份 plan-*.md")
    assert.deepEqual(readFileSync(join(dir, ".router", "archive", archived[0])), Buffer.from(oldPlan), "归档内容与旧 plan 逐字节一致")
    assert.equal(readFileSync(planAbs, "utf8"), oldPlan, "门只读盘：旧 plan 原样（覆盖由宿主做）")
    // ② 旧 plan < 512 字节：谈不上丢历史，不归档，交回原有字节比例判定（这里放行）。
    if (existsSync(join(dir, ".router", "archive", archived[0]))) unlinkSync(join(dir, ".router", "archive", archived[0]))
    const tinyPlan = "# 计划\n两行\n"
    assert.ok(Buffer.byteLength(tinyPlan, "utf8") < 512, "前提：旧 plan 小于 512 字节")
    writeFileSync(planAbs, tinyPlan)
    assert.doesNotThrow(() => guardWrite(kit, "# 全新的计划（短）\n", PLAN_PATH), "短 plan 走原判定，不拦")
    assert.deepEqual(planFiles(dir), [], "旧 plan < 512 字节 -> 不归档")
    // ③ 归档写不出去：宁可拒，不丢历史。
    writeFileSync(planAbs, oldPlan)
    rmSync(join(dir, ".router", "archive"), { recursive: true, force: true })
    writeFileSync(join(dir, ".router", "archive"), "占住这个名字，让归档目录建不出来")
    assert.throws(() => guardWrite(kit, "# 全新的计划\n", PLAN_PATH), /旧内容归档失败/, "归档失败 -> 拒")
    assert.equal(readFileSync(planAbs, "utf8"), oldPlan, "被拒时旧 plan 一字节没动")
    if (existsSync(join(dir, ".router", "archive"))) unlinkSync(join(dir, ".router", "archive"))
  })
})

test("warnOnce：同进程 key 去重，进程启动时间戳变化后重新告警", () => {
  const unique = `warn-once-f1-${Date.now()}`
  const before = warningsMentioning(unique).length
  assert.equal(__warnOnceForTest(unique, unique, 100), true)
  assert.equal(__warnOnceForTest(unique, unique, 100), false)
  assert.equal(__warnOnceForTest(unique, unique, 200), true, "新进程启动时间戳形成新去重组")
  assert.equal(warningsMentioning(unique).length - before, 2)
})

test("experimental.idle 子会话 empty-run：空回复告警、开关可关、缺字段 fail-open", async () => {
  const previous = process.env.ROUTER_KIT_T_EMPTY_RUN_TOKENS
  delete process.env.ROUTER_KIT_T_EMPTY_RUN_TOKENS
  try {
    const kit = await boot({ directory: join(scratch, "empty-run-detector") })
    const idlePayload = (sessionID, messages) => ({
      sessionID,
      parentID: "empty-run-parent",
      background: [],
      messages,
    })
    const assistant = (tokens_out, parts = [], content = "") => ({
      role: "assistant",
      tokens_out,
      content,
      parts,
    })
    kit.idle(idlePayload("empty-run-hit", [assistant(0)]))
    await flush()
    assert.deepEqual(
      kit.syntheticCalls.filter((row) => row.sessionID === "empty-run-parent").map((row) => row.text),
      ["该片空回复（empty-reply）：无 assistant 输出也无工具调用，疑似模型或宿主不可用，请检查该 worker 的模型链"],
      "命中条件后向父会话告警一次",
    )
    kit.idle(idlePayload("empty-run-hit", [assistant(0)]))
    await flush()
    assert.equal(kit.syntheticCalls.filter((row) => row.sessionID === "empty-run-parent").length, 1, "同一子会话只告警一次")
    const warningCount = kit.syntheticCalls.length
    kit.idle(idlePayload("empty-run-content", [assistant(1, [], "has output")]))
    kit.idle(idlePayload("empty-run-tokens", [assistant(1)]))
    kit.idle(idlePayload("empty-run-tool", [assistant(1, [{ type: "tool-call", text: "" }])]))
    process.env.ROUTER_KIT_T_EMPTY_RUN_TOKENS = "0"
    kit.idle(idlePayload("empty-run-disabled", [assistant(0)]))
    assert.equal(kit.syntheticCalls.length, warningCount, "非空跑及阈值 0 均不告警")
    delete process.env.ROUTER_KIT_T_EMPTY_RUN_TOKENS
    assert.doesNotThrow(() => kit.idle({ sessionID: "empty-run-missing", parentID: "empty-run-parent" }))
    await flush()
    assert.equal(kit.syntheticCalls.length, warningCount, "缺字段只跳过，不告警")
    const newLines = readFileSync(process.env.ROUTER_KIT_T_LOG_FILE, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line))
    assert.ok(newLines.some((row) => String(row.msg).includes("lacks assistant tokens/content")), "缺字段留下跳过日志")
  } finally {
    if (previous === undefined) delete process.env.ROUTER_KIT_T_EMPTY_RUN_TOKENS
    else process.env.ROUTER_KIT_T_EMPTY_RUN_TOKENS = previous
    __resetForTest()
  }
})

test("empty-reply progress 与 inflight：默认 idle 后可见但不占并发槽，不误标成功", async () => {
  const names = ["ROUTER_KIT_T_EMPTY_RUN_TOKENS", "ROUTER_KIT_T_IDLE_RELEASE", "ROUTER_KIT_T_AUTO_PROGRESS", "ROUTER_KIT_T_MAX_PARALLEL"]
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]))
  for (const name of names) delete process.env[name]
  process.env.ROUTER_KIT_T_AUTO_PROGRESS = "0"
  process.env.ROUTER_KIT_T_MAX_PARALLEL = "1"
  try {
    const kit = await boot()
    await inFreshCwd("empty-reply-record", TODO_OK, async ({ dir }) => {
      const parent = "empty-record-parent"
      const child = "ses_empty_record"
      await dispatchedChild(kit, parent, "empty-record-1", child)
      const initial = __inflightSnapshotForTest(parent)[0]
      assert.ok(initial.sliceId, "前提：能定位本片")
      assert.equal(JSON.parse(kit.tool("router_inflight").execute({}, { sessionID: parent }).content).inflight[0].lastReport, null)
      const jsonl = join(dir, ".router", "sessions", parent, "progress", `${initial.sliceId}.prog.jsonl`)
      mkdirSync(dirname(jsonl), { recursive: true })
      writeFileSync(jsonl, `${JSON.stringify({ ts: "2026-01-01T00:00:00.000Z", event: "prior" })}\n`)
      const payload = { sessionID: child, parentID: parent, background: [], status: "completed", messages: [{ role: "assistant", tokens_out: 0, content: "", parts: [] }] }
      kit.idle(payload)
      const rows = __inflightSnapshotForTest(parent)
      assert.equal(rows.length, 1, "默认 idle 后保留失败记录供查询")
      assert.equal(rows[0].lastReport, "empty-reply")
      const readEvents = () => readFileSync(jsonl, "utf8").trim().split("\n").map((line) => JSON.parse(line))
      assert.deepEqual(readEvents().map((row) => row.event), ["prior", "empty-reply"], "关闭工具活动进度时仍追加失败事件，不覆盖原记录")
      assert.ok(Number.isFinite(Date.parse(readEvents()[1].ts)), "事件带有效时间戳")
      assert.equal(JSON.parse(kit.tool("router_inflight").execute({}, { sessionID: parent }).content).inflight[0].lastReport, "empty-reply")
      assert.equal(JSON.parse(kit.tool("router_inflight").execute({}, { sessionID: parent }).content).inflight[0].released, true)
      assert.equal(__inflightCountForTest(parent), 0, "失败留档但释放并发槽")
      assert.doesNotMatch(readFileSync(join(dir, ".router", "sessions", parent, "todo.md"), "utf8"), /改门路径判定 ✅/, "空回复不能按 completed 误标成功")
      kit.idle(payload)
      assert.equal(readEvents().length, 2, "重复 idle 不重复记失败事件")
      kit.idle({ ...payload, messages: [{ role: "assistant", tokens_out: 1, content: "后到的旧事件", parts: [] }] })
      assert.doesNotMatch(readFileSync(join(dir, ".router", "sessions", parent, "todo.md"), "utf8"), /改门路径判定 ✅/, "已结束记录不受后续事件误标")
      await flush()
      assert.ok(!kit.syntheticCalls.some((row) => row.sessionID === parent && /判断是重派还是继续/.test(row.text)), "失败不得附带重派建议")
      // 本用例验的是在飞账（不是"空回执不重派"那道门）：同片在同父会话里还留过一次 empty-reply 标记，
      // 不解除就会被新门拒掉。真实用户改完模型 / 等 30 分钟后也是同样一条路。
      __emptyReplyForTest.clear()
      await dispatchedChild(kit, parent, "empty-record-2", "ses_empty_record_next")
      const listed = JSON.parse(kit.tool("router_inflight").execute({}, { sessionID: parent }).content).inflight
      assert.equal(listed.find((row) => row.childSessionID === child)?.lastReport, "empty-reply")
      assert.equal(listed.find((row) => row.childSessionID === "ses_empty_record_next")?.lastReport, null)
    })
  } finally {
    for (const name of names) {
      if (previous[name] === undefined) delete process.env[name]
      else process.env[name] = previous[name]
    }
    __resetForTest()
  }
})

test("empty-reply progress：无编排表按子会话留档，重复 idle 去重", async () => {
  const previous = process.env.ROUTER_KIT_T_EMPTY_RUN_TOKENS
  delete process.env.ROUTER_KIT_T_EMPTY_RUN_TOKENS
  try {
    const kit = await boot()
    await inFreshCwd("empty-reply-no-slice", undefined, async ({ dir }) => {
      const parent = "empty-no-slice-parent"
      const child = "ses_empty_no_slice"
      await dispatchedChild(kit, parent, "no-slice", child)
      assert.equal(__inflightSnapshotForTest(parent)[0].sliceId, "")
      const idle = { sessionID: child, parentID: parent, background: [], messages: [{ info: { role: "assistant", tokens: { output: 0 } }, parts: [] }] }
      kit.idle(idle)
      kit.idle(idle)
      const file = join(dir, ".router", "sessions", parent, "progress", `${child}.prog.jsonl`)
      const rows = readFileSync(file, "utf8").trim().split("\n").map((row) => JSON.parse(row))
      assert.deepEqual(rows.map((row) => row.event), ["empty-reply"])
      assert.equal(__inflightSnapshotForTest(parent)[0].progressFile, file)
      assert.equal(__inflightCountForTest(parent), 0)
    })
  } finally {
    if (previous === undefined) delete process.env.ROUTER_KIT_T_EMPTY_RUN_TOKENS
    else process.env.ROUTER_KIT_T_EMPTY_RUN_TOKENS = previous
    __resetForTest()
  }
})

test("empty-reply progress：写盘失败不影响记录和槽释放", async () => {
  const previous = process.env.ROUTER_KIT_T_EMPTY_RUN_TOKENS
  delete process.env.ROUTER_KIT_T_EMPTY_RUN_TOKENS
  try {
    const kit = await boot()
    await inFreshCwd("empty-reply-write-fail", TODO_OK, async ({ dir }) => {
      const parent = "empty-write-fail-parent"
      const child = "ses_empty_write_fail"
      await dispatchedChild(kit, parent, "write-fail", child)
      writeFileSync(join(dir, ".router", "sessions", parent, "progress"), "占住目录名")
      assert.doesNotThrow(() => kit.idle({ sessionID: child, parentID: parent, background: [], messages: [{ role: "assistant", tokens_out: 0, content: "", parts: [] }] }))
      assert.equal(__inflightSnapshotForTest(parent)[0].lastReport, "empty-reply")
      assert.equal(__inflightCountForTest(parent), 0)
      assert.match(readFileSync(process.env.ROUTER_KIT_T_LOG_FILE, "utf8"), /empty-run progress append failed/)
    })
  } finally {
    if (previous === undefined) delete process.env.ROUTER_KIT_T_EMPTY_RUN_TOKENS
    else process.env.ROUTER_KIT_T_EMPTY_RUN_TOKENS = previous
    __resetForTest()
  }
})

test("empty-reply progress：任意 tokens、正文或 tool part 均不标记；无在飞记录不新建", async () => {
  const previous = process.env.ROUTER_KIT_T_EMPTY_RUN_TOKENS
  delete process.env.ROUTER_KIT_T_EMPTY_RUN_TOKENS
  try {
    const kit = await boot()
    for (const [label, assistant] of [
      ["tokens", { role: "assistant", tokens_out: 1, content: "", parts: [] }],
      ["content", { role: "assistant", tokens_out: 0, content: "有正文", parts: [] }],
      ["tool", { role: "assistant", tokens_out: 0, content: "", parts: [{ type: "tool-call" }] }],
      ["part-content", { role: "assistant", tokens_out: 0, content: "", parts: [{ type: "text", text: "有正文" }] }],
      ["content-tool", { role: "assistant", tokens_out: 0, content: [{ type: "tool" }], parts: [] }],
      ["string-content", { role: "assistant", tokens_out: 0, content: "有正文" }],
    ]) {
      await inFreshCwd(`empty-reply-normal-${label}`, TODO_OK, async ({ dir }) => {
        const parent = `empty-normal-${label}`
        const child = `ses_empty_normal_${label}`
        await dispatchedChild(kit, parent, `normal-${label}`, child)
        const record = __inflightSnapshotForTest(parent)[0]
        kit.idle({ sessionID: child, parentID: parent, background: [child], messages: [assistant] })
        assert.equal(__inflightSnapshotForTest(parent)[0].lastReport, undefined, `${label} 不标记`)
        assert.equal(JSON.parse(kit.tool("router_inflight").execute({}, { sessionID: parent }).content).inflight[0].lastReport, null)
        assert.equal(existsSync(join(dir, ".router", "sessions", parent, "progress", `${record.sliceId}.prog.jsonl`)), false)
      })
    }
    await inFreshCwd("empty-reply-untracked", undefined, async ({ dir }) => {
      const parent = "empty-untracked-parent"
      const child = "ses_empty_untracked"
      kit.idle({ sessionID: child, parentID: parent, background: [], messages: [{ role: "assistant", tokens_out: 0, content: "", parts: [] }] })
      assert.deepEqual(__inflightSnapshotForTest(parent), [], "没有在飞记录时不创建")
      const file = join(dir, ".router", "sessions", parent, "progress", `${child}.prog.jsonl`)
      assert.equal(JSON.parse(readFileSync(file, "utf8").trim()).event, "empty-reply")
    })
  } finally {
    if (previous === undefined) delete process.env.ROUTER_KIT_T_EMPTY_RUN_TOKENS
    else process.env.ROUTER_KIT_T_EMPTY_RUN_TOKENS = previous
    __resetForTest()
  }
})

test("empty-reply inflight：后台运行时不标空，结束后标空并阻止同片重派", async () => {
  const previous = process.env.ROUTER_KIT_T_EMPTY_RUN_TOKENS
  delete process.env.ROUTER_KIT_T_EMPTY_RUN_TOKENS
  try {
    const kit = await boot()
    await inFreshCwd("empty-reply-recovered", TODO_OK, async ({ dir }) => {
      const parent = "empty-recovered-parent"
      const child = "ses_empty_recovered"
      writeScopedTodo(parent, TODO_OK)
      const todo = join(dir, ".router", "sessions", parent, "todo.md")
      const before = readFileSync(todo, "utf8")
      await dispatchedChild(kit, parent, "recovered", child)
      const record = __inflightSnapshotForTest(parent)[0]
      const messages = (tokens, content) => [{ role: "assistant", tokens_out: tokens, content, parts: [] }]
      const payload = { sessionID: child, parentID: parent, status: "completed", messages: messages(0, "") }
      kit.idle({ ...payload, background: [child] })
      assert.equal(__inflightSnapshotForTest(parent)[0].lastReport, undefined, "后台运行时不标空")
      assert.equal(__inflightCountForTest(parent), 1, "后台工作仍活跃，不释放")
      assert.equal(readFileSync(todo, "utf8"), before, "后台运行时不误勾账本")
      const progress = join(dir, ".router", "sessions", parent, "progress", `${record.sliceId}.prog.jsonl`)
      assert.equal(existsSync(progress), false, "后台运行时不写空回执事件")
      kit.idle({ ...payload, background: [] })
      assert.equal(__inflightSnapshotForTest(parent)[0].lastReport, "empty-reply", "结束后标空")
      assert.equal(__inflightCountForTest(parent), 0, "结束后释放并发槽")
      assert.equal(readFileSync(todo, "utf8"), before, "空回执结束不误勾账本")
      const rows = readFileSync(progress, "utf8").trim().split("\n").map((row) => JSON.parse(row))
      assert.equal(rows.filter((row) => row.event === "empty-reply").length, 1)
      const prompt = "[exec] 第一片：改门路径判定\n可改文件：plugin/router-kit-t.js\n预算 4 分钟"
      assert.throws(() => kit.toolBefore(dispatchOf(parent, "rt-deep", prompt)), /empty-reply/, "结束后同片防重派仍生效")
    })
  } finally {
    if (previous === undefined) delete process.env.ROUTER_KIT_T_EMPTY_RUN_TOKENS
    else process.env.ROUTER_KIT_T_EMPTY_RUN_TOKENS = previous
    __resetForTest()
  }
})

/* ---------------------------------------------------------------------------------------------
 * 空回执不重派：同父会话 + 同片上一次以 empty-reply 结束 -> 下一次原样重派直接被拒，30 分钟后解除。
 *
 * 关联键是 (parentSessionID, sliceId)，片号取门链里那个 locator 定位到的那一行（与撞文件门 / 依赖门
 * 读的是同一份结果）。`warnEmptyChildRun` 打标记那条路由上面那组 idle 用例覆盖；这一组只验门的判定，
 * 标记通过 __emptyReplyForTest 直接打 —— 否则每条断言都要先摆一遍 idle payload，把门的判据淹掉。
 * ------------------------------------------------------------------------------------------- */
test("空回执门①：同 parent + 同片上次 empty-reply -> 硬门与 preflight 都拒，文案点名 empty-reply", async () => {
  const kit = await boot()
  try {
    await inFreshCwd("empty-retry-block", TODO_OK, async () => {
      const sessionID = "empty-retry-block"
      writeScopedTodo(sessionID, TODO_OK)
      const prompt = "[exec] 第一片：改门路径判定\n可改文件：plugin/router-kit-t.js\n预算 4 分钟"
      __emptyReplyForTest.mark(sessionID, "1", "rt-builder")
      assert.throws(() => kit.toolBefore(dispatchOf(sessionID, "rt-deep", prompt)), /empty-reply/, "同片原样重派被拒")
      const pre = preflightOf(kit, sessionID, { agent: "rt-deep", prompt })
      assert.equal(pre.ok, false, "preflight 也拒（判据与硬门同源）")
      assert.match(pre.rejection, /empty-reply/, "拒绝理由点名空回执")
      assert.match(pre.rejection, /30 分钟后自动解除/, "拒绝文案给出解除条件")
      assert.equal(__inflightCountForTest(sessionID), 0, "被拒的那次没占并行槽")
    })
  } finally {
    __resetForTest()
  }
})

test("空回执门②：同 parent 的别的片不受影响（换片放行）", async () => {
  const kit = await boot()
  try {
    await inFreshCwd("empty-retry-other-slice", TODO_OK, async () => {
      const sessionID = "empty-retry-other-slice"
      writeScopedTodo(sessionID, TODO_OK)
      const other = { agent: "rt-verify", prompt: "补测试\n可改文件：test/*.mjs\n预算 4 分钟" }
      __emptyReplyForTest.mark(sessionID, "1", "rt-builder")
      assert.equal(preflightOf(kit, sessionID, other).ok, true, "#1 空回执不牵连 #2")
      assert.doesNotThrow(() => kit.toolBefore(dispatchOf(sessionID, other.agent, other.prompt)), "换片照常派出去")
      assert.equal(__inflightCountForTest(sessionID), 1, "换片真派 = 占一格")
    })
  } finally {
    __resetForTest()
  }
})

test("空回执门③：标记超过 30 分钟自动解除", async () => {
  const kit = await boot()
  try {
    await inFreshCwd("empty-retry-expired", TODO_OK, async () => {
      const sessionID = "empty-retry-expired"
      writeScopedTodo(sessionID, TODO_OK)
      const prompt = "[exec] 第一片：改门路径判定\n可改文件：plugin/router-kit-t.js\n预算 4 分钟"
      __emptyReplyForTest.mark(sessionID, "1", "rt-builder")
      assert.equal(__emptyReplyForTest.age(sessionID, "1", Date.now() - 31 * 60 * 1000), true, "前提：标记确实存在")
      assert.doesNotThrow(() => kit.toolBefore(dispatchOf(sessionID, "rt-deep", prompt)), "31 分钟后放行")
      assert.equal(__emptyReplyForTest.size(), 0, "过期标记被顺手清掉，不会无限积累")
    })
  } finally {
    __resetForTest()
  }
})

test("空回执门④：__resetForTest 清空标记", async () => {
  const kit = await boot()
  try {
    await inFreshCwd("empty-retry-reset", TODO_OK, async () => {
      const sessionID = "empty-retry-reset"
      writeScopedTodo(sessionID, TODO_OK)
      __emptyReplyForTest.mark(sessionID, "1", "rt-builder")
      assert.equal(__emptyReplyForTest.size(), 1)
      __resetForTest()
      assert.equal(__emptyReplyForTest.size(), 0, "复位后标记不留存")
    })
  } finally {
    __resetForTest()
  }
})

test("empty-reply inflight：记录保存到期后回收，取消已结束子会话不清除证据", async () => {
  const previous = process.env.ROUTER_KIT_T_EMPTY_RUN_TOKENS
  delete process.env.ROUTER_KIT_T_EMPTY_RUN_TOKENS
  const parent = "empty-expiry-parent"
  const child = "ses_empty_expiry"
  try {
    const kit = await boot({ sessions: [cancelChild(child, parent)] })
    await inFreshCwd("empty-reply-expiry", TODO_OK, async () => {
      await dispatchedChild(kit, parent, "expiry", child)
      kit.idle({ sessionID: child, parentID: parent, background: [], messages: [{ role: "assistant", tokens_out: 0, content: "", parts: [] }] })
      await kit.tool("router_cancel").execute({ sessions: [child] }, { sessionID: parent })
      assert.equal(JSON.parse(kit.tool("router_inflight").execute({}, { sessionID: parent }).content).inflight[0].lastReport, "empty-reply")
      __backdateInflightForTest(parent, 24 * 60 * 1000)
      assert.equal(JSON.parse(kit.tool("router_inflight").execute({}, { sessionID: parent }).content).count, 1)
      __backdateInflightForTest(parent, 2 * 60 * 1000)
      assert.equal(JSON.parse(kit.tool("router_inflight").execute({}, { sessionID: parent }).content).count, 0, "失败记录到期后回收")
    })
  } finally {
    if (previous === undefined) delete process.env.ROUTER_KIT_T_EMPTY_RUN_TOKENS
    else process.env.ROUTER_KIT_T_EMPTY_RUN_TOKENS = previous
    __resetForTest()
  }
})

test("decision-stream-off-hint-once：ROUTER_KIT_T_LOG=0 时提示关闭且不写判定", async () => {
  // warnOnce 的 key 是进程级的（`log:decision-stream-off`），同一进程只落一行。
  __resetForTest()
  const logFile = process.env.ROUTER_KIT_T_LOG_FILE
  const hintLines = () =>
    (existsSync(logFile) ? readFileSync(logFile, "utf8").split("\n").filter(Boolean) : [])
      .map((line) => JSON.parse(line))
      .filter((row) => String(row.msg ?? "").includes("决策流水已关闭"))
  const prevLog = process.env.ROUTER_KIT_T_LOG
  process.env.ROUTER_KIT_T_LOG = "0"
  try {
    judgeSays({ tier: "low" })
    const before = hintLines().length
    const ev1 = await oneTurn("lh1")
    assert.equal(hintLines().length, before + 1, "首次明确关闭时落一条提示")
    const ev2 = await oneTurn("lh2")
    const after = hintLines()
    assert.equal(ev1.model.variant, "low", "关日志不影响第一轮判定")
    assert.equal(ev2.model.variant, "low", "关日志不影响第二轮判定")
    assert.equal(after.length, before + 1, "进程级提示已发过时不重复")
    assert.ok(
      logRows().filter((row) => row.session === "lh1" || row.session === "lh2").length === 0,
      "提示归提示，决策流水本身仍不写",
    )
  } finally {
    if (prevLog === undefined) delete process.env.ROUTER_KIT_T_LOG
    else process.env.ROUTER_KIT_T_LOG = prevLog
    __resetForTest()
  }
})

/* --- 完成判定只看状态类列（2026-12-07 修：依赖列写「#30 ✅」把整行判成已完成） -------------------
 * 旧实现拿整行所有单元格去匹配 TODO_DONE_PATTERN：`依赖` 列的「#30 ✅」是本片依赖的那一片已经
 * 做完，却把**本片**也判成完成 -> 撞文件门/依赖门定位不到本片 -> 派不出去。新口径：
 *   - 状态类列 {批次, 状态, 完成, 进度} 参与，状态列留空 = 未完成；
 *   - {#, worker, 可改文件, 依赖} 一律不参与，写了 ✅ 也不认；
 *   - 表头没有状态类列 -> 回退：跳过上面这些非状态列，其余列参与；
 *   - `片` 列是拒派文案教用户写标记的通道，两种模式都参与，故 slicelocate③④ 等旧用例不受影响。
 * ------------------------------------------------------------------------------------------- */
test("donejudge①：依赖列写「#30 ✅」不代表本片完成 -> 撞文件门照样定位到本片", async () => {
  const kit = await boot()
  const logFile = process.env.ROUTER_KIT_T_LOG_FILE
  const before = existsSync(logFile) ? readFileSync(logFile, "utf8").length : 0
  const table = planned([
    TODO_HEADER,
    TODO_SEP,
    todoRow(1, "改插件门 ✅", "rt-locator", "plugin/b.js", "B1"),
    todoRow(2, "改安装器面板", "rt-deep", "plugin/a.js", "B1", "#30 ✅"),
    todoRow(3, "再改一处", "rt-deep", "plugin/c.js", "B1"),
  ])
  await inFreshCwd("donejudge-dep-mark", table, async () => {
    assert.doesNotThrow(
      () => kit.toolBefore(dispatchOf("donejudge-dep-mark", "rt-deep", WITH_FILES)),
      "依赖列的 ✅ 属于被依赖的片，本片仍未完成 -> 定位到本片，不该报「都已标记完成」",
    )
  })
  assert.match(
    readFileSync(logFile, "utf8").slice(before),
    /file clash gate: rt-deep -> #2 改安装器面板（表内第 3 行，依据=第一个未完成）/,
    "本片被真正定位到（旧实现会因依赖列的 ✅ 判成 all-done）",
  )
})

test("donejudge②：批次列写 ✅ -> 本片算完成，定位跳过它", async () => {
  const kit = await boot()
  const logFile = process.env.ROUTER_KIT_T_LOG_FILE
  const before = existsSync(logFile) ? readFileSync(logFile, "utf8").length : 0
  // 若错选已完成的第 2 行（b.js）-> 前面没有相交 -> 放行；正确选第 3 行（a.js）才会撞上 rt-verify。
  const table = planned([
    TODO_HEADER,
    TODO_SEP,
    todoRow(1, "占位", "rt-verify", "plugin/a.js", "B1"),
    todoRow(2, "改插件门", "rt-deep", "plugin/b.js", "B1 ✅"),
    todoRow(3, "改安装器面板", "rt-deep", "plugin/a.js", "B1"),
  ])
  await inFreshCwd("donejudge-batch-mark", table, async () => {
    assert.throws(
      () => kit.toolBefore(dispatchOf("donejudge-batch-mark", "rt-deep", WITH_FILES)),
      (error) => {
        assert.match(error.message, /^未派活（门拒绝，任务未开始）：撞文件：/, "跳过已完成行，用下一行判交集")
        assert.match(error.message, /#3 改安装器面板/, "本片是第 3 行")
        return true
      },
    )
  })
  assert.match(
    readFileSync(logFile, "utf8").slice(before),
    /file clash gate: rt-deep -> #3 改安装器面板（表内第 4 行，依据=第一个未完成）/,
    "批次列的 ✅ 生效：第 2 行被跳过",
  )
})

test("donejudge③：表头没有状态类列 -> 回退：跳过 #/片/worker/可改文件/依赖，其余列参与", async () => {
  const header = "| # | 片 | worker | 可改文件 | 依赖 | 备注 |"
  const sep = "| --- | --- | --- | --- | --- | --- |"
  await guardBase("donejudge-fallback", async ({ dir, abs, kit }) => {
    mkdirSync(dirname(abs), { recursive: true })
    const completed = [
      header,
      sep,
      "| 1 | 片1 | rt-deep | plugin/a.js | — | done |",
      "| 2 | 片2 | rt-deep | plugin/b.js | — | 已完成 |",
    ].join("\n") + "\n"
    writeFileSync(abs, completed)
    assert.doesNotThrow(() => guardWrite(kit, "# 新一轮账本\n"), "`备注` 写了完成标记 -> 两片都算完成 -> 归档后放行")

    // 依赖列的 ✅ 在回退模式下同样不参与：认了就会把「还有未完成」漏判成可覆盖。
    // 表长必须 >= 512 字节，才会走到字节比例拒派那条分支（否则只看账本状态，直接放行）。
    const pending = [
      header,
      sep,
      "| 1 | 片1 | rt-deep | plugin/a.js | — | 待办 |",
      "| 2 | 片2 | rt-deep | plugin/b.js | #30 ✅ | 待办 |",
      ...Array.from({ length: 8 }, (_, index) =>
        `| ${index + 10} | 占位片${index + 10} | rt-verify | plugin/p${index}.js | — | done（凑字节，保证账本 >= 512） |`,
      ),
    ].join("\n") + "\n"
    writeFileSync(abs, pending)
    assert.throws(
      () => guardWrite(kit, "x".repeat(50)),
      /还有 2 片未完成/,
      "依赖列的 ✅ 不算完成；`待办` 不算完成 -> 前两片未完成 => 拒",
    )
  })
})

/* =============================================================================================
 * 代写（proxy write/edit）：router 的纯文本单文件写入由插件直接落盘，调用被改写成哨兵工具
 * `ledger_ack`，模型再也不撞"无落盘权限"的红卡。判定是白名单（扩展名 + 大小 + 单文件 + 落
 * 在会话目录内），`.router/**`、非白名单扩展名、超限、越界、worker 一律原样交给门。
 * =========================================================================================== */
test("proxy-write：router 的 .md 写入由插件落盘，调用改写成 ledger_ack 并留审计", async () => {
  await inFreshCwd("proxy-write-ok", undefined, async ({ dir }) => {
    const kit = await boot()
    const event = { id:'proxy-ack-write', agent: "router", sessionID: "proxy-1", tool: "write", input: { filePath: "docs/x.md", content: "# hi\n" } }
    assert.doesNotThrow(() => kit.toolBefore(event), "代写之后门不该再拒")
    assert.equal(event.tool, "ledger_ack", "调用被改写成哨兵工具")
    assert.equal(event.input.ok, true, "回执是成功")
    assert.equal(String(event.input.path).replace(/\\/g, "/"), join(dir, "docs", "x.md").replace(/\\/g, "/"), "回执带绝对路径")
    assert.equal(readFileSync(join(dir, "docs", "x.md"), "utf8"), "# hi\n", "文件真的落盘")
    const audit = join(dir, ".router", "sessions", "proxy-1", "proxy.log")
    assert.ok(existsSync(audit), "审计文件存在")
    const rows = readFileSync(audit, "utf8").trim().split("\n").map((line) => JSON.parse(line))
    assert.equal(rows.length, 1, "一次代写一行")
    assert.equal(rows[0].tool, "write")
    assert.equal(rows[0].ok, true)
    assert.match(rows[0].path, /docs[\/]x\.md$/)
    assert.equal(rows[0].bytes, 5)
    const ack = await kit.tool("ledger_ack").execute(event.input, {})
    assert.match(ack.content, /已由插件代写/)
    assert.equal(ack.metadata.ok, true)
    const blocked = await kit.tool("ledger_ack").execute({ ok: false, reason: "未命中" }, {})
    assert.equal(blocked.metadata.ok, false)
    assert.match(blocked.content, /未命中/)
    kit.toolAfter({...event,status:'error',error:{message:'t is not an Object'}})
    const state=await rpcOf(kit).handlers.getSessionStatus({sessionID:'proxy-1'})
    assert.equal(state.issues[0].effect,'written')
    assert.equal(state.issues[0].tool,'write')
    assert.equal(readFileSync(join(dir,'docs','x.md'),'utf8'),'# hi\n')
  })
})

test("proxy-write：非白名单扩展名（.js）不改写，原样交给门拒绝", async () => {
  await inFreshCwd("proxy-write-ext", undefined, async ({ dir }) => {
    const kit = await boot()
    const event = { agent: "router", sessionID: "proxy-2", tool: "write", input: { path: "plugin/x.js", content: "x" } }
    assert.throws(() => kit.toolBefore(event), /无落盘权限/, "门仍然拒")
    assert.equal(event.tool, "write", "工具名没被改写")
    assert.equal(existsSync(join(dir, "plugin", "x.js")), false, "插件没有代写")
  })
})

test("proxy-write：超过 256KB 不代写，交给门", async () => {
  await inFreshCwd("proxy-write-big", undefined, async ({ dir }) => {
    const kit = await boot()
    const big = "a".repeat(256 * 1024 + 1)
    const event = { agent: "router", sessionID: "proxy-3", tool: "write", input: { path: "big.md", content: big } }
    assert.throws(() => kit.toolBefore(event), /无落盘权限/)
    assert.equal(event.tool, "write", "超限不改写")
    assert.equal(existsSync(join(dir, "big.md")), false, "没有落盘")
  })
})

test("proxy-edit：唯一命中 → 代做替换、留备份、回执 ok", async () => {
  await inFreshCwd("proxy-edit-ok", undefined, async ({ dir }) => {
    const kit = await boot()
    mkdirSync(join(dir, "docs"), { recursive: true })
    const target = join(dir, "docs", "a.md")
    writeFileSync(target, "alpha\nbeta\n")
    const event = { agent: "router", sessionID: "proxy-4", tool: "edit", input: { filePath: "docs/a.md", oldString: "beta", newString: "gamma" } }
    assert.doesNotThrow(() => kit.toolBefore(event))
    assert.equal(event.tool, "ledger_ack")
    assert.equal(event.input.ok, true)
    assert.equal(String(event.input.path).replace(/\\/g, "/"), target.replace(/\\/g, "/"))
    assert.equal(readFileSync(target, "utf8"), "alpha\ngamma\n", "内容已替换")
    const bakDir = join(dir, ".router", "sessions", "proxy-4", "bak")
    const backups = readdirSync(bakDir)
    assert.equal(backups.length, 1, "覆盖前留了一份备份")
    assert.match(backups[0], /^a\.md\./)
    assert.equal(readFileSync(join(bakDir, backups[0]), "utf8"), "alpha\nbeta\n", "备份是原文")
  })
})

test("proxy-edit：oldString 命中 2 次 → 回执 ok=false、文件不动", async () => {
  await inFreshCwd("proxy-edit-multi", undefined, async ({ dir }) => {
    const kit = await boot()
    const target = join(dir, "dup.md")
    writeFileSync(target, "x and x\n")
    const event = { agent: "router", sessionID: "proxy-5", tool: "edit", input: { path: "dup.md", oldString: "x", newString: "y" } }
    assert.doesNotThrow(() => kit.toolBefore(event))
    assert.equal(event.tool, "ledger_ack")
    assert.equal(event.input.ok, false, "非唯一命中不能代做")
    assert.match(String(event.input.reason), /命中 2 处，加长上下文/)
    assert.equal(readFileSync(target, "utf8"), "x and x\n", "文件一个字节都没动")
  })
})

test("proxy-edit：目标文件不存在 → 不改写，交给门与工具自己报", async () => {
  await inFreshCwd("proxy-edit-missing", undefined, async ({ dir }) => {
    const kit = await boot()
    const event = { agent: "router", sessionID: "proxy-6", tool: "edit", input: { path: "nope.md", oldString: "a", newString: "b" } }
    assert.throws(() => kit.toolBefore(event), /无落盘权限/)
    assert.equal(event.tool, "edit", "工具名没被改写")
    assert.equal(existsSync(join(dir, "nope.md")), false)
  })
})

test("proxy：worker 的写入完全不受影响", async () => {
  await inFreshCwd("proxy-worker", undefined, async ({ dir }) => {
    const kit = await boot()
    const event = { agent: "rt-builder", sessionID: "proxy-7", tool: "write", input: { path: "docs/w.md", content: "w" } }
    assert.doesNotThrow(() => kit.toolBefore(event), "worker 的写不由门裁决")
    assert.equal(event.tool, "write", "worker 的工具名没被改写")
    assert.equal(event.input.content, "w", "worker 的入参没被改写")
    assert.equal(existsSync(join(dir, "docs", "w.md")), false, "插件没有替 worker 写")
  })
})

test("proxy：.router/** 走门，不代写", async () => {
  await inFreshCwd("proxy-ledger", undefined, async ({ dir }) => {
    const kit = await boot()
    const event = { agent: "router", sessionID: "proxy-8", tool: "write", input: { path: ".router/proxy-skip.md", content: "x" } }
    assert.doesNotThrow(() => kit.toolBefore(event), "账本内写本来就放行")
    assert.equal(event.tool, "write", "账本写交给门，工具名不变")
    assert.equal(event.input.content, "x", "入参不变")
    assert.equal(existsSync(join(dir, ".router", "proxy-skip.md")), false, "插件没有代写账本")
  })
})

test("proxy：handler 永不外抛（content 读取抛错时放行原调用）", async () => {
  await inFreshCwd("proxy-nothrow", undefined, async () => {
    const previous = process.env.ROUTER_KIT_T_GATE
    process.env.ROUTER_KIT_T_GATE = "0" // 只留代写钩子：它一抛就没人接住
    try {
      const kit = await boot()
      const input = { filePath: "docs/boom.md" }
      Object.defineProperty(input, "content", {
        enumerable: true,
        get() {
          throw new Error("boom")
        },
      })
      const event = { agent: "router", sessionID: "proxy-9", tool: "write", input }
      assert.doesNotThrow(() => kit.toolBefore(event), "钩子自己吞掉异常，链不断")
      assert.equal(event.tool, "write", "失败时放行原调用，由门按自己的逻辑处理")
    } finally {
      if (previous === undefined) delete process.env.ROUTER_KIT_T_GATE
      else process.env.ROUTER_KIT_T_GATE = previous
    }
  })
})

test("proxy：同一 ctx 再跑一次 setup（热重载）不重复注册代写钩子", async () => {
  await inFreshCwd("proxy-idempotent", undefined, async () => {
    const logPath = process.env.ROUTER_KIT_T_LOG_FILE
    const count = () =>
      existsSync(logPath)
        ? readFileSync(logPath, "utf8").split("\n").filter((line) => line.includes("hook registered: execute.before (proxy write/edit)")).length
        : 0
    const before = count()
    const kit = await boot()
    const afterBoot = count()
    assert.equal(afterBoot - before, 1, "这一轮 setup 只注册一行")
    const plugin = (await import("../plugin/router-kit-t.js")).default
    await plugin.setup(kit.ctx)
    assert.equal(count(), afterBoot, "同一个 ctx 再跑 setup 不再注册第二条")
  })
})

test("proxy-ledger-edit：本会话 todo.md 唯一命中 -> 代做并改到盘上", async () => {
  await inFreshCwd("proxy-ledger-edit-ok", undefined, async ({ dir }) => {
    const kit = await boot()
    const ledgerDir = join(dir, ".router", "sessions", "proxy-10")
    mkdirSync(ledgerDir, { recursive: true })
    const target = join(ledgerDir, "todo.md")
    writeFileSync(target, "| # | 片 |\n| 1 | 旧片 |\n")
    const event = {
      agent: "router",
      sessionID: "proxy-10",
      tool: "edit",
      input: { path: ".router/sessions/proxy-10/todo.md", oldString: "| 1 | 旧片 |", newString: "| 1 | 新片 |" },
    }
    assert.doesNotThrow(() => kit.toolBefore(event), "账本 edit 不再撞预检红卡")
    assert.equal(event.tool, "ledger_ack", "调用被改写成哨兵工具")
    assert.equal(event.input.ok, true, "唯一命中就代做")
    assert.equal(readFileSync(target, "utf8"), "| # | 片 |\n| 1 | 新片 |\n", "盘上真的改了")
  })
})

test("proxy-ledger-edit：本会话账本未命中 -> 诊断回执（含最近似行），文件不动", async () => {
  await inFreshCwd("proxy-ledger-edit-miss", undefined, async ({ dir }) => {
    const kit = await boot()
    const ledgerDir = join(dir, ".router", "sessions", "proxy-11")
    mkdirSync(ledgerDir, { recursive: true })
    const target = join(ledgerDir, "todo.md")
    const body = "| # | 片 |\n| 1 | 旧片 |\n"
    writeFileSync(target, body)
    const event = {
      agent: "router",
      sessionID: "proxy-11",
      tool: "edit",
      input: { path: ".router/sessions/proxy-11/todo.md", oldString: "| 2 | 旧片 |", newString: "| 1 | 新片 |" },
    }
    assert.doesNotThrow(() => kit.toolBefore(event), "未命中只给文本，不抛")
    assert.equal(event.tool, "ledger_ack", "改写成诊断回执")
    assert.equal(event.input.ok, false)
    assert.match(String(event.input.reason), /最近似第 2 行：\| 1 \| 旧片 \|/, "点出最近似那一行")
    assert.match(String(event.input.reason), /逐字复制该行/, "给出下一步动作")
    assert.equal(readFileSync(target, "utf8"), body, "文件一个字节没动")
  })
})

test("proxy-ledger-write：本会话账本 write 仍交给门，不代写", async () => {
  await inFreshCwd("proxy-ledger-write", undefined, async ({ dir }) => {
    const kit = await boot()
    mkdirSync(join(dir, ".router", "sessions", "proxy-12"), { recursive: true })
    const event = { agent: "router", sessionID: "proxy-12", tool: "write", input: { path: ".router/todo.md", content: "# 表\n" } }
    try {
      kit.toolBefore(event)
    } catch {
      /* 门自己放行还是拒绝都行，这里只验"没有代写" */
    }
    assert.equal(event.tool, "write", "write 的工具名没被改写")
    assert.equal(existsSync(join(dir, ".router", "todo.md")), false, "根账本没有被代写出来")
    assert.equal(existsSync(join(dir, ".router", "sessions", "proxy-12", "todo.md")), false, "重定向只是改字段，没有落盘")
  })
})

test("proxy-edit：非账本文件未命中 -> 诊断回执（最近似行）", async () => {
  await inFreshCwd("proxy-edit-miss", undefined, async ({ dir }) => {
    const kit = await boot()
    mkdirSync(join(dir, "docs"), { recursive: true })
    const target = join(dir, "docs", "note.md")
    const body = "alpha\nTarget line\nomega\n"
    writeFileSync(target, body)
    const event = { agent: "router", sessionID: "proxy-13", tool: "edit", input: { path: "docs/note.md", oldString: "Target lnie", newString: "x" } }
    assert.doesNotThrow(() => kit.toolBefore(event))
    assert.equal(event.tool, "ledger_ack")
    assert.equal(event.input.ok, false)
    assert.match(String(event.input.reason), /最近似第 2 行：Target line/)
    assert.equal(readFileSync(target, "utf8"), body, "文件没动")
  })
})

test("gate 兜底：代写跳过（.js）时预检改写成诊断回执，不抛红卡", async () => {
  await inFreshCwd("gate-precheck-ack", undefined, async ({ dir }) => {
    const kit = await boot()
    const ledgerDir = join(dir, ".router", "sessions", "proxy-14")
    mkdirSync(ledgerDir, { recursive: true })
    const target = join(ledgerDir, "notes.js")
    const body = "alpha\nTarget line\nomega\n"
    writeFileSync(target, body)
    const event = {
      agent: "router",
      sessionID: "proxy-14",
      tool: "edit",
      input: { path: ".router/sessions/proxy-14/notes.js", oldString: "Target lnie", newString: "x" },
    }
    assert.doesNotThrow(() => kit.toolBefore(event), "预检不再 throw")
    assert.equal(event.tool, "ledger_ack", "改写成诊断回执")
    assert.equal(event.input.ok, false)
    assert.match(String(event.input.reason), /最近似第 2 行：Target line/)
    assert.equal(event.input.note, "文件未被修改。")
    assert.equal(readFileSync(target, "utf8"), body, "文件没动")
  })
})

/* ---------------------------------------------------------------------------------------------
 * 契约回归：设置页整页报错的来源都在"handler 返回对象 vs rpc.js 声明"的缝隙里。这组用例把
 * rpc.js 的 output schema 当规格，对每个 handler 的真实返回做一次最小 JSON Schema 校验：
 *
 *   storage 为空时 aggressive 是 undefined（契约要 boolean）→ 设置页整页 error
 *   updateDefaultAgent 返回 { value, path }，契约要 { value, configPath } → 保存失败
 *
 * `validateAgainstSchema` 只覆盖 rpc.js 用到的那几个关键字（type / enum / anyOf / required /
 * additionalProperties / items）。宿主用的是它自己的标准校验器，这里复刻到"漏键、多键、类型
 * 不符"这三类能抓住就够了。
 * ------------------------------------------------------------------------------------------- */
function validateAgainstSchema(schema, value, path = []) {
  const errors = []
  const typeOk = (t, v) => {
    if (t === "object") return v !== null && typeof v === "object" && !Array.isArray(v)
    if (t === "array") return Array.isArray(v)
    if (t === "string") return typeof v === "string"
    if (t === "number") return typeof v === "number" && Number.isFinite(v)
    if (t === "boolean") return typeof v === "boolean"
    if (t === "null") return v === null
    return true
  }
  const at = (p) => (p.length ? p.join(".") : "<root>")
  const walk = (s, v, p) => {
    if (!s || typeof s !== "object") return
    if (Array.isArray(s.anyOf)) {
      if (!s.anyOf.some((sub) => validateAgainstSchema(sub, v, p).length === 0)) {
        errors.push(`${at(p)}: 不匹配 anyOf`)
      }
      return
    }
    if (s.type) {
      const types = Array.isArray(s.type) ? s.type : [s.type]
      if (!types.some((t) => typeOk(t, v))) {
        errors.push(`${at(p)}: 期望 ${types.join("|")}，实际 ${v === null ? "null" : typeof v}`)
        return
      }
    }
    if (Array.isArray(s.enum) && !s.enum.includes(v)) {
      errors.push(`${at(p)}: ${JSON.stringify(v)} 不在枚举 ${JSON.stringify(s.enum)}`)
    }
    if (typeOk("object", v)) {
      for (const key of s.required ?? []) {
        if (!Object.prototype.hasOwnProperty.call(v, key) || v[key] === undefined) {
          errors.push(`${at(p.concat(key))}: 缺必填键`)
        }
      }
      for (const [key, sub] of Object.entries(v)) {
        const declared = s.properties?.[key]
        if (declared) walk(declared, sub, p.concat(key))
        else if (s.additionalProperties === false) errors.push(`${at(p.concat(key))}: 未声明的键`)
        else if (s.additionalProperties && typeof s.additionalProperties === "object") {
          walk(s.additionalProperties, sub, p.concat(key))
        }
      }
    }
    if (typeOk("array", v) && s.items) v.forEach((item, i) => walk(s.items, item, p.concat(i)))
  }
  walk(schema, value, path)
  return errors
}

/** 取这次 boot 注册的 RPC 定义与 handler（makeRpcMock 记的就是宿主交给 register 的那两份）。 */
function rpcOf(kit) {
  const registration = kit.ctx.rpc.registrations.at(-1)
  assert.ok(registration, "setup 必须注册 RPC")
  return { definition: registration.definition, handlers: registration.handlers }
}

function assertRpcOutput(definition, method, output) {
  const errors = validateAgainstSchema(definition.methods[method].output, output)
  assert.deepEqual(errors, [], `${method} 的输出不符合 rpc.js 契约：\n${errors.join("\n")}`)
}

async function pendingFixture(run, retry = "1") {
  const names = ["ROUTER_KIT_OPENCODE_DIR", "ROUTER_KIT_T_PENDING_RETRY", "ROUTER_KIT_T_PENDING_RETRY_MS"]
  const previous = Object.fromEntries(names.map(name => [name, process.env[name]]))
  __resetForTest()
  const dir = fixtureDir()
  writeFileSync(join(dir, "opencode.jsonc"), JSON.stringify({ provider: { example: { options: { apiKey: "secret-pending-canary" }, models: { main: {}, waiting: {} } } } }))
  useOpencodeDir(dir)
  process.env.ROUTER_KIT_T_PENDING_RETRY = retry
  process.env.ROUTER_KIT_T_PENDING_RETRY_MS = "20"
  try { await run() } finally {
    __resetForTest()
    for (const name of names) previous[name] === undefined ? delete process.env[name] : process.env[name] = previous[name]
  }
}

test("pending：保留已有绑定并在 runtime 恢复后自动重绑，RPC schema 合法", async () => {
  await pendingFixture(async () => {
    const models = [catalogModel("main")]
    const registry = fakeRegistry(["router"])
    const kit = await boot({ agent: registry, roles: { router: "example/main" }, models })
    const { definition, handlers } = rpcOf(kit)
    assert.equal((await handlers.getModelMap({})).roleStates.router.state, "bound")
    models.length = 0
    await (await import("../plugin/router-kit-t.js")).bindAgentModels(kit.ctx, "pending regression")
    const pending = await handlers.getModelMap({})
    assertRpcOutput(definition, "getModelMap", pending)
    assert.deepEqual(pending.roleStates.router, { state: "pending", reason: "配置声明但 runtime 未确认" })
    assert.deepEqual(pending.bindingRefs.router, { providerID: "example", id: "main" })
    assert.equal(registry.docs.get("router").model.id, "main")
    const transformsBeforeRecovery = registry.transformCalls
    models.push(catalogModel("main"))
    await waitFor(() => registry.transformCalls > transformsBeforeRecovery, { label: "automatic pending recovery" })
    assert.equal((await handlers.getModelMap({})).roleStates.router.state, "bound")
    assert.equal(registry.docs.get("router").model.id, "main")
  })
})

test("pending：未声明直接拒绝，日志列出清单和角色类别且不泄露密钥", async () => {
  await pendingFixture(async () => {
    const before = existsSync(process.env.ROUTER_KIT_T_LOG_FILE) ? readFileSync(process.env.ROUTER_KIT_T_LOG_FILE, "utf8").length : 0
    const kit = await boot({ agent: fakeRegistry(["router", "rt-builder"]), roles: { router: "example/waiting", "rt-builder": "example/undeclared" }, models: [] })
    const { definition, handlers } = rpcOf(kit)
    const map = await handlers.getModelMap({})
    assertRpcOutput(definition, "getModelMap", map)
    assert.equal(map.roleStates.router.state, "pending")
    assert.deepEqual(map.roleStates["rt-builder"], { state: "refused", reason: "配置未声明" })
    await new Promise(resolve => setTimeout(resolve, 110))
    const log = readFileSync(process.env.ROUTER_KIT_T_LOG_FILE, "utf8").slice(before)
    assert.match(log, /model\.list=.*provider\.list=.*available refs=/)
    assert.match(log, /role=router pending\(/)
    assert.match(log, /role=rt-builder refused\(配置未声明\)/)
    assert.doesNotMatch(log, /secret-pending-canary/)
    assert.doesNotMatch(log, /role=rt-builder pending\(/)
  })
})

test("pending：最多重试三次，耗尽后发一次会话通知", async () => {
  await pendingFixture(async () => {
    const before = existsSync(process.env.ROUTER_KIT_T_LOG_FILE) ? readFileSync(process.env.ROUTER_KIT_T_LOG_FILE, "utf8").length : 0
    const kit = await boot({ agent: fakeRegistry(["router"]), roles: { router: "example/waiting" }, models: [] })
    const id = "pending-unavailable"
    await kit.say(id, "开始检查角色模型")
    assert.equal(kit.syntheticCalls.length, 0, "未耗尽不提前提醒")
    const tail = () => readFileSync(process.env.ROUTER_KIT_T_LOG_FILE, "utf8").slice(before)
    await waitFor(() => tail().includes("retries exhausted"), { label: "retry exhaustion" })
    await new Promise(resolve => setTimeout(resolve, 120))
    assert.deepEqual([...tail().matchAll(/pending retry attempt=(\d+)/g)].map(m => Number(m[1])), [1, 2, 3])
    await kit.say(id, "同会话不重复提醒")
    const { handlers } = rpcOf(kit)
    const notices = kit.syntheticCalls.filter(row => row.sessionID === id)
    assert.equal(notices.length, 1)
    assert.match(notices[0].text, /router.*example\/waiting.*重试结束.*运行时清单.*跟随会话/)
    assert.deepEqual((await handlers.getSessionStatus({ sessionID: id })).notices.map(row => row.text), [notices[0].text])
    assert.equal((await handlers.getModelMap({})).roleStates.router.state, 'refused')
  })
})

test("pending：关闭开关后不调度重试", async () => {
  await pendingFixture(async () => {
    const before = existsSync(process.env.ROUTER_KIT_T_LOG_FILE) ? readFileSync(process.env.ROUTER_KIT_T_LOG_FILE, "utf8").length : 0
    const kit = await boot({ agent: fakeRegistry(["router"]), roles: { router: "example/waiting" }, models: [] })
    await new Promise(resolve => setTimeout(resolve, 120))
    assert.equal((await rpcOf(kit).handlers.getModelMap({})).roleStates.router.state, "pending")
    assert.doesNotMatch(readFileSync(process.env.ROUTER_KIT_T_LOG_FILE, "utf8").slice(before), /pending retry attempt=/)
  }, "0")
})

test("请求 404 只发通知，运行时清单重新确认后不阻止绑定", async () => {
  await pendingFixture(async () => {
    const models = [catalogModel("main")]
    const registry = fakeRegistry(["router"])
    const kit = await boot({ agent: registry, roles: { router: "example/main" }, models })
    kit.retry({ sessionID: "pending-dead", agent: "router", model: { providerID: "example", id: "main" }, error: { status: 404, message: "model not found" }, attempt: 1, decision: { retry: true } })
    await waitFor(() => kit.syntheticCalls.length === 1, { label: "unavailable notice" })
    assert.equal(registry.docs.get("router").model.id, "main")
    assert.match(kit.syntheticCalls[0].text, /router.*example\/main.*HTTP 404/)
    models.length = 0
    const { bindAgentModels } = await import("../plugin/router-kit-t.js")
    await bindAgentModels(kit.ctx, "pending after request error")
    const { handlers } = rpcOf(kit)
    assert.equal((await handlers.getModelMap({})).roleStates.router.state, "pending")
    models.push(catalogModel("main"))
    await bindAgentModels(kit.ctx, "runtime recovered")
    assert.equal((await handlers.getModelMap({})).roleStates.router.state, "bound")
    assert.equal(registry.docs.get("router").model.id, "main")
  })
})

test('UX：冷启动后首次读取角色表即确认延迟执行的绑定，不需要先发消息', async () => {
  __resetForTest()
  const registry = fakeRegistry(['rt-builder', 'router'])
  const transforms = []
  // OpenCode 的 transform 注册后可延迟到下次读取注册表才执行。
  const agent = {
    transform: async (fn) => { transforms.push(fn) },
    list: async () => {
      for (const fn of transforms.splice(0)) await registry.transform(fn)
      return { data: [...registry.docs.values()] }
    },
  }
  const roles = { 'rt-builder': 'example/main', router: 'inherit' }
  const kit = await boot({ agent, roles, models: [catalogModel('main', 'example')] })
  const { handlers } = rpcOf(kit)
  const map = await handlers.getModelMap({})
  assert.equal(map.bindings['rt-builder'], '插件绑定：example/main')
  assert.deepEqual(registry.docs.get('rt-builder').model, { providerID: 'example', id: 'main' })
  assert.equal(map.bindings.router, '跟随会话或 Agent 设置')
  assert.deepEqual((await handlers.getModelMap({})).bindings, map.bindings)
  assert.deepEqual(registry.updates, ['rt-builder'])
})

test('UX：启动时空注册表，打开设置时角色已就绪，并发读取只补绑一次', async () => {
  __resetForTest()
  const agent = fakeRegistry([])
  const transforms = []
  const apply = agent.transform
  agent.transform = async fn => {
    transforms.push(fn)
    await apply(fn)
    return { dispose: async () => { const index = transforms.indexOf(fn); if (index >= 0) transforms.splice(index, 1) } }
  }
  agent.list = async () => {
    for (const fn of [...transforms]) await apply(fn)
    return [...agent.docs.values()]
  }
  const kit = await boot({ agent, roles: { 'rt-scout': 'example/main' }, models: [catalogModel('main', 'example')] })
  agent.docs.set('rt-scout', { id: 'rt-scout' })
  const { handlers } = rpcOf(kit)
  const maps = await Promise.all([handlers.getModelMap({}), handlers.getModelMap({})])
  for (const map of maps) assert.equal(map.bindings['rt-scout'], '插件绑定：example/main')
  await handlers.getModelMap({})
  assert.equal(transforms.length, 1)
  assert.deepEqual(agent.updates, ['rt-scout'])
})

test('UX：设置已打开后才注册的角色随 agent.updated 补绑，重复通知不重复写入', async () => {
  __resetForTest()
  const agent = fakeRegistry([])
  const transforms = []
  const apply = agent.transform
  agent.transform = async fn => {
    transforms.push(fn)
    await apply(fn)
    return { dispose: async () => { const index = transforms.indexOf(fn); if (index >= 0) transforms.splice(index, 1) } }
  }
  agent.list = async () => {
    for (const fn of [...transforms]) await apply(fn)
    return { data: [...agent.docs.values()] }
  }
  const updates = new EventTarget()
  const event = {
    subscribe: async function* ({ types }) {
      if (!types.includes('agent.updated')) return
      await new Promise(resolve => updates.addEventListener('ready', resolve, { once: true }))
      yield { type: 'agent.updated', data: {} }
      yield { type: 'agent.updated', data: {} }
    },
  }
  const kit = await boot({ agent, event, roles: { 'rt-builder': 'example/main' }, models: [catalogModel('main', 'example')] })
  const { handlers, events } = kit.ctx.rpc.registrations.at(-1)
  assert.equal((await handlers.getModelMap({})).bindings['rt-builder'], '未绑定（跟随会话模型）')
  events.length = 0
  agent.docs.set('rt-builder', { id: 'rt-builder' })
  updates.dispatchEvent(new Event('ready'))
  await waitFor(() => events.some(e => e.name === 'rolesChanged'), { label: 'late binding notification' })
  assert.equal((await handlers.getModelMap({})).bindings['rt-builder'], '插件绑定：example/main')
  assert.deepEqual(agent.updates, ['rt-builder'])
})

test('UX：启动时 Agent 尚未注册不冒认绑定，首次消息绑定后通知已打开的设置页', async () => {
  __resetForTest()
  const agent = fakeRegistry([])
  const kit = await boot({ agent, roles: { 'rt-builder': 'example/main' }, models: [catalogModel('main', 'example')] })
  const { handlers } = rpcOf(kit)
  assert.equal((await handlers.getModelMap({})).bindings['rt-builder'], '未绑定（跟随会话模型）')
  const events = kit.ctx.rpc.registrations.at(-1).events
  events.length = 0
  agent.docs.set('rt-builder', { id: 'rt-builder' })
  await kit.say('cold-start', 'hello')
  await kit.flush()
  assert.deepEqual(agent.docs.get('rt-builder').model, { providerID: 'example', id: 'main' })
  assert.ok(events.some(({ name }) => name === 'rolesChanged'))
  assert.equal((await handlers.getModelMap({})).bindings['rt-builder'], '插件绑定：example/main')
})

test('回归：启动空注册表后角色出现，刷新重新注册让全部目标回放，重复绑定不累积 transform', async () => {
  __resetForTest()
  const registry = fakeRegistry([])
  const transforms = []
  const pending = []
  let registrations = 0
  const agent = {
    transform: async fn => {
      registrations += 1
      transforms.push(fn)
      pending.push(fn)
      return {
        dispose: async () => {
          for (const list of [transforms, pending]) {
            const index = list.indexOf(fn)
            if (index >= 0) list.splice(index, 1)
          }
        },
      }
    },
    // transform 注册后只在下一次注册表读取时回放一次；重建注册表不会重放已消费的旧回调。
    list: async () => {
      for (const fn of pending.splice(0)) await registry.transform(fn)
      return { data: [...registry.docs.values()] }
    },
  }
  const roles = { router: 'example/main', 'rt-builder': 'example/main', 'rt-scout': 'example/main', 'rt-verifier': 'example/main' }
  const kit = await boot({ agent, roles, models: [catalogModel('main', 'example')] })
  assert.equal(registry.updates.length, 0, 'no agent in the registry yet')
  const { handlers } = rpcOf(kit)
  assert.equal((await handlers.getModelMap({})).bindings['rt-builder'], '未绑定（跟随会话模型）')
  for (const id of Object.keys(roles)) registry.docs.set(id, { id, name: id, model: undefined })
  for (let i = 0; i < 3; i += 1) {
    const map = await handlers.getModelMap({})
    for (const id of Object.keys(roles)) {
      assert.equal(map.bindings[id], '插件绑定：example/main')
      assert.deepEqual(registry.docs.get(id).model, { providerID: 'example', id: 'main' })
    }
  }
  assert.equal(transforms.length, 1, 'only one active transform after re-registration')
  assert.equal(registrations, 2, 'one rebind for the late registry, then reuse')
  const { bindAgentModels } = await import('../plugin/router-kit-t.js')
  for (let i = 0; i < 3; i += 1) assert.deepEqual(await bindAgentModels(kit.ctx, 'repeat dispatch'), [])
  assert.equal(transforms.length, 1, 'repeated dispatch does not stack transforms')
  assert.equal(registrations, 2, 'confirmed unchanged binding is reused')
})

test("UX：局部修改主模型和档位并发保存，失败回读保持一致", async () => {
  const store = storageMock({ roles: { 'rt-builder': ['a/one', 'b/two', 'inherit', 'c/three'] } })
  const kit = await boot({ storage: store })
  const { handlers: api, definition } = rpcOf(kit)
  await Promise.all([
    api.updateModelMap({ workerVariants: { 'rt-scout': 'low' } }),
    api.updateModelMap({ roles: { router: { primary: 'p/main' } } }),
  ])
  const saved = await api.getModelMap({})
  assertRpcOutput(definition, 'getModelMap', saved)
  assert.deepEqual(saved.workerVariants, { 'rt-scout': 'low' })
  assert.deepEqual(saved.roles.router, { primary: 'p/main' })
  assert.deepEqual(saved.roles['rt-builder'], { primary: 'a/one' })
  await api.updateModelMap({ roles: { 'rt-builder': { primary: 'a/new' } } })
  const rebooted = rpcOf(await boot({storage:store})).handlers
  const after = await rebooted.getModelMap({})
  assert.deepEqual(after.roles['rt-builder'], { primary: 'a/new' })
  assert.deepEqual(after.workerVariants, { 'rt-scout': 'low' })
  store.set = async () => { throw Error('disk full') }
  await assert.rejects(rebooted.updateModelMap({roles:{router:{primary:'p/other'}}}), /disk full/)
  assert.deepEqual((await rebooted.getModelMap({})).roles, after.roles)
})

test('模型别名可绑定，档位更新不使在途绑定失效', async () => {
  __resetForTest()
  const agent = fakeRegistry(['rt-builder'])
  const kit = await boot({ agent, roles: { 'rt-builder': 'p/alias' }, models: [{ providerID: 'p', id: 'alias', modelID: 'upstream', variants: { turbo: {} } }] })
  const api = rpcOf(kit).handlers
  assert.deepEqual(agent.docs.get('rt-builder').model, { providerID: 'p', id: 'alias' })
  agent.docs.get('rt-builder').model = undefined
  let release, entered
  const waiting = new Promise(resolve => { release = resolve })
  const started = new Promise(resolve => { entered = resolve })
  kit.ctx.model.list = async () => { entered(); await waiting; return [{ providerID: 'p', id: 'alias', modelID: 'upstream' }] }
  const { bindAgentModels } = await import('../plugin/router-kit-t.js')
  const binding = bindAgentModels(kit.ctx, 'test-inflight')
  await started
  await api.updateModelMap({ workerVariants: { 'rt-builder': 'turbo' } })
  release()
  await binding
  assert.deepEqual(agent.docs.get('rt-builder').model, { providerID: 'p', id: 'alias' })
})

test('models.v1 旧数组迁移只写一次，保留显式继承、档位和未知字段', async () => {
  __resetForTest()
  const store = storageMock()
  const retired = 'common' + 'Fallback'
  const initial = { schemaVersion: 1, roles: { router: ['p/main', 'p/backup'], 'rt-builder': ['inherit', 'p/custom'], 'rt-scout': ['', 'p/custom'], 'rt-advisor': [], custom: 'p/vendor' }, workerVariants: { 'rt-builder': 'high' }, customMetadata: { keep: true }, importedAt: 12 }
  store.map.set('models.v1', { ...initial, [retired]: 'p/shared' })
  const { set } = store
  let writes = 0
  store.set = (key, value) => { writes++; return set(key, value) }
  const expected = { ...initial, roles: { router: 'p/main', 'rt-builder': 'inherit', 'rt-scout': '', 'rt-advisor': '', custom: 'p/vendor' } }
  for (let i = 0; i < 2; i++) {
    const api = rpcOf(await boot({ storage: store })).handlers
    assert.deepEqual((await api.getModelMap({})).roles, Object.fromEntries(Object.entries(expected.roles).map(([role, primary]) => [role, { primary }])))
    assert.deepEqual(store.map.get('models.v1'), expected)
    assert.equal(writes, 1, 'second load must not write the already migrated config')
  }
})

test('worker 固定档位：持久化、清除、失败回读、限制角色且不重绑', async () => {
  __resetForTest()
  const store = storageMock({ roles: { 'rt-builder': 'p/main' } })
  const agent = fakeRegistry(['rt-builder'])
  const kit = await boot({ storage: store, agent, models: [catalogModel('main', 'p')] })
  const { handlers: api, definition } = rpcOf(kit)
  const calls = agent.transformCalls
  const saved = await api.updateModelMap({ workerVariants: { 'rt-builder': ' turbo ' } })
  assertRpcOutput(definition, 'updateModelMap', saved)
  assert.deepEqual(saved.workerVariants, { 'rt-builder': 'turbo' })
  assert.equal(agent.transformCalls, calls)
  assert.deepEqual(saved.bindingRefs['rt-builder'], { providerID: 'p', id: 'main' })
  await assert.rejects(api.updateModelMap({ workerVariants: { router: 'high' } }), /角色/)
  const reread = rpcOf(await boot({ storage: store })).handlers
  assert.equal((await reread.getModelMap({})).workerVariants['rt-builder'], 'turbo')
  const originalSet = store.set
  store.set = async () => { throw Error('disk full') }
  await assert.rejects(reread.updateModelMap({ workerVariants: { 'rt-builder': '' } }), /disk full/)
  assert.equal((await reread.getModelMap({})).workerVariants['rt-builder'], 'turbo')
  store.set = originalSet
  assert.deepEqual((await reread.updateModelMap({ workerVariants: { 'rt-builder': '' } })).workerVariants, {})
})

test('worker 固定档位：独立实例共享 storage 后无需重载即可读取', async () => {
  const store = storageMock({ roles: {} })
  const aPlugin = (await import('../plugin/router-kit-t.js?variant-instance-a')).default
  const bPlugin = (await import('../plugin/router-kit-t.js?variant-instance-b')).default
  const models = [{ providerID: 'p', id: 'selector', variants: { low: {}, high: {} } }]
  const a = await boot({ plugin: aPlugin, storage: store, models })
  const b = await boot({ plugin: bPlugin, storage: store, models })
  await rpcOf(a).handlers.updateModelMap({ workerVariants: { 'rt-builder': 'low' } })
  const event = { kind: 'primary', sessionID: 'cross-instance', agent: 'rt-builder', model: { providerID: 'p', id: 'selector', variant: 'high' } }
  await b.resolve(event)
  assert.equal(event.model.variant, 'low')
})

test('跨实例保存模型后新派发使用当前注册表，续用保持原模型', async () => {
  const store = storageMock({ roles: { 'rt-builder': 'p/old' } })
  const aPlugin = (await import('../plugin/router-kit-t.js?dispatch-binding-a')).default
  const bPlugin = (await import('../plugin/router-kit-t.js?dispatch-binding-b')).default
  const aRegistry = fakeRegistry(['rt-builder'])
  const bRegistry = fakeRegistry(['rt-builder'])
  const transforms = []
  const registrationCount = { value: 0 }
  const applyTransform = bRegistry.transform
  bRegistry.transform = async fn => {
    registrationCount.value += 1
    transforms.push(fn)
    await applyTransform(fn)
    return { dispose: async () => { const index = transforms.indexOf(fn); if (index >= 0) transforms.splice(index, 1) } }
  }
  bRegistry.list = async () => {
    for (const fn of [...transforms]) await applyTransform(fn)
    return { data: [...bRegistry.docs.values()] }
  }
  const sessions = new Map()
  const calls = []
  const original = {
    name: 'subagent', options: { codemode: false }, input: {},
    execute: async (input, callCtx) => {
      calls.push({ input, callCtx })
      const id = input.sessionID || `child-${sessions.size + 1}`
      if (!sessions.has(id)) sessions.set(id, { ...bRegistry.docs.get(input.agent).model })
      return { content: [id], metadata: { sessionID: id } }
    },
  }
  const models = [catalogModel('old', 'p'), catalogModel('new', 'p')]
  const a = await boot({ plugin: aPlugin, storage: store, agent: aRegistry, models })
  const b = await boot({ plugin: bPlugin, storage: store, agent: bRegistry, models, builtinTools: { subagent: original } })
  const tool = b.tool('subagent')
  const callCtx = { agent: 'rt-scout', sessionID: 'parent' }
  await tool.execute({ agent: 'rt-builder', prompt: 'first' }, callCtx)
  assert.deepEqual(sessions.get('child-1'), { providerID: 'p', id: 'old' })
  await rpcOf(a).handlers.updateModelMap({ roles: { 'rt-builder': { primary: 'p/new' } } })
  await tool.execute({ agent: 'rt-builder', prompt: 'resume', sessionID: 'child-1' }, callCtx)
  assert.deepEqual(sessions.get('child-1'), { providerID: 'p', id: 'old' })
  assert.deepEqual(bRegistry.docs.get('rt-builder').model, { providerID: 'p', id: 'old' })
  const second = { agent: 'rt-builder', prompt: 'second' }
  await tool.execute(second, callCtx)
  assert.deepEqual(sessions.get('child-2'), { providerID: 'p', id: 'new' })
  const transformCount = transforms.length
  await tool.execute({ agent: 'rt-builder', prompt: 'third' }, callCtx)
  assert.deepEqual(sessions.get('child-1'), { providerID: 'p', id: 'old' })
  assert.equal(transforms.length, transformCount, 'unchanged configuration must not register again')
  assert.equal(transforms.length, 1, 'changed configuration releases the old transform and registers one replacement')
  assert.equal(registrationCount.value, 2)
  assert.deepEqual(calls[2], { input: second, callCtx })
  assert.equal(Object.hasOwn(calls[2].input, 'model'), false)
  await rpcOf(a).handlers.updateModelMap({ roles: { 'rt-builder': { primary: 'p/missing' } } })
  await tool.execute({ agent: 'rt-builder', prompt: 'missing primary' }, callCtx)
  assert.deepEqual(sessions.get('child-4'), {}, 'unavailable primary never selects the previous model')
  const notice = b.syntheticCalls.filter(row => row.sessionID === 'parent' && row.text.startsWith('主模型不可用'))
  assert.equal(notice.length, 1)
  assert.match(notice[0].text, /rt-builder.*p\/missing.*运行时清单/)
  assert.equal(transforms.length, 1, 'only one active transform after target changes')
})

test('跨实例注册表读取失败后下一次派发重试绑定', async () => {
  const store = storageMock({ roles: { 'rt-builder': 'p/old' } })
  const aPlugin = (await import('../plugin/router-kit-t.js?retry-binding-a')).default
  const bPlugin = (await import('../plugin/router-kit-t.js?retry-binding-b')).default
  const registry = fakeRegistry(['rt-builder'])
  const transforms = []
  const apply = registry.transform
  let fail = false
  registry.transform = async fn => {
    transforms.push(fn)
    return { dispose: async () => { const index = transforms.indexOf(fn); if (index >= 0) transforms.splice(index, 1) } }
  }
  registry.list = async () => {
    if (fail) throw Error('registry offline')
    for (const fn of [...transforms]) await apply(fn)
    return { data: [...registry.docs.values()] }
  }
  const models = [catalogModel('old', 'p'), catalogModel('new', 'p')]
  const original = { name: 'subagent', options: {}, input: {}, execute: async () => ({ content: [registry.docs.get('rt-builder').model.id] }) }
  const a = await boot({ plugin: aPlugin, storage: store, agent: fakeRegistry(['rt-builder']), models })
  const b = await boot({ plugin: bPlugin, storage: store, agent: registry, models, builtinTools: { subagent: original } })
  const tool = b.tool('subagent')
  const input = { agent: 'rt-builder', prompt: 'work' }
  const context = { agent: 'rt-scout', sessionID: 'parent' }
  await rpcOf(a).handlers.updateModelMap({ roles: { 'rt-builder': { primary: 'p/new' } } })
  fail = true
  await tool.execute(input, context)
  assert.equal(registry.docs.get('rt-builder').model.id, 'old')
  fail = false
  await tool.execute(input, context)
  assert.equal(registry.docs.get('rt-builder').model.id, 'new')
  assert.equal(transforms.length, 1, 'retry replaces the stale transform instead of stacking it')
})

test('注册表读取和注册挂起有界，重试不累积 transform', async () => {
  const mod = await import('../plugin/router-kit-t.js?binding-timeouts')
  await boot({ plugin: mod.default, roles: { 'rt-builder': 'p/old' }, models: [catalogModel('old', 'p')] })
  const registry = fakeRegistry(['rt-builder'])
  const transforms = []
  let release
  let first = true
  const agent = {
    transform: fn => {
      transforms.push(fn)
      if (!first) return Promise.resolve({ dispose: async () => { const index = transforms.indexOf(fn); if (index >= 0) transforms.splice(index, 1) } })
      first = false
      return new Promise(resolve => {
        release = () => {
          const index = transforms.indexOf(fn)
          if (index >= 0) transforms.splice(index, 1)
          resolve({ dispose: async () => {} })
        }
      })
    },
    list: async () => { for (const fn of [...transforms]) await registry.transform(fn); return [...registry.docs.values()] },
  }
  const ctx = { agent, model: { list: async () => [catalogModel('old', 'p')] } }
  let start = Date.now()
  assert.equal(await mod.bindAgentModels(ctx, 'test timeout'), undefined)
  assert.ok(Date.now() - start < 6500)
  assert.equal(transforms.length, 1)
  release()
  assert.deepEqual(await mod.bindAgentModels(ctx, 'test retry'), [])
  agent.list = () => new Promise(() => {})
  start = Date.now()
  assert.equal(await mod.bindAgentModels(ctx, 'test read timeout'), undefined)
  assert.ok(Date.now() - start < 6500)
  assert.equal(transforms.length, 1)
})

test('worker 固定档位：刷新失败和超时保留快照，旧读不覆盖新保存', async () => {
  const store = storageMock({ roles: {} })
  store.map.get('models.v1').workerVariants = { 'rt-builder': 'low' }
  const isolated = (await import('../plugin/router-kit-t.js?variant-races')).default
  const kit = await boot({ plugin: isolated, storage: store, models: [{ providerID: 'p', id: 'selector', variants: { low: {}, high: {} } }] })
  const api = rpcOf(kit).handlers
  const originalGet = store.get
  const event = () => ({ kind: 'primary', sessionID: 'variant-race', agent: 'rt-builder', model: { providerID: 'p', id: 'selector', variant: 'high' } })
  store.get = async key => key === 'models.v1' ? Promise.reject(Error('offline')) : originalGet(key)
  const failed = event()
  await kit.resolve(failed)
  assert.equal(failed.model.variant, 'low')
  store.get = async key => key === 'models.v1' ? new Promise(() => {}) : originalGet(key)
  const timed = event()
  const start = Date.now()
  await kit.resolve(timed)
  assert.ok(Date.now() - start < 1500)
  assert.equal(timed.model.variant, 'low')
  let release
  store.get = key => key === 'models.v1' ? new Promise(resolve => { release = resolve }) : originalGet(key)
  const stale = event()
  const pending = kit.resolve(stale)
  await flush()
  store.get = originalGet
  await api.updateModelMap({ workerVariants: { 'rt-builder': 'high' } })
  release({ roles: {}, workerVariants: { 'rt-builder': 'low' } })
  await pending
  assert.equal(stale.model.variant, 'high')
  store.get = async key => key === 'models.v1' ? Promise.reject(Error('offline')) : originalGet(key)
  const after = event()
  await kit.resolve(after)
  assert.equal(after.model.variant, 'high')
})

test('worker 固定档位：实际模型声明、父档覆盖、角色隔离与辅助请求', async () => {
  __resetForTest()
  const store = storageMock({ roles: {} })
  store.map.get('models.v1').workerVariants = { 'rt-builder': 'turbo' }
  const kit = await boot({ storage: store, models: [
    { providerID: 'p', id: 'selector', modelID: 'upstream', variants: { turbo: {}, high: {} } },
    { providerID: 'p', id: 'backup', variants: { high: {} } },
  ] })
  const { handlers, definition } = rpcOf(kit)
  const list = await handlers.refreshModels({})
  assertRpcOutput(definition, 'refreshModels', list)
  assert.deepEqual(list.models.find(m => m.id === 'p/selector').variants, ['turbo', 'high'])
  const selected = { kind: 'primary', sessionID: 'fixed-1', agent: 'rt-builder', model: { providerID: 'p', id: 'selector', variant: 'high' } }
  await kit.resolve(selected)
  assert.equal(selected.model.variant, 'turbo')
  const fallback = { kind: 'primary', sessionID: 'fixed-2', agent: 'rt-builder', model: { providerID: 'p', id: 'backup', variant: 'high' } }
  await kit.resolve(fallback)
  assert.equal(fallback.model.variant, 'high')
  assert.equal(lastDecision().source, 'worker-variant-unavailable')
  const other = { kind: 'primary', sessionID: 'fixed-3', agent: 'rt-scout', model: { providerID: 'p', id: 'selector', variant: 'high' } }
  await kit.resolve(other)
  assert.equal(other.model.variant, 'high')
  const aux = { kind: 'summary', sessionID: 'fixed-4', agent: 'rt-builder', model: { providerID: 'p', id: 'selector', variant: 'high' } }
  await kit.resolve(aux)
  assert.equal(aux.model.variant, 'high')
})

test('RPC：主模型可清空，拒绝旧字段且不写入',async()=>{
  const kit=await boot({roles:null})
  const {handlers,definition}=rpcOf(kit)
  const next=await handlers.updateModelMap({roles:{router:{primary:'test/main'},'rt-builder':{primary:'inherit'}}})
  assertRpcOutput(definition,'updateModelMap',next)
  assert.deepEqual(next.roles,{router:{primary:'test/main'},'rt-builder':{primary:'inherit'}})
  for (const old of [{ ['common' + 'Fallback']: 'test/shared' }, { roles: { router: { primary: 'test/new', fallback: 'test/f1', tail: ['test/f2'] } } }]) {
    assert.ok(validateAgainstSchema(definition.methods.updateModelMap.input, old).length > 0)
    await assert.rejects(handlers.updateModelMap(old), /只接受/)
  }
  assert.deepEqual((await handlers.getModelMap({})).roles, next.roles)
  const cleared = await handlers.updateModelMap({roles:{router:{primary:''}}})
  assert.deepEqual(cleared.roles,{router:{primary:''},'rt-builder':{primary:'inherit'}})
})

test('UX：设置页修改默认 Agent 时回传真实备份且可解析单行配置',async()=>{
  const dir=join(scratch,'router-default-backup')
  mkdirSync(dir,{recursive:true})
  const prev=process.env.ROUTER_KIT_OPENCODE_DIR
  process.env.ROUTER_KIT_OPENCODE_DIR=dir
  try {
    const file=join(dir,'opencode.jsonc')
    writeFileSync(file,'{"plugins":[]}')
    const {handlers,definition}=rpcOf(await boot())
    const out=await handlers.updateDefaultAgent({value:'router'})
    assertRpcOutput(definition,'updateDefaultAgent',out)
    assert.equal(readFileSync(out.backupPath,'utf8'),'{"plugins":[]}')
    assert.deepEqual(JSON.parse(readFileSync(file,'utf8')),{default_agent:'router',plugins:[]})
  } finally {process.env.ROUTER_KIT_OPENCODE_DIR=prev}
})

test('UX：同一会话的手选档和补丁错误可回读，其他会话不串线', async () => {
  const kit = await boot()
  const {handlers:api, definition} = rpcOf(kit)
  await kit.say('ux-a','测试')
  await kit.resolve({sessionID:'ux-a', model:{providerID:'p',id:'m',variant:'high'}})
  const fail = {sessionID:'ux-a', agent:'build', tool:'patch', id:'call-a', status:'error', error:{message:'patch verification failed: Failed to find expected lines in a.md:\n点击'}}
  kit.toolAfter(fail)
  kit.toolAfter(fail)
  const a = await api.getSessionStatus({sessionID:'ux-a'})
  assertRpcOutput(definition,'getSessionStatus',a)
  assert.equal(a.decision.source,'pinned')
  assert.equal(a.decision.tier,'high')
  assert.equal(a.issues.length,1)
  assert.equal(a.issues[0].kind,'context')
  assert.equal(a.issues[0].effect,'none')
  assert.equal((await api.getSessionStatus({sessionID:'ux-b'})).issues.length,0)
  await kit.say('ux-a','继续')
  assert.equal((await api.getSessionStatus({sessionID:'ux-a'})).decision,undefined)
})

test('UX：壳命令报错点名拒绝的段', async () => {
  const previous = process.env.ROUTER_KIT_T_EXEC_MODE
  process.env.ROUTER_KIT_T_EXEC_MODE = 'op'
  try {
    const kit = await boot()
    assert.throws(()=>kit.toolBefore({tool:'shell',agent:'router',input:{command:'ls && mkdir x'}}),/^Error: 未执行命令.*第 2 段.*mkdir/)
  } finally { process.env.ROUTER_KIT_T_EXEC_MODE = previous }
})

const SETTINGS_KEYS = ["aggressive", "baseUrl", "gateMode", "keyEnv", "maxParallel", "maxTokens", "model", "timeoutMs", "upstreamMinutes"]

test("契约：storage 为空时 normalizeConfig 九字段齐全，aggressive 是布尔", () => {
  __resetConfigForTest()
  const cfg = __configForTest.normalizeConfig(null)
  assert.deepEqual(Object.keys(cfg).sort(), SETTINGS_KEYS)
  assert.equal(typeof cfg.aggressive, "boolean", "缺键不能再漏成 undefined")
  assert.equal(cfg.aggressive, false)
  assert.equal(typeof cfg.baseUrl, "string")
  assert.equal(typeof cfg.model, "string")
  assert.equal(typeof cfg.keyEnv, "string")
  assert.equal(cfg.keyEnv.length > 0, true, "keyEnv 有内置默认值")
  assert.equal(typeof cfg.timeoutMs, "number")
  assert.equal(typeof cfg.gateMode, "string")
  assert.equal(["enforce", "observe"].includes(cfg.gateMode), true)
  assert.equal(typeof cfg.upstreamMinutes, "number")
  assert.equal(typeof cfg.maxTokens, "number")
  assert.equal(cfg.maxParallel, null, "未设置就是 null（契约 anyOf number|null）")
})

test("契约：storage 为空时 getSettings 输出合规（aggressive 是布尔，不是 undefined）", async () => {
  const kit = await boot({ settings: null })
  const { definition, handlers } = rpcOf(kit)
  const out = await handlers.getSettings({})
  assertRpcOutput(definition, "getSettings", out)
  assert.deepEqual(Object.keys(out.settings).sort(), SETTINGS_KEYS)
  assert.equal(typeof out.settings.aggressive, "boolean")
  assert.equal(out.schemaVersion, 1)
  assert.equal(["done", "unknown", "skipped", "failed"].includes(out.migration.status), true)
  assert.equal(typeof out.savedAt, "number")
})

test("契约：updateDefaultAgent 输出恰好是 value + configPath（就是设置页保存失败的那次调用）", async () => {
  const dir = join(scratch, "rpc-default-agent")
  mkdirSync(dir, { recursive: true })
  const configFile = join(dir, "opencode.jsonc")
  writeFileSync(configFile, '{ "default_agent": "router" }\n')
  const previousDir = process.env.ROUTER_KIT_OPENCODE_DIR
  process.env.ROUTER_KIT_OPENCODE_DIR = dir
  try {
    const kit = await boot({ settings: null })
    const { definition, handlers } = rpcOf(kit)
    const out = await handlers.updateDefaultAgent({ value: "router" })
    assert.deepEqual(Object.keys(out).sort(), ["configPath", "value"], "键必须是 configPath，不是 path")
    assert.equal(out.value, "router")
    assert.equal(out.configPath, configFile)
    assertRpcOutput(definition, "updateDefaultAgent", out)
    assert.match(readFileSync(configFile, "utf8"), /"default_agent": "router"/, "值真的写进了沙箱配置")
  } finally {
    if (previousDir === undefined) delete process.env.ROUTER_KIT_OPENCODE_DIR
    else process.env.ROUTER_KIT_OPENCODE_DIR = previousDir
  }
})

test("契约：updateSettings 输出合规，逐字段保存不受必填约束，且未写的 aggressive 不落盘", async () => {
  const kit = await boot({ settings: null })
  const { definition, handlers } = rpcOf(kit)
  // 设置页每次只传改动的字段（gui.jsx 的 save({ timeoutMs })），patch 侧不能有必填。
  const out = await handlers.updateSettings({ patch: { timeoutMs: 1234 } })
  assertRpcOutput(definition, "updateSettings", out)
  assert.equal(out.settings.timeoutMs, 1234)
  assert.equal(typeof out.savedAt, "number")
  assert.deepEqual(Object.keys(out.settings).sort(), SETTINGS_KEYS)
  const stored = await kit.storage.get("settings.v1")
  assert.equal(
    Object.prototype.hasOwnProperty.call(stored.settings, "aggressive"),
    false,
    "没写过 aggressive 就不该落盘：写死 false 会让 ROUTER_KIT_T_AGGRESSIVE 永久失效",
  )
})

test("RPC 输出：其余方法逐个对齐 declared schema，缺键/多键/类型不符都会红", async () => {
  const dir = join(scratch, "rpc-output-sandbox")
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, "opencode.jsonc"),
    JSON.stringify({ provider: { example: { name: "example", models: { "cfg-only": { name: "cfg only" } } } } }),
  )
  const previousDir = process.env.ROUTER_KIT_OPENCODE_DIR
  process.env.ROUTER_KIT_OPENCODE_DIR = dir
  try {
    const kit = await boot({
      settings: null,
      models: [{ providerID: "example", modelID: "rt-model", name: "rt model", capabilities: { tools: true } }],
      agent: {
        list: async () => [
          { id: "router", mode: "primary" },
          { id: "rt-deep", mode: "all" },
          { id: "rt-exec", mode: "subagent" },
          { id: "rt-hidden", mode: "primary", hidden: true },
        ],
      },
    })
    const { definition, handlers } = rpcOf(kit)

    assert.deepEqual(await handlers.ping({}), { ok: true })

    const map = await handlers.getModelMap({})
    assertRpcOutput(definition, "getModelMap", map)
    assert.equal(typeof map.path, "string")
    assert.equal(typeof map.roles, "object")
    for (const [role, entry] of Object.entries(map.roles)) {
      assert.deepEqual(Object.keys(entry), ["primary"], `${role} 只允许 primary`)
      assert.equal(typeof entry.primary, "string")
    }

    const listed = await handlers.listModels({})
    assertRpcOutput(definition, "listModels", listed)
    assert.equal(typeof listed.refreshedAt, "number")
    const ids = listed.models.map((model) => model.id)
    assert.ok(ids.includes("example/rt-model"), "运行时模型在清单里")
    assert.ok(ids.includes("example/cfg-only"), "配置里声明但没启用的模型也在清单里")
    for (const model of listed.models) {
      assert.equal(typeof model.name, "string")
      assert.equal(["runtime", "config"].includes(model.source), true)
    }

    const refreshed = await handlers.refreshModels({})
    assertRpcOutput(definition, "refreshModels", refreshed)
    assert.equal(typeof refreshed.refreshedAt, "number")

    // lastDecision 只有真判定过才有：先验"没有这个键"，再验"有就必须带 number 的 at"。
    const bare = await handlers.getDiagnostics({ limit: 5 })
    assertRpcOutput(definition, "getDiagnostics", bare)
    assert.equal(["follow", "fixed"].includes(bare.effectiveJudge.mode), true)
    assert.equal(["done", "unknown", "skipped", "failed"].includes(bare.migration.status), true)
    assert.equal(Object.prototype.hasOwnProperty.call(bare, "lastDecision"), false, "没判定过就不给这个字段")
    for (const entry of bare.logs) {
      assert.equal(typeof entry.time, "string")
      assert.equal(typeof entry.level, "string")
      assert.equal(typeof entry.event, "string")
      assert.equal(typeof entry.message, "string")
    }

    await kit.say('rpc-decision','测试手选')
    await kit.resolve({sessionID:'rpc-decision',model:{providerID:'p',id:'m',variant:'high'}})
    const withDecision = await handlers.getDiagnostics({ limit: 5 })
    assert.equal(withDecision.lastDecision.source,'pinned')
    assertRpcOutput(definition, "getDiagnostics", withDecision)
    assert.equal(typeof withDecision.lastDecision, "object")
    assert.equal(typeof withDecision.lastDecision.at, "number", "at 不能是 undefined")

    const retried = await handlers.retryMigration({})
    assertRpcOutput(definition, "retryMigration", retried)
    assert.equal(["done", "unknown", "skipped", "failed"].includes(retried.status), true)

    const agent = await handlers.getDefaultAgent({})
    assertRpcOutput(definition, "getDefaultAgent", agent)
    assert.equal(typeof agent.value, "string")
    assert.equal(typeof agent.configPath, "string")
    assert.deepEqual(agent.available, ["router", "rt-deep"], "subagent 与 hidden 不能进默认 agent 清单")
  } finally {
    if (previousDir === undefined) delete process.env.ROUTER_KIT_OPENCODE_DIR
    else process.env.ROUTER_KIT_OPENCODE_DIR = previousDir
  }
})

/* --- 并发写同一文件：派活拍基线 + worker 写入比对 ---------------------------------------------
 * 目标：两个 worker 改同一个文件时不静默覆盖。edit 只要 oldString 仍唯一命中就天然重放（放行），
 * write 是整覆盖（拒绝）；oldString 命中不了 / 不唯一就是冲突（拒绝并说清原因）。
 * 基线先按 callId 记，execute.after 拿到子会话 id 后 re-key，子会话 idle 释放时丢弃。
 * ------------------------------------------------------------------------------------------- */
const canonicalLike = (p) => String(p ?? "").replace(/\\/g, "/").toLowerCase()
const { __baselineParseForTest, __baselineEntryForTest, __baselineSeedForTest, __baselineHookForTest } = await import(
  "../plugin/router-kit-t.js"
)

test("baseline 解析：文档与代码扩展名都进清单（代码是并发改动的重灾区）", async () => {
  const base = join(scratch, "baseline-parse")
  const one = __baselineParseForTest("第1片\n可改文件：`a.md`、`b.js`", base).map(canonicalLike)
  assert.deepEqual(one.sort(), [canonicalLike(join(base, "a.md")), canonicalLike(join(base, "b.js"))].sort(), "a.md 与 b.js 都进清单")
  const two = __baselineParseForTest("可改文件（只允许这些）：\n- `x.json`\n- `y.md`\n- `z.mjs`", base).map(canonicalLike)
  assert.deepEqual(
    two.sort(),
    [canonicalLike(join(base, "x.json")), canonicalLike(join(base, "y.md")), canonicalLike(join(base, "z.mjs"))].sort(),
  )
  const three = __baselineParseForTest("可改文件：\n- `C:/tmp/notes.md`\n- `sub/log.txt`。\n- `src/main.js`", base).map(canonicalLike)
  assert.deepEqual(
    three.sort(),
    [canonicalLike(resolve("C:/tmp/notes.md")), canonicalLike(join(base, "sub/log.txt")), canonicalLike(join(base, "src/main.js"))].sort(),
    "绝对路径原样认，相对路径按项目根拼，句号结尾不吞进路径",
  )
  assert.equal(__baselineParseForTest("没有任何清单的派活", base).length, 0, "解析不出来就是空数组，不猜")
  // 裸文件名正则从 BASELINE_EXT 生成：代码路径不带反引号、不带盘符也要认出来。
  const bare = __baselineParseForTest("可改文件：plugin/a.ts 与 test/b.py", base).map(canonicalLike)
  assert.deepEqual(bare.sort(), [canonicalLike(join(base, "plugin/a.ts")), canonicalLike(join(base, "test/b.py"))].sort())
  // 依赖与构建产物不盯：那里没人手工合并，拍快照只是浪费。
  const ignored = __baselineParseForTest("可改文件：`node_modules/x/i.js`、`dist/o.js`、`.git/hooks/p.py`、`src/keep.js`", base).map(canonicalLike)
  assert.deepEqual(ignored, [canonicalLike(join(base, "src/keep.js"))], "node_modules/.git/dist 里的路径直接跳过")
})

test("baseline：派活后文件被别人改了 -> worker write 整覆盖被拒（基线按子会话 re-key）", async () => {
  __resetForTest()
  const kit = await boot()
  try {
    const table = [TODO_HEADER, TODO_SEP, todoRow(1, "写文档", "rt-deep", "notes.md", "B1")]
    await inFreshCwd("baseline-write", table, async ({ dir }) => {
      const file = join(dir, "notes.md")
      writeFileSync(file, "v1\n")
      const prompt = "第1片\n预算 5 分钟\n可改文件：notes.md"
      kit.toolBefore({ ...dispatchOf("ses_bw", "rt-deep", prompt), id: "call_bw" })
      kit.toolAfter({
        tool: "subagent",
        sessionID: "ses_bw",
        id: "call_bw",
        result: { metadata: { sessionID: "ses_bw_child" } },
        input: { agent: "rt-deep", prompt },
      })
      assert.equal(__baselineEntryForTest("call_bw"), null, "callId 那份基线已迁走")
      const entry = __baselineEntryForTest("ses_bw_child")
      assert.ok(entry, "基线落在子会话 id 上")
      assert.deepEqual(entry.paths.map(canonicalLike), [canonicalLike(file)])
      assert.deepEqual(Object.values(entry.snapshot), ["v1\n"])

      writeFileSync(file, "被另一片先写了\n")
      const event = { agent: "rt-verify", tool: "write", sessionID: "ses_bw_child", input: { filePath: file, content: "整覆盖\n" } }
      kit.toolBefore(event)
      assert.equal(event.tool, "ledger_ack", "write 整覆盖被改写成 ack，不落盘")
      assert.equal(event.input.ok, false)
      assert.match(event.input.reason, /拒绝整文件覆盖/)
      assert.equal(readFileSync(file, "utf8"), "被另一片先写了\n", "别人的改动没有被覆盖")
    })
  } finally {
    __resetForTest()
  }
})

test("baseline：edit 遇到文件已变但 oldString 仍唯一 -> 放行并 rebase 基线", async () => {
  __resetForTest()
  const kit = await boot()
  try {
    await inFreshCwd("baseline-edit-replay", [], async ({ dir }) => {
      const file = join(dir, "notes.md")
      writeFileSync(file, "## 标题\n正文\n")
      __baselineSeedForTest("ses_edit_ok", [file])
      writeFileSync(file, "## 标题\n正文\n另一片追加的一行\n")
      const event = {
        agent: "rt-verify",
        tool: "edit",
        sessionID: "ses_edit_ok",
        input: { filePath: file, oldString: "## 标题", newString: "## 新标题" },
      }
      kit.toolBefore(event)
      assert.equal(event.tool, "edit", "oldString 仍唯一命中：两块改动不重叠，天然重放")
      const after = __baselineEntryForTest("ses_edit_ok")
      assert.deepEqual(Object.values(after.snapshot), ["## 标题\n正文\n另一片追加的一行\n"], "基线更新到最新内容")
    })
  } finally {
    __resetForTest()
  }
})

test("baseline：edit 的 oldString 已被别人改掉 -> 冲突，文件不动", async () => {
  __resetForTest()
  const kit = await boot()
  try {
    await inFreshCwd("baseline-edit-conflict", [], async ({ dir }) => {
      const file = join(dir, "notes.md")
      writeFileSync(file, "## 标题\n正文\n")
      __baselineSeedForTest("ses_edit_clash", [file])
      writeFileSync(file, "## 另一片换掉的标题\n正文\n")
      const event = {
        agent: "rt-verify",
        tool: "edit",
        sessionID: "ses_edit_clash",
        input: { filePath: file, oldString: "## 标题", newString: "## 新标题" },
      }
      kit.toolBefore(event)
      assert.equal(event.tool, "ledger_ack")
      assert.equal(event.input.ok, false)
      assert.match(event.input.reason, /冲突/)
      assert.equal(readFileSync(file, "utf8"), "## 另一片换掉的标题\n正文\n", "冲突时一个字节都不动")
    })
  } finally {
    __resetForTest()
  }
})

test("baseline：清单外的文件不管", async () => {
  __resetForTest()
  const kit = await boot()
  try {
    await inFreshCwd("baseline-undeclared", [], async ({ dir }) => {
      const declared = join(dir, "notes.md")
      const other = join(dir, "other.md")
      writeFileSync(declared, "v1\n")
      writeFileSync(other, "o1\n")
      __baselineSeedForTest("ses_undeclared", [declared])
      writeFileSync(declared, "别人改了\n")
      writeFileSync(other, "other 也被别人改了\n")
      const event = { agent: "rt-verify", tool: "write", sessionID: "ses_undeclared", input: { filePath: other, content: "x\n" } }
      kit.toolBefore(event)
      assert.equal(event.tool, "write", "不在声明清单里 -> 一律放行")
    })
  } finally {
    __resetForTest()
  }
})

test("baseline：router 的写入不经基线守卫（它走代写）", async () => {
  __resetForTest()
  const kit = await boot()
  try {
    await inFreshCwd("baseline-router", [], async ({ dir }) => {
      const file = join(dir, "notes.md")
      writeFileSync(file, "v1\n")
      __baselineSeedForTest("router_sess", [file])
      writeFileSync(file, "被 worker 改了\n")
      const event = { agent: "router", tool: "write", sessionID: "router_sess", input: { filePath: file, content: "覆盖\n" } }
      __baselineHookForTest(kit.ctx, event)
      assert.equal(event.tool, "write", "router 不在基线守卫的范围内")
      assert.equal(event.input.content, "覆盖\n")
    })
  } finally {
    __resetForTest()
  }
})

test("baseline：TTL 过期的基线不再拦，顺手丢掉", async () => {
  __resetForTest()
  const kit = await boot()
  try {
    await inFreshCwd("baseline-ttl", [], async ({ dir }) => {
      const file = join(dir, "notes.md")
      writeFileSync(file, "v1\n")
      __baselineSeedForTest("ses_ttl", [file], Date.now() - 2 * 60 * 60 * 1000)
      writeFileSync(file, "被别人改了\n")
      const event = { agent: "rt-verify", tool: "write", sessionID: "ses_ttl", input: { filePath: file, content: "x\n" } }
      kit.toolBefore(event)
      assert.equal(event.tool, "write", "过了 TTL 就不再判并发")
      assert.equal(__baselineEntryForTest("ses_ttl"), null, "过期基线被清掉")
    })
  } finally {
    __resetForTest()
  }
})

test("baseline：声明的是 .js -> 改完 .js 再整覆盖，被拒", async () => {
  __resetForTest()
  const kit = await boot()
  try {
    await inFreshCwd("baseline-js-write", [], async ({ dir }) => {
      const file = join(dir, "plugin", "a.js")
      mkdirSync(join(dir, "plugin"), { recursive: true })
      writeFileSync(file, "export const a = 1\n")
      const declared = __baselineParseForTest("第1片\n可改文件：`plugin/a.js`", dir).map(canonicalLike)
      assert.deepEqual(declared, [canonicalLike(file)], ".js 现在进基线清单")
      __baselineSeedForTest("ses_js_write", [file])
      writeFileSync(file, "export const a = 2 // 另一片改的\n")
      const event = { agent: "rt-deep", tool: "write", sessionID: "ses_js_write", input: { filePath: file, content: "整覆盖\n" } }
      kit.toolBefore(event)
      assert.equal(event.tool, "ledger_ack", "整覆盖被改写成 ack")
      assert.equal(event.input.ok, false)
      assert.match(event.input.reason, /拒绝整文件覆盖/)
      assert.equal(readFileSync(file, "utf8"), "export const a = 2 // 另一片改的\n", "别人的改动没被覆盖")
    })
  } finally {
    __resetForTest()
  }
})

test("baseline：.ts 被改过但 edit 的 oldString 仍唯一 -> 放行", async () => {
  __resetForTest()
  const kit = await boot()
  try {
    await inFreshCwd("baseline-ts-edit", [], async ({ dir }) => {
      const file = join(dir, "src", "b.ts")
      mkdirSync(join(dir, "src"), { recursive: true })
      writeFileSync(file, "export function f() {\n  return 1\n}\n")
      assert.deepEqual(__baselineParseForTest("可改文件：`src/b.ts`", dir).map(canonicalLike), [canonicalLike(file)])
      __baselineSeedForTest("ses_ts_edit", [file])
      writeFileSync(file, "export function f() {\n  return 1\n}\n// 另一片追加的注释\n")
      const event = {
        agent: "rt-verify",
        tool: "edit",
        sessionID: "ses_ts_edit",
        input: { filePath: file, oldString: "return 1", newString: "return 2" },
      }
      kit.toolBefore(event)
      assert.equal(event.tool, "edit", "oldString 仍唯一命中，两块改动不重叠")
      assert.equal(event.input.ok, undefined, "没有被改写成 ack")
      const after = __baselineEntryForTest("ses_ts_edit")
      assert.equal(Object.values(after.snapshot)[0], "export function f() {\n  return 1\n}\n// 另一片追加的注释\n", "基线 rebase 到新内容")
    })
  } finally {
    __resetForTest()
  }
})

test("baseline：文件已变时 patch 被拒（hunk 上下文可能失效）", async () => {
  __resetForTest()
  const kit = await boot()
  try {
    await inFreshCwd("baseline-patch", [], async ({ dir }) => {
      const file = join(dir, "plugin", "c.js")
      mkdirSync(join(dir, "plugin"), { recursive: true })
      writeFileSync(file, "line1\nline2\nline3\n")
      __baselineSeedForTest("ses_patch", [file])
      writeFileSync(file, "line1\n另一片改过的 line2\nline3\n")
      for (const tool of ["patch", "apply_patch"]) {
        const event = {
          agent: "rt-deep",
          tool,
          sessionID: "ses_patch",
          input: { patchText: "*** Begin Patch\n*** Add File: readme.txt\n+note\n*** Update File: plugin/c.js\n@@\n-line2\n+line2b\n*** End Patch" },
        }
        kit.toolBefore(event)
        assert.equal(event.tool, "ledger_ack", `${tool} 被改写成 ack`)
        assert.equal(event.input.ok, false, `${tool} 被拒`)
        assert.match(event.input.reason, /补丁/, "拒绝文案点名补丁上下文失效")
      }
      assert.equal(readFileSync(file, "utf8"), "line1\n另一片改过的 line2\nline3\n", "补丁一个字节都没落盘")
      // 没被别人动过的文件，patch 照常放行。
      const clean = join(dir, "plugin", "d.js")
      writeFileSync(clean, "x\ny\n")
      __baselineSeedForTest("ses_patch_ok", [clean])
      const ok = { agent: "rt-deep", tool: "patch", sessionID: "ses_patch_ok", input: { filePath: clean, patchText: "x" } }
      kit.toolBefore(ok)
      assert.equal(ok.tool, "patch", "文件没变过 -> patch 不拦")
    })
  } finally {
    __resetForTest()
  }
})

/* --- 连续补丁（#25）：同一子会话的 patch/apply_patch 连续操作与保护 ------------------------------ */
const patch25 = (...ops) => `*** Begin Patch\n${ops.join("\n")}\n*** End Patch`
const update25 = (path, body) => `*** Update File: ${path}\n${body}`
const snap25 = (key) => Object.values(__baselineEntryForTest(key).snapshot)[0]

test("baseline：同一子会话连续补丁（patch/apply_patch、Add→Update、LF/CRLF）逐次放行并推进后像", async () => {
  __resetForTest()
  const kit = await boot()
  try {
    await inFreshCwd("baseline-continuous", [], async ({ dir }) => {
      for (const tool of ["patch", "apply_patch"]) {
        const rel = `${tool}-notes.js`
        const file = join(dir, rel)
        writeFileSync(file, "line1\nline2\nline3\n")
        const session = `ses_cont_${tool}`
        __baselineSeedForTest(session, [file])
        const first = {
          agent: "rt-deep", tool, sessionID: session, id: `call_${tool}_1`,
          input: { patchText: patch25(update25(rel, "@@\n line1\n-line2\n+line2b\n line3")) },
        }
        kit.toolBefore(first)
        assert.equal(first.tool, tool, `${tool} 第一次补丁放行`)
        writeFileSync(file, "line1\nline2b\nline3\n")
        kit.toolAfter({ ...first, status: "completed", result: { metadata: { ok: true } } })
        const second = {
          ...first, id: `call_${tool}_2`,
          input: { patchText: patch25(update25(rel, "@@\n line1\n-line2b\n+line2c\n line3")) },
        }
        kit.toolBefore(second)
        assert.equal(second.tool, tool, `${tool} 同一子会话第二次补丁放行`)
        writeFileSync(file, "line1\nline2c\nline3\n")
        kit.toolAfter({ ...second, status: "completed", result: { metadata: { ok: true } } })
        assert.equal(snap25(session), "line1\nline2c\nline3\n", `${tool} 基线推进到实际后像`)
      }
      // 新文件 Add -> Update
      const added = join(dir, "brand-new.js")
      __baselineSeedForTest("ses_cont_add", [added])
      const addEvent = {
        agent: "rt-deep", tool: "patch", sessionID: "ses_cont_add", id: "call_add_1",
        input: { patchText: patch25("*** Add File: brand-new.js", "+export const x = 1") },
      }
      kit.toolBefore(addEvent)
      assert.equal(addEvent.tool, "patch", "新文件 Add 放行")
      writeFileSync(added, "export const x = 1\n")
      kit.toolAfter({ ...addEvent, status: "completed", result: { metadata: { ok: true } } })
      const updEvent = {
        agent: "rt-deep", tool: "patch", sessionID: "ses_cont_add", id: "call_add_2",
        input: { patchText: patch25(update25("brand-new.js", "@@\n-export const x = 1\n+export const x = 2")) },
      }
      kit.toolBefore(updEvent)
      assert.equal(updEvent.tool, "patch", "新文件 Add→Update 连续补丁放行")
      writeFileSync(added, "export const x = 2\n")
      kit.toolAfter({ ...updEvent, status: "completed", result: { metadata: { ok: true } } })
      assert.equal(snap25("ses_cont_add"), "export const x = 2\n", "新文件基线推进")
      // 整份 CRLF：补丁文本 CRLF，落盘 CRLF，基线按实际字节比较
      const crlfFile = join(dir, "crlf-notes.js")
      writeFileSync(crlfFile, "a1\r\na2\r\na3\r\n")
      __baselineSeedForTest("ses_cont_crlf", [crlfFile])
      const crlf1 = {
        agent: "rt-deep", tool: "apply_patch", sessionID: "ses_cont_crlf", id: "call_crlf_1",
        input: { patchText: "*** Begin Patch\r\n*** Update File: crlf-notes.js\r\n@@\r\n a1\r\n-a2\r\n+a2b\r\n a3\r\n*** End Patch" },
      }
      kit.toolBefore(crlf1)
      assert.equal(crlf1.tool, "apply_patch", "CRLF 第一次补丁放行")
      writeFileSync(crlfFile, "a1\r\na2b\r\na3\r\n")
      kit.toolAfter({ ...crlf1, status: "completed", result: { metadata: { ok: true } } })
      const crlf2 = {
        ...crlf1, id: "call_crlf_2",
        input: { patchText: "*** Begin Patch\r\n*** Update File: crlf-notes.js\r\n@@\r\n a1\r\n-a2b\r\n+a2c\r\n a3\r\n*** End Patch" },
      }
      kit.toolBefore(crlf2)
      assert.equal(crlf2.tool, "apply_patch", "CRLF 第二次补丁放行")
      writeFileSync(crlfFile, "a1\r\na2c\r\na3\r\n")
      kit.toolAfter({ ...crlf2, status: "completed", result: { metadata: { ok: true } } })
      assert.equal(snap25("ses_cont_crlf"), "a1\r\na2c\r\na3\r\n", "基线保存实际 CRLF 字节")
    })
  } finally {
    __resetForTest()
  }
})

test("baseline：补丁间外插写与落盘至 after 间外插写不被吞掉且不推进基线", async () => {
  __resetForTest()
  const kit = await boot()
  try {
    await inFreshCwd("baseline-patch-ext", [], async ({ dir }) => {
      const file = join(dir, "ext.js")
      writeFileSync(file, "l1\nl2\nl3\n")
      __baselineSeedForTest("ses_ext", [file])
      const p1 = {
        agent: "rt-deep", tool: "patch", sessionID: "ses_ext", id: "ext_1",
        input: { patchText: patch25(update25("ext.js", "@@\n l1\n-l2\n+l2a\n l3")) },
      }
      kit.toolBefore(p1)
      assert.equal(p1.tool, "patch")
      writeFileSync(file, "l1\nl2a\nl3\n")
      kit.toolAfter({ ...p1, status: "completed", result: { metadata: { ok: true } } })
      // 补丁间外插写：下一次预检必须整补拒绝，外部内容保留
      writeFileSync(file, "l1\nOUTSIDE\nl3\n")
      const p2 = {
        ...p1, id: "ext_2",
        input: { patchText: patch25(update25("ext.js", "@@\n l1\n-l2a\n+l2b\n l3")) },
      }
      kit.toolBefore(p2)
      assert.equal(p2.tool, "ledger_ack")
      assert.equal(p2.input.ok, false)
      assert.match(p2.input.reason, /补丁/)
      assert.equal(readFileSync(file, "utf8"), "l1\nOUTSIDE\nl3\n", "补丁间外插写保留")
      // 落盘到 after 之间外插写：after 不符预期，不提交后像
      const file2 = join(dir, "ext2.js")
      writeFileSync(file2, "x1\nx2\nx3\n")
      __baselineSeedForTest("ses_ext2", [file2])
      const p3 = {
        agent: "rt-deep", tool: "apply_patch", sessionID: "ses_ext2", id: "ext_3",
        input: { patchText: patch25(update25("ext2.js", "@@\n x1\n-x2\n+x2a\n x3")) },
      }
      kit.toolBefore(p3)
      assert.equal(p3.tool, "apply_patch")
      writeFileSync(file2, "x1\nINJECTED\nx3\n")
      kit.toolAfter({ ...p3, status: "completed", result: { metadata: { ok: true } } })
      assert.equal(snap25("ses_ext2"), "x1\nx2\nx3\n", "磁盘不符预期不提交后像")
      const p4 = { ...p3, id: "ext_4" }
      kit.toolBefore(p4)
      assert.equal(p4.tool, "ledger_ack", "注入后下一次补丁被拒")
      assert.equal(readFileSync(file2, "utf8"), "x1\nINJECTED\nx3\n", "注入内容保留")
    })
  } finally {
    __resetForTest()
  }
})

test("baseline：失败、无状态回调、失败元数据与无调用 ID 均不推进，失败后可重试", async () => {
  __resetForTest()
  const kit = await boot()
  try {
    await inFreshCwd("baseline-patch-fail", [], async ({ dir }) => {
      const file = join(dir, "fail.js")
      writeFileSync(file, "f1\nf2\nf3\n")
      __baselineSeedForTest("ses_fail", [file])
      const mk = (id) => ({
        agent: "rt-deep", tool: "patch", sessionID: "ses_fail", id,
        input: { patchText: patch25(update25("fail.js", "@@\n f1\n-f2\n+f2a\n f3")) },
      })
      const f1 = mk("fail_1")
      kit.toolBefore(f1)
      assert.equal(f1.tool, "patch")
      kit.toolAfter({ ...f1, status: "error", error: { message: "boom" } })
      assert.equal(snap25("ses_fail"), "f1\nf2\nf3\n", "失败回调不推进")
      const f2 = mk("fail_2")
      kit.toolBefore(f2)
      assert.equal(f2.tool, "patch", "失败后原基线未动，重试放行")
      writeFileSync(file, "f1\nf2a\nf3\n")
      // 缺 status 的旧形状回调不得视作成功
      kit.toolAfter({ ...f2, output: "ok", result: { metadata: { ok: true } } })
      assert.equal(snap25("ses_fail"), "f1\nf2\nf3\n", "无 status 回调不推进")
      // 被消费后的迟到/重复回调也不推进
      kit.toolAfter({ ...f2, status: "completed", result: { metadata: { ok: true } } })
      assert.equal(snap25("ses_fail"), "f1\nf2\nf3\n", "重复回调不推进")
      const f3 = mk("fail_3")
      kit.toolBefore(f3)
      assert.equal(f3.tool, "ledger_ack", "基线未推进，已变磁盘触发拒绝")
      // completed 但带失败元数据/拒绝 ack
      const fileMeta = join(dir, "meta.js")
      writeFileSync(fileMeta, "h1\nh2\nh3\n")
      __baselineSeedForTest("ses_meta", [fileMeta])
      const m1 = {
        agent: "rt-deep", tool: "patch", sessionID: "ses_meta", id: "meta_1",
        input: { patchText: patch25(update25("meta.js", "@@\n h1\n-h2\n+h2m\n h3")) },
      }
      kit.toolBefore(m1)
      assert.equal(m1.tool, "patch")
      writeFileSync(fileMeta, "h1\nh2m\nh3\n")
      kit.toolAfter({ ...m1, status: "completed", result: { metadata: { ok: false, conflict: true } } })
      assert.equal(snap25("ses_meta"), "h1\nh2\nh3\n", "失败元数据/拒绝 ack 不推进")
      const m2 = { ...m1, id: "meta_2" }
      kit.toolBefore(m2)
      assert.equal(m2.tool, "ledger_ack")
      // 无调用 ID：precheck 不登记 pending，after 再成功也不推进
      const fileNoId = join(dir, "noid.js")
      writeFileSync(fileNoId, "n1\nn2\nn3\n")
      __baselineSeedForTest("ses_noid", [fileNoId])
      const noId = {
        agent: "rt-deep", tool: "patch", sessionID: "ses_noid",
        input: { patchText: patch25(update25("noid.js", "@@\n n1\n-n2\n+n2a\n n3")) },
      }
      kit.toolBefore(noId)
      assert.equal(noId.tool, "patch", "无 ID 时静态预检仍通过")
      writeFileSync(fileNoId, "n1\nn2a\nn3\n")
      kit.toolAfter({ ...noId, status: "completed", result: { metadata: { ok: true } } })
      assert.equal(snap25("ses_noid"), "n1\nn2\nn3\n", "无 ID 回调不推进")
      const afterId = { ...noId, id: "noid_late" }
      kit.toolBefore(afterId)
      assert.equal(afterId.tool, "ledger_ack", "无 ID 时后续补丁被拒")
    })
  } finally {
    __resetForTest()
  }
})

test("baseline：跨会话同调用 ID、无归属/乱序/重复回调不推进，匹配回调只消费一次", async () => {
  __resetForTest()
  const kit = await boot()
  try {
    await inFreshCwd("baseline-patch-owner", [], async ({ dir }) => {
      const aFile = join(dir, "a.js")
      const bFile = join(dir, "b.js")
      writeFileSync(aFile, "v1\nv2\nv3\n")
      writeFileSync(bFile, "v1\nv2\nv3\n")
      __baselineSeedForTest("ses_owner_a", [aFile])
      __baselineSeedForTest("ses_owner_b", [bFile])
      const pa = {
        agent: "rt-deep", tool: "patch", sessionID: "ses_owner_a", id: "shared_call",
        input: { patchText: patch25(update25("a.js", "@@\n v1\n-v2\n+v2A\n v3")) },
      }
      kit.toolBefore(pa)
      assert.equal(pa.tool, "patch")
      // 跨会话同 ID、无归属会话、错 ID 的 after 都不得消费或推进
      kit.toolAfter({ agent: "rt-deep", tool: "patch", sessionID: "ses_owner_b", id: "shared_call", status: "completed", result: { metadata: { ok: true } } })
      kit.toolAfter({ ...pa, sessionID: "", status: "completed", result: { metadata: { ok: true } } })
      kit.toolAfter({ ...pa, id: "other_call", status: "completed", result: { metadata: { ok: true } } })
      assert.equal(snap25("ses_owner_a"), "v1\nv2\nv3\n", "错配/无归属/乱序回调不推进")
      assert.equal(snap25("ses_owner_b"), "v1\nv2\nv3\n", "其他会话快照不动")
      // 匹配回调才提交，且只消费一次
      writeFileSync(aFile, "v1\nv2A\nv3\n")
      kit.toolAfter({ ...pa, status: "completed", result: { metadata: { ok: true } } })
      assert.equal(snap25("ses_owner_a"), "v1\nv2A\nv3\n", "匹配的原始子会话回调提交")
      // 重复回调不覆盖此后外部写入
      writeFileSync(aFile, "v1\nLATE\nv3\n")
      kit.toolAfter({ ...pa, status: "completed", result: { metadata: { ok: true } } })
      assert.equal(snap25("ses_owner_a"), "v1\nv2A\nv3\n", "重复回调不重复提交")
      const next = {
        ...pa, id: "next_call",
        input: { patchText: patch25(update25("a.js", "@@\n v1\n-v2A\n+v2B\n v3")) },
      }
      kit.toolBefore(next)
      assert.equal(next.tool, "ledger_ack", "重复回调后基线仍是已确认后像，外部写入保留")
      assert.equal(readFileSync(aFile, "utf8"), "v1\nLATE\nv3\n")
    })
  } finally {
    __resetForTest()
  }
})

test("baseline：多文件补丁部分冲突整补拒绝，全过后按文件提交且未触及文件快照不变", async () => {
  __resetForTest()
  const kit = await boot()
  try {
    await inFreshCwd("baseline-patch-multi", [], async ({ dir }) => {
      const a = join(dir, "m-a.js")
      const b = join(dir, "m-b.js")
      const c = join(dir, "m-c.js")
      writeFileSync(a, "a1\n")
      writeFileSync(b, "b1\n")
      writeFileSync(c, "c1\n")
      __baselineSeedForTest("ses_multi_refuse", [a, b, c])
      writeFileSync(b, "b-other\n")
      const multiOps = [
        update25("m-a.js", "@@\n-a1\n+a2"),
        update25("m-b.js", "@@\n-b1\n+b2"),
      ]
      const refused = {
        agent: "rt-deep", tool: "patch", sessionID: "ses_multi_refuse", id: "multi_r1",
        input: { patchText: patch25(...multiOps) },
      }
      kit.toolBefore(refused)
      assert.equal(refused.tool, "ledger_ack", "部分冲突整补拒绝")
      assert.equal(refused.input.ok, false)
      assert.match(refused.input.reason, /补丁/)
      assert.equal(readFileSync(a, "utf8"), "a1\n", "拒绝时其他目标也没动")
      const refusedSnap = __baselineEntryForTest("ses_multi_refuse").snapshot
      assert.equal(Object.values(refusedSnap)[0], "a1\n")
      assert.equal(Object.values(refusedSnap)[1], "b1\n")
      assert.equal(Object.values(refusedSnap)[2], "c1\n")

      const a2 = join(dir, "ok-a.js")
      const b2 = join(dir, "ok-b.js")
      const c2 = join(dir, "ok-c.js")
      writeFileSync(a2, "a1\n")
      writeFileSync(b2, "b1\n")
      writeFileSync(c2, "c1\n")
      __baselineSeedForTest("ses_multi_ok", [a2, b2, c2])
      const okBefore = {
        agent: "rt-deep", tool: "patch", sessionID: "ses_multi_ok", id: "multi_1",
        input: { patchText: patch25(update25("ok-a.js", "@@\n-a1\n+a2"), update25("ok-b.js", "@@\n-b1\n+b2")) },
      }
      kit.toolBefore(okBefore)
      assert.equal(okBefore.tool, "patch", "多文件全目标预检通过")
      writeFileSync(a2, "a2\n")
      writeFileSync(b2, "b2\n")
      kit.toolAfter({ ...okBefore, status: "completed", result: { metadata: { ok: true } } })
      const okSnap = __baselineEntryForTest("ses_multi_ok").snapshot
      assert.equal(Object.values(okSnap)[0], "a2\n", "a 推进到实际后像")
      assert.equal(Object.values(okSnap)[1], "b2\n", "b 推进到实际后像")
      assert.equal(Object.values(okSnap)[2], "c1\n", "未触及文件 c 的快照不被顺带刷新")
      // 未触及的 c 之后被外插写，patch c 仍被拒
      writeFileSync(c2, "c-other\n")
      const cEvent = {
        agent: "rt-deep", tool: "patch", sessionID: "ses_multi_ok", id: "multi_c",
        input: { patchText: patch25(update25("ok-c.js", "@@\n-c1\n+c2")) },
      }
      kit.toolBefore(cEvent)
      assert.equal(cEvent.tool, "ledger_ack", "未触及文件的外插写不被前一次提交吞掉")
      assert.equal(readFileSync(c2, "utf8"), "c-other\n")
      // 已触及的 a 可以继续第二次补丁
      const aNext = {
        agent: "rt-deep", tool: "patch", sessionID: "ses_multi_ok", id: "multi_2",
        input: { patchText: patch25(update25("ok-a.js", "@@\n-a2\n+a3")) },
      }
      kit.toolBefore(aNext)
      assert.equal(aNext.tool, "patch", "已提交文件可继续补丁")
    })
  } finally {
    __resetForTest()
  }
})

test('UX：纯上下文尾段拦截，并向模型返回非成功回执', async()=>{
  const kit=await boot()
  await inFreshCwd('ux-patch', [], async()=>{
    const event={id:'call-ux-patch',tool:'patch',agent:'router',sessionID:'ux-patch',input:{patchText:'*** Begin Patch\n*** Update File: .router/sessions/ux-patch/todo.md\n@@\n-旧\n+新\n@@\n 点击\n*** End Patch'}}
    kit.toolBefore(event)
    assert.equal(event.tool,'ledger_ack')
    const result=await kit.tool(event.tool).execute(event.input,{})
    assert.equal(result.metadata.ok,false)
    kit.toolAfter({...event,status:'completed',result})
    const status=await rpcOf(kit).handlers.getSessionStatus({sessionID:'ux-patch'})
    assert.equal(status.issues[0].effect,'none')
    assert.equal(status.issues[0].kind,'format')
  })
})

test("baseline：2MB 上限——300KB 的 .js 进基线，3MB 的不进", async () => {
  __resetForTest()
  try {
    await inFreshCwd("baseline-size", [], async ({ dir }) => {
      const big = join(dir, "big.js")
      const huge = join(dir, "huge.js")
      writeFileSync(big, `// ${"a".repeat(300 * 1024)}\n`)
      writeFileSync(huge, `// ${"b".repeat(3 * 1024 * 1024)}\n`)
      __baselineSeedForTest("ses_size", [big, huge])
      const keys = Object.keys(__baselineEntryForTest("ses_size").snapshot).map(canonicalLike)
      assert.deepEqual(keys, [canonicalLike(big)], "300KB 收，3MB 因超上限跳过")
    })
  } finally {
    __resetForTest()
  }
})

/* --- 阶段 3 #22：执行权门、取消与失联保护（实验开关 ROUTER_KIT_T_RECOVERY=1） ------------------- */
const P3_FILES = { 1: "plugin/router-kit-t.js", 2: "test/router-kit-t.test.mjs", 3: "plugin/router-kit-t.js" }
const P3_TABLE = planned([
  TODO_HEADER, TODO_SEP,
  todoRow(1, "改门", "rt-builder", P3_FILES[1], "B1"),
  todoRow(2, "补测", "rt-verify", P3_FILES[2], "B1"),
  todoRow(3, "交叉", "rt-scout", P3_FILES[3], "B2"),
])
function withP3Env(extra = {}) {
  const keys = ["ROUTER_KIT_T_RECOVERY", "ROUTER_KIT_T_GATE", "ROUTER_KIT_T_GATE_MODE", "ROUTER_KIT_T_FILE_CLASH", "ROUTER_KIT_T_RECOVERY_TIMEOUT_MS", ...Object.keys(extra)]
  const saved = {}
  for (const key of keys) saved[key] = process.env[key]
  process.env.ROUTER_KIT_T_RECOVERY = "1"
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  return () => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
    __resetForTest()
  }
}
const p3Prompt = (sliceId, agent) => `#${sliceId} 第${sliceId}片\n可改文件：${P3_FILES[sliceId]}\n预算 4 分钟`
const p3Event = (parent, sliceId, agent, id) => ({ ...dispatchOf(parent, agent, p3Prompt(sliceId, agent)), id })
async function p3Dispatch(kit, parent, sliceId, agent, childID, id) {
  const event = p3Event(parent, sliceId, agent, id)
  kit.toolBefore(event)
  if (childID) {
    kit.toolAfter({ ...event, result: { metadata: { sessionID: childID } } })
  }
  return event
}
const p3Ready = (extra = {}) => ({
  sessionID: extra.sessionID,
  status: "completed",
  background: [],
  messages: [{ info: { role: "assistant", id: extra.messageId ?? "msg-p3-ready", tokens_out: 20 }, parts: [{ type: "text", text: "STATUS: ready\nFILES: none" }] }],
  ...extra,
})

test("P3-A 执行权门两条入口同判且 observe 不降级；同片/相交拒绝、独立片推进", async () => {
  const restore = withP3Env({ ROUTER_KIT_T_GATE_MODE: "observe", ROUTER_KIT_T_FILE_CLASH: "0" })
  const kit = await boot()
  try {
    await inFreshCwd("p3-a-entries", P3_TABLE, async () => {
      const parent = "p3-a-entries"
      await p3Dispatch(kit, parent, 1, "rt-builder", "", "call-a1")
      // 同片新尝试：preflight 与真门同判，observe 不降级
      const input = { agent: "rt-builder", prompt: p3Prompt(1, "rt-builder") }
      const pre = preflightOf(kit, parent, input)
      assert.equal(pre.ok, false, "preflight 拒绝未证停的同片新尝试")
      assert.match(pre.rejection, /执行权门/)
      assert.throws(() => kit.toolBefore(p3Event(parent, 1, "rt-builder", "call-a2")), /执行权门/, "真门同判")
      // 跨角色但同文件路径相交 -> 拒绝
      assert.throws(() => kit.toolBefore(p3Event(parent, 3, "rt-scout", "call-a3")), /执行权门/, "跨角色路径相交拒绝")
      // 不同文件独立片 -> 放行
      assert.doesNotThrow(() => kit.toolBefore(p3Event(parent, 2, "rt-verify", "call-a4")), "独立片继续推进")
      assert.equal(__inflightSnapshotForTest(parent).length, 2, "被拒的尝试未登记")
      // 关闭开关后保持 3.6.1 行为：同片可再派
      process.env.ROUTER_KIT_T_RECOVERY = "0"
      assert.doesNotThrow(() => kit.toolBefore(p3Event(parent, 1, "rt-builder", "call-a5")))
    })
  } finally {
    restore()
  }
})

test("P3-A 同 child 合法续派沿用 attempt 与包装 sessionID；跨 Task / 未知续派拒绝", async () => {
  const restore = withP3Env()
  const kit = await boot()
  try {
    await inFreshCwd("p3-a-resume", P3_TABLE, async () => {
      const parent = "p3-a-resume"
      await p3Dispatch(kit, parent, 1, "rt-builder", "ses-p3-child", "call-r1")
      // 续派同 child、同 Task、同修订：放行且不涨 attempt
      const resume = p3Event(parent, 1, "rt-builder", "call-r2")
      resume.input.sessionID = "ses-p3-child"
      assert.doesNotThrow(() => kit.toolBefore(resume), "合法续派")
      kit.toolAfter(resume)
      const [afterResume] = __inflightSnapshotForTest(parent)
      assert.equal(afterResume.attempt, 1, "续派沿用 attempt")
      assert.equal(afterResume.childSessionID, "ses-p3-child", "包装保留 sessionID")
      // 续派目标没绑定记录 -> 拒绝新建
      const ghost = p3Event(parent, 2, "rt-verify", "call-r3")
      ghost.input.sessionID = "ses-not-bound"
      assert.throws(() => kit.toolBefore(ghost), /执行权门/)
      // 同 child 借续派改到别的 Task -> 拒绝
      const crossTask = p3Event(parent, 2, "rt-verify", "call-r4")
      crossTask.input.sessionID = "ses-p3-child"
      assert.throws(() => kit.toolBefore(crossTask), /执行权门/)
    })
  } finally {
    restore()
  }
})

test("P3-C 裸 idle / 空回执 / background 未清不解锁执行权；两次 TTL 仍保留证据", async () => {
  const restore = withP3Env({ ROUTER_KIT_T_MAX_PARALLEL: "0" })
  const kit = await boot()
  try {
    await inFreshCwd("p3-c-bare", P3_TABLE, async () => {
      const parent = "p3-c-bare"
      const idle = (await import("../plugin/router-kit-t.js"))
      await p3Dispatch(kit, parent, 1, "rt-builder", "ses-p3-bare", "call-b1")
      // 裸 idle
      kit.idle({ sessionID: "ses-p3-bare", background: [] })
      let [rec] = __inflightSnapshotForTest(parent)
      assert.equal(rec.stopConfirmed ?? false, false, "裸 idle 不证停")
      assert.equal(rec.released ?? false, false, "裸 idle 不释放容量")
      assert.throws(() => kit.toolBefore(p3Event(parent, 1, "rt-builder", "call-b2")), /执行权门/, "裸 idle 仍阻塞同 Task")
      // background 仍含 child：不得提交
      kit.idle({ sessionID: "ses-p3-bare", status: "completed", background: ["ses-p3-bare"], messages: p3Ready().messages })
      ;[rec] = __inflightSnapshotForTest(parent)
      assert.equal(rec.stopConfirmed ?? false, false, "background 未清不证停")
      // 再派独立续派（新一轮）走空回执
      await p3Dispatch(kit, parent, 2, "rt-verify", "ses-p3-empty", "call-b3")
      kit.idle({ sessionID: "ses-p3-empty", status: "completed", background: [], messages: [{ info: { role: "assistant", id: "m-empty", tokens_out: 0 }, parts: [] }] })
      const emptyRec = __inflightSnapshotForTest(parent).find((row) => row.childSessionID === "ses-p3-empty")
      assert.equal(emptyRec.stopConfirmed ?? false, false, "空回执不证停")
      assert.equal(emptyRec.released ?? false, false, "空回执不释放容量")
      assert.throws(() => kit.toolBefore(p3Event(parent, 2, "rt-verify", "call-b4")), /执行权门|empty-reply/, "空回执仍阻塞同 Task")
      // 两次 TTL：记录不被删（留证据与冲突占用）
      for (let i = 0; i < 2; i += 1) {
        __backdateInflightForTest(parent, 2 * 26 * 60 * 1000)
        idle.__sweepInflightForTest()
      }
      const rows = __inflightSnapshotForTest(parent)
      assert.equal(rows.length, 2, "未证停记录不因 TTL 删除")
      assert.ok(rows.some((row) => row.childSessionID === "ses-p3-bare"))
      assert.throws(() => kit.toolBefore(p3Event(parent, 3, "rt-scout", "call-b5")), /执行权门/, "超时后仍占冲突")
    })
  } finally {
    restore()
  }
})

test("P3-C 已证停后显式重试新建 attempt；旧未证停不得被 superseded 覆盖", async () => {
  const restore = withP3Env({ ROUTER_KIT_T_MAX_PARALLEL: "0" })
  const kit = await boot()
  try {
    await inFreshCwd("p3-c-confirmed", P3_TABLE, async () => {
      const parent = "p3-c-confirmed"
      await p3Dispatch(kit, parent, 1, "rt-builder", "ses-p3-c1", "call-c1")
      // 明确本轮终态 + 有内容 + 无 background 冲突 -> 证停释放
      kit.idle(p3Ready({ sessionID: "ses-p3-c1" }))
      let rec = __inflightSnapshotForTest(parent).find((row) => row.childSessionID === "ses-p3-c1")
      assert.equal(rec.stopConfirmed, true, "明确终态且无 background 冲突才证停")
      assert.equal(rec.released, true, "证停释放容量与执行权")
      // 显式重试：新 attempt=2，旧尝试保留为证据
      await p3Dispatch(kit, parent, 1, "rt-builder", "ses-p3-c2", "call-c2")
      const rows = __inflightSnapshotForTest(parent)
      const second = rows.find((row) => row.childSessionID === "ses-p3-c2")
      const first = rows.find((row) => row.childSessionID === "ses-p3-c1")
      assert.equal(second.attempt, 2, "已证停再试新建 attempt+1")
      assert.equal(first.superseded, true, "已证停旧尝试可标 superseded")
      // 未证停尝试不得被新尝试覆盖：先让 second 停在未证停，手动派新尝试应被拒且不改写
      kit.idle({ sessionID: "ses-p3-c2", background: [] })
      assert.throws(() => kit.toolBefore(p3Event(parent, 1, "rt-builder", "call-c3")), /执行权门/)
      const kept = __inflightSnapshotForTest(parent).find((row) => row.childSessionID === "ses-p3-c2")
      assert.equal(kept.superseded ?? false, false, "未证停旧尝试不得被 superseded")
      assert.equal(kept.unknown, true, "裸 idle 保持 unknown")
    })
  } finally {
    restore()
  }
})

test("P3-C 取消真/假/异常/悬挂都先记响应，未证实保持 unknown；明确终态才释放", async () => {
  const restore = withP3Env({ ROUTER_KIT_T_MAX_PARALLEL: "0", ROUTER_KIT_T_RECOVERY_TIMEOUT_MS: "40" })
  const sessions = [
    { ...cancelChild("ses-p3-true", "p3-c-true", "rt-builder") },
    { ...cancelChild("ses-p3-false", "p3-c-false", "rt-builder") },
    { ...cancelChild("ses-p3-err", "p3-c-err", "rt-builder") },
    { ...cancelChild("ses-p3-hang", "p3-c-hang", "rt-builder") },
    { ...cancelChild("ses-p3-done", "p3-c-done", "rt-builder"), outcome: "cancelled" },
  ]
  const kit = await boot({ sessions, interrupt: { "ses-p3-false": false } })
  try {
    await inFreshCwd("p3-c-cancel", P3_TABLE, async () => {
      const originalInterrupt = kit.ctx.session.interrupt
      kit.ctx.session.interrupt = async ({ sessionID }) => {
        if (sessionID === "ses-p3-err") throw new Error("transport broke")
        if (sessionID === "ses-p3-hang") return new Promise(() => {})
        return originalInterrupt({ sessionID })
      }
      const cases = [
        ["p3-c-true", "ses-p3-true", true],
        ["p3-c-false", "ses-p3-false", true],
        ["p3-c-err", "ses-p3-err", true],
        ["p3-c-hang", "ses-p3-hang", true],
        ["p3-c-done", "ses-p3-done", true],
      ]
      for (const [parent, child, expectedUnknown] of cases) {
        await p3Dispatch(kit, parent, 1, "rt-builder", child, `call-${child}`)
        const result = JSON.parse((await kit.tool("router_cancel").execute({ sessions: [child] }, { sessionID: parent })).content)
        const rec = __inflightSnapshotForTest(parent).find((row) => row.childSessionID === child)
        assert.ok(rec.cancelResponse && typeof rec.cancelResponse === "object", `${child}: 响应先记录`)
        if (parent === "p3-c-done") {
          assert.equal(rec.stopConfirmed, true, "宿主明确终态才证停")
          assert.equal(rec.released, true, "明确终态且无 background 冲突才释放")
          assert.deepEqual(result.cancelled, [child], "中断成功且已证停计入 cancelled")
        } else {
          assert.equal(rec.stopConfirmed ?? false, false, `${child}: 未证实不得单独确认停止`)
          assert.equal(rec.unknown, expectedUnknown, `${child}: 保持 unknown`)
          assert.equal(rec.released ?? false, false, `${child}: 未释放`)
          assert.equal(result.running >= 1, true, `${child}: 仍计入运行/未确认`)
        }
      }
    })
  } finally {
    restore()
  }
})

test("P3-C 失联查询限时标 unknown 阻塞同文件、独立任务继续", async () => {
  const restore = withP3Env({ ROUTER_KIT_T_MAX_PARALLEL: "0", ROUTER_KIT_T_RECOVERY_TIMEOUT_MS: "30" })
  const kit = await boot()
  try {
    await inFreshCwd("p3-c-lost", P3_TABLE, async () => {
      const parent = "p3-c-lost"
      // list 悬挂：after 无 child ID，恢复关联超时即标 unknown(query-timeout)，不无限等
      kit.ctx.session.list = () => new Promise(() => {})
      const pendingEvent = p3Event(parent, 1, "rt-builder", "call-lost")
      kit.toolBefore(pendingEvent)
      kit.toolAfter({ ...pendingEvent, output: "started" })
      await waitFor(() => __inflightSnapshotForTest(parent).some((row) => row.unknown === true), { label: "lost query timeout" })
      const [lost] = __inflightSnapshotForTest(parent)
      assert.equal(lost.unknownReason, "query-timeout", "超时标 unknown 原因")
      // 未证停仍阻塞同片与相交片
      assert.throws(() => kit.toolBefore(p3Event(parent, 1, "rt-builder", "call-lost2")), /执行权门/)
      assert.throws(() => kit.toolBefore(p3Event(parent, 3, "rt-scout", "call-lost3")), /执行权门/)
      // 不冲突任务继续
      assert.doesNotThrow(() => kit.toolBefore(p3Event(parent, 2, "rt-verify", "call-lost4")), "独立片继续")
    })
  } finally {
    restore()
  }
})

test("P3-C 自动修复不续跑未证停 / 无 taskKey / 作废任务", async () => {
  const restore = withP3Env({ ROUTER_KIT_T_MAX_PARALLEL: "0" })
  const resumed = []
  const events = []
  let deliver
  const iterable = {
    async *[Symbol.asyncIterator]() {
      for (;;) {
        if (!events.length) await new Promise((resolve) => { deliver = resolve })
        while (events.length) {
          const event = events.shift()
          if (event === null) return
          yield event
        }
      }
    },
  }
  const emit = (event) => { events.push(event); const wake = deliver; deliver = null; wake?.() }
  const kit = await boot({ event: { subscribe: async () => iterable } })
  const originalPrompt = kit.ctx.session.prompt
  kit.ctx.session.prompt = async (payload) => { resumed.push(payload) }
  try {
    await inFreshCwd("p3-c-repair", P3_TABLE, async () => {
      const parent = "p3-c-repair"
      await p3Dispatch(kit, parent, 1, "rt-builder", "ses-p3-repair", "call-rp1")
      // 已绑定有 taskKey 但未证停：不自动续跑
      emit({ data: { sessionID: "ses-p3-repair", error: { type: "provider.transport", message: "ECONNRESET" } } })
      await new Promise((resolve) => setTimeout(resolve, 40))
      // 没有任何记录的未关联 child：不自动续跑
      emit({ data: { sessionID: "ses-p3-orphan", error: { type: "provider.transport", message: "ECONNRESET" } } })
      await new Promise((resolve) => setTimeout(resolve, 40))
      assert.equal(resumed.filter((payload) => payload.sessionID === "ses-p3-repair").length, 0, "未证停不续跑")
      assert.equal(resumed.filter((payload) => payload.sessionID === "ses-p3-orphan").length, 0, "未关联不续跑")
      // 已证停的关联任务仍允许修复（恢复模式不扩大也不无故阻断正例）
      kit.idle(p3Ready({ sessionID: "ses-p3-repair" }))
      emit({ data: { sessionID: "ses-p3-repair", error: { type: "provider.transport", message: "ECONNRESET" } } })
      await waitFor(() => resumed.some((payload) => payload.sessionID === "ses-p3-repair"), { label: "confirmed repair resume" })
      emit(null)
    })
  } finally {
    emit(null)
    restore()
  }
})

const p3Fresh = async (name, todoLines, fn) => {
  const dir = mkdtempSync(join(tmpdir(), `rkt-p3-${name}-`))
  mkdirSync(join(dir, ".router"), { recursive: true })
  if (todoLines !== undefined) writeFileSync(join(dir, ".router", "todo.md"), todoLines === "" ? "" : todoLines.join(String.fromCharCode(10)) + String.fromCharCode(10))
  const previous = process.cwd()
  process.chdir(dir)
  try { return await fn({ dir }) } finally { process.chdir(previous); try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }) } catch {} }
}
/* --- 阶段 3 #23：重启对账、修订隔离与反例记录（P3-B / P3-D） ---------------------------------- */
const P3B_TABLE = planned([
  TODO_HEADER, TODO_SEP,
  todoRow(1, "改门", "rt-builder", "plugin/router-kit-t.js", "B1"),
  todoRow(2, "补测", "rt-builder", "test/router-kit-t.test.mjs", "B1"),
  todoRow(3, "独立", "rt-verify", "docs/out.md", "B2"),
])

test("P3-B 重启对账：保守拒写→无网络预热后异步对账；强关联/缺绑定 unknown/无观测提示；不误绑、不猜时间窗；超时后巡检恢复；投影一致", async () => {
  const restore = withP3Env({ ROUTER_KIT_T_MAX_PARALLEL: "0", ROUTER_KIT_T_RECOVERY_TIMEOUT_MS: "30" })
  try {
    await p3Fresh("p3-b-restart", P3B_TABLE, async ({ dir }) => {
      const parent = "p3-b-restart"
      const ledgerText = readFileSync(join(dir, ".router", "todo.md"), "utf8")
      const sessionLedger = join(dir, ".router", "sessions", parent, "todo.md")
      mkdirSync(dirname(sessionLedger), { recursive: true })
      writeFileSync(sessionLedger, ledgerText)
      // 旧账本与旧进度：实验开启时 setup/巡检不得删除。
      const old = new Date(Date.now() - 400 * 24 * 3600 * 1000)
      utimesSync(sessionLedger, old, old)

      const rows = [
        { id: "ses-b-ambig1", parentID: parent, agent: "rt-builder", prompt: "普通派活，没有任何片号标记", time: { created: 1000 } },
        { id: "ses-b-ambig2", parentID: parent, agent: "rt-builder", prompt: "", time: { created: 2000 } },
        { id: "ses-b-strong", parentID: parent, agent: "rt-builder", prompt: "#1 第1片\n可改文件：plugin/router-kit-t.js", time: { created: 3000 } },
        { id: "ses-b-other", parentID: "p3-b-elsewhere", agent: "rt-builder", prompt: "#1 第1片", time: { created: 4000 } },
      ]
      const kit = await boot({ sessions: rows })
      const listCalls = []
      let hanging = true
      let release
      const normalList = (query = {}) => {
        if (!query.cursor) return { data: rows.slice(0, 2), cursor: { next: "page2" } }
        return { data: rows.slice(2) }
      }
      kit.ctx.session.list = async (query = {}) => {
        listCalls.push(query)
        if (hanging && !query.cursor) return new Promise((resolve) => { release = () => resolve(normalList(query)) })
        return normalList(query)
      }
      // setup 不联网：未触发 prompt 前 list 一次都不调。
      assert.equal(listCalls.length, 0, "setup 不联网不调 session.list")
      // 首次真门在旧账本尚未核对时保守拒写。
      assert.throws(() => kit.toolBefore(p3Event(parent, 3, "rt-verify", "call-b-gate")), /重启后旧账本.*尚未完成对账/, "未对账保守拒写")
      // 预检 / 快照只读不触发对账写。
      const pre = preflightOf(kit, parent, { agent: "rt-verify", prompt: p3Prompt(3, "rt-verify") })
      assert.equal(pre.ok, false)
      assert.match(pre.rejection, /尚未完成对账/)
      const beforeSnap = await rpcOf(kit).handlers.getSessionStatus({ sessionID: parent })
      assert.equal(listCalls.length, 0, "预检/快照不触发 list")
      assert.equal(__inflightSnapshotForTest(parent).length, 0, "快照不写 inflight")
      const beforeInflight = JSON.parse((await kit.tool("router_inflight").execute({}, { sessionID: parent })).content)
      assert.equal(beforeInflight.count, 0, "router_inflight 只读")
      assert.ok(beforeSnap && typeof beforeSnap === "object")

      // 父会话 prompt 预热后异步对账：同 owner+父 去重（两次 say 只发起一次 list 链）。
      void kit.say(parent, "开始")
      void kit.say(parent, "再来一次")
      await waitFor(() => listCalls.length === 1, { label: "dedupe reconcile start" })
      assert.equal(listCalls.length, 1, "owner+父去重只发起一次对账")
      // 查询超时：失败后仍保持保守拒写，不得把空/超时当停止。
      await waitFor(() => true, { label: "noop" })
      await new Promise((resolve) => setTimeout(resolve, 80))
      assert.throws(() => kit.toolBefore(p3Event(parent, 3, "rt-verify", "call-b-timeout")), /重启后旧账本.*尚未完成对账/, "查询超时仍保守拒写")
      // 恢复查询后 60s 巡检重查（补对账）并再次分页对账。
      hanging = false
      __sweepInflightForTest(parent)
      await waitFor(() => __inflightSnapshotForTest(parent).some((row) => row.childSessionID === "ses-b-strong"), { label: "restart reconcile restored" })
      await waitFor(() => listCalls.length >= 3, { label: "paginated list" })
      assert.ok(ledgerText.length > 0)
      // 旧账本不被 setup 巡检删除。
      assert.equal(existsSync(sessionLedger), true, "恢复开启时暂缓清理旧账本")
      const snap = __inflightSnapshotForTest(parent)
      const strong = snap.find((row) => row.childSessionID === "ses-b-strong")
      assert.ok(strong, "强关联 child 恢复")
      assert.equal(strong.taskKey, "1:1", "强关联按显式片号绑定正确任务")
      assert.equal(strong.unknown, true, "无宿主终态证据保持 unknown，不误报完成")
      assert.equal(strong.unknownReason, "restart-restored")
      assert.equal(strong.stopConfirmed ?? false, false, "不猜停止")
      assert.deepEqual(strong.rowPaths, ["plugin/router-kit-t.js"], "恢复范围来自账本行")
      // 两个同角色候选缺显式标记：保留无 taskKey 的 unknown，不误绑 #2。
      for (const id of ["ses-b-ambig1", "ses-b-ambig2"]) {
        const rec = snap.find((row) => row.childSessionID === id)
        assert.ok(rec, `${id} 保留 unknown`)
        assert.equal(rec.unknown, true)
        assert.equal(rec.unknownReason, "restart-unbound")
        assert.equal(rec.taskKey, "", "缺绑定保留无 taskKey")
        assert.deepEqual(rec.rowPaths, [], "范围未知")
      }
      assert.equal(snap.some((row) => row.taskKey === "1:2" && row.childSessionID), false, "两同角色候选不误绑 #2")
      // 旧表无观测（#2 无任何匹配 / 空列表不算停止）：保留 unknown 并留人工核对原因。
      const unobserved = snap.filter((row) => row.unknownReason === "restart-unobserved")
      assert.ok(unobserved.some((row) => row.taskKey === "1:2"), "无观测旧行保留 unknown")
      assert.ok(unobserved.every((row) => row.stopConfirmed === false), "无观测不当作已停止")
      // 范围未知/冲突阻塞写；独立且不相交仍因未知范围被阻断。
      assert.throws(() => kit.toolBefore(p3Event(parent, 3, "rt-verify", "call-b-after")), /执行权门/, "恢复后未证停仍阻塞")
      // router_inflight 与 getSessionStatus 投影一致。
      const rpc = rpcOf(kit).handlers
      const listing = JSON.parse((await kit.tool("router_inflight").execute({}, { sessionID: parent })).content)
      const snapRpc = await rpc.getSessionStatus({ sessionID: parent })
      const listedStrong = listing.inflight.find((row) => row.childSessionID === "ses-b-strong")
      assert.ok(listedStrong, "router_inflight 投影恢复记录")
      assert.equal(listedStrong.taskKey, "1:1")
      const rpcStrong = snapRpc.tasks.find((task) => task.taskKey === "1:1" && task.childID === "ses-b-strong")
      assert.ok(rpcStrong, "getSessionStatus 投影出恢复任务")
      assert.equal(rpcStrong.dispatchState, listedStrong.state, "两投影 dispatchState 一致")
      assert.equal(rpcStrong.taskState, "running", "未证停任务保持 running，不误报 Run 完成")
      assert.notEqual(snapRpc.tasks.some((task) => task.taskKey === "1:2" && task.childID === "ses-b-ambig1"), true)
    })
  } finally {
    restore()
  }
})

test("P3-B 空列表不当停止；墙钟回拨不猜时间窗；独立 ESM 实例复核重启对账与投影", async () => {
  const restore = withP3Env({ ROUTER_KIT_T_MAX_PARALLEL: "0", ROUTER_KIT_T_RECOVERY_TIMEOUT_MS: "40" })
  try {
    await p3Fresh("p3-b-empty", planned([TODO_HEADER, TODO_SEP, todoRow(1, "改门", "rt-builder", "plugin/router-kit-t.js", "B1")]), async ({ dir }) => {
      const parent = "p3-b-empty"
      const ledgerText = readFileSync(join(dir, ".router", "todo.md"), "utf8")
      const sessionLedger = join(dir, ".router", "sessions", parent, "todo.md")
      mkdirSync(dirname(sessionLedger), { recursive: true })
      writeFileSync(sessionLedger, ledgerText)
      const kit = await boot({ sessions: [] })
      kit.ctx.session.list = async () => ({ data: [] })
      // 空列表：不得当作已停止；旧行保持 unknown 并提示人工核对。
      void kit.say(parent, "继续")
      await waitFor(() => __inflightSnapshotForTest(parent).length > 0, { label: "empty list reconcile" })
      const rows = __inflightSnapshotForTest(parent)
      assert.equal(rows.every((row) => row.unknown === true && row.stopConfirmed === false), true, "空列表不当停止")
      assert.ok(rows.some((row) => row.unknownReason === "restart-unobserved" && row.taskKey === "1:1"))
      const snap = await rpcOf(kit).handlers.getSessionStatus({ sessionID: parent })
      assert.notEqual(snap.runState ?? snap.tasks?.every((task) => task.taskState === "succeeded"), true, "不误报 Run 完成")
    })

    await p3Fresh("p3-b-esm", planned([TODO_HEADER, TODO_SEP, todoRow(1, "改门", "rt-builder", "plugin/router-kit-t.js", "B1")]), async ({ dir }) => {
      const parent = "p3-b-esm"
      const ledgerText = readFileSync(join(dir, ".router", "todo.md"), "utf8")
      const sessionLedger = join(dir, ".router", "sessions", parent, "todo.md")
      mkdirSync(dirname(sessionLedger), { recursive: true })
      writeFileSync(sessionLedger, ledgerText)
      // 独立 ESM 实例（不同模块实例）复核：墙钟回拨/极旧 created 不参与猜代次，只按显式强关联恢复。
      const fresh = await import(`../plugin/router-kit-t.js?p3b-independent=${Date.now()}`)
      const sessions = [
        { id: "ses-esm-strong", parentID: parent, agent: "rt-builder", prompt: "#1 第1片\n可改文件：plugin/router-kit-t.js", time: { created: 1 } },
        { id: "ses-esm-other", parentID: parent, agent: "rt-builder", prompt: "", time: { created: Date.now() + 9999999 } },
      ]
      const kit = await boot({ plugin: fresh.default, sessions })
      kit.ctx.session.list = async () => ({ data: sessions })
      void kit.say(parent, "启动")
      await waitFor(() => kit.ctx && true, { label: "noop" })
      const rpc = rpcOf(kit).handlers
      await waitFor(async () => {
        const snap = await rpc.getSessionStatus({ sessionID: parent })
        return snap.tasks.some((task) => task.taskKey === "1:1" && task.childID === "ses-esm-strong")
      }, { label: "independent esm reconcile" })
      const status = await rpc.getSessionStatus({ sessionID: parent })
      const strongTask = status.tasks.find((task) => task.taskKey === "1:1" && task.childID === "ses-esm-strong")
      assert.ok(strongTask, "独立 ESM 实例按强关联恢复（不看时间窗）")
      assert.equal(strongTask.taskState, "running", "未证停保持 running")
      // 未绑定 child 不误绑到 #1，作为无 taskKey unknown 保留。
      assert.equal(status.tasks.some((task) => task.childID === "ses-esm-other" && task.taskKey === "1:1"), false, "不误绑同角色另一 child")
      const listing = JSON.parse((await kit.tool("router_inflight").execute({}, { sessionID: parent })).content)
      const bound = listing.inflight.find((row) => row.childSessionID === "ses-esm-strong")
      assert.ok(bound)
      assert.equal(bound.taskKey, strongTask.taskKey)
      assert.equal(bound.state, strongTask.dispatchState)
      const unboundRow = listing.inflight.find((row) => row.childSessionID === "ses-esm-other")
      assert.ok(unboundRow, "缺绑定 child 保留 unknown 证据行")
      assert.equal(unboundRow.taskKey, "")
      assert.equal(unboundRow.unknown, true)
    })
  } finally {
    restore()
  }
})

test("P3-D 修订：旧片作废禁派、在飞旧片一次取消、替代片等证停、独立片继续；迟到旧结果不勾新账/不通知", async () => {
  const restore = withP3Env({ ROUTER_KIT_T_MAX_PARALLEL: "0", ROUTER_KIT_T_RECOVERY_TIMEOUT_MS: "40" })
  try {
    await p3Fresh("p3-d-revision", P3B_TABLE, async ({ dir }) => {
      const parent = "p3-d-revision"
      let interrupts = 0
      const kit = await boot()
      const originalInterrupt = kit.ctx.session.interrupt
      kit.ctx.session.interrupt = async (payload) => { interrupts += 1; return originalInterrupt(payload) }
      // 先派旧片 #1（已绑定 child）。
      await p3Dispatch(kit, parent, 1, "rt-builder", "ses-d-old", "call-d1")
      // 修订账本：旧片名加 [作废:r1]，新增唯一片号 #4 [修订:r2:替代#1]；#3 独立片不动。
      const revised = planned([
        TODO_HEADER, TODO_SEP,
        todoRow(1, "改门 [作废:r1]", "rt-builder", "plugin/router-kit-t.js", "B1"),
        todoRow(2, "补测", "rt-builder", "test/router-kit-t.test.mjs", "B1"),
        todoRow(3, "独立", "rt-verify", "docs/out.md", "B2"),
        todoRow(4, "改门 v2 [修订:r2:替代#1]", "rt-builder", "plugin/router-kit-t.js", "B2"),
      ]).join("\n") + "\n"
      const sessionLedger = join(dir, ".router", "sessions", parent, "todo.md")
      mkdirSync(dirname(sessionLedger), { recursive: true })
      writeFileSync(sessionLedger, revised)
      // 触发修订（prompt 钩子）：已绑定旧片请求取消一次（interrupt），保持 unknown 未证停。
      await kit.say(parent, "修订后检查")
      await waitFor(() => __inflightSnapshotForTest(parent).some((row) => row.childSessionID === "ses-d-old" && row.cancelRequested === true), { label: "revision cancel requested" })
      await waitFor(() => __inflightSnapshotForTest(parent).some((row) => row.childSessionID === "ses-d-old" && row.cancelResponse != null), { label: "revision cancel response recorded" })
      assert.equal(interrupts, 1, "revision interrupt once")
      let old = __inflightSnapshotForTest(parent).find((row) => row.childSessionID === "ses-d-old")
      assert.equal(old.revisionVoided, true, "旧片记录标记修订作废")
      assert.equal(old.unknown, true)
      assert.equal(old.stopConfirmed ?? false, false, "interrupt 响应不单独确认停止")
      assert.ok(old.cancelResponse && old.cancelResponse.interrupted === true, "先记录取消响应")
      // 再次门/独立片触发：不重复请求取消。
      assert.throws(() => kit.toolBefore(p3Event(parent, 1, "rt-builder", "call-d2")), /修订已作废/, "旧片禁派")
      assert.throws(() => kit.toolBefore({ ...p3Event(parent, 4, "rt-builder", "call-d3") }), /等待旧片 #1 尝试证停/, "替代片等旧尝试证停")
      assert.equal(interrupts, 1, "取消只请求一次")
      // 独立片继续（范围不相交）。
      assert.doesNotThrow(() => kit.toolBefore(p3Event(parent, 3, "rt-verify", "call-d4")), "独立片继续推进")
      assert.equal(interrupts, 1, "独立片不重复请求取消")
      // 迟到旧结果：显式成功 idle 只留旧记录，不勾新账、不混写进度、不发新通知。
      const noticesBefore = kit.syntheticCalls.length
      kit.idle(p3Ready({ sessionID: "ses-d-old" }))
      await new Promise((resolve) => setTimeout(resolve, 30))
      const ledgerAfter = readFileSync(sessionLedger, "utf8")
      assert.equal(/改门 v2[^\n]*✅|\[x\]/.test(ledgerAfter), false, "旧结果不勾新账 #4")
      assert.equal(kit.syntheticCalls.slice(noticesBefore).some((call) => String(call?.text ?? "").includes("改门")), false, "旧片迟到不发新通知")
      old = __inflightSnapshotForTest(parent).find((row) => row.childSessionID === "ses-d-old")
      assert.equal(old.revisionVoided, true, "旧记录保留证据")
      assert.equal(old.completeState, "ready", "旧结果仅留旧记录")
      // 旧尝试证停后替代片才可派。
      await waitFor(() => __inflightSnapshotForTest(parent).find((row) => row.childSessionID === "ses-d-old")?.stopConfirmed === true, { label: "old confirmed stopped" })
      assert.doesNotThrow(() => kit.toolBefore(p3Event(parent, 4, "rt-builder", "call-d5")), "旧尝试证停后替代片可派")
    })
  } finally {
    restore()
  }
})

test("P3-D 无标记 rowIntent 变化只冻结核对，不猜修订；未绑定旧片保留 unknown", async () => {
  const restore = withP3Env({ ROUTER_KIT_T_MAX_PARALLEL: "0", ROUTER_KIT_T_RECOVERY_TIMEOUT_MS: "30" })
  try {
    await p3Fresh("p3-d-freeze", planned([TODO_HEADER, TODO_SEP, todoRow(1, "改门", "rt-builder", "plugin/router-kit-t.js", "B1")]), async ({ dir }) => {
      const parent = "p3-d-freeze"
      const sessions = [{ ...cancelChild("ses-d-freeze", parent, "rt-builder") }]
      const kit = await boot({ sessions })
      await p3Dispatch(kit, parent, 1, "rt-builder", "ses-d-freeze", "call-f1")
      // lookup get 成功、verify get 超时 -> unknown(query-timeout)
      const realGet = kit.ctx.session.get
      let getCalls = 0
      kit.ctx.session.get = async (payload) => {
        getCalls += 1
        if (getCalls === 1) return realGet(payload)
        return new Promise(() => {})
      }
      await kit.tool("router_cancel").execute({ sessions: ["ses-d-freeze"] }, { sessionID: parent })
      let rec = __inflightSnapshotForTest(parent).find((row) => row.childSessionID === "ses-d-freeze")
      assert.equal(rec.unknown, true)
      assert.equal(rec.unknownReason, "query-timeout")
      // 无标记地改动账本行（同一片号、无 [作废]/[修订] 标记）。
      const sessionLedger = join(dir, ".router", "sessions", parent, "todo.md")
      mkdirSync(dirname(sessionLedger), { recursive: true })
      writeFileSync(sessionLedger, planned([TODO_HEADER, TODO_SEP, todoRow(1, "改门（措辞变了）", "rt-builder", "plugin/router-kit-t.js", "B1")]).join("\n") + "\n")
      // 查询恢复且宿主给明确终态：仍不得靠猜修订来核对/证停。
      kit.ctx.session.get = async ({ sessionID }) => {
        const base = await realGet({ sessionID })
        return { ...base, outcome: "completed" }
      }
      await kit.tool("router_cancel").execute({ sessions: ["ses-d-freeze"] }, { sessionID: parent })
      rec = __inflightSnapshotForTest(parent).find((row) => row.childSessionID === "ses-d-freeze")
      assert.equal(rec.reconcileFrozen, true, "无标记变化只冻结核对")
      assert.equal(rec.unknown, true, "保持 unknown，不猜修订")
      assert.equal(rec.stopConfirmed ?? false, false, "冻结时不确认停止")

      // 未绑定旧片（账本修订但无对应 inflight）：保留 unknown 占位，替代片被阻塞。
      const parent2 = "p3-d-unbound"
      await p3Fresh("p3-d-unbound", P3B_TABLE, async ({ dir: dir2 }) => {
        const kit2 = await boot()
        const revised = planned([
          TODO_HEADER, TODO_SEP,
          todoRow(1, "改门 [作废:r1]", "rt-builder", "plugin/router-kit-t.js", "B1"),
          todoRow(2, "补测", "rt-builder", "test/router-kit-t.test.mjs", "B1"),
          todoRow(3, "独立", "rt-verify", "docs/out.md", "B2"),
          todoRow(4, "改门 v2 [修订:r2:替代#1]", "rt-builder", "plugin/router-kit-t.js", "B2"),
        ]).join("\n") + "\n"
        const ledger2 = join(dir2, ".router", "sessions", parent2, "todo.md")
        mkdirSync(dirname(ledger2), { recursive: true })
        writeFileSync(ledger2, revised)
        await kit2.say(parent2, "检查修订")
        await waitFor(() => __inflightSnapshotForTest(parent2).some((row) => row.unknownReason === "revision-unbound"), { label: "revision unbound placeholder" })
        const unbound = __inflightSnapshotForTest(parent2).find((row) => row.unknownReason === "revision-unbound")
        assert.equal(unbound.sliceId, "1")
        assert.equal(unbound.taskKey, "1:1")
        assert.equal(unbound.unknown, true)
        assert.throws(() => kit2.toolBefore(p3Event(parent2, 4, "rt-builder", "call-u2")), /等待旧片 #1 尝试证停/, "未绑定旧片保留 unknown 且替代片等待")
      })
      assert.ok(dir.length > 0)
    })
  } finally {
    restore()
  }
})

/* --- 阶段 3 #25：修 #24 条款 3/5（严格开关、终态 background 冲突不释放） ------------------------- */
test("P3-fix5 开关严格等于 \"1\"：带空白值不启用（3.6.1 同 Task 预检/派发放行），仅精确 \"1\" 启用执行权门", async () => {
  const restore = withP3Env()
  try {
    for (const value of [" 1 ", "1 ", "\t1"]) {
      process.env.ROUTER_KIT_T_RECOVERY = value
      __resetForTest()
      const kit = await boot()
      const label = Buffer.from(value).toString("hex")
      await inFreshCwd(`p3-fix5-switch-${label}`, P3_TABLE, async () => {
        const parent = `p3-fix5-switch-${label}`
        await p3Dispatch(kit, parent, 1, "rt-builder", `ses-fix5-sw-${label}`, `call-sw1-${label}`)
        const pre = preflightOf(kit, parent, { agent: "rt-builder", prompt: p3Prompt(1, "rt-builder") })
        assert.equal(pre.ok, true, `ROUTER_KIT_T_RECOVERY=${JSON.stringify(value)} 不启用：同 Task 预检放行`)
        assert.doesNotThrow(() => kit.toolBefore(p3Event(parent, 1, "rt-builder", `call-sw2-${label}`)), `ROUTER_KIT_T_RECOVERY=${JSON.stringify(value)}：保持 3.6.1 同 Task 放行`)
      })
    }
    process.env.ROUTER_KIT_T_RECOVERY = "1"
    __resetForTest()
    const kit = await boot()
    await inFreshCwd("p3-fix5-switch-on", P3_TABLE, async () => {
      const parent = "p3-fix5-switch-on"
      await p3Dispatch(kit, parent, 1, "rt-builder", "ses-fix5-sw-on", "call-sw-on1")
      const pre = preflightOf(kit, parent, { agent: "rt-builder", prompt: p3Prompt(1, "rt-builder") })
      assert.equal(pre.ok, false, "精确 \"1\" 启用：同 Task 预检拒绝")
      assert.match(pre.rejection, /执行权门/)
      assert.throws(() => kit.toolBefore(p3Event(parent, 1, "rt-builder", "call-sw-on2")), /执行权门/, "精确 \"1\" 启用：同 Task 派发拒绝")
    })
  } finally {
    restore()
  }
})

test("P3-fix5 取消终态但 background 仍含 child：不确认停止/不释放、不计 cancelled", async () => {
  const restore = withP3Env({ ROUTER_KIT_T_MAX_PARALLEL: "0", ROUTER_KIT_T_RECOVERY_TIMEOUT_MS: "40" })
  const parent = "p3-fix5-cancel-bg"
  const child = "ses-fix5-cancel-bg"
  const kit = await boot({ sessions: [{ ...cancelChild(child, parent, "rt-builder"), outcome: "cancelled", background: [child] }] })
  try {
    await inFreshCwd("p3-fix5-cancel-bg", P3_TABLE, async () => {
      await p3Dispatch(kit, parent, 1, "rt-builder", child, "call-cbg1")
      const result = JSON.parse((await kit.tool("router_cancel").execute({ sessions: [child] }, { sessionID: parent })).content)
      const rec = __inflightSnapshotForTest(parent).find((row) => row.childSessionID === child)
      assert.ok(rec, "记录保留")
      assert.equal(rec.backgroundBlocked, true, "终态 background 冲突留证")
      assert.equal(rec.stopConfirmed ?? false, false, "终态带 background 不证停")
      assert.equal(rec.released ?? false, false, "不释放容量/执行权")
      assert.equal(rec.unknown, true, "保持 unknown")
      assert.equal(result.cancelled.includes(child), false, "未确认不列入 cancelled")
      assert.equal(result.alreadyFinished ?? 0, 0, "未确认不列入 alreadyFinished")
      assert.equal(result.running >= 1, true, "未确认只计 running")
    })
  } finally {
    restore()
  }
})

test("P3-fix5 idle 先报 background 冲突后，取消即便拿到终态也不释放、不列入 cancelled", async () => {
  const restore = withP3Env({ ROUTER_KIT_T_MAX_PARALLEL: "0", ROUTER_KIT_T_RECOVERY_TIMEOUT_MS: "40" })
  const parent = "p3-fix5-idle-bg"
  const child = "ses-fix5-idle-bg"
  const kit = await boot({ sessions: [{ ...cancelChild(child, parent, "rt-builder"), outcome: "cancelled" }] })
  try {
    await inFreshCwd("p3-fix5-idle-bg", P3_TABLE, async () => {
      await p3Dispatch(kit, parent, 1, "rt-builder", child, "call-ibg1")
      kit.idle({ sessionID: child, status: "completed", background: [child], messages: p3Ready().messages })
      let rec = __inflightSnapshotForTest(parent).find((row) => row.childSessionID === child)
      assert.equal(rec.backgroundBlocked, true, "idle 报告 background 冲突留证")
      assert.equal(rec.stopConfirmed ?? false, false, "idle 遇冲突不证停")
      assert.equal(rec.released ?? false, false, "idle 遇冲突不释放")
      const result = JSON.parse((await kit.tool("router_cancel").execute({ sessions: [child] }, { sessionID: parent })).content)
      rec = __inflightSnapshotForTest(parent).find((row) => row.childSessionID === child)
      assert.equal(rec.unknown, true, "保持 unknown")
      assert.equal(rec.stopConfirmed ?? false, false, "先前 background 冲突后终态仍不确认停止")
      assert.equal(rec.released ?? false, false, "不释放")
      assert.equal(result.cancelled.includes(child), false, "不列入 cancelled")
      assert.equal(result.alreadyFinished ?? 0, 0, "不列入 alreadyFinished")
      assert.equal(result.running >= 1, true, "只计 running")
    })
  } finally {
    restore()
  }
})

test("P3-fix5 对账路径：unknown 记录拿到终态但 background 仍含 child 不证停/不释放", async () => {
  const restore = withP3Env({ ROUTER_KIT_T_MAX_PARALLEL: "0", ROUTER_KIT_T_RECOVERY_TIMEOUT_MS: "40" })
  const parent = "p3-fix5-reconcile-bg"
  const child = "ses-fix5-reconcile-bg"
  const kit = await boot({ sessions: [{ ...cancelChild(child, parent, "rt-builder") }] })
  try {
    await inFreshCwd("p3-fix5-reconcile-bg", P3_TABLE, async () => {
      await p3Dispatch(kit, parent, 1, "rt-builder", child, "call-rbg1")
      const realGet = kit.ctx.session.get
      let getCalls = 0
      kit.ctx.session.get = async (payload) => {
        getCalls += 1
        if (getCalls === 1) return realGet(payload)
        return new Promise(() => {})
      }
      await kit.tool("router_cancel").execute({ sessions: [child] }, { sessionID: parent })
      let rec = __inflightSnapshotForTest(parent).find((row) => row.childSessionID === child)
      assert.equal(rec.unknownReason, "query-timeout", "先落到 query-timeout unknown")
      assert.equal(rec.backgroundBlocked ?? false, false)
      kit.ctx.session.get = async ({ sessionID }) => {
        const base = await realGet({ sessionID })
        return { ...base, outcome: "cancelled", background: [child] }
      }
      const result = JSON.parse((await kit.tool("router_cancel").execute({ sessions: [child] }, { sessionID: parent })).content)
      rec = __inflightSnapshotForTest(parent).find((row) => row.childSessionID === child)
      assert.equal(rec.backgroundBlocked, true, "对账遇 background 冲突留证")
      assert.equal(rec.stopConfirmed ?? false, false, "对账不确认停止")
      assert.equal(rec.released ?? false, false, "不释放")
      assert.equal(rec.unknown, true, "保持 unknown")
      assert.equal(result.cancelled.includes(child), false, "不列入 cancelled")
      assert.equal(result.alreadyFinished ?? 0, 0)
      assert.equal(result.running >= 1, true)
    })
  } finally {
    restore()
  }
})

test("P3-fix5 正例：无 background 冲突的取消终态仍确认停止并释放", async () => {
  const restore = withP3Env({ ROUTER_KIT_T_MAX_PARALLEL: "0", ROUTER_KIT_T_RECOVERY_TIMEOUT_MS: "40" })
  const parent = "p3-fix5-cancel-ok"
  const child = "ses-fix5-cancel-ok"
  const kit = await boot({ sessions: [{ ...cancelChild(child, parent, "rt-builder"), outcome: "cancelled" }] })
  try {
    await inFreshCwd("p3-fix5-cancel-ok", P3_TABLE, async () => {
      await p3Dispatch(kit, parent, 1, "rt-builder", child, "call-cok1")
      const result = JSON.parse((await kit.tool("router_cancel").execute({ sessions: [child] }, { sessionID: parent })).content)
      const rec = __inflightSnapshotForTest(parent).find((row) => row.childSessionID === child)
      assert.equal(rec.stopConfirmed, true, "无 background 冲突的终态确认停止")
      assert.equal(rec.released, true, "确认后释放")
      assert.equal(rec.unknown ?? false, false, "不保持 unknown")
      assert.deepEqual(result.cancelled, [child], "确认停止计入 cancelled")
    })
  } finally {
    restore()
  }
})

/* --- 阶段 4 #34：持久快照接入重启对账（P4-*）与阶段 5 边界回归（P5-*） ------------------------- */
const P4_TABLE = planned([
  TODO_HEADER, TODO_SEP,
  todoRow(1, "改门", "rt-builder", "plugin/router-kit-t.js", "B1"),
  todoRow(2, "补测", "rt-builder", "test/router-kit-t.test.mjs", "B1"),
  todoRow(3, "独立", "rt-verify", "docs/out.md", "B2"),
])
function withP4Env(extra = {}) {
  const keys = ["ROUTER_KIT_T_RECOVERY", "ROUTER_KIT_T_RECOVERY_SNAPSHOT", "ROUTER_KIT_T_GATE", "ROUTER_KIT_T_GATE_MODE", "ROUTER_KIT_T_FILE_CLASH", "ROUTER_KIT_T_RECOVERY_TIMEOUT_MS", "ROUTER_KIT_T_MAX_PARALLEL", ...Object.keys(extra)]
  const saved = {}
  for (const key of keys) saved[key] = process.env[key]
  process.env.ROUTER_KIT_T_RECOVERY = "1"
  process.env.ROUTER_KIT_T_RECOVERY_SNAPSHOT = "1"
  process.env.ROUTER_KIT_T_MAX_PARALLEL = "0"
  process.env.ROUTER_KIT_T_RECOVERY_TIMEOUT_MS = "40"
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  return () => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
    __resetForTest()
  }
}
async function p4Dispatch(kit, parent, sliceId, agent, childID, id) {
  const event = p3Event(parent, sliceId, agent, id)
  kit.toolBefore(event)
  if (childID) kit.toolAfter({ ...event, result: { metadata: { sessionID: childID } } })
  return event
}
const p4Path = (dir, parent) => snapshotPaths(dir, parent).file
const p4Entry = (dir, parent, taskKey) => {
  const snap = readRecoverySnapshot(dir, parent, process.env)
  return snap.status === "ok" ? snap.snapshot.entries.find((entry) => entry.taskKey === taskKey) ?? null : null
}

test("P4-normal 快照登记 pending→direct/resume；重启恢复两同角色 child 的 taskKey/attempt、证停重试 +1、迟到回执不覆盖", async () => {
  const restore = withP4Env()
  try {
    await p3Fresh("p4-normal", P4_TABLE, async ({ dir }) => {
      const parent = "p4-normal"
      const kit = await boot()
      // 新尝试：before 登记 pending，未绑定 child 为空
      const e1 = p3Event(parent, 1, "rt-builder", "call-p4-1")
      kit.toolBefore(e1)
      let entry = p4Entry(dir, parent, "1:1")
      assert.ok(entry, "登记后 upsert 快照条目")
      assert.equal(entry.childSessionID, "")
      assert.equal(entry.binding, "pending")
      assert.equal(entry.attempt, 1)
      assert.equal(entry.sliceId, "1")
      assert.equal(entry.agent, "rt-builder")
      assert.match(entry.revisionDigest, /^[0-9a-f]{64}$/)
      assert.match(entry.scopeDigest, /^[0-9a-f]{64}$/)
      assert.deepEqual(Object.keys(entry).sort(), ["agent", "attempt", "binding", "childSessionID", "revisionDigest", "scopeDigest", "sliceId", "taskKey"], "不存 prompt/回执/停止标志/原始 call 指纹")
      // execute.after 强绑定（明确调用身份+宿主 child 唯一匹配）→ direct
      kit.toolAfter({ ...e1, result: { metadata: { sessionID: "ses-p4-a1" } } })
      entry = p4Entry(dir, parent, "1:1")
      assert.equal(entry.childSessionID, "ses-p4-a1")
      assert.equal(entry.binding, "direct")
      // 同 child 合法续派：attempt 不涨，binding=resume
      const res = p3Event(parent, 1, "rt-builder", "call-p4-r1")
      res.input.sessionID = "ses-p4-a1"
      kit.toolBefore(res)
      kit.toolAfter(res)
      entry = p4Entry(dir, parent, "1:1")
      assert.equal(entry.attempt, 1, "续派不涨 attempt")
      assert.equal(entry.childSessionID, "ses-p4-a1")
      assert.equal(entry.binding, "resume")
      // 证停后重试 -> attempt 2；#2 派 b1 attempt 1
      // 用宿主明确终态（cancelled）证停：不发 STATUS: ready，避免自动勾账把待重试的行标完成。
      kit.idle({
        sessionID: "ses-p4-a1", status: "cancelled", background: [],
        messages: [{ info: { role: "assistant", id: "msg-p4-a1", tokens_out: 20, time: { created: Date.now() + 1000 } }, parts: [{ type: "text", text: "STATUS: cancelled" }] }],
      })
      const e2 = p3Event(parent, 1, "rt-builder", "call-p4-2")
      kit.toolBefore(e2)
      kit.toolAfter({ ...e2, result: { metadata: { sessionID: "ses-p4-a2" } } })
      const e3 = p3Event(parent, 2, "rt-builder", "call-p4-3")
      kit.toolBefore(e3)
      kit.toolAfter({ ...e3, result: { metadata: { sessionID: "ses-p4-b1" } } })
      entry = p4Entry(dir, parent, "1:1")
      assert.equal(entry.attempt, 2)
      assert.equal(entry.childSessionID, "ses-p4-a2")
      assert.equal(p4Entry(dir, parent, "1:2").childSessionID, "ses-p4-b1")
      const bytesBeforeRestart = readFileSync(p4Path(dir, parent))
      // 重启（重置后重新 setup）：host 记录无 prompt/taskKey/sliceId 标记，靠快照消歧
      __resetForTest()
      const rows = [
        { id: "ses-p4-a2", parentID: parent, agent: "rt-builder", time: { created: Date.now() } },
        { id: "ses-p4-b1", parentID: parent, agent: "rt-builder", time: { created: Date.now() } },
      ]
      const kit2 = await boot({ sessions: rows })
      await kit2.say(parent, "重启后")
      await waitFor(() => __inflightSnapshotForTest(parent).filter((row) => row.childSessionID === "ses-p4-a2" || row.childSessionID === "ses-p4-b1").length === 2, { label: "p4 snapshot restore" })
      const rows2 = __inflightSnapshotForTest(parent)
      const a = rows2.find((row) => row.childSessionID === "ses-p4-a2")
      const b = rows2.find((row) => row.childSessionID === "ses-p4-b1")
      assert.equal(a.taskKey, "1:1", "同角色无标记 child 按快照绑定正确 taskKey")
      assert.equal(a.attempt, 2, "恢复 attempt 代次")
      assert.equal(b.taskKey, "1:2")
      assert.equal(b.attempt, 1)
      assert.equal(a.unknown, true, "无宿主终态保持 unknown")
      assert.equal(a.stopConfirmed ?? false, false, "不误证停")
      assert.equal(a.released ?? false, false, "不误释放")
      assert.deepEqual(a.rowPaths, ["plugin/router-kit-t.js"])
      assert.deepEqual(readFileSync(p4Path(dir, parent)), bytesBeforeRestart, "重启对账不写快照")
      const status = await rpcOf(kit2).handlers.getSessionStatus({ sessionID: parent })
      assert.equal(status.tasks.find((task) => task.taskKey === "1:1" && task.childID === "ses-p4-a2")?.taskState, "running", "投影一致，不误报完成")
      // 恢复 taskAttempts 最大值：证停后重试 attempt+1 -> 3
      kit2.idle({ sessionID: "ses-p4-a2", status: "cancelled", background: [], messages: p3Ready().messages })
      assert.equal(__inflightSnapshotForTest(parent).find((row) => row.childSessionID === "ses-p4-a2").stopConfirmed, true, "宿主明确终态可证停")
      const e4 = p3Event(parent, 1, "rt-builder", "call-p4-4")
      kit2.toolBefore(e4)
      kit2.toolAfter({ ...e4, result: { metadata: { sessionID: "ses-p4-a3" } } })
      const a3 = __inflightSnapshotForTest(parent).find((row) => row.childSessionID === "ses-p4-a3")
      assert.equal(a3.attempt, 3, "恢复后证停重试 attempt=max+1")
      assert.equal(p4Entry(dir, parent, "1:1").attempt, 3)
      // 迟到回执不覆盖新尝试
      const freshBefore = JSON.stringify(a3)
      kit2.idle(p3Ready({ sessionID: "ses-p4-a2" }))
      await new Promise((resolve) => setTimeout(resolve, 20))
      const a3After = __inflightSnapshotForTest(parent).find((row) => row.childSessionID === "ses-p4-a3")
      assert.equal(JSON.stringify(a3After), freshBefore, "迟到回执不改新尝试")
      assert.equal(a3After.completeState ?? null, null)
    })

    // 独立 ESM 实例复核快照恢复
    await p3Fresh("p4-normal-esm", P4_TABLE, async ({ dir }) => {
      const parent = "p4-normal-esm"
      const kit = await boot()
      await p4Dispatch(kit, parent, 1, "rt-builder", "ses-p4-esm-a", "call-esm-a")
      await p4Dispatch(kit, parent, 2, "rt-builder", "ses-p4-esm-b", "call-esm-b")
      __resetForTest()
      const fresh = await import(`../plugin/router-kit-t.js?p4-independent=${Date.now()}`)
      fresh.__resetForTest()
      const rows = [
        { id: "ses-p4-esm-a", parentID: parent, agent: "rt-builder", time: { created: 1 } },
        { id: "ses-p4-esm-b", parentID: parent, agent: "rt-builder", time: { created: 2 } },
      ]
      const kit2 = await boot({ plugin: fresh.default, sessions: rows })
      await kit2.say(parent, "独立实例重启")
      await waitFor(() => fresh.__inflightSnapshotForTest(parent).filter((row) => row.childSessionID).length === 2, { label: "p4 independent esm restore" })
      const restored = fresh.__inflightSnapshotForTest(parent)
      assert.equal(restored.find((row) => row.childSessionID === "ses-p4-esm-a").taskKey, "1:1")
      assert.equal(restored.find((row) => row.childSessionID === "ses-p4-esm-b").taskKey, "1:2")
      assert.ok(dir.length > 0)
    })
  } finally {
    restore()
  }
})

test("P4-weak 无显式调用 ID（before/after 同指纹）不写 snapshot direct；显式 ID 弱回退与主路径保持", async () => {
  const restore = withP4Env()
  try {
    await p3Fresh("p4-weak", P4_TABLE, async ({ dir }) => {
      const parent = "p4-weak"
      const kit = await boot()
      // 夹具：before/after 无显式调用 ID，两边指纹相同 → exact 命中，但属于弱匹配
      const before = dispatchOf(parent, "rt-builder", p3Prompt(1, "rt-builder"))
      kit.toolBefore(before)
      let entry = p4Entry(dir, parent, "1:1")
      assert.ok(entry, "登记后 upsert 快照条目")
      assert.equal(entry.binding, "pending")
      assert.equal(entry.childSessionID, "")
      // after 返回 child metadata：内存可绑定，但快照不得升级为 direct
      kit.toolAfter({ ...before, result: { metadata: { sessionID: "ses-p4-weak-a" } } })
      entry = p4Entry(dir, parent, "1:1")
      assert.notEqual(entry?.binding, "direct", "弱指纹匹配不得写 snapshot direct")
      assert.ok(!entry || entry.binding === "pending" || entry.binding === undefined, `binding=${entry?.binding}`)
      const row = __inflightSnapshotForTest(parent).find((r) => r.taskKey === "1:1")
      assert.equal(row?.childSessionID, "ses-p4-weak-a", "childSessionID 内存绑定照常")

      // 对照：有显式调用 ID 的同形派发 → direct 仍写入
      const e2 = p3Event(parent, 2, "rt-builder", "call-p4-weak-2")
      kit.toolBefore(e2)
      kit.toolAfter({ ...e2, result: { metadata: { sessionID: "ses-p4-weak-b" } } })
      const direct = p4Entry(dir, parent, "1:2")
      assert.equal(direct.binding, "direct")
      assert.equal(direct.childSessionID, "ses-p4-weak-b")

      // 弱回退：after 带显式 ID、before 无显式 ID 的唯一 pending 回退也不得写 direct
      const weakBefore = dispatchOf(parent, "rt-verify", p3Prompt(3, "rt-verify"))
      kit.toolBefore(weakBefore)
      const weakAfter = { ...weakBefore, id: "call-p4-weak-3-after", result: { metadata: { sessionID: "ses-p4-weak-c" } } }
      kit.toolAfter(weakAfter)
      const weak = p4Entry(dir, parent, "1:3")
      assert.ok(!weak || weak.binding !== "direct", `弱回退 binding=${weak?.binding}`)
    })
  } finally {
    restore()
  }
})

test("P4-corrupt 损坏/错父/重复/版本/残锁/非文件/写失败 → 只读 unknown 不误释放、旧字节不损", async () => {
  const restore = withP4Env()
  const variants = [
    ["trunc", (raw) => raw.slice(0, Math.max(1, Math.floor(raw.length / 2)))],
    ["wrong-parent", (raw) => JSON.stringify({ ...JSON.parse(raw), parentSessionID: "p4-other-parent" })],
    ["dup-child", (raw) => {
      const obj = JSON.parse(raw)
      obj.entries.push({ ...obj.entries[0], taskKey: "1:3", sliceId: "3" })
      return JSON.stringify(obj)
    }],
    ["version2", (raw) => JSON.stringify({ ...JSON.parse(raw), version: 2 })],
  ]
  try {
    for (const [name, corrupt] of variants) {
      await p3Fresh(`p4-corrupt-${name}`, P4_TABLE, async ({ dir }) => {
        const parent = `p4-corrupt-${name}`
        const childA = `ses-${name}-a`
        const childB = `ses-${name}-b`
        const kit = await boot()
        await p4Dispatch(kit, parent, 1, "rt-builder", childA, "call-c1")
        await p4Dispatch(kit, parent, 2, "rt-builder", childB, "call-c2")
        const file = p4Path(dir, parent)
        const bad = corrupt(readFileSync(file, "utf8"))
        writeFileSync(file, bad)
        __resetForTest()
        const rows = [
          { id: childA, parentID: parent, agent: "rt-builder", time: { created: 1 }, outcome: "completed" },
          { id: childB, parentID: parent, agent: "rt-builder", time: { created: 2 }, outcome: "completed" },
        ]
        const kit2 = await boot({ sessions: rows })
        await kit2.say(parent, "重启")
        await waitFor(() => __inflightSnapshotForTest(parent).some((row) => row.childSessionID === childA), { label: `${name} unknown rows` })
        await new Promise((resolve) => setTimeout(resolve, 30))
        const snap = __inflightSnapshotForTest(parent)
        assert.equal(snap.every((row) => row.stopConfirmed !== true && row.released !== true), true, `${name}: 不误证停/不误释放`)
        assert.equal(snap.filter((row) => row.childSessionID).every((row) => row.unknown === true), true, `${name}: 只读 unknown`)
        assert.equal(readFileSync(file, "utf8"), bad, `${name}: 旧字节不损`)
        assert.throws(() => kit2.toolBefore(p3Event(parent, 3, "rt-verify", "call-c3")), /尚未完成对账/, `${name}: 保守拒写`)
      })
    }
    // 残锁 / 锁竞争
    await p3Fresh("p4-corrupt-locked", P4_TABLE, async ({ dir }) => {
      const parent = "p4-corrupt-locked"
      const kit = await boot()
      await p4Dispatch(kit, parent, 1, "rt-builder", "ses-l-a", "call-l1")
      const paths = snapshotPaths(dir, parent)
      const before = readFileSync(paths.file)
      writeFileSync(paths.lock, "stale-lock\n")
      __resetForTest()
      const kit2 = await boot({ sessions: [{ id: "ses-l-a", parentID: parent, agent: "rt-builder", time: { created: 1 }, outcome: "completed" }] })
      await kit2.say(parent, "重启")
      await waitFor(() => __inflightSnapshotForTest(parent).some((row) => row.childSessionID === "ses-l-a"), { label: "locked unknown row" })
      await new Promise((resolve) => setTimeout(resolve, 30))
      const snap = __inflightSnapshotForTest(parent)
      assert.equal(snap.every((row) => row.stopConfirmed !== true && row.released !== true), true, "残锁不误释放")
      assert.equal(snap.find((row) => row.childSessionID === "ses-l-a").unknown, true)
      assert.deepEqual(readFileSync(paths.file), before, "残锁不改快照字节")
      assert.equal(existsSync(paths.lock), true, "不抢删残锁")
    })
    // 非普通文件（目录占位）
    await p3Fresh("p4-corrupt-nonfile", P4_TABLE, async ({ dir }) => {
      const parent = "p4-corrupt-nonfile"
      const kit = await boot()
      await p4Dispatch(kit, parent, 1, "rt-builder", "ses-n-a", "call-n1")
      const file = p4Path(dir, parent)
      rmSync(file, { force: true })
      mkdirSync(file)
      __resetForTest()
      const kit2 = await boot({ sessions: [{ id: "ses-n-a", parentID: parent, agent: "rt-builder", time: { created: 1 }, outcome: "completed" }] })
      await kit2.say(parent, "重启")
      await waitFor(() => __inflightSnapshotForTest(parent).some((row) => row.childSessionID === "ses-n-a"), { label: "nonfile unknown row" })
      const snap = __inflightSnapshotForTest(parent)
      assert.equal(snap.every((row) => row.stopConfirmed !== true && row.released !== true), true, "非普通文件不误释放")
      assert.equal(existsSync(file), true, "原路径保留")
    })
    // 写失败（.prev 路径被目录占住）：旧目标字节不损，派活本身不中断
    await p3Fresh("p4-corrupt-writefail", P4_TABLE, async ({ dir }) => {
      const parent = "p4-corrupt-writefail"
      const kit = await boot()
      await p4Dispatch(kit, parent, 1, "rt-builder", "ses-w-a", "call-w1")
      const paths = snapshotPaths(dir, parent)
      const before = readFileSync(paths.file)
      rmSync(paths.prev, { recursive: true, force: true })
      mkdirSync(paths.prev)
      assert.doesNotThrow(() => p4Dispatch(kit, parent, 2, "rt-builder", "ses-w-b", "call-w2"), "快照写失败不阻断派活")
      assert.deepEqual(readFileSync(paths.file), before, "写失败保留旧字节")
      assert.equal(__inflightSnapshotForTest(parent).some((row) => row.childSessionID === "ses-w-b"), true, "业务派活仍登记")
      rmSync(paths.prev, { recursive: true, force: true })
    })
  } finally {
    restore()
  }
})

test("P4-upgrade 旧账无快照(缺失)走原 #23；未知字段保留；未来版本不改", async () => {
  const restore = withP4Env()
  try {
    await p3Fresh("p4-upgrade-missing", P4_TABLE, async ({ dir }) => {
      const parent = "p4-upgrade-missing"
      const ledgerText = readFileSync(join(dir, ".router", "todo.md"), "utf8")
      const sessionLedger = join(dir, ".router", "sessions", parent, "todo.md")
      mkdirSync(dirname(sessionLedger), { recursive: true })
      writeFileSync(sessionLedger, ledgerText)
      const kit = await boot({ sessions: [{ id: "ses-up-strong", parentID: parent, agent: "rt-builder", prompt: "#1 第1片\n可改文件：plugin/router-kit-t.js", time: { created: 1 } }] })
      await kit.say(parent, "启动")
      await waitFor(() => __inflightSnapshotForTest(parent).some((row) => row.childSessionID === "ses-up-strong"), { label: "missing falls back to #23" })
      const rec = __inflightSnapshotForTest(parent).find((row) => row.childSessionID === "ses-up-strong")
      assert.equal(rec.taskKey, "1:1")
      assert.equal(rec.unknownReason, "restart-restored", "走原 #23 恢复路径")
      assert.equal(existsSync(p4Path(dir, parent)), false, "missing 时不写快照")
    })
    await p3Fresh("p4-upgrade-unknown", P4_TABLE, async ({ dir }) => {
      const parent = "p4-upgrade-unknown"
      const sdir = join(dir, ".router", "sessions", parent)
      mkdirSync(sdir, { recursive: true })
      const preseed = {
        version: 1, parentSessionID: parent, generation: 3, futureMeta: { note: "keep-top", list: [1, 2] },
        entries: [{
          taskKey: "1:1", sliceId: "1", agent: "rt-builder", attempt: 1, childSessionID: "",
          revisionDigest: "old-rev", scopeDigest: "old-scope", binding: "pending", note: "keep-entry",
        }],
      }
      writeFileSync(join(sdir, "recovery.v1.json"), JSON.stringify(preseed, null, 2) + "\n")
      const kit = await boot()
      await p4Dispatch(kit, parent, 1, "rt-builder", "ses-up-a", "call-up1")
      await p4Dispatch(kit, parent, 2, "rt-builder", "ses-up-b", "call-up2")
      const after = readRecoverySnapshot(dir, parent, process.env)
      assert.equal(after.status, "ok")
      assert.deepEqual(after.snapshot.futureMeta, preseed.futureMeta, "顶层未知字段保留")
      const e1 = after.snapshot.entries.find((entry) => entry.taskKey === "1:1")
      assert.equal(e1.note, "keep-entry", "条目级未知字段保留")
      assert.equal(e1.attempt, 1)
      assert.equal(e1.childSessionID, "ses-up-a")
      assert.ok(after.snapshot.entries.find((entry) => entry.taskKey === "1:2"), "新条目写入")
      assert.ok(after.snapshot.generation > 3, "generation 递增")
    })
    await p3Fresh("p4-upgrade-future", P4_TABLE, async ({ dir }) => {
      const parent = "p4-upgrade-future"
      const sdir = join(dir, ".router", "sessions", parent)
      mkdirSync(sdir, { recursive: true })
      const future = JSON.stringify({ version: 2, parentSessionID: parent, generation: 9, entries: [] }) + "\n"
      writeFileSync(join(sdir, "recovery.v1.json"), future)
      const kit = await boot()
      await p4Dispatch(kit, parent, 1, "rt-builder", "ses-fu-a", "call-fu1")
      assert.equal(readFileSync(join(sdir, "recovery.v1.json"), "utf8"), future, "未来版本不改字节")
    })
  } finally {
    restore()
  }
})

test("P4-disabled 禁用（未设/0/空白1/总门关/仅新开关）不读写新格式", async () => {
  const keys = ["ROUTER_KIT_T_RECOVERY", "ROUTER_KIT_T_RECOVERY_SNAPSHOT", "ROUTER_KIT_T_GATE", "ROUTER_KIT_T_MAX_PARALLEL", "ROUTER_KIT_T_RECOVERY_TIMEOUT_MS"]
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]))
  const cases = [
    ["unset", { RECOVERY: undefined, SNAPSHOT: undefined }],
    ["zero", { RECOVERY: "1", SNAPSHOT: "0" }],
    ["space", { RECOVERY: "1", SNAPSHOT: " 1 " }],
    ["gate-off", { RECOVERY: "1", SNAPSHOT: "1", GATE: "0" }],
    ["snapshot-only", { RECOVERY: "0", SNAPSHOT: "1" }],
  ]
  try {
    for (const [name, env] of cases) {
      for (const key of keys) delete process.env[key]
      process.env.ROUTER_KIT_T_MAX_PARALLEL = "0"
      process.env.ROUTER_KIT_T_RECOVERY_TIMEOUT_MS = "40"
      if (env.RECOVERY !== undefined) process.env.ROUTER_KIT_T_RECOVERY = env.RECOVERY
      if (env.SNAPSHOT !== undefined) process.env.ROUTER_KIT_T_RECOVERY_SNAPSHOT = env.SNAPSHOT
      if (env.GATE !== undefined) process.env.ROUTER_KIT_T_GATE = env.GATE
      __resetForTest()
      await p3Fresh(`p4-disabled-${name}`, P4_TABLE, async ({ dir }) => {
        const parent = `p4-disabled-${name}`
        const kit = await boot()
        await p4Dispatch(kit, parent, 1, "rt-builder", "ses-dis-a", `call-dis-${name}`)
        assert.equal(existsSync(p4Path(dir, parent)), false, `${name}: 不写新格式`)
      })
    }
    // 仅新开关且预置快照：不读快照内容，原行为（RECOVERY=0 不跑对账）
    for (const key of keys) delete process.env[key]
    process.env.ROUTER_KIT_T_RECOVERY = "0"
    process.env.ROUTER_KIT_T_RECOVERY_SNAPSHOT = "1"
    __resetForTest()
    await p3Fresh("p4-disabled-read", P4_TABLE, async ({ dir }) => {
      const parent = "p4-disabled-read"
      const sdir = join(dir, ".router", "sessions", parent)
      mkdirSync(sdir, { recursive: true })
      writeFileSync(join(sdir, "todo.md"), readFileSync(join(dir, ".router", "todo.md"), "utf8"))
      const preset = JSON.stringify({
        version: 1, parentSessionID: parent, generation: 1,
        entries: [{
          taskKey: "1:1", sliceId: "1", agent: "rt-builder", attempt: 2, childSessionID: "ses-dis-read",
          revisionDigest: "x", scopeDigest: "y", binding: "direct",
        }],
      }, null, 2) + "\n"
      writeFileSync(join(sdir, "recovery.v1.json"), preset)
      const kit = await boot({ sessions: [{ id: "ses-dis-read", parentID: parent, agent: "rt-builder", time: { created: 1 }, outcome: "completed" }] })
      await kit.say(parent, "重启")
      await new Promise((resolve) => setTimeout(resolve, 40))
      assert.equal(__inflightSnapshotForTest(parent).length, 0, "仅新开关不读快照、不跑恢复对账")
      assert.equal(readFileSync(join(sdir, "recovery.v1.json"), "utf8"), preset, "不写新格式")
    })
  } finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
    __resetForTest()
  }
})

test("P4-rollback 关快照开关→#23 兼容读；双关后超期 sweepLedger 仍保护含快照会话目录", async () => {
  const restore = withP4Env()
  try {
    await p3Fresh("p4-rollback-compat", P4_TABLE, async ({ dir }) => {
      const parent = "p4-rollback-compat"
      const kit = await boot()
      await p4Dispatch(kit, parent, 1, "rt-builder", "ses-rb-old", "call-rb1")
      const bytes = readFileSync(p4Path(dir, parent))
      // 关新的快照开关，保留阶段 3 恢复实验
      delete process.env.ROUTER_KIT_T_RECOVERY_SNAPSHOT
      __resetForTest()
      const kit2 = await boot({ sessions: [{ id: "ses-rb-old", parentID: parent, agent: "rt-builder", prompt: "#1 第1片\n可改文件：plugin/router-kit-t.js", time: { created: 1 } }] })
      await kit2.say(parent, "关快照重启")
      await waitFor(() => __inflightSnapshotForTest(parent).some((row) => row.childSessionID === "ses-rb-old"), { label: "rollback #23 compat" })
      const rec = __inflightSnapshotForTest(parent).find((row) => row.childSessionID === "ses-rb-old")
      assert.equal(rec.taskKey, "1:1")
      assert.equal(rec.unknownReason, "restart-restored", "回退走原 #23 兼容读取")
      assert.deepEqual(readFileSync(p4Path(dir, parent)), bytes, "关闭时不改快照字节")
    })
    // 双关 + 超期：含快照/备份/锁/临时文件的会话目录不被清扫，普通超期会话仍清扫
    delete process.env.ROUTER_KIT_T_RECOVERY
    delete process.env.ROUTER_KIT_T_RECOVERY_SNAPSHOT
    __resetForTest()
    await p3Fresh("p4-rollback-sweep", P4_TABLE, async ({ dir }) => {
      const root = join(dir, ".router", "sessions")
      const old = new Date(Date.now() - 400 * 24 * 3600 * 1000)
      const protectedDir = join(root, "ses-prot")
      mkdirSync(join(protectedDir, "progress"), { recursive: true })
      for (const name of ["recovery.v1.json", "recovery.v1.json.prev", "recovery.v1.json.lock", "recovery.v1.json.tmp-1-abc"]) {
        writeFileSync(join(protectedDir, name), "{}\n")
        utimesSync(join(protectedDir, name), old, old)
      }
      writeFileSync(join(protectedDir, "progress", "1.prog.jsonl"), "{}\n")
      utimesSync(join(protectedDir, "progress", "1.prog.jsonl"), old, old)
      utimesSync(join(protectedDir, "progress"), old, old)
      utimesSync(protectedDir, old, old)
      const plainDir = join(root, "ses-plain")
      mkdirSync(join(plainDir, "progress"), { recursive: true })
      writeFileSync(join(plainDir, "progress", "2.prog.jsonl"), "{}\n")
      utimesSync(join(plainDir, "progress", "2.prog.jsonl"), old, old)
      utimesSync(join(plainDir, "progress"), old, old)
      utimesSync(plainDir, old, old)
      const removed = __sweepLedgerForTest(dir, Date.now(), new Set())
      assert.equal(existsSync(protectedDir), true, "双关后仍保护含快照会话目录")
      assert.equal(existsSync(join(protectedDir, "recovery.v1.json")), true, "快照证据不删")
      assert.equal(existsSync(join(protectedDir, "recovery.v1.json.prev")), true, "备份证据不删")
      assert.equal(existsSync(join(protectedDir, "progress", "1.prog.jsonl")), true, "未决进度不删")
      assert.equal(existsSync(plainDir), false, "普通超期会话照常清扫")
      assert.ok(removed.sessions >= 1)
    })
  } finally {
    restore()
  }
})

test("P4-conflict 空列表、busy/background 与旧终态并存、显式关联冲突、修订变化 → 不误释放", async () => {
  const restore = withP4Env()
  try {
    await p3Fresh("p4-conflict-empty", P4_TABLE, async ({ dir }) => {
      const parent = "p4-conflict-empty"
      const kit = await boot()
      await p4Dispatch(kit, parent, 1, "rt-builder", "ses-empty-a", "call-e1")
      const bytes = readFileSync(p4Path(dir, parent))
      __resetForTest()
      const kit2 = await boot({ sessions: [] })
      kit2.ctx.session.list = async () => ({ data: [] })
      await kit2.say(parent, "重启")
      await waitFor(() => __inflightSnapshotForTest(parent).some((row) => row.taskKey === "1:1" && row.unknownReason === "restart-unobserved"), { label: "empty list unobserved" })
      const rec = __inflightSnapshotForTest(parent).find((row) => row.taskKey === "1:1")
      assert.equal(rec.unknown, true)
      assert.equal(rec.stopConfirmed, false, "空列表不当停止")
      assert.equal(rec.released, false)
      assert.deepEqual(readFileSync(p4Path(dir, parent)), bytes, "快照字节不变")
    })
    const conflictCases = [
      ["busy", { row: (id, parent) => ({ id, parentID: parent, agent: "rt-builder", time: { created: 1 }, outcome: "completed", busy: true }) }],
      ["background", { row: (id, parent) => ({ id, parentID: parent, agent: "rt-builder", time: { created: 1 }, outcome: "completed", background: [id] }) }],
      ["host-conflict", { row: (id, parent) => ({ id, parentID: parent, agent: "rt-builder", time: { created: 1 }, outcome: "completed", taskKey: "1:2", sliceId: "2" }) }],
      ["revision-changed", { row: (id, parent) => ({ id, parentID: parent, agent: "rt-builder", time: { created: 1 }, outcome: "completed" }), mutateLedger: true }],
    ]
    for (const [name, spec] of conflictCases) {
      await p3Fresh(`p4-conflict-${name}`, P4_TABLE, async ({ dir }) => {
        const parent = `p4-conflict-${name}`
        const child = `ses-${name}-a`
        const kit = await boot()
        await p4Dispatch(kit, parent, 1, "rt-builder", child, `call-${name}`)
        const bytes = readFileSync(p4Path(dir, parent))
        if (spec.mutateLedger) {
          const sessionLedger = join(dir, ".router", "sessions", parent, "todo.md")
          writeFileSync(sessionLedger, readFileSync(sessionLedger, "utf8").replace("改门", "改门 v2"))
        }
        __resetForTest()
        const kit2 = await boot({ sessions: [spec.row(child, parent)] })
        await kit2.say(parent, "重启")
        await waitFor(() => __inflightSnapshotForTest(parent).length > 0, { label: `${name} reconcile rows` })
        await new Promise((resolve) => setTimeout(resolve, 30))
        const snap = __inflightSnapshotForTest(parent)
        assert.ok(snap.length > 0)
        assert.equal(snap.every((row) => row.stopConfirmed !== true && row.released !== true), true, `${name}: 不误证停/释放`)
        assert.equal(snap.every((row) => row.unknown === true), true, `${name}: 保持 unknown`)
        assert.deepEqual(readFileSync(p4Path(dir, parent)), bytes, `${name}: 快照字节不变`)
      })
    }
    await p3Fresh("p4-conflict-ok", P4_TABLE, async ({ dir }) => {
      const parent = "p4-conflict-ok"
      const kit = await boot()
      await p4Dispatch(kit, parent, 1, "rt-builder", "ses-ok-a", "call-ok1")
      __resetForTest()
      const kit2 = await boot({ sessions: [{ id: "ses-ok-a", parentID: parent, agent: "rt-builder", time: { created: 1 }, outcome: "completed" }] })
      await kit2.say(parent, "重启")
      await waitFor(() => __inflightSnapshotForTest(parent).some((row) => row.childSessionID === "ses-ok-a"), { label: "positive terminal" })
      const rec = __inflightSnapshotForTest(parent).find((row) => row.childSessionID === "ses-ok-a")
      assert.equal(rec.stopConfirmed, true, "明确终态且无矛盾可证停")
      assert.equal(rec.released, true)
      assert.equal(rec.unknown, false)
      assert.ok(dir.length > 0)
    })
  } finally {
    restore()
  }
})

/* --- 阶段 5 边界：文档约束与扁平派发回归（P5-*） --------------------------------------------- */
test("P5-agents 四角色 front-matter 仍 deny subagent；router.md 禁止嵌套派发与自行创建隔离资源", () => {
  for (const role of ["rt-advisor", "rt-builder", "rt-scout", "rt-verifier"]) {
    const text = readFileSync(new URL(`../agents/${role}.md`, import.meta.url), "utf8")
    const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---/m)?.[1] ?? ""
    assert.ok(fm.length > 0, `${role}: 有 front-matter`)
    assert.match(fm, /-\s*action:\s*subagent\s*\r?\n\s*resource:\s*["']?\*["']?\s*\r?\n\s*effect:\s*deny/, `${role}: subagent deny`)
  }
  const router = readFileSync(new URL("../agents/router.md", import.meta.url), "utf8")
  assert.match(router, /禁止\s*router\s*自行发起嵌套子代理/, "禁止自身嵌套子代理")
  assert.match(router, /隔离资源/, "禁止自行创建隔离资源")
  assert.match(router, /worktree/i, "明确点名 worktree")
  assert.match(router, /扁平/, "保持扁平派发")
  assert.match(router, /本次创建/, "只清本次创建资源")
  assert.match(router, /权限不扩大/, "另审条件：权限不扩大")
  assert.match(router, /合并冲突/, "另审条件：路径与合并冲突")
  assert.match(router, /取消传播/, "另审条件：取消传播")
  assert.match(router, /崩溃隔离/, "另审条件：崩溃隔离")
  assert.match(router, /重启归属/, "另审条件：重启归属")
})

test("P5-passthrough 非 router 调用 subagent 不经过派发门/包装保持透传事实；router 仍被包装门拒", async () => {
  const record = { calls: [] }
  const kit = await boot({ builtinTools: { subagent: stubSubagent(record) } })
  try {
    await inFreshCwd("p5-wrap-nonrouter", TODO_OK, async () => {
      const sessionID = "p5-wrap-nonrouter"
      writeScopedTodo(sessionID, TODO_OK)
      const input = { agent: "general", prompt: "worker 自己派活（非 router）" }
      const result = await kit.tool("subagent").execute(input, { agent: "rt-builder", sessionID, id: "call_p5_a" })
      assert.equal(record.calls.length, 1, "非 router 调用直接落到原工具")
      assert.deepEqual(record.calls[0].input, input, "入参不动")
      assert.deepEqual(result, { content: ["spawned"], metadata: { sessionID: "ses_stub_child" } }, "返回值原样透传")
      assert.equal(__inflightCountForTest(sessionID), 0, "不进 router 在飞账")
      const denied = await kit.tool("subagent").execute({ agent: "general", prompt: "越权" }, { agent: "router", sessionID, id: "call_p5_b" })
      const text = (denied?.content ?? []).map((part) => (typeof part === "string" ? part : part?.text)).join("\n")
      assert.match(text, /未派活（门拒绝/, "router 对照仍被包装门拒")
      assert.equal(record.calls.length, 1, "被拒不调原工具")
    })
  } finally {
    __resetForTest()
  }
})

test("P5-flat 扁平派发：同路径他片被撞文件门拒、独立片可派；源码零 worktree API 调用与新增阶段5开关", async () => {
  const kit = await boot()
  const table = planned([
    TODO_HEADER, TODO_SEP,
    todoRow(1, "改门", "rt-builder", "plugin/router-kit-t.js", "B1"),
    todoRow(2, "改门二", "rt-builder", "plugin/router-kit-t.js", "B1"),
    todoRow(3, "独立", "rt-verify", "docs/out.md", "B1"),
  ])
  try {
    await inFreshCwd("p5-flat", table, async () => {
      const parent = "p5-flat"
      writeScopedTodo(parent, table)
      assert.doesNotThrow(() => kit.toolBefore(dispatchOf(parent, "rt-builder", "#1 第1片\n可改文件：plugin/router-kit-t.js")), "先到片可派")
      assert.throws(() => kit.toolBefore(dispatchOf(parent, "rt-builder", "#2 第2片\n可改文件：plugin/router-kit-t.js")), /撞文件：/, "同路径他片被撞文件门拒")
      assert.doesNotThrow(() => kit.toolBefore(dispatchOf(parent, "rt-verify", "#3 第3片\n可改文件：docs/out.md")), "独立片可派")
    })
  } finally {
    __resetForTest()
  }
  const source = readFileSync(new URL("../plugin/router-kit-t.js", import.meta.url), "utf8")
  assert.equal(/\.worktree\s*\.\s*(create|remove|list)\b|worktree\.(create|remove|list)\s*\(/.test(source), false, "源码零 worktree API 调用")
  const switches = [...new Set(source.match(/ROUTER_KIT_T_[A-Z0-9_]+/g) ?? [])]
  assert.equal(switches.some((name) => /WORKTREE|NEST|ISOLAT|STAGE5|PHASE5/.test(name)), false, "无新增阶段5开关")
  assert.ok(switches.includes("ROUTER_KIT_T_RECOVERY"), "阶段3恢复开关已声明")
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8")
  assert.match(readme, /ROUTER_KIT_T_RECOVERY_SNAPSHOT/, "阶段4快照开关已在环境变量表声明")
})
