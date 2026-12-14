/**
 * Prompt-time self-heal for the agent model binding.
 *
 * Self-contained like agent-fallback.test.mjs: own process, own env, local http gateway, fixtures
 * under %TEMP%. What is under test is only the heal: when it triggers, what it is throttled by,
 * and that a healthy process never pays a request or a log line for it.
 *
 * 配置与角色表的真相源是插件 storage（settings.v1 / models.v1）：这一套的每个用例都通过
 * `useRoles(...)` 给下一个 boot() 播种角色表，不再有 models.json 这种盘上文件。
 */
import test, { after, before } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"

const scratch = mkdtempSync(join(tmpdir(), "router-kit-t-heal-"))
process.env.ROUTER_KIT_T_STATE_FILE = join(scratch, "state.json")
process.env.ROUTER_KIT_T_LOG_FILE = join(scratch, "log.jsonl")
process.env.ROUTER_KIT_T_PROBE_FILE = join(scratch, "probe")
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
    requests.push({ url: req.url, model })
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
  // 判官设置同样只有 storage 一处真相源；默认指向本地网关，任何用例都不可能打到真 provider。
  resetSettings()
})
after(async () => {
  await new Promise((resolve) => server.close(resolve))
  rmSync(scratch, { recursive: true, force: true })
  for (const dir of fixtureDirs) rmSync(dir, { recursive: true, force: true })
})

const pluginModule = await import("../plugin/router-kit-t.js")
const plugin = pluginModule.default
const { agentHealReason, __resetForTest, __resetConfigForTest } = pluginModule

/* ---------------------------------------------------------------------------------------------
 * Harness (same shape as agent-fallback.test.mjs)
 * ------------------------------------------------------------------------------------------- */
const flush = async () => {
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const fixtureDirs = []
function useProviderConfig(models) {
  const dir = mkdtempSync(join(tmpdir(), "v2-heal-gw-"))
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
 * settings.v1 = 判官设置，models.v1 = 角色表。这一套只关心角色表与自愈，判官设置只负责"别打真
 * provider"；useRoles 决定下一个 boot() 看到什么（null = storage 里没有 models.v1）。
 * ------------------------------------------------------------------------------------------- */
let judgeSettings = null
const DEFAULT_SETTINGS = () => ({ baseUrl: baseURL, model: "", keyEnv: "TEST_JUDGE_KEY", timeoutMs: 50 })
const resetSettings = () => {
  judgeSettings = DEFAULT_SETTINGS()
}

let currentRoles = null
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
  const store = options.storage ?? storageMock()
  let rpcHandlers = null
  const ctx = {
    session: { hook: async (name, fn) => void hooks.set(name, fn) },
    model: { list: async () => (options.models ?? []).map((id) => ({ providerID: "example", modelID: id })) },
    provider: { list: async () => [] },
    tool: { hook: async () => {} },
    rpc: Object.assign(
      () => ({ ping: async () => ({ ok: true }) }),
      {
        register: async (definition, handlers) => {
          rpcHandlers = handlers
          return { dispose: () => {}, events: { emit: () => {} } }
        },
      },
    ),
    // 配置与角色表的唯一真相源；每个 boot 一份。
    storage: store,
  }
  if (options.agent) ctx.agent = options.agent
  // 不清上一份内存态，"storage 为空"的路径就测不到（同 router-kit-t.test.mjs 的 boot）。
  __resetConfigForTest()
  await plugin.setup(ctx)
  await flush()
  return { ctx, hooks, rpc: () => rpcHandlers, say: (name, event) => hooks.get(name)(event) }
}

const logRows = () =>
  readFileSync(process.env.ROUTER_KIT_T_LOG_FILE, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
const healLines = () => logRows().filter((row) => String(row.msg).startsWith("agent models: self-heal triggered"))

function reset() {
  __resetForTest()
  // 每个用例自己决定角色表与判官设置：不让上一组的 storage 漏进这一组。
  useRoles(null)
  resetSettings()
  writeFileSync(process.env.ROUTER_KIT_T_LOG_FILE, "")
  requests.length = 0
  routes.clear()
  process.env.ROUTER_KIT_T_AGENT_PROBE_MS = "800"
  delete process.env.ROUTER_KIT_T_AGENT_PROBE
  delete process.env.ROUTER_KIT_T_AGENT_HEAL_MS
  delete process.env.ROUTER_KIT_T_AGENT_DEAD_TTL_MS
}

const MODELS = ["deepseek-v4-pro", "deepseek-v4-flash"]
const PROMPT = (id) => ({ sessionID: id, prompt: { text: "把刚才那份表格按工序重算一遍，并把结果落到新的 sheet 里，注意保持公式联动" } })
/** setup 之后 agent 没绑上，且 woundedRoles 记住了原因（通过 heal 的扫描面观察）。 */
const isWounded = () => agentHealReason() !== null

/* ---------------------------------------------------------------------------------------------
 * 1. Healthy process: no request, no log line, no matter how many prompts
 * ------------------------------------------------------------------------------------------- */
test("自愈①：无伤时连续 prompt 不触发自愈", async () => {
  reset()
  useProviderConfig(MODELS)
  useRoles({ "rt-deep": ["example/deepseek-v4-pro", "example/deepseek-v4-flash"] })
  const registry = fakeRegistry(["rt-deep"])
  const kit = await boot({ agent: registry, models: MODELS })
  assert.equal(registry.docs.get("rt-deep").model?.id, "deepseek-v4-pro", "setup binds")
  const afterSetup = requests.length
  assert.equal(afterSetup, 0, "binding does not probe candidates")
  assert.equal(agentHealReason(), null, "a healthy bind leaves no wound")

  for (let turn = 0; turn < 4; turn += 1) {
    await kit.say("prompt", PROMPT(`s${turn}`))
    await flush()
  }

  assert.equal(requests.length, afterSetup, "no extra gateway request")
  assert.equal(healLines().length, 0, "no self-heal log line")
  assert.equal(registry.docs.get("rt-deep").model?.id, "deepseek-v4-pro")
})

// A missing inventory entry creates a persistent wound without probing the gateway.
async function missingWound() {
  useProviderConfig(MODELS)
  useRoles({ "rt-deep": "example/not-listed" })
  const registry = fakeRegistry(["rt-deep"])
  const kit = await boot({ agent: registry, models: MODELS })
  assert.equal(isWounded(), true)
  return { registry, kit }
}

async function failModel(kit, id) {
  const event = { sessionID: "s1", agent: "rt-deep", model: { providerID: "example", id }, error: { status: 404 }, decision: { retry: true } }
  await kit.say("retry", event)
  await flush()
  assert.deepEqual(event.decision, { retry: true }, "demotion does not override the host decision")
}

test("自愈②：retry 耗尽链后 TTL 内不恢复，到期后合格 prompt 恢复", async () => {
  reset()
  process.env.ROUTER_KIT_T_AGENT_HEAL_MS = "10"
  process.env.ROUTER_KIT_T_AGENT_DEAD_TTL_MS = "500"
  useProviderConfig(MODELS)
  useRoles({ "rt-deep": ["example/deepseek-v4-pro", "example/deepseek-v4-flash"] })
  const registry = fakeRegistry(["rt-deep"])
  const kit = await boot({ agent: registry, models: MODELS })
  await kit.say("prompt", PROMPT("s1")); await flush()
  await failModel(kit, "deepseek-v4-pro")
  assert.equal(registry.docs.get("rt-deep").model?.id, "deepseek-v4-flash")
  await failModel(kit, "deepseek-v4-flash")
  assert.equal(registry.docs.get("rt-deep").model, undefined)
  assert.equal(isWounded(), true)
  await kit.say("prompt", PROMPT("s1")); await flush()
  assert.equal(registry.docs.get("rt-deep").model, undefined, "dead marks prevent early recovery")
  await sleep(550)
  await kit.say("prompt", PROMPT("s1")); await flush()
  assert.equal(registry.docs.get("rt-deep").model?.id, "deepseek-v4-pro")
  assert.equal(agentHealReason(), null)
  assert.equal(requests.length, 0, "neither demotion nor healing probes")
})

test("自愈③：节流 —— 一个间隔内只自愈一次", async () => {
  reset()
  const { kit } = await missingWound()
  await kit.say("prompt", PROMPT("s1")); await flush()
  await kit.say("prompt", PROMPT("s1")); await flush()
  assert.equal(healLines().length, 1)
  await kit.say("prompt", PROMPT("s1")); await flush()
  assert.equal(healLines().length, 1)
  process.env.ROUTER_KIT_T_AGENT_HEAL_MS = "10"
  await sleep(20)
  await kit.say("prompt", PROMPT("s1")); await flush()
  assert.equal(healLines().length, 2)
  assert.equal(requests.length, 0)
})

test("自愈④：ROUTER_KIT_T_AGENT_HEAL_MS=0 关闭自愈", async () => {
  reset()
  process.env.ROUTER_KIT_T_AGENT_HEAL_MS = "0"
  const { kit, registry } = await missingWound()
  for (let turn = 0; turn < 4; turn += 1) {
    await kit.say("prompt", PROMPT(`s${turn}`)); await flush()
  }
  assert.equal(healLines().length, 0)
  assert.equal(registry.docs.get("rt-deep").model, undefined)
  assert.equal(isWounded(), true)
})

test("自愈⑤：主动选择跟随主对话不留下伤口", async () => {
  reset()
  useProviderConfig(MODELS)
  useRoles({ "rt-deep": "" })
  const registry = fakeRegistry(["rt-deep"])
  const kit = await boot({ agent: registry, models: MODELS })
  await kit.say("prompt", PROMPT("s1")); await flush()
  await kit.say("prompt", PROMPT("s1")); await flush()
  assert.equal(registry.docs.get("rt-deep").model, undefined)
  assert.equal(agentHealReason(), null)
  assert.equal(healLines().length, 0)
})
/* ---------------------------------------------------------------------------------------------
 * 7. 角色表在运行期被改：设置页的 updateModelMap 写回 models.v1 后立刻重绑一次。
 *
 * 这一组原先测的是 models.json 的文件监听（变更 / 删除 / 重现 -> 下一次 prompt 重绑）。文件链路
 * 整条删掉之后真实替代只有一条：RPC 的 updateModelMap 写完 storage 后同步调
 * bindAgentModels(ctx, "rpc")。这里按它重写，覆盖的语义是「不用重启就生效 + 只重绑一次」。
 * ------------------------------------------------------------------------------------------- */
test("角色表①：updateModelMap 写入后立刻重绑一次，之后连续 prompt 不再重绑", async () => {
  reset()
  useProviderConfig(MODELS)
  useRoles({ "rt-deep": "example/deepseek-v4-pro" })
  const registry = fakeRegistry(["rt-deep"])
  const kit = await boot({ agent: registry, models: MODELS })
  await kit.say("prompt", PROMPT("s1")) // the ctx's one-shot first-prompt bind
  await flush()
  const afterFirstPrompt = registry.transformCalls
  assert.equal(registry.docs.get("rt-deep").model?.id, "deepseek-v4-pro")

  const handlers = kit.rpc()
  assert.ok(handlers?.updateModelMap, "setup 注册了设置页的 RPC 面")
  const saved = await handlers.updateModelMap({ roles: { "rt-deep": { primary: "example/deepseek-v4-flash", fallback: "" } } })
  await flush()

  assert.deepEqual(saved.roles["rt-deep"], { primary: "example/deepseek-v4-flash", fallback: "" }, "new mapping is stored")
  assert.equal(registry.transformCalls, afterFirstPrompt + 1, "exactly one extra registry write")
  assert.equal(registry.docs.get("rt-deep").model?.id, "deepseek-v4-flash", "the new mapping is applied without a restart")

  await kit.say("prompt", PROMPT("s1"))
  await kit.say("prompt", PROMPT("s1"))
  await flush()
  assert.equal(registry.transformCalls, afterFirstPrompt + 1, "later prompts pay no extra registry write")
  assert.equal(registry.docs.get("rt-deep").model?.id, "deepseek-v4-flash", "and the mapping stays")
  assert.equal(agentHealReason(), null, "a readable mapping leaves no wound")
})
