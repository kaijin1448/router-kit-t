/**
 * 自定义数据目录解析的离线回归（plugin/router-kit-t.js:readUiDataDir/parseUiDataDir/resolveDataDir）。
 *
 * 配置链路已整体搬到插件 storage（settings.v1 / models.v1），判官配置与角色表的文件（judge.json /
 * models.json）都不存在了；`resolveDataDir()` 只剩一个真实用途：**variants.json 的落点**。
 *
 * 优先级：ROUTER_KIT_T_VARIANTS_FILE > ui.json:data_dir > 插件自带 plugin/data。
 *
 * resolveDataDir() 是闭包内私有函数，readUiDataDir() 也不导出，所以这里不碰导出面：每个用例在
 * 独立子进程里动态 import 插件，然后只通过**真实行为**观察落点——
 *
 *   variant 覆盖  variantsOverridePath() -> declaredFor() 返回的表
 *
 * 子进程里 fetch 被替换成「记录并抛错」，ROUTER_KIT_T_AGENT_PROBE=0 关掉探活，USERPROFILE /
 * LOCALAPPDATA / TMP 全部指向用例自建的临时目录，跑完删除。
 */
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const SELF = fileURLToPath(import.meta.url)
const PLUGIN_URL = new URL("../plugin/router-kit-t.js", import.meta.url).href

/* ---------------------------------------------------------------------------------------------
 * 子进程模式：按父进程布置好的 env 做一次观测，把结果 JSON 写到 stdout
 * ------------------------------------------------------------------------------------------- */
async function childRun() {
  const fetchCalls = []
  globalThis.fetch = async (url) => {
    fetchCalls.push(String(url))
    throw new Error("network is disabled in this test")
  }
  const mod = await import(PLUGIN_URL)

  // 真实行为：variant 覆盖表的落点由 resolveDataDir() 决定（override env 优先）。
  return {
    variants: mod.declaredFor("example", "deepseek-v4-pro"),
    fetchCalls: fetchCalls.length,
  }
}

if (process.env.RKT_DATADIR_CHILD === "1") {
  const result = await childRun()
  // writeFileSync(1, ...) 保证子进程退出前整段 JSON 已进管道
  writeFileSync(1, JSON.stringify(result))
  process.exit(0)
}

/* ---------------------------------------------------------------------------------------------
 * 父进程：临时夹具 + 断言
 * ------------------------------------------------------------------------------------------- */
const base = mkdtempSync(join(tmpdir(), "rkt-datadir-"))
let checks = 0
const failures = []

function check(label, fn) {
  checks += 1
  try {
    fn()
    console.log(`ok - ${label}`)
  } catch (error) {
    failures.push(`${label} -- ${error.message}`)
    console.log(`not ok - ${label}`)
  }
}

function makeDirs(name) {
  const root = join(base, name)
  const dirs = {
    root,
    home: join(root, "home"),
    local: join(root, "local"),
    tmp: join(root, "tmp"),
    custom: join(root, "custom-data"),
    opencode: join(root, "opencode-empty"),
  }
  for (const dir of [dirs.home, dirs.local, dirs.tmp, dirs.custom, dirs.opencode]) {
    mkdirSync(dir, { recursive: true })
  }
  return dirs
}

/** ui.json 放在 <LOCALAPPDATA>/router-kit-t/ui.json，内容原样写入（便于造坏 JSON）。 */
function writeUiJsonLocal(dirs, text) {
  const dir = join(dirs.local, "router-kit-t")
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "ui.json"), text)
}

function writeUiJsonHomeFallback(dirs, text) {
  const dir = join(dirs.home, "AppData", "Local", "router-kit-t")
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "ui.json"), text)
}

function seedCustomDataDir(dirs, { variants }) {
  if (variants !== undefined) writeFileSync(join(dirs.custom, "variants.json"), JSON.stringify(variants))
}

function childEnv(dirs, extra = {}) {
  const env = { ...process.env }
  // 单文件 env 必须显式清掉，否则宿主的设置会盖掉 ui.json，测的就不是解析逻辑了
  for (const key of ["ROUTER_KIT_T_VARIANTS_FILE", "ROUTER_KIT_T_AGENT_MODELS", "ROUTER_KIT_T_BUDGET_GATE"]) {
    delete env[key]
  }
  Object.assign(env, {
    RKT_DATADIR_CHILD: "1",
    USERPROFILE: dirs.home,
    HOME: dirs.home,
    LOCALAPPDATA: dirs.local,
    TMP: dirs.tmp,
    TEMP: dirs.tmp,
    TMPDIR: dirs.tmp,
    ROUTER_KIT_T_STATE_FILE: join(dirs.tmp, "state.json"),
    ROUTER_KIT_T_LOG_FILE: join(dirs.tmp, "decision.log"),
    ROUTER_KIT_T_PROBE_FILE: join(dirs.tmp, "probe"),
    ROUTER_KIT_T_DISPATCH_LOG: join(dirs.tmp, "dispatch.log"),
    ROUTER_KIT_OPENCODE_DIR: dirs.opencode,
    ROUTER_KIT_T_LOG: "1",
    ROUTER_KIT_T_AGENT_PROBE: "0",
    ...extra,
  })
  for (const [key, value] of Object.entries(env)) if (value === undefined) delete env[key]
  return env
}

function runChild(dirs, extra) {
  const res = spawnSync(process.execPath, [SELF], { env: childEnv(dirs, extra), encoding: "utf8", timeout: 60_000 })
  if (res.status !== 0) throw new Error(`child exited ${res.status}: ${res.stderr || res.stdout}`)
  return JSON.parse(res.stdout)
}

/** 旧默认目录（%USERPROFILE%\.router-kit-t）：现在只是迁移来源，解析绝不该再往这里写。 */
const HOME_DEFAULT = (dirs) => join(dirs.home, ".router-kit-t")

/* ---- 1. 默认：ui.json 缺失 -> 插件自带 plugin/data（那里没有 variants.json） ----------------- */
{
  const dirs = makeDirs("default-ui-missing")
  const out = runChild(dirs)
  check("default: 无覆盖 -> null", () => assert.equal(out.variants, null))
  check("default: 全程不触网", () => assert.equal(out.fetchCalls, 0))
  check("default: 未在 USERPROFILE 下创建默认数据目录", () => assert.equal(existsSync(HOME_DEFAULT(dirs)), false))
}

/* ---- 2. 有效自定义绝对 data_dir：variants 跟随 ---------------------------------------------- */
{
  const dirs = makeDirs("valid-absolute")
  writeUiJsonLocal(dirs, JSON.stringify({ data_dir: dirs.custom }))
  seedCustomDataDir(dirs, { variants: { "example/deepseek-v4-pro": ["high", "max"] } })
  const before = readdirSync(dirs.custom).sort()
  const out = runChild(dirs)
  check("valid: variants 从自定义目录读出", () => assert.deepEqual(out.variants, ["high", "max"]))
  check("valid: 不触网", () => assert.equal(out.fetchCalls, 0))
  check("valid: 插件只读，不在数据目录写任何文件", () => assert.deepEqual(readdirSync(dirs.custom).sort(), before))
  check("valid: 默认目录未被创建或写入", () => assert.equal(existsSync(HOME_DEFAULT(dirs)), false))
}

/* ---- 3. 单文件 env：覆盖 ui.json 的 data_dir ------------------------------------------------ */
{
  const dirs = makeDirs("single-env-override")
  writeUiJsonLocal(dirs, JSON.stringify({ data_dir: dirs.custom }))
  seedCustomDataDir(dirs, { variants: { "example/deepseek-v4-pro": ["high", "max"] } })
  const external = join(dirs.root, "external")
  mkdirSync(external, { recursive: true })
  const externalVariants = join(external, "variants.json")
  writeFileSync(externalVariants, JSON.stringify({ "example/deepseek-v4-pro": ["low"] }))
  const out = runChild(dirs, { ROUTER_KIT_T_VARIANTS_FILE: externalVariants })
  check("single-env: 设置的 variants 文件生效（压过 ui.json 目录）", () => assert.deepEqual(out.variants, ["low"]))
  check("single-env: 不触网", () => assert.equal(out.fetchCalls, 0))
}

/* ---- 4. 坏 JSON：安全回退插件自带目录 ------------------------------------------------------- */
{
  const dirs = makeDirs("bad-json")
  writeUiJsonLocal(dirs, '{"data_dir": "C:\\\\cut-off')
  const out = runChild(dirs)
  check("bad-json: variants 回退为无覆盖", () => assert.equal(out.variants, null))
  check("bad-json: 不抛错、不触网", () => assert.equal(out.fetchCalls, 0))
}

/* ---- 5. 非绝对 data_dir：安全回退插件自带目录 ----------------------------------------------- */
{
  const dirs = makeDirs("relative-data-dir")
  writeUiJsonLocal(dirs, JSON.stringify({ data_dir: "relative/custom-data" }))
  seedCustomDataDir(dirs, { variants: { "example/deepseek-v4-pro": ["high"] } })
  const out = runChild(dirs)
  check("relative: variants 回退为无覆盖（相对路径不采用）", () => assert.equal(out.variants, null))
}

/* ---- 6. LOCALAPPDATA 缺失：回落 <USERPROFILE>/AppData/Local --------------------------------- */
{
  const dirs = makeDirs("no-localappdata")
  writeUiJsonHomeFallback(dirs, JSON.stringify({ data_dir: dirs.custom }))
  seedCustomDataDir(dirs, { variants: { "example/deepseek-v4-pro": ["high"] } })
  const out = runChild(dirs, { LOCALAPPDATA: undefined })
  check("no-localappdata: variants 仍从 ui.json 的自定义目录读", () => assert.deepEqual(out.variants, ["high"]))
}

/* ---- 7. ui.json 里的 data_dir 指向不存在的目录：读不到覆盖文件 -> null ----------------------- */
{
  const dirs = makeDirs("missing-data-dir")
  writeUiJsonLocal(dirs, JSON.stringify({ data_dir: join(dirs.root, "not-created") }))
  const out = runChild(dirs)
  check("missing-dir: 覆盖文件不存在 -> null，不抛错", () => assert.equal(out.variants, null))
  check("missing-dir: 不触网", () => assert.equal(out.fetchCalls, 0))
}

rmSync(base, { recursive: true, force: true })

if (failures.length > 0) {
  console.error(`\n${failures.length}/${checks} 项失败：`)
  for (const failure of failures) console.error(`  - ${failure}`)
  process.exit(1)
}
console.log(`\n全部通过：${checks}/${checks} 项（临时目录已清理）`)
