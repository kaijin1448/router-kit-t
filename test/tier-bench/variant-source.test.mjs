/**
 * variant-source.test.mjs — variant declaration source priority + clampTier projection + hard floor.
 *
 *   node variant-source.test.mjs          (exit 0 = all pass)
 *
 * Pure unit test: no network, no gateway, no restart. The on-disk OpenCode config and the
 * per-machine override are faked into a Temp dir via ROUTER_KIT_OPENCODE_DIR / ROUTER_KIT_T_VARIANTS_FILE
 * (the plugin resolves those paths at call time, see plugin L123-144). The runtime catalog is
 * seeded through the real `experimental.model.resolve` hook (the only path that populates
 * `variantTable`), with a fake ctx whose `model.list()` reports the stale five-rung catalog.
 *
 * Covers:
 *   - clampTier projection regression (pure)
 *   - source priority: event > variants.json override > on-disk opencode.jsonc > runtime catalog
 *   - hard floor in apply(): upstream `medium` + disk `["low","high","max"]` -> writes `high`
 *   - reverse not broken: a five-rung model is left untouched
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { clampTier, declaredFor } from "../../plugin/router-kit-t.js"
import plugin from "../../plugin/router-kit-t.js"

const THREE = ["low", "high", "max"]
const FIVE = ["low", "medium", "high", "xhigh", "max"]

/* ------------------------------------------------------------------ fake files ------------ */
const TMP = process.env.ROUTER_KIT_T_TEST_TMP || join(tmpdir(), "router-kit-t", "v2-variant-source")
const ocDir = join(TMP, "oc")
const varFile = join(TMP, "variants.json")
const cfgFile = join(TMP, "judge.json")
const stateFile = join(TMP, "state.json")
const logFile = join(TMP, "log.json")

mkdirSync(ocDir, { recursive: true })

// glm-5.3 narrowed to three rungs on disk (the live-box reality); qwen3.8-flash keeps five.
writeFileSync(
  join(ocDir, "opencode.jsonc"),
  JSON.stringify({
    provider: {
      "example-provider": {
        models: {
          "glm-5.3": { variants: { low: {}, high: {}, max: {} } },
          "qwen3.8-flash": { variants: { low: {}, medium: {}, high: {}, xhigh: {}, max: {} } },
        },
      },
    },
  }),
  "utf8",
)
writeFileSync(cfgFile, "{}", "utf8")

process.env.ROUTER_KIT_OPENCODE_DIR = ocDir
process.env.ROUTER_KIT_T_VARIANTS_FILE = varFile
process.env.ROUTER_KIT_T_CONFIG = cfgFile
process.env.ROUTER_KIT_T_STATE_FILE = stateFile
process.env.ROUTER_KIT_T_LOG_FILE = logFile
process.env.ROUTER_KIT_T_AGENT_MODELS = "0"
delete process.env.ROUTER_KIT_T_PROBE
rmSync(varFile, { force: true })

/* ------------------------------------------------------------------ harness ---------------- */
let pass = 0
let fail = 0
const ok = (cond, name) => {
  if (cond) { pass++; console.log(`  ok   ${name}`) }
  else { fail++; console.log(`  FAIL ${name}`) }
}
const eq = (got, want, name) => {
  const g = JSON.stringify(got)
  const w = JSON.stringify(want)
  ok(g === w, `${name}  (got ${g}, want ${w})`)
}

/* ------------------------------------------------------------------ 1. clampTier regression */
console.log("clampTier projection regression")
eq(clampTier("medium", THREE), "high", 'medium vs ["low","high","max"] -> high')
eq(clampTier("xhigh", THREE), "max", 'xhigh vs ["low","high","max"] -> max')
eq(clampTier("max", THREE), "max", 'max vs ["low","high","max"] -> max')
eq(clampTier("low", THREE), "low", 'low vs ["low","high","max"] -> low')
eq(clampTier("high", FIVE), "high", "high vs five-rung -> high (five-rung model untouched)")
eq(clampTier("off-ladder-zzz", THREE), "low", "off-ladder -> declared[0] (existing behavior)")
ok(clampTier("high", []) === undefined, "empty declared -> undefined (existing behavior)")
ok(clampTier("high", null) === undefined, "null declared -> undefined (existing behavior)")

/* ------------------------------------------------------------------ 2. source priority ----- */
console.log("source priority: event > override > disk > catalog")

// 2a. event wins over disk (disk says three, event says five)
eq(
  declaredFor("example-provider", "glm-5.3", { variants: FIVE }),
  FIVE,
  "event.variants beats on-disk three-rung",
)

// 2b. override beats disk
writeFileSync(varFile, JSON.stringify({ "example-provider/glm-5.3": ["low", "max"] }), "utf8")
eq(
  declaredFor("example-provider", "glm-5.3", {}),
  ["low", "max"],
  "variants.json override beats on-disk three-rung",
)

// 2c. disk consulted when neither event nor override names it
rmSync(varFile, { force: true })
eq(
  declaredFor("example-provider", "glm-5.3", {}),
  THREE,
  "on-disk three-rung when event/override empty",
)

/* ------------------------------------------------------------------ 2b. event.variants shapes */
console.log("event.model.variants object/Map/name-id shapes")
eq(
  declaredFor("example-provider", "glm-5.3", { variants: { low: {}, xhigh: {} } }),
  ["low", "xhigh"],
  "rung-keyed object -> keys",
)
eq(
  declaredFor("example-provider", "glm-5.3", { variants: new Map([["medium", {}], ["max", {}]]) }),
  ["medium", "max"],
  "Map keys -> names",
)
eq(
  declaredFor("example-provider", "glm-5.3", { variants: [{ name: "high" }, { id: "low" }, "medium"] }),
  ["high", "low", "medium"],
  "mixed {name}/{id}/string items",
)
eq(
  declaredFor("example-provider", "glm-5.3", { variants: ["low", " low ", "low"] }),
  ["low"],
  "trim + dedup",
)

/* ------------------------------------------------------------------ 3. catalog vs disk ----- */
console.log("catalog (stale, five) vs disk (three): disk must win")
const hooks = {}
const fakeCtx = {
  rpc: { register: async () => ({ events: { emit() {} }, dispose() {} }) },
  storage: { get: async () => null },
  session: { hook: (name, fn) => { hooks[name] = fn; return undefined } },
  model: { list: async () => [{ providerID: "example-provider", modelID: "glm-5.3", variants: FIVE }] },
  agent: {},
}
await plugin.setup(fakeCtx)
// No-text resolve short-circuits after ensureCatalog() seeds the stale five-rung catalog; no judge call.
await hooks["experimental.model.resolve"]({
  kind: "primary",
  sessionID: "seed",
  model: { providerID: "example-provider", id: "glm-5.3", variant: "" },
})
eq(
  declaredFor("example-provider", "glm-5.3", {}),
  THREE,
  "catalog says five + disk says three -> disk (three) wins",
)

/* ------------------------------------------------------------------ 4. hard floor in apply() */
console.log("hard floor: upstream medium + disk three-rung -> writes high")
process.env.ROUTER_KIT_T_PROBE = "medium"

// 4a. normal path: empty event -> declared = disk(three) -> clampTier(medium) = high
await hooks["prompt"]({ sessionID: "s2", prompt: { text: "hello" } })
const evA = { kind: "primary", sessionID: "s2", model: { providerID: "example-provider", id: "glm-5.3", variant: "" } }
await hooks["experimental.model.resolve"](evA)
eq(evA.model.variant, "high", "empty event + medium probe -> event.model.variant = high")

// 4b. defensive path: event carries stale five-rung -> floor re-clamps against disk -> high
await hooks["prompt"]({ sessionID: "s3", prompt: { text: "refactor this" } })
const evB = { kind: "primary", sessionID: "s3", model: { providerID: "example-provider", id: "glm-5.3", variant: "", variants: FIVE } }
await hooks["experimental.model.resolve"](evB)
eq(evB.model.variant, "high", "event says five + medium probe -> floor writes high (not medium)")

delete process.env.ROUTER_KIT_T_PROBE

/* ------------------------------------------------------------------ 5. reverse not broken --- */
console.log("reverse: five-rung model untouched")
eq(
  declaredFor("example-provider", "qwen3.8-flash", {}),
  FIVE,
  "qwen3.8-flash resolves its five rungs from disk",
)
eq(clampTier("medium", FIVE), "medium", "qwen3.8-flash medium stays medium (not projected)")
eq(clampTier("xhigh", FIVE), "xhigh", "qwen3.8-flash xhigh stays xhigh (not projected)")

/* ------------------------------------------------------------------ report ------------------ */
console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
