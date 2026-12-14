/**
 * provider-record-shape -- runtime proof for the provider catalog record shapes.
 *
 * `ensureCatalog` and `availableModelRefs` both read the provider id as
 *   record.id ?? record.provider.id ?? record.info.id
 * and read each record's models as either a Map or a plain object. This file proves BOTH shapes
 * yield a providerID through the public surface (the functions are not exported):
 *
 *   - ensureCatalog      -> exercised through the resolve hook (declaredFor falls back to the catalog)
 *   - availableModelRefs -> exercised through the exported bindAgentModels, after setup has seeded the
 *                           role map from ctx.storage (models.v1); the catalog is the only inventory
 *
 * This is DEFENSIVE compatibility: the exact runtime shape of OpenCode 2.4.1's provider list has
 * not been observed on a live host, only sourced from issue #9270 + docs. The two fixtures here are
 * the shapes the code claims to accept; the live shape is still unproven.
 */
import test, { after } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const scratch = mkdtempSync(join(tmpdir(), "provider-shape-test-"))
process.env.ROUTER_KIT_T_STATE_FILE = join(scratch, "state.json")
process.env.ROUTER_KIT_T_LOG_FILE = join(scratch, "log.jsonl")
process.env.ROUTER_KIT_T_PROBE_FILE = join(scratch, "probe")
process.env.ROUTER_KIT_OPENCODE_DIR = join(scratch, "no-opencode-config")
process.env.ROUTER_KIT_T_VARIANTS_FILE = join(scratch, "no-variants-override.json")
process.env.ROUTER_KIT_T_LOG = "1"
process.env.TEST_JUDGE_KEY = "test-key"
delete process.env.ROUTER_KIT_T_PROBE
delete process.env.ROUTER_KIT_T_HOLD_MS
delete process.env.ROUTER_KIT_T_AGENT_MODELS

/* 配置只有一处真相源：插件 storage。判官的 keyEnv / baseUrl 从这里读，所以判官真能发出请求；
 * 角色表同理（models.v1），setup 会把它播种进内存，bindAgentModels 才看得到要绑的角色。 */
const DEFAULT_SETTINGS = Object.freeze({ baseUrl: "http://judge.local/v1", keyEnv: "TEST_JUDGE_KEY", timeoutMs: 50 })

function storageMock({ settings = DEFAULT_SETTINGS, roles = null } = {}) {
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
const { bindAgentModels, __resetConfigForTest } = await import("../plugin/router-kit-t.js")

after(() => {
  rmSync(scratch, { recursive: true, force: true })
})

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

globalThis.fetch = async () => ({
  ok: true,
  status: 200,
  json: async () => ({ choices: [{ message: { content: JSON.stringify({ tier: "high", type: "edit" }) } }] }),
})

function fakeRegistry(ids) {
  const docs = new Map(ids.map((id) => [id, { id, name: id, model: undefined }]))
  const registry = {
    docs,
    updates: [],
    transformCalls: 0,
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

function makeRpcMock() {
  const registrations = []
  return Object.assign(() => ({ ping: async () => ({ ok: true }) }), {
    registrations,
    register: async (definition, handlers) => {
      registrations.push({ definition, handlers })
      return { dispose: () => {}, events: { emit: () => {} } }
    },
  })
}

/** The two record shapes under test, in one provider list. */
const providerList = () => [
  { id: "p1", settings: { baseURL: "http://judge.local/v1" }, models: new Map([["m1", { variants: ["low", "high"] }]]) },
  {
    provider: { id: "p2" },
    settings: { baseURL: "http://judge.local/v1" },
    models: { m2: { variants: ["low", "medium", "high"] } },
  },
]

const MODEL = (providerID, id) => ({ providerID, id, variant: "default" })
const TASK = "把上次那批测试数据的结论按照原来的段落顺序重新梳理一遍，不要改动任何数字，也不要加入新的推测内容"

/* ---------------------------------------------------------------------------------------------
 * ensureCatalog -- both record shapes feed the variant catalog (resolve hook -> declaredFor)
 *
 * The catalog snapshot is module-level and frozen on the first ensureCatalog call, so both shapes
 * are injected into ONE provider list and two models are resolved against it.
 * ------------------------------------------------------------------------------------------- */
test("ensureCatalog：顶层 record.id + Map 与旧式 record.provider.id + 对象 都取到 providerID", async () => {
  __resetConfigForTest()
  const hooks = new Map()
  const ctx = {
    session: { hook: async (name, fn) => void hooks.set(name, fn) },
    model: { list: async () => [] },
    // 判官跟随会话模型，baseURL 从宿主 provider 记录里取（ProviderInfo.settings.baseURL）；
    // 记录形状本身才是本文件要证的东西（id / models 两种写法），baseURL 只是让判官真能发出请求。
    provider: { list: async () => providerList() },
    tool: { hook: async (name, fn) => void hooks.set(name, fn) },
    rpc: makeRpcMock(),
    storage: storageMock(),
  }
  await plugin.setup(ctx)
  await flush()

  const ev1 = { kind: "primary", sessionID: "s1", model: MODEL("p1", "m1") }
  await hooks.get("prompt")({ sessionID: "s1", prompt: { text: TASK } })
  await hooks.get("experimental.model.resolve")(ev1)
  assert.equal(ev1.model.variant, "high", "catalog record.id supplies the declared rungs")

  const ev2 = { kind: "primary", sessionID: "s2", model: MODEL("p2", "m2") }
  await hooks.get("prompt")({ sessionID: "s2", prompt: { text: TASK } })
  await hooks.get("experimental.model.resolve")(ev2)
  assert.equal(ev2.model.variant, "high", "catalog record.provider.id supplies the declared rungs")
})

/* ---------------------------------------------------------------------------------------------
 * availableModelRefs -- both record shapes let a wanted role bind its model
 *
 * bindAgentModels reads the role map from the plugin's memory (seeded by setup out of models.v1),
 * so each case runs a real setup with the wanted role in storage first; the catalog is then the
 * only source of the role's model, which is what these cases are about.
 * ------------------------------------------------------------------------------------------- */
test("availableModelRefs：顶层 record.id + Map models -> 角色可绑定", async () => {
  __resetConfigForTest()
  const store = storageMock({ roles: { router: "p1/m1" } })
  await plugin.setup({
    session: { hook: async () => {} },
    model: { list: async () => [] },
    provider: { list: async () => providerList() },
    tool: { hook: async () => {} },
    rpc: makeRpcMock(),
    storage: store,
  })
  await flush()

  const registry = fakeRegistry(["router"])
  await bindAgentModels(
    {
      model: { list: async () => [] },
      provider: { list: async () => [{ id: "p1", models: new Map([["m1", {}]]) }] },
      agent: registry,
    },
    "test",
  )

  assert.deepEqual(registry.docs.get("router").model, { providerID: "p1", id: "m1" }, "record.id resolves the ref")
  assert.equal(registry.transformCalls, 1, "exactly one registry write")
})

test("availableModelRefs：旧式 record.provider.id + 对象 models -> 角色可绑定", async () => {
  __resetConfigForTest()
  const store = storageMock({ roles: { router: "p2/m2" } })
  await plugin.setup({
    session: { hook: async () => {} },
    model: { list: async () => [] },
    provider: { list: async () => providerList() },
    tool: { hook: async () => {} },
    rpc: makeRpcMock(),
    storage: store,
  })
  await flush()

  const registry = fakeRegistry(["router"])
  await bindAgentModels(
    {
      model: { list: async () => [] },
      provider: { list: async () => [{ provider: { id: "p2" }, models: { m2: {} } }] },
      agent: registry,
    },
    "test",
  )

  assert.deepEqual(registry.docs.get("router").model, { providerID: "p2", id: "m2" }, "record.provider.id resolves the ref")
  assert.equal(registry.transformCalls, 1, "exactly one registry write")
})
