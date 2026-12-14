/**
 * Agent model fallback chain + availability probe + runtime demotion.
 *
 * Self-contained on purpose (own process, own env): the gateway is a local http server, so nothing
 * here can reach the real provider, and every fixture lives under %TEMP%.
 */
import test, { after, before } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"

const scratch = mkdtempSync(join(tmpdir(), "router-kit-t-fallback-"))
process.env.ROUTER_KIT_T_STATE_FILE = join(scratch, "state.json")
process.env.ROUTER_KIT_T_LOG_FILE = join(scratch, "log.jsonl")
process.env.ROUTER_KIT_T_PROBE_FILE = join(scratch, "probe")
process.env.ROUTER_KIT_OPENCODE_DIR = join(scratch, "no-opencode-config")
process.env.ROUTER_KIT_T_VARIANTS_FILE = join(scratch, "no-variants.json")
process.env.ROUTER_KIT_AUTH_FILE = join(scratch, "no-auth.json")
process.env.ROUTER_KIT_T_LOG = "1"
process.env.ROUTER_KIT_T_AGENT_PROBE_MS = "800"
delete process.env.ROUTER_KIT_T_AGENT_MODELS
delete process.env.ROUTER_KIT_T_AGENT_PROBE

/* ---------------------------------------------------------------------------------------------
 * Local gateway
 * ------------------------------------------------------------------------------------------- */
/** model id -> { status, body }. Anything absent answers 200. */
const routes = new Map()
const requests = []
let baseURL = ""

const server = createServer((req, res) => {
  let raw = ""
  req.on("data", (chunk) => {
    raw += chunk
  })
  req.on("end", () => {
    let body = {}
    try {
      body = JSON.parse(raw || "{}")
    } catch {
      body = {}
    }
    const model = String(body.model ?? "")
    requests.push({ url: req.url, model, authorization: req.headers.authorization, body })
    const route = routes.get(model)
    const status = route?.status ?? 200
    const payload = route?.body ?? JSON.stringify({ choices: [{ message: { content: "ok" } }] })
    res.writeHead(status, { "content-type": "application/json" })
    res.end(payload)
  })
})

before(async () => {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  baseURL = `http://127.0.0.1:${server.address().port}/v1`
  // 判官设置同样只有一处真相源（storage 的 settings.v1）：默认指向本文件的本地网关，
  // 这样任何一条用例都不可能在"配置漏填"时打到真 provider。
  resetSettings()
})
after(async () => {
  await new Promise((resolve) => server.close(resolve))
  rmSync(scratch, { recursive: true, force: true })
})

const plugin = (await import("../plugin/router-kit-t.js")).default
const { agentRungs, probeVerdict, __resetForTest, __resetConfigForTest, agentHealReason } = await import("../plugin/router-kit-t.js")

/* ---------------------------------------------------------------------------------------------
 * Harness
 * ------------------------------------------------------------------------------------------- */
const flush = async () => {
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

const fixtureDirs = []
function useProviderConfig(models) {
  const dir = mkdtempSync(join(tmpdir(), "v2-probe-gw-"))
  fixtureDirs.push(dir)
  writeFileSync(
    join(dir, "opencode.jsonc"),
    JSON.stringify({
      provider: {
        example: {
          options: { baseURL, apiKey: "probe-key" },
          models: Object.fromEntries(models.map((id) => [id, { variants: ["low", "high"] }])),
        },
      },
    }),
  )
  process.env.ROUTER_KIT_OPENCODE_DIR = dir
}

/* --- 配置夹具（ctx.storage）------------------------------------------------------------------
 * 配置与角色表的唯一真相源是插件 storage：settings.v1 装判官设置，models.v1 装角色表。
 * 原先写 models.json 再切 ROUTER_KIT_T_MODELS_FILE 的做法随文件链路一起没了，现在由这里播种：
 *
 *   useRoles(roles)    下一个 boot() 看到这份角色表（null = storage 里没有 models.v1）
 *   useSettings(patch) 下一个 boot() 看到这份判官设置
 *   resetSettings()    回到默认设置（本地网关）
 * ------------------------------------------------------------------------------------------- */
let judgeSettings = null
function useSettings(patch) {
  judgeSettings = patch === null ? null : { ...(judgeSettings ?? DEFAULT_SETTINGS()), ...patch }
}
const DEFAULT_SETTINGS = () => ({ baseUrl: baseURL, model: "", keyEnv: "TEST_JUDGE_KEY", timeoutMs: 50 })
const resetSettings = () => {
  judgeSettings = DEFAULT_SETTINGS()
}

let currentRoles = null
/** 下一个 boot() 看到角色表（models.v1 的 roles）；null = storage 里没有这个键。 */
function useRoles(roles) {
  currentRoles = roles && typeof roles === "object" ? roles : null
}

/** ctx.storage 的最小实现：get/set 落在内存 Map。 */
function storageMock({ settings = judgeSettings, roles = currentRoles } = {}) {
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

/** A fake registry whose drafts are readable after the fact. */
function fakeRegistry(ids) {
  const docs = new Map(ids.map((id) => [id, { id, name: id }]))
  const registry = {
    transformCalls: 0,
    updates: [],
    reloads: 0,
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
    reload: async () => {
      registry.reloads += 1
    },
  }
  return registry
}

async function boot(options = {}) {
  const hooks = new Map()
  const toolHooks = new Map()
  const prompts = []
  const notices = []
  const store = options.storage ?? storageMock()
  let rpcHandlers = null
  const ctx = {
    session: {
      hook: async (name, fn) => void hooks.set(name, fn),
      get: async ({ sessionID }) => {
        if (options.sessions?.[sessionID]) return options.sessions[sessionID]
        throw new Error(`session ${sessionID} not found`)
      },
      prompt: async (args) => {
        prompts.push(args)
      },
      synthetic: async (args) => {
        if (options.rejectNotice) throw new Error("rejected")
        notices.push(args)
      },
    },
    model: { list: async () => (options.models ?? []).map((id) => ({ providerID: "example", modelID: id })) },
    provider: { list: async () => [] },
    tool: { hook: async (name, fn) => void toolHooks.set(name, fn) },
    // 设置页的写入口（updateModelMap）是「改角色表」的唯一真实路径，用例直接拿 handlers 调。
    rpc: Object.assign(
      () => ({ ping: async () => ({ ok: true }) }),
      {
        register: async (definition, handlers) => {
          rpcHandlers = handlers
          return { dispose: () => {}, events: { emit: () => {} } }
        },
      },
    ),
    // 配置与角色表的唯一真相源；每个 boot 一份，等于每个用例一份配置。
    storage: store,
  }
  if (options.agent) ctx.agent = options.agent
  if (options.event) ctx.event = options.event
  // 不清上一份内存态，"storage 为空"的路径就测不到（同 router-kit-t.test.mjs 的 boot）。
  __resetConfigForTest()
  await plugin.setup(ctx)
  await flush()
  return {
    ctx,
    hooks,
    toolHooks,
    prompts,
    notices,
    rpc: () => rpcHandlers,
    say: (name, event) => hooks.get(name)(event),
  }
}

/** Async-iterable event feed: tests push one `session.execution.failed` payload at a time. */
function eventBus() {
  const queue = []
  let wake = null
  return {
    queues: queue,
    async subscribe() {
      return {
        [Symbol.asyncIterator]: async function* () {
          for (;;) {
            while (queue.length === 0) await new Promise((resolve) => void (wake = resolve))
            yield queue.shift()
          }
        },
      }
    },
    push: (data) => {
      queue.push({ data })
      const resolve = wake
      wake = null
      resolve?.()
    },
  }
}

/** Poll until `check()` is true or the deadline passes. */
async function waitFor(check, ms = 2000) {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > ms) return false
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  return true
}

const logRows = () =>
  readFileSync(process.env.ROUTER_KIT_T_LOG_FILE, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
const warningsMentioning = (needle) =>
  logRows().filter((row) => row.level === "warning" && String(row.msg).includes(needle))

function reset() {
  __resetForTest()
  // 每个用例自己决定角色表与判官设置：不让上一组的 storage 漏进这一组。
  useRoles(null)
  resetSettings()
  // warnOnce dedupes per process; each case measures its own log, so start from an empty one.
  writeFileSync(process.env.ROUTER_KIT_T_LOG_FILE, "")
  requests.length = 0
  routes.clear()
  process.env.ROUTER_KIT_T_AGENT_PROBE_MS = "800"
  delete process.env.ROUTER_KIT_T_AGENT_PROBE
  delete process.env.ROUTER_KIT_T_RETRY_BASE_MS
  delete process.env.ROUTER_KIT_T_RETRY_CAP_MS
  delete process.env.ROUTER_KIT_T_RETRY_BACKOFF
  delete process.env.ROUTER_KIT_T_REPAIR_MAX
  delete process.env.ROUTER_KIT_T_DEMOTE_AFTER
  delete process.env.ROUTER_KIT_T_AGENT_DEAD_TTL_MS
  delete process.env.ROUTER_KIT_T_TYPE_LEG
  process.env.ROUTER_KIT_T_LOG = "1"
}

const MODELS = ["deepseek-v4-pro", "deepseek-v4-flash", "deepseek-v4-c"]

/* ---------------------------------------------------------------------------------------------
 * agentRungs / probeVerdict unit
 * ------------------------------------------------------------------------------------------- */
test("agentRungs：字符串 / 数组 / 显式 inherit 收尾", () => {
  assert.deepEqual(agentRungs("example/m1"), ["example/m1", "inherit"])
  assert.deepEqual(agentRungs(""), ["inherit"])
  assert.deepEqual(agentRungs("inherit"), ["inherit"])
  assert.deepEqual(agentRungs(["example/m1", "example/m2"]), ["example/m1", "example/m2", "inherit"])
  assert.deepEqual(agentRungs(["example/m1", "inherit"]), ["example/m1", "inherit"])
  assert.deepEqual(agentRungs(["example/m1", 42]), ["example/m1", "inherit"])
  assert.deepEqual(agentRungs([]), ["inherit"])
})

test("probeVerdict：2xx 可用，401/403/404 不可用，400/5xx 看 body，429 未知", () => {
  assert.equal(probeVerdict(200, "{}").kind, "ok")
  assert.equal(probeVerdict(401, "").kind, "unavailable")
  assert.equal(probeVerdict(403, "").kind, "unavailable")
  assert.equal(probeVerdict(404, "").kind, "unavailable")
  assert.equal(probeVerdict(400, '{"error":{"message":"Invalid max_output_tokens"}}').kind, "unknown")
  assert.equal(probeVerdict(400, '{"code":"model_not_found"}').kind, "unavailable")
  assert.equal(probeVerdict(503, '{"code":"model_not_found"}').kind, "unavailable")
  assert.equal(probeVerdict(500, "Internal Server Error").kind, "unknown")
  assert.equal(probeVerdict(429, "").kind, "unknown")
})

/* ---------------------------------------------------------------------------------------------
 * Binding
 * ------------------------------------------------------------------------------------------- */
test("回退链①：首个 rung 可用 -> 绑第一个", async () => {
  reset()
  process.env.ROUTER_KIT_T_AGENT_PROBE = "1"
  useProviderConfig(MODELS)
  useRoles({ "rt-deep": ["example/deepseek-v4-pro", "example/deepseek-v4-flash"] })
  const registry = fakeRegistry(["rt-deep"])
  await boot({ agent: registry, models: MODELS })

  assert.deepEqual(registry.docs.get("rt-deep").model, { providerID: "example", id: "deepseek-v4-pro" })
  assert.equal(await waitFor(() => requests.length === 2), true)
  // Both rungs are probed in one parallel round; the answer decides, not the order of the calls.
  assert.deepEqual(
    requests.map((request) => request.model).sort(),
    ["deepseek-v4-flash", "deepseek-v4-pro"],
    "every candidate rung is probed",
  )
  assert.equal(requests[0].authorization, "Bearer probe-key", "the provider key is sent")
  assert.equal(requests[0].body.max_tokens, 16, "16 tokens: some models reject 1")
  assert.equal(requests[0].url, "/v1/chat/completions")
})

test("回退链②：首 rung 不在清单 -> 落到第二个", async () => {
  reset()
  process.env.ROUTER_KIT_T_AGENT_PROBE = "1"
  useProviderConfig(MODELS)
  useRoles({ "rt-deep": ["example/not-there", "example/deepseek-v4-flash"] })
  const registry = fakeRegistry(["rt-deep"])
  await boot({ agent: registry, models: MODELS })

  assert.deepEqual(registry.docs.get("rt-deep").model, { providerID: "example", id: "deepseek-v4-flash" })
  assert.equal(await waitFor(() => requests.length === 1), true)
  assert.deepEqual(requests.map((request) => request.model), ["deepseek-v4-flash"], "an unlisted rung is not probed")
})

test("回退链③：首 rung 探活 503 model_not_found -> 仍绑首段", async () => {
  reset()
  process.env.ROUTER_KIT_T_AGENT_PROBE = "1"
  useProviderConfig(MODELS)
  routes.set("deepseek-v4-pro", { status: 503, body: '{"error":{"code":"model_not_found","message":"No available channel"}}' })
  useRoles({ "rt-deep": ["example/deepseek-v4-pro", "example/deepseek-v4-flash"] })
  const registry = fakeRegistry(["rt-deep"])
  await boot({ agent: registry, models: MODELS })

  assert.deepEqual(registry.docs.get("rt-deep").model, { providerID: "example", id: "deepseek-v4-pro" })
  assert.equal(await waitFor(() => requests.length === 2), true)
  await flush()
})

test("回退链④：首 rung 探活 400 非模型文案 -> 仍然绑它", async () => {
  reset()
  process.env.ROUTER_KIT_T_AGENT_PROBE = "1"
  useProviderConfig(MODELS)
  routes.set("deepseek-v4-pro", {
    status: 400,
    body: '{"error":{"message":"Invalid \'max_output_tokens\': expected >= 16","type":"invalid_request_error"}}',
  })
  useRoles({ "rt-verify": ["example/deepseek-v4-pro", "example/deepseek-v4-flash"] })
  const registry = fakeRegistry(["rt-verify"])
  await boot({ agent: registry, models: MODELS })

  assert.deepEqual(registry.docs.get("rt-verify").model, { providerID: "example", id: "deepseek-v4-pro" })
  assert.equal(await waitFor(() => requests.length === 2), true)
  await flush()
})

test("回退链⑤：全部不可用 -> 不绑 + 一条 warn 列出每个 rung 的原因", async () => {
  reset()
  useProviderConfig(MODELS)
  routes.set("deepseek-v4-pro", { status: 503, body: '{"code":"model_not_found"}' })
  routes.set("deepseek-v4-flash", { status: 401, body: "unauthorized" })
  useRoles({ "rt-deep": ["example/not-one", "example/not-two", "example/not-there"] })
  const registry = fakeRegistry(["rt-deep"])
  await boot({ agent: registry, models: MODELS })

  assert.equal(registry.docs.get("rt-deep").model, undefined, "a role with no usable rung follows the session model")
  assert.deepEqual(registry.updates, [], "nothing is written")
  const warned = warningsMentioning("rt-deep has no usable rung")
  assert.equal(warned.length, 1, "exactly one warning")
  for (const needle of ["example/not-one", "example/not-two", "example/not-there"]) {
    assert.ok(String(warned[0].msg).includes(needle), `the warning names ${needle}`)
  }
})

test("回退链⑥：ROUTER_KIT_T_AGENT_PROBE=0 -> 不发任何 HTTP，按清单绑第一个", async () => {
  reset()
  process.env.ROUTER_KIT_T_AGENT_PROBE = "0"
  useProviderConfig(MODELS)
  routes.set("deepseek-v4-pro", { status: 503, body: '{"code":"model_not_found"}' })
  useRoles({ "rt-deep": ["example/deepseek-v4-pro", "example/deepseek-v4-flash"] })
  const registry = fakeRegistry(["rt-deep"])
  await boot({ agent: registry, models: MODELS })

  assert.equal(requests.length, 0, "no probe request at all")
  assert.deepEqual(registry.docs.get("rt-deep").model, { providerID: "example", id: "deepseek-v4-pro" }, "old behaviour: inventory decides")
})

test("回退链⑦：无 baseURL / 无 key -> 探活跳过，不惩罚 rung", async () => {
  reset()
  const dir = mkdtempSync(join(tmpdir(), "v2-probe-nokey-"))
  fixtureDirs.push(dir)
  writeFileSync(
    join(dir, "opencode.jsonc"),
    JSON.stringify({ provider: { example: { models: { "deepseek-v4-pro": { variants: ["low"] } } } } }),
  )
  process.env.ROUTER_KIT_OPENCODE_DIR = dir
  useRoles({ "rt-deep": "example/deepseek-v4-pro" })
  const registry = fakeRegistry(["rt-deep"])
  await boot({ agent: registry, models: ["deepseek-v4-pro"] })

  assert.equal(requests.length, 0)
  assert.deepEqual(registry.docs.get("rt-deep").model, { providerID: "example", id: "deepseek-v4-pro" })
})

test("回退链⑧：探活结果缓存 -> setup + first prompt 两次 bind 只打一轮请求", async () => {
  reset()
  process.env.ROUTER_KIT_T_AGENT_PROBE = "1"
  useProviderConfig(MODELS)
  useRoles({ "rt-deep": ["example/deepseek-v4-pro", "example/deepseek-v4-flash"] })
  const registry = fakeRegistry(["rt-deep"])
  const kit = await boot({ agent: registry, models: MODELS })
  assert.equal(await waitFor(() => requests.length === 2), true)
  await flush()
  const afterSetup = requests.length
  assert.equal(afterSetup, 2, "one probe per candidate rung at setup")

  await kit.say("prompt", { sessionID: "s1", prompt: { text: "测试一下缓存不会重复探活，这条消息足够长以跳过短消息继承规则，并且带有新的任务信号" } })
  await flush()
  assert.equal(requests.length, afterSetup, "the second bind reads the cache, it does not re-probe")
  assert.equal(registry.docs.get("rt-deep").model?.id, "deepseek-v4-pro")
})

/* ---------------------------------------------------------------------------------------------
 * Runtime demotion
 * ------------------------------------------------------------------------------------------- */
test("降级①：retry 报 404 -> 写死标 + 换下一个 rung + reload", async () => {
  reset()
  useProviderConfig(MODELS)
  useRoles({ "rt-deep": ["example/deepseek-v4-pro", "example/deepseek-v4-flash"] })
  const registry = fakeRegistry(["rt-deep"])
  const kit = await boot({ agent: registry, models: MODELS })
  assert.equal(registry.docs.get("rt-deep").model?.id, "deepseek-v4-pro")

  assert.equal(typeof kit.hooks.get("retry"), "function", "the retry hook is registered")
  await kit.say("retry", {
    sessionID: "s1",
    agent: "rt-deep",
    model: { providerID: "example", id: "deepseek-v4-pro" },
    error: { status: 404, message: "model not found" },
    attempt: 1,
    decision: { retry: true },
  })
  await flush()

  assert.deepEqual(
    registry.docs.get("rt-deep").model,
    { providerID: "example", id: "deepseek-v4-flash" },
    "the role moved to its next rung",
  )
  assert.equal(registry.reloads, 1, "the registry is reloaded so new sessions see it")
  assert.equal(warningsMentioning("lost example/deepseek-v4-pro").length, 1, "one warning naming the lost ref")
})

test("降级②：下一个 rung 也没有 -> draft.model 被移除（跟随主对话）", async () => {
  reset()
  useProviderConfig(MODELS)
  useRoles({ "rt-deep": "example/deepseek-v4-pro" })
  const registry = fakeRegistry(["rt-deep"])
  const kit = await boot({ agent: registry, models: MODELS })

  await kit.say("retry", {
    sessionID: "s1",
    agent: "rt-deep",
    model: { providerID: "example", id: "deepseek-v4-pro" },
    error: { status: 403, message: "forbidden" },
    attempt: 1,
    decision: { retry: true },
  })
  await flush()

  assert.equal(registry.docs.get("rt-deep").model, undefined, "no model left: the agent inherits again")
  assert.equal(registry.reloads, 1)
})

test("降级③：429 与裸 500 不降级（防抖动）", async () => {
  reset()
  useProviderConfig(MODELS)
  useRoles({ "rt-deep": ["example/deepseek-v4-pro", "example/deepseek-v4-flash"] })
  const registry = fakeRegistry(["rt-deep"])
  const kit = await boot({ agent: registry, models: MODELS })

  for (const error of [{ status: 429, message: "rate limited" }, { status: 500, message: "Internal Server Error" }]) {
    await kit.say("retry", {
      sessionID: "s1",
      agent: "rt-deep",
      model: { providerID: "example", id: "deepseek-v4-pro" },
      error,
      attempt: 2,
      decision: { retry: true },
    })
    await flush()
  }

  assert.deepEqual(registry.docs.get("rt-deep").model, { providerID: "example", id: "deepseek-v4-pro" }, "unchanged")
  assert.equal(registry.reloads, 0, "no reload")
  assert.equal(warningsMentioning("lost example/deepseek-v4-pro").length, 0, "no demotion warning")
})

test("降级④：非本套 agent / 别的模型失败 -> 不动作", async () => {
  reset()
  useProviderConfig(MODELS)
  useRoles({ "rt-deep": "example/deepseek-v4-pro" })
  const registry = fakeRegistry(["rt-deep", "build"])
  const kit = await boot({ agent: registry, models: MODELS })

  await kit.say("retry", { agent: "build", model: { providerID: "example", id: "deepseek-v4-pro" }, error: { status: 404 } })
  await kit.say("retry", { agent: "rt-deep", model: { providerID: "example", id: "deepseek-v4-c" }, error: { status: 404 } })
  await flush()

  assert.deepEqual(registry.docs.get("rt-deep").model, { providerID: "example", id: "deepseek-v4-pro" }, "only the bound ref is ours")
  assert.equal(registry.reloads, 0)
})

test("降级⑤：死标保留 10 分钟 -> 后续 bind 跳过该 ref", async () => {
  reset()
  useProviderConfig(MODELS)
  useRoles({ "rt-deep": ["example/deepseek-v4-pro", "example/deepseek-v4-flash"] })
  const registry = fakeRegistry(["rt-deep"])
  const kit = await boot({ agent: registry, models: MODELS })

  await kit.say("retry", {
    sessionID: "s1",
    agent: "rt-deep",
    model: { providerID: "example", id: "deepseek-v4-pro" },
    error: { status: 404, message: "model not found" },
    attempt: 1,
    decision: { retry: true },
  })
  await flush()
  assert.equal(registry.docs.get("rt-deep").model?.id, "deepseek-v4-flash")

  // A fresh bind attempt (a new plugin instance would do the same) must not walk back to the dead ref.
  requests.length = 0
  const again = fakeRegistry(["rt-deep"])
  await boot({ agent: again, models: MODELS })
  assert.equal(again.docs.get("rt-deep").model?.id, "deepseek-v4-flash", "the dead rung is skipped even though it probes fine")
  assert.equal(requests.some((request) => request.model === "deepseek-v4-pro"), false, "and it is not even probed")
})

test("降级⑥：503 无模型文本 -> 第一次不降，10 分钟内第二次降", async () => {
  reset()
  useProviderConfig(MODELS)
  // A ref no earlier case has touched: warnOnce dedupes per process, so a shared ref would keep
  // this case from observing its own warning.
  useRoles({ "rt-deep": ["example/deepseek-v4-c", "example/deepseek-v4-flash"] })
  const registry = fakeRegistry(["rt-deep"])
  const kit = await boot({ agent: registry, models: MODELS })
  assert.equal(registry.docs.get("rt-deep").model?.id, "deepseek-v4-c")

  // The blind spot this rule closes: a hard 503 whose error carries no model text at all.
  const failOnce = () =>
    kit.say("retry", {
      sessionID: "s1",
      agent: "rt-deep",
      model: { providerID: "example", id: "deepseek-v4-c" },
      error: { status: 503, message: "Service Unavailable" },
      attempt: 1,
      decision: { retry: true },
    })

  await failOnce()
  await flush()
  assert.deepEqual(
    registry.docs.get("rt-deep").model,
    { providerID: "example", id: "deepseek-v4-c" },
    "one 5xx is flap, not a dead model",
  )
  assert.equal(registry.reloads, 0, "no reload after the first failure")
  assert.equal(warningsMentioning("lost example/deepseek-v4-c").length, 0, "no demotion warning yet")

  await failOnce()
  await flush()
  assert.deepEqual(
    registry.docs.get("rt-deep").model,
    { providerID: "example", id: "deepseek-v4-flash" },
    "the second failure inside the window demotes on the count alone",
  )
  assert.equal(registry.reloads, 1)
  const warned = warningsMentioning("lost example/deepseek-v4-c")
  assert.equal(warned.length, 1, "one warning naming the lost ref")
  assert.ok(/x2/.test(String(warned[0].msg)), "the reason records the two strikes")
})

test("降级⑦：401 第一次就降（不攒两次）", async () => {
  reset()
  useProviderConfig(MODELS)
  useRoles({ "rt-deep": ["example/deepseek-v4-pro", "example/deepseek-v4-flash"] })
  const registry = fakeRegistry(["rt-deep"])
  const kit = await boot({ agent: registry, models: MODELS })

  await kit.say("retry", {
    sessionID: "s1",
    agent: "rt-deep",
    model: { providerID: "example", id: "deepseek-v4-pro" },
    error: { status: 401, message: "unauthorized" },
    attempt: 1,
    decision: { retry: true },
  })
  await flush()

  assert.deepEqual(registry.docs.get("rt-deep").model, { providerID: "example", id: "deepseek-v4-flash" })
  assert.equal(registry.reloads, 1)
})

test("降级⑧：ROUTER_KIT_T_DEMOTE_AFTER=0 -> 5xx 永不因计数降级", async () => {
  reset()
  process.env.ROUTER_KIT_T_DEMOTE_AFTER = "0"
  try {
    useProviderConfig(MODELS)
    useRoles({ "rt-deep": ["example/deepseek-v4-pro", "example/deepseek-v4-flash"] })
    const registry = fakeRegistry(["rt-deep"])
    const kit = await boot({ agent: registry, models: MODELS })

    for (let i = 0; i < 3; i += 1) {
      await kit.say("retry", {
        sessionID: "s1",
        agent: "rt-deep",
        model: { providerID: "example", id: "deepseek-v4-pro" },
        error: { status: 503, message: "Service Unavailable" },
        attempt: 1,
        decision: { retry: true },
      })
      await flush()
    }

    assert.deepEqual(registry.docs.get("rt-deep").model, { providerID: "example", id: "deepseek-v4-pro" }, "unchanged")
    assert.equal(registry.reloads, 0)
  } finally {
    delete process.env.ROUTER_KIT_T_DEMOTE_AFTER
  }
})

test("降级⑨：503 + error.code=model_not_found -> 第一次就降（新文本源生效）", async () => {
  reset()
  useProviderConfig(MODELS)
  useRoles({ "rt-deep": ["example/deepseek-v4-pro", "example/deepseek-v4-flash"] })
  const registry = fakeRegistry(["rt-deep"])
  const kit = await boot({ agent: registry, models: MODELS })

  // `error.code` is one of the AI.Error getters; the old text source only read message/body fields,
  // so this failure used to be an anonymous 5xx that needed two strikes.
  await kit.say("retry", {
    sessionID: "s1",
    agent: "rt-deep",
    model: { providerID: "example", id: "deepseek-v4-pro" },
    error: { status: 503, message: "Service Unavailable", code: "model_not_found" },
    attempt: 1,
    decision: { retry: true },
  })
  await flush()

  assert.deepEqual(registry.docs.get("rt-deep").model, { providerID: "example", id: "deepseek-v4-flash" })
  assert.equal(registry.reloads, 1, "demoted on the first failure")
})

test("探针开关：默认、空、0/false/off、非法值关闭；1/true/on 开启", async () => {
  for (const value of [undefined, "", "0", "false", "off", "invalid", "1", " TrUe ", "ON"]) {
    reset()
    if (value !== undefined) process.env.ROUTER_KIT_T_AGENT_PROBE = value
    useProviderConfig(MODELS)
    routes.set("deepseek-v4-pro", { status: 503, body: '{"code":"model_not_found"}' })
    useRoles({ "rt-advisor": "example/deepseek-v4-pro" })
    const registry = fakeRegistry(["rt-advisor"])
    await boot({ agent: registry, models: MODELS })
    if (["1", " TrUe ", "ON"].includes(value)) {
      assert.equal(await waitFor(() => requests.length === 1), true, `enabled ${value}`)
      await flush()
    } else {
      await flush()
      assert.equal(requests.length, 0, `disabled ${value}`)
    }
    assert.equal(registry.docs.get("rt-advisor").model.id, "deepseek-v4-pro")
    assert.equal(agentHealReason(), null)
  }
})

test("探针不阻塞绑定", async () => {
  reset(); process.env.ROUTER_KIT_T_AGENT_PROBE = "1"; useProviderConfig(MODELS)
  useRoles({ "rt-advisor": "example/deepseek-v4-pro" })
  const original = globalThis.fetch
  let release
  globalThis.fetch = () => new Promise((resolve) => { release = resolve })
  try {
    const registry = fakeRegistry(["rt-advisor"])
    await boot({ agent: registry, models: MODELS })
    assert.equal(registry.docs.get("rt-advisor").model.id, "deepseek-v4-pro")
    assert.equal(typeof release, "function")
    release({ status: 503, text: async () => "model_not_found" })
    await flush()
    assert.equal(agentHealReason(), null)
  } finally { globalThis.fetch = original }
})

for (const error of [{status: 403}, {status: 400, code: "model_not_found"}, {status: 503, reason: {body: "model_not_found"}}]) {
  test(`真实请求首击降级 ${JSON.stringify(error)}`, async () => {
    reset(); useProviderConfig(MODELS)
    useRoles({"rt-advisor": ["example/deepseek-v4-pro", "example/deepseek-v4-flash"]})
    const registry = fakeRegistry(["rt-advisor"])
    const kit = await boot({agent: registry, models: MODELS})
    const event = {agent:"rt-advisor", sessionID:"child", model:{providerID:"example", id:"deepseek-v4-pro"}, error, decision:{retry:true}}
    await kit.say("retry", event); await flush()
    assert.deepEqual(event.decision, {retry:true})
    assert.equal(registry.docs.get("rt-advisor").model.id, "deepseek-v4-flash")
    assert.equal(registry.reloads, 1)
    assert.equal(kit.notices.length, 0)
    assert.equal(logRows().some(row => row.code === "MODEL_UNAVAILABLE"), false)
  })
}

test("模糊 400 和自定义阈值：三击降级，参数与网络错误不计数", async () => {
  reset(); process.env.ROUTER_KIT_T_DEMOTE_AFTER = "3"; useProviderConfig(MODELS)
  useRoles({"rt-advisor":["example/deepseek-v4-pro", "example/deepseek-v4-flash"]})
  const registry = fakeRegistry(["rt-advisor"])
  const kit = await boot({agent:registry, models:MODELS})
  const fail = (error) => kit.say("retry", {agent:"rt-advisor", model:{providerID:"example", id:"deepseek-v4-pro"}, error})
  for (const error of [{status:429}, {type:"provider.transport",message:"ECONNRESET"}, {status:503,message:"timeout"}, {status:400,message:"invalid parameter max_output_tokens"}, {status:422}]) {
    await fail(error); await fail(error)
  }
  await fail({status:400,message:"ordinary error"}); await fail({status:400,message:"ordinary error"}); await flush()
  assert.equal(registry.docs.get("rt-advisor").model.id, "deepseek-v4-pro")
  await fail({status:400,message:"ordinary error"}); await flush()
  assert.equal(registry.docs.get("rt-advisor").model.id, "deepseek-v4-flash")
  assert.equal(registry.reloads, 1)
})

test("模糊 400 默认第二次降级", async () => {
  reset(); useProviderConfig(MODELS)
  useRoles({"rt-advisor":["example/deepseek-v4-pro", "example/deepseek-v4-flash"]})
  const registry = fakeRegistry(["rt-advisor"])
  const kit = await boot({agent:registry, models:MODELS})
  const event = {agent:"rt-advisor", model:{providerID:"example",id:"deepseek-v4-pro"}, error:{status:400,message:"bad request"}}
  await kit.say("retry",event); await flush()
  assert.equal(registry.docs.get("rt-advisor").model.id, "deepseek-v4-pro")
  await kit.say("retry",event); await flush()
  assert.equal(registry.docs.get("rt-advisor").model.id, "deepseek-v4-flash")
  assert.equal(registry.reloads, 1)
})

test("并发及迟到旧 ref 去重；全链耗尽记伤，主动 inherit 不记伤", async () => {
  reset(); useProviderConfig(MODELS)
  useRoles({"rt-advisor":"example/deepseek-v4-pro"})
  const registry = fakeRegistry(["rt-advisor"])
  const kit = await boot({agent:registry, models:MODELS})
  const event = {agent:"rt-advisor", model:{providerID:"example",id:"deepseek-v4-pro"},error:{status:404},decision:{retry:true}}
  await Promise.all([kit.say("retry",event), kit.say("retry",event)]); await flush()
  assert.equal(registry.docs.get("rt-advisor").model, undefined)
  assert.equal(registry.reloads, 1)
  assert.match(agentHealReason(), /unbound: rt-advisor/)
  await kit.say("retry",event); await flush(); assert.equal(registry.reloads, 1)

  reset(); useProviderConfig(MODELS)
  useRoles({"rt-advisor":"example/deepseek-v4-pro"})
  const second = fakeRegistry(["rt-advisor"])
  const next = await boot({agent:second, models:MODELS})
  // 角色表改法的真实路径是设置页的 RPC（updateModelMap 写 models.v1 后立刻重绑），
  // 不是改一个 JSON 文件：写空 = 主动跟随会话模型，这一次不该留下伤口。
  const handlers = next.rpc()
  assert.ok(handlers?.updateModelMap, "setup 注册了设置页的 RPC 面")
  await handlers.updateModelMap({ roles: { "rt-advisor": { primary: "", fallback: "" } } })
  assert.equal(second.docs.get("rt-advisor").model, undefined)
  assert.equal(agentHealReason(), null)
})

after(() => {
  for (const dir of fixtureDirs) rmSync(dir, { recursive: true, force: true })
})

/* ---------------------------------------------------------------------------------------------
 * Retry backoff (network errors only)
 * ------------------------------------------------------------------------------------------- */
const NETWORK_ERROR = {
  type: "provider.transport",
  message: "ECONNREFUSED: Unable to connect. Is the computer able to access the url?",
}

test("退避①：ECONNREFUSED attempt=1 -> decision={retry:true, delay:base}", async () => {
  reset()
  process.env.ROUTER_KIT_T_RETRY_BASE_MS = "1000"
  process.env.ROUTER_KIT_T_RETRY_CAP_MS = "60000"
  const kit = await boot({ models: [] })

  const event = { sessionID: "s1", agent: "rt-deep", error: { ...NETWORK_ERROR }, attempt: 1, decision: { retry: false } }
  await kit.say("retry", event)

  assert.deepEqual(event.decision, { retry: true, delay: 1000 }, "the host decision is replaced by base delay")
  assert.equal(
    logRows().filter((row) => row.level === "info" && String(row.msg).startsWith("retry backoff")).length,
    1,
    "one backoff line",
  )
})

test("退避②：attempt 3 -> delay 翻两倍（base * 2^2）", async () => {
  reset()
  process.env.ROUTER_KIT_T_RETRY_BASE_MS = "1000"
  process.env.ROUTER_KIT_T_RETRY_CAP_MS = "60000"
  const kit = await boot({ models: [] })

  const event = { sessionID: "s1", error: { ...NETWORK_ERROR }, attempt: 3 }
  await kit.say("retry", event)
  assert.deepEqual(event.decision, { retry: true, delay: 4000 })
})

test("退避③：超过 cap -> 夹到 cap；非法 env 回落默认", async () => {
  reset()
  process.env.ROUTER_KIT_T_RETRY_BASE_MS = "1000"
  process.env.ROUTER_KIT_T_RETRY_CAP_MS = "3000"
  const capped = await boot({ models: [] })
  const event = { sessionID: "s1", error: { ...NETWORK_ERROR }, attempt: 10 }
  await capped.say("retry", event)
  assert.deepEqual(event.decision, { retry: true, delay: 3000 }, "clamped to the cap")

  reset()
  process.env.ROUTER_KIT_T_RETRY_BASE_MS = "not-a-number"
  process.env.ROUTER_KIT_T_RETRY_CAP_MS = "-5"
  const fallback = await boot({ models: [] })
  const plain = { sessionID: "s1", error: { ...NETWORK_ERROR }, attempt: 1 }
  await fallback.say("retry", plain)
  assert.deepEqual(plain.decision, { retry: true, delay: 5000 }, "bad values fall back to 5000/20000")
})

test("退避④：非网络错误 -> decision 原样不动", async () => {
  reset()
  const kit = await boot({ models: [] })

  const auth = { sessionID: "s1", error: { type: "provider.auth", message: "invalid api key" }, attempt: 1, decision: { retry: false } }
  await kit.say("retry", auth)
  assert.deepEqual(auth.decision, { retry: false }, "a non-network error keeps the host decision")

  const notNetwork = { sessionID: "s1", error: { type: "provider.transport", message: "stream closed by peer" }, attempt: 1 }
  await kit.say("retry", notNetwork)
  assert.equal(notNetwork.decision, undefined, "a transport error whose text is not network-shaped is left alone")

  const modelGone = { sessionID: "s1", error: { status: 404, message: "model not found" }, attempt: 1 }
  kit.say("retry", modelGone)
  assert.equal(modelGone.decision, undefined)
})

test("退避⑤：ROUTER_KIT_T_RETRY_BACKOFF=0 -> 不改写 decision", async () => {
  reset()
  process.env.ROUTER_KIT_T_RETRY_BACKOFF = "0"
  const kit = await boot({ models: [] })

  // The retry hook itself stays registered: it also carries agent-model demotion, which this
  // switch must not disable. Only the backoff decision is off.
  assert.equal(typeof kit.hooks.get("retry"), "function")
  const event = { sessionID: "s1", error: { ...NETWORK_ERROR }, attempt: 1 }
  await kit.say("retry", event)
  assert.equal(event.decision, undefined, "backoff off leaves the host decision untouched")
  assert.equal(logRows().filter((row) => String(row.msg).startsWith("retry backoff")).length, 0)
})

/* Backoff and model stop are independent. */

/* ---------------------------------------------------------------------------------------------
 * Same-session repair after a network failure
 * ------------------------------------------------------------------------------------------- */
const CHILD = "ses_child01"

test("续跑①：rt- 子会话 + 网络失败 -> 同会话续跑一次", async () => {
  reset()
  const bus = eventBus()
  const kit = await boot({ event: bus, sessions: { [CHILD]: { agent: "rt-deep", outcome: "failed" } } })

  bus.push({ sessionID: CHILD, error: { ...NETWORK_ERROR } })
  assert.equal(await waitFor(() => kit.prompts.length > 0), true, "the session is re-entered")

  assert.equal(kit.prompts.length, 1)
  assert.equal(kit.prompts[0].sessionID, CHILD, "the same session, not a new one")
  assert.match(kit.prompts[0].text, /从中断处继续/, "the prompt says to continue from the cut-off point")
  assert.match(kit.prompts[0].text, /不要重做已完成步骤/)
})

test("续跑②：同一 session 第二次 failed -> 封顶，不再续", async () => {
  reset()
  const bus = eventBus()
  const kit = await boot({ event: bus, sessions: { [CHILD]: { agent: "rt-deep", outcome: "failed" } } })

  bus.push({ sessionID: CHILD, error: { ...NETWORK_ERROR } })
  assert.equal(await waitFor(() => kit.prompts.length === 1), true)

  bus.push({ sessionID: CHILD, error: { ...NETWORK_ERROR } })
  await new Promise((resolve) => setTimeout(resolve, 150))
  assert.equal(kit.prompts.length, 1, "ROUTER_KIT_T_REPAIR_MAX=1 caps it at one resume")
})

test("续跑③：interrupted 且 reason=user -> 不续", async () => {
  reset()
  const bus = eventBus()
  const kit = await boot({
    event: bus,
    sessions: { [CHILD]: { agent: "rt-deep", outcome: "interrupted", reason: "user" } },
  })

  bus.push({ sessionID: CHILD, error: { ...NETWORK_ERROR } })
  await new Promise((resolve) => setTimeout(resolve, 150))
  assert.equal(kit.prompts.length, 0, "a user interrupt is respected")
  assert.ok(logRows().some((row) => String(row.msg).includes("interrupted by the user")), "and it is logged")
})

test("续跑④：非 rt- 会话 / 非网络错误 / session.get 失败 -> 都不续", async () => {
  reset()
  const bus = eventBus()
  const kit = await boot({
    event: bus,
    sessions: {
      [CHILD]: { agent: "build", outcome: "failed" },
      ses_neterr: { agent: "rt-deep", outcome: "failed" },
    },
  })

  bus.push({ sessionID: CHILD, error: { ...NETWORK_ERROR } })
  bus.push({ sessionID: "ses_neterr", error: { type: "provider.transport", message: "stream closed by peer" } })
  bus.push({ sessionID: "ses_missing", error: { ...NETWORK_ERROR } })
  await new Promise((resolve) => setTimeout(resolve, 200))

  assert.equal(kit.prompts.length, 0, "the user's own session, a non-network error and an unreadable session stay untouched")
  assert.ok(logRows().some((row) => String(row.msg).includes("session.get failed session=ses_missing")))
})

test("续跑⑤：ROUTER_KIT_T_REPAIR_MAX=0 -> 整个功能关闭", async () => {
  reset()
  process.env.ROUTER_KIT_T_REPAIR_MAX = "0"
  const bus = eventBus()
  const kit = await boot({ event: bus, sessions: { [CHILD]: { agent: "rt-deep", outcome: "failed" } } })

  bus.push({ sessionID: CHILD, error: { ...NETWORK_ERROR } })
  await new Promise((resolve) => setTimeout(resolve, 150))
  assert.equal(kit.prompts.length, 0)
})

test("续跑⑥：session.get 返回 outcome=undefined -> 视为可续跑（钉死当前行为）", async () => {
  reset()
  const bus = eventBus()
  // The host does not always fill `outcome`; a missing one must not be read as "not failed".
  const kit = await boot({ event: bus, sessions: { [CHILD]: { agent: "rt-deep" } } })

  bus.push({ sessionID: CHILD, error: { ...NETWORK_ERROR } })
  assert.equal(await waitFor(() => kit.prompts.length > 0), true, "an absent outcome still resumes")

  assert.equal(kit.prompts.length, 1)
  assert.equal(kit.prompts[0].sessionID, CHILD)
  assert.ok(
    logRows().some((row) => String(row.msg).includes(`session=${CHILD} resumed after network failure`)),
    "and the resume is logged",
  )
})
