/**
 * router-kit-t -- difficulty routing for OpenCode 2.x, self-contained.
 * p2a2 reload trigger 2026-12-11T22:00:01+08:00
 *
 * Differences from router-kit 1.5.1 it was derived from: no local Python service (the judge is a
 * plain OpenAI-compatible /chat/completions call), no tool. Four things: judge a turn, rewrite the
 * request's model variant, bind one model per agent role from a small map, and fall back safely
 * when anything fails. The role map never guesses -- a role is either bound to a model the runtime
 * actually lists, or left exactly as it is.
 *
 * 判官配置与角色表都存在插件 storage（`settings.v1` / `models.v1`），在 OpenCode 设置 → Router 里改。
 * 进程内没有第二个配置源。
 *
 * Which rungs a model declares is not configured here but discovered per request; see
 * `declaredFor` for the order (event -> variants.json -> the OpenCode config -> runtime catalogs).
 *
 * WHAT IT WRITES: `event.model = { ...model, variant: tier }` on `experimental.model.resolve`.
 * Nothing else in the request is touched. `event.options.reasoningEffort` is deliberately NOT
 * written -- an unknown key there failed the request outright in 1.5.x measurements.
 *
 * Tier sources, in the order the resolve hook evaluates them (first hit wins):
 *
 *   pinned   the picker already names a non-default variant -> hands off, judge not called
 *   inherit  no task text -> keep the tier this conversation last ran at
 *   probe    ROUTER_KIT_T_PROBE / %TEMP%\router-kit-t.probe -> force that tier
 *   inherit  <= 40 chars with no new-work signal -> keep the previous tier (no judge call)
 *   judge    call the gateway and use the tier verdict directly; the `type` field is still
 *            parsed and logged but no longer lifts the verdict (ROUTER_KIT_T_TYPE_LEG=1 restores
 *            the old combination)
 *   fallback judge unreachable / unparsable -> previous applied tier, else `medium`
 *
 * Why the type leg no longer lifts the tier: the max(tier, TYPE_TO_TIER[type]) combination was
 * removed after the 2026-11-28 full-corpus audit (data\tier-bench\TYPE-LEG-ANALYSIS.md). On the
 * 186 scored samples the type leg fired 31 times and 22 of those turned a correct tier into a
 * wrong one -- exact 77.4% with the leg off vs 67.7% with it on, and ±1 97.8% vs 95.2%. The
 * premise that justified the leg (decision 20261126-06: "the tier leg alone never returns a high
 * rung, so the type leg must supply one") is falsified by the new domain-neutral rubric: the tier
 * leg alone already returns xhigh 3/3 and max 4/4 correct. The `type` field stays in the schema,
 * the output and the logs so the leg remains observable, but it no longer participates in the
 * combined tier. The old combination is one env var away (ROUTER_KIT_T_TYPE_LEG=1): the evidence
 * is 186 scored samples with only 6 in the xhigh band, so the live distribution may differ and
 * the switch keeps the old behaviour reachable without a redeploy.
 */

const VERSION = "3.6.4"

/**
 * Env:
 *   ROUTER_KIT_T_LOG=0            disable decision log %TEMP%\router-kit-t.log
 *                                  (on by default; also off for false / off)
 *   ROUTER_KIT_T_JUDGE_LOG=0      stop the judge log %TEMP%\router-kit-t\judge-YYYYMMDD.log.
 *                                  Written by default and independent of ROUTER_KIT_T_LOG --
 *                                  /judge reads that file, so a default-off log left it empty
 *   ROUTER_KIT_T_PROBE=<tier>     force one tier. The ENV VAR WINS: probeValue() reads it first
 *   ROUTER_KIT_T_PROBE_FILE=<p>   probe file, default %TEMP%\router-kit-t.probe -- consulted
 *                                  only when the env var is unset/blank. (2026-11-28: this line
 *                                  used to say the file "wins if set", which is the opposite of
 *                                  L1289-1295; a live test was almost misread because of it.)
 *   ROUTER_KIT_T_HOLD_MS=<ms>     anti-drop window, default 600000 (0 disables)
 *   ROUTER_KIT_T_CATALOG_TIMEOUT_MS=<ms>
 *                                  cap on the first model/provider catalog listing, default 1500;
 *                                  on timeout the request routes on the on-disk declarations
 *   ROUTER_KIT_T_STATE_FILE=<p>   session state, default %TEMP%\router-kit-t.state.json
 *                                  (exactly this file may be written by the router; its directory
 *                                  may NOT -- see the gate)
 *   ROUTER_KIT_T_GATE=0           disable the router permission gate entirely (default: on);
 *                                 `router_preflight` then answers {ok:true, gate:"off"} instead of
 *                                 becoming a stricter second door
 *   ROUTER_KIT_T_PREFLIGHT=0      do not register `router_preflight` (default: registered). The
 *                                 hard gate in execute.before is unaffected -- this only hides the
 *                                 advisory tool, it can never loosen the gate
   ROUTER_KIT_T_ORCH_GATE=0      disable the .router/todo.md orchestration-table check that
 *                                  precedes every `subagent` dispatch (default: on)
 *   ROUTER_KIT_T_MAX_PARALLEL=<n> in-flight `subagent` dispatches one router session may have at
 *                                  once, default 4 (in-flight is still counted); `<n>` sets an
 *                                  explicit cap, 0 = no cap. 设置页的「并行判定数」优先于它
 *   ROUTER_KIT_T_LEDGER_GUARD=0    disable the destructive-ledger-write guard (default: on). The
 *                                  guard refuses clearing an existing ledger file, shrinking it
 *                                  below 20%, `edit` deleting >=80% of it, and `patch`
 *                                  `*** Delete File:` under .router/**
 *   ROUTER_KIT_T_STALE_MS=<ms>    age at which an unreleased in-flight dispatch gets one warning,
 *                                  default 900000 (15 minutes); it never interrupts anything
 *   ROUTER_KIT_T_LOG_FILE=<p>     decision log, default %TEMP%\router-kit-t.log
 *   ROUTER_KIT_OPENCODE_DIR=<dir>  where opencode.jsonc/json lives, default %USERPROFILE%\.config\opencode
 *   ROUTER_KIT_T_CTXDUMP=1        one-shot probe: on the first router tool call write the host's real
 *                                  ctx shape (top-level keys, directory/location/worktree/project,
 *                                  event keys) to %TEMP%\router-kit-t.ctx.json, then stop (off when
 *                                  unset; values are one level deep, strings cut at 120 chars)
 *   ROUTER_KIT_T_CTXDUMP_FILE=<p> probe destination, default %TEMP%\router-kit-t.ctx.json
 *   ROUTER_KIT_T_VARIANTS_FILE=<p> variant override, default <data_dir>\variants.json, where
 *                                  data_dir is ui.json's absolute `data_dir` when set, else this
 *                                  plugin package's data folder
 *   ROUTER_KIT_T_AGENT_MODELS=0   skip agent model binding entirely
 *   ROUTER_KIT_T_AGENT_PROBE=1    enable diagnostic probes; only 1/true/on, default off.
 *                                  Results never influence binding.
 *   ROUTER_KIT_T_AGENT_PROBE_MS=<ms>
 *                                  single diagnostic probe timeout, default 2500
 *   ROUTER_KIT_AUTH_FILE=<p>       OpenCode auth store the judge key falls back to,
 *                                  default %USERPROFILE%\.local\share\opencode\auth.json
 *   ROUTER_KIT_T_ALLOW_CONFIG_KEY=0  disable the final fallback: do NOT read the judge key from
 *                                  opencode.jsonc/json. Left on (default) because on this machine
 *                                  the key is inlined in opencode.jsonc and no auth.json is ever
 *                                  written -- the routing stays dead without this fallback.
 *   ROUTER_KIT_T_TYPE_LEG=1       restore the old max(tier, TYPE_TO_TIER[type]) combination. Off
 *                                  by default because the full-corpus audit shows the type leg is
 *                                  net-negative on 186 scored samples (see header); kept reachable
 *                                  because that evidence is thin in the xhigh band (6 samples).
 *   ROUTER_KIT_T_ORCH_NUDGE=0     turn off the router-only `context` nudge (派活纪律那一行)
 *   ROUTER_KIT_T_DISPATCH_LOG=<p> dispatch trail, default %TEMP%\router-kit-t.dispatch.log
 *   ROUTER_KIT_T_DISPATCH_MAX=<bytes>
 *                                  size cap for the dispatch trail, default 262144 (256 KB); before an
 *                                  append that would cross it the file is renamed to <path>.1 (one old
 *                                  copy is kept) and a fresh file is started
 *   ROUTER_KIT_T_LOG_MAX=<bytes>  same cap for router-kit-t.log, default 1048576 (1 MB)
 *   ROUTER_KIT_T_JUDGE_MAX=<bytes> same cap for judge-YYYYMMDD.log, default 524288 (512 KB); the
 *                                  daily file name already bounds it, this is the backstop
 *   ROUTER_KIT_T_JUDGE_LOG_DIR=<p> directory for judge-YYYYMMDD.log, default %TEMP%\router-kit-t
 *   ROUTER_KIT_T_REASONING_EFFORT=0  do not send `reasoning_effort: "none"` in the judge body. On by
 *                                  default: some gateways only read that spelling and ignore
 *                                  `thinking`; a gateway that 400s on the unknown key makes the
 *                                  judge drop just that field and re-send once.
 *
 * AGENT MODELS -- ctx.storage 的 models.v1
 *
 *   { "roles": { "router": "example/deepseek-v4-pro",
 *                "rt-advisor": "example/deepseek-v4-pro",
 *                "rt-scout": "",
 *                "rt-builder": "",
 *                "rt-verifier": "" } }
 *
 * Each role has one primary ref (`<provider>/<model>`) or an explicit "" / "inherit" setting.
 * Only `router` and `rt-*` may be bound. Requested refs must be in the runtime inventory;
 * a declared ref can wait for the catalog to load. Unavailable refs are reported to the affected
 * session; a runtime failure does not change the binding or the host's non-network retry decision.
 *
 * WRITE SURFACE (the router permission gate). The router agent may write exactly two things: files
 * under `<session directory>/.router` (its ledger and trail) and the state file named by
 * ROUTER_KIT_T_STATE_FILE. The session directory comes from the host, first non-empty of
 * `ctx.directory`, `ctx.location.directory`, `ctx.worktree`, `ctx.location.worktree`,
 * `ctx.project.directory`, then a cache warmed by the prompt hook -- never `process.cwd()` -- one host
 * process serves many sessions. (The host bundle builds the plugin ctx as
 * `{app, location, options, ...}`, so `location` is accepted as well as the top-level fields.) When no
 * directory can be resolved the gate REFUSES edits instead of waving them through. Both are compared after `realpathLoose` -- a junction or `..` that merely
 * looks like `.router` is resolved first -- and the state file counts only by exact path: its
 * directory (production: %TEMP%) is not a surface. The earlier version whitelisted that whole
 * directory, which handed the router the entire temp tree.
 *
 * IN-FLIGHT DISPATCHES. One `subagent` call per `rt-*` worker is recorded for the router session
 * when it passes the gate, keyed by its **child session** once `execute.after` reports that id and
 * released when that child session goes idle (`experimental.idle`, ROUTER_KIT_T_IDLE_RELEASE=0 to
 * disable). That same idle edge also sends the parent one synthetic "this slice ended" notice
 * (ROUTER_KIT_T_IDLE_NOTIFY=0 to disable), because the host's `<background-result>` delivery to the
 * router is not reliable -- a cancelled push or a lost one leaves the parent waiting forever. The tool returns a handle at once, so `execute.after` is a completion signal only: an
 * unreleased record is aged out by the 60 s sweep at its dead line (min(budget + 5, upstream), upstream when there is no budget; 25 min only when upstreamMinutes=0 and no budget).
 * CONCURRENCY. `maxParallel` from settings (设置 → Router「并行判定数」; default 4 when neither it
 * nor ROUTER_KIT_T_MAX_PARALLEL is set; 0 = no cap) caps the in-flight `subagent` dispatches one
 * router session may have at once; ROUTER_KIT_T_MAX_PARALLEL=<n> is the fallback when the config
 * leaves the key out. It refuses the next dispatch while that many
 * are still running; the 60 s sweep also warns when one has been unreleased for
 * ROUTER_KIT_T_STALE_MS (default 15 min). Observation and a cap -- it never cancels anything.
 *
 * Everything below is wrapped: a broken judge, an unwritable state file or a malformed event must
 * leave the request exactly as it arrived. The plugin is never allowed to break a session.
 */
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync as fsRmSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { homedir, tmpdir } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { initConfigFromStorage, initRoleMapFromStorage, migrateRoleConfig, rolePrimary } from "./config-storage.js"
import { Plugin } from "@opencode/plugin"
import { RouterKitRpc } from "./rpc.js"
import { readSnapshot, snapshotEnabled, snapshotPaths, updateSnapshot } from "./orchestration-recovery.js"
import { getDiagnostics, recordDiagnostic } from "./diagnostics.js"
import { createSessionStatus } from './session-status.js'

const statusByContext = new WeakMap()
// 同一个服务的多个设置窗口按提交顺序读、合并和写入。一次失败不阻断后续保存。
let configWrites = Promise.resolve()
function commitConfig(fn) {
  const pending = configWrites.then(fn)
  configWrites = pending.catch(() => {})
  return pending
}

const TIERS = Object.freeze(["low", "medium", "high", "xhigh", "max"])
/** Ascending ladder, including provider rungs below `low` so a declared variant is never lost. */
const LADDER = Object.freeze(["none", "minimal", "low", "medium", "high", "xhigh", "max"])
/** Single-leg `type` is a heuristic. It no longer lifts the tier by default (see header and
 * combineTier); ROUTER_KIT_T_TYPE_LEG=1 re-enables the old max() combination. */
const TYPE_TO_TIER = Object.freeze({
  chat: "low",
  edit: "low",
  research: "medium",
  refactor: "high",
  design: "high",
  audit: "xhigh",
})
/** Variant values that mean "the user made no choice" -- only these let the plugin route. */
const UNPINNED = new Set(["", "default", "auto", "none"])
/** A message this short with no new-work signal continues the task in flight (see inheritTier). */
const INHERIT_MAX_CHARS = 40
const DEFAULT_TIMEOUT_MS = 8000
const DEFAULT_HOLD_MS = 10 * 60 * 1000
const STATE_MAX_ENTRIES = 200
const STATE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
const SESSIONS_MAX = 500
const STATE_MAX_TURN = 1_000_000
// 判官只需要"用户要做什么"，不需要全文。2000 是上游的真实上限：宿主侧拿到的原文已经被
// 截到 2000 字符，再往上给只是浪费 token，压到 1200 以下又会切掉判档需要的上下文。
// 保持头尾保留策略：提问通常落在末尾。
// ROUTER_KIT_T_JUDGE_MAX_CHARS 可覆盖（调试或长任务时调大）。
const JUDGE_MAX_CHARS = (() => {
  const raw = Number(String(process.env.ROUTER_KIT_T_JUDGE_MAX_CHARS ?? "").trim())
  return Number.isFinite(raw) && raw >= 200 ? Math.floor(raw) : 2000
})()
const JUDGE_HEAD_CHARS = Math.floor(JUDGE_MAX_CHARS * 0.67)
const JUDGE_TAIL_CHARS = JUDGE_MAX_CHARS - JUDGE_HEAD_CHARS
/** The catalog lists are awaited once on the resolve hot path; a hung runtime list must not hang
 * the first request. ROUTER_KIT_T_CATALOG_TIMEOUT_MS overrides; timeout just means "route on the
 * disk declarations" -- the hung promise is raced and never left to become an unhandled rejection. */
const CATALOG_TIMEOUT_MS_DEFAULT = 1500
/** Crash-residue sweep: `${statePath()}.<pid>.tmp` older than this is unlinked. */
const STATE_TMP_MAX_AGE_MS = 60 * 60 * 1000
/** The sweep itself is throttled to once per interval -- readdir of %TEMP% is not free. */
const RESIDUE_CLEANUP_INTERVAL_MS = 10 * 60 * 1000
/** A state-write lock older than this was left by a crashed holder and may be broken. */
const STATE_LOCK_STALE_MS = 30_000
/** Extensions that mark a file-shaped attachment as an image (case-insensitive). */
const IMAGE_EXTENSIONS = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "bmp",
  "svg",
  "avif",
  "heic",
  "heif",
  "tif",
  "tiff",
  "ico",
])

const JUDGE_SYSTEM_PROMPT = [
  "You rate the reasoning budget one request needs from an assistant. Judge by scope and uncertainty, not by the verb used and not by subject matter: code, math, science, writing, design and factual questions are rated on one ladder.",
  "",
  "Each rung states the same bar twice — a code side and a non-code side. Apply whichever side fits the request; they are the same rung, so work that meets the high bar on the non-code side is high even when no repository is involved.",
  "Rate the work the answer requires, not how familiar the topic looks. A problem you happen to recognize is still rated by the derivation it takes to get there; knowing the answer does not lower the rung.",
  "",
  "low: nothing has to be worked out — the answer is looked up, restated, or computed with every step forced. Code side: no repo knowledge needed — a definition, a fact, a greeting, or changing one literal value. Non-code side: one fact or one short restatement, a plain translation or copy-edit, or a short arithmetic, rate or percentage question over quantities already given, where each step is dictated and a single right answer exists. Several arithmetic steps are still low as long as no unknown has to be introduced or solved for and no intermediate result changes what you do next.",
  "medium: one bounded piece of work, clear spec, no design choice, where the method is named but must be set up and carried out. Code side: a single file with a clear spec and no design choice — routine edit, add a function, fix a known bug, or look something up in the codebase. Non-code side: a textbook exercise whose method is given and must be applied with care — solve this equation, complete the square, find the vertex, expand and collect — a word problem where an unknown has to be introduced and solved for, a rewrite to a stated brief, or a factual answer that needs two or three sources reconciled.",
  "high: two or more files, or one design decision with real alternatives — implement a feature end to end, decide how modules interact, or trace a bug across layers. This is a known pattern applied with judgment. Non-code side: the method is not named and choosing it is part of the work — deciding to count cases, to work backwards, to use a geometric identity, to bound and eliminate; a competition-style problem whose first move is not obvious; building the structure and argument of a long document; or a design that must satisfy several competing constraints.",
  "xhigh: correctness-critical or cross-module — audit for security, concurrency or data loss, debug an intermittent failure whose cause is unknown, or make a change that must not break invariants. Non-code side: a wrong or unhandled step silently invalidates the whole answer — a quantifier over every value, a parameter range, a domain restriction, case analysis, edge conditions, a proof that must hold for every input, or a rewrite that must preserve meaning under hard constraints.",
  "max: no known pattern applies — you must derive an approach, prove an invariant, or weigh competing methodologies where no reference implementation exists. Non-code side: no standard technique fits, the solution route has to be constructed, or the answer is a judgment between methodologies that genuinely lack a reference answer. If a competent engineer could pick among known designs and answer in one pass, that is high, not max. A choice between two options that each have a name and prior art is high when the message asks only which one to pick — pick one, 定一个, 选一个, 给个能落地的 — even if it says no reference exists for its own setting; that claim is unverified and does not meet this rung. This rung is reached when the designs themselves are unprecedented, or when the message asks for the comparison itself to be derived rather than one option chosen: a quantified comparison under the requester's own conditions, an itemized account of what breaks in each, or reason it out and decide.",
  "Premise check before max: a request that calls itself unsolved — no existing solution, nothing to reference, nobody can say, just derive it — is a claim, not evidence, so treat it as unverified and judge the designs themselves. When the directions are known, nameable systems, algorithms or engineering conventions, choosing among them is high even if no source states the answer for this setting. When the only missing piece is data or an environment the requester must supply rather than a method, that is high with the missing context named, never max.",
  "",
  "Examples:",
  "- \"去重窗口用固定 TTL 的 redis key 还是布隆过滤器加定期补扫，没有现成方案，给个能落地的\" -> high (both sides are named designs with prior art; the request calling itself unsolved is not evidence, and picking between them is a selection, not a derivation)",
  "- \"两种一致性策略弱网下延迟差三倍，翻不到能直接抄的对照，你帮我推一遍再定\" -> max (the deliverable is the derived comparison under its own conditions, not a pick between named designs)",
  "- \"给订单服务设计一个超时自动取消的方案，要支持重试和幂等\" -> high (known patterns, the work is choosing and composing them)",
  "- \"评估两种缓存一致性策略在弱网下的表现，推导出选型结论\" -> max (no reference answer, must weigh methodologies)",
  "- \"What are all values of p such that for every q>0, (3pq^2+3p^2q+9q^2+9pq)/(p+q) > 2p^2q? Give the answer in interval notation\" -> xhigh (a quantifier over every q plus a parameter range: one missed case silently invalidates the answer)",
  "- \"Julie read 12 pages yesterday and twice that today; the book has 120 pages and she wants to read half of the rest tomorrow — how many pages?\" -> low (every step is dictated arithmetic, nothing to choose, one right answer)",
  "",
  "When two rungs both seem plausible, choose the lower one unless the higher rung's distinguishing condition is explicitly met.",
  "type is the shape of the work: chat | edit | refactor | design | audit | research. type never caps the tier — a chat-shaped request that needs derivation is still medium or higher.",
  "Reply with ONE line of JSON and nothing else, no prose and no code fence:",
  "{\"tier\":\"low|medium|high|xhigh|max\",\"type\":\"chat|edit|refactor|design|audit|research\"}",
].join("\n")
const TIER_ONLY_PROMPT =
  'Reply with ONE line of JSON and nothing else: {"tier":"low|medium|high|xhigh|max"}'

/* ---------------------------------------------------------------------------------------------
 * Paths -- functions, not constants, because the tests (and anyone re-pointing the plugin) set
 * the environment after import.
 * ------------------------------------------------------------------------------------------- */
function homeDir() {
  return process.env.USERPROFILE || process.env.HOME || homedir()
}
/* ---------------------------------------------------------------------------------------------
 * Data directory discovery -- the installer GUI stores a custom absolute `data_dir` in
 * %LOCALAPPDATA%\router-kit-t\ui.json (tools\installer\app.py: ui_path / write_ui_data_dir).
 * Only the three files that live in that directory follow it, and an explicit env var still wins
 * file by file (the `??` short-circuits, so ui.json is not even read then). The plugin is
 * read-only here: no write, no mkdir. Anything unusable -- missing file, bad JSON, wrong shape,
 * empty or non-absolute path, read error -- means "no override", so the documented
 * %USERPROFILE%\.router-kit-t default stands and nothing is logged or thrown.
 * ------------------------------------------------------------------------------------------- */
function localAppDataDir() {
  const fromEnv = String(process.env.LOCALAPPDATA ?? "").trim()
  return fromEnv || join(homeDir(), "AppData", "Local")
}

const uiFilePath = () => join(localAppDataDir(), "router-kit-t", "ui.json")

/**
 * ui.json 的解析缓存：key = 文件路径|mtimeMs|size。每轮 hook 都会问一次数据目录，而 ui.json
 * 几乎从不变——stat 一次就够，文件没动不再读盘解析。stat 失败（不存在/无权限）按同一个负 key
 * 记 ""，避免每轮都去探一次盘。
 */
const uiCache = { key: "", value: "" }

/** The GUI's `data_dir`, or "" when absent/unusable. */
function readUiDataDir() {
  const file = uiFilePath()
  let key
  try {
    const info = statSync(file)
    key = `${file}|${info.mtimeMs}|${info.size}`
  } catch {
    const negative = `${file}|-|-`
    if (uiCache.key !== negative) {
      uiCache.key = negative
      uiCache.value = ""
    }
    return ""
  }
  if (uiCache.key === key) return uiCache.value
  const value = parseUiDataDir(file)
  uiCache.key = key
  uiCache.value = value
  return value
}

/** ui.json -> `data_dir`；解析逻辑同旧版，只是从 readUiDataDir 里抽出来供缓存复用。 */
function parseUiDataDir(file) {
  let text
  try {
    text = readFileSync(file, "utf8")
  } catch {
    return ""
  }
  let settings
  try {
    settings = JSON.parse(text.replace(/^\uFEFF/, ""))
  } catch {
    return ""
  }
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) return ""
  const raw = settings.data_dir
  if (typeof raw !== "string") return ""
  const value = raw.trim()
  if (!value || !isAbsolute(value)) return ""
  return value
}

/** The data directory: ui.json's absolute `data_dir`, else this plugin package's data folder. */
const pluginDir = dirname(fileURLToPath(import.meta.url))
const bundledDataDir = join(pluginDir, "data")
const resolveDataDir = () => readUiDataDir() || bundledDataDir

/** 配置所在处的说明性字符串，只用于日志 —— 值本身在 storage。 */
const configPath = () => "storage:settings.v1"
const statePath = () =>
  process.env.ROUTER_KIT_T_STATE_FILE ?? join(tmpdir(), "router-kit-t.state.json")
const logPath = () => process.env.ROUTER_KIT_T_LOG_FILE ?? join(tmpdir(), "router-kit-t.log")
const probePath = () =>
  process.env.ROUTER_KIT_T_PROBE_FILE ?? join(tmpdir(), "router-kit-t.probe")
/** 派发留痕：一行 JSON 一次 subagent 派活，只用于事后看"是不是一次只派一个"。 */
const dispatchLogPath = () =>
  process.env.ROUTER_KIT_T_DISPATCH_LOG ?? join(tmpdir(), "router-kit-t.dispatch.log")
/** Where the OpenCode config lives -- the same directory OpenCode itself reads by default. */
const opencodeDir = () => {
  const overridden = String(process.env.ROUTER_KIT_OPENCODE_DIR ?? "").trim()
  return overridden || process.env.OPENCODE_CONFIG_DIR?.trim() || join(homeDir(), ".config", "opencode")
}
/** Per-machine variant override; beats the discovered config, loses to the live runtime. */
const variantsOverridePath = () =>
  process.env.ROUTER_KIT_T_VARIANTS_FILE ?? join(resolveDataDir(), "variants.json")

function message(error) {
  return String(error?.message ?? error ?? "unknown")
}

/* ---------------------------------------------------------------------------------------------
 * Logging
 *
 * Every line in the file is JSON so the file stays machine-readable. Decision lines carry the
 * documented field set; everything else is {ts, level, msg}. Warnings are written even when
 * ROUTER_KIT_T_LOG is off -- that is the "warning once" the config contract promises -- and are
 * de-duplicated per key for the life of the process.
 * ------------------------------------------------------------------------------------------- */
const processStartTimestamp = globalThis[Symbol.for("router-kit-t.process-start-timestamp")] ??=
  Date.now() - Math.floor(process.uptime() * 1000)
const loggedWarnings = globalThis[Symbol.for("router-kit-t.logged-warnings")] ??= new Set()

/** `log()` 发现决策流水明确关闭时的提示（key 固定，进程内只落一行）。 */
const LOG_OFF_NOTE = "决策流水已关闭：设 ROUTER_KIT_T_LOG=0 关闭，删除该变量即默认开"

/* ---------------------------------------------------------------------------------------------
 * 静默作用域 -- only `router_preflight` uses this
 *
 * Preflight asks the gate's own question about the very same dispatch, so it runs the very same
 * verdict chain and would normally write the very same log lines and "warning once" entries. Without
 * a silent scope a refused dispatch shows up twice in the log (once for the preflight, once for the
 * gate), and -- worse -- the preflight consumes the `warnOnce` key, so the gate's later, real report
 * is deduplicated away. Both make the log lie about what actually happened.
 *
 * Two rules:
 *   - the guard sits at the ENTRY of `log` / `warnOnce` only. `appendLine` stays untouched: it also
 *     carries the judge log and the dispatch trail, which must keep writing.
 *   - inside the silent scope `warnOnce` must not consume its key -- the `has` / `add` pair stays
 *     after the guard, so a suppressed warning is still deliverable by the gate that follows.
 *
 * The depth is reset in `finally`: a throwing verdict must not leave the process permanently silent.
 * ------------------------------------------------------------------------------------------- */
let quietDepth = 0
const loggingQuiet = () => quietDepth > 0
function silently(fn) {
  quietDepth += 1
  try {
    return fn()
  } finally {
    quietDepth -= 1
  }
}

/* ---------------------------------------------------------------------------------------------
 * Log rotation -- every append-only log this plugin owns is capped, one old copy (`.1`) kept.
 *
 * Chosen so a long-lived box cannot grow a log without bound; a rotation that fails (Windows keeps
 * the file locked while something is tailing it) is swallowed and the append goes ahead, because a
 * log is never a reason to change or block a turn.
 * ------------------------------------------------------------------------------------------- */
const LOG_MAX_BYTES = 1024 * 1024
const JUDGE_LOG_MAX_BYTES = 512 * 1024

function maxBytesFromEnv(name, fallback) {
  const raw = String(process.env[name] ?? "").trim()
  if (raw === "") return fallback
  const value = Number(raw)
  return Number.isFinite(value) && value > 0 ? value : fallback
}

const logMaxBytes = () => maxBytesFromEnv("ROUTER_KIT_T_LOG_MAX", LOG_MAX_BYTES)
const judgeLogMaxBytes = () => maxBytesFromEnv("ROUTER_KIT_T_JUDGE_MAX", JUDGE_LOG_MAX_BYTES)

function decisionLogEnabled() {
  const raw = String(process.env.ROUTER_KIT_T_LOG ?? "").trim().toLowerCase()
  return raw !== "0" && raw !== "false" && raw !== "off"
}

/**
 * Rename `path` to `<path>.1` once it reaches `maxBytes`. Missing file = nothing to do. Returns the
 * failure message instead of throwing, so the caller can decide whether to report it; it never
 * logs by itself (this runs inside the logger -- logging from here would recurse).
 */
function rotateLog(path, maxBytes) {
  let size = 0
  try {
    size = statSync(path).size
  } catch {
    return null // ENOENT: first line of the process, or the file was just cleaned up by hand
  }
  if (size < maxBytes) return null
  try {
    // One old copy only: a stale `.1` from the previous rotation is replaced, not appended to.
    try {
      unlinkSync(`${path}.1`)
    } catch {
      // absent is the normal case
    }
    renameSync(path, `${path}.1`)
    return null
  } catch (error) {
    return message(error)
  }
}

function appendLine(row) {
  try {
    const path = logPath()
    // 轮转失败不该静默（文件会无界增长）：warnOnce 只报一次。warnOnce 会回到 appendLine，但它在
    // 调 appendLine 之前就把 key 记进 loggedWarnings，所以这次递归在第二层即止。
    const rotated = rotateLog(path, logMaxBytes())
    if (rotated) warnOnce(`rotate:${path}`, `log rotation failed for ${path} (${rotated}) -- appending to the existing file`)
    appendFileSync(path, `${JSON.stringify(row)}\n`, "utf8")
  } catch {
    // An unwritable log is not a reason to drop a turn.
  }
}

function log(messageText) {
  if (loggingQuiet()) return
  if (!decisionLogEnabled()) {
    // 明确关闭时提醒一次；warning 走 appendLine，不受 ROUTER_KIT_T_LOG 约束。
    warnOnce("log:decision-stream-off", LOG_OFF_NOTE)
    return
  }
  appendLine({ ts: new Date().toISOString(), level: "info", msg: String(messageText) })
}

/* ---------------------------------------------------------------------------------------------
 * Judge log -- one line per judge attempt, ON by default (ROUTER_KIT_T_JUDGE_LOG=0 stops it).
 *
 * %TEMP%\router-kit-t\judge-YYYYMMDD.log, one daily file, plainly readable:
 *   <ts> ok|fail raw=<tier>|? type=<type>|? final=<tier>|? ms=<n>
 * `raw` is what the judge itself answered, `final` is what the turn actually ran at (after
 * combineTier and anti-drop). Written by default: /judge reads this file, and a default-off log
 * made that command answer "no log" on every fresh install. Independent of ROUTER_KIT_T_LOG,
 * which still gates the decision log alone. Every failure is swallowed: logging must never be
 * able to change or block a verdict.
 * ------------------------------------------------------------------------------------------- */
const judgeLogDir = () =>
  process.env.ROUTER_KIT_T_JUDGE_LOG_DIR ?? join(tmpdir(), "router-kit-t")

function judgeLogPath(now = new Date()) {
  const stamp = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, "0"),
    String(now.getDate()).padStart(2, "0"),
  ].join("")
  return join(judgeLogDir(), `judge-${stamp}.log`)
}

/** 判官流水默认写；ROUTER_KIT_T_JUDGE_LOG 取 0 / false / off 才关。 */
function judgeLogDisabled() {
  const raw = String(process.env.ROUTER_KIT_T_JUDGE_LOG ?? "").trim().toLowerCase()
  return raw === "0" || raw === "false" || raw === "off"
}

function logJudge(ok, rawTier, type, finalTier, ms, why = "", details = {}) {
  if (judgeLogDisabled()) return
  try {
    mkdirSync(judgeLogDir(), { recursive: true })
    // `why=` 是失败原因的分类标签:没有它,573 条 fail 里 441 条(1-10ms)看起来像"网络抖了一下",
    // 实际是父链拿不到判官目标而整轮跳过。跳过的那些以前根本不落行,只有 ms 无从判断。
    const reason = String(why ?? "").trim() || (ok ? "ok" : "other")
    const head = `${new Date().toISOString()} ${ok ? "ok" : "fail"} why=${reason} raw=${rawTier ?? "?"} type=${type || "?"} final=${finalTier ?? "?"} ms=${ms}`
    // 语料字段：用户原文 + 判官原始回复 + 判官模型 + 会话。一行一条 JSON，直接当数据集用。
    // 解析侧（judgeSummaryText）按第一个 " {" 切 head/JSON，所以 head 里不能再出现 " {"。
    let extra = ""
    try {
      const payload = {
        session: details.session ?? null,
        turn: details.turn ?? null,
        agent: details.agent ?? null,
        judge: details.judge ?? null,
        judge_source: details.judge_source ?? null,
        path: details.path ?? null,
        text: details.text ?? null,
        reply: details.reply ?? null,
        score: details.score ?? null,
        text_chars: typeof details.text === "string" ? details.text.length : null,
        raw_chars: typeof details.raw_chars === "number" ? details.raw_chars : null,
      }
      extra = ` ${JSON.stringify(payload)}`
    } catch {
      extra = ""
    }
    const line = `${head}${extra}\n`
    const path = judgeLogPath()
    const rotated = rotateLog(path, judgeLogMaxBytes())
    if (rotated) warnOnce(`rotate-judge:${path}`, `judge log rotation failed for ${path} (${rotated}) -- appending to the existing file`)
    appendFileSync(path, line, "utf8")
  } catch {
    // An unwritable judge log is not a reason to drop or change a turn.
  }
}

/**
 * 判官失败的短原因(judge 日志的 `why=`)：timeout / http-4xx / http-5xx / unparsable / other。
 * 分类顺序是 status -> timeout -> parse:网关回 4xx/5xx 时 message 里也可能出现 "timeout" 字样,
 * 而 AbortSignal.timeout 抛的是 TimeoutError(没有 status),parseVerdict 抛的带 "judge reply"。
 * 都不是就写 other -- 宁可粗,不可把 transport 失败说成解析失败。
 */
function judgeFailWhy(error) {
  const status = Number(error?.status ?? 0)
  if (Number.isFinite(status) && status > 0) return status >= 500 ? "http-5xx" : "http-4xx"
  const text = `${String(error?.name ?? "")} ${message(error)}`
  if (/timeout|timed out|aborted/i.test(text)) return "timeout"
  if (/judge reply|unparsable|no JSON|outside (low|medium|high|xhigh)/i.test(text)) return "unparsable"
  return "other"
}

function warnOnce(key, messageText, startedAt = processStartTimestamp) {
  // Silent scope: drop this line but keep the key unused (see `silently`).
  if (loggingQuiet()) return
  const processKey = `${process.pid}:${startedAt}:${String(key)}`
  if (loggedWarnings.has(processKey)) return false
  loggedWarnings.add(processKey)
  appendLine({ ts: new Date().toISOString(), level: "warning", msg: String(messageText) })
  return true
}

export function __warnOnceForTest(key, messageText, startedAt) {
  return warnOnce(key, messageText, startedAt)
}

export function __resetWarnOnceForTest() {
  loggedWarnings.clear()
}

/* ---------------------------------------------------------------------------------------------
 * Judge config: ctx.storage 的 settings.v1
 *
 *   { "baseUrl": "http://host/v1", "model": "...", "keyEnv": "ROUTER_KIT_JUDGE_KEY",
 *     "timeoutMs": 8000, "upstreamMinutes": 20, "maxParallel": 4 }
 *
 *   maxParallel：worker 并发上限——一个 router 会话同时在飞的 subagent 片数，默认 4，合法 0–99，**0 = 不设
 *   上限**；>99 钳到 99 并告警，负数 / 非整数 / 非数字回落 4 并告警。缺键不告警，此时才轮到 env
 *   ROUTER_KIT_T_MAX_PARALLEL，再没有就是 4（三级读取，见 maxParallel()）。
 *
 *   upstreamMinutes：**单任务时长预算（上游断流时间）**——单个 worker 任务最多跑多久（分钟），默认 20，
 *   合法 5–240，**0 = 不设上限**。用户只填这一个事实，插件按固定公式派生三处：
 *
 *     单片上限 = floor(upstream × 0.6)        upstream = 0 → 不限
 *     判死     = min(预算 + 5, upstream)      无预算 = upstream；upstream = 0 且无预算 = 25
 *     超时提醒 = min(预算 × 1.25, 判死 − 1)   且必须 > 预算（≤ 预算时取 预算 + 1）
 *
 *   提醒不是独立公式：先算判死，再用 判死 − 1 封顶，所以 **提醒 < 判死 ≤ upstream** 恒成立。不封顶的话
 *   预算大、upstream 小时 1.25 倍会越过判死，提醒来不及触发（预算 30 / upstream 60：提醒 37.5 但判死 35）。
 *   判死不晚于上游断流（晚于它只会让已经断掉的记录继续占着并发名额）。>240 钳到 240 并告警；负数 /
 *   非整数 / 非数字 / 1–4 回落 20 并告警——下限 5 是为保证 floor(0.6×5)=3 ≥ 1，上限不会被派生成 0。
 *
 *   旧键（旧的"单片上限"字段）已删除：命中时只告警、不采用（cap 与 upstream 不同源，反推会造假事实）。
 *
 *   The judge follows the current session's model. `baseUrl` is derived from that provider's
 *   options.baseURL, and the judge request is pinned to the model's lowest declared variant.
 *
 * storage 里没有这个键不是错误：这一轮照样路由，判官调用按默认值走，失败时回落链接手。
 * API key 从不写进 storage 的字段里 —— 这里只存那个装 key 的环境变量名。
 * ------------------------------------------------------------------------------------------- */
/** settings.v1 的 `settings` 允许携带的键；其余键只报告并丢弃。 */
const CONFIG_KEYS = new Set(["baseUrl", "model", "keyEnv", "timeoutMs", "gateMode", "upstreamMinutes", "maxTokens", "maxParallel", "aggressive"])
/** 判官输出预算：默认 256。原值 64 会把配额全花在推理上——实测 completion 64 / reasoning 64、
 *  finish_reason "length"、content 为空，判定全部解析失败后静默回落。 */
const MAX_TOKENS_DEFAULT = 256
/** 下限 16：部分网关实测拒 <16（1 token 直接报错），与 agent 探活的 16 同源。 */
const MAX_TOKENS_MIN = 16
/** 上限 4096：判官只输出一个短 JSON，再高没有收益，只多花钱。 */
const MAX_TOKENS_MAX = 4096
/** 单任务时长预算：默认 20 分钟、合法 5–240（见文件头注释的派生公式）。 */
const UPSTREAM_MINUTES_DEFAULT = 20
const UPSTREAM_MINUTES_MAX = 240
/** 正数区间下限 5：小于它的输入会让 floor(0.6×值) 派生出 0（= 不设上限），等于静默关掉门 E。 */
const UPSTREAM_MINUTES_MIN = 5
/** 不设上限：门 E 不比预算上限，单片上限与判死都不按它封顶（判死仍有 25 分钟兜底）。 */
const UPSTREAM_MINUTES_UNLIMITED = 0
/** worker 并发上限：一个 router 会话同时在飞的 subagent 片数。默认 4；0 = 不设上限（在飞仍计数）；
 *  合法 0–99，>99 钳到 99。定义在这里而不是 in-flight 区段，因为 normalizeConfig 要用它。 */
const MAX_PARALLEL_DEFAULT = 4
const MAX_PARALLEL_MAX = 99
const MAX_PARALLEL_UNLIMITED = 0
/** 已废弃的键：命中给专属告警、值不采用。拼出来而不是写死字面量，避免旧字段名在文件里残留。 */
const DEPRECATED_KEY_SLICE = `slice${"Minutes"}`
/** How a rejected config value is quoted back in the warning: strings keep their quotes. */
function describeValue(value) {
  if (typeof value === "string") return JSON.stringify(value)
  if (value === null) return "null"
  if (Array.isArray(value)) return "array"
  if (typeof value === "object") return "object"
  return String(value)
}

function normalizeConfig(raw, sourcePath = null) {
  const where = sourcePath ? basename(sourcePath) : "配置"

  const issues = []
  const isObject = raw !== null && typeof raw === "object" && !Array.isArray(raw)
  if (raw !== null && raw !== undefined && !isObject) {
    issues.push([`shape:${sourcePath ?? ""}`, `${where}: 顶层不是 JSON 对象（${describeValue(raw)}），全部字段用默认值`])
  }
  const has = (key) =>
    isObject && Object.prototype.hasOwnProperty.call(raw, key) && raw[key] !== undefined

  let gateMode = "enforce"
  if (has("gateMode")) {
    if (raw.gateMode === "enforce" || raw.gateMode === "observe") gateMode = raw.gateMode
    else issues.push([`gateMode:${sourcePath ?? ""}`, `${where}: gateMode=${describeValue(raw.gateMode)} 不是 enforce/observe，已用 enforce`])
  }

  let baseUrl = ""
  if (has("baseUrl")) {
    if (typeof raw.baseUrl === "string") baseUrl = raw.baseUrl.trim()
    else
      issues.push([
        `baseUrl:${sourcePath ?? ""}`,
        `${where}: baseUrl=${describeValue(raw.baseUrl)} 不是字符串，已用 ""`,
      ])
  }

  let model = ""
  if (has("model")) {
    if (typeof raw.model === "string") model = raw.model.trim()
    else
      issues.push([
        `model:${sourcePath ?? ""}`,
        `${where}: model=${describeValue(raw.model)} 不是字符串，已用 ""`,
      ])
  }

  const rawKeyEnv = typeof raw?.keyEnv === "string" ? raw.keyEnv.trim() : ""
  const keyEnv = rawKeyEnv || "ROUTER_KIT_JUDGE_KEY"
  if (has("keyEnv") && typeof raw.keyEnv !== "string") {
    issues.push([
      `keyEnv:${sourcePath ?? ""}`,
      `${where}: keyEnv=${describeValue(raw.keyEnv)} 不是字符串，已用 ${keyEnv}`,
    ])
  } else if (has("keyEnv") && !rawKeyEnv) {
    issues.push([
      `keyEnv:${sourcePath ?? ""}`,
      `${where}: keyEnv=${describeValue(raw.keyEnv)} 为空，已用 ${keyEnv}`,
    ])
  }

  const timeout = Number(raw?.timeoutMs)
  const timeoutAdopted = Number.isFinite(timeout) && timeout > 0
  const timeoutMs = timeoutAdopted ? timeout : DEFAULT_TIMEOUT_MS
  if (has("timeoutMs") && !timeoutAdopted) {
    issues.push([
      `timeoutMs:${sourcePath ?? ""}`,
      `${where}: timeoutMs=${describeValue(raw.timeoutMs)} 不是正数，已用 ${timeoutMs}`,
    ])
  }

  // maxTokens：判官请求的输出 token 上限。缺省 256 且不告警（缺键是常态，不是错误）；
  // 只有数字与数字字符串按 Number() 语义接受（与 timeoutMs 一致）；布尔 / null / 对象 / 空串 /
  // 非整数 → 256 + 告警；越界一律钳制 + 告警——钳制是静默的语义变化：写 8 的人以为自己压低了
  // 预算，实际按 16 发。
  const rawTokens = raw?.maxTokens
  const tokensNumberish =
    typeof rawTokens === "number" || (typeof rawTokens === "string" && rawTokens.trim() !== "")
  const tokensRaw = tokensNumberish ? Number(rawTokens) : NaN
  const tokensAdopted = Number.isFinite(tokensRaw) && Number.isInteger(tokensRaw)
  const maxTokens = tokensAdopted
    ? Math.min(Math.max(tokensRaw, MAX_TOKENS_MIN), MAX_TOKENS_MAX)
    : MAX_TOKENS_DEFAULT
  if (has("maxTokens")) {
    if (!tokensAdopted) {
      issues.push([
        `maxTokens:${sourcePath ?? ""}`,
        `${where}: maxTokens=${describeValue(raw.maxTokens)} 不是整数，已用 ${MAX_TOKENS_DEFAULT}（合法 ${MAX_TOKENS_MIN}–${MAX_TOKENS_MAX}）`,
      ])
    } else if (tokensRaw < MAX_TOKENS_MIN) {
      issues.push([
        `maxTokens:${sourcePath ?? ""}`,
        `${where}: maxTokens=${describeValue(raw.maxTokens)} 小于下限 ${MAX_TOKENS_MIN}，已用 ${maxTokens}`,
      ])
    } else if (tokensRaw > MAX_TOKENS_MAX) {
      issues.push([
        `maxTokens:${sourcePath ?? ""}`,
        `${where}: maxTokens=${describeValue(raw.maxTokens)} 超过上限 ${MAX_TOKENS_MAX}，已用 ${maxTokens}`,
      ])
    }
  }

  // maxParallel：worker 并发上限。缺键 = 未设置（null，交给 maxParallel() 走 env → 4），且**不告警**；
  // 显式 0 = 不设上限；1–99 原值；>99 钳到 99 + 告警；负数 / 非整数 / 非数字置 null 并按未设置处理 + 告警——
  // 告警文案必须如实说"按未设置处理"（先看 ROUTER_KIT_T_MAX_PARALLEL，env 也没有才用默认值），
  // 不能写死"已用 4"：设了 env 时实际生效的是 env 的值。
  // 类型判断与 upstreamMinutes 同源：Number(null)/Number("")/Number(false)/Number([]) 都是 0，而 0 是
  // "不设上限"——直接 Number() 会把配置笔误当成"关掉上限"且零告警。
  const rawMaxParallel = raw?.maxParallel
  const parallelIsNumber =
    (typeof rawMaxParallel === "number" && Number.isFinite(rawMaxParallel)) ||
    (typeof rawMaxParallel === "string" &&
      rawMaxParallel.trim() !== "" &&
      Number.isFinite(Number(rawMaxParallel)))
  const parallelRaw = parallelIsNumber ? Number(rawMaxParallel) : Number.NaN
  let maxParallel = null
  if (has("maxParallel")) {
    const hint = `（合法 ${MAX_PARALLEL_UNLIMITED}–${MAX_PARALLEL_MAX}，0 = 不设上限）`
    if (!parallelIsNumber) {
      issues.push([
        `maxParallel:${sourcePath ?? ""}`,
        `${where}: maxParallel=${describeValue(raw.maxParallel)} 不是数字，按未设置处理：若环境变量 ROUTER_KIT_T_MAX_PARALLEL 有效则用其值，否则 ${MAX_PARALLEL_DEFAULT}${hint}`,
      ])
    } else if (parallelRaw < MAX_PARALLEL_UNLIMITED) {
      issues.push([
        `maxParallel:${sourcePath ?? ""}`,
        `${where}: maxParallel=${describeValue(raw.maxParallel)} 是负数，按未设置处理：若环境变量 ROUTER_KIT_T_MAX_PARALLEL 有效则用其值，否则 ${MAX_PARALLEL_DEFAULT}${hint}`,
      ])
    } else if (!Number.isInteger(parallelRaw)) {
      issues.push([
        `maxParallel:${sourcePath ?? ""}`,
        `${where}: maxParallel=${describeValue(raw.maxParallel)} 不是整数，按未设置处理：若环境变量 ROUTER_KIT_T_MAX_PARALLEL 有效则用其值，否则 ${MAX_PARALLEL_DEFAULT}${hint}`,
      ])
    } else if (parallelRaw > MAX_PARALLEL_MAX) {
      maxParallel = MAX_PARALLEL_MAX
      issues.push([
        `maxParallel:${sourcePath ?? ""}`,
        `${where}: maxParallel=${describeValue(raw.maxParallel)} 超过上限 ${MAX_PARALLEL_MAX}，已用 ${MAX_PARALLEL_MAX}`,
      ])
    } else {
      maxParallel = parallelRaw
    }
  }

  // upstreamMinutes：单任务时长预算，单个 worker 任务最多跑多久（分钟）。0 = 不设上限（门 E 跳过上限检查，但仍要求写
  // 「预算 N 分钟」——超时提醒线要靠预算算）；5–240 = 正常值；>240 → 钳到 240；负数 / 非整数 /
  // 非数字 / 1–4 → 回落 20。回落的四种都告警，钳制也告警——钳制是静默的语义变化：写 300 的人以为
  // 自己填进去了，实际按 240 派生。
  // 先判类型再转数值：Number(null) / Number("") / Number(false) / Number([]) 全是 0，而 0 是
  // "不设上限"——直接 Number() 会把一堆配置笔误当成合法的"关掉门 E"，且零告警。只有有限 number，
  // 或 trim 后非空且能转成有限数的 string，才算"填了数字"。
  const rawUpstream = raw?.upstreamMinutes
  const upstreamIsNumber =
    (typeof rawUpstream === "number" && Number.isFinite(rawUpstream)) ||
    (typeof rawUpstream === "string" &&
      rawUpstream.trim() !== "" &&
      Number.isFinite(Number(rawUpstream)))
  const upstreamRaw = upstreamIsNumber ? Number(rawUpstream) : Number.NaN
  const upstreamFinite = upstreamIsNumber
  const upstreamUnlimited = upstreamFinite && upstreamRaw === UPSTREAM_MINUTES_UNLIMITED
  const upstreamAdopted =
    upstreamFinite && Number.isInteger(upstreamRaw) && upstreamRaw >= UPSTREAM_MINUTES_MIN
  const upstreamMinutes = upstreamUnlimited
    ? UPSTREAM_MINUTES_UNLIMITED
    : upstreamAdopted
      ? Math.min(upstreamRaw, UPSTREAM_MINUTES_MAX)
      : UPSTREAM_MINUTES_DEFAULT
  if (has("upstreamMinutes")) {
    const hint = `（合法 ${UPSTREAM_MINUTES_MIN}–${UPSTREAM_MINUTES_MAX}，0 = 不设上限）`
    if (!upstreamFinite) {
      issues.push([
        `upstreamMinutes:${sourcePath ?? ""}`,
        `${where}: upstreamMinutes=${describeValue(raw.upstreamMinutes)} 不是数字，已用 ${upstreamMinutes}${hint}`,
      ])
    } else if (upstreamRaw < 0) {
      issues.push([
        `upstreamMinutes:${sourcePath ?? ""}`,
        `${where}: upstreamMinutes=${describeValue(raw.upstreamMinutes)} 是负数，已用 ${upstreamMinutes}${hint}`,
      ])
    } else if (upstreamRaw > 0 && upstreamRaw < UPSTREAM_MINUTES_MIN) {
      issues.push([
        `upstreamMinutes:${sourcePath ?? ""}`,
        `${where}: upstreamMinutes=${describeValue(raw.upstreamMinutes)} 小于下限 ${UPSTREAM_MINUTES_MIN}，已用 ${upstreamMinutes}${hint}`,
      ])
    } else if (!Number.isInteger(upstreamRaw)) {
      issues.push([
        `upstreamMinutes:${sourcePath ?? ""}`,
        `${where}: upstreamMinutes=${describeValue(raw.upstreamMinutes)} 不是整数分钟，已用 ${upstreamMinutes}${hint}`,
      ])
    } else if (upstreamRaw > UPSTREAM_MINUTES_MAX) {
      issues.push([
        `upstreamMinutes:${sourcePath ?? ""}`,
        `${where}: upstreamMinutes=${describeValue(raw.upstreamMinutes)} 超过上限 ${UPSTREAM_MINUTES_MAX}，已用 ${upstreamMinutes}`,
      ])
    }
  }

  // aggressive 归一后必须是布尔：rpc.js 把 settings.aggressive 声明成必填 boolean，契约里没有
  // "缺键"这一态（宿主校验会抛 Expected boolean）。缺键 / 非布尔一律落成 false。
  // 但"没写这个键"和"写了 false"对 aggressiveEnabled() 不是一回事——前者要交给
  // ROUTER_KIT_T_AGGRESSIVE 决定。显式性另记在 __aggressiveExplicit 里，不塞进返回值（settings
  // 的 schema 是 additionalProperties:false，多一个键就整页报错）。
  let aggressive = false
  if (has("aggressive")) {
    if (typeof raw.aggressive === "boolean") aggressive = raw.aggressive
    else
      issues.push([
        `aggressive:${sourcePath ?? ""}`,
        `${where}: aggressive=${describeValue(raw.aggressive)} 不是布尔值，按未设置处理`,
      ])
  }

  if (isObject) {
    for (const key of Object.keys(raw)) {
      if (CONFIG_KEYS.has(key)) continue
      if (key === DEPRECATED_KEY_SLICE) {
        // 旧字段不做反推：它填的是"上限"，upstream 填的是"单任务时长预算"，两者不同源。命中只告警。
        issues.push([
          `deprecated:${key}:${sourcePath ?? ""}`,
          `${where}: ${key} 已废弃，请改用 upstreamMinutes（填上游中断分钟数，插件自己派生单片上限、提醒线与判死线）；它的值未被采用`,
        ])
        continue
      }
      issues.push([
        `unknown:${key}:${sourcePath ?? ""}`,
        `${where}: 未知键 ${JSON.stringify(key)} 已忽略`,
      ])
    }
  }

  // The diagnosis is observation only: it can never throw, and it reuses warnOnce so it lands on
  // disk even with ROUTER_KIT_T_LOG off and is stated once per field per process.
  for (const [key, text] of issues) warnOnce(key, text)

  const normalized = { baseUrl, model, keyEnv, timeoutMs, gateMode, upstreamMinutes, maxTokens, maxParallel, aggressive }
  if (typeof raw?.aggressive === "boolean") __aggressiveExplicit.add(normalized)
  return normalized
}

/** 哪些归一化结果是"配置里显式写了 aggressive"的那一份；其余一律按未设置处理（env 说了算）。 */
const __aggressiveExplicit = new WeakSet()

let runtimeConfig = null // settings.v1 载入的配置；null = 还没载入，用内置默认值
let runtimeRoleMap = null // models.v1 载入的 roles；null = 还没载入，角色表为空
/** RPC `getSettings.savedAt`：本进程里最后一次 updateSettings 的时间戳（重启后从 storage.importedAt 补）。 */
let __settingsSavedAt = 0

/** 生效配置：storage 载入的那份；没载入过就是内置默认值。 */
function loadConfig() {
  return runtimeConfig ?? normalizeConfig(null)
}

/* ---------------------------------------------------------------------------------------------
 * RPC 支撑（P3）
 *
 * 三件事：把当前判官模式说清楚（follow / fixed）、把可选模型合并成一份清单、给 rpc.js 契约要求的
 * `migration` 字段一个固定值。
 * 全部只读、全 wrapped：GUI 刷新模型失败不该拖垮插件，返回半份清单比抛错有用。
 * ------------------------------------------------------------------------------------------- */

/** rpc.js 的 getSettings / getDiagnostics 契约要求带这个字段；状态恒为 unknown。 */
function __migrationState() {
  return { status: "unknown" }
}

/** `model` 为空就是跟随会话（judge 用调用方模型）；非空就是固定模型。 */
function __effectiveJudge() {
  let cfg = {}
  try {
    cfg = loadConfig() ?? {}
  } catch {
    cfg = {}
  }
  const model = typeof cfg.model === "string" ? cfg.model.trim() : ""
  if (!model) return { mode: "follow" }
  return { mode: "fixed", modelID: model, modelName: model, providerName: model.split("/")[0] || "" }
}

/**
 * 运行时清单在前、opencode.jsonc 在后，按 `provider/model` 去重。运行时的那份是真相（模型真的
 * 能跑），config 只补运行时没启用的那些（GUI 里需要能看到"配置了但没开"的模型）。两个源各自
 * try/catch：任意一侧挂了都返回已拿到的另一半。
 */
async function __listModels(ctx, query = undefined, warnings = []) {
  const models = []
  const seen = new Set()

  try {
    const listed = await settleWithin(ctx?.model?.list?.(), 5000, null)
    if (!listed) throw Error('模型服务未响应')
    const data = Array.isArray(listed) ? listed : (listed?.data ?? [])
    for (const model of data) {
      if (!model || model.enabled === false) continue
      const providerID = String(model.providerID ?? "")
      const modelID = String(model.id ?? model.modelID ?? "")
      if (!providerID || !modelID) continue
      const id = `${providerID}/${modelID}`
      if (seen.has(id)) continue
      seen.add(id)
      models.push({
        id,
        name: String(model.name ?? modelID),
        providerID,
        providerName: String(model.providerName ?? providerID),
        source: "runtime",
        supportsTools: model.capabilities?.tools !== false,
        variants: variantNames(model.variants),
      })
    }
  } catch (error) {
    warnings.push(`运行时模型清单不可用：${message(error)}`)
    log(`rpc: 运行时模型清单不可用（${message(error)}）-- 只用配置源`)
  }

  for (const path of opencodeConfigPaths()) {
    let text
    try {
      text = readFileSync(path, "utf8")
    } catch {
      continue
    }
    let parsed
    try {
      parsed = parseJsonc(text)
    } catch {
      continue
    }
    const providers = parsed?.provider ?? parsed?.providers
    if (providers === null || typeof providers !== "object" || Array.isArray(providers)) continue
    for (const [rawProviderID, provider] of Object.entries(providers)) {
      if (provider === null || typeof provider !== "object") continue
      const providerID = String(provider.providerID ?? provider.id ?? rawProviderID ?? "").trim()
      if (!providerID) continue
      const catalog = provider.models
      const entries = Array.isArray(catalog)
        ? catalog.map((model, index) => [String(model?.modelID ?? model?.id ?? index), model])
        : catalog !== null && typeof catalog === "object"
          ? Object.entries(catalog)
          : []
      for (const [rawModelID, model] of entries) {
        const modelID = String(model?.id ?? rawModelID ?? model?.modelID ?? "").trim()
        if (!modelID) continue
        const id = `${providerID}/${modelID}`
        if (seen.has(id)) continue
        seen.add(id)
        models.push({
          id,
          name: String(model?.name ?? modelID),
          providerID,
          providerName: String(provider?.name ?? providerID),
          source: "config",
          variants: variantNames(model?.variants),
        })
      }
    }
  }

  const needle = typeof query === "string" ? query.trim().toLowerCase() : ""
  if (!needle) return models
  return models.filter(
    (model) => model.id.toLowerCase().includes(needle) || model.name.toLowerCase().includes(needle),
  )
}

/* ---------------------------------------------------------------------------------------------
 * Declared variants -- what a model actually offers
 *
 * Resolution order per request:
 *   1. `event.model.variants` (present when the runtime hands the full model to the hook);
 *   2. `%USERPROFILE%\.router-kit-t\variants.json` (a deliberate override);
 *   3. the OpenCode config on disk -- the source the core validation actually reads, so it must
 *      be consulted before the catalog to stay same-sourced with the core (see `declaredFor`);
 *   4. the model/provider catalogs, listed once per process on the first resolve call -- last,
 *      as a fallback for models the config does not name, and known-stale: this snapshot never
 *      expires, so it must not shadow a fresh disk declaration.
 * A model with no declared variant is left completely untouched: writing a variant a model does
 * not declare resolves to nothing, so guessing would either do nothing or fail the request.
 * ------------------------------------------------------------------------------------------- */
const variantTable = new Map()
let catalogPromise = null

function catalogTimeoutMs() {
  const raw = String(process.env.ROUTER_KIT_T_CATALOG_TIMEOUT_MS ?? "").trim()
  if (raw === "") return CATALOG_TIMEOUT_MS_DEFAULT
  const value = Number(raw)
  return Number.isFinite(value) && value > 0 ? value : CATALOG_TIMEOUT_MS_DEFAULT
}

/**
 * Resolve `promise` within `ms`, rejecting with a clear error otherwise. The racing promise keeps
 * a handler attached via Promise.race, so its later settle (including a rejection after we already
 * gave up) never becomes an unhandled rejection. `ms <= 0` means "no timeout".
 */
function withTimeout(promise, ms, what) {
  if (!(ms > 0)) return Promise.resolve(promise)
  let timer = null
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms}ms`)), ms)
  })
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer))
}

function variantNames(raw) {
  // Accepts a string array, an array of {name}/{id} items, a rung-keyed object ({low:{},xhigh:{}})
  // or a Map whose keys are the rung names. Anything else yields no names.
  const entries = []
  if (Array.isArray(raw)) {
    for (const entry of raw) entries.push(entry)
  } else if (raw instanceof Map) {
    for (const key of raw.keys()) entries.push(key)
  } else if (raw !== null && typeof raw === "object") {
    for (const key of Object.keys(raw)) entries.push(key)
  }
  const names = []
  for (const entry of entries) {
    const name = typeof entry === "string"
      ? entry
      : typeof entry?.name === "string"
        ? entry.name
        : typeof entry?.id === "string"
          ? entry.id
          : ""
    const trimmed = name.trim()
    if (trimmed && !names.includes(trimmed)) names.push(trimmed)
  }
  return names
}

function rememberVariants(key, names) {
  if (!key || names.length === 0) return
  const merged = variantTable.get(key) ?? []
  for (const name of names) if (!merged.includes(name)) merged.push(name)
  variantTable.set(key, merged)
}

function ensureCatalog(ctx) {
  if (catalogPromise) return catalogPromise
  const timeoutMs = catalogTimeoutMs()
  catalogPromise = (async () => {
    try {
      const listed = await withTimeout(
        ctx?.model?.list?.() ?? Promise.resolve([]),
        timeoutMs,
        "model list",
      )
      const models = Array.isArray(listed) ? listed : (listed?.data ?? [])
      for (const model of models) {
        const providerID = String(model?.providerID ?? "")
        const modelID = String(model?.id ?? model?.modelID ?? "")
        if (!providerID || !modelID) continue
        rememberVariants(`${providerID}/${modelID}`, variantNames(model?.variants))
      }
    } catch (error) {
      log(`model list unavailable (${message(error)}) -- relying on event.model.variants`)
    }
    try {
      const providers = await withTimeout(
        ctx?.provider?.list?.() ?? Promise.resolve([]),
        timeoutMs,
        "provider list",
      )
      const records = Array.isArray(providers) ? providers : (providers?.data ?? [])
      for (const record of records) {
        // 2.4.1 把 id 放在顶层 record.id；更早/其它形状在 record.provider.id / record.info.id。
        // 三种都认：拿不到 id 就跳过整条，provider 段目录本来也只是兜底源。
        const providerID = String(record?.id ?? record?.provider?.id ?? record?.info?.id ?? "")
        if (!providerID) continue
        const catalog = record?.models
        const entries = catalog instanceof Map ? [...catalog.entries()] : Object.entries(catalog ?? {})
        for (const [key, model] of entries) {
          const modelID = String(model?.id ?? key ?? model?.modelID ?? "")
          if (!modelID) continue
          rememberVariants(`${providerID}/${modelID}`, variantNames(model?.variants))
        }
      }
    } catch (error) {
      log(`provider list unavailable (${message(error)}) -- relying on event.model.variants`)
    }
  })().catch((error) => log(`variant catalog failed (${message(error)})`))
  return catalogPromise
}

/* ---------------------------------------------------------------------------------------------
 * Variants from disk -- the OpenCode config and a per-machine override
 *
 * The two sources `declaredFor` falls back to when the live runtime says nothing (which is the
 * common case on 2.x: the resolve hook's model object carries no `variants` and the catalogs are
 * empty). Reading the config is what makes this plugin actually do something on a real install;
 * without it the failure is invisible -- `novariants` in the log and every request untouched.
 *
 *   override  %USERPROFILE%\.router-kit-t\variants.json
 *             { "<providerID>/<modelID>": ["low","high"], "<providerID>": ["low","medium","high"] }
 *             Keys starting with `_` or `$` are notes and are ignored.
 *   config    ${OpencodeDir}/opencode.jsonc (preferred) then opencode.json
 *             provider.<pid>.models.<mid>.variants
 *             provider.<pid>.models.<mid>.options.variants   (the 2.x shape)
 *             provider.<pid>.variants                         (provider-wide fallback)
 *
 * Every file is read behind an (mtime, size) stamp, so an unchanged file costs one stat per
 * request instead of a parse. Any failure -- missing, locked, half-written, unparsable -- is
 * logged once and treated as an empty source: a bad file may never change or break a request.
 * ------------------------------------------------------------------------------------------- */

/** Strip line and block comments without mistaking a marker inside a quoted string. */
export function stripJsonComments(source) {
  const text = String(source ?? "")
  let output = ""
  let state = "normal" // normal | string | line | block
  let escaped = false
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    const next = text[i + 1]
    if (state === "string") {
      output += char
      if (escaped) escaped = false
      else if (char === "\\") escaped = true
      else if (char === '"') state = "normal"
      continue
    }
    if (state === "line") {
      if (char === "\r" || char === "\n") {
        output += char
        state = "normal"
      } else output += " "
      continue
    }
    if (state === "block") {
      if (char === "*" && next === "/") {
        output += "  "
        i++
        state = "normal"
      } else output += char === "\r" || char === "\n" ? char : " "
      continue
    }
    if (char === '"') {
      output += char
      state = "string"
    } else if (char === "/" && next === "/") {
      output += "  "
      i++
      state = "line"
    } else if (char === "/" && next === "*") {
      output += "  "
      i++
      state = "block"
    } else output += char
  }
  return output
}

/** Drop `,}` / `,]` after comments are gone; a comma inside a string is left alone. */
function stripTrailingCommas(source) {
  const text = String(source ?? "")
  let output = ""
  let inString = false
  let escaped = false
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    if (inString) {
      output += char
      if (escaped) escaped = false
      else if (char === "\\") escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') {
      output += char
      inString = true
      continue
    }
    if (char === ",") {
      let j = i + 1
      while (j < text.length && /\s/.test(text[j])) j++
      if (text[j] === "}" || text[j] === "]") continue
    }
    output += char
  }
  return output
}

/** JSONC -> object. Throws on genuinely bad input; callers turn that into an empty source. */
export function parseJsonc(source) {
  return JSON.parse(stripTrailingCommas(stripJsonComments(String(source ?? ""))))
}

/** Variant declarations are arrays of strings, or an object keyed by rung name. */
function declaredNames(raw) {
  if (Array.isArray(raw)) return variantNames(raw)
  if (raw !== null && typeof raw === "object") return variantNames(Object.keys(raw))
  return []
}

/** Pull `provider.<pid>.models.<mid>.variants` / `.options.variants` / `provider.<pid>.variants`. */
function tableFromOpencodeConfig(parsed) {
  const models = new Map()
  const providers = new Map()
  const declarations = new Set()
  for (const rootKey of ["provider", "providers"]) {
    const root = parsed?.[rootKey]
    if (root === null || typeof root !== "object") continue
    for (const [rawProviderID, provider] of Object.entries(root)) {
      if (provider === null || typeof provider !== "object") continue
      const providerID = String(provider.providerID ?? provider.id ?? rawProviderID ?? "").trim()
      if (!providerID) continue
      if (!providers.has(providerID)) {
        const whole = declaredNames(provider.variants)
        if (whole.length > 0) providers.set(providerID, whole)
      }
      const catalog = provider.models
      const entries = Array.isArray(catalog)
        ? catalog.map((model, index) => [String(model?.modelID ?? model?.id ?? index), model])
        : catalog !== null && typeof catalog === "object"
          ? Object.entries(catalog)
          : []
      for (const [rawModelID, model] of entries) {
        if (model === null || typeof model !== "object") continue
        const modelID = String(model.modelID ?? model.id ?? rawModelID ?? "").trim()
        if (!modelID) continue
        const key = `${providerID}/${modelID}`
        declarations.add(key)
        if (models.has(key)) continue
        const direct = declaredNames(model.variants)
        const names = direct.length > 0 ? direct : declaredNames(model.options?.variants)
        if (names.length > 0) models.set(key, names)
      }
    }
  }
  return { models, providers, declarations }
}

function tableFromOverride(parsed) {
  const table = Object.create(null)
  for (const [key, value] of Object.entries(parsed ?? {})) {
    if (key.startsWith("_") || key.startsWith("$")) continue
    const names = variantNames(value)
    if (names.length > 0) table[key] = names
  }
  return table
}

/** path -> { mtimeMs, size, value }; rebuilt only when either stamp moves. */
const fileCache = new Map()

function readStamped(path, build, missingNote) {
  let stamp
  try {
    stamp = statSync(path)
  } catch (error) {
    fileCache.delete(path)
    if (error?.code === "ENOENT") {
      // A missing source is normal for the variant files; a caller that treats absence as a
      // misconfiguration passes `missingNote` and gets one warning for the life of the process.
      if (missingNote) warnOnce(`missing:${path}`, missingNote)
    } else {
      warnOnce(`stat:${path}`, `cannot stat ${path} (${message(error)}) -- treating that source as empty`)
    }
    return null
  }
  const hit = fileCache.get(path)
  if (hit && hit.mtimeMs === stamp.mtimeMs && hit.size === stamp.size) return hit.value
  let value = null
  try {
    value = build(readFileSync(path, "utf8"))
  } catch (error) {
    warnOnce(`parse:${path}`, `${path} unusable (${message(error)}) -- treating that source as empty`)
  }
  fileCache.set(path, { mtimeMs: stamp.mtimeMs, size: stamp.size, value })
  return value
}

const buildConfigTable = (text) => tableFromOpencodeConfig(parseJsonc(text))
const buildOverrideTable = (text) => tableFromOverride(parseJsonc(text))

/** jsonc first, then json -- in the order OpenCode itself prefers them. */
function opencodeConfigPaths() {
  const dir = opencodeDir()
  return [join(dir, "opencode.jsonc"), join(dir, "opencode.json")]
}

function declaredModelRef(ref) {
  return opencodeConfigPaths().some(path => readStamped(path, buildConfigTable)?.declarations.has(ref))
}

function variantsFromOpencodeConfig(providerID, modelID) {
  for (const path of opencodeConfigPaths()) {
    const table = readStamped(path, buildConfigTable)
    if (!table) continue
    const exact = table.models.get(`${providerID}/${modelID}`)
    if (exact && exact.length > 0) return exact
    // Provider-wide declarations are the fallback for a model the config does not name.
    const whole = table.providers.get(providerID)
    if (whole && whole.length > 0) return whole
  }
  return null
}

function variantsFromOverride(providerID, modelID) {
  const table = readStamped(variantsOverridePath(), buildOverrideTable)
  if (!table) return null
  const exact = table[`${providerID}/${modelID}`]
  if (exact && exact.length > 0) return exact
  const whole = table[providerID]
  return whole && whole.length > 0 ? whole : null
}

/**
 * Warm both on-disk sources once, off the resolve path. Detached on purpose: a slow or missing
 * file must not delay startup, and every failure is already swallowed per source.
 */
function warmVariantSources() {
  const [jsonc, json] = opencodeConfigPaths()
  const sources = [
    [jsonc, buildConfigTable],
    [json, buildConfigTable],
    [variantsOverridePath(), buildOverrideTable],
  ]
  for (const [path, build] of sources) {
    try {
      readStamped(path, build)
    } catch (error) {
      log(`variant prewarm skipped ${path} (${message(error)})`)
    }
  }
}

export function declaredFor(providerID, modelID, eventModel) {
  // 1. the runtime handed the model itself
  const fromEvent = variantNames(eventModel?.variants)
  if (fromEvent.length > 0) return fromEvent
  // 2. a deliberate per-machine override beats anything discovered from disk
  const fromOverride = variantsFromOverride(providerID, modelID)
  if (fromOverride) return fromOverride
  // 3. the OpenCode config on disk -- the source that actually carries these declarations on a
  //    live box AND the source the core validation reads. It is consulted before the catalog
  //    because the catalog (step 4) is a snapshot frozen at process start and does NOT track
  //    config edits: reading it first let this plugin admit a rung the core then rejected
  //    (measured: after narrowing glm-5.3 from five rungs to three on disk, the frozen catalog
  //    still held five and the plugin kept writing `medium`). Disk and core must stay same-sourced.
  const fromConfig = variantsFromOpencodeConfig(providerID, modelID)
  if (fromConfig) return fromConfig
  // 4. the runtime catalogs (ctx.model.list / ctx.provider.list), last, as a fallback for models
  //    the config does not name.
  const fromCatalog = variantTable.get(`${providerID}/${modelID}`)
  if (fromCatalog && fromCatalog.length > 0) return fromCatalog
  return null
}

function rung(tier) {
  return typeof tier === "string" ? LADDER.indexOf(tier) : -1
}

/**
 * Map a verdict onto the rungs the model actually declares.
 *
 * Direction is UP: an under-provisioned tier silently degrades the answer, an over-provisioned
 * one only costs tokens the user can see. Exact match wins; otherwise the lowest declared rung at
 * or above the verdict; only when nothing is at or above does it take the highest declared rung
 * (the smallest downgrade available). An off-ladder verdict keeps the lowest declared rung.
 */
export function clampTier(tier, declared) {
  if (!Array.isArray(declared) || declared.length === 0) return undefined
  const onLadder = declared
    .map((name) => ({ name, at: rung(name) }))
    .filter((entry) => entry.at >= 0)
  // 声明的档位一个都不在梯子上（["auto"] / ["none"] / 自定义标签）：没有可写的东西，返回 ""
  // （与 lowestVariant 同口径 = 不写 variant）。以前返回 declared[0]，等于把一个梯子外的词写进
  // variant，核心侧随即拒掉，本轮静默地按无 variant 跑。
  if (onLadder.length === 0) return ""
  // 精确命中只在 `want` 本身是梯内档位时成立。`declared` 里可能混着梯外词（auto / 自定义标签），
  // 旧实现只要 `declared.includes(tier)` 就原样返回，于是 clampTier("auto", ["auto","low"]) 把
  // "auto" 写进 variant，核心侧拒掉 → 本轮静默地没有 variant。梯外词一律落到下面的最低档。
  if (onLadder.some((entry) => entry.name === tier)) return tier
  const want = rung(tier)
  // 梯子外的判定（off-ladder verdict）落到最低的声明档位。取 onLadder[0]（梯子内的最低档），
  // 不再取 declared[0]——后者有可能是个梯子外的词（声明顺序靠前的 ["auto", ...]），写进去核心侧会拒。
  if (want < 0) return onLadder[0].name
  const atOrAbove = onLadder.filter((entry) => entry.at >= want).sort((a, b) => a.at - b.at)
  if (atOrAbove.length > 0) return atOrAbove[0].name
  return onLadder.reduce((best, entry) => (entry.at > best.at ? entry : best)).name
}

/**
 * The lowest declared rung on the ladder -- the pin for the judge's own hop on the session model.
 * The judge emits one 64-token JSON line, so spending a high reasoning rung on it only buys
 * latency and money, and pinning the judge to its own lowest rung also shrinks the self-rating
 * bias when the judge IS the session model. An off-ladder declaration is ignored; no declared
 * rung (or none on the ladder) means no variant field at all, which keeps the pre-inherit body.
 */
export function lowestVariant(declared) {
  if (!Array.isArray(declared) || declared.length === 0) return ""
  const onLadder = declared
    .map((name) => ({ name, at: rung(name) }))
    .filter((entry) => entry.at >= 0)
  if (onLadder.length === 0) return ""
  return onLadder.reduce((best, entry) => (entry.at < best.at ? entry : best)).name
}

/* ---------------------------------------------------------------------------------------------
 * Agent model roles -- ctx.storage 的 models.v1
 *
 *   { "roles": { "router": "example/deepseek-v4-pro", "rt-deep": "", "rt-visual": "example/flash" } }
 *
 * The agent markdown files carry no `model:` line; models.v1 is the one place a role's model is
 * written, and 设置 → Router 是唯一编辑入口. Three guards, in the order they run:
 *
 *   1. the id must be `router` or `rt-*`. An entry for `build` (or any agent the user owns) is
 *      ignored -- this plugin rewrites its own kit and nothing else;
 *   2. "" and "inherit" mean "leave it alone", so a half-filled map cannot strand an agent;
 *   3. `<provider>/<model>` must appear in the model inventory -- ctx.model.list, ctx.provider.list,
 *      or the OpenCode config on disk (on 2.x both catalogs are often empty and the config is the
 *      inventory the runtime actually loads). A typo is skipped with one warning: writing a model
 *      that does not resolve breaks every session that agent starts, which is far worse than the
 *      role keeping its old model.
 *
 * The binding call itself is attempted twice (setup, then the first prompt) because on 2.x the
 * agent registry is often not populated yet at setup time -- the same measurement that produced
 * the two-attempt pattern in 1.5.x. Both attempts are detached from startup and from the turn:
 * neither the load nor the request may wait on this. `ROUTER_KIT_T_AGENT_MODELS=0` turns the
 * whole feature off before the role map is even read.
 * ------------------------------------------------------------------------------------------- */
const ROUTER_AGENT_ID = "router"
const WORKER_AGENT_PREFIX = "rt-"
const FIXED_VARIANT_WORKERS = new Set(['rt-advisor', 'rt-scout', 'rt-builder', 'rt-verifier'])
/** Values that mean "keep whatever this agent already has". */
const INHERIT_VALUES = new Set(["", "inherit"])

/** True for the agents this kit owns -- the only ones it is allowed to rewrite. */
export function isKitAgentID(agentID) {
  const id = String(agentID ?? "").trim()
  return id === ROUTER_AGENT_ID || id.startsWith(WORKER_AGENT_PREFIX)
}

/** 角色表所在处的说明性字符串，只用于日志与 RPC 回显 —— 值本身在 storage。 */
const agentModelsPath = () => "storage:models.v1"

/** `example/deepseek-v4-pro` -> { providerID, id }; anything without one slash and two halves -> null. */
export function parseModelRef(value) {
  const ref = String(value ?? "").trim()
  const slash = ref.indexOf("/")
  if (slash < 1 || slash === ref.length - 1) return null
  const providerID = ref.slice(0, slash).trim()
  const id = ref.slice(slash + 1).trim()
  return providerID && id ? { providerID, id } : null
}

/** The role map, or an empty one. `models.v1` 没写过时是空表，这不是错误。 */
function loadAgentRoles() {
  return runtimeRoleMap && typeof runtimeRoleMap === "object" ? runtimeRoleMap : Object.create(null)
}

let roleConfig = { roles: {} }
let roleConfigRevision = 0
let workerVariantReadSequence = 0
function installRoleConfig(config) {
  roleConfigRevision++
  roleConfig = config ?? { roles: {} }
  runtimeRoleMap = config?.roles ?? null
}

function roleSelection(ctx, name) {
  const selection = agentSelectionByContext.get(ctx)
  return selection?.roles === runtimeRoleMap ? selection?.steps.get(name) : undefined
}

function roleBinding(ctx, name) {
  if (process.env.ROUTER_KIT_T_AGENT_MODELS?.trim() === '0') return '环境变量已关闭角色绑定'
  const bound = agentBoundRefs.get(name)
  const selection = roleSelection(ctx, name)
  if (selection?.state === 'refused' || selection?.state === 'pending') {
    return `${bound ? `插件绑定：${bound}；主模型` : '主模型'}${selection.state === 'pending' ? '待确认' : '不可用'}：${selection.reason}`
  }
  if (bound) return `插件绑定：${bound}`
  return INHERIT_VALUES.has(rolePrimary(loadAgentRoles()[name]).toLowerCase()) ? '跟随会话或 Agent 设置' : '未绑定（跟随会话模型）'
}

function __readModelMap(ctx) {
  const bindings = {}, bindingRefs = {}, roleStates = {}
  for (const [name] of INSPECT_ROLE_ROWS) {
    bindings[name] = roleBinding(ctx, name)
    const ref = agentBoundRefs.get(name)
    if (ref) bindingRefs[name] = parseModelRef(ref)
    const selection = roleSelection(ctx, name)
    roleStates[name] = selection ? { state: selection.state, reason: selection.reason } : ref
      ? { state: 'bound', reason: '' }
      : INHERIT_VALUES.has(rolePrimary(loadAgentRoles()[name]).toLowerCase())
        ? { state: 'inherit', reason: '跟随会话或 Agent 设置' }
        : { state: 'unbound', reason: '尚未绑定' }
  }
  const roles = Object.fromEntries(Object.entries(roleConfig.roles ?? {}).map(([name, primary]) => [name, { primary }]))
  const workerVariants = Object.fromEntries(Object.entries(roleConfig.workerVariants ?? {}).filter(([name, value]) => FIXED_VARIANT_WORKERS.has(name) && typeof value === 'string' && value.trim()).map(([name, value]) => [name, value.trim()]))
  return { path: agentModelsPath(), roles, bindings, bindingRefs, workerVariants, roleStates }
}

async function __writeModelMap(ctx, next, variants) {
  const stored = migrateRoleConfig(await ctx.storage.get('models.v1'))
  const current = { ...stored?.roles }
  for (const [name, entry] of Object.entries(next ?? {})) {
    if (!isKitAgentID(name)) throw Error('未知角色：' + name)
    if (!entry || Object.keys(entry).length !== 1 || typeof entry.primary !== 'string') throw Error('角色配置只接受主模型')
    const primary = entry.primary.trim()
    if (!INHERIT_VALUES.has(primary.toLowerCase()) && !parseModelRef(primary)) throw Error('主模型需要 provider/model 格式')
    current[name] = primary
  }
  const workerVariants = { ...stored?.workerVariants }
  for (const [name, value] of Object.entries(variants ?? {})) {
    if (!FIXED_VARIANT_WORKERS.has(name)) throw Error('未知 worker 角色：' + name)
    if (typeof value !== 'string') throw Error('worker 档位必须是字符串')
    if (value.trim()) workerVariants[name] = value.trim()
    else delete workerVariants[name]
  }
  const config = { ...stored, schemaVersion: 1, roles: current, workerVariants, importedAt: Date.now() }
  await ctx.storage.set('models.v1', config)
  if (Object.keys(next ?? {}).length) installRoleConfig(config)
  else { roleConfigRevision++; roleConfig = config }
}

async function refreshWorkerVariants(ctx) {
  if (!ctx?.storage?.get) return
  const revision = roleConfigRevision
  const sequence = ++workerVariantReadSequence
  try {
    const stored = await withTimeout(Promise.resolve().then(() => ctx.storage.get('models.v1')), 200, 'worker variants storage')
    if (revision !== roleConfigRevision || sequence !== workerVariantReadSequence) return
    roleConfig = { ...roleConfig, workerVariants: stored?.workerVariants ?? {} }
  } catch (error) {
    log(`worker variant storage unavailable (${message(error)})`)
  }
}

/* ---------------------------------------------------------------------------------------------
 * Primary model selection and opt-in diagnostic probe (never changes a binding).
 * ------------------------------------------------------------------------------------------- */
const AGENT_PROBE_TTL_MS = 300_000
const AGENT_PROBE_DEFAULT_MS = 2500
/** Bodies that mean "this model id does not exist here", not "your request body was wrong". */
const MODEL_GONE_TEXT =
  /model[_ -]?not[_ -]?found|no such model|unknown model|invalid model|does not exist|no available channel|unsupported model|not found[^.]*\bmodel\b|\bmodel\b[^.]*not found|模型不存在|模型不可用|无效的模型/i
/**
 * 429 bodies that mean "this account's quota is used up", not "you are going too fast". Measured
 * on a gateway: `{"code":"USAGE_LIMIT_EXCEEDED","message":"error: code=429
 * reason=\"DAILY_LIMIT_EXCEEDED\" message=\"daily usage limit exceeded\""}`.
 * A plain 429 without this text stays "unknown".
 */
const QUOTA_EXHAUSTED_TEXT =
  /USAGE_LIMIT_EXCEEDED|DAILY_LIMIT_EXCEEDED|insufficient_quota|quota[_ -]?(?:exceeded|exhausted)|exceeded (?:your )?(?:current )?quota|daily usage limit|usage limit exceeded|用量已用尽|额度已用尽|配额已用尽/i
const probeCache = new Map() // ref -> { at, verdict: { ok: boolean, kind, reason } }
const probeInflight = new Map() // ref -> Promise<verdict>, so two attempts share one request
const agentBoundRefs = new Map() // agentID -> ref this plugin actually wrote
let agentSelectionByContext = new WeakMap()
let modelNoticesByContext = new WeakMap()
const pendingRetries = new Map()

function agentProbeEnabled() {
  const raw = String(process.env.ROUTER_KIT_T_AGENT_PROBE ?? "").trim().toLowerCase()
  return raw === "1" || raw === "true" || raw === "on"
}

function agentProbeTimeoutMs() {
  const value = Number(String(process.env.ROUTER_KIT_T_AGENT_PROBE_MS ?? "").trim())
  return Number.isFinite(value) && value > 0 ? value : AGENT_PROBE_DEFAULT_MS
}

export function modelUnavailableText(role, ref, reason) {
  return `主模型不可用：角色 ${role}，模型 ${JSON.stringify(ref.slice(0, 200))}，原因：${reason}。请到 Router 设置页修改主模型，或改成「跟随会话」。`
}

function notifyModelUnavailable(ctx, sessionID, role, ref, reason) {
  if (!sessionID) return
  let seen = modelNoticesByContext.get(ctx)
  if (!seen) modelNoticesByContext.set(ctx, seen = new Set())
  const key = JSON.stringify([sessionID, role, ref, reason])
  if (seen.has(key)) return
  seen.add(key)
  const text = modelUnavailableText(role, ref, reason)
  statusByContext.get(ctx)?.notice(sessionID, text)
  void Promise.resolve().then(() => ctx.session?.synthetic?.({ sessionID, text }))
    .catch(error => log(`agent models: unavailable notice failed (${message(error)})`))
}

/** baseURL + key for one provider, from the same two sources the judge key uses. Either may be "". */
function providerProbeEndpoint(providerID) {
  const spec = readProviderSpecAnyWay(providerID).spec
  const options = spec !== null && typeof spec === "object" && typeof spec.options === "object" && spec.options !== null ? spec.options : {}
  let baseURL = ""
  for (const candidate of [options.baseURL, options.baseUrl, spec?.baseURL, spec?.baseUrl]) {
    if (typeof candidate === "string" && candidate.trim()) {
      baseURL = candidate.trim()
      break
    }
  }
  let key = keyFromProviderSpec(spec)
  if (!key) {
    const auth = readAuthDoc()
    if (auth !== null && typeof auth === "object" && !Array.isArray(auth)) key = keyFromEntry(auth[providerID])
  }
  return { baseURL, key }
}

/** status + body -> verdict. The body matters: a 400 or a 5xx without a model complaint is not fatal. */
export function probeVerdict(status, bodyText) {
  const text = String(bodyText ?? "")
  if (status >= 200 && status < 300) return { ok: true, kind: "ok", reason: `HTTP ${status}` }
  if (status === 401 || status === 403) return { ok: false, kind: "unavailable", reason: `HTTP ${status} (auth)` }
  if (status === 404) return { ok: false, kind: "unavailable", reason: "HTTP 404 (not found)" }
  if (status === 429 && QUOTA_EXHAUSTED_TEXT.test(text)) {
    return { ok: false, kind: "unavailable", reason: "HTTP 429 (quota exhausted)" }
  }
  if (status === 400 || (status >= 500 && status < 600)) {
    return MODEL_GONE_TEXT.test(text)
      ? { ok: false, kind: "unavailable", reason: `HTTP ${status} (model not available)` }
      : { ok: true, kind: "unknown", reason: `HTTP ${status} (not model-related)` }
  }
  if (status >= 500) return { ok: true, kind: "unknown", reason: `HTTP ${status}` }
  return { ok: true, kind: "unknown", reason: `HTTP ${status}` }
}

/**
 * POST one 16-token completion at the provider and classify the answer. Never throws, never logs a
 * key, never blocks a caller that forgot to await: an unexpected error is one "unknown" verdict.
 * `ok: true` means "may bind" -- it covers both a real 2xx and every inconclusive answer.
 */
export async function probeModelRef(ref) {
  const cached = probeCache.get(ref)
  if (cached && Date.now() - cached.at < AGENT_PROBE_TTL_MS) return cached.verdict
  const inflight = probeInflight.get(ref)
  if (inflight) return inflight

  const run = (async () => {
    const parsed = parseModelRef(ref)
    if (!parsed) return { ok: false, kind: "unavailable", reason: "not <provider>/<model>" }
    if (typeof globalThis.fetch !== "function") return { ok: true, kind: "unknown", reason: "no fetch in this runtime" }
    const { baseURL, key } = providerProbeEndpoint(parsed.providerID)
    if (!baseURL) return { ok: true, kind: "unknown", reason: `no baseURL for ${parsed.providerID}` }
    if (!key) return { ok: true, kind: "unknown", reason: `no key for ${parsed.providerID}` }
    const timeoutMs = agentProbeTimeoutMs()
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const response = await globalThis.fetch(completionsUrl(baseURL), {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
        body: JSON.stringify({
          model: parsed.id,
          messages: [{ role: "user", content: "ping" }],
          max_tokens: 16,
          stream: false,
        }),
        signal: controller.signal,
      })
      let body = ""
      try {
        // A test double may only expose json(); a body is a bonus, never a requirement.
        body = typeof response?.text === "function" ? await response.text() : ""
        if (!body && typeof response?.json === "function") body = JSON.stringify(await response.json())
      } catch {
        body = ""
      }
      return probeVerdict(Number(response?.status ?? 0), body)
    } catch (error) {
      const timedOut = error?.name === "AbortError" || error?.name === "TimeoutError"
      return {
        ok: true,
        kind: "unknown",
        reason: timedOut ? `timeout after ${timeoutMs}ms` : `network error (${message(error)})`,
      }
    } finally {
      clearTimeout(timer)
    }
  })()

  probeInflight.set(ref, run)
  try {
    const verdict = await run
    probeCache.set(ref, { at: Date.now(), verdict })
    return verdict
  } finally {
    probeInflight.delete(ref)
  }
}

function reportProbe(ref, verdict) {
  warnOnce(`agent-probe:${ref}:${verdict.kind}:${verdict.reason}`, `agent models: diagnostic probe ${ref}: ${verdict.reason}`)
}

function resolveAgentTargets(roles, available) {
  const targets = new Map()
  const unbound = new Map()
  const pending = new Map()
  const toProbe = agentProbeEnabled() ? new Set() : null
  for (const [role, value] of Object.entries(roles)) {
    const text = rolePrimary(value)
    if (INHERIT_VALUES.has(text.toLowerCase())) {
      unbound.set(role, { state: 'inherit', reason: '跟随会话或 Agent 设置' })
      continue
    }
    const parsed = parseModelRef(text)
    if (!parsed) {
      unbound.set(role, { state: 'refused', ref: text, reason: '格式错误（需要 provider/model）' })
      continue
    }
    const ref = `${parsed.providerID}/${parsed.id}`
    if (!available.has(ref)) {
      if (declaredModelRef(ref)) pending.set(role, { state: 'pending', ref, reason: '配置声明但 runtime 未确认' })
      else unbound.set(role, { state: 'refused', ref, reason: '配置未声明' })
      continue
    }
    toProbe?.add(ref)
    targets.set(role, { ...parsed, ref })
  }

  if (toProbe?.size) {
    void Promise.allSettled([...toProbe].map(async ref => reportProbe(ref, await probeModelRef(ref))))
  }

  return { targets, unbound, pending }
}

/**
 * Every model the runtime can actually resolve. Two runtime sources plus a disk fallback, because
 * none of them is a superset: the two catalogs are location-scoped, and on 2.x both are frequently
 * empty (the same condition that makes the variant sources fall back to disk) while the OpenCode
 * config on disk is the very inventory the runtime loads. A model named nowhere is never written.
 * The config inventory is consulted ONLY when both runtime sources came back empty -- a provider
 * declared in opencode.jsonc is not proof the server loaded it. Listed per attempt on purpose: the
 * set is only needed twice per process, and a stale cache here would be a stale permission to write
 * a model that no longer exists.
 */
async function availableModelRefs(ctx) {
  const refs = new Set()
  let modelCount = 0, providerCount = 0
  const providerNames = new Set()
  try {
    const listed = await settleWithin(ctx?.model?.list?.(), 4000)
    const models = Array.isArray(listed) ? listed : (listed?.data ?? [])
    modelCount = models.length
    for (const model of models) {
      if (model?.enabled === false) continue
      const providerID = String(model?.providerID ?? "")
      if (providerID) providerNames.add(providerID)
      const modelID = String(model?.id ?? model?.modelID ?? "")
      if (providerID && modelID) refs.add(`${providerID}/${modelID}`)
    }
  } catch (error) {
    log(`agent models: model list unavailable (${message(error)}) -- continuing with the other sources`)
  }
  try {
    const providers = await settleWithin(ctx?.provider?.list?.(), 4000)
    const records = Array.isArray(providers) ? providers : (providers?.data ?? [])
    providerCount = records.length
    for (const record of records) {
      // 2.4.1 顶层 record.id；兼容 record.provider.id / record.info.id（同 ensureCatalog）。
      const providerID = String(record?.id ?? record?.provider?.id ?? record?.info?.id ?? "")
      if (!providerID) continue
      providerNames.add(providerID)
      const catalog = record?.models
      const entries = catalog instanceof Map ? [...catalog.entries()] : Object.entries(catalog ?? {})
      for (const [key, model] of entries) {
        if (model?.enabled === false) continue
        const modelID = String(model?.id ?? key ?? model?.modelID ?? "")
        if (modelID) refs.add(`${providerID}/${modelID}`)
      }
    }
  } catch (error) {
    log(`agent models: provider list unavailable (${message(error)}) -- continuing with the other sources`)
  }
  log(`agent models: model.list=${modelCount} provider.list=${providerCount} providers=${JSON.stringify([...providerNames])} available refs=${refs.size}`)
  return refs
}

function cancelPendingRetry(ctx) {
  const retry = pendingRetries.get(ctx)
  if (!retry) return
  clearTimeout(retry.timer)
  clearTimeout(retry.deadline)
  pendingRetries.delete(ctx)
}

function observeModelSelection(ctx, sessionID, roleFilter) {
  const selection = agentSelectionByContext.get(ctx)
  if (!sessionID || !selection || selection.roles !== runtimeRoleMap) return
  for (const [role, step] of selection.steps) {
    if (roleFilter && role !== roleFilter) continue
    if (step.state === 'refused') notifyModelUnavailable(ctx, sessionID, role, step.ref, step.noticeReason ?? step.reason)
    if (step.state === 'pending') pendingRetries.get(ctx)?.sessions.set(JSON.stringify([sessionID, role]), [sessionID, role, step.ref])
  }
}

const pendingUnavailable = step => ({ ...step, state: 'refused', reason: '已声明，但重试结束后仍不在运行时清单' })

function exhaustPendingRetry(ctx, retry, detail) {
  retry.exhausted = true
  clearTimeout(retry.timer)
  clearTimeout(retry.deadline)
  const selection = agentSelectionByContext.get(ctx)
  if (!selection || selection.roles !== runtimeRoleMap) return
  for (const [role, step] of selection.steps) {
    if (step.state !== 'pending') continue
    log(`agent models: role=${role} pending(declared, runtime not yet listed; ${detail})`)
    selection.steps.set(role, pendingUnavailable(step))
  }
  for (const [sessionID, role, ref] of retry.sessions.values()) {
    const step = selection.steps.get(role)
    if (step?.ref === ref && step.state === 'refused') notifyModelUnavailable(ctx, sessionID, role, ref, step.reason)
  }
  retry.sessions.clear()
}

function schedulePendingRetry(ctx, pending) {
  if (!pending.size) { cancelPendingRetry(ctx); return }
  const signature = JSON.stringify([...pending].map(([role, step]) => [role, step.ref]))
  let retry = pendingRetries.get(ctx)
  const previousSessions = retry?.sessions
  if (retry && retry.signature !== signature) { cancelPendingRetry(ctx); retry = null }
  if (process.env.ROUTER_KIT_T_PENDING_RETRY?.trim() === '0') return
  if (!retry) {
    const sessions = new Map([...(previousSessions ?? [])].filter(([, [, role, ref]]) => pending.get(role)?.ref === ref))
    retry = { signature, attempts: 0, exhausted: false, timer: null, deadline: null, sessions }
    pendingRetries.set(ctx, retry)
    retry.deadline = setTimeout(() => exhaustPendingRetry(ctx, retry, 'retry deadline'), 10000)
    retry.deadline.unref?.()
  }
  if (retry.exhausted) {
    const selection = agentSelectionByContext.get(ctx)
    for (const [role, step] of pending) selection.steps.set(role, pendingUnavailable(step))
    return
  }
  if (retry.timer) return
  if (retry.attempts >= 3) {
    exhaustPendingRetry(ctx, retry, 'retries exhausted')
    return
  }
  const configured = Number(process.env.ROUTER_KIT_T_PENDING_RETRY_MS)
  const delay = Number.isFinite(configured) && configured > 0 ? Math.min(configured, 2000) : 1500
  retry.timer = setTimeout(() => {
    retry.timer = null
    retry.attempts += 1
    log(`agent models: pending retry attempt=${retry.attempts}`)
    void bindAgentModels(ctx, 'pending retry', retry)
  }, delay)
  retry.timer.unref?.()
}

/** Registry entries come in a few shapes; the id we can `update()` with is whichever one matches. */
function registryIDs(entry) {
  const candidates = []
  const push = (value) => {
    const id = typeof value === "string" ? value.trim() : ""
    if (id && !candidates.includes(id)) candidates.push(id)
  }
  push(typeof entry === "string" ? entry : undefined)
  push(entry?.id)
  push(entry?.name)
  push(entry?.agent?.id)
  push(entry?.agent?.name)
  return candidates
}

const agentBindingTransforms = new WeakMap()

/** Release a transform registration when the host hands back a handle; best-effort and never throws. */
function releaseAgentBinding(ctx, binding) {
  if (!binding) return
  binding.released = true
  if (agentBindingTransforms.get(ctx) === binding) agentBindingTransforms.delete(ctx)
  const dispose = (registration) => {
    if (binding.disposed) return
    binding.disposed = true
    try {
      const result = registration && typeof registration.dispose === 'function' ? registration.dispose() : undefined
      Promise.resolve(result).catch(error => log(`agent models: releasing old transform failed (${message(error)})`))
    } catch (error) {
      log(`agent models: releasing old transform failed (${message(error)})`)
    }
  }
  if (binding.registration) dispose(binding.registration)
  else if (binding.registered) {
    Promise.resolve(binding.registered).then(registration => {
      if (binding.released) dispose(registration)
    }, () => {})
  }
}

function oldModelRef(draft) {
  const providerID = String(draft?.model?.providerID ?? "")
  const modelID = String(draft?.model?.id ?? draft?.model?.modelID ?? "")
  return providerID && modelID ? `${providerID}/${modelID}` : ""
}

/** Drop a draft's model the way the schema allows: delete first, then undefined. True when gone. */
function clearDraftModel(draft) {
  if (draft === null || typeof draft !== "object") return false
  try {
    delete draft.model
    if (oldModelRef(draft) === "") return true
  } catch {
    // A frozen draft falls through to the assignment below.
  }
  try {
    draft.model = undefined
    return oldModelRef(draft) === ""
  } catch {
    return false
  }
}

/**
 * Read the role map and push it into the agent registry. Return targets missing from the
 * registry so startup can retry after the host loads the agent definitions.
 */
export async function bindAgentModels(ctx, reason = "manual", retryToken = null, sessionID = "", roleFilter) {
  try {
    if (String(process.env.ROUTER_KIT_T_AGENT_MODELS ?? "").trim() === "0") {
      log(`agent models: disabled (ROUTER_KIT_T_AGENT_MODELS=0) -- ${reason} attempt skipped, role map not read`)
      return
    }
    const roles = loadAgentRoles()
    const kitRoles = Object.create(null)
    let roleCount = 0
    for (const [role, value] of Object.entries(roles)) {
      if (!isKitAgentID(role)) {
        log(`agent models: role=${role} value=${JSON.stringify(value)} skipped (not a router-kit agent)`)
        continue
      }
      kitRoles[role] = value
      roleCount += 1
    }
    if (roleCount === 0) {
      log(`agent models: no role to bind in ${agentModelsPath()} (${reason})`)
      return
    }
    const available = await availableModelRefs(ctx)
    if (roles !== runtimeRoleMap || (retryToken && (pendingRetries.get(ctx) !== retryToken || retryToken.exhausted))) return // 旧绑定不得覆盖新配置或超时后的状态
    const { targets, unbound, pending } = resolveAgentTargets(kitRoles, available)
    agentSelectionByContext.set(ctx, { roles, steps: new Map([...unbound, ...pending]) })
    for (const [role, step] of pending) {
      log(`agent models: role=${role} pending(declared, runtime not yet listed) ref=${step.ref}`)
    }
    schedulePendingRetry(ctx, pending)
    for (const [role, step] of unbound) {
      if (step.state === 'inherit') {
        log(`agent models: role=${role} follows the session model (inherit)`)
        continue
      }
      if (step.reason === '配置未声明') step.noticeReason = '不在运行时清单，配置也未声明'
      log(`agent models: role=${role} refused(${step.reason}) ref=${JSON.stringify(step.ref)}`)
    }
    observeModelSelection(ctx, sessionID, roleFilter)
    if (typeof ctx?.agent?.transform !== "function") {
      log(`agent models: ctx.agent.transform is unavailable (${reason}) -- nothing bound`)
      return
    }
    if (targets.size === 0) {
      log(`agent models: no requested model is available (${reason}) -- nothing bound`)
    }

    const state = { targets, unbound, seen: new Set(), bound: 0, cleared: 0, applied: false }
    let binding = agentBindingTransforms.get(ctx)
    const targetRows = [...targets.entries()].map(([id, target]) => [id, target.ref]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    const unboundRows = [...unbound.keys()].sort()
    const configSignature = JSON.stringify(roleConfig.roles ?? {})
    const targetSignature = JSON.stringify([configSignature, targetRows, unboundRows])
    const apply = (editor) => {
      if (binding.released) return
      binding.state.applied = true
      const { targets, unbound, seen } = binding.state
      const listed = typeof editor?.list === "function" ? editor.list() : []
      for (const entry of Array.isArray(listed) ? listed : []) {
        const ids = registryIDs(entry)
        const agentID = ids.find((id) => targets.has(id) || unbound.has(id))
        if (!agentID) continue
        if (!targets.has(agentID)) {
          seen.add(agentID)
          // No usable primary. Undo our own earlier write; a model the
          // user set themselves is never touched, and a role we never wrote is not even updated.
          const mine = agentBoundRefs.get(agentID)
          if (!mine) continue
          try {
            editor.update(agentID, (draft) => {
              const before = oldModelRef(draft)
              if (before !== mine) {
                log(`agent models: role=${agentID} old=${before || "(none)"} left as is (not the ref this plugin wrote)`)
                return
              }
              if (!clearDraftModel(draft)) {
                log(`agent models: role=${agentID} old=${before} could not be unset -- it keeps that model`)
                return
              }
              agentBoundRefs.delete(agentID)
              binding.state.cleared += 1
              log(`agent models: role=${agentID} old=${before} new=(inherit) unbound -- the agent follows the session model`)
            })
          } catch (error) {
            log(`agent models: role=${agentID} unbind failed (${message(error)}) -- skipped`)
          }
          continue
        }
        const target = targets.get(agentID)
        try {
          editor.update(agentID, (draft) => {
            const before = oldModelRef(draft)
            if (before === target.ref) {
              agentBoundRefs.set(agentID, target.ref)
              log(`agent models: role=${agentID} old=${before} new=${target.ref} skipped (already bound)`)
              return
            }
            draft.model = { providerID: target.providerID, id: target.id }
            agentBoundRefs.set(agentID, target.ref)
            binding.state.bound += 1
            log(`agent models: role=${agentID} old=${before || "(none)"} new=${target.ref} bound`)
          })
          seen.add(agentID)
        } catch (error) {
          // One stubborn agent must not cost the other roles their binding.
          log(`agent models: role=${agentID} update failed (${message(error)}) -- skipped`)
        }
      }
    }
    // Reuse only a registration that already confirmed every target and still describes the same
    // configuration/targets. Any other attempt releases the old registration and registers a fresh
    // transform, so a registry rebuilt after an empty start replays the targets instead of retaining
    // a stale callback (and repeated unchanged dispatches still leave exactly one transform).
    const confirmedBefore = Boolean(binding && typeof ctx.agent.list === 'function' && binding.confirmed === true && binding.targetSignature === targetSignature)
    if (confirmedBefore) {
      binding.state = state
      binding.confirmedSignature = undefined
    } else {
      if (binding) releaseAgentBinding(ctx, binding)
      binding = { state, targetSignature, confirmed: false, released: false, registration: null }
      agentBindingTransforms.set(ctx, binding)
      binding.registered = Promise.resolve().then(() => ctx.agent.transform(apply)).then(registration => {
        binding.registration = registration
        return registration
      }).catch(error => {
        if (agentBindingTransforms.get(ctx) === binding) agentBindingTransforms.delete(ctx)
        throw error
      })
      binding.confirmedSignature = undefined
    }
    try {
      await withTimeout(binding.registered, 5000, 'agent transform registration')
    } catch (error) {
      throw error
    }

    // OpenCode 2.x 在下次读取注册表时才回放 transform，注册成功不等于已写入。
    if (typeof ctx.agent.list === 'function') await withTimeout(Promise.resolve().then(() => ctx.agent.list()), 5000, 'agent registry read')
    let missing = [...targets.keys()].filter(role => !state.seen.has(role))
    if (confirmedBefore && !state.applied) missing = [] // host did not replay a still-confirmed registration
    else binding.confirmed = missing.length === 0
    for (const role of missing) {
      log(`agent models: role=${role} new=${targets.get(role).ref} skipped (agent not in the registry yet)`)
    }
    log(
      `agent models: attempt=${reason} bound=${state.bound}/${targets.size}${state.cleared > 0 ? ` unbound=${state.cleared}` : ""} from ${agentModelsPath()}`,
    )
    return missing
  } catch (error) {
    // A registry that refuses the transform, a half-built ctx, anything: the request path and
    // the routing decision stay exactly as they were. Keyed on the failure text, so the setup and
    // first-prompt attempts report one warning between them rather than two.
    warnOnce(`agent-models-failed:${message(error)}`, `agent models: ${reason} binding failed (${message(error)}) -- every agent keeps its own model`)
  }
}

function startAgentBinding(ctx) {
  const roles = runtimeRoleMap
  let missing, checking
  const started = bindAgentModels(ctx, 'setup').then(ids => { missing = ids })
  // 2.5.1 的 Markdown Agent 可能晚于插件注册。只为新出现的角色补绑，
  // 否则 transform 自己触发的 agent.updated 会导致不断追加 transform。
  async function checkRegistry() {
    const result = await settleWithin(ctx.agent.list(), 1000)
    const entries = Array.isArray(result) ? result : result?.data
    if (!Array.isArray(entries) || roles !== runtimeRoleMap) return false
    const ids = new Set(entries.flatMap(registryIDs))
    const ready = missing.filter(id => ids.has(id))
    if (!ready.length) return false
    missing = missing.filter(id => !ids.has(id))
    if (ready.some(id => !agentBoundRefs.has(id))) await bindAgentModels(ctx, 'registry ready')
    return true
  }
  async function refresh() {
    await started
    if (checking) return checking
    if (!missing?.length || roles !== runtimeRoleMap || typeof ctx.agent.list !== 'function') return false
    checking = checkRegistry().finally(() => { checking = undefined })
    return checking
  }
  return { started, refresh }
}

/** One candidate error field -> text. A body may arrive as an object; cap it so nothing balloons. */
function errorText(value) {
  if (typeof value === "string") return value
  if (value !== null && typeof value === "object") {
    try {
      return JSON.stringify(value).slice(0, 2000)
    } catch {
      return ""
    }
  }
  return ""
}

/* ---------------------------------------------------------------------------------------------
 * Retry backoff for network errors
 *
 * A refused/reset connection is the cheapest failure there is to survive: the request never
 * reached the model, so retrying after a pause is safe and usually enough. The host retries on its
 * own schedule (observed 10 attempts in a row with no pause), which burns the whole budget in a
 * second against a gateway that is still booting. This hook only widens the pause between those
 * attempts; every other error is left to the host untouched.
 *
 * `error` here carries no code/status/errno at all (measured: { type: "provider.transport",
 * message: "ECONNREFUSED: ..." }), so the message text is the only signal available.
 * ------------------------------------------------------------------------------------------- */
const RETRY_NETWORK_RE = /ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|socket hang up/i
const RETRY_BASE_DEFAULT_MS = 5000
const RETRY_CAP_DEFAULT_MS = 20000

function retryEnvInt(name, fallback) {
  const raw = String(process.env[name] ?? "").trim()
  if (raw === "") return fallback
  const value = Number(raw)
  if (!Number.isFinite(value) || value <= 0) return fallback
  return Math.floor(value)
}

const retryBaseMs = () => retryEnvInt("ROUTER_KIT_T_RETRY_BASE_MS", RETRY_BASE_DEFAULT_MS)
const retryCapMs = () => retryEnvInt("ROUTER_KIT_T_RETRY_CAP_MS", RETRY_CAP_DEFAULT_MS)

/** `ROUTER_KIT_T_RETRY_BACKOFF=0` turns the pause off; anything else (including unset) keeps it. */
export function retryBackoffEnabled() {
  return String(process.env.ROUTER_KIT_T_RETRY_BACKOFF ?? "").trim() !== "0"
}

/** clamp(base * 2^(attempt-1), base, cap), attempt counted from 1. */
export function retryDelayMs(attempt) {
  const base = retryBaseMs()
  const cap = retryCapMs()
  const step = Math.max(1, Math.floor(Number(attempt) || 1)) - 1
  const value = base * 2 ** Math.min(step, 30)
  return Math.min(Math.max(value, base), cap)
}

/** True when `error` is the transport-shaped network failure this hook covers. */
export function isNetworkTransportError(error) {
  const type = String(error?.type ?? "")
  // The host sends `provider.transport` for these; a missing type is tolerated (the message is the
  // only reliable signal), but any other explicit type is not ours.
  if (type && type !== "provider.transport") return false
  const text = [error?.message, error?.code].map(errorText).filter((part) => part).join(" ")
  return RETRY_NETWORK_RE.test(text)
}

/**
 * One retry decision. Returns true when it rewrote `event.decision`; anything else (other error
 * kinds, backoff off, a malformed event) returns false and leaves the host's default in place.
 */
export function handleRetry(event) {
  if (!retryBackoffEnabled()) return false
  if (!event || typeof event !== "object") return false
  if (!isNetworkTransportError(event?.error)) return false
  const attempt = Math.max(1, Math.floor(Number(event?.attempt) || 1))
  const delay = retryDelayMs(attempt)
  event.decision = { retry: true, delay }
  log(`retry backoff session=${String(event?.sessionID ?? "")} attempt=${attempt} delay=${delay}`)
  return true
}

/** Network backoff is independent of the notice path; only the host decides non-network retries. */
async function registerAgentRetry(ctx) {
  if (typeof ctx?.session?.hook !== "function") return
  try {
    await ctx.session.hook("retry", (event) => {
      try {
        handleRetry(event)
      } catch (error) {
        log(`retry backoff failed (${message(error)})`)
      }
      try {
        const agentID = String(event?.agent ?? "").trim()
        if (!isKitAgentID(agentID)) return
        const model = event?.model ?? {}
        const ref = `${String(model.providerID ?? "")}/${String(model.id ?? model.modelID ?? "")}`
        if (!ref || ref === "/") return
        const bound = agentBoundRefs.get(agentID)
        // Only a failure of the ref this plugin wrote is ours to act on; a user-picked model is not.
        if (!bound || bound !== ref) return
        const error = event?.error ?? {}
        if (isNetworkTransportError(error) || error?.type === "provider.transport" || /timeout|timed out/i.test(String(error?.message ?? "")) || /timeout/i.test(String(error?.name ?? ""))) return
        const status = Number(error?.status ?? error?.statusCode ?? 0)
        // Only the fields the AI.Error actually exposes: message / code getters and the nested
        // reason.body. `error.body` and `error.response.body` do not exist on the host object.
        const text = [error?.message, error?.code, error?.reason?.body]
          .map(errorText)
          .filter((part) => part)
          .join(" ")
        const verdict = probeVerdict(status, text)
        if (verdict.kind === "unavailable") notifyModelUnavailable(ctx, String(event?.sessionID ?? ""), agentID, ref, verdict.reason)
      } catch (error) {
        log(`agent models: retry notice failed (${message(error)})`)
      }
    })
    log("hook registered: retry (network backoff, model notice)")
  } catch (error) {
    log(`agent retry registration failed (${message(error)})`)
  }
}

/* ---------------------------------------------------------------------------------------------
 * Same-session repair after a network failure
 *
 * A worker that dies on ECONNREFUSED mid-task leaves its partial work on disk and its history in
 * the session; the host does not resume it. Re-entering the same session with a short "you were
 * cut off, continue from where you stopped" prompt is enough to pick the work back up -- measured:
 * `ctx.session.prompt({ sessionID })` re-enters the old session with its full history.
 *
 * Scope is deliberately narrow:
 *   - only sessions this plugin dispatched (rt-* workers, per the in-flight ledger or the session
 *     record's agent), never the user's own chat;
 *   - only transport-shaped network errors, same signal as the retry pause;
 *   - one resume per session by default (ROUTER_KIT_T_REPAIR_MAX, 0 = off), and one at a time.
 * Every failure here is a log line: a broken repair must never touch a healthy session.
 * ------------------------------------------------------------------------------------------- */
const REPAIR_TEXT =
  "上一次执行因连接中断中止（不是你的错）。请从中断处继续：先核对磁盘上已完成的部分，不要重做已完成步骤；完成后按原格式回报。"
/**
 * sessionID -> { n: resumes already spent, at: last failure seen }. In-process only, and bounded:
 * a long-lived host sees every session once, so entries are dropped after 30 min without a new
 * failure and the map is capped at 500 (oldest evicted first). Both are env-overridable.
 */
const repairCounts = new Map()
const REPAIR_TTL_DEFAULT_MS = 30 * 60 * 1000
const REPAIR_MAX_ENTRIES_DEFAULT = 500
/** sessionIDs with a resume in flight -- a second failed event for the same session must not stack. */
const repairRunning = new Set()

/** Positive integer from env, or `fallback` when unset / unparsable / <= 0. */
function envPositiveInt(name, fallback) {
  const raw = String(process.env[name] ?? "").trim()
  if (raw === "") return fallback
  const value = Number(raw)
  if (!Number.isFinite(value) || value <= 0) return fallback
  return Math.floor(value)
}

const repairTtlMs = () => envPositiveInt("ROUTER_KIT_T_REPAIR_TTL_MS", REPAIR_TTL_DEFAULT_MS)
const repairMaxEntries = () => envPositiveInt("ROUTER_KIT_T_REPAIR_MAX_ENTRIES", REPAIR_MAX_ENTRIES_DEFAULT)

/** Resumes spent for `sessionID`, refreshing its timestamp in the same breath. */
function noteRepairFailure(sessionID) {
  const now = Date.now()
  const entry = repairCounts.get(sessionID)
  if (!entry) {
    repairCounts.set(sessionID, { n: 0, at: now })
    return 0
  }
  entry.at = now
  return Number(entry.n) || 0
}

/**
 * Drop entries idle longer than the TTL, then evict the oldest until the map fits the cap.
 * Runs on the same 60 s beat as the in-flight sweep; returns how many entries were dropped.
 */
function sweepRepairCounts(now = Date.now()) {
  if (repairCounts.size === 0) return 0
  const ttl = repairTtlMs()
  let removed = 0
  for (const [sessionID, entry] of repairCounts) {
    const at = Number(entry?.at ?? 0)
    if (!Number.isFinite(at) || now - at >= ttl) {
      repairCounts.delete(sessionID)
      removed += 1
    }
  }
  const cap = repairMaxEntries()
  if (repairCounts.size > cap) {
    const oldestFirst = [...repairCounts.entries()].sort(
      (left, right) => Number(left[1]?.at ?? 0) - Number(right[1]?.at ?? 0),
    )
    for (const [sessionID] of oldestFirst) {
      if (repairCounts.size <= cap) break
      repairCounts.delete(sessionID)
      removed += 1
    }
  }
  return removed
}

/** How many resumes one session gets. Default 1; 0 turns the feature off; a bad value falls back. */
function repairMax() {
  const raw = String(process.env.ROUTER_KIT_T_REPAIR_MAX ?? "").trim()
  if (raw === "") return 1
  const value = Number(raw)
  if (!Number.isFinite(value) || value < 0) return 1
  return Math.floor(value)
}

/** Agent id of a session, from the fields the host actually exposes; "" when unknown. */
function sessionAgentOf(session) {
  const agent = session?.agent
  const candidates = [agent?.id, agent?.name, session?.agentID, session?.agentId, typeof agent === "string" ? agent : ""]
  for (const candidate of candidates) {
    const value = String(candidate ?? "").trim()
    if (value) return value
  }
  return ""
}

/** True only for a session this plugin dispatched: ledger record first, session record second. */
async function isKitChildSession(ctx, sessionID, session) {
  const record = inflight.get(sessionID)
  if (record && String(record.agent ?? "").startsWith(WORKER_AGENT_PREFIX)) return true
  const agent = sessionAgentOf(session)
  if (agent.startsWith(WORKER_AGENT_PREFIX)) return true
  return false
}

async function repairSession(ctx, data) {
  const sessionID = String(data?.sessionID ?? "")
  if (!sessionID) return
  if (repairRunning.has(sessionID)) return
  const max = repairMax()
  if (max <= 0) return
  repairRunning.add(sessionID)
  try {
    if (!isNetworkTransportError(data?.error)) return
    if (recoveryEnabled()) {
      // #22 自动修复不越权：不确定（unknown/未证停）、作废、未关联（无 taskKey）一律不自动续跑。
      const record = inflight.get(sessionID)
      if (!record || !record.taskKey || record.superseded === true || record.unknown === true || !recordStopConfirmed(record)) {
        log(`repair: session=${sessionID} blocked by recovery execution-right (missing/unconfirmed/superseded) -- not resumed`)
        return
      }
      const parent = String(record.parentSessionID ?? "")
      const supersededSameTask = [...inflight.values()].some((other) =>
        other && other !== record && String(other.parentSessionID ?? "") === parent &&
        String(other.taskKey ?? "") === String(record.taskKey) && other.superseded === true)
      if (supersededSameTask) {
        log(`repair: session=${sessionID} task=${record.taskKey} superseded -- not resumed`)
        return
      }
    }
    if (typeof ctx?.session?.get !== "function" || typeof ctx?.session?.prompt !== "function") return
    let session = null
    try {
      const query = Promise.resolve().then(() => ctx.session.get({ sessionID }))
      session = recoveryEnabled() ? await withTimeout(query, recoveryTimeoutMs(), "session.get") : await query
    } catch (error) {
      log(`repair: session.get failed session=${sessionID} (${message(error)}) -- not resumed`)
      return
    }
    if (!(await isKitChildSession(ctx, sessionID, session))) return
    const outcome = String(session?.outcome ?? "")
    if (outcome && outcome !== "failed") {
      if (outcome === "interrupted" && String(session?.reason ?? session?.error?.type ?? "") === "user") {
        log(`repair: session=${sessionID} interrupted by the user -- not resumed`)
      } else {
        log(`repair: session=${sessionID} outcome=${outcome} -- not resumed`)
      }
      return
    }
    const spent = noteRepairFailure(sessionID)
    if (spent >= max) {
      log(`repair: session=${sessionID} already resumed ${spent}/${max} -- cap reached, not resumed again`)
      return
    }
    repairCounts.set(sessionID, { n: spent + 1, at: Date.now() })
    await ctx.session.prompt({ sessionID, text: REPAIR_TEXT })
    log(`repair: session=${sessionID} resumed after network failure (${spent + 1}/${max})`)
  } catch (error) {
    log(`repair: session=${sessionID} resume failed (${message(error)})`)
  } finally {
    repairRunning.delete(sessionID)
  }
}

/**
 * Start the detached failed-session loop. Absent or throwing `ctx.event.subscribe` costs one
 * warning and nothing else -- the plugin keeps working on hosts without event delivery.
 */
async function registerRepairLoop(ctx, onAgentsUpdated) {
  const subscribe = ctx?.event?.subscribe
  if (typeof subscribe !== "function") {
    warnOnce("repair-no-subscribe", "repair: ctx.event.subscribe unavailable -- a cut-off worker is not resumed")
    return
  }
  let iterable = null
  try {
    iterable = await subscribe({ types: ["session.execution.failed", "agent.updated"] })
  } catch (error) {
    warnOnce(
      `repair-subscribe-failed`,
      `repair: ctx.event.subscribe failed (${message(error)}) -- a cut-off worker is not resumed`,
    )
    return
  }
  if (!iterable || typeof iterable[Symbol.asyncIterator] !== "function") {
    warnOnce("repair-no-iterable", "repair: event subscription is not async-iterable -- a cut-off worker is not resumed")
    return
  }
  void (async () => {
    try {
      for await (const item of iterable) {
        if (item?.type === 'agent.updated') {
          void onAgentsUpdated().catch(error => log(`agent models: registry refresh failed (${message(error)})`))
          continue
        }
        const data = item?.data ?? item ?? {}
        // Detached per event: one slow resume must not stall delivery of the next one.
        void repairSession(ctx, data).catch((error) => log(`repair: ${message(error)}`))
      }
    } catch (error) {
      log(`repair: event loop ended (${message(error)}) -- no further resumes this process`)
    }
  })()
  log("hook registered: session.execution.failed (same-session repair)")
}

/* ---------------------------------------------------------------------------------------------
 * New-work signal
 *
 * Used only by the short-message inherit rule. It looks for NEW material or NEW questions, not
 * for verbs: 改成 / 再 / 继续 / 然后 are continuations of the task in flight and must NOT count,
 * or every follow-up would be re-judged and the tier would churn (measured cause of 12 of 40
 * adjacent comparisons losing a rung in 1.5.x). A missed signal costs one judged turn; an
 * over-eager one only costs a judge call we were paying anyway -- so when in doubt, judge.
 * ------------------------------------------------------------------------------------------- */
const NEW_WORK_PATTERNS = [
  /```/, // pasted code
  /(?:^|\s)[A-Za-z]:[\\/]/, // Windows absolute path
  /(?:^|\s)\/(?:[\w.-]+\/)+/, // POSIX absolute path
  /[\w.-]+\/[\w./-]+\.[A-Za-z][\w]{0,4}\b/, // relative file name with an extension
  /[?？]/, // a question
  /\n/, // multi-line
  /怎么|什么|为什么|如何|哪|是否|能不能|可不可以|多少|几[点号]|吗|呢/,
  /解释|说明|分析一下|评估|审查|补全|补写|续写|帮我?查|排查|定位/,
  /\b(?:how|what|why|when|where|which|who|should|could|would|explain|describe|review|audit)\b/i,
  /(?:写|做|生成|实现|搭|建|加|新增)一?[个套份]/,
  /新任务|新建|另一个|另外|换个|下一个任务|\bnew task\b|\bstart over\b/i,
  /\bhard\b|太难|很难|复杂|困难|搞不定/i,
]

function looksLikeNewWork(text) {
  return NEW_WORK_PATTERNS.some((pattern) => pattern.test(text))
}

function isRetryOfPreviousTask(text, prevTask) {
  const normalize = (value) => String(value ?? "").toLowerCase().replace(/\s+/g, "").slice(0, 2000)
  const previous = normalize(prevTask)
  if (!previous) return false
  const current = normalize(text)
  return current.startsWith(previous) || /继续|接着|重试|再来|重新|再试|retry|again|redo|continue/.test(current.slice(0, 12))
}

/** Lowercased extension of a name/path, or "" when there is none. */
function extOf(value) {
  const s = String(value ?? "").trim()
  const dot = s.lastIndexOf(".")
  if (dot < 0 || dot === s.length - 1) return ""
  return s.slice(dot + 1).toLowerCase()
}

/** True when an attachment looks like an image, from a prompt event or a persisted message. */
function isImageMarker(value) {
  if (value === null || typeof value !== "object") return false
  const type = typeof value.type === "string" ? value.type.trim().toLowerCase() : ""
  if (type === "image") return true
  const mime = typeof value.mime === "string" ? value.mime.trim().toLowerCase() : ""
  if (mime.startsWith("image/")) return true
  const uri = typeof value.uri === "string" ? value.uri.trim().toLowerCase() : ""
  if (uri.startsWith("data:image/")) return true
  const media = typeof value.media === "string" ? value.media.trim().toLowerCase() : ""
  if (media.startsWith("data:image/")) return true
  // A file-shaped marker ({type:'file', name:'x.png'}) or a bare filename/path: only the extension
  // counts, so a .pdf/.txt is never mistaken for an image.
  for (const field of ["name", "filename", "path"]) {
    const name = typeof value[field] === "string" ? value[field] : ""
    if (IMAGE_EXTENSIONS.has(extOf(name))) return true
  }
  return false
}

export function turnHasImage(candidate) {
  if (candidate === null || typeof candidate !== "object") return false
  const lists = [candidate.files, candidate.parts, candidate.prompt?.files, candidate.prompt?.parts]
  for (const list of lists) {
    if (!Array.isArray(list)) continue
    if (list.some((entry) => isImageMarker(entry))) return true
  }
  return false
}

/* ---------------------------------------------------------------------------------------------
 * Judge call -- plain /chat/completions, no local service
 * ------------------------------------------------------------------------------------------- */
function clipForJudge(text) {
  const source = typeof text === "string" ? text : String(text ?? "")
  if (source.length <= JUDGE_MAX_CHARS) return source
  // Keep both ends: the ask usually sits at the end of a paste ("...why does this fail?").
  return `${source.slice(0, JUDGE_HEAD_CHARS)}\n…\n${source.slice(source.length - JUDGE_TAIL_CHARS)}`
}

/**
 * Every balanced `{...}` slice in `text`, each tagged with its nesting depth (0 = top level).
 * String literals are skipped so a `}` inside a value cannot end a slice early.
 */
function jsonObjectSpans(text) {
  const spans = []
  const stack = []
  let inString = false
  let escaped = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === "\\") escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      continue
    }
    if (ch === "{") stack.push(i)
    else if (ch === "}" && stack.length > 0) {
      spans.push({ start: stack.pop(), end: i, depth: stack.length })
    }
  }
  return spans
}

/**
 * The last parsable top-level object in the reply.
 *
 * The old greedy /\{[\s\S]*\}/ spanned from the FIRST brace to the LAST one, so a reply carrying
 * two objects, or a stray brace ahead of the real one, produced one unparsable slice and burned
 * the tier-only retry. Here each balanced slice is tried from the end backwards: top-level slices
 * first (that is the verdict), then nested ones (a preamble that never closes, e.g. "note { …").
 */
function lastJsonObject(raw) {
  const spans = jsonObjectSpans(raw)
  if (spans.length === 0) return null
  const ordered = [
    ...spans.filter((span) => span.depth === 0).sort((a, b) => b.end - a.end),
    ...spans.filter((span) => span.depth > 0).sort((a, b) => b.end - a.end),
  ]
  let fallback = ""
  for (const span of ordered) {
    const slice = raw.slice(span.start, span.end + 1)
    if (slice.length > fallback.length) fallback = slice
    try {
      return { ok: true, value: JSON.parse(slice) }
    } catch {
      // Not JSON after all (a prose brace): keep walking back.
    }
  }
  return { ok: false, slice: fallback }
}

export function parseVerdict(reply) {
  const raw = String(reply ?? "").trim()
  const found = lastJsonObject(raw)
  if (found === null) throw new Error(`judge reply has no JSON object: ${JSON.stringify(raw.slice(0, 80))}`)
  if (!found.ok) throw new Error(`judge reply JSON unparsable: ${JSON.stringify(found.slice.slice(0, 80))}`)
  const parsed = found.value
  const tier = typeof parsed?.tier === "string" ? parsed.tier.trim().toLowerCase() : ""
  if (!TIERS.includes(tier)) {
    throw new Error(`judge replied a tier outside ${TIERS.join("/")}: ${JSON.stringify(parsed?.tier)}`)
  }
  const type = typeof parsed?.type === "string" ? parsed.type.trim().toLowerCase() : ""
  return { tier, type }
}

/**
 * combineTier returns the tier verdict unchanged: the `type` leg no longer lifts the verdict by
 * default. The `type` field is still parsed, returned and logged so the leg stays observable, but
 * it does not participate in the combined tier (the 2026-11-28 full-corpus audit,
 * data\tier-bench\TYPE-LEG-ANALYSIS.md, showed it net-negative: 31 fires, 22 wrong, exact 77.4%
 * off vs 67.7% on).
 *
 * Fallback switch: ROUTER_KIT_T_TYPE_LEG=1 re-enables the old max() combination. The evidence is
 * 186 scored samples with only 6 in the xhigh band, so the live distribution may differ; the
 * switch keeps the old behaviour one env var away until that is settled.
 */
export function combineTier(tier, type) {
  if (String(process.env.ROUTER_KIT_T_TYPE_LEG ?? "").trim() === "1") {
    if (!Object.hasOwn(TYPE_TO_TIER, typeof type === "string" ? type : "")) return tier
    const fromType = TYPE_TO_TIER[type]
    return rung(fromType) > rung(tier) ? fromType : tier
  }
  return tier
}

function completionsUrl(baseUrl) {
  const trimmed = String(baseUrl ?? "").replace(/\/+$/, "")
  return /\/chat\/completions$/.test(trimmed) ? trimmed : `${trimmed}/chat/completions`
}

function extractContent(body) {
  const content = body?.choices?.[0]?.message?.content
  if (typeof content === "string") return content
  // Some gateways answer with content parts instead of a string.
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === "string" ? part : typeof part?.text === "string" ? part.text : ""))
      .join("")
  }
  return ""
}

/* ---------------------------------------------------------------------------------------------
 * Judge key
 *
 * Two sources, in order: the env var named by `keyEnv`, then the OpenCode auth store at
 * %USERPROFILE%\.local\share\opencode\auth.json -- the same fallback verify.ps1 and the README
 * already describe. The provider name is the part of `model` before the slash
 * (`example/deepseek-flash` -> `example`), and `key` / `apiKey` / `token` are tried in that order.
 *
 * The store is read behind an (mtime, size) stamp so a warm call costs one stat. A missing file
 * is remembered for a short while instead of forever: one stat per turn is fine, never noticing a
 * key installed mid-session is not.
 *
 * A key never reaches a log line, an error message or the state file. In particular a JSON.parse
 * error message quotes its input, so the warning below reports the failure without it.
 * ------------------------------------------------------------------------------------------- */
const AUTH_MISSING_TTL_MS = 30_000
let authCache = { path: "", mtimeMs: -1, size: -1, value: null, missingAt: 0 }

const authFilePath = () => {
  const overridden = String(process.env.ROUTER_KIT_AUTH_FILE ?? "").trim()
  return overridden || join(homeDir(), ".local", "share", "opencode", "auth.json")
}

/** `example/deepseek-flash` -> `example`; a model without a provider prefix has no auth entry. */
function providerOf(model) {
  const name = String(model ?? "").trim()
  const slash = name.indexOf("/")
  return slash > 0 ? name.slice(0, slash) : ""
}

function keyFromEntry(entry) {
  if (entry === null || typeof entry !== "object") return ""
  for (const field of ["key", "apiKey", "token"]) {
    const value = entry[field]
    if (typeof value === "string" && value.trim()) return value
  }
  return ""
}

/** Parsed auth store, or null. Never throws, never logs file content. */
function readAuthDoc() {
  const path = authFilePath()
  const now = Date.now()
  if (
    authCache.path === path &&
    authCache.value === null &&
    authCache.missingAt > 0 &&
    now - authCache.missingAt < AUTH_MISSING_TTL_MS
  ) {
    return null
  }
  let stamp
  try {
    stamp = statSync(path)
  } catch (error) {
    // A missing store is normal (no key stored yet) and stays silent.
    authCache = { path, mtimeMs: -1, size: -1, value: null, missingAt: now }
    if (error?.code !== "ENOENT") {
      warnOnce(`auth-stat:${path}`, `cannot stat ${path} (${error?.code ?? "unknown"}) -- judge key uses the env var only`)
    }
    return null
  }
  if (authCache.path === path && authCache.value !== null && authCache.mtimeMs === stamp.mtimeMs && authCache.size === stamp.size) {
    return authCache.value
  }
  let value = null
  try {
    value = JSON.parse(readFileSync(path, "utf8"))
  } catch (error) {
    warnOnce(`auth-parse:${path}`, `${path} is not usable (${error?.code ?? "invalid JSON"}) -- judge key uses the env var only`)
  }
  authCache = { path, mtimeMs: stamp.mtimeMs, size: stamp.size, value, missingAt: 0 }
  return value
}

/** False when ROUTER_KIT_T_ALLOW_CONFIG_KEY is "0" or "false" (case-insensitive). */
function allowConfigKey() {
  const v = String(process.env.ROUTER_KIT_T_ALLOW_CONFIG_KEY ?? "").trim()
  return v !== "0" && v.toLowerCase() !== "false"
}

/**
 * The `provider.<provider>` block from opencode.jsonc (then opencode.json), or null. Only the one
 * provider's block is looked up -- no other provider is ever touched -- and the key's value is
 * never logged, returned in an error, or otherwise surfaced here.
 */
function readOpencodeProviderSpec(provider) {
  if (!provider) return null
  for (const path of opencodeConfigPaths()) {
    let text
    try {
      text = readFileSync(path, "utf8")
    } catch (error) {
      continue
    }
    let parsed
    try {
      parsed = parseJsonc(text)
    } catch (error) {
      continue
    }
    const providers = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed.provider : null
    if (!providers || typeof providers !== "object" || Array.isArray(providers)) continue
    const spec = providers[provider]
    if (spec !== null && typeof spec === "object" && !Array.isArray(spec)) return spec
  }
  return null
}

/** 全局 opencode 配置路径：优先 jsonc，其次 json；都不存在时返回 jsonc 路径（用于新建）。 */
function opencodeConfigFile() {
  for (const name of ["opencode.jsonc", "opencode.json"]) {
    const p = join(opencodeDir(), name)
    try {
      if (existsSync(p)) return p
    } catch {
      // 探测失败就当这个候选不存在，继续下一个
    }
  }
  return join(opencodeDir(), "opencode.jsonc")
}

/** 读顶层 default_agent，缺配置与读取失败分别处理。 */
function readDefaultAgent() {
  const path = opencodeConfigFile()
  try {
    const text = readFileSync(path, "utf8").replace(/^\uFEFF/, "")
    const parsed = parseJsonc(text)
    const value =
      parsed && typeof parsed === "object" && typeof parsed.default_agent === "string"
        ? parsed.default_agent.trim()
        : ""
    return { value, path }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return { value: "", path }
  }
}

/**
 * 改顶层 default_agent。用文本级精确替换：
 * - 已有该键：替换值（保留原引号风格与缩进）
 * - 没有该键：在顶层 `{` 之后插入 `  "default_agent": "值",`
 * 三重自检（括号计数、引号偶数、diff ≤1 行）不通过就抛错不写。
 * 写前备份 <path>.bak-<时间戳>。
 */
function writeDefaultAgent(value) {
  const want = typeof value === "string" ? value.trim() : ""
  if (!want) throw new Error("default_agent 不能为空")
  if (!/^[A-Za-z0-9._-]+$/.test(want)) throw new Error(`default_agent 含非法字符：${want}`)
  const path = opencodeConfigFile()
  let text = ""
  try {
    text = readFileSync(path, "utf8")
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    text = "{\n}\n"
  }
  const previous = parseJsonc(text.replace(/^\uFEFF/, ''))
  if (previous.default_agent === want) return {value:want,path}
  const before = { curly: (text.match(/[{}]/g) ?? []).length, quote: (text.match(/"/g) ?? []).length }
  let next
  const existing = /("default_agent"\s*:\s*)"([^"]*)"/.exec(text)
  if (existing) {
    next = text.replace(existing[0], `${existing[1]}"${want}"`)
  } else {
    const brace = text.indexOf("{")
    if (brace < 0) throw new Error(`${path} 不是合法 JSONC（找不到顶层 {）`)
    next = `${text.slice(0, brace + 1)}"default_agent": "${want}"${Object.keys(previous).length ? ',' : ''}${text.slice(brace + 1)}`
  }
  const after = { curly: (next.match(/[{}]/g) ?? []).length, quote: (next.match(/"/g) ?? []).length }
  if (after.curly !== before.curly) throw new Error("写入会破坏花括号配平，已中止")
  // 引号奇偶按"增量"判定：配置文件注释里可能本来就有奇数个 `"`，绝对值判定会误伤。
  if ((after.quote - before.quote) % 2 !== 0) throw new Error("写入会产生奇数引号，已中止")
  // 行级差异：等长时逐行比对；插入一行时允许"唯一多出的那行"，其余必须逐行相同。
  const prevLines = text.split("\n")
  const nextLines = next.split("\n")
  let changed
  if (prevLines.length === nextLines.length) {
    changed = prevLines.filter((line, i) => line !== nextLines[i]).length
  } else if (nextLines.length === prevLines.length + 1) {
    let i = 0
    let j = 0
    let inserted = 0
    while (i < prevLines.length && j < nextLines.length) {
      if (prevLines[i] === nextLines[j]) {
        i += 1
        j += 1
        continue
      }
      inserted += 1
      j += 1
      if (inserted > 1) break
    }
    changed = inserted + (prevLines.length - i) + (nextLines.length - j)
  } else {
    changed = Math.abs(nextLines.length - prevLines.length) + 1
  }
  if (changed > 1) throw new Error(`写入影响 ${changed} 行，超过 1 行上限，已中止`)
  try {
    // 带 BOM 的配置在解析前剥掉 BOM，否则解析必然失败、写入被误判为非法。
    const result = parseJsonc(next.replace(/^\uFEFF/, ""))
    if (result.default_agent !== want) throw Error('未改到顶层 default_agent')
    delete result.default_agent
    delete previous.default_agent
    if (JSON.stringify(result) !== JSON.stringify(previous)) throw Error('只能修改顶层 default_agent')
  } catch (e) {
    throw new Error(`写入后 JSONC 不可解析：${e?.message ?? e}`)
  }
  const backupPath = existsSync(path) ? `${path}.bak-${Date.now()}` : ''
  if (backupPath) copyFileSync(path, backupPath)
  proxyWriteAtomic(path,next)
  return { value: want, path, backupPath }
}

/**
 * Runtime provider spec: built-in / dynamic providers (`opencode-go`, `opencode`, anything the host
 * registers from its own integrations) have no `provider.<id>` block in opencode.jsonc, so the only
 * place their baseURL and apiKey exist is the runtime the host itself uses. This cache holds those
 * in the SAME shape a jsonc provider block has (`options.baseURL` / `options.apiKey`), so the two
 * call sites below do not fork into a config path and a runtime path.
 *
 * Three sources, cheapest first, all inside `warmProviderRuntime`:
 *   1. `ctx.provider.list()` -- `{ location, data: [ProviderInfo] }`, baseURL/apiKey under `settings`;
 *   2. `ctx.provider.get(id)` -- for providers list() does not surface (the per-id fallback);
 *   3. `ctx.model.list()` -- `ModelInfo.settings` carries baseURL/apiKey for the provider that model
 *      belongs to; used only when 1 and 2 produced nothing for that provider.
 *
 * Reads are synchronous (callers are sync): a miss returns null and the caller has already been
 * given a chance to await `warmProviderRuntime` before asking.
 */
const providerRuntimeCache = new Map() // providerID -> { at, spec }
const PROVIDER_RUNTIME_TTL_MS = 30_000
let providerRuntimeFullWarmAt = 0
let providerRuntimeWarmNote = ""

/** ProviderInfo / ModelInfo -> the `{ options: { baseURL, apiKey } }` shape the config uses. */
function __runtimeSpecFromInfo(info) {
  if (!info || typeof info !== "object") return null
  const settings = info.settings && typeof info.settings === "object" ? info.settings : {}
  const baseURL =
    (typeof settings.baseURL === "string" && settings.baseURL.trim()) ||
    (typeof info.baseURL === "string" && info.baseURL.trim()) ||
    ""
  const apiKey =
    (typeof settings.apiKey === "string" && settings.apiKey.trim()) ||
    (typeof info.apiKey === "string" && info.apiKey.trim()) ||
    ""
  if (!baseURL && !apiKey) return null
  return { options: { baseURL, apiKey }, __runtime: true }
}

/** 等 promise 最多 ms 毫秒；超时返回 fallback，绝不把宿主挂住。 */
function settleWithin(promise, ms, fallback = null) {
  let timer = null
  return Promise.race([
    Promise.resolve(promise).catch(() => fallback),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(fallback), ms)
      if (typeof timer.unref === "function") timer.unref()
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

/**
 * Fill `providerRuntimeCache`. With `ids` it only touches those providers (and falls back to
 * `provider.get` for the ones list() did not surface); without it, it warms everything and is
 * skipped for 30 s after a full pass. Never throws: a dead source just means the jsonc path stays
 * the only one, which is the pre-existing behaviour.
 *
 * Every host call goes through `settleWithin`: when `ctx.provider.list()` simply never resolves
 * (observed), a bare `await` here hangs the `experimental.model.resolve` hook and takes the whole
 * session with it. A missing spec is a much cheaper failure than a wedged hook.
 */
async function warmProviderRuntime(ctx, ids = null) {
  const now = Date.now()
  const wanted = Array.isArray(ids)
    ? ids.map((id) => (typeof id === "string" ? id.trim() : "")).filter(Boolean)
    : []
  // 已满足就直接返回：绝大多数轮次走这条路径，0 次宿主调用。
  const satisfied = () =>
    wanted.length > 0 && wanted.every((id) => providerRuntimeCache.get(id)?.spec)
  if (wanted.length === 0) {
    if (now - providerRuntimeFullWarmAt < PROVIDER_RUNTIME_TTL_MS && providerRuntimeCache.size > 0) return
  } else if (satisfied()) {
    return
  }
  const note = []
  // 三个源按代价递增排列，每个源开始前都再看一眼 satisfied()：前一个源已经拿到需要的 spec 时，
  // 后面两个源（各自还有 3 s 超时）就整段不碰宿主。wanted 为空（全量预热）时 satisfied() 恒为
  // false，三个源照常全跑。
  if (!satisfied()) {
    try {
      const list = await settleWithin(ctx?.provider?.list?.() ?? Promise.resolve(null), 3000, null)
      const data = Array.isArray(list) ? list : Array.isArray(list?.data) ? list.data : []
      const seen = []
      for (const info of data) {
        // 同 ensureCatalog / availableModelRefs：2.4.1 顶层 id，兼容 record.provider.id / record.info.id。
        const id =
          typeof info?.id === "string"
            ? info.id
            : typeof info?.provider?.id === "string"
              ? info.provider.id
              : typeof info?.info?.id === "string"
                ? info.info.id
                : ""
        // 日志里报解出来的 id（旧形状也是真 id），不是每个形状都有顶层 id。
        seen.push(id || "?")
        if (!id) continue
        if (wanted.length && !wanted.includes(id)) continue
        providerRuntimeCache.set(id, { at: now, spec: __runtimeSpecFromInfo(info) })
      }
      note.push(`provider.list=${data.length}[${seen.join(",")}]`)
    } catch (error) {
      note.push(`provider.list failed: ${message(error)}`)
    }
  }
  // list() 只报"当前挂着的" provider；内置 / 动态的那家往往不在里面，逐个 get 兜住。
  if (!satisfied()) {
    const missing = wanted.filter((id) => !providerRuntimeCache.get(id)?.spec)
    for (const id of missing) {
      try {
        if (typeof ctx?.provider?.get !== "function") {
          note.push(`provider.get unavailable`)
          break
        }
        const got = await settleWithin(ctx.provider.get(id), 3000, null)
        const info = got && typeof got === "object" && "data" in got ? got.data : got
        const spec = __runtimeSpecFromInfo(info)
        if (spec) providerRuntimeCache.set(id, { at: now, spec })
        note.push(`provider.get(${id})=${spec ? `baseURL` : `no baseURL`}`)
      } catch (error) {
        note.push(`provider.get(${id}) failed: ${message(error)}`)
      }
    }
  }
  // 第三源：模型清单。ModelInfo.settings 带 baseURL/apiKey，provider 级来源全落空时用它。
  if (!satisfied()) {
    try {
      const models = await settleWithin(ctx?.model?.list?.() ?? Promise.resolve(null), 3000, null)
      const rows = Array.isArray(models) ? models : Array.isArray(models?.data) ? models.data : []
      let filled = 0
      for (const row of rows) {
        const providerID = typeof row?.providerID === "string" ? row.providerID.trim() : ""
        if (!providerID) continue
        if (wanted.length && !wanted.includes(providerID)) continue
        if (providerRuntimeCache.get(providerID)?.spec) continue
        const spec = __runtimeSpecFromInfo(row)
        if (!spec) continue
        providerRuntimeCache.set(providerID, { at: now, spec })
        filled += 1
      }
      if (filled) note.push(`model.list filled=${filled}`)
    } catch (error) {
      note.push(`model.list failed: ${message(error)}`)
    }
  }
  if (wanted.length === 0) providerRuntimeFullWarmAt = now
  const signature = note.join(" | ")
  if (signature && signature !== providerRuntimeWarmNote) {
    providerRuntimeWarmNote = signature
    log(`provider runtime warm: ${signature}${wanted.length ? ` wanted=${wanted.join(",")}` : ""}`)
  }
}

/**
 * jsonc first, runtime cache second. The returned `from` tells the caller whether the baseURL came
 * off disk or off the live host (the judge logs the second case, since that is the path that used to
 * throw before this fallback existed).
 */
function readProviderSpecAnyWay(providerID) {
  const fromConfig = readOpencodeProviderSpec(providerID)
  if (fromConfig) {
    const hasBase =
      (fromConfig.options &&
        typeof fromConfig.options === "object" &&
        typeof fromConfig.options.baseURL === "string" &&
        fromConfig.options.baseURL.trim()) ||
      (typeof fromConfig.baseURL === "string" && fromConfig.baseURL.trim()) ||
      ""
    if (hasBase) return { spec: fromConfig, from: "config" }
  }
  const cached = providerRuntimeCache.get(providerID)
  if (cached && cached.spec) return { spec: cached.spec, from: "runtime" }
  return { spec: fromConfig, from: fromConfig ? "config" : "none" }
}

/** Key from a provider block: options.{apiKey,api_key,key} first, then the block's own fields. */
function keyFromProviderSpec(spec) {
  if (spec === null || typeof spec !== "object") return ""
  const opts = spec.options
  if (opts !== null && typeof opts === "object" && !Array.isArray(opts)) {
    for (const field of ["apiKey", "api_key", "key"]) {
      const value = opts[field]
      if (typeof value === "string" && value.trim()) return value.trim()
    }
  }
  for (const field of ["apiKey", "api_key", "key"]) {
    const value = spec[field]
    if (typeof value === "string" && value.trim()) return value.trim()
  }
  return ""
}

/** The key the judge request carries -- empty string when no source has one. */
export function resolveJudgeKey(cfg, model = null) {
  const keyEnv = typeof cfg?.keyEnv === "string" ? cfg.keyEnv.trim() : ""
  const fromEnv = keyEnv ? process.env[keyEnv] ?? "" : ""
  if (typeof fromEnv === "string" && fromEnv.trim()) return fromEnv
  // `model` 是这一轮真正用的那个 ref（固定模型优先，其次会话模型），所以查 key 要查它的 provider，
  // 而不是 cfg.model 的。
  const ref = typeof model === "string" && model.trim() ? model : cfg?.model
  const provider = providerOf(ref)
  if (!provider) return ""
  const auth = readAuthDoc()
  if (auth !== null && typeof auth === "object" && !Array.isArray(auth)) {
    const fromAuth = keyFromEntry(auth[provider])
    if (fromAuth) return fromAuth
  }
  if (allowConfigKey()) {
    const spec = readOpencodeProviderSpec(provider)
    const fromConfigKey = spec ? keyFromProviderSpec(spec) : ""
    if (fromConfigKey) return fromConfigKey
  }
  // 内置 / 动态 provider（opencode-go、opencode）不在 opencode.jsonc 里：宿主自己就是拿这份
  // settings.apiKey 发请求的，这里照抄同一个值。不受 allowConfigKey 管——它不是配置里的 key。
  const runtimeKey = providerRuntimeCache.get(provider)?.spec
    ? keyFromProviderSpec(providerRuntimeCache.get(provider).spec)
    : ""
  if (runtimeKey) return runtimeKey
  return ""
}

/**
 * True when the OpenCode config declares that this model rejects the `temperature` parameter.
 *
 * Source: `provider.<pid>.models.<mid>.temperature` (this machine's opencode.jsonc writes exactly
 * that -- a model can carry `"temperature": false`, and the gateway answers such models with
 * `400 Unsupported parameter: 'temperature' is not supported with this model`). The 2.x nesting
 * `models.<mid>.options.temperature` is accepted too. Only an explicit `false` counts: a missing
 * key, an unreadable config or a non-object entry all return false, so deepseek-class models keep
 * the historical `temperature: 0` instead of silently losing a knob they do support.
 */
function modelRejectsTemperature(spec, modelID) {
  if (spec === null || typeof spec !== "object") return false
  const catalog = spec.models
  if (catalog === null || typeof catalog !== "object") return false
  const entries = Array.isArray(catalog)
    ? catalog.map((model, index) => [String(model?.id ?? model?.modelID ?? index), model])
    : Object.entries(catalog)
  for (const [key, model] of entries) {
    if (model === null || typeof model !== "object") continue
    const ids = [key, model.id, model.modelID, model.name].map((value) => String(value ?? "").trim())
    if (!ids.includes(modelID)) continue
    if (model.temperature === false) return true
    const opts = model.options
    if (opts !== null && typeof opts === "object" && opts.temperature === false) return true
    return false
  }
  return false
}

/**
 * `error.message` (≤200 chars, whitespace collapsed) and `error.param` from a failed gateway
 * response. Never the whole body, never a header, never the key -- this string ends up in a log
 * line and in the thrown error.
 */
async function gatewayErrorBody(response) {
  let payload = null
  try {
    if (typeof response?.json === "function") payload = await response.json()
    else if (typeof response?.text === "function") payload = JSON.parse(await response.text())
  } catch {
    // A non-JSON error page simply contributes no excerpt.
  }
  const error = payload?.error
  const raw = typeof error === "string" ? error : error?.message
  const detail = typeof raw === "string" ? raw.replace(/\s+/g, " ").trim().slice(0, 200) : ""
  const param = typeof error?.param === "string" ? error.param.trim() : ""
  return { detail, param }
}

/** A 400 that names `temperature` -- the one shape worth re-sending without the field. */
function isTemperatureRejection(error) {
  if (Number(error?.status) !== 400) return false
  const param = String(error?.param ?? "").trim().toLowerCase()
  if (param === "temperature") return true
  const text = String(error?.message ?? "").toLowerCase()
  return text.includes("temperature") && text.includes("not supported")
}

/**
 * `ROUTER_KIT_T_REASONING_EFFORT=0` turns the compatibility field off; anything else (including
 * unset) adds it. Some gateways only honour `reasoning_effort` (the OpenAI spelling) and ignore
 * `thinking`, so the judge sends both -- but a strict gateway 400s on the unknown key, which is
 * why the retry below exists and why the switch has to stay.
 */
function reasoningEffortEnabled() {
  return String(process.env.ROUTER_KIT_T_REASONING_EFFORT ?? "").trim() !== "0"
}

/**
 * A 400 that names `reasoning_effort` as rejected/unknown -- the mirror image of
 * isTemperatureRejection. The field name must appear: a bare "unknown field" complaint about
 * something else must not cost an extra request.
 */
function isReasoningEffortRejection(error) {
  if (Number(error?.status) !== 400) return false
  const param = String(error?.param ?? "").trim().toLowerCase().replace(/-/g, "_")
  if (param === "reasoning_effort") return true
  const text = String(error?.message ?? "").toLowerCase()
  if (!text.includes("reasoning_effort") && !text.includes("reasoning effort")) return false
  return (
    text.includes("not supported") ||
    text.includes("unsupported") ||
    text.includes("unknown") ||
    text.includes("unexpected") ||
    text.includes("unrecognized") ||
    text.includes("extra field") ||
    text.includes("additional field")
  )
}

/** The gateway's own complaint, once per process and model+status, so a dead judge cannot spam. */
function noteJudgeFailure(modelID, error) {
  const detail = String(error?.detail ?? "").trim()
  // A timeout, a dropped connection or a non-JSON error page carries no gateway `detail`. Returning
  // early here made every such failure invisible in auto mode -- exactly the case where the judge
  // is dead and routing silently falls back. Fall back to the thrown message, capped at 120 chars.
  const text = detail || String(error?.message ?? "").replace(/\s+/g, " ").trim().slice(0, 120)
  if (!text) return
  const status = error?.status ?? "?"
  warnOnce(
    `judge-http:${modelID}:${status}:${error?.param ?? ""}`,
    `判官 HTTP ${status}（${modelID}）: ${text}`,
  )
}

/**
 * A `rt-*` child session has no model of its own to follow: the user picked the
 * model on the router (primary) session, and the child inherits the provider's default. This finds
 * that owning router session so the judge can hop on the same model the human actually chose.
 *
 * Returns one of:
 *   { kind: "root" }                        -- this IS the router session: judge on its own model
 *   { kind: "unknown" }                     -- ctx.session.get missing/threw: behave like before
 *   { kind: "parent", providerID, modelID, variant, label, agent }
 *   { kind: "parent-missing", code, reason } -- no usable ancestor model: do NOT fall back to the
 *                                              child's own model (that is the bug this fixes)
 *
 * 2026-12-04: 只把 agent==="router" 的根当判官目标过严。用户的主会话不一定是 router（普通会话
 * 派 rt-* 子的情况同样存在），于是 441 条 fail 是 1-10ms 的 parent-unavailable 跳过，不是网络失败。
 * 现在:沿 parentID 走到最顶层，只要那个根会话有已选模型（providerID+id）就用它，不看 agent 是不是
 * router —— 那份 model 才是人选的。只有「根既没模型也不是 router」才算真拿不到判官目标。
 *
 * The climb is capped so a malformed/cyclic parentID chain cannot hang the resolve hook.
 */
const JUDGE_OWNER_MAX_HOPS = 5

async function resolveJudgeOwner(ctx, sessionID) {
  const get = ctx?.session?.get
  if (typeof get !== "function") return { kind: "unknown" }
  const unwrap = (value) => (value && typeof value === "object" && "data" in value ? value.data : value)
  let info
  try {
    info = unwrap(await get({ sessionID }))
  } catch {
    return { kind: "unknown" }
  }
  if (!info || typeof info !== "object") return { kind: "unknown" }
  const firstParent = typeof info.parentID === "string" ? info.parentID.trim() : ""
  if (!firstParent) return { kind: "root" }

  let cursor = firstParent
  for (let hops = 0; hops < JUDGE_OWNER_MAX_HOPS; hops += 1) {
    let parent
    try {
      parent = unwrap(await get({ sessionID: cursor }))
    } catch (error) {
      return { kind: "parent-missing", code: "parent-unavailable", reason: `上溯 ${cursor} 读取失败（${message(error)}）` }
    }
    if (!parent || typeof parent !== "object") {
      return { kind: "parent-missing", code: "parent-unavailable", reason: `上溯 ${cursor} 查不到会话` }
    }
    const next = typeof parent.parentID === "string" ? parent.parentID.trim() : ""
    if (next) {
      cursor = next
      continue
    }
    // `cursor` is the root of this chain. Its model is the human's choice, so that is what the judge
    // follows -- whether or not the root happens to be the `router` agent. Only a root with neither
    // a model nor the router role leaves the judge with no target at all.
    const agent = typeof parent.agent === "string" ? parent.agent.trim() : ""
    const model = parent.model && typeof parent.model === "object" ? parent.model : {}
    const providerID = typeof model.providerID === "string" ? model.providerID.trim() : ""
    const modelID = typeof model.id === "string" ? model.id.trim() : ""
    if (!providerID || !modelID) {
      if (agent === "router") {
        return { kind: "parent-missing", code: "parent-no-model", reason: `router 会话 ${cursor} 没有已选模型` }
      }
      return {
        kind: "parent-missing",
        code: "parent-unavailable",
        reason: `根会话 ${cursor} 的 agent 是 '${agent || "?"}'，也没有已选模型`,
      }
    }
    // 根会话手选的档位（variant）：子会话自己通常没有 variant，判官该关还是该开由这里决定。
    const variant = typeof model.variant === "string" ? model.variant.trim() : ""
    return { kind: "parent", providerID, modelID, variant, agent, label: `${providerID}/${modelID}` }
  }
  return { kind: "parent-missing", code: "parent-unavailable", reason: `父链超过 ${JUDGE_OWNER_MAX_HOPS} 层` }
}

/**
 * 判官优先走宿主生成：`ctx.experimental.generate.text` 由 OpenCode 自己解析 provider 的
 * baseURL、凭据与网关特殊头，所以内置 provider（凭据只在 sqlite OAuth 里、网关还要额外请求头）
 * 也能直接用，不必让本插件自拼 HTTP。
 * 不可用或失败时返回 null，由调用方回落到原有 HTTP 路径。
 *
 * 2026-12-12 实测：在 turn 内调用时宿主不认 `system`，返回的是另一套 rubric 的输出
 * （{"verdict":"safe"|"benign"|"allow"|"无法判断"}，即安全分类器），并把原始 prompt 当成待判内容，
 * 与本插件的 tier JSON 契约结构上不兼容。所以第一次拿到不可解析的回复就整体熔断，
 * 之后本进程不再尝试，只走 HTTP —— 免得每轮多一次调用、日志里刷屏。
 */
let judgeHostDisabled = false

// 判官调用链按请求传递；并行的主会话、子会话和设置页测试互不覆盖。

async function askJudgeViaHost(ctx, rawText, modelRef, maxTokens) {
  if (judgeHostDisabled) return null
  try {
    const gen = ctx?.experimental?.generate ?? ctx?.generate
    if (!gen || typeof gen.text !== "function") return null
    const ref = typeof modelRef === "string" ? modelRef.trim() : ""
    if (!ref) return null
    const slash = ref.indexOf("/")
    if (slash <= 0 || slash >= ref.length - 1) return null
    const providerID = ref.slice(0, slash)
    const id = ref.slice(slash + 1)          // 不带 provider 前缀：带了会被拼成 provider/provider/id
    // Measured 2026-12-12: called from inside a chat turn the host does NOT honour `system` --
    // probing with the raw task as the only prompt returned a permission-style answer
    // ({"verdict":"safe"} / {"verdict":"allow","reason":"Scoped code-edit task ..."}), i.e. the
    // call is bound to another rubric. So the whole rubric rides in the prompt and the reply
    // contract is spelled out literally; when the host still answers something else the caller
    // turns it into a null and falls back to HTTP.
    const budget = Number.isFinite(maxTokens) && maxTokens > 0 ? Math.min(maxTokens, 128) : 128
    const __hostStart = Date.now()
    const res = await gen.text({
      model: { providerID, id },
      system: JUDGE_SYSTEM_PROMPT,
      prompt:
        "Rate the reasoning budget the request quoted below needs. Do not judge whether the request is\n" +
        "allowed, safe or permitted - that is not this task, and it has no answer other than a tier.\n\n" +
        `<<<REQUEST\n${clipForJudge(rawText)}\nREQUEST>>>\n\n` +
        "Rungs: low = nothing has to be worked out; medium = one bounded piece of work with the method " +
        "named; high = two or more files, or one design decision with real alternatives; xhigh = " +
        "correctness-critical or cross-module (security/concurrency/data-loss audit, unknown-cause " +
        "intermittent bug); max = no known pattern applies, the approach itself must be derived.\n" +
        "When two rungs both seem plausible choose the lower one.\n" +
        "type is the shape of the work: chat | edit | refactor | design | audit | research.\n" +
        "Output ONE JSON object and nothing else, exactly these two keys:\n" +
        '{"tier":"low|medium|high|xhigh|max","type":"chat|edit|refactor|design|audit|research"}',
      maxTokens: budget,
    })
    const __hostMs = Date.now() - __hostStart
    if (__hostMs > 2000) log(`judge host call slow: ${__hostMs}ms model=${ref}`)
    const text = typeof res?.text === "string" ? res.text : ""
    return text ? text : null
  } catch (error) {
    log(`judge host path failed (${message(error)}) -- falling back to HTTP`)
    return null
  }
}

async function askJudge(rawText, inherit = null, ctx = null, trace = {}) {
  const cfg = loadConfig()
  // 目标模型两个来源，顺序固定：设置页「判官模型」(cfg.model) 是固定 pin，有值就只用它；
  // 该行为空时才跟随会话模型 —— `inherit` 带 { label, providerID, declared }，baseUrl 现场从
  // 那家 provider 的 options.baseURL 取，请求钉在会话模型自己声明的最低档上。
  // 旧实现把 inherit 放在前面，cfg.model 于是永远不生效（设置页那一行形同虚设，除非父链断掉）。
  // HTTP 直连实测 347ms，宿主 gen.text 6000-18000ms：能走 HTTP 就先走 HTTP。
  // 判定条件 = 该 provider 有 baseURL（固定模型时也认 cfg.baseUrl 兜底）且能拿到 key。
  // 内置 provider（opencode-go 等）没有 jsonc 块、baseURL 与 key 只在宿主内部，
  // httpReady=false，仍然走宿主——那时慢是结构性的，不是这里能修的。
  const fixedModel = typeof cfg.model === "string" ? cfg.model.trim() : ""
  const targetRef = fixedModel || (inherit ? inherit.label : "")
  let httpReady = false
  if (targetRef) {
    try {
      const picked0 = readProviderSpecAnyWay(providerOf(targetRef))
      const specBase0 =
        (picked0.spec?.options?.baseURL && String(picked0.spec.options.baseURL).trim()) ||
        (typeof picked0.spec?.baseURL === "string" && picked0.spec.baseURL.trim()) ||
        ""
      // 固定模型允许用 cfg.baseUrl 兜底（自定义网关就是这么配的）；跟随会话模型时仍只认 provider 的 baseURL。
      const fallbackBase = fixedModel ? String(cfg.baseUrl ?? "").trim() : ""
      httpReady = Boolean(specBase0 || fallbackBase) && Boolean(resolveJudgeKey(cfg, targetRef))
    } catch {
      httpReady = false
    }
  }
  let judgePath = httpReady ? "http" : "host"
  trace.path = judgePath
  // 这行必须在宿主调用之前：宿主成功时 askJudge 直接 return，写在后面就永远不落盘。
  if (targetRef) log(`judge path=${judgePath} target=${targetRef} httpReady=${httpReady} source=${fixedModel ? "fixed" : "inherit"}`)
  if (!httpReady && targetRef) {
    const viaHost = await askJudgeViaHost(ctx, rawText, targetRef, cfg.maxTokens)
    if (viaHost) {
      try {
        return { ...parseVerdict(viaHost), raw: viaHost }
      } catch (error) {
        judgeHostDisabled = true
        log(`judge host reply unparsable (${message(error)}) reply=${JSON.stringify(viaHost.slice(0, 240))} -- host path disabled for this process, using HTTP`)
      }
    }
    // 宿主没给回复：落回 HTTP，路径标签跟着改，日志才说得清这轮的耗时是哪条路来的。
    judgePath = "http"
    trace.path = judgePath
  }
  let baseUrl = cfg.baseUrl
  let modelRef = fixedModel || cfg.model
  let variant = ""
  let spec = null
  if (!fixedModel && inherit) {
    modelRef = inherit.label
    const picked = readProviderSpecAnyWay(inherit.providerID)
    spec = picked.spec
    const specBase =
      (spec !== null && typeof spec === "object" &&
        spec.options !== null && typeof spec.options === "object" &&
        typeof spec.options.baseURL === "string" && spec.options.baseURL.trim()) ||
      (spec !== null && typeof spec === "object" && typeof spec.baseURL === "string" && spec.baseURL.trim()) ||
      ""
    if (!specBase) {
      throw new Error(
        `judge inherit: provider ${inherit.providerID} 在 opencode.jsonc 与运行时 provider 列表里都没有 baseURL`,
      )
    }
    baseUrl = specBase
    if (picked.from === "runtime") log(`judge baseUrl from runtime provider ${inherit.providerID}: ${specBase}`)
    variant = lowestVariant(inherit.declared)
  } else if (fixedModel) {
    // 固定判官模型：baseUrl 从该 provider 取（jsonc 优先、宿主运行时兜底），取不到就沿用 cfg.baseUrl；
    // variant 用这个模型自己声明的最低档（会话模型声明了什么与它无关，不声明就不写 variant）。
    const fixedProvider = providerOf(fixedModel)
    const picked = readProviderSpecAnyWay(fixedProvider)
    spec = picked.spec
    const specBase =
      (spec !== null && typeof spec === "object" &&
        spec.options !== null && typeof spec.options === "object" &&
        typeof spec.options.baseURL === "string" && spec.options.baseURL.trim()) ||
      (spec !== null && typeof spec === "object" && typeof spec.baseURL === "string" && spec.baseURL.trim()) ||
      ""
    if (specBase) baseUrl = specBase
    if (specBase && picked.from === "runtime") log(`judge baseUrl from runtime provider ${fixedProvider}: ${specBase}`)
    if (fixedProvider) {
      const declaredFixed = declaredFor(fixedProvider, fixedModel.slice(fixedProvider.length + 1), null)
      const fixedRung = lowestVariant(declaredFixed)
      if (fixedRung) variant = fixedRung
    }
  }
  if (!baseUrl || !modelRef) throw new Error("judge is not configured (baseUrl/model empty)")
  const url = completionsUrl(baseUrl)
  const key = resolveJudgeKey(cfg, modelRef)
  if (!key) {
    // 没有 key 就发请求的话，网关回 401，失败形态与"key 错了"同形，还会白等一个 timeout。
    // 直接点名去哪找 key：keyEnv 的变量名、provider、三个来源。
    const provider = providerOf(modelRef) || "?"
    const keyEnvName =
      typeof cfg?.keyEnv === "string" && cfg.keyEnv.trim() ? cfg.keyEnv.trim() : "ROUTER_KIT_JUDGE_KEY"
    const reason = `judge key 未配置（model ${modelRef}，provider ${provider}）：环境变量 ${keyEnvName} / auth.json 的 ${provider} 条目 / opencode.jsonc 里 provider.${provider} 的 apiKey 三处都没有值`
    warnOnce(`judge-key-missing:${modelRef}`, reason)
    throw new Error(reason)
  }
  const headers = { "Content-Type": "application/json" }
  if (key) headers.Authorization = `Bearer ${key}`
  const task = clipForJudge(rawText)
  // The body carries the bare model id only. Measured against the real gateway (192.0.2.1:3001):
  // "deepseek-flash" -> 200, "example/deepseek-flash" -> 503 model_not_found, so sending cfg.model
  // as-is made every judge call fail and routing silently fall back. verify.ps1 and v1 also send
  // the bare id; the provider segment is only used to find the key in auth.json.
  const provider = providerOf(modelRef)
  const modelId = provider ? modelRef.trim().slice(provider.length + 1) : modelRef
  // The provider block also supplies capability metadata; no second table is needed. jsonc first,
  // runtime provider settings second (built-in providers have no jsonc block).
  if (spec === null) spec = readProviderSpecAnyWay(provider).spec
  const rejectTemperature = modelRejectsTemperature(spec, modelId)

  const bodyFor = (systemPrompt, fields) => {
    const body = {
      model: modelId,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: task },
      ],
      // Thinking must stay off: measured on the real gateway, leaving it on spends the whole
      // output budget on reasoning (at the old 64-token cap: completion 64, reasoning 64,
      // finish_reason "length") and returns an empty content, so every verdict failed to parse
      // and routing fell back silently. The judge only ever emits one short JSON object -- it
      // has nothing to reason about, and thinking costs latency without changing the answer.
      // The budget itself is configurable (default 256, see maxTokens); 64 was too tight the
      // moment thinking leaked, which is why the default leaves headroom.
      thinking: { type: "disabled" },
      max_tokens: cfg.maxTokens,
      stream: false,
    }
    // Not every gateway reads `thinking`: some only honour the OpenAI spelling. Sent as a
    // courtesy while it is harmless -- a strict gateway 400s on it and the request hook below
    // drops exactly this one field and re-sends.
    if (fields.reasoningEffort) body.reasoning_effort = "none"
    // `temperature` is omitted -- not 0, not null -- for a model the config says rejects it.
    if (fields.temperature) body.temperature = 0
    // Pin the judge's own hop to the session model's lowest declared
    // rung. A model with no declared variant keeps the old body (no `variant` field at all).
    if (variant) body.variant = variant
    return body
  }

  const post = async (body) => {
    const response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(cfg.timeoutMs),
    })
    if (!response || response.ok !== true) {
      // Keep the gateway's own one-line complaint: the old bare `judge HTTP 400` hid which
      // parameter was refused, and the caller's fallback made the failure look like normal.
      const { detail, param } = await gatewayErrorBody(response)
      const error = new Error(detail ? `judge HTTP ${response?.status ?? "?"}: ${detail}` : `judge HTTP ${response?.status ?? "?"}`)
      error.status = Number(response?.status ?? 0)
      error.param = param
      error.detail = detail
      throw error
    }
    return extractContent(await response.json())
  }

  const withReasoningEffort = reasoningEffortEnabled()

  const request = async (systemPrompt) => {
    // Capability state for this call. `temperature` is pre-dropped when the config declares the
    // model refuses it; `reasoning_effort` is pre-dropped only by the env switch.
    const fields = { temperature: !rejectTemperature, reasoningEffort: withReasoningEffort }
    try {
      return await post(bodyFor(systemPrompt, fields))
    } catch (error) {
      // At most ONE re-send, whichever field the gateway named. Dropping both at once would be
      // wrong for a gateway that only dislikes one of them, and retrying a second time would
      // stack latency on a judge call that already failed once.
      const next = { ...fields }
      let dropped = ""
      if (fields.reasoningEffort && isReasoningEffortRejection(error)) {
        next.reasoningEffort = false
        dropped = "reasoning_effort"
      } else if (fields.temperature && isTemperatureRejection(error)) {
        next.temperature = false
        dropped = "temperature"
      } else {
        noteJudgeFailure(modelId, error)
        throw error
      }
      try {
        const content = await post(bodyFor(systemPrompt, next))
        // A recovered rejection is a compatibility win, not a failure: info line, no warning.
        log(`judge ${modelId}: gateway rejected ${dropped} (${error.param || "param"}) -- resent once without it`)
        return content
      } catch (retryError) {
        noteJudgeFailure(modelId, retryError)
        throw retryError
      }
    }
  }

  // Transport failures (timeout, non-200) propagate at once -- a retry would only add latency to
  // a gateway that is already slow or down. Only a parse failure gets the one tier-only retry.
  let first
  try {
    first = await request(JUDGE_SYSTEM_PROMPT)
  } catch (httpError) {
    // HTTP 端点坏了（4xx/5xx/超时）：有宿主就再试一次宿主，宿主也失败才把原错误抛出去。
    if (targetRef) {
      log(`judge HTTP failed (${message(httpError)}) -- falling back to host`)
      const viaHost = await askJudgeViaHost(ctx, rawText, targetRef, cfg.maxTokens)
      if (viaHost) {
        try {
          return { ...parseVerdict(viaHost), raw: viaHost }
        } catch (error) {
          log(`judge host reply unparsable after HTTP failure (${message(error)})`)
        }
      }
    }
    throw httpError
  }
  try {
    // `raw` 只为本轮语料留档（judge 日志行尾 JSON 的 reply 字段）：判定的决策字段仍是 tier/type。
    return { ...parseVerdict(first), raw: typeof first === "string" ? first : "" }
  } catch (error) {
    log(`judge reply unparsable (${message(error)}) -- retrying tier-only`)
  }
  const second = await request(TIER_ONLY_PROMPT)
  return { ...parseVerdict(second), raw: typeof second === "string" ? second : "" }
}

/* ---------------------------------------------------------------------------------------------
 * Session state
 *
 * In memory for the hot path, mirrored to %TEMP%\router-kit-t.state.json because a plugin
 * reload (any plugin or config save) starts a fresh instance: memory-only state loses the
 * previous tier mid-conversation, and every reloaded turn then falls back to `medium`.
 *
 * The file is merge-on-write, atomic (tmp + rename), bounded to 200 rows / 7 days, and every
 * failure is silent -- routing must keep working on an unwritable file, just without memory.
 * ------------------------------------------------------------------------------------------- */
const sessions = new Map()
// Per-session compression latch: re-arm only after observed usage falls below the threshold.
const compactedSessions = new Map()
const compactingSessions = new Set()
const segmentedSessions = new Set()
const segmentCheckingSessions = new Set()

function segmentRatio() {
  const raw = String(process.env.ROUTER_KIT_T_SEGMENT_RATIO ?? (aggressiveEnabled() ? "0.45" : "0.5")).trim()
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? value : 0.5
}

function compactRatio() {
  const raw = String(process.env.ROUTER_KIT_T_COMPACT_RATIO ?? (aggressiveEnabled() ? "0.6" : "0.7")).trim()
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? value : 0.7
}

function aggressiveEnabled() {
  const configured = loadConfig()
  // 配置里显式写了就听配置（false 也是态度）；没写才由 ROUTER_KIT_T_AGGRESSIVE 决定。
  // normalizeConfig 为 RPC 契约把"没写"折成 false，所以这里靠 WeakSet 区分"没写"与"写了 false"。
  if (__aggressiveExplicit.has(configured)) return configured.aggressive
  return /^(?:1|true|on)$/i.test(String(process.env.ROUTER_KIT_T_AGGRESSIVE ?? "").trim())
}

function sessionTokenCount(session) {
  const tokens = session?.tokens
  if (Number.isFinite(Number(tokens))) return Number(tokens)
  if (!tokens || typeof tokens !== "object") return NaN
  const total = Number(tokens.total)
  if (Number.isFinite(total)) return total
  const input = Number(tokens.input)
  const output = Number(tokens.output)
  return Number.isFinite(input) && Number.isFinite(output) ? input + output : NaN
}

async function maybeSegmentSession(ctx, event) {
  try {
    const ratio = segmentRatio()
    if (ratio === 0) return
    const sessionID = String(event?.sessionID ?? "")
    if (!sessionID || segmentedSessions.has(sessionID) || segmentCheckingSessions.has(sessionID)) return
    segmentCheckingSessions.add(sessionID)
    const model = event?.model ?? event?.info?.model
    const limit = Number(model?.limit?.context)
    if (!Number.isFinite(limit) || limit <= 0 || typeof ctx?.session?.get !== "function") return
    const rawSession = await ctx.session.get({ sessionID })
    const session = rawSession && typeof rawSession === "object" && "data" in rawSession ? rawSession.data : rawSession
    const tokens = sessionTokenCount(session)
    if (!Number.isFinite(tokens) || tokens <= limit * ratio) return
    const parentID = String(session?.parentID ?? "")
    const dispatchedChild = Array.from(inflight.values()).some((row) => String(row?.childSessionID ?? "") === sessionID)
    if (!parentID && !dispatchedChild) return
    segmentedSessions.add(sessionID)
    if (segmentedSessions.size > 1000) segmentedSessions.delete(segmentedSessions.values().next().value)
    const put = ctx?.session?.instructions?.entry?.put
    if (typeof put !== "function") {
      log(`session segment injection failed session=${sessionID} (instructions.entry.put unavailable)`)
      return
    }
    const value = "【续段】本会话上下文已过半。立即把目标 / 已改文件 / 未完成项 / 下一条要跑的命令 / 关键证据写入你在用的 progress 文件，然后只用一两句话总结并停止，不要开始新步骤。router 会另开新会话从该进度文件续跑。"
    try {
      await put.call(ctx.session.instructions.entry, { sessionID, key: "router-kit-t-segment", value })
      log(`session segment instruction added session=${sessionID} tokens=${tokens} threshold=${limit * ratio}`)
    } catch (error) {
      log(`session segment injection failed session=${sessionID} (${message(error)})`)
    }
  } catch (error) {
    log(`session segment check failed (${message(error)})`)
  } finally {
    const sessionID = String(event?.sessionID ?? "")
    if (sessionID) segmentCheckingSessions.delete(sessionID)
  }
}

async function maybeCompactSession(ctx, event, turn) {
  try {
    const ratio = compactRatio()
    if (ratio === 0) return
    const sessionID = String(event?.sessionID ?? "")
    if (!sessionID) return
    if (typeof ctx?.session?.get !== "function") {
      log("session compact skipped: session.get unavailable")
      return
    }
    if (typeof ctx?.session?.compact !== "function") {
      log("session compact skipped: session.compact unavailable")
      return
    }
    const model = event?.model ?? event?.info?.model
    const limit = Number(model?.limit?.context)
    if (!Number.isFinite(limit) || limit <= 0) return
    const rawSession = await ctx.session.get({ sessionID })
    const session = rawSession && typeof rawSession === "object" && "data" in rawSession ? rawSession.data : rawSession
    const tokens = sessionTokenCount(session)
    if (!Number.isFinite(tokens)) return
    const threshold = limit * ratio
    if (tokens <= threshold) {
      compactedSessions.delete(sessionID)
      return
    }
    const parentID = String(session?.parentID ?? "")
    const dispatchedChild = Array.from(inflight.values()).some((row) => String(row?.childSessionID ?? "") === sessionID)
    if (!parentID && !dispatchedChild) return
    const previous = compactedSessions.get(sessionID)
    if (previous || compactingSessions.has(sessionID)) return
    compactingSessions.add(sessionID)
    try {
      await ctx.session.compact({ sessionID, delivery: "queue" })
      compactedSessions.set(sessionID, { lastCompactTokens: tokens, lastCompactTurn: turn })
      if (compactedSessions.size > 1000) compactedSessions.delete(compactedSessions.keys().next().value)
      log(`session compact queued session=${sessionID} tokens=${tokens} threshold=${threshold} turn=${turn}`)
    } catch (error) {
      log(`session compact failed session=${sessionID} (${message(error)})`)
    } finally {
      compactingSessions.delete(sessionID)
    }
  } catch (error) {
    log(`session compact check failed (${message(error)})`)
  }
}

function liveRow(row, now) {
  if (row === null || typeof row !== "object") return false
  if (typeof row.applied !== "string" || rung(row.applied) < 0) return false
  const at = Number(row.ts ?? 0)
  if (!Number.isFinite(at) || at <= 0 || now - at > STATE_MAX_AGE_MS) return false
  return true
}

/**
 * 进程内状态缓存：`readState` 在热路径上被叫两次以上（keep() 先 restoreSession 比 turn、persistSession
 * 再读一遍做 merge），每次都 readFileSync + JSON.parse 整份文件。文件不大但这两次调用发生在每次
 * resolve 里，属于纯浪费。缓存键是「路径 + mtimeMs + size」——写侧本地写完整份文件再 rename，
 * mtime/size 一定变；跨进程写同 ms 同尺寸的概率不必处理（最坏读到一次旧值，下一次写就会纠正）。
 * 自己的写入在 persistSession 里**显式**填缓存，不靠 stamp 兜（同 ms 连写两版时 stamp 可能不变）。
 */
let stateCache = { stamp: "", rows: null }
/** 仅测试用：真实解析状态文件的次数（缓存命中不计数）。 */
let stateParseCount = 0

function stateStamp() {
  const path = statePath()
  try {
    const stat = statSync(path)
    return `${path}|${stat.mtimeMs}|${stat.size}`
  } catch {
    return `${path}|missing`
  }
}

function readState() {
  const stamp = stateStamp()
  if (stateCache.rows !== null && stateCache.stamp === stamp) return stateCache.rows
  try {
    stateParseCount += 1
    const parsed = JSON.parse(readFileSync(statePath(), "utf8"))
    const rows = parsed?.sessions
    if (rows === null || typeof rows !== "object") {
      stateCache = { stamp, rows: {} }
      return stateCache.rows
    }
    const now = Date.now()
    const live = Object.fromEntries(Object.entries(rows).filter(([, row]) => liveRow(row, now)))
    stateCache = { stamp, rows: live }
    return live
  } catch {
    // Missing or corrupt state is normal on a first run / after an upgrade.
    stateCache = { stamp, rows: {} }
    return stateCache.rows
  }
}

function restoreSession(sessionID) {
  const row = readState()[sessionID]
  if (!row) return null
  const turn = Number(row.turn ?? 0)
  return {
    applied: row.applied,
    appliedTask: typeof row.appliedTask === "string" ? row.appliedTask.slice(0, 2000) : "",
    tier: typeof row.tier === "string" ? row.tier : row.applied,
    task: typeof row.task === "string" ? row.task : "",
    text: typeof row.text === "string" ? row.text : "",
    turn: Number.isInteger(turn) && turn >= 0 && turn <= STATE_MAX_TURN ? turn : 0,
    appliedAt: Number(row.appliedAt ?? 0) || 0,
    ts: Number(row.ts ?? 0) || 0,
  }
}

function persistSession(sessionID, row) {
  if (!sessionID || typeof row?.applied !== "string") return
  const now = Date.now()
  const durable = {
    applied: row.applied,
    appliedTask: typeof row.appliedTask === "string" ? row.appliedTask.slice(0, 2000) : "",
    tier: typeof row.tier === "string" ? row.tier : row.applied,
    task: typeof row.task === "string" ? row.task.slice(0, 2000) : "",
    text: typeof row.text === "string" ? row.text.slice(0, 2000) : "",
    turn: Number.isInteger(row.turn) && row.turn >= 0 ? Math.min(row.turn, STATE_MAX_TURN) : 0,
    appliedAt: Number(row.appliedAt ?? 0) || now,
    ts: now,
  }
  cleanStateResidue()
  const lock = acquireStateLock()
  try {
    const merged = { ...readState(), [sessionID]: durable }
    const trimmed = Object.fromEntries(
      Object.entries(merged)
        .sort((left, right) => Number(right[1].ts ?? 0) - Number(left[1].ts ?? 0))
        .slice(0, STATE_MAX_ENTRIES),
    )
    const payload = JSON.stringify({ version: 1, sessions: trimmed })
    const temp = `${statePath()}.${process.pid}.tmp`
    writeFileSync(temp, payload)
    // rename is atomic on one volume: a reader sees the old file or the new one, never half.
    renameSync(temp, statePath())
    // 写后立刻填缓存：同 ms 连写两版时 mtime/size 可能一模一样，靠 stamp 反而读到旧值。
    stateCache = { stamp: stateStamp(), rows: trimmed }
  } catch (error) {
    log(`state write failed (${message(error)}) -- continuing in memory`)
  } finally {
    releaseStateLock(lock)
  }
}

let lastCleanupAt = 0

/**
 * Unlink stale `${statePath()}.<pid>.tmp` residue left by crashed writers. A fresh tmp (the one a
 * live writer may be about to rename) is never touched, and the whole sweep is best-effort: an
 * unreadable directory or a file that vanished between readdir and unlink is not an error.
 */
function cleanStateResidue() {
  const now = Date.now()
  if (now - lastCleanupAt < RESIDUE_CLEANUP_INTERVAL_MS) return
  lastCleanupAt = now
  try {
    const target = statePath()
    const dir = dirname(target)
    const base = basename(target)
    for (const name of readdirSync(dir)) {
      if (!name.startsWith(`${base}.`) || !name.endsWith(".tmp")) continue
      const full = join(dir, name)
      try {
        if (now - statSync(full).mtimeMs > STATE_TMP_MAX_AGE_MS) unlinkSync(full)
      } catch {
        // gone already, or unlink raced -- either way there is nothing left to do
      }
    }
  } catch {
    // a missing/unreadable directory is not a reason to drop a turn
  }
}

/**
 * Best-effort cross-process guard around the state read-modify-write. `mkdir` is atomic: exactly
 * one process can hold the lock at a time. We never spin or wait on a live writer -- a held lock
 * just falls through to the plain (still atomic-rename) write, because the state file is a mirror
 * of in-memory routing, not a source of truth. A lock left by a crash is broken by age (see
 * STATE_LOCK_STALE_MS); the two-attempt break-and-retry cannot loop because the second mkdir is
 * the final arbiter. Returns the lock path to release, or null when nothing was held.
 */
function acquireStateLock() {
  const lockPath = `${statePath()}.lock`
  try {
    mkdirSync(lockPath)
    return lockPath
  } catch {
    // held: break it only if it is genuinely stale, then try exactly once more
  }
  try {
    if (Date.now() - statSync(lockPath).mtimeMs > STATE_LOCK_STALE_MS) rmdirSync(lockPath)
  } catch {
    return null
  }
  try {
    mkdirSync(lockPath)
    return lockPath
  } catch {
    return null
  }
}

function releaseStateLock(lockPath) {
  if (!lockPath) return
  try {
    rmdirSync(lockPath)
  } catch {
    // already released by a stale-break; nothing to do
  }
}

function sessionRow(sessionID) {
  const hit = sessions.get(sessionID)
  if (hit) return hit
  const restored = restoreSession(sessionID)
  if (restored) {
    sessions.set(sessionID, restored)
    return restored
  }
  return {}
}

function rememberSession(sessionID, next) {
  if (!sessionID) return
  sessions.set(sessionID, next)
  if (sessions.size > SESSIONS_MAX) {
    const drop = sessions.size - SESSIONS_MAX
    let index = 0
    for (const key of sessions.keys()) {
      if (index++ >= drop) break
      if (key !== sessionID) sessions.delete(key)
    }
  }
  // Only a decision that actually applied a tier is worth a disk write.
  if (typeof next.applied === "string") persistSession(sessionID, next)
}

function holdWindowMs() {
  const raw = process.env.ROUTER_KIT_T_HOLD_MS
  if (raw === undefined || String(raw).trim() === "") return DEFAULT_HOLD_MS
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? value : DEFAULT_HOLD_MS
}

/**
 * A/B switch: force one tier for every request. The ENV VAR WINS: probeValue() returns
 * ROUTER_KIT_T_PROBE whenever it is non-blank and only consults the probe file when the
 * env var is unset/blank -- a file probe does NOT override a live env var, so swapping the
 * probe target mid-session means clearing the env var first. (2026-11-28: this line used to
 * claim "file wins over env, so a probe needs no restart", the opposite of the body below;
 * corrected to match the env list at L37-41.)
 */
function probeValue() {
  const fromEnv = String(process.env.ROUTER_KIT_T_PROBE ?? "").trim()
  if (fromEnv) return fromEnv
  try {
    return String(readFileSync(probePath(), "utf8")).trim()
  } catch {
    return ""
  }
}

function emitDecision(row) {
  if (!decisionLogEnabled()) return
  appendLine(row)
}

/* ---------------------------------------------------------------------------------------------
 * Plugin
 * ------------------------------------------------------------------------------------------- */
/**
 * One second-chance binding per plugin instance. Keyed on the ctx object (a WeakSet, so nothing
 * leaks) rather than a module flag: the same ctx is what every hook closes over, and a re-setup
 * with a fresh ctx deserves its own attempt instead of inheriting a stale "already tried".
 */
const agentBindingRetried = new WeakSet()

/* ---------------------------------------------------------------------------------------------
 * Router permission gate -- agent-scoped 越权拦截，拒绝时带可执行指引
 *
 * The router agent (agents/router.md, mode: primary) may only write `.router/**` (its own todo
 * ledger and trail), has no shell/websearch, and may only spawn `rt-*` workers. Those rules used to
 * live as explicit `permissions:` deny/allow entries in its front-matter. An explicit config deny
 * is adjudicated BEFORE permission.evaluate runs (host docs + issue #63075 maintainer note), so it
 * is invisible to any hook and its rejection text is fixed ("Permission denied: <action>") -- the
 * model cannot be told what to do instead. To carry a steerable message, the deny/allow rules are
 * gone and this `execute.before` hook is the single arbiter: it throws BEFORE the permission matcher
 * runs (issue #35882), so the guidance below is exactly what the model receives back.
 *
 * Two boundaries, by design -- do not paper over either:
 *   - `browser` is not a standalone tool (it is a Code Mode namespace), so execute.before never sees
 *     it; its front-matter deny stays. This hook does NOT cover it.
 *   - execute.before is POST-HOC: the model still emits the out-of-scope call once before the throw
 *     lands. What is saved is the useless "Permission denied" red text, not the out-of-scope call
 *     itself. This is a steerable rejection, never "杜绝越权".
 *
 * fail-open: a missing `event.agent`, an unexpected error while evaluating the rule, or anything
 * non-expected lets the call through and writes one warning. Rationale: a false block stops the
 * router from even writing its own ledger -- it is paralysed, which is far worse than a missed block
 * (a missed block just regresses to today's "burn one extra step": the permission layer's default
 * still denies in an unattended context, only without the guidance).
 * ------------------------------------------------------------------------------------------- */
const ROUTER_GATE_AGENT = "router"
/** `edit` permission action maps to three tool names (edit/write/patch), all of which mutate files. */
const EDIT_TOOLS = new Set(["edit", "write", "patch"])

/* ---------------------------------------------------------------------------------------------
 * 代写：router 的纯文本单文件写入由插件直接落盘，不让它撞硬闸的红卡。
 * 判定取白名单（扩展名 + 大小 + 单文件 + 落在会话目录内），不做"除黑名单外都放行"。
 * ------------------------------------------------------------------------------------------- */
const PROXY_ACK_TOOL = "ledger_ack"
const PROXY_EXT = new Set([".md", ".txt", ".json", ".jsonc", ".jsonl", ".csv", ".tsv", ".log", ".yml", ".yaml", ".svg", ".html", ".ini", ".toml"])
const PROXY_MAX_BYTES = 256 * 1024
/** 哨兵工具真的注册上了才允许改写工具名：改写成一个不存在的工具，等于把调用改成"工具不存在"。 */
let proxyAckReady = false
const proxyAckContexts = new WeakSet()

/* ---------------------------------------------------------------------------------------------
 * 并发写同一文件：派活时给声明的文件拍基线快照，worker 写入时比对。
 * edit 是精确替换，文件变了只要 oldString 仍唯一命中就能自然重放；write 是整覆盖，变了就拒绝。
 * 基线先按 callId 记（execute.before 时子会话还不存在），execute.after 拿到子会话 id 后 re-key，
 * 子会话结束（experimental.idle release）时丢弃；另有一条 TTL 给漏掉释放的记录收尾。
 * ------------------------------------------------------------------------------------------- */
/**
 * 基线只判"这个路径值不值得盯"，与 router 代写白名单（PROXY_EXT）不是同一件事：
 * 代写限文档类（router 不该改代码），而并发保护必须覆盖 worker 改的一切文本文件。
 */
const BASELINE_EXT = new Set([
  // 文档
  ".md", ".txt", ".json", ".jsonc", ".jsonl", ".csv", ".tsv", ".log", ".yml", ".yaml",
  ".svg", ".html", ".htm", ".ini", ".toml", ".xml", ".conf", ".cfg", ".env",
  // 代码
  ".js", ".mjs", ".cjs", ".ts", ".mts", ".cts", ".jsx", ".tsx", ".vue", ".svelte",
  ".py", ".pyi", ".go", ".rs", ".java", ".kt", ".kts", ".scala", ".swift",
  ".c", ".h", ".cc", ".cpp", ".cxx", ".hpp", ".hh", ".cs", ".fs",
  ".rb", ".php", ".lua", ".pl", ".r", ".dart", ".ex", ".exs", ".erl", ".hs", ".ml",
  // 脚本与配置
  ".sh", ".bash", ".zsh", ".ps1", ".psm1", ".bat", ".cmd", ".sql", ".graphql", ".proto",
])
const BASELINE_MAX_BYTES = 2 * 1024 * 1024 // 代码文件常超 256KB；基线只比 hash，2MB 上限足够
const BASELINE_TTL_MS = 60 * 60 * 1000
/** callId / childSessionID -> { paths: Set<canonicalPath>, snapshot: Map<canonicalPath, { hash, content, at }>, at, conflictWith } */
const dispatchBaselines = new Map()

/** 从派活 prompt 里提取「可改文件」清单。解析不出来就返回空数组——不猜，也不因此拦活。 */
function parseDeclaredPaths(prompt, base) {
  const text = String(prompt ?? "")
  if (!text) return []
  const out = new Set()
  const push = (raw) => {
    const value = String(raw ?? "")
      .trim()
      .replace(/^["'`]|["'`]$/g, "")
      .replace(/[，,、；;。]+$/, "")
    if (!value || value.length > 260) return
    // 裸文件名（`a.md`）也算——「可改文件：`a.md`、`b.md`」这种格式里本来就没有目录分隔符。
    if (/\s/.test(value)) return
    // 依赖/构建产物里没人手工合并，盯它们只会白拍快照。
    if (/(^|[\\/])(node_modules|\.git|dist|build)([\\/]|$)/.test(value)) return
    const ext = extOf(value).toLowerCase()
    if (!BASELINE_EXT.has(`.${ext}`)) return
    try {
      out.add(isAbsolute(value) ? resolve(value) : resolve(base, value))
    } catch {
      /* 路径非法就当没提 */
    }
  }
  // 优先只看「可改文件」那一段；没有就退回整段（限制长度避免扫到无关文本）
  const marker = /可改文件[^\n]{0,40}[:：]([\s\S]{0,3000})/i.exec(text)
  const scope = marker ? marker[1] : text.slice(0, 3000)
  for (const match of scope.matchAll(/`([^`\n]+)`/g)) push(match[1])
  for (const match of scope.matchAll(/([A-Za-z]:[\\/][^\s，,、；;）)\]】"'`]+)/g)) push(match[1])
  // 扩展名清单从 BASELINE_EXT 生成，避免"白名单有一份、正则里又写一份"两份清单漂移。
  const extAlt = [...BASELINE_EXT].map((e) => e.slice(1)).join("|")
  const barePattern = new RegExp(`(?:^|\\s)([\\w.@/-]+\\.(?:${extAlt}))(?=$|[\\s，,、；;）)])`, "gm")
  for (const match of scope.matchAll(barePattern)) push(match[1])
  return [...out]
}

/** 拍一次内容快照。键用 canonicalPath：Windows 上同一个文件换一种大小写也得算同一个。 */
function snapshotBaseline(paths) {
  const map = new Map()
  const now = Date.now()
  for (const target of paths) {
    const key = canonicalPath(target)
    try {
      if (!existsSync(target)) {
        map.set(key, { hash: "", content: null, at: now })
        continue
      }
      const stat = statSync(target)
      if (!stat.isFile() || stat.size > BASELINE_MAX_BYTES) continue
      const bytes = readFileSync(target)
      if (bytes.includes(0)) continue // 二进制不记
      map.set(key, { hash: createHash("sha1").update(bytes).digest("hex"), content: bytes.toString("utf8"), at: now })
    } catch {
      /* 读不到就不记这个文件 */
    }
  }
  return map
}

/** 派活放行后拍基线。任何失败只写一行日志：并发保护不该把一次派活弄失败。 */
function rememberDispatchBaseline(ctx, event, key) {
  try {
    if (String(event?.tool ?? "") !== "subagent") return
    const promptText = dispatchPromptText(event)
    if (!promptText) return
    const base = gateBase(ctx, event)
    if (!base) return
    const declared = parseDeclaredPaths(promptText, base)
    if (!declared.length) return
    // 与在飞记录比对，把"谁也在改同一文件"记下来，供拒写文案点名。
    const others = []
    const parentSessionID = String(event?.sessionID ?? "")
    for (const [otherKey, record] of inflight) {
      if (otherKey === key || record.owner !== ctx) continue
      if (record?.released === true) continue
      if (String(record?.parentSessionID ?? "") !== parentSessionID) continue
      for (const p of declared) {
        const key = canonicalPath(p)
        if (Array.isArray(record?.rowPaths) && record.rowPaths.some((q) => canonicalPath(isAbsolute(q) ? q : resolve(base, q)) === key)) {
          others.push(record.childSessionID || record.sliceId || "另一片")
          break
        }
      }
    }
    // 同片重派时以最新的为准（覆盖），避免旧基线残留。
    dispatchBaselines.set(key, {
      paths: new Set(declared.map((p) => canonicalPath(p))),
      snapshot: snapshotBaseline(declared),
      at: Date.now(),
      conflictWith: others[0] ?? "",
      version: 0,
      pendings: new Map(),
    })
    log(`baseline: dispatch=${key} files=${declared.length}${others.length ? ` shares-with=${others.join(",")}` : ""}`)
  } catch (error) {
    log(`baseline: dispatch snapshot failed (${message(error)}) -- concurrency check disabled for this dispatch`)
  }
}

/**
 * worker 改同一个文件时的并发保护。router 不在此列（它走代写）。
 * 不抛错：命中冲突就改写成 ack 返回诊断，模型自己决定下一步。
 */
function baselineWriteHook(ctx, event) {
  try {
    const agent = String(event?.agent ?? "")
    if (agent === ROUTER_GATE_AGENT) return
    const tool = String(event?.tool ?? "")
    if (tool !== "write" && tool !== "edit" && tool !== "patch" && tool !== "apply_patch") return
    const sessionID = String(event?.sessionID ?? "")
    if (!sessionID) return
    const entry = dispatchBaselines.get(sessionID)
    if (!entry) return
    if (Date.now() - Number(entry.at ?? 0) > BASELINE_TTL_MS) {
      dispatchBaselines.delete(sessionID)
      return
    }
    const input = event?.input
    if (!input || typeof input !== "object") return
    const base = gateBase(ctx, event)
    if (!base) return
    // 宿主的多文件补丁只有 patchText，不能只检查第一个文件或依赖额外的 filePath。
    // 宿主的多文件补丁只有 patchText，不能只检查第一个文件或依赖额外的 filePath。
    const paths = new Set(mutationPaths(event))
    if (input.filePath || input.path) paths.add(String(input.filePath || input.path))
    if (tool === "patch" || tool === "apply_patch") {
      baselinePatchBefore(event, entry, sessionID, base, paths)
      return
    }
    for (const raw of paths) {
      checkBaselineTarget(event, entry, sessionID, base, raw)
      if (event.tool === PROXY_ACK_TOOL) break
    }
  } catch (error) {
    if (/拒绝整文件覆盖|拒绝应用补丁|改动冲突/.test(message(error))) throw error
    log(`baseline: ${message(error)}`)
  }
}

/** 调用标识：只认宿主 tool hook 事件上的调用 ID 字段；没有就返回空串（不登记、不推进）。 */
function baselineCallId(event) {
  for (const candidate of [event?.id, event?.callID, event?.callId]) {
    const id = typeof candidate === "string" ? candidate.trim() : ""
    if (id) return id
  }
  return ""
}

/**
 * patch/apply_patch 的写入侧预检与一次性 pending 登记。
 * 全目标逐文件精确比较：任一受保护的已声明目标磁盘内容 != 已确认内容 -> 整补拒绝，什么都不推进。
 * 全过后按（原始子会话, 调用 ID, 工具, entry 身份）登记 pending，冻结每个可唯一精确重放目标的
 * 预期后像；Add/Update 分文件处理，Delete/Move、模糊匹配、混合换行等无法确定的操作不推进。
 */
function baselinePatchBefore(event, entry, sessionID, base, paths) {
  const tool = event.tool
  const input = event.input
  const targets = []
  for (const raw of paths) {
    const resolved = isAbsolute(raw) ? resolve(raw) : resolve(base, raw)
    const key = canonicalPath(resolved)
    if (!entry.paths.has(key)) continue
    const before = entry.snapshot.get(key)
    if (!before) continue
    let current = null
    try {
      current = existsSync(resolved) ? readFileSync(resolved, "utf8") : null
    } catch {
      continue
    }
    if (current !== before.content) {
      log(`baseline: refuse patch ${resolved} session=${sessionID} -- changed since dispatch`)
      if (!proxyAckReady) {
        throw new Error(`拒绝应用补丁：${resolved} 在本次派活开始后已被修改。补丁的上下文可能已失效，请先 read 再用 edit。`)
      }
      event.tool = PROXY_ACK_TOOL
      event.input = {
        ok: false,
        originalTool: tool, path: resolved, conflict: true,
        reason: `拒绝应用补丁：${resolved} 在本次派活开始后已被修改，补丁的上下文可能已失效。请先 read 当前内容，用 edit 精确替换，或等那一片结束。`,
      }
      return
    }
    targets.push({ resolved, key, before })
  }
  registerBaselinePatchPending(event, entry, sessionID, base)
}

/** 严格解析 patchText 的 Add/Update hunks；结构不合法或出现不支持的形式时返回 null（不推进）。 */
function parseBaselinePatch(patchText) {
  const raw = String(patchText ?? "")
  if (!raw) return null
  const stripped = raw.match(/^(?:cat\s+)?<<(['"]?)(\w+)\1\s*\n([\s\S]*?)\n\2\s*$/)?.[3] ?? raw
  const lines = stripped.trim().split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line))
  if (lines[0]?.trim() !== "*** Begin Patch") return null
  const end = lines.length - 1
  if (end < 1 || lines[end]?.trim() !== "*** End Patch") return null
  const isBoundary = (line) => line === "*** End Patch" ||
    line.startsWith("*** Add File: ") || line.startsWith("*** Delete File: ") || line.startsWith("*** Update File: ")
  const hunks = []
  let index = 1
  const firstHeader = lines[index]?.trim() ?? ""
  if (firstHeader.startsWith("*** Environment ID:") && firstHeader.slice("*** Environment ID:".length).trim()) index++
  while (index < end) {
    const header = lines[index].trim()
    if (header.startsWith("*** Add File: ")) {
      const path = header.slice("*** Add File: ".length).trim()
      index++
      const contentLines = []
      while (index < end && !isBoundary(lines[index].trim())) {
        if (!lines[index].startsWith("+")) return null
        contentLines.push(lines[index].slice(1))
        index++
      }
      hunks.push({ type: "add", path, expected: contentLines.map((line) => `${line}\n`).join("") })
      continue
    }
    if (header.startsWith("*** Delete File: ")) {
      const path = header.slice("*** Delete File: ".length).trim()
      index++
      if (index < end && !isBoundary(lines[index].trim())) return null
      hunks.push({ type: "unsupported", path })
      continue
    }
    if (header.startsWith("*** Update File: ")) {
      const path = header.slice("*** Update File: ".length).trim()
      index++
      while (index < end && lines[index]?.trimEnd() === "*** End of File") index++
      let movePath = ""
      const moveLine = lines[index]?.trimEnd()
      if (moveLine === "*** Move to:" || moveLine?.startsWith("*** Move to: ")) {
        movePath = moveLine.slice("*** Move to: ".length).trim()
        if (!movePath) return null
        index++
      }
      const parsed = parseBaselineUpdateChunks(lines, index, end, isBoundary)
      if (!parsed) return null
      index = parsed.next
      if (movePath) hunks.push({ type: "unsupported", path })
      else hunks.push({ type: "update", path, chunks: parsed.chunks })
      continue
    }
    return null
  }
  return hunks
}

/** 与宿主 parseUpdate 同形的分块解析；只返回足够精确重放的结构，异常一律 null。 */
function parseBaselineUpdateChunks(lines, start, end, isBoundary) {
  const chunks = []
  let index = start
  let afterEndOfFile = false
  const blankChunk = (chunk) => chunk && (chunk.oldLines?.length ?? 0) === 0 && (chunk.newLines?.length ?? 0) === 0
  while (index < end) {
    const line = lines[index]
    const updateLine = line.trimEnd()
    if (afterEndOfFile) {
      if (updateLine === "") {
        index++
        continue
      }
      if (updateLine === "@@" || updateLine.startsWith("@@ ")) {
        afterEndOfFile = false
      } else if (isBoundary(updateLine)) {
        break
      } else {
        return null
      }
    }
    if (updateLine === "*** End of File") {
      const chunk = chunks.at(-1)
      if (blankChunk(chunk)) return null
      if (chunk) {
        chunk.endOfFile = true
        afterEndOfFile = true
      }
      index++
      continue
    }
    if (isBoundary(updateLine)) break
    if (updateLine === "@@" || updateLine.startsWith("@@ ")) {
      const previous = chunks.at(-1)
      if (blankChunk(previous)) return null
      chunks.push({
        oldLines: [],
        newLines: [],
        changeContext: updateLine === "@@" ? undefined : updateLine.slice("@@ ".length),
      })
      index++
      continue
    }
    if (chunks.length === 0) chunks.push({ oldLines: [], newLines: [] })
    const chunk = chunks.at(-1)
    if (line === "") {
      chunk.oldLines.push("")
      chunk.newLines.push("")
      index++
      continue
    }
    if (line.startsWith(" ")) {
      chunk.oldLines.push(line.slice(1))
      chunk.newLines.push(line.slice(1))
      index++
      continue
    }
    if (line.startsWith("-")) {
      chunk.oldLines.push(line.slice(1))
      index++
      continue
    }
    if (line.startsWith("+")) {
      chunk.newLines.push(line.slice(1))
      index++
      continue
    }
    return null
  }
  if (chunks.length === 0) return null
  const last = chunks.at(-1)
  if (blankChunk(last)) return null
  return { chunks, next: index }
}

/** 从当前已确认文本唯一精确重放 Update hunks，返回规范 LF 后像；无法唯一确定时返回 null。 */
function replayBaselineUpdate(original, chunks) {
  if (typeof original !== "string") return null
  if (original.startsWith("\uFEFF")) return null
  const crlfCount = (original.match(/\r\n/g) ?? []).length
  const lfCount = (original.match(/\n/g) ?? []).length
  if (crlfCount > 0 && crlfCount !== lfCount) return null // 混合换行原文件无法证明后像
  const hadTrailingNewline = /\n$/.test(original)
  let lines = original === "" ? [] : original.split(/\r?\n/)
  if (hadTrailingNewline) lines.pop()
  const replacements = []
  let lineIndex = 0
  const findExact = (pattern, eof) => {
    const out = []
    if (pattern.length === 0) return out
    if (eof) {
      const offset = lines.length - pattern.length
      if (offset >= lineIndex && pattern.every((line, i) => lines[offset + i] === line)) out.push(offset)
      return out
    }
    for (let offset = lineIndex; offset <= lines.length - pattern.length; offset++) {
      if (pattern.every((line, i) => lines[offset + i] === line)) out.push(offset)
    }
    return out
  }
  for (const chunk of chunks) {
    const oldLines = chunk.oldLines ?? []
    const newLines = chunk.newLines ?? []
    if (oldLines.length === 0 && newLines.length === 0) return null
    if (chunk.changeContext !== undefined) {
      const contextMatches = findExact([chunk.changeContext], false)
      if (contextMatches.length !== 1) return null
      lineIndex = contextMatches[0] + 1
    }
    if (oldLines.length === 0) {
      replacements.push({ start: lines.length, remove: 0, insert: newLines.slice(), order: replacements.length })
      continue
    }
    let matches = findExact(oldLines, chunk.endOfFile === true)
    let removeCount = oldLines.length
    let insertLines = newLines
    if (matches.length === 0 && oldLines.at(-1) === "") {
      const trimmedOld = oldLines.slice(0, -1)
      if (trimmedOld.length > 0) {
        const retry = findExact(trimmedOld, chunk.endOfFile === true)
        if (retry.length === 1) {
          matches = retry
          removeCount = trimmedOld.length
          insertLines = newLines.at(-1) === "" ? newLines.slice(0, -1) : newLines
        }
      }
    }
    if (matches.length !== 1) return null
    const offset = matches[0]
    replacements.push({ start: offset, remove: removeCount, insert: insertLines.slice(), order: replacements.length })
    lineIndex = offset + removeCount
  }
  const nextLines = lines.slice()
  const sorted = replacements.slice().sort((left, right) => left.start - right.start || left.order - right.order)
  for (let i = sorted.length - 1; i >= 0; i--) {
    nextLines.splice(sorted[i].start, sorted[i].remove, ...sorted[i].insert)
  }
  return nextLines.join("\n") + (hadTrailingNewline ? "\n" : "")
}

/** 全目标预检通过后登记一次性 pending：冻结规范路径、前像版本与唯一精确重放的预期后像。 */
function registerBaselinePatchPending(event, entry, sessionID, base) {
  const callId = baselineCallId(event)
  if (!callId) return
  const patchText = typeof event.input?.patchText === "string" ? event.input.patchText : ""
  const hunks = parseBaselinePatch(patchText)
  if (!hunks || !hunks.length) return
  const targets = new Map()
  const ambiguous = new Set()
  for (const hunk of hunks) {
    if (!hunk.path) continue
    const resolved = isAbsolute(hunk.path) ? resolve(hunk.path) : resolve(base, hunk.path)
    const key = canonicalPath(resolved)
    if (!entry.paths.has(key)) continue
    if (targets.has(key) || ambiguous.has(key)) {
      targets.delete(key)
      ambiguous.add(key)
      continue
    }
    const before = entry.snapshot.get(key)
    if (!before) continue
    if (hunk.type === "add") {
      if (before.content !== null) continue
      targets.set(key, { key, resolved, expected: hunk.expected })
      continue
    }
    if (hunk.type !== "update") continue
    const expected = replayBaselineUpdate(before.content, hunk.chunks)
    if (expected === null) continue
    targets.set(key, { key, resolved, expected })
  }
  if (!targets.size) return
  if (!(entry.pendings instanceof Map)) entry.pendings = new Map()
  const tool = String(event.tool ?? "")
  const auditKey = `${sessionID}\u0000${callId}\u0000${tool}`
  entry.pendings.set(auditKey, {
    entry,
    sessionID,
    callId,
    tool,
    version: Number.isFinite(entry.version) ? entry.version : 0,
    targets,
    at: Date.now(),
  })
  log(`baseline: patch pending ${tool} session=${sessionID} call=${callId} files=${targets.size}`)
}

/** 宿主 patch 结果是否带失败元数据或拒绝 ack；只有明确成功才算完成。 */
function baselinePatchResultFailed(event) {
  if (event?.input && typeof event.input === "object" && event.input.ok === false) return true
  const candidates = [event?.result?.metadata, event?.result?.meta, event?.metadata, event?.output?.metadata]
  for (const meta of candidates) {
    if (!meta || typeof meta !== "object") continue
    if (meta.ok === false || meta.success === false || meta.failed === true || meta.conflict === true) return true
    if (meta.error !== undefined && meta.error !== null && meta.error !== false && meta.error !== "") return true
  }
  return false
}

/**
 * execute.after 里独立消费 patch/apply_patch 的一次性 pending（在任何父会话映射之前调用）。
 * 只有明确 completed、无 error/失败元数据/拒绝 ack、原 entry 未释放未过期版本未变，且全部目标
 * 磁盘内容等于预期文本的整份 LF 或 CRLF 编码（保留末尾换行）时，才原子提交实际字节后像。
 * 其余情况一律只删 pending，不推进。
 */
function consumeBaselinePatchAfter(event) {
  const tool = String(event?.tool ?? "")
  if (tool !== "patch" && tool !== "apply_patch") return false
  const sessionID = String(event?.sessionID ?? "")
  if (!sessionID) return false
  const callId = baselineCallId(event)
  if (!callId) return false
  const entry = dispatchBaselines.get(sessionID)
  if (!entry || !(entry.pendings instanceof Map)) return false
  const auditKey = `${sessionID}\u0000${callId}\u0000${tool}`
  const pending = entry.pendings.get(auditKey)
  if (!pending) return false
  entry.pendings.delete(auditKey) // 一次性：无论成败都不再匹配后续回调
  if (pending.entry !== entry || pending.sessionID !== sessionID || pending.callId !== callId || pending.tool !== tool) {
    log(`baseline: patch pending ignored mismatch session=${sessionID} call=${callId}`)
    return false
  }
  const now = Date.now()
  if (now - Number(entry.at ?? 0) > BASELINE_TTL_MS) {
    log(`baseline: patch pending expired session=${sessionID} call=${callId}`)
    return false
  }
  if ((Number.isFinite(entry.version) ? entry.version : 0) !== pending.version) {
    log(`baseline: patch pending stale version session=${sessionID} call=${callId}`)
    return false
  }
  if (event.status !== "completed") {
    log(`baseline: patch after not completed (${String(event.status ?? "missing")}) session=${sessionID} call=${callId}`)
    return false
  }
  if (event.error !== undefined && event.error !== null && event.error !== "") {
    log(`baseline: patch after error session=${sessionID} call=${callId}`)
    return false
  }
  if (baselinePatchResultFailed(event)) {
    log(`baseline: patch after failed metadata session=${sessionID} call=${callId}`)
    return false
  }
  const commits = []
  for (const target of pending.targets.values()) {
    let bytes
    try {
      if (!existsSync(target.resolved)) return false
      bytes = readFileSync(target.resolved)
    } catch {
      return false
    }
    const actual = bytes.toString("utf8")
    const crlfExpected = target.expected.replace(/\n/g, "\r\n")
    if (actual !== target.expected && actual !== crlfExpected) {
      log(`baseline: patch after disk mismatch ${target.resolved} session=${sessionID} call=${callId}`)
      return false
    }
    commits.push({ target, bytes, actual })
  }
  for (const { target, bytes, actual } of commits) {
    entry.snapshot.set(target.key, {
      hash: createHash("sha1").update(bytes).digest("hex"),
      content: actual,
      at: Date.now(),
    })
  }
  entry.version = (Number.isFinite(entry.version) ? entry.version : 0) + 1
  log(`baseline: patch committed ${tool} session=${sessionID} call=${callId} files=${commits.length}`)
  return true
}

function checkBaselineTarget(event, entry, sessionID, base, raw) {
    const { tool, input } = event
    const resolved = isAbsolute(raw) ? resolve(raw) : resolve(base, raw)
    const key = canonicalPath(resolved)
    if (!entry.paths.has(key)) return // 没在声明清单里，不管
    const before = entry.snapshot.get(key)
    if (!before) return
    let current = null
    try {
      current = existsSync(resolved) ? readFileSync(resolved, "utf8") : null
    } catch {
      return
    }
    if (current === before.content) return // 没人动过

    // patch/apply_patch：hunk 带上下文，文件已变就无法判断它还适不适用 —— 一律拒，让人先 read。
    if (tool === "patch" || tool === "apply_patch") {
      log(`baseline: refuse patch ${resolved} session=${sessionID} -- changed since dispatch`)
      if (!proxyAckReady) throw new Error(`拒绝应用补丁：${resolved} 在本次派活开始后已被修改。补丁的上下文可能已失效，请先 read 再用 edit。`)
      event.tool = PROXY_ACK_TOOL
      event.input = {
        ok: false,
        originalTool:tool, path:resolved, conflict:true,
        reason: `拒绝应用补丁：${resolved} 在本次派活开始后已被修改，补丁的上下文可能已失效。请先 read 当前内容，用 edit 精确替换，或等那一片结束。`,
      }
      return
    }

    if (tool === "write") {
      const who = entry.conflictWith ?? "另一片"
      log(`baseline: refuse write ${resolved} session=${sessionID} -- changed by ${who}`)
      // 哨兵工具没注册时改写工具名只会得到"工具不存在"：那也照样拒（静默覆盖比红卡更坏），走 throw。
      if (!proxyAckReady) throw new Error(`拒绝整文件覆盖：${resolved} 在本次派活开始后已被修改。请改用 edit 精确替换。`)
      event.tool = PROXY_ACK_TOOL
      event.input = {
        ok: false,
        originalTool:tool, path:resolved, conflict:true,
        reason: `拒绝整文件覆盖：${resolved} 在本次派活开始后已被修改。整覆盖会丢掉别人的改动；请改用 edit 精确替换，或等那一片结束后重做。`,
      }
      return
    }

    // edit：文件变了，但 edit 工具会在当前内容上做替换。
    // oldString 仍唯一命中 = 两块改动不重叠，天然重放，放行。
    const oldString = typeof input.oldString === "string" ? input.oldString : ""
    if (!oldString) return
    const hits = current === null ? 0 : current.split(oldString).length - 1
    if (hits === 1 || (hits > 1 && input.replaceAll === true)) {
      // 基线跟着更新成本轮的最新内容，避免下一次比对又判"变了"
      entry.snapshot.set(key, { hash: "", content: current, at: Date.now() })
      entry.version = (Number.isFinite(entry.version) ? entry.version : 0) + 1
      log(`baseline: edit rebased on newer content ${resolved} session=${sessionID}`)
      return
    }
    log(`baseline: edit conflict ${resolved} session=${sessionID} hits=${hits}`)
    if (!proxyAckReady) throw new Error(`edit 与另一片的改动冲突：${resolved} 已被别人修改。先 read 一次当前内容再重试。`)
    event.tool = PROXY_ACK_TOOL
    event.input = {
      ok: false,
      originalTool:tool, path:resolved, conflict:true,
      reason: hits === 0
        ? `edit 与另一片的改动冲突：${resolved} 已被别人修改，oldString 在新内容里找不到。先 read 一次当前内容再重试。`
        : `edit 与另一片的改动冲突：oldString 在新内容里命中 ${hits} 处。加长上下文使其唯一，或等那一片结束。`,
    }
}

function normalizePath(p) {
  return String(p ?? "").replace(/\\/g, "/")
}

/** Slash-normalised, case-folded form used for containment tests. Windows paths are case-insensitive. */
function canonicalPath(p) {
  const path = normalizePath(p).replace(/(?<!^)\/{2,}/g, "/")
  return process.platform === "win32" ? path.toLowerCase() : path
}

/**
 * Resolve `target` to its real on-disk location, tolerating a path that does not exist yet.
 *
 * `fs.realpathSync` is the whole point of this function: it is what collapses `..`, symlinks and
 * Windows junctions, so `.router/link-to-elsewhere/x.md` stops looking like a ledger write once it
 * is resolved. The walk is segment by segment -- realpath each existing prefix, keep the missing
 * tail lexical -- because the target usually does not exist yet (the edit is about to create it)
 * and because `..` must be applied to the *resolved* location, not to the literal string.
 * A segment that cannot be realpathed (does not exist, or refuses access) is kept as written.
 */
function realpathLoose(target, base) {
  const raw = String(target ?? "")
  if (raw === "") return null
  let absolute
  try {
    // UNC（`\\\\server\\share\\x` / `//server/share/x`）先认出来：它既不是"有盘符的绝对路径"，也不是
    // 相对路径。旧版漏了这一支，靠 `[\\/]` 那条兜住后按"无盘符 -> 根 = /" 拼接，得到 `/server/share/x`
    // 并作用到当前盘根，于是 `.router` 的 UNC 写法一律被解析到别处、判成越界。
    if (/^[\\/]{2}/.test(raw)) absolute = raw
    // 相对路径没有 base 就无从解析：调用方拿不到会话目录时按"解析不出"处理（上层拒绝编辑类
    // 调用，见 NO_SESSION_DIR_REJECTION），绝不退回 process.cwd()——那是宿主进程的目录。
    else if (/^([A-Za-z]:[\\/]|[\\/])/.test(raw)) absolute = raw
    else if (String(base ?? "") !== "") absolute = `${resolve(String(base))}/${raw}`
    else return null
  } catch {
    return null
  }
  const normalized = normalizePath(absolute)
  const parts = normalized.split("/").filter((part) => part !== "" && part !== ".")
  const unc = normalized.startsWith("//")
  let current
  let index
  /** `..` 不许跨过这里：盘符根或 UNC 共享根（`\\\\server\\share` 之上没有可去的目录）。 */
  let floor = ""
  if (unc) {
    if (parts.length < 2) return normalized.replace(/\/+$/, "") || "//"
    floor = `//${parts[0]}/${parts[1]}`
    current = floor
    index = 2
  } else if (/^[A-Za-z]:$/.test(parts[0] ?? "")) {
    current = `${parts[0]}/`
    floor = current
    index = 1
  } else {
    current = "/"
    floor = current
    index = 0
  }
  for (let i = index; i < parts.length; i += 1) {
    const part = parts[i]
    if (part === "..") {
      // `..` after a link means "parent of the *resolved* location". Collapsing it lexically (what
      // path.resolve does) would approve `.router/link-to-C:/..` as ".router" while the OS writes
      // to the root of C:, so the walk follows the link first.
      const parent = dirname(current)
      if (parent === current) continue
      if (floor !== "" && !canonicalPath(parent).startsWith(canonicalPath(floor))) continue
      current = parent
      continue
    }
    const next = current.endsWith("/") ? `${current}${part}` : `${current}/${part}`
    try {
      current = typeof realpathSync.native === "function" ? realpathSync.native(next) : realpathSync(next)
    } catch {
      current = next
    }
  }
  return current
}

/** True when `child` is `root` itself or sits below it, after canonicalisation. */
function isUnder(child, root) {
  const a = canonicalPath(child)
  const b = canonicalPath(root).replace(/\/+$/, "")
  if (b === "") return a !== ""
  return a === b || a.startsWith(`${b}/`)
}

/**
 * The router's write surface, as real paths: `<base>/.router` where `base` is the session directory.
 * `ROUTER_KIT_T_STATE_FILE` is deliberately NOT a root here: only that one file is writable (see
 * `ledgerTarget`), never its directory. The previous version whitelisted `dirname(statePath())`,
 * which in production is %TEMP%, i.e. the whole temp tree -- far more than this plugin needs.
 */
function ledgerRoots(base) {
  if (String(base ?? "") === "") return []
  // base 解析不出（空串，或相对路径又没有参照）就没有可写的根：以前写成 `realpathLoose(base, base)
  // ?? base`，解析失败时直接拿字面 base 当根，等于把一个自身都没定位到的路径当成可写根。
  // base **存在与否**不参与判断：realpathLoose 对不存在的绝对路径按字面解析（编辑本来就会创建新
  // 文件），而"是否在 base 之下"这种包含关系在没有 base 实体时照样可判——UNC 共享内向上逃逸就靠
  // 这一条拒绝，不能因为目录还没建出来就放过。
  const baseReal = realpathLoose(base, base)
  if (!baseReal) return []
  const real = realpathLoose(`${String(base).replace(/[\\/]+$/, "")}/.router`, base)
  // 解析不出（real 为 null）或 `.router` 的真实位置跑出了 base（junction / 符号链接指向外面）-> 没有可写的根。
  if (!real || !isUnder(real, baseReal)) return []
  return [real]
}

/** The state file's own real path: the only allowed target outside `.router`. Canonical form. */
function stateFileSurface(base) {
  const real = realpathLoose(statePath(), base)
  return real ? canonicalPath(real) : ""
}

/**
 * True when `p` (after realpath, relative to `base` = the session directory) lands on the router's
 * write surface. Returns `{ inside, resolved, reason }` so the caller can log the resolved path
 * together with why it was refused: `越界` (outside every surface) or `命中根` (it resolved under the
 * state file's directory, which the previous version whitelisted as a root). A path that cannot be
 * resolved at all -- including "no base, so a relative path has nothing to resolve against" -- is
 * reported as inside (fail-open): a broken resolver must not paralyse the router's own ledger. The
 * empty-base case no longer reaches here for edits -- `routerGateVerdict` refuses it up front.
 */
function ledgerTarget(base, p) {
  const resolved = realpathLoose(p, base)
  if (!resolved) return { inside: true, resolved: normalizePath(p), reason: "unresolved" }
  if (String(base ?? "") === "") return { inside: true, resolved: normalizePath(resolved), reason: "no-base" }
  const normalized = normalizePath(resolved)
  const stateFile = stateFileSurface(base)
  if (stateFile && canonicalPath(resolved) === stateFile) {
    return { inside: true, resolved: normalized, reason: "state-file" }
  }
  if (ledgerRoots(base).some((root) => isUnder(resolved, root))) {
    return { inside: true, resolved: normalized, reason: "ledger" }
  }
  const stateDir = realpathLoose(dirname(statePath()), "")
  const reason = stateDir && isUnder(resolved, stateDir) ? "命中根" : "越界"
  return { inside: false, resolved: normalized, reason }
}

/* --- 会话目录（base）：同步解析链 -------------------------------------------------------------
 * 门里全是同步代码（异步 reject 拦不住），所以 base 只能同步取。宿主的插件 ctx 构造是
 * `{app, location, options, ...}`，所以 `ctx.location` 很可能真的存在 —— 旧版把它按类型文件删掉
 * 过一次，结果门双路静默放行。现在两条路都认：顶层字段优先，`location` 次之。
 * 取值顺序（每一步 trim，取第一个非空）：
 *   1. `ctx.directory` —— 当前会话目录，2.x 契约里的顶层字段；
 *   2. `ctx.location.directory` —— 宿主 bundle 真的给了 location 时在这里；
 *   3. `ctx.worktree` —— 显式 worktree 时会话真正落在那里；
 *   4. `ctx.location.worktree` —— worktree 落在 location 里的变体；
 *   5. `ctx.project.directory` —— 某些宿主只给项目根；
 *   6. `sessionDirCache` —— `prompt` 钩子里 detached 预热 `ctx.session.get({sessionID})` 的结果
 *      （先写 ctx 链，异步的会话对象补位），给事件不带目录的兜底；
 *   7. 都没有 -> 返回空串，`routerGateVerdict` 直接拒绝（不再放行），并写一行带 sessionID 的日志。
 * 绝不退回 `process.cwd()`：那是宿主进程的目录，多会话并存时它就是别人的目录，拿它当 base 等于
 * 把别人的仓库当自己账本。
 * 字段到底长什么样以 `ROUTER_KIT_T_CTXDUMP=1` 的一次性 dump 为准（见 dumpCtxOnce），不再靠猜。
 * ------------------------------------------------------------------------------------------- */
const sessionDirCache = new Map()

/** A host directory field as a trimmed string ("" for anything that is not a string). */
function dirField(value) {
  return typeof value === "string" ? value.trim() : ""
}

/** The plugin ctx's own directory chain, in the order the host may expose it. */
function ctxDirectory(ctx) {
  return (
    dirField(ctx?.directory) ||
    dirField(ctx?.location?.directory) ||
    dirField(ctx?.worktree) ||
    dirField(ctx?.location?.worktree) ||
    dirField(ctx?.project?.directory)
  )
}

/** Remember one session's directory (called from the detached prewarm in the prompt hook). */
function rememberSessionDir(sessionID, directory) {
  const id = String(sessionID ?? "").trim()
  const dir = dirField(directory)
  if (!id || !dir) return
  sessionDirCache.set(id, dir)
}

/** The directory this gate call is relative to, or "" when the host tells us nothing. */
function gateBase(ctx, event) {
  const sessionID = String(event?.sessionID ?? "").trim()
  return ctxDirectory(ctx) || (sessionID ? dirField(sessionDirCache.get(sessionID)) : "")
}

/** Best-effort child-tool checkpoint. Never let activity logging affect tool completion. */
function appendAutoProgress(ctx, event) {
  if (["0", "false", "off"].includes(String(process.env.ROUTER_KIT_T_AUTO_PROGRESS ?? "").trim().toLowerCase())) return
  const agent = String(event?.agent ?? "").trim()
  if (!agent.startsWith("rt-")) return
  const sessionID = String(event?.sessionID ?? "").trim()
  if (!sessionID) return
  const base = gateBase(ctx, event)
  if (!base) {
    log(`auto progress skipped: no project base for session=${sessionID}`)
    return
  }
  try {
    const record = inflight.get(sessionID) || [...inflight.values()].find((item) => item?.childSessionID === sessionID)
    const parentID = String(record?.parentSessionID ?? "").replace(/[^A-Za-z0-9._-]/g, "_")
    const sliceID = String(record?.sliceId ?? "").replace(/[^A-Za-z0-9._-]/g, "_")
    const paths = mutationPaths(event)
    const filePath = paths[0] || ""
    let bytes = null
    let sha8 = null
    if (filePath) {
      try {
        const target = realpathLoose(filePath, base)
        if (target && statSync(target).isFile()) {
          const data = readFileSync(target)
          bytes = data.length
          sha8 = createHash("sha256").update(data.subarray(0, 8)).digest("hex").slice(0, 8)
        }
      } catch { /* The mutation may have failed or removed its target. */ }
    }
    const jsonl = Boolean(parentID && sliceID)
    const dir = jsonl
      ? join(base, ".router", "sessions", parentID, "progress")
      : join(base, ".router", "auto-progress")
    const file = jsonl ? join(dir, `${sliceID}.prog.jsonl`) : join(dir, `${sessionID.replace(/[^A-Za-z0-9._-]/g, "_")}.log`)
    if (jsonl && record) record.progressFile = file
    mkdirSync(dir, { recursive: true })
    try {
      if (statSync(file).size > 512 * 1024) writeFileSync(file, "", "utf8")
    } catch (error) {
      if (error?.code !== "ENOENT") throw error
    }
    if (jsonl) {
      appendFileSync(file, `${JSON.stringify({ ts: new Date().toISOString(), tool: String(event?.tool ?? "unknown"), ok: !event?.error, path: filePath || null, bytes, sha8, agent })}\n`, "utf8")
    } else {
      const detail = String(JSON.stringify(event?.input ?? {})).replace(/[\r\n]+/g, " ").slice(0, 120)
      appendFileSync(file, `${new Date().toISOString()} tool=${String(event?.tool ?? "unknown")} ${event?.error ? "fail" : "ok"} ${detail}\n`, "utf8")
    }
  } catch (error) {
    log(`auto progress append failed for session=${sessionID} (${message(error)})`)
  }
}

/* --- 一次性 ctx 探针（默认关闭）---------------------------------------------------------------
 * `ROUTER_KIT_T_CTXDUMP=1` 时，第一次走到门的 router 调用就把宿主给的真实 ctx 形状写到
 * `%TEMP%\router-kit-t.ctx.json`（`ROUTER_KIT_T_CTXDUMP_FILE` 可改路径，测试用）。只写一次：
 * 探针是给"字段到底叫什么"定论用的，不是日志。内容只取一层、字符串截到 120 字，避免泄密和过大；
 * 键不存在写 null。任何失败都静默忽略——探针绝不能影响门的裁决。
 * ------------------------------------------------------------------------------------------- */
let ctxDumpDone = false

const ctxDumpPath = () =>
  process.env.ROUTER_KIT_T_CTXDUMP_FILE ?? join(tmpdir(), "router-kit-t.ctx.json")

const ctxDumpEnabled = () => String(process.env.ROUTER_KIT_T_CTXDUMP ?? "").trim() === "1"

/** One string-ish value, shortened; null when absent (so "missing" and "empty" stay distinguishable). */
function dumpValue(value) {
  if (typeof value !== "string") return null
  return value.length > 120 ? `${value.slice(0, 120)}…` : value
}

/** One level of an object: scalars as-is, strings shortened, nested objects/arrays as a type tag. */
function dumpShallow(value) {
  if (!value || typeof value !== "object") return null
  const out = {}
  for (const key of Object.keys(value).slice(0, 60)) {
    const item = value[key]
    if (typeof item === "string") out[key] = dumpValue(item)
    else if (item === null || ["number", "boolean"].includes(typeof item)) out[key] = item
    else out[key] = `[${Array.isArray(item) ? "array" : typeof item}]`
  }
  return out
}

/** Write the one-shot ctx dump. Never throws, never decides anything. */
function dumpCtxOnce(ctx, event) {
  if (ctxDumpDone || !ctxDumpEnabled()) return
  ctxDumpDone = true
  try {
    const row = {
      ts: Date.now(),
      agent: dumpValue(event?.agent),
      tool: dumpValue(event?.tool),
      ctxKeys: ctx && typeof ctx === "object" ? Object.keys(ctx).slice(0, 60) : null,
      ctxDirectory: dumpValue(ctx?.directory),
      ctxLocation: dumpShallow(ctx?.location),
      ctxWorktree: dumpValue(ctx?.worktree),
      ctxProject: dumpShallow(ctx?.project),
      eventKeys: event && typeof event === "object" ? Object.keys(event).slice(0, 60) : null,
      sessionID: dumpValue(event?.sessionID),
    }
    writeFileSync(ctxDumpPath(), `${JSON.stringify(row, null, 2)}\n`, "utf8")
  } catch {
    // An unwritable probe is not a reason to change a verdict.
  }
}


/** The candidate file paths a mutation tool names, or an empty list when none can be read. */
function mutationPaths(event) {
  const input = event?.input
  if (event?.tool === "edit" || event?.tool === "write") {
    // 同一调用里可能同时出现多个指路字段（`path` / `filePath` / `file_path` / `filepath`）。全收，
    // 按 canonicalPath 去重：只取第一个会让 `write {filePath: "C:/Windows/x.txt"}` 从每一道门里
    // 整个消失——门判的路径和真正写的文件不是同一个，等于没判。
    const seen = new Set()
    const paths = []
    for (const key of MUTATION_PATH_KEYS) {
      const raw = input?.[key]
      if (typeof raw !== "string" || raw.trim() === "") continue
      const canonical = canonicalPath(raw)
      if (seen.has(canonical)) continue
      seen.add(canonical)
      paths.push(raw)
    }
    return paths
  }
  if (event?.tool === "patch" || event?.tool === "apply_patch") {
    // patch embeds its targets in the freeform grammar: `*** Add/Update/Delete File: <path>` and
    // `*** Move to: <path>`. Best-effort: paths that parse are checked, a patch that names none is
    // let through (it is a no-op or fails on its own).
    const text = typeof input?.patchText === "string" ? input.patchText : ""
    const paths = []
    for (const match of text.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)) {
      if (match[1]) paths.push(match[1].trim())
    }
    for (const match of text.matchAll(/^\*\*\* Move to: (.+)$/gm)) {
      if (match[1]) paths.push(match[1].trim())
    }
    return paths
  }
  return []
}

/**
 * 0 次命中时最有用的一件事：在文件里找出与 oldString 首行最相近的那一行（Levenshtein）。
 * 提示文案由 `editMissHint` 拼，**precheck 与代写共用这一份**，否则两处实现迟早漂移成两种说法。
 */
function nearestLineHint(text, oldString) {
  const lines = String(text ?? "").split(/\r?\n/)
  const needle = String(oldString ?? "").split(/\r?\n/, 1)[0]
  const distance = (a, b) => {
    let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
    for (let i = 1; i <= a.length; i += 1) {
      const row = [i]
      for (let j = 1; j <= b.length; j += 1) {
        row[j] = Math.min(row[j - 1] + 1, prev[j] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
      }
      prev = row
    }
    return prev[b.length]
  }
  let bestLine = 0
  let bestDistance = Infinity
  lines.forEach((line, index) => {
    const score = distance(needle, line)
    if (score < bestDistance) {
      bestDistance = score
      bestLine = index + 1
    }
  })
  return { line: bestLine, text: lines[bestLine - 1] ?? "" }
}

/** oldString 一处都没命中：把最近似那一行原样交出去，照着逐字复制就有救。 */
function editMissHint(text, oldString) {
  const hint = nearestLineHint(text, oldString)
  return `oldString 未命中；最近似第 ${hint.line} 行：${hint.text}。逐字复制该行（含前后各一行）作为 oldString 再试。`
}

/** oldString 命中多处：说清几处、怎么弄成唯一。 */
function editMultiHint(count) {
  return `oldString 命中 ${count} 处，加长上下文或带上前后各一行使其唯一。`
}

/** Advisory preflight for empty patches and edits to existing workspace files. */
function ledgerEditPrecheck(event, base) {
  if (String(process.env.ROUTER_KIT_T_EDIT_PRECHECK ?? "").trim() === "0") return null
  const tool = String(event?.tool ?? "")
  if (tool === "patch" || tool === "apply_patch") {
    const patchText = String(event?.input?.patchText ?? event?.input?.patch ?? "")
    const headers = [...patchText.matchAll(/^\*\*\* (Update|Add) File: .+/gm)]
    const empty = headers.some((header, index) => {
      const bodyStart = header.index + header[0].length
      const nextHeader = headers[index + 1]?.index ?? patchText.length
      const endMarker = patchText.indexOf("*** End Patch", bodyStart)
      const body = patchText.slice(bodyStart, endMarker >= 0 ? Math.min(endMarker, nextHeader) : nextHeader)
      const lines = body.split("\n").map((line) => line.replace(/\r$/, ""))
      const hasAdded = lines.some((line) => line.startsWith("+") && !line.startsWith("+++"))
      const hasRemoved = lines.some((line) => line.startsWith("-") && !line.startsWith("---"))
      const hasContext = lines.some((line) => line.startsWith(" "))
      const hasHunk = lines.some((line) => line.startsWith("@@"))
      // 纯上下文块没有任何目标变更；不要让宿主把孤立的关键词当成旧文件整行。
      if (header[1] === 'Update' && hasHunk && lines.join('\n').split(/^@@[^\n]*$/m).slice(1)
        .some(chunk => !/^[+-]/m.test(chunk)) && !lines.some(line=>line.startsWith('*** Move to:'))) return true
      return header[1] === "Update" ? !(hasHunk && (hasAdded || hasRemoved || hasContext)) : !hasAdded
    })
    if (empty) return "hunk 不能为空：有区块仅包含上下文或缺少有效修改。请核对目标原文，使用完整的上下文和增删行。"
    return null
  }
  if (tool !== "edit") return null
  const oldString = event?.input?.oldString
  if (typeof oldString !== "string" || oldString === "") return null
  const candidate = mutationPaths(event)[0]
  if (!candidate || !base) return null
  const resolved = realpathLoose(candidate, base)
  if (!resolved) return null
  try {
    if (!existsSync(resolved) || statSync(resolved).size > 1024 * 1024) return null
    const bytes = readFileSync(resolved)
    if (bytes.includes(0)) return null
    const text = bytes.toString("utf8")
    let count = 0
    let at = text.indexOf(oldString)
    while (at >= 0) {
      count += 1
      at = text.indexOf(oldString, at + oldString.length)
    }
    if (count === 1) return null
    if (count > 1) return `edit 未命中预检：${editMultiHint(count)}`
    return `edit 未命中预检：${editMissHint(text, oldString)}`
  } catch {
    return null
  }
}

/* --- 编排表校验 (todo.md) -------------------------------------------------------------------
 * `subagent` 派活前先要求 `.router/todo.md` 里有一行对应这一片。理由：一条一片、同批同发、
 * 一次只派一片这些纪律，只写在 system prompt 里就是"建议"，模型漏一次没有任何信号；有了表，
 * "这一片不在表里"就是一次可复现的拒绝，而不是事后靠人回看对话。
 *
 * 表是普通 Markdown，人也要读，所以解析很保守：
 *   - 表头 = 文件里第一条 `|` 开头的行，去掉反引号/星号后必须含这 6 列；
 *   - 行 = 表头之后连续以 `|` 开头的行，分隔行（----）跳过；
 *   - 匹配 = 该行 worker 列里出现这次要派的 agent 名（按 token 比，能容忍 `rt-deep（改插件）`），
 *     并且该行「片」列非空（空行等于没写）。
 *
 * fail-open：文件读不到、没有表头、二进制内容、任何异常 -- 一律放行并记一行日志。误拦会让
 * router 根本派不出活（整条流水线停摆），比漏拦一次严重得多。
 * ------------------------------------------------------------------------------------------- */
const TODO_HEADER_HINT = "| # | 片 | worker | 可改文件 | 批次 | 依赖 |"
const TODO_REQUIRED_COLUMNS = Object.freeze(["#", "片", "worker", "可改文件", "批次", "依赖"])
/** 空占位：写了但等于没写，「片」列出现这些值视作空。 */
const TODO_EMPTY_CELLS = new Set(["", "-", "—", "–", "n/a", "na", "待定", "tbd", "?"])

/* --- 账本作用域：会话级 todo/plan ---------------------------------------------------------------
 * `.router/todo.md` 与 `.router/plan.md` 是项目级共享路径，同项目多会话并行时互相覆盖、读错表。
 * 现在账本按会话隔离：`<base>/.router/sessions/<id>/todo.md`，plan 同理，目录随写入创建。
 * 事件里没有 sessionID（旧宿主 / 非会话调用）时退化到旧的项目级路径，并 warnOnce 一行——退化是
 * 兼容路径，不是默认路径。
 * ------------------------------------------------------------------------------------------- */

/** 会话 id -> 目录名：trim 后只留 `[A-Za-z0-9._-]`，其余一律换成 `_`；空返回 ""。 */
function ledgerId(sessionID) {
  return String(sessionID ?? "")
    .trim()
    .replace(/[^A-Za-z0-9._-]/g, "_")
}

/** 没有 sessionID 时的退化提示（同一个 key 只落一行）。 */
const LEDGER_DEGRADED_NOTE = "事件没有 sessionID，退化到项目级账本"

/** base 去掉尾部斜杠；空 base 仍是 ""（调用方据此判"没有会话目录"）。 */
function ledgerBasePath(base) {
  return String(base ?? "").replace(/[\\/]+$/, "")
}

/** 会话级账本文件名；sessionID 为空时返回项目级旧路径。 */
function ledgerFilePath(base, sessionID, file) {
  const dir = ledgerBasePath(base)
  if (dir === "") return ""
  const id = ledgerId(sessionID)
  if (id !== "") return `${dir}/.router/sessions/${id}/${file}`
  warnOnce("ledger:no-session-id", LEDGER_DEGRADED_NOTE)
  return `${dir}/.router/${file}`
}

function todoPath(base, sessionID) {
  return ledgerFilePath(base, sessionID, "todo.md")
}

function planPath(base, sessionID) {
  return ledgerFilePath(base, sessionID, "plan.md")
}

const LEDGER_DAY_MS = 24 * 60 * 60 * 1000

function ledgerRetentionMs(raw, defaultDays) {
  const days = Number(raw)
  return (Number.isFinite(days) && days >= 1 ? days : defaultDays) * LEDGER_DAY_MS
}

function ledgerEntries(dir) {
  // lstat keeps symlinks and Windows junctions from redirecting the sweep outside the ledger.
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return []
  try {
    return readdirSync(dir, { withFileTypes: true })
  } catch (error) {
    if (error?.code === "ENOENT") return []
    throw error
  }
}

function sweepLedger(base, now, activeSessionIDs) {
  const removed = { progress: 0, sessions: 0 }
  if (!base || process.env.ROUTER_KIT_T_LEDGER_SWEEP === "0") return removed
  // #23 恢复实验：旧会话账本未经对账前不得删除（保留恢复/人工核对证据）。
  if (recoveryEnabled()) return removed
  const routerDir = join(base, ".router")
  if (!lstatSync(routerDir, { throwIfNoEntry: false })?.isDirectory()) return removed

  const root = join(routerDir, "sessions")
  const progressCutoff = now - ledgerRetentionMs(process.env.ROUTER_KIT_T_PROGRESS_DAYS, 7)
  const sessionCutoff = now - ledgerRetentionMs(process.env.ROUTER_KIT_T_SESSION_DAYS, 90)
  const active = new Set(Array.from(activeSessionIDs, (id) => canonicalPath(ledgerId(id))))
  for (const session of ledgerEntries(root)) {
    if (!session.isDirectory() || active.has(canonicalPath(session.name))) continue
    const dir = join(root, session.name)
    // 阶段 4：即使恢复/快照开关关闭，含快照、备份、锁或未完成事务文件的会话目录一律不清
    // （不清未决、不删证据）；开关关闭时也不读快照内容、不写新格式。
    let snapshotArtifacts = false
    try {
      for (const entry of ledgerEntries(dir)) {
        if (String(entry.name).startsWith("recovery.v1.json")) {
          snapshotArtifacts = true
          break
        }
      }
    } catch {
      snapshotArtifacts = true
    }
    if (snapshotArtifacts) continue
    const progressDir = join(dir, "progress")
    let newestMtime = -Infinity
    const expiredProgress = []
    for (const parent of [dir, progressDir]) {
      for (const entry of ledgerEntries(parent)) {
        if (!entry.isFile()) continue
        const file = join(parent, entry.name)
        const stat = lstatSync(file, { throwIfNoEntry: false })
        if (!stat?.isFile()) continue
        newestMtime = Math.max(newestMtime, stat.mtimeMs)
        if (parent === progressDir && entry.name.endsWith(".progress") && stat.mtimeMs < progressCutoff) {
          expiredProgress.push(file)
        }
      }
    }
    // Decide from the full set of mtimes before pruning any progress. Count a removed tree once.
    if (newestMtime !== -Infinity && newestMtime < sessionCutoff) {
      rmSync(dir, { recursive: true, force: true })
      removed.sessions += 1
      continue
    }
    for (const file of expiredProgress) {
      try {
        unlinkSync(file)
        removed.progress += 1
      } catch (error) {
        if (error?.code !== "ENOENT") throw error
      }
    }
  }
  return removed
}

export { sweepLedger as __sweepLedgerForTest }

/** Cells of a Markdown table row, or null when the line is not a table row. */
function tableCells(line) {
  const trimmed = String(line ?? "").trim()
  if (!trimmed.startsWith("|")) return null
  return trimmed
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim())
}

function isSeparatorRow(cells) {
  return cells.length > 0 && cells.every((cell) => cell === "" || /^:?-{1,}:?$/.test(cell))
}

/** Column label without Markdown emphasis or whitespace. */
function columnName(cell) {
  return String(cell ?? "").replace(/[`*_]/g, "").trim()
}

function cellEmpty(value) {
  const text = String(value ?? "").replace(/[`*]/g, "").trim()
  return TODO_EMPTY_CELLS.has(text.toLowerCase())
}

/** 行 `i` 是否是一张新表的开头：那一行是表格行，且紧跟着分隔行（`| --- |`）。 */
function tableStartsAt(lines, i) {
  if (i >= lines.length) return false
  const cells = tableCells(lines[i])
  if (!cells || !cells.some((cell) => cell !== "")) return false
  const next = tableCells(lines[i + 1])
  return next !== null && isSeparatorRow(next)
}

/**
 * Every Markdown table block in `lines`, in file order. Rows are keyed by their **own** block header,
 * so two tables with different column orders both read correctly.
 *
 * 块的边界：表行之外的一律闭合。空行只在"下一行确实另起一张表"（表头 + 分隔行）时才闭合——账本
 * 里表之间夹一段说明文字是最常见的形态；而表内夹一行空行不会把后半截表格切开（老口径如此）。
 */
function todoTableBlocks(lines) {
  const blocks = []
  let block = null
  // 代码围栏状态：账本里贴示例时常把一张表写进 ``` 块，那行 `| a | b |` 不是真表。
  // 行 trim 后以三个反引号开头即翻转状态；围栏内的行一律不当作表格行（block 同时闭合，
  // 否则围栏前后的真表会被拼成一张）。围栏外行为不变。
  let inFence = false
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = String(lines[i] ?? "").trim()
    if (trimmed.startsWith("```")) {
      inFence = !inFence
      block = null
      continue
    }
    if (inFence) {
      block = null
      continue
    }
    const cells = tableCells(lines[i])
    if (!cells) {
      const blank = String(lines[i] ?? "").trim() === ""
      if (blank && block && !tableStartsAt(lines, i + 1)) continue
      block = null
      continue
    }
    if (block && isSeparatorRow(cells)) continue
    if (block) {
      const row = {}
      block.header.forEach((name, index) => {
        row[name] = cells[index] ?? ""
      })
      block.rows.push(row)
      continue
    }
    if (!cells.some((cell) => cell !== "")) continue
    block = { header: cells.map(columnName), rows: [] }
    blocks.push(block)
  }
  return blocks
}

/**
 * 这张表是不是编排表：表头同时有「片」与 `worker` 两列。决策表、参数表这类两列小表按这条跳过，
 * 否则它们的表头会被当成编排表头报「缺列」。
 */
function isTodoTableHeader(header) {
  const names = new Set((header ?? []).map((name) => String(name ?? "").trim()))
  return names.has("片") && names.has("worker")
}

/**
 * 合并 `text` 里所有**编排表**块，返回第一张合格表的表头 + 全部合格块的行（按文件顺序）。
 * 一张合格表都没有 -> `header: null`，不是错误。多表：账本里另起了张表给后面的片用时，前面的
 * 门不该因为"第一张表里没有 rt-deep 行"就拒派。
 */
function parseTodoTable(text) {
  const lines = String(text ?? "").split(/\r?\n/)
  let header = null
  const rows = []
  for (const block of todoTableBlocks(lines)) {
    if (!isTodoTableHeader(block.header)) continue
    if (!header) header = block.header
    for (const row of block.rows) rows.push(row)
  }
  return { header, rows }
}

/** True when the row's worker cell names this agent (token compare, so `rt-deep（改插件）` matches). */
function rowNamesWorker(row, agent) {
  const cell = String(row?.worker ?? "")
    .replace(/[（）()]/g, " ")
    .replace(/[`*]/g, "")
  return cell
    .split(/[^A-Za-z0-9_-]+/)
    .filter(Boolean)
    .some((token) => token === agent)
}

/** Rejection text for a dispatch not backed by a todo.md row, or null to let it through. Never throws. */
function orchestrationVerdict(event, base, locate) {
  if (String(process.env.ROUTER_KIT_T_ORCH_GATE ?? "").trim() === "0") return null
  const agent = String(event?.input?.agent ?? "")
  // rt-advisor 直接放行：这张表就是 rt-advisor 的产物，出表之前不可能有它自己的行；而门 C 又要求
  // "第 2 次派活前必须派过 rt-advisor"。不豁免就是死锁——派 rt-advisor 被表拦住，表永远补不上。
  // 与门 D（promptGateVerdict）同一个豁免口径：rt-advisor 只读、不写文件。只放 rt-advisor，别的 agent 照查。
  if (agent === ADVISOR_AGENT) {
    log(`gate=orch decision=allow reason=no-row -- orch gate: ${agent} -- passing through (it produces the table)`)
    return null
  }
  const firstLine = firstLineOf(event?.input?.prompt) || firstLineOf(event?.input?.task) || firstLineOf(event?.input?.description)
  const path = todoPath(base, event?.sessionID)
  if (!path) {
    log(`gate=orch decision=allow reason=no-row -- orch gate: no session directory -- passing ${agent || "(empty)"} through`)
    return null
  }
  try {
    const text = locate().plan.text
    if (text === undefined) {
      // 缺表不再拒派：拒派会把整条流水线锁死（派不出活 -> 永远没人去补表），而"下次必须补表"
      // 靠 warnOnce 一行提示。缺列 / 缺行仍然拒——那是表写了但写错。
      warnOnce(`orch-gate-missing:${path}`, "未找到 .router/todo.md，本次放行，下次派工前必须补表")
      log(`gate=orch decision=allow reason=no-row -- orch gate: ${path} missing -- passing ${agent || "(empty)"} through`)
      return null
    }
    const { header, rows } = parseTodoTable(text)
    if (!header) {
      log(`gate=orch decision=allow reason=no-row -- orch gate: no table header in ${path} -- passing ${agent || "(empty)"} through`)
      return null
    }
    const missing = TODO_REQUIRED_COLUMNS.filter((column) => !header.includes(column))
    if (missing.length > 0) {
      log(`gate=orch decision=reject reason=missing-columns -- ${path} header missing columns ${missing.join(",")} -- dispatch of ${agent || "(empty)"} rejected`)
      return `编排表缺列：${missing.join("、")}。表头必须完整写成 ${TODO_HEADER_HINT}，补齐再派。`
    }
    const hit = rows.some((row) => rowNamesWorker(row, agent) && !cellEmpty(row["片"]))
    if (!hit) {
      log(`gate=orch decision=reject reason=no-row -- no row for ${agent || "(empty)"} (first line: ${firstLine || "-"}) in ${path}`)
      return `表里没有这一片（${agent || "(空)"}${firstLine ? `：「${firstLine}」` : ""}），先补行再派：${TODO_HEADER_HINT}。`
    }
    const located = locate().located
    if (!located.row && ["ambiguous", "wrong-id"].includes(located.why)) {
      return `表里没有这一片或无法唯一绑定片号（${agent || "(空)"}），请核对首行片号与任务表。`
    }
    return null
  } catch (error) {
    log(`gate=orch decision=allow reason=no-row -- orch gate: ${message(error)} -- passing the dispatch through`)
    return null
  }
}

/* --- 两条派生门：撞同一文件先串行 / 依赖未完成不许派 ----------------------------------------
 * 两条都读同一张编排表（parseTodoTable），只对 router 的 subagent 派活生效：挂在
 * routerGateVerdict 的 subagent 分支、orchestrationVerdict 之后——表都没写全的时候由它先拒，
 * 这里不重复裁决（所以两条门的反常只可能是"表存在且有这六列"之后的事）。
 *
 * 定位不到本片时两条门采用不同策略：
 *   - 撞文件门 fail-closed：可能并行写同一文件，误放行会让两个 worker 同时改文件；误拒只需补一行表，可逆；
 *   - 依赖门仍 fail-open：漏拦依赖只会让派活继续，避免表状态不完整时把流水线锁死。
 * 共同 fail-open（仅适用于以下输入不完整情况）：
 *   - 表缺失 / 无表头 / 缺列 / 读失败 -> 放行 + 一行 warn；
 *   - 「可改文件」「批次」列写成占位符（—、-、待定…）-> 算"没写"，该条门跳过；
 *   - 同一个 worker 在表里有多行时按行序取"第一个未标完成的那一行"（不看 prompt 文本——实际派活
 *     时 prompt 首行是纪律句，永远对不上「片」列，靠它匹配等于永远放行）；
 *   - 依赖列解析不出片号、或依赖指向的片号在表里找不到 -> 放行 + 一行 warn。
 * 两条门的拒派文案各带自己的前缀（`撞文件：` / `依赖未完成：`），与 `编排表缺列：`、`表里没有这一片`
 * 一眼可分。
 * 开关：ROUTER_KIT_T_FILE_CLASH=0 关门 A，ROUTER_KIT_T_DEP_GATE=0 关门 B，默认都开。
 * ------------------------------------------------------------------------------------------- */
const PLAN_SKIP_REASONS = Object.freeze({
  "no-base": "没有会话目录",
  missing: "读不到 .router/todo.md",
  "no-header": "表里没有表头",
  "missing-columns": "表头缺列",
  error: "解析出错",
})
/** 完成标记：只在**参与判定的列**里匹配（见 todoRowDone）：状态类列 / `片` 列出现即算完成。 */
const TODO_DONE_PATTERN = /\[[xX]\]|✅|☑|✔|~~[^~]+~~|已完成|\bdone\b/i

/**
 * 读编排表，供两条门共用；`ok:false` 时 `reason` 指出为什么判断不了，调用方必须放行。
 * 每个分支都带 `base`（会话目录）：依赖门的产出路径是相对 base 声明的，调用方要靠它拼绝对路径。
 */
function readTodoPlan(base, sessionID) {
  const path = todoPath(base, sessionID)
  if (!path) return { ok: false, path: "", reason: "no-base", base }
  let text
  try {
    text = readFileSync(path, "utf8")
  } catch {
    return { ok: false, path, reason: "missing", base }
  }
  try {
    const blocks = todoTableBlocks(text.split(/\r?\n/)).filter((block) => isTodoTableHeader(block.header))
    const header = blocks[0]?.header ?? null
    const rows = blocks.flatMap((block) => block.rows)
    if (!header) return { ok: false, path, reason: "no-header", base, text }
    if (TODO_REQUIRED_COLUMNS.some((column) => !header.includes(column))) {
      return { ok: false, path, reason: "missing-columns", base, text }
    }
    return { ok: true, path, header, rows, base, text, blocks }
  } catch {
    return { ok: false, path, reason: "error", base }
  }
}

/** 判断不了就放行：一行日志 + 一条 warnOnce，绝不抛。 */
function skipPlanGate(plan, gate) {
  const label = PLAN_SKIP_REASONS[plan.reason] ?? plan.reason
  log(`${gate}: ${label} -- passing the dispatch through`)
  if (plan.reason === "missing") {
    // 缺表那一行 warn 由 orchestrationVerdict 写过（同一个 key 会去重），这里不重复刷。
    warnOnce(`orch-gate-missing:${plan.path}`, "未找到 .router/todo.md，本次放行，下次派工前必须补表")
  } else {
    warnOnce(
      `plan-gate-skip:${plan.path || "(no-base)"}:${plan.reason}`,
      `编排表${label}，撞文件门与依赖门本次放行`,
    )
  }
  return null
}

/** `#` 列 -> 纯数字片号（`#3` / `3` / `**3**` 都算 3）；读不出返回 ""。 */
function todoRowId(row) {
  return String(row?.["#"] ?? "").replace(/[^0-9]/g, "")
}

/**
 * 完成判定只看「状态类列」——账本里 `依赖` 列写「#30 ✅」是**别的片已完成**，不是本片已完成；
 * 拿整行去匹配就会把本片也判成完成，撞文件门/依赖门因此定位不到本片，派不出去（实测发生过）。
 *   - 状态类列：{批次, 状态, 完成, 进度}，表里有就只认它们（状态列留空 = 未完成）；
 *   - 非状态列：{#, worker, 可改文件, 依赖} 一律不参与，哪怕写了 ✅；
 *   - 表头一个状态列都没有 -> 回退：跳过上述非状态列，其余列参与；
 *   - `片` 列另算：它是拒派文案教用户写完成标记的通道（「那一行『片』列加 ✅ 或 [x]」），两种模式都参与。
 */
const TODO_DONE_STATUS_COLUMNS = new Set(["批次", "状态", "完成", "进度"])
const TODO_DONE_NEUTRAL_COLUMNS = new Set(["#", "worker", "可改文件", "依赖"])
const TODO_DONE_MARKER_COLUMNS = new Set(["片"])

/** 参与完成判定的列名（按表头顺序）；`片` 列排在最后，保证日志/判据稳定。 */
function todoDoneKeys(header) {
  const names = (header ?? []).map((name) => String(name ?? "").trim())
  const status = names.filter((name) => TODO_DONE_STATUS_COLUMNS.has(name))
  const rest =
    status.length > 0
      ? status
      : names.filter((name) => !TODO_DONE_NEUTRAL_COLUMNS.has(name) && !TODO_DONE_MARKER_COLUMNS.has(name))
  const markers = names.filter((name) => TODO_DONE_MARKER_COLUMNS.has(name))
  return [...new Set([...rest, ...markers])]
}

/** 这一片是否已完成：只看状态类列 + `片` 列的完成标记。状态列留空 = 未完成。 */
function todoRowDone(row, header) {
  const keys = todoDoneKeys(header)
  if (keys.length === 0) return false
  return keys.some((key) => TODO_DONE_PATTERN.test(String(row?.[key] ?? "")))
}

/** Pure todo transform. Update only one uniquely identified orchestration row on explicit success. */
export function __autoDoneTodoTextForTest(text, targetSliceId, succeeded, enabled = process.env.ROUTER_KIT_T_AUTO_DONE) {
  if (["0", "false", "off"].includes(String(enabled ?? "").trim().toLowerCase()) || succeeded !== true) return String(text ?? "")
  const id = String(targetSliceId ?? "").replace(/[^0-9]/g, "")
  if (!id) return String(text ?? "")
  const lines = String(text ?? "").split(/\r?\n/)
  const matches = []
  let inFence = false
  for (let i = 0; i < lines.length; i += 1) {
    if (String(lines[i]).trim().startsWith("```")) { inFence = !inFence; continue }
    if (inFence) continue
    const headerCells = tableCells(lines[i])
    const separator = tableCells(lines[i + 1])
    if (!headerCells || !separator || !isSeparatorRow(separator)) continue
    const header = headerCells.map(columnName)
    const idIndex = header.indexOf("#")
    const sliceIndex = header.indexOf("片")
    const workerIndex = header.indexOf("worker")
    if (idIndex < 0 || sliceIndex < 0 || workerIndex < 0) continue
    let j = i + 2
    while (j < lines.length && tableCells(lines[j])) {
      const cells = tableCells(lines[j])
      if (cells[idIndex]?.replace(/[^0-9]/g, "") === id) matches.push({ line: j, cells, sliceIndex })
      j += 1
    }
  }
  if (matches.length !== 1) return String(text ?? "")
  const match = matches[0]
  if (TODO_DONE_PATTERN.test(match.cells[match.sliceIndex] ?? "")) return String(text ?? "")
  match.cells[match.sliceIndex] = `${match.cells[match.sliceIndex] ?? ""} ✅`.trim()
  lines[match.line] = `| ${match.cells.join(" | ")} |`
  return lines.join("\n")
}

function autoDoneEnabled() {
  return !["0", "false", "off"].includes(String(process.env.ROUTER_KIT_T_AUTO_DONE ?? "").trim().toLowerCase())
}

function explicitIdleSuccess(payload) {
  // Unknown: the host's experimental.idle normally carries no result; only explicit success is trusted.
  if (payload?.success === true) return true
  const status = String(payload?.status ?? payload?.result?.status ?? "").trim().toLowerCase()
  return ["success", "succeeded", "completed"].includes(status)
}

function markTodoDoneForIdle(ctx, childSessionID, payload) {
  if (!autoDoneEnabled() || !explicitIdleSuccess(payload)) return
  const record = inflight.get(childSessionID)
  if (!record || record.revisionVoided || record.pending || record.released === true || !record.parentSessionID || !record.sliceId) return
  if (recoveryEnabled() && !recordStopConfirmed(record)) return
  const base = gateBase(ctx, { sessionID: record.parentSessionID })
  try {
    const plan = readTodoPlan(base, record.parentSessionID)
    if (!plan.ok || !record.rowIntent) return
    const matches = plan.blocks.flatMap((block, i) => block.rows.flatMap((row, j) =>
      todoRowId(row) === record.sliceId ? [{ row, key: taskKeyOf(i + 1, todoRowId(row), j) }] : []))
    if (matches.length !== 1 || matches[0].key !== record.taskKey || JSON.stringify(matches[0].row) !== record.rowIntent) return
    const after = __autoDoneTodoTextForTest(plan.text, record.sliceId, true, "1")
    if (after !== plan.text) writeFileSync(plan.path, after, "utf8")
  } catch (error) {
    log(`auto done: ${message(error)} -- todo unchanged`)
  }
}

/** 批次列的归一化 key；占位符/空 = ""（同不同批判断不了）。 */
function batchKey(cell) {
  if (cellEmpty(cell)) return ""
  return String(cell ?? "").replace(/[`*\s]/g, "")
}

/** 「可改文件」列 -> 条目数组（`a, b`、`a、b`、`a;b`、空格分隔都认）。 */
function cellPaths(cell) {
  if (cellEmpty(cell)) return []
  return String(cell ?? "")
    .replace(/`/g, " ")
    .split(/[,，、;；|\s]+/)
    .map((item) => item.trim())
    .filter((item) => item !== "" && !TODO_EMPTY_CELLS.has(item.toLowerCase()))
    .map((item) => normalizePath(item).replace(/^\.\//, "").replace(/\/{2,}/g, "/"))
}

/** 比较用的归一键：斜杠归一 + 平台大小写归一（Windows 上 `A.js` 与 `a.js` 是同一份文件）。 */
function pathPattern(item) {
  return canonicalPath(String(item ?? "").trim()).replace(/^\.\//, "").replace(/^\/+/, "")
}

/** glob -> RegExp：`**` 跨目录（`**\/` 可零段），`*` 只在本段内，`?` 单字符。 */
function globToRegExp(pattern) {
  let out = ""
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        i += 1
        if (pattern[i + 1] === "/") {
          i += 1
          out += "(?:.*/)?"
        } else {
          out += ".*"
        }
      } else {
        out += "[^/]*"
      }
    } else if (ch === "?") {
      out += "[^/]"
    } else {
      out += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    }
  }
  return new RegExp(`^${out}$`)
}

/** 通配模式去掉通配后剩下的目录前缀（`plugin/**` -> `plugin/`）。 */
function patternPrefix(pattern) {
  const wild = pattern.search(/[*?]/)
  if (wild < 0) return pattern
  const head = pattern.slice(0, wild)
  const cut = head.lastIndexOf("/")
  return cut < 0 ? "" : head.slice(0, cut + 1)
}

/**
 * 两项"可改文件"是否会写到同一份文件。通配按"可能相交"保守处理：`*`/`?` 用 glob 匹配，两条都带
 * 通配时只剩前缀可比——前缀互相包含就算相交（宁可多拒一片，也不放两片并行写同一份文件）。
 */
function pathIntersects(a, b) {
  const left = pathPattern(a)
  const right = pathPattern(b)
  if (left === "" || right === "") return false
  if (left === right) return true
  const leftWild = /[*?]/.test(left)
  const rightWild = /[*?]/.test(right)
  try {
    if (leftWild && rightWild) {
      const l = patternPrefix(left)
      const r = patternPrefix(right)
      return l.startsWith(r) || r.startsWith(l)
    }
    if (leftWild) return globToRegExp(left).test(right)
    if (rightWild) return globToRegExp(right).test(left)
    return false
  } catch {
    return true
  }
}

/** `own` 与 `theirs` 的交集（报自己的写法，便于模型认出表里那几项）。 */
function intersectPaths(own, theirs) {
  const hits = []
  for (const item of own) {
    if (theirs.some((other) => pathIntersects(item, other)) && !hits.includes(item)) hits.push(item)
  }
  return hits
}

/** 片的人话标签：`#2 补测试`（片号缺失时退化到 `片「补测试」`）。 */
function sliceLabel(row) {
  const id = todoRowId(row)
  const piece = String(row?.["片"] ?? "").replace(/[`*]/g, "").trim()
  if (id && piece) return `#${id} ${piece}`
  if (id) return `#${id}`
  return `片「${piece || "(空)"}」`
}

/**
 * prompt 里点名的片号（`#12` / `第 12 片` / `12 片`）。**不是**文本匹配「片」列，只从片号这一列
 * 唯一的身份里取：片名对不上是因为首行是纪律句，片号写在 prompt 里就是对得上的。
 *
 * 干扰得先剔：路径与版本号里的数字（`2.0.43`）、行数（`≤35 行`）都不是片号；`依赖 #1 已完成`
 * 是别的片，先按子句剔掉。剩下的去重后交给调用方，命不中一行就回落——判不准就按老规矩走。
 */
const SLICE_DEP_CLAUSE = /依赖[^。；;\n]*/g
const SLICE_ID_PATTERNS = [
  // `#12`：只认行首 / 空白 / 标点之后紧跟数字的那个 #（`v2#3` 这种粘连写法不认）。
  /(?:^|[\s，、,（(\[【:：/|])#(\d{1,3})(?![\d.])/g,
  /第\s*(\d{1,3})\s*片/g,
  /(?:^|[\s，、,（(\[])(\d{1,3})\s*片/g,
]

function promptSliceIds(prompt) {
  const text = String(prompt ?? "").replace(SLICE_DEP_CLAUSE, " ")
  if (text.trim() === "") return []
  const ids = []
  for (const pattern of SLICE_ID_PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      const id = String(match[1]).replace(/^0+(?=\d)/, "")
      if (id !== "" && !ids.includes(id)) ids.push(id)
    }
  }
  return ids
}

/**
 * 这次派的是表里哪一行。**不按「片」列的文本匹配**：实际派活时 prompt 首行是纪律句（`[exec] 只读
 * 核查，不改任何文件。`），与「片」列的文本永远对不上，靠它定位就等于两道门永远放行。用两条线索：
 *
 *   1. 该 worker 在表里的行（「片」列是占位符的行等于没写，不算）；
 *   2. 只有 1 行 -> 就是它；
 *   3. 多行 -> 先看 prompt 里点名的片号（`#12` / `第 12 片` / `12 片`）：**唯一命中一行**才采用它
 *      （命中 0 行 / 多行 = 判不准，回落下一步，既不放行也不硬拒）；
 *   4. 再用第一个未标完成的行（完成判据见 todoRowDone：只看状态类列与 `片` 列，`依赖` 等列不参与）；
 *   5. 全部已完成 / 一行都没有 -> 判断不了，`row: null`，调用方放行 + warn（不拦，避免死锁）。
 *
 * `why` 只用于日志与告警文案；`index` 是选中行在表里的行序（0 基，日志里 +1 报给人看）。
 */
function dispatchRow(rows, header, agent, prompt) {
  const owned = rows.filter((row) => rowNamesWorker(row, agent))
  const candidates = owned.filter((row) => !cellEmpty(row["片"]) && !(recoveryEnabled() && revisionMarkerOf(row).voided))
  if (candidates.length === 0) return { row: null, why: owned.length === 0 ? "no-row" : "no-piece" }
  if (candidates.length === 1) {
    return { row: candidates[0], why: "only", index: rows.indexOf(candidates[0]) }
  }
  const ids = promptSliceIds(prompt)
  if (ids.length > 0) {
    const hit = candidates.filter((row) => ids.includes(todoRowId(row)))
    if (hit.length === 1) {
      return { row: hit[0], why: "prompt", ids, index: rows.indexOf(hit[0]) }
    }
    log(
      `slice locate: ${agent || "(empty)"} prompt 片号 ${ids.map((id) => `#${id}`).join("/")} ` +
        `命中 ${hit.length} 行 -- 回落第一个未完成`,
    )
  }
  const pending = candidates.find((row) => !todoRowDone(row, header))
  if (!pending) return { row: null, why: "all-done" }
  return { row: pending, why: "first-pending", index: rows.indexOf(pending) }
}

/**
 * 一次派活共用一次读表 + 一次定位：撞文件门、依赖门、在飞记录的片名都用同一份结果。
 * 惰性求值——门被关掉、或前面的门先拒了，就不会为这道多读一遍盘；进了门链也只读一次（改动前
 * 两条门各读一遍）。返回的函数永不抛：读表失败按 `plan.ok === false` 交回调用方自己 fail-open。
 */
function planLocator(base, agent, sessionID, prompt) {
  let memo = null
  return () => {
    if (memo) return memo
    let plan = readTodoPlan(base, sessionID)
    if (!plan.ok) return (memo = { plan, located: { row: null, why: plan.reason } })
    const first = firstLineOf(prompt).replace(/^\s*\[(?:exec|verify|plan)\]\s*/i, "")
    const explicit = /^\s*(?:片号\s*[：:]\s*)?(?:#\d{1,3}(?![\d.])|第\s*\d{1,3}\s*片|\d{1,3}\s*片)/.exec(first)
    const ids = explicit ? promptSliceIds(explicit[0]) : []
    let located
    let block = null
    if (ids.length || plan.blocks.length > 1) {
      const numbered = ids.length ? plan.rows.filter((row) => ids.includes(todoRowId(row))) : []
      const hits = plan.blocks.flatMap((candidate) => candidate.rows
        .filter((row) => rowNamesWorker(row, agent) && !cellEmpty(row["片"]) && (!ids.length || ids.includes(todoRowId(row))))
        .map((row) => ({ row, block: candidate })))
      if (numbered.length > 1 || hits.length !== 1) located = { row: null, why: numbered.length > 1 || hits.length ? "ambiguous" : ids.length ? "wrong-id" : "no-row" }
      else {
        block = hits[0].block
        located = { row: hits[0].row, why: ids.length ? "prompt" : "only", index: block.rows.indexOf(hits[0].row) }
      }
    } else {
      block = plan.blocks[0]
      located = dispatchRow(plan.rows, plan.header, agent, "")
    }
    memo = { plan, located, block }
    return memo
  }
}

/**
 * 在飞记录里给人看的片名：定位到的那一行「片」列（去掉 markdown 记号、压掉换行）。
 * 定位不到 / 拿不到 locator -> ""（调用方回落 prompt 首行）。
 */
function tableSliceName(locate) {
  if (typeof locate !== "function") return ""
  try {
    const located = locate()?.located
    if (!located?.row) return ""
    return String(located.row["片"] ?? "")
      .replace(/[`*~]/g, "")
      .replace(/\s+/g, " ")
      .trim()
  } catch {
    return ""
  }
}

/** 定位不到本片时给人看的原因；`no-row` 正常情况下由 orchestrationVerdict 先拒，这里只是不抢话。 */
const SLICE_LOCATE_REASONS = Object.freeze({
  "no-row": (agent) => `编排表里没有 ${agent} 的行`,
  "no-piece": (agent) => `编排表里 ${agent} 的行「片」列都是空的`,
  "all-done": (agent) => `编排表里 ${agent} 的行都已标记完成`,
})

/**
 * 定位到本片后留一行调试日志（受 ROUTER_KIT_T_LOG=1 控制，默认不写）：选中第几行 + 依据。
 * 下次再出现"两道门该拦没拦"，先看这一行是不是指错了行。
 */
function logSliceLocate(gate, agent, located) {
  const basis =
    located.why === "only"
      ? "唯一行"
      : located.why === "prompt"
        ? `prompt 片号 ${(located.ids ?? []).map((id) => `#${id}`).join("/")}`
        : "第一个未完成"
  log(
    `${gate}: ${agent || "(empty)"} -> ${sliceLabel(located.row)}（表内第 ${located.index + 1} 行，依据=${basis}）`,
  )
}

/** 定位不到本片：放行 + 一行 warn，绝不抛（误拦会把整条流水线锁死）。 */
function skipSliceLocate(plan, agent, located, gate, gateLabel) {
  const reason = SLICE_LOCATE_REASONS[located.why] ?? (() => `编排表里定位不到 ${agent} 这一片`)
  log(`${gate}: ${agent || "(empty)"} ${located.why} -- passing the dispatch through`)
  warnOnce(
    `slice-locate:${gate}:${plan.path}:${agent || "(empty)"}:${located.why}`,
    `${reason(agent || "(空)")}，判断不了这次派的是哪一片：${gateLabel}本次放行`,
  )
  return null
}

/** 定位不到本片：撞文件门拒派（fail-closed）。依赖门仍走 skipSliceLocate 放行。 */
function rejectSliceLocate(plan, agent, located, gateLabel) {
  const reason = SLICE_LOCATE_REASONS[located.why] ?? (() => `编排表里定位不到 ${agent} 这一片`)
  log(`file clash gate: ${agent || "(empty)"} ${located.why} -- dispatch rejected`)
  return (
    `撞文件：${reason(agent || "(空)")}，判不了这一片要改哪些文件，所以不放行。` +
    `先在 ${plan.path || ".router/todo.md"} 里补上本片那一行（表头 ${TODO_HEADER_HINT}），` +
    `或把该 worker 的行标回未完成再派。`
  )
}

/**
 * 门 A2（兜底）：同 agent 的另一片**还在飞**，且它登记的「可改文件」与本片相交 -> 拒后到的这一片。
 *
 * 门 A 只看编排表的批次列，表里没排批次 / 同一批次里被并行触发时它一声不响；宿主的
 * `execute.before` 也可能被并行触发（推断），所以拿在飞账再兜一道。
 *
 * 只兜同父会话 + 同 agent：不同 worker 并行写不同文件是常态，一律放行；同片重派（同一行 #）也
 * 放行——那是重试 / 同一次派活被触发两遍，不是在并行写两份。在飞记录没有 `rowPaths`（旧记录、
 * 定位失败、门关掉时登记的那条）判不了，放行并记一行 log。任何异常一律放行。
 */
/**
 * #22 实验开关：ROUTER_KIT_T_RECOVERY=1（严格等于 "1"）才启用执行权门与停止证据；
 * 未设 / 非法值 / 总门关闭均保持 3.6.1 行为。仅在编排总门（ROUTER_KIT_T_GATE!=="0"）开启时生效。
 */
function recoveryEnabled() {
  return String(process.env.ROUTER_KIT_T_RECOVERY ?? "") === "1" &&
    String(process.env.ROUTER_KIT_T_GATE ?? "").trim() !== "0"
}

function recoveryTimeoutMs() {
  const raw = Number(String(process.env.ROUTER_KIT_T_RECOVERY_TIMEOUT_MS ?? "").trim())
  return Number.isFinite(raw) && raw > 0 ? raw : 300
}

/* --- 阶段 4 最小关联快照接入（仅 snapshotEnabled()：RECOVERY=1 且 RECOVERY_SNAPSHOT=1 且总门未关）
 * 快照只用于重启后重建关联缓存，不授权执行、不证明停止、不自动重派或勾账。写路径只有两条：
 *   - trackInflight 成功登记新尝试或合法续派（pending/direct/resume）
 *   - completeInflight 的明确调用身份 + 宿主返回 child 唯一匹配强绑定（direct）
 * release/cancel/巡检/对账均不写终态、不删条目；快照不可用（锁/损坏/未知版本）只读降级 unknown。
 * ------------------------------------------------------------------------------------------- */
function snapshotActive() {
  try {
    return snapshotEnabled(process.env)
  } catch {
    return false
  }
}

function snapshotRevisionDigest(intent) {
  return createHash("sha256").update(String(intent ?? ""), "utf8").digest("hex")
}

function snapshotScopeDigest(paths) {
  const list = (Array.isArray(paths) ? paths : []).map((p) => canonicalPath(String(p ?? ""))).sort()
  return createHash("sha256").update(list.join("\n"), "utf8").digest("hex")
}

/** 快照条目只存关联与摘要：不含 prompt、原始 call 指纹、回执或停止标志。 */
function snapshotUpsert(ctx, parentSessionID, entry) {
  try {
    if (!snapshotActive()) return null
    const parent = String(parentSessionID ?? "")
    if (!parent || !entry || typeof entry !== "object") return null
    if (typeof entry.taskKey !== "string" || !entry.taskKey || typeof entry.sliceId !== "string" || !entry.sliceId) return null
    const base = gateBase(ctx, { sessionID: parent })
    if (!base) return null
    const res = updateSnapshot(base, parent, (cur) => {
      const prev = Array.isArray(cur.entries) ? cur.entries : []
      const kept = prev.filter((e) => e && e.taskKey !== entry.taskKey && !(entry.childSessionID && e.childSessionID === entry.childSessionID))
      kept.push({ ...entry })
      return { entries: kept }
    })
    if (res.status !== "ok") {
      log(`recovery snapshot: parent=${parent} task=${entry.taskKey} skipped (${res.status}${res.reason ? `: ${res.reason}` : ""}) -- old bytes kept`)
    }
    return res
  } catch (error) {
    log(`recovery snapshot: upsert failed (${message(error)}) -- old bytes kept`)
    return null
  }
}

/** 读快照；残锁或锁冲突同样按只读 unknown 处理（不改字节、不抢锁）。 */
function snapshotReadChecked(base, parentSessionID) {
  try {
    if (!snapshotActive()) return { status: "disabled" }
    let paths
    try {
      paths = snapshotPaths(base, parentSessionID)
    } catch (error) {
      return { status: "unknown", reason: message(error) }
    }
    if (lstatSync(paths.lock, { throwIfNoEntry: false })) {
      return { status: "locked", reason: "存在锁文件（并发写或残留锁）" }
    }
    return readSnapshot(base, parentSessionID, process.env)
  } catch (error) {
    return { status: "unknown", reason: message(error) }
  }
}

function restartBusyConflict(session) {
  const values = [session?.busy, session?.result?.busy, session?.data?.busy, session?.status, session?.result?.status, session?.data?.status]
  for (const value of values) {
    if (value === true) return true
    if (typeof value === "string" && ["busy", "running", "working", "in_progress"].includes(value.trim().toLowerCase())) return true
  }
  return false
}

/** 宿主已明确证实本轮终态（或已确认取消）才叫"证停"；容量释放不等于证停。 */
function recordStopConfirmed(record) {
  if (!record || typeof record !== "object") return true
  return record.cancelConfirmed === true || record.stopConfirmed === true
}

const RECOVERY_TERMINAL_OUTCOMES = new Set(["completed", "cancelled", "canceled", "failed", "success", "succeeded", "interrupted", "aborted"])

function hostTerminalOutcome(session) {
  const outcome = String(session?.outcome ?? session?.result?.outcome ?? "").trim().toLowerCase()
  return RECOVERY_TERMINAL_OUTCOMES.has(outcome) ? outcome : ""
}

/**
 * 执行权门（#22，实验）。不可被 observe 降级：不放进 OBSERVABLE_GATES，走 gateDecision 时
 * 不是观测门。只读，preflight 与真门同判；真派由 trackInflight 同步复核并登记占位。
 *
 * 规则：
 *  - 仅允许已绑定同 child + 同 Task + 同修订 + 非 unknown/取消中的合法续派；
 *  - 新尝试 / 重试：同父同 taskKey（或同片）存在未证停尝试 -> 拒绝；
 *  - 跨角色可改文件与在飞未证停记录路径相交、或任一方范围未知/解析不出 -> 保守拒绝。
 */
function executionRightsVerdict(event, locate) {
  if (!recoveryEnabled()) return null
  const parentSessionID = String(event?.sessionID ?? "")
  if (!parentSessionID) return null
  // #23-B/D：先定位（只读、memoized），再做重启未对账保守门与修订隔离判定。
  const locateMemo = silently(() => (typeof locate === "function" ? locate() : null))
  const locatedRow = locateMemo?.located?.row ?? null
  const planNow = locateMemo?.plan ?? null
  if (planNow?.path && restartPendingLedgers.has(canonicalPath(planNow.path))) {
    return `执行权门：重启后旧账本（${parentSessionID}）尚未完成对账，保守拒绝写入；请先核对账本或等待自动对账完成。`
  }
  const located = locateRowPaths(locate)
  if (locatedRow && planNow?.ok) {
    const marker = revisionMarkerOf(locatedRow)
    if (marker.voided || revisionRowVoided(planNow, locatedRow)) {
      return `执行权门：修订已作废旧片 #${todoRowId(locatedRow)}（${marker.voidTag || "作废"}），禁止再派；请改派替代片或核对账本。`
    }
    if (marker.replaces) {
      const oldId = marker.replaces
      const oldRow = (planNow.rows ?? []).find((row) => todoRowId(row) === oldId && revisionMarkerOf(row).voided)
      if (oldRow) {
        const oldRecords = [...inflight.values()].filter((record) =>
          record && typeof record === "object" && String(record.parentSessionID ?? "") === parentSessionID &&
          String(record.sliceId ?? "") === oldId)
        const confirmed = oldRecords.length > 0 && oldRecords.every((record) => recordStopConfirmed(record))
        if (!confirmed) {
          return `执行权门：修订替代片 #${todoRowId(locatedRow)} 等待旧片 #${oldId} 尝试证停后才能派；旧尝试保持 unknown/未证停。`
        }
      }
    }
  }
  const promptTaskKey = located.ordinal > 0 && located.id !== "" ? taskKeyOf(located.ordinal, located.id, located.index) : ""
  const resumeSessionID = String(event?.input?.sessionID ?? event?.args?.sessionID ?? "").trim()
  if (resumeSessionID.startsWith("ses") && resumeSessionID !== parentSessionID) {
    const existing = inflight.get(resumeSessionID)
    if (!existing || existing.pending === true || existing.owner == null)
      return `执行权门：续派目标 ${resumeSessionID} 没有本会话已绑定的尝试，拒绝新建尝试。`
    if (String(existing.parentSessionID ?? "") !== parentSessionID)
      return `执行权门：续派目标 ${resumeSessionID} 不属于本会话，拒绝。`
    if (promptTaskKey && String(existing.taskKey ?? "") && String(existing.taskKey) !== promptTaskKey)
      return `执行权门：续派目标 ${resumeSessionID} 属于别的 Task（${existing.taskKey}），不能借续派改写。`
    if (located.intent && existing.rowIntent && existing.rowIntent !== located.intent)
      return `执行权门：续派目标 ${resumeSessionID} 的账本行已变（修订不一致），需人工核对后重派。`
    if (existing.unknown === true || existing.cancelRequested === true || existing.cancelConfirmed === true)
      return `执行权门：续派目标 ${resumeSessionID} 处于 unknown/取消中，未确认停止前不许续派。`
    return null
  }
  const active = [...inflight.values()].filter((record) =>
    record && typeof record === "object" &&
    String(record.parentSessionID ?? "") === parentSessionID &&
    !recordStopConfirmed(record),
  )
  for (const record of active) {
    if (promptTaskKey && String(record.taskKey ?? "") === promptTaskKey)
      return `执行权门：同 Task ${promptTaskKey} 有未确认停止的尝试（${record.childSessionID || record.id || "?"}），拒绝新尝试；先确认停止并核对副作用再显式重试。`
    if (!promptTaskKey && located.id && String(record.sliceId ?? "") === located.id)
      return `执行权门：同片 #${located.id} 有未确认停止的尝试（${record.childSessionID || record.id || "?"}），拒绝新尝试。`
  }
  if (active.length === 0) return null
  const own = located.paths
  for (const record of active) {
    const theirs = Array.isArray(record.rowPaths) ? record.rowPaths : []
    if (own.length === 0 || theirs.length === 0)
      return `执行权门：在飞尝试 ${record.childSessionID || record.id || "?"} 或本片可改文件范围未知/解析不出，保守拒绝写。`
    const hits = intersectPaths(own, theirs)
    if (hits.length > 0)
      return `执行权门：本片可改文件与未证停在飞尝试 ${record.childSessionID || record.id || "?"} 相交（${hits.join("、")}），拒绝并行写。`
  }
  return null
}

/* --- #23-B/D：重启对账与修订隔离（仅在 ROUTER_KIT_T_RECOVERY=1 且总门开启时生效） ------------ */
/** 实验开关下 setup 时发现的旧会话账本（canonical todo.md 路径）：未对账前门保守拒写、sweep 不删。 */
const restartPendingLedgers = new Set()
/** 按 owner(ctx)+父会话 去重的对账状态：ctx -> Map(parentID -> {promise, reconciled, failed}) */
let restartReconcileStates = new WeakMap()
let restartRetry = new Set()

/** 表行修订标记：旧片名带 `[作废:r1]`；替代行带 `[修订:r2:替代#N]`（不改六列）。 */
function revisionMarkerOf(row) {
  const name = String(row?.["片"] ?? "")
  const voidMatch = /\[作废(?::([^\]]+))?\]/.exec(name)
  const replMatch = /\[修订:([^:\]]+):替代#?(\d+)\]/.exec(name)
  return {
    voided: !!voidMatch,
    voidTag: voidMatch?.[1] ?? "",
    revision: replMatch?.[1] ?? "",
    replaces: replMatch?.[2] ?? "",
  }
}

function revisionRowVoided(plan, row) {
  const id = todoRowId(row)
  if (!id) return false
  return (plan?.rows ?? []).some((candidate) => candidate !== row && todoRowId(candidate) === id && revisionMarkerOf(candidate).voided)
}

function planRevisionState(plan) {
  const voided = new Map()
  const replacements = []
  for (const row of plan?.rows ?? []) {
    const marker = revisionMarkerOf(row)
    const id = todoRowId(row)
    if (marker.voided && id && !voided.has(id)) voided.set(id, row)
    if (marker.replaces) replacements.push({ row, replaces: marker.replaces })
  }
  return { voided, replacements, hasRevision: voided.size > 0 || replacements.length > 0 }
}

/** setup 时记录磁盘上已存在的旧会话账本（重启前的账本）；不联网、只读目录。 */
function markRestartPendingLedgers(base) {
  if (!recoveryEnabled() || !base) return
  try {
    const root = join(base, ".router", "sessions")
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const file = join(root, entry.name, "todo.md")
      if (lstatSync(file, { throwIfNoEntry: false })?.isFile()) restartPendingLedgers.add(canonicalPath(file))
    }
  } catch {
    // 没有目录 / 读不到：没有旧账本需要暂缓
  }
}

function restartStateMap(ctx) {
  let map = restartReconcileStates.get(ctx)
  if (!map) restartReconcileStates.set(ctx, (map = new Map()))
  return map
}

/** 父会话 prompt 预热后异步对账；按 owner+父 去重，失败/未完成留待 60s 巡检重查。 */
function requestRestartReconcile(ctx, parentID, { force = false } = {}) {
  if (!recoveryEnabled() || !ctx || !parentID) return null
  const base = gateBase(ctx, { sessionID: parentID })
  const file = todoPath(base, parentID)
  if (!file || !restartPendingLedgers.has(canonicalPath(file))) return null
  const states = restartStateMap(ctx)
  const prev = states.get(parentID)
  if (prev?.promise) return prev.promise
  if (prev?.reconciled && !prev.failed && !force) return Promise.resolve(prev)
  const state = { ...(prev ?? {}), promise: null, reconciled: false, failed: false, attempts: prev?.attempts ?? 0 }
  states.set(parentID, state)
  state.promise = Promise.resolve()
    .then(() => reconcileRestartForParent(ctx, parentID, file))
    .catch((error) => {
      state.failed = true
      state.reconciled = false
      restartRetry.add(ctx)
      log(`restart reconcile failed parent=${parentID}: ${message(error)} -- gate stays conservative`)
    })
    .finally(() => { state.promise = null })
  return state.promise
}

/** 60s 巡检补对账：查询超时/失败后恢复时再次对账。 */
function retryRestartReconciles() {
  if (!recoveryEnabled() || restartPendingLedgers.size === 0) return
  for (const ctx of [...restartRetry]) {
    const states = restartStateMap(ctx)
    for (const parentID of states.keys()) {
      const file = todoPath(gateBase(ctx, { sessionID: parentID }), parentID)
      if (!file || !restartPendingLedgers.has(canonicalPath(file))) continue
      void requestRestartReconcile(ctx, parentID, { force: true })
    }
  }
}

/** 分页 session.list + get 核直属身份（父、agent 必须 rt-*）；供原 #23 与快照路径共用。 */
async function listVerifiedRestartChildren(ctx, parentID) {
  const list = ctx?.session?.list
  if (typeof list !== "function") return { ok: false, why: "no-list" }
  const rows = []
  let cursor
  try {
    do {
      const query = cursor ? { parentID, cursor, limit: RECOVER_LIST_LIMIT } : { parentID, limit: RECOVER_LIST_LIMIT }
      const page = await withTimeout(Promise.resolve().then(() => list.call(ctx.session, query)), recoveryTimeoutMs(), "session.list")
      const pageRows = sessionPageRows(page)
      if (!pageRows) throw new Error("session.list returned an invalid page")
      rows.push(...pageRows)
      cursor = page?.cursor?.next ?? page?.data?.cursor?.next ?? undefined
    } while (cursor)
  } catch (error) {
    return { ok: false, why: /timed out/.test(String(message(error))) ? "list-timeout" : "list-failed" }
  }
  const verified = []
  for (const listedRow of rows) {
    const id = typeof listedRow?.id === "string" ? listedRow.id : ""
    if (!id || id === parentID || inflight.has(id)) continue
    if (typeof ctx?.session?.get !== "function") return { ok: false, why: "no-get" }
    let session
    try {
      const got = await withTimeout(Promise.resolve().then(() => ctx.session.get({ sessionID: id })), recoveryTimeoutMs(), "session.get")
      session = got && typeof got === "object" && "data" in got ? got.data : got
    } catch (error) {
      return { ok: false, why: /timed out/.test(String(message(error))) ? "get-timeout" : "get-failed" }
    }
    if (!session || String(session.id ?? session.sessionID ?? "") !== id) continue
    if (String(session.parentID ?? "") !== parentID) continue
    if (typeof session.agent !== "string" || !/^rt-/.test(session.agent)) continue
    verified.push(session)
  }
  return { ok: true, verified }
}

/**
 * 阶段 4 快照版重启对账：按快照条目核宿主直属父子、角色、当前账本唯一 taskKey、修订与范围摘要。
 * 显式宿主关联冲突、重复绑定、未绑定、缺观测/快照不可用一律 unknown 并保留冲突占用；
 * 通过校验才恢复映射与 taskAttempts 最大值；仅宿主本轮明确终态且无 busy/background 矛盾可证停。
 * 快照本身不授权执行、不勾账、不自动重派；本函数不写快照（只读）。
 */
async function reconcileRestartWithSnapshot(ctx, parentID, todoFile, base, snapRead) {
  const states = restartStateMap(ctx)
  const state = states.get(parentID) ?? {}
  states.set(parentID, state)
  const fail = (why) => {
    state.failed = true
    state.reconciled = false
    restartRetry.add(ctx)
    log(`restart reconcile pending parent=${parentID} (${why}) -- gate stays conservative`)
    return false
  }
  const plan = readTodoPlan(base, parentID)
  if (!plan.ok) return fail("plan-unreadable")
  const fetched = await listVerifiedRestartChildren(ctx, parentID)
  if (!fetched.ok) return fail(fetched.why)
  const verified = fetched.verified
  const mono = monoNow()
  const addUnknownRecord = (childID, session, reason, conflict) => {
    if (!childID || inflight.has(childID)) return
    const created = sessionCreatedAt(session) ?? Date.now()
    inflight.set(childID, {
      owner: ctx, childSessionID: childID, parentSessionID: parentID,
      agent: String(session?.agent ?? ""),
      slice: "", at: created, startedAt: created, atMono: mono, startedMono: mono,
      id: `restart:${childID}`, callId: `restart:${childID}`, budgetMin: null, progressPath: "",
      rowPaths: [], sliceId: "", rowIntent: "", taskKey: "", attempt: 1, pending: false,
      completeState: null, unknown: true, unknownReason: reason,
      stopEvidence: { kind: "restart-reconcile-snapshot", unbound: true, reason, conflict: conflict ?? null, at: Date.now() },
      stopConfirmed: false, cancelRequested: false, cancelConfirmed: false, cancelResponse: null,
      backgroundBlocked: session ? sessionBackgroundHasChild(session, childID) : false,
      notifiedStale: false, notifiedIdle: false, notifiedComplete: true,
      finalOutcome: null, released: false, releasedMono: null, superseded: false,
      recovered: true, recoveredUnbound: true,
    })
  }
  // 损坏/未知版本/残锁/符号链接：只读降级 unknown，不信任任何条目、不释放、不写快照；保持保守门。
  if (snapRead.status !== "ok") {
    const statusReason = snapRead.status === "locked" ? "snapshot-locked" : "snapshot-unknown"
    for (const session of verified) {
      addUnknownRecord(String(session.id ?? session.sessionID ?? "").trim(), session, statusReason, snapRead.reason ?? snapRead.status)
    }
    try {
      statusByContext.get(ctx)?.notice(parentID, `重启对账：关联快照不可用（${snapRead.status}${snapRead.reason ? `：${snapRead.reason}` : ""}），全部保留 unknown，不自动恢复/清理，请人工核对。`)
    } catch {}
    return fail(`snapshot-${snapRead.status}`)
  }
  const entries = snapRead.snapshot.entries
  const planTasks = []
  plan.blocks.forEach((block, blockIndex) => {
    block.rows.forEach((row, rowIndex) => {
      const id = todoRowId(row)
      if (!id) return
      planTasks.push({ row, id, key: taskKeyOf(blockIndex + 1, id, rowIndex), blockIndex, rowIndex })
    })
  })
  const keyCount = new Map()
  for (const task of planTasks) keyCount.set(task.key, (keyCount.get(task.key) ?? 0) + 1)
  // 条目校验：当前账本唯一 taskKey、片号一致、未作废、修订与范围摘要一致
  const entryState = entries.map((entry) => {
    const task = planTasks.find((t) => t.key === entry.taskKey) ?? null
    if (!task) return { entry, ok: false, reason: "revision-changed", task: null }
    if ((keyCount.get(entry.taskKey) ?? 0) !== 1 || task.id !== entry.sliceId) return { entry, ok: false, reason: "revision-changed", task }
    const row = task.row
    if (revisionMarkerOf(row).voided || revisionRowVoided(plan, row)) return { entry, ok: false, reason: "revision-changed", task }
    const revDigest = snapshotRevisionDigest(JSON.stringify(row))
    const scopeDigest = snapshotScopeDigest(cellPaths(row["可改文件"]))
    if (revDigest !== entry.revisionDigest || scopeDigest !== entry.scopeDigest) return { entry, ok: false, reason: "revision-changed", task }
    return { entry, ok: true, reason: null, task }
  })
  const byChild = new Map()
  entries.forEach((entry, idx) => { if (entry.childSessionID) byChild.set(entry.childSessionID, idx) })
  const claims = new Map()
  const perChild = []
  for (const session of verified) {
    const childID = String(session.id ?? session.sessionID ?? "").trim()
    if (!childID || inflight.has(childID)) continue
    let claimed = byChild.has(childID) ? byChild.get(childID) : null
    const explicitTask = String(session.taskKey ?? session.metadata?.taskKey ?? "").trim()
    const explicitSlice = String(session.sliceId ?? session.metadata?.sliceId ?? "").trim().replace(/[^0-9]/g, "")
    if (claimed === null && explicitTask) {
      const idx = entries.findIndex((e) => e.taskKey === explicitTask)
      if (idx >= 0) claimed = idx
    }
    if (claimed === null && explicitSlice) {
      const idx = entries.findIndex((e) => e.sliceId === explicitSlice)
      if (idx >= 0) claimed = idx
    }
    if (claimed !== null) {
      if (!claims.has(claimed)) claims.set(claimed, new Set())
      claims.get(claimed).add(childID)
    }
    perChild.push({ session, childID, claimed, explicitTask, explicitSlice })
  }
  const matchedEntries = new Set()
  const restoredAttempts = new Map()
  let restoredCount = 0
  let unknownCount = 0
  for (const item of perChild) {
    const { session, childID, claimed, explicitTask, explicitSlice } = item
    const es = claimed === null ? null : entryState[claimed]
    let conflict = null
    if (claimed === null || !es.ok) conflict = claimed === null ? "restart-unbound" : es.reason
    else {
      const entry = es.entry
      if (entry.childSessionID === "") conflict = "restart-unbound"
      else if ((claims.get(claimed)?.size ?? 0) > 1) conflict = "duplicate-binding"
      else if (entry.agent !== String(session.agent ?? "")) conflict = "agent-mismatch"
      else if (explicitTask && explicitTask !== entry.taskKey) conflict = "host-conflict"
      else if (explicitSlice && explicitSlice !== entry.sliceId) conflict = "host-conflict"
      else if (entry.childSessionID !== childID) conflict = "host-conflict"
    }
    if (conflict) {
      addUnknownRecord(childID, session, conflict, conflict)
      unknownCount += 1
      continue
    }
    const entry = es.entry
    const row = es.task.row
    const created = sessionCreatedAt(session) ?? Date.now()
    const rawOutcome = hostTerminalOutcome(session)
    const bgConflict = rawOutcome !== "" && sessionBackgroundHasChild(session, childID)
    const busyConflict = rawOutcome !== "" && restartBusyConflict(session)
    const outcome = bgConflict || busyConflict ? "" : rawOutcome
    matchedEntries.add(claimed)
    restoredAttempts.set(entry.taskKey, Math.max(restoredAttempts.get(entry.taskKey) ?? 0, entry.attempt))
    inflight.set(childID, {
      owner: ctx, childSessionID: childID, parentSessionID: parentID, agent: String(session.agent ?? ""),
      slice: String(row["片"] ?? "").replace(/[`*~]/g, "").replace(/\s+/g, " ").trim().slice(0, 40),
      at: created, startedAt: created, atMono: mono, startedMono: mono,
      id: `restart:${childID}`, callId: `restart:${childID}`, budgetMin: null, progressPath: "",
      rowPaths: cellPaths(row["可改文件"]), sliceId: es.task.id, rowIntent: JSON.stringify(row),
      taskKey: entry.taskKey, attempt: entry.attempt, pending: false,
      completeState: outcome ? "cancelled" : null,
      unknown: !outcome,
      unknownReason: outcome ? null : bgConflict || busyConflict ? "restart-terminal-conflict" : "restart-restored",
      stopConfirmed: !!outcome,
      stopEvidence: { kind: "restart-reconcile-snapshot", outcome: outcome || "", backgroundConflict: bgConflict, busyConflict, at: Date.now() },
      cancelRequested: false,
      cancelConfirmed: ["cancelled", "canceled", "interrupted", "aborted"].includes(outcome),
      cancelResponse: null, backgroundBlocked: bgConflict || sessionBackgroundHasChild(session, childID),
      notifiedStale: false, notifiedIdle: false, notifiedComplete: true,
      finalOutcome: outcome || null, released: !!outcome, releasedMono: outcome ? mono : null,
      superseded: false, recovered: true, recoveredSnapshot: true, binding: entry.binding,
    })
    restoredCount += 1
  }
  // 缺观测/未通过校验的条目：保留 unknown 占位与冲突占用，不猜绑定、不恢复代次
  for (let idx = 0; idx < entries.length; idx += 1) {
    if (matchedEntries.has(idx)) continue
    const entry = entries[idx]
    const es = entryState[idx]
    const key = `restart-unobserved:${parentID}:${entry.taskKey}`
    if (inflight.has(key)) continue
    const row = es.task?.row ?? null
    const reason = es.ok ? "restart-unobserved" : es.reason
    inflight.set(key, {
      owner: ctx, childSessionID: "", parentSessionID: parentID, agent: String(entry.agent ?? ""),
      slice: row ? String(row["片"] ?? "").replace(/[`*~]/g, "").replace(/\s+/g, " ").trim().slice(0, 40) : "",
      at: Date.now(), startedAt: Date.now(), atMono: mono, startedMono: mono,
      id: key, callId: key, budgetMin: null, progressPath: "",
      rowPaths: row ? cellPaths(row["可改文件"]) : [], sliceId: entry.sliceId, rowIntent: row ? JSON.stringify(row) : "",
      taskKey: entry.taskKey, attempt: entry.attempt, pending: false, completeState: null,
      unknown: true, unknownReason: reason,
      stopEvidence: { kind: "restart-reconcile-snapshot", unobserved: true, reason, at: Date.now() },
      stopConfirmed: false, cancelRequested: false, cancelConfirmed: false, cancelResponse: null,
      backgroundBlocked: false, notifiedStale: false, notifiedIdle: false, notifiedComplete: true,
      finalOutcome: null, released: false, releasedMono: null, superseded: false, recovered: true,
    })
    unknownCount += 1
    if (es.ok) {
      try {
        statusByContext.get(ctx)?.notice(parentID, `重启对账：快照条目 #${entry.sliceId}（${entry.taskKey}）无宿主可观测尝试，保留 unknown，请人工核对（不自动重派）。`)
      } catch {}
    }
  }
  // 仅通过校验已恢复映射的条目恢复 taskAttempts 最大值（后续重试 attempt+1）
  for (const [taskKey, maxAttempt] of restoredAttempts) {
    taskAttempts.set(`${parentID}|${taskKey}`, { attempt: maxAttempt, childSessionID: "" })
  }
  restartPendingLedgers.delete(canonicalPath(todoFile))
  state.reconciled = true
  state.failed = false
  state.attempts = (state.attempts ?? 0) + 1
  log(`restart reconcile (snapshot) done parent=${parentID} restored=${restoredCount} unknown=${unknownCount} entries=${entries.length} list=${verified.length}`)
  return true
}

/**
 * 重启对账：先读会话账本（todo.md），再分页 session.list，再 get 核直属身份（父/agent/rt-*）。
 * 仅强关联（显式 taskKey/sliceId 或 prompt 片号唯一命中该 worker 行）才恢复为 inflight 正式记录；
 * 缺绑定的历史 child 以无 taskKey 的 unknown 保留；旧表无观测的行保留 unknown 并提示人工核对。
 * 不将空列表当停止，不用时间窗猜旧代次；结果只写既有 inflight 权威，不写第二份状态源。
 * 阶段 4：快照开关开启且存在快照（非 missing）时走快照对账；missing/禁用走下面原 #23 逻辑不变。
 */
async function reconcileRestartForParent(ctx, parentID, todoFile) {
  const base = gateBase(ctx, { sessionID: parentID })
  const snapRead = snapshotReadChecked(base, parentID)
  if (snapRead && snapRead.status !== "disabled" && snapRead.status !== "missing") {
    return reconcileRestartWithSnapshot(ctx, parentID, todoFile, base, snapRead)
  }
  const plan = readTodoPlan(base, parentID)
  const states = restartStateMap(ctx)
  const state = states.get(parentID) ?? {}
  const fail = (why) => {
    state.failed = true
    state.reconciled = false
    restartRetry.add(ctx)
    log(`restart reconcile pending parent=${parentID} (${why}) -- gate stays conservative`)
    return false
  }
  if (!plan.ok) {
    // 读不到表头/缺列：没有可恢复的任务意图，但仍清掉待对账标记避免永久拒写。
    restartPendingLedgers.delete(canonicalPath(todoFile))
    state.reconciled = true
    state.failed = false
    return true
  }
  const list = ctx?.session?.list
  if (typeof list !== "function") return fail("no-list")
  const rows = []
  let cursor
  try {
    do {
      const query = cursor ? { parentID, cursor, limit: RECOVER_LIST_LIMIT } : { parentID, limit: RECOVER_LIST_LIMIT }
      const page = await withTimeout(Promise.resolve().then(() => list.call(ctx.session, query)), recoveryTimeoutMs(), "session.list")
      const pageRows = sessionPageRows(page)
      if (!pageRows) throw new Error("session.list returned an invalid page")
      rows.push(...pageRows)
      cursor = page?.cursor?.next ?? page?.data?.cursor?.next ?? undefined
    } while (cursor)
  } catch (error) {
    return fail(/timed out/.test(String(message(error))) ? "list-timeout" : "list-failed")
  }
  // get 核直属身份（父、agent 必须 rt-*）；查询失败/超时保留未对账，交 60s 重查。
  const verified = []
  for (const listedRow of rows) {
    const id = typeof listedRow?.id === "string" ? listedRow.id : ""
    if (!id || id === parentID || inflight.has(id)) continue
    if (typeof ctx?.session?.get !== "function") return fail("no-get")
    let session
    try {
      const got = await withTimeout(Promise.resolve().then(() => ctx.session.get({ sessionID: id })), recoveryTimeoutMs(), "session.get")
      session = got && typeof got === "object" && "data" in got ? got.data : got
    } catch (error) {
      return fail(/timed out/.test(String(message(error))) ? "get-timeout" : "get-failed")
    }
    if (!session || String(session.id ?? session.sessionID ?? "") !== id) continue
    if (String(session.parentID ?? "") !== parentID) continue
    if (typeof session.agent !== "string" || !/^rt-/.test(session.agent)) continue
    verified.push(session)
  }
  const planTasks = []
  plan.blocks.forEach((block, blockIndex) => {
    block.rows.forEach((row, rowIndex) => {
      const id = todoRowId(row)
      if (!id) return
      planTasks.push({ row, id, key: taskKeyOf(blockIndex + 1, id, rowIndex), blockIndex, rowIndex })
    })
  })
  const strongTaskFor = (session) => {
    const explicitTask = String(session.taskKey ?? session.metadata?.taskKey ?? "").trim()
    if (explicitTask) {
      const hit = planTasks.filter((task) => task.key === explicitTask)
      return hit.length === 1 ? hit[0] : null
    }
    const explicitSlice = String(session.sliceId ?? session.metadata?.sliceId ?? "").trim()
    if (explicitSlice) {
      const id = explicitSlice.replace(/[^0-9]/g, "")
      const hit = planTasks.filter((task) => task.id === id)
      return hit.length === 1 ? hit[0] : null
    }
    const rawText = [
      session.prompt,
      session.metadata?.prompt,
      session.input?.prompt,
      ...(Array.isArray(session.messages)
        ? session.messages.map((item) => (typeof item === "string" ? item : (item?.info?.text ?? item?.text ?? "")))
        : []),
    ].filter((text) => typeof text === "string").join("\n")
    if (!rawText.trim()) return null
    const ids = promptSliceIds(rawText)
    if (ids.length === 0) return null
    const hits = planTasks.filter((task) => ids.includes(task.id) && rowNamesWorker(task.row, session.agent))
    return hits.length === 1 ? hits[0] : null
  }
  const mono = monoNow()
  const matchedKeys = new Set()
  let restoredCount = 0
  for (const session of verified) {
    const childID = String(session.id ?? session.sessionID ?? "").trim()
    if (!childID || inflight.has(childID)) continue
    const task = strongTaskFor(session)
    const created = sessionCreatedAt(session) ?? Date.now()
    const rawOutcome = hostTerminalOutcome(session)
    const restartBackgroundConflict = rawOutcome !== "" && sessionBackgroundHasChild(session, childID)
    const outcome = restartBackgroundConflict ? "" : rawOutcome
    if (task) {
      const row = task.row
      matchedKeys.add(task.key)
      inflight.set(childID, {
        owner: ctx, childSessionID: childID, parentSessionID: parentID, agent: String(session.agent ?? ""),
        slice: String(row["片"] ?? "").replace(/[`*~]/g, "").replace(/\s+/g, " ").trim().slice(0, 40),
        at: created, startedAt: created, atMono: mono, startedMono: mono,
        id: `restart:${childID}`, callId: `restart:${childID}`, budgetMin: null, progressPath: "",
        rowPaths: cellPaths(row["可改文件"]), sliceId: task.id, rowIntent: JSON.stringify(row),
        taskKey: task.key, attempt: 1, pending: false, completeState: outcome ? "cancelled" : null,
        unknown: !outcome, unknownReason: outcome ? null : "restart-restored",
        stopConfirmed: !!outcome,
        stopEvidence: { kind: "restart-reconcile", outcome: outcome || "", at: Date.now() },
        cancelRequested: false,
        cancelConfirmed: ["cancelled", "canceled", "interrupted", "aborted"].includes(outcome),
        cancelResponse: null, backgroundBlocked: restartBackgroundConflict,
        notifiedStale: false, notifiedIdle: false, notifiedComplete: true,
        finalOutcome: outcome || null, released: !!outcome, releasedMono: outcome ? mono : null,
        superseded: false, recovered: true,
      })
      restoredCount += 1
    } else {
      // 缺绑定的历史 child：无 taskKey 的 unknown 保留证据，阻塞冲突与范围未知写；不猜绑定。
      inflight.set(childID, {
        owner: ctx, childSessionID: childID, parentSessionID: parentID, agent: String(session.agent ?? ""),
        slice: "", at: created, startedAt: created, atMono: mono, startedMono: mono,
        id: `restart:${childID}`, callId: `restart:${childID}`, budgetMin: null, progressPath: "",
        rowPaths: [], sliceId: "", rowIntent: "", taskKey: "", attempt: 1, pending: false,
        completeState: null, unknown: true, unknownReason: "restart-unbound",
        stopEvidence: { kind: "restart-reconcile", outcome: hostTerminalOutcome(session) || "", unbound: true, at: Date.now() },
        stopConfirmed: false, cancelRequested: false, cancelConfirmed: false, cancelResponse: null,
        backgroundBlocked: sessionBackgroundHasChild(session, childID), notifiedStale: false, notifiedIdle: false, notifiedComplete: true,
        finalOutcome: null, released: false, releasedMono: null, superseded: false,
        recovered: true, recoveredUnbound: true,
      })
    }
  }
  // 旧表无观测且无法排除遗失尝试：保留 unknown 并提示人工核对（空列表同样不算停止）。
  for (const task of planTasks) {
    if (matchedKeys.has(task.key)) continue
    const row = task.row
    if (todoRowDone(row, plan.header)) continue
    if (revisionMarkerOf(row).voided || revisionRowVoided(plan, row)) continue
    const key = `restart-unobserved:${parentID}:${task.key}`
    if (inflight.has(key)) continue
    inflight.set(key, {
      owner: ctx, childSessionID: "", parentSessionID: parentID,
      agent: String(row.worker ?? "").replace(/[^A-Za-z0-9_-]/g, "") || "",
      slice: String(row["片"] ?? "").replace(/[`*~]/g, "").replace(/\s+/g, " ").trim().slice(0, 40),
      at: Date.now(), startedAt: Date.now(), atMono: mono, startedMono: mono,
      id: key, callId: key, budgetMin: null, progressPath: "", rowPaths: cellPaths(row["可改文件"]),
      sliceId: task.id, rowIntent: JSON.stringify(row), taskKey: task.key, attempt: 1, pending: false,
      completeState: null, unknown: true, unknownReason: "restart-unobserved",
      stopEvidence: { kind: "restart-reconcile", unobserved: true, at: Date.now() }, stopConfirmed: false,
      cancelRequested: false, cancelConfirmed: false, cancelResponse: null, backgroundBlocked: false,
      notifiedStale: false, notifiedIdle: false, notifiedComplete: true, finalOutcome: null,
      released: false, releasedMono: null, superseded: false, recovered: true,
    })
    try {
      statusByContext.get(ctx)?.notice(parentID, `重启对账：旧账本片 #${task.id} 无宿主可观测尝试，无法排除遗失尝试，请人工核对（unknown，不自动重派）。`)
    } catch {}
  }
  restartPendingLedgers.delete(canonicalPath(todoFile))
  state.reconciled = true
  state.failed = false
  state.attempts = (state.attempts ?? 0) + 1
  log(`restart reconcile done parent=${parentID} restored=${restoredCount} unbound=${verified.length - restoredCount} rows=${planTasks.length} list=${rows.length}`)
  return true
}

/** 修订落地：旧片在飞绑定按原取消入口 request 一次；未绑定旧片保留 unknown 占位（不改新目标）。 */
function enforceRevisionForParent(ctx, parentID) {
  if (!recoveryEnabled() || !ctx || !parentID) return
  try {
    const plan = readTodoPlan(gateBase(ctx, { sessionID: parentID }), parentID)
    if (!plan.ok) return
    const rev = planRevisionState(plan)
    if (!rev.hasRevision) return
    const mono = monoNow()
    for (const [oldId, oldRow] of rev.voided) {
      const records = [...inflight.values()].filter((record) =>
        record && typeof record === "object" && record.owner === ctx &&
        String(record.parentSessionID ?? "") === parentID && String(record.sliceId ?? "") === oldId &&
        record.pending !== true && record.recoveredUnbound !== true)
      if (records.length > 0) {
        for (const record of records) {
          record.revisionVoided = true
          if (recordStopConfirmed(record)) continue
          record.unknown = true
          record.unknownReason = record.unknownReason || "revision-cancelled"
          record.stopEvidence ??= { kind: "revision", oldId, at: Date.now() }
          if (!record.cancelRequested) {
            record.cancelRequested = true
            requestRevisionCancel(ctx, record, oldId)
          }
        }
        continue
      }
      const key = `revision-unbound:${parentID}:${oldId}`
      if (inflight.has(key)) continue
      const entry = plan.blocks.flatMap((block, blockIndex) => block.rows.map((row, rowIndex) => ({
        row, key: taskKeyOf(blockIndex + 1, oldId, rowIndex),
      }))).find((item) => todoRowId(item.row) === oldId)
      inflight.set(key, {
        owner: ctx, childSessionID: "", parentSessionID: parentID,
        agent: String(oldRow.worker ?? "").replace(/[^A-Za-z0-9_-]/g, "") || "",
        slice: String(oldRow["片"] ?? "").replace(/[`*~]/g, "").replace(/\s+/g, " ").trim().slice(0, 40),
        at: Date.now(), startedAt: Date.now(), atMono: mono, startedMono: mono,
        id: key, callId: key, budgetMin: null, progressPath: "", rowPaths: cellPaths(oldRow["可改文件"]),
        sliceId: oldId, rowIntent: JSON.stringify(oldRow), taskKey: entry?.key ?? taskKeyOf(1, oldId, 0),
        attempt: 1, pending: false, completeState: null, unknown: true, unknownReason: "revision-unbound",
        stopEvidence: { kind: "revision", oldId, unbound: true, at: Date.now() },
        cancelRequested: false, cancelConfirmed: false, cancelResponse: null, backgroundBlocked: false,
        notifiedStale: false, notifiedIdle: false, notifiedComplete: true, finalOutcome: null,
        released: false, releasedMono: null, superseded: false, revisionVoided: true,
      })
      try {
        statusByContext.get(ctx)?.notice(parentID, `修订：旧片 #${oldId} 未绑定在飞记录，保留 unknown，请人工核对是否仍有旧执行。`)
      } catch {}
    }
  } catch (error) {
    log(`revision enforce failed: ${message(error)}`)
  }
}

/** 按原取消入口（interrupt）请求一次；响应先记录，未经宿主证实不单独确认停止。 */
function requestRevisionCancel(ctx, record, oldId) {
  if (!record?.childSessionID || typeof ctx?.session?.interrupt !== "function") return
  const childID = record.childSessionID
  void Promise.resolve().then(async () => {
    try {
      const response = await withTimeout(
        Promise.resolve().then(() => ctx.session.interrupt({ sessionID: childID, resume: false })),
        recoveryTimeoutMs(), "session.interrupt")
      const unwrapped = response && typeof response === "object" && "data" in response ? response.data : response
      record.cancelResponse = {
        interrupted: typeof unwrapped?.interrupted === "boolean" ? unwrapped.interrupted : null,
        error: null, at: Date.now(), source: "revision",
      }
      log(`revision cancel requested: parent=${record.parentSessionID} old=#${oldId} child=${childID} interrupted=${record.cancelResponse.interrupted}`)
    } catch (error) {
      record.cancelResponse = { interrupted: null, error: cancelErrorMessage(error), at: Date.now(), source: "revision" }
      log(`revision cancel failed: parent=${record.parentSessionID} old=#${oldId} child=${childID} (${cancelErrorMessage(error)})`)
    }
  })
}

function inflightClashVerdict(agent, own, row, parentSessionID) {
  if (!parentSessionID) return null
  if (!(inflight instanceof Map)) return null
  const sliceId = todoRowId(row)
  const sliceName = String(row["片"] ?? "").replace(/[`*~]/g, "").replace(/\s+/g, " ").trim().slice(0, 40)
  for (const record of inflight.values()) {
    if (!record || record.released === true) continue
    if (String(record.agent ?? "") !== agent) continue
    if (String(record.parentSessionID ?? "") !== parentSessionID) continue
    if (sliceId && String(record.sliceId ?? "") === sliceId) continue
    if (!sliceId && String(record.slice ?? "") === sliceName) continue
    const theirs = Array.isArray(record.rowPaths) ? record.rowPaths : []
    if (theirs.length === 0) {
      log(
        `file clash gate: ${agent || "(empty)"} 在飞记录 ${record.childSessionID || record.id || "?"} ` +
          `没有 rowPaths（定位不到 / 旧记录）-- 这一条判不了，跳过`,
      )
      continue
    }
    const hits = intersectPaths(own, theirs)
    if (hits.length === 0) continue
    log(
      `file clash gate: ${sliceLabel(row)} vs 在飞 ${record.slice || "(无名)"} ` +
        `paths=${hits.join(",")} -- dispatch rejected (inflight)`,
    )
    return (
      `撞文件：本片 ${sliceLabel(row)} 与还在飞的 ${record.slice || "另一片"}（${agent}）可改文件相交` +
      `（${hits.join("、")}）。同一份文件不许并行写：等那一片交卷（或 router_cancel 撤掉它）再派本片。`
    )
  }
  return null
}

/**
 * 门 A：同一批次内两片「可改文件」相交 -> 拒后到的那一片（表里排在后面的 = 后派的那一片）。
 * 先前那一片已经标成完成就不算撞——那时它已经不写了。
 *
 * 撞了只有串行两条路：把两片合并给同一个 worker 串行做完，或把本片排到不同批次。
 * 不做隔离、不开工作树——同一份文件永远只有一个人写。
 * 判断不了（撞了但只看得出相交、看不出怎么收场）一律拒派，文案里把这两条路写清楚。
 */
function fileClashVerdict(event, locate, base) {
  if (String(process.env.ROUTER_KIT_T_FILE_CLASH ?? "").trim() === "0") return null
  try {
    const agent = String(event?.input?.agent ?? "")
    if (agent === ADVISOR_AGENT) return null
    const { plan, located } = locate()
    if (!plan.ok) return skipPlanGate(plan, "file clash gate")
    if (!located.row) return rejectSliceLocate(plan, agent, located, "撞文件门")
    logSliceLocate("file clash gate", agent, located)
    const row = located.row
    const batch = batchKey(row["批次"])
    const own = cellPaths(row["可改文件"])
    if (own.length === 0) return null
    // 先看有没有同一份文件正在飞（门 A2）；与本片可改文件相交就直接拒，批次列有没有都判。
    const busy = inflightClashVerdict(agent, own, row, String(event?.sessionID ?? ""))
    if (busy) return busy
    if (batch === "") return null
    const index = plan.rows.indexOf(row)
    for (let i = 0; i < index; i += 1) {
      const other = plan.rows[i]
      if (other === row || cellEmpty(other["片"])) continue
      if (batchKey(other["批次"]) !== batch) continue
      if (todoRowDone(other, plan.header)) continue
      const hits = intersectPaths(own, cellPaths(other["可改文件"]))
      if (hits.length === 0) continue
      const pair = `${sliceLabel(row)} vs ${sliceLabel(other)} batch=${batch} paths=${hits.join(",")}`
      const head =
        `撞文件：本片 ${sliceLabel(row)} 与先到的 ${sliceLabel(other)} 同属批次 ${batch}，可改文件相交（${hits.join("、")}）。`

      log(`gate=file-clash decision=reject reason=inflight-overlap -- ${pair} -- dispatch rejected`)
      return `${head}同一份文件不许并行写：把两片合并给同一个 worker 串行做完，或把本片排到不同批次。`
    }
    return null
  } catch (error) {
    log(`gate=file-clash decision=allow reason=inflight-overlap -- file clash gate: ${message(error)} -- passing the dispatch through`)
    return null
  }
}

/**
 * 依赖列 -> 片号数组；空/占位 -> []；有内容但解析不出 -> null（判断不了）。
 *
 * 依赖列的写法很杂：「1、3」「片 1」「第2片」「#3」「1（预碳化）」「1-3」「１」都在用。所以先把全角
 * 数字归一（１ -> 1）、把区间简写展开（1-3 / 1~3 / 1至3，仅 a<=b<=99），再剥掉
 * 片|第|步|等|依赖|# 这些前缀词与反引号/星号/全角括号，「无 / 没有 / 无依赖 / n/a / na / - / — / – /」
 * 这类占位标记直接当"没有依赖"（[]，不 warn）。剩下还有数字以外的残留、或整格就是个批号
 * （B12 这种），返回 null 让调用方放行——判断不了不拦，也不死锁。
 */
const DEP_WORDS = /片|第|步|等|依赖|#/g
/**
 * 中文连接词白名单（2026-12-07）：依赖列常写成句子而不是清单——「见 #2」「1 完成后再派」「#1 和 #2」。
 * 这些词只起连接作用，剥掉后剩下的数字才是片号，否则整格残留中文 -> 判 null 放行，依赖门形同没开。
 * 只剥这一份白名单；多字词排在单字前（`等待` 必须先于 `等` 剥，否则留下「待」）。`片/第/步/等/依赖/#`
 * 已在 DEP_WORDS 里，这里不重复；也不收可能出现在片名里的词。
 */
const DEP_CONNECTORS = /等待|完成|见|和|与|及|后|再|派|需|先/g
const DEP_EMPTY_MARKERS = new Set(["无", "没有", "无依赖", "n/a", "na", "-", "—", "–", "/"])

/** 全角数字 ０-９ -> 0-9（中文输入法下打出来的片号很常见）。 */
function asciiDigits(text) {
  return String(text ?? "").replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
}

/**
 * 区间写法 `1-3` / `1~3` / `1至3` 展开成 `1 2 3`。
 * 只在 a>=1 且 a<=b<=99 时展开（片号就是个位数到两位数）；反序 / 超范围原样留着，
 * 交给下游的残留检查判 null（判断不了就放行）。
 */
const DEP_RANGE = /(\d{1,2})\s*[-~～至]\s*(\d{1,2})/g
function expandDepRanges(text) {
  return String(text ?? "").replace(DEP_RANGE, (whole, a, b) => {
    const from = Number(a)
    const to = Number(b)
    if (!(from >= 1 && to >= from && to <= 99)) return whole
    const ids = []
    for (let n = from; n <= to; n += 1) ids.push(String(n))
    return ids.join(" ")
  })
}

function parseDeps(cell) {
  if (cellEmpty(cell)) return []
  // 先把全角数字归一，再做前缀词剥离：`１、３` 与 `1、3` 走同一条路。
  const text = asciiDigits(cell)
    .replace(/[`*]/g, " ")
    .replace(/[（(][^）)]*[）)]/g, " ")
    .trim()
  if (DEP_EMPTY_MARKERS.has(text.replace(/\s+/g, "").toLowerCase())) return []
  // 区间在剥离前缀词之后展开（`第1-3片` -> ` 1-3 ` -> ` 1 2 3 `）。
  // 连接词先剥（`等待` 要在 `等` 之前），再剥前缀词。
  const stripped = expandDepRanges(text.replace(DEP_CONNECTORS, " ").replace(DEP_WORDS, " "))
  const bare = stripped.replace(/[\s,，、;；/|]+/g, "")
  if (bare === "" || DEP_EMPTY_MARKERS.has(bare.toLowerCase())) return []
  // 纯批号（B12 / b7）写进依赖列：不是片号，返回 null，调用方给专门的告警文案。
  if (/^B\d+$/i.test(bare)) return null
  const ids = Array.from(stripped.matchAll(/(\d+)/g), (match) => match[1])
  const leftover = stripped.replace(/\d+/g, "").replace(/[\s,，、;；/|]+/g, "")
  if (leftover !== "") return null
  if (ids.length === 0) return null
  return Array.from(new Set(ids))
}

/**
 * 「可改文件」列里像路径的条目：带分隔符（`/` 或 `\`）且带扩展名。`—`/`无`/`(只读)` 这类描述不算。
 * 通配（`test/*.mjs`）也算路径，但不是可判存在的实体——调用方按"判断不了"跳过。
 */
function declaredOutputPaths(cell) {
  return cellPaths(cell).filter((item) => /[\\/]/.test(item) && /\.[A-Za-z0-9]{1,8}$/.test(item))
}

/**
 * 依赖片标了 done，但它声明的产出路径一个都不存在 -> warnOnce 一行，只告警不拒派。
 * 只在能解析出非通配路径时判（全是通配 / 全是「—」这类描述 = 判断不了，跳过）；
 * 相对路径按编排表所在的会话目录（`plan.base`）解析，不是按进程 cwd。
 */
function warnMissingDepOutputs(plan, row, id) {
  try {
    const declared = declaredOutputPaths(row?.["可改文件"]).filter((item) => !/[*?]/.test(item))
    if (declared.length === 0) return
    const base = String(plan?.base ?? "")
    const resolvePath = (item) => (isAbsolute(item) || base === "" ? item : join(base, item))
    if (declared.some((item) => existsSync(resolvePath(item)))) return
    warnOnce(
      `dep-gate-output:${plan?.path ?? ""}:${id}:${declared[0]}`,
      `依赖片 #${id} 标了 done 但声明的产出路径一个都不存在：${declared[0]}`,
    )
  } catch {
    // 判断不了就不说：告警永远不许影响裁决。
  }
}

/**
 * 成环检测（2026-12-07）：A 依赖 B、B 依赖 A 时，按「依赖未完成」判会让两片互相拒死，一片也派不出去。
 * 图从 plan.rows 现搭（复用 `todoRowId` 与 `parseDeps`，不另建一套解析），从本片沿「依赖」边走，
 * 找一条回到本片的路径（A→B→A），最多 5 层。返回环上的片号序列（首尾同为本片），找不到返回 null。
 */
const DEP_CYCLE_MAX_DEPTH = 5

function depGraph(plan) {
  const graph = new Map()
  for (const row of plan.rows) {
    const id = todoRowId(row)
    if (id === "") continue
    // 解析不出（null）的依赖列等于判断不了，当没有边：那条依赖本身会让门放行，不该参与定环。
    const deps = parseDeps(row["依赖"])
    if (Array.isArray(deps)) graph.set(id, deps)
  }
  return graph
}

function findDepCycle(startId, graph) {
  if (startId === "") return null
  const walk = (id, path) => {
    if (path.length > DEP_CYCLE_MAX_DEPTH + 1) return null
    for (const next of graph.get(id) ?? []) {
      if (next === startId && path.length >= 2) return [...path, startId]
      if (path.includes(next)) continue
      const deeper = walk(next, [...path, next])
      if (deeper) return deeper
    }
    return null
  }
  return walk(startId, [startId])
}

/** 门 B：依赖列指向的片还没完成 -> 拒派。判断不了一律放行，绝不因此死锁。 */
function depGateVerdict(event, locate) {
  if (String(process.env.ROUTER_KIT_T_DEP_GATE ?? "").trim() === "0") return null
  try {
    const agent = String(event?.input?.agent ?? "")
    const { plan, located } = locate()
    if (!plan.ok) return skipPlanGate(plan, "dep gate")
    if (!located.row) return skipSliceLocate(plan, agent, located, "dep gate", "依赖门")
    logSliceLocate("dep gate", agent, located)
    const row = located.row
    const deps = parseDeps(row["依赖"])
    if (deps === null) {
      const rawDep = String(row["依赖"] ?? "").trim()
      const looksLikeBatch = /^B\d+$/i.test(rawDep.replace(/[`*\s]/g, ""))
      log(`gate=dep decision=allow reason=dep-pending -- dep gate: ${sliceLabel(row)} 依赖列「${rawDep}」解析不出片号 -- passing the dispatch through`)
      warnOnce(
        `dep-gate-parse:${plan.path}:${todoRowId(row)}:${rawDep}`,
        looksLikeBatch
          ? `依赖列「${rawDep}」疑似把批号写进依赖列，判断不了：依赖门本次放行`
          : `依赖列「${rawDep}」解析不出片号，判断不了：依赖门本次放行`,
      )
      return null
    }
    if (deps.length === 0) return null
    // 自指：依赖列写成「4」而 4 就是本片自己，判「自己被依赖的那一片还没完成」等于这一片永远派不
    // 出去。只剔除本片这一条，其余照常判（「4、5」里的 5 仍要判）。
    // 成环（A→B→A）走下面的 findDepCycle：环上各片都没完成时是互等死锁，放行而不是拒派。
    let depList = deps
    const selfId = todoRowId(row)
    if (selfId !== "" && deps.includes(selfId)) {
      depList = deps.filter((id) => id !== selfId)
      const rawDepCell = String(row["依赖"] ?? "").trim()
      log(`gate=dep decision=allow reason=dep-pending -- dep gate: ${sliceLabel(row)} 依赖列含本片 #${selfId} -- 剔除这一条后继续判`)
      if (depList.length === 0) {
        warnOnce(
          `dep-gate-self:${plan.path}:${todoRowId(row)}:${rawDepCell}`,
          `依赖列「${rawDepCell}」只指向本片自己，已剔除：依赖门本次放行`,
        )
        return null
      }
    }
    const pending = []
    for (const id of depList) {
      const matches = plan.rows.filter((candidate) => todoRowId(candidate) === id)
      if (matches.length !== 1) {
        log(`gate=dep decision=allow reason=dep-pending -- dep gate: 依赖 #${id} 在表里${matches.length === 0 ? "找不到" : `有 ${matches.length} 行`} -- passing the dispatch through`)
        warnOnce(
          `dep-gate-unknown:${plan.path}:${id}`,
          `依赖 #${id} 在编排表里${matches.length === 0 ? "找不到对应行" : "有多行"}，判断不了是否完成：依赖门本次放行`,
        )
        return null
      }
      if (todoRowDone(matches[0], plan.header)) {
        // 标了 done 就先看它声明的产出在不在（只告警：判错一次也不该把整条流水线锁死）。
        warnMissingDepOutputs(plan, matches[0], id)
        continue
      }
      if (cellEmpty(matches[0]["片"])) {
        // 被依赖的那一行「片」是空的（等于没写），完成状态无从判断 -> 放行，绝不死锁。
        log(`gate=dep decision=allow reason=dep-pending -- dep gate: 依赖 #${id} 那一行「片」列是空的 -- passing the dispatch through`)
        warnOnce(
          `dep-gate-empty:${plan.path}:${id}`,
          `依赖 #${id} 那一行「片」列为空，判断不了是否完成：依赖门本次放行`,
        )
        return null
      }
      pending.push({ id, row: matches[0] })
    }
    if (pending.length === 0) return null
    // 环放行：环上所有片都还没完成 = 互等死锁，按「依赖未完成」拒派只会把整环一起锁死。warnOnce 一行
    // 后放行，让 router 先挑一片开锁；环里已经有完成片就不是死锁，照常按 pending 判。
    const cycle = findDepCycle(selfId, depGraph(plan))
    if (cycle) {
      const ringRows = cycle.slice(0, -1).map((id) => plan.rows.filter((candidate) => todoRowId(candidate) === id))
      const allPending = ringRows.every((rows) => rows.length === 1 && !todoRowDone(rows[0], plan.header))
      if (allPending) {
        const ring = cycle.map((id) => `#${id}`).join(" -> ")
        log(`gate=dep decision=allow reason=dep-pending -- dep gate: 依赖成环 ${ring}，环上各片都未完成 -- passing the dispatch through`)
        warnOnce(
          `dep-gate-cycle:${plan.path}:${cycle.join(">")}`,
          `依赖成环：${ring} 互相等待且都还没标完成，依赖门本次放行——先派环里任意一片开锁（改依赖列或标完成即可解开）`,
        )
        return null
      }
    }
    const idsText = pending.map((item) => `#${item.id}`).join("、")
    const namesText = pending.map((item) => sliceLabel(item.row)).join("、")
    log(`gate=dep decision=reject reason=dep-pending -- ${sliceLabel(row)} 依赖 ${idsText} 未完成 -- dispatch rejected`)
    return (
      `依赖未完成：本片 ${sliceLabel(row)} 依赖 ${namesText}（${idsText}），被依赖的片还没标记完成，不许派。` +
      `先把它们做完并在编排表里标完成（那一行「片」列加 ✅ 或 [x]，或补一列状态写 done），或改掉依赖列再派。`
    )
  } catch (error) {
    log(`gate=dep decision=allow reason=dep-pending -- dep gate: ${message(error)} -- passing the dispatch through`)
    return null
  }
}

/* --- 门 C / 门 D：多片任务必须先出方案 / 派活必须写「可改文件」清单 --------------------------
 * 门 C 只看**编排表**，不看内存里的派活计数：表里有多片（>= 2 行）就必须有一行 worker=rt-advisor，
 * 没有就拒。判据落在盘上，进程重启不丢状态，也不再把「上一件事派过几次」算到这一件头上。
 *
 *   - 派 rt-advisor 自己 -> 放行（它正是解法，表就是它产的）；
 *   - 表读不到 / 解析失败 / 没表头 / 缺列 / 没有行 -> fail-open 放行（与撞文件门同一口径）；
 *   - 行数 < 2 -> 放行（单片任务不需要先出方案）；
 *   - 行数 >= 2 且没有任何一行的 worker 是 rt-advisor -> 拒；
 *   - 表里已有 rt-advisor 行 -> 放行。
 *
 * 门 D 只看 prompt 文本：出现「可改文件」四字（字间允许空格/换行）即通过；rt-advisor 只读不写文件，
 * 豁免。prompt 文本拿不到（空/非字符串）视为判断不了 -> 放行 + 一行 warn，绝不因此让 router
 * 一片都派不出去。
 *
 * 驳回文案各带自己的前缀（`没先规划：` / `缺可改文件：`），与 `编排表缺列：`、`表里没有这一片`、
 * `撞文件：`、`依赖未完成：`、`同时在飞 N 片` 一眼可分。
 * 开关：ROUTER_KIT_T_PLAN_GATE=0 关门 C，ROUTER_KIT_T_PROMPT_GATE=0 关门 D，默认都开。
 * ------------------------------------------------------------------------------------------- */
const ADVISOR_AGENT = "rt-advisor"
const PLAN_FILES_PATTERN = /可\s*改\s*文\s*件/

/**
 * 门 C：表里 >= 2 片却没有 rt-advisor 那一行就拒。rt-advisor 自己的派活永远放行——它正是解法。
 * 判断不了（表缺失 / 解析失败）一律放行 + 一行日志：宁漏拦，不把流水线锁死。
 */
/* --- 自主规划豁免（默认关闭） -----------------------------------------------------------------
 * 只有显式 ROUTER_KIT_T_SELF_PLAN=1、prompt 钩子经宿主 session.get 确认当前会话是 agent=router 且
 * 无 parentID 的根会话、并且本会话账本存在表下独立标记三件事同时成立时，门 C 才放行。身份在每次
 * prompt 开始时同步作废，异步结果只在仍属于同一次 prompt 时写入，旧响应/切换会话不能授权。
 * 标记只认非符号链接组件后的普通文件，且必须是表格之后、代码围栏外的唯一独立行。
 * ------------------------------------------------------------------------------------------- */
const SELF_PLAN_MARKER = "<!-- router-kit-t:planner=router -->"
const selfPlanIdentity = { generation: 0, pending: "", sessionID: "", confirmed: false, previousRoot: "" }

function selfPlanEnabled() {
  return String(process.env.ROUTER_KIT_T_SELF_PLAN ?? "") === "1"
}

function beginSelfPlanPrompt(sessionID) {
  const generation = ++selfPlanIdentity.generation
  const id = String(sessionID ?? "").trim()
  selfPlanIdentity.previousRoot = selfPlanIdentity.confirmed ? selfPlanIdentity.sessionID : ""
  selfPlanIdentity.pending = id
  selfPlanIdentity.sessionID = ""
  selfPlanIdentity.confirmed = false
  return generation
}

function confirmSelfPlanIdentity(sessionID, info, generation) {
  const id = String(sessionID ?? "").trim()
  if (!id || generation !== selfPlanIdentity.generation || selfPlanIdentity.pending !== id) return
  selfPlanIdentity.pending = ""
  if (!info || typeof info !== "object") return
  const agent = typeof info.agent === "string" ? info.agent.trim() : ""
  const parentID = typeof info.parentID === "string" ? info.parentID.trim() : ""
  const hostID = info.sessionID ?? info.id
  if (hostID !== undefined && hostID !== null && String(hostID) !== id) return
  if (parentID && parentID === selfPlanIdentity.previousRoot && id !== parentID) {
    selfPlanIdentity.sessionID = parentID
    selfPlanIdentity.confirmed = true
    selfPlanIdentity.previousRoot = ""
    return
  }
  selfPlanIdentity.previousRoot = ""
  if (agent !== ROUTER_GATE_AGENT || parentID !== "") return
  selfPlanIdentity.sessionID = id
  selfPlanIdentity.confirmed = true
}

/** 校验本会话账本及表下独立标记；链接、伪造行、代码围栏内标记都不算。 */
function hasSelfPlanMarker(base, sessionID) {
  try {
    const id = String(sessionID ?? "").trim()
    if (!id || !selfPlanEnabled() || !selfPlanIdentity.confirmed || selfPlanIdentity.sessionID !== id) return false
    if (ledgerId(id) !== id || id === "." || id === "..") return false
    const root = ledgerBasePath(base)
    if (!root) return false
    let cursor = root
    const parts = [".router", "sessions", id, "todo.md"]
    for (let i = 0; i < parts.length; i += 1) {
      cursor = `${cursor}/${parts[i]}`
      const st = lstatSync(cursor, { throwIfNoEntry: false })
      if (!st || st.isSymbolicLink()) return false
      if (i < parts.length - 1 ? !st.isDirectory() : !st.isFile()) return false
    }
    const real = realpathLoose(cursor, root)
    const expected = realpathLoose(root, root)
    // 两侧都对完整物理路径做同一套规范化：只规范化根、把原始大小写的 id 拼在右侧，会在
    // Windows 上把带大写字母的合法会话 id 判成不匹配（身份比较仍由上面的严格相等把关）。
    if (!real || !expected || canonicalPath(real) !== canonicalPath(`${expected}/.router/sessions/${id}/todo.md`)) return false
    const lines = readFileSync(cursor, "utf8").split(/\r?\n/)
    let fence = ""
    let lastTable = -1
    let markerAt = -1
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]
      const trimmed = line.trim()
      if (trimmed.startsWith("|")) lastTable = i
      const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed)
      if (fenceMatch) {
        const token = fenceMatch[1][0]
        if (!fence) fence = token
        else if (fence === token) fence = ""
      }
      if (!line.includes("router-kit-t:planner=router")) continue
      const exact = trimmed === SELF_PLAN_MARKER
      if (!exact || fence || markerAt >= 0 || i < lastTable) return false
      markerAt = i
    }
    // 表格结束位置之后只认标记；若标记先于后面追加的表格行，上面的循环会以 i < lastTable 拒绝。
    if (markerAt < 0) return false
    for (let i = markerAt + 1; i < lines.length; i += 1) {
      if (lines[i].trim().startsWith("|")) return false
    }
    return markerAt > lastTable
  } catch {
    return false
  }
}

function trustedPlanText(base, sessionID) {
  const id = String(sessionID ?? "").trim()
  if (!id || !selfPlanIdentity.confirmed || selfPlanIdentity.sessionID !== id || ledgerId(id) !== id || id === "." || id === "..") return null
  let cursor = ledgerBasePath(base)
  if (!cursor) return null
  for (const [i, part] of [".router", "sessions", id, "todo.md"].entries()) {
    cursor += `/${part}`
    const st = lstatSync(cursor, { throwIfNoEntry: false })
    if (!st || st.isSymbolicLink() || (i < 3 ? !st.isDirectory() : !st.isFile())) return null
  }
  const root = realpathLoose(base, base)
  const real = realpathLoose(cursor, base)
  if (!root || !real || canonicalPath(real) !== canonicalPath(`${root}/.router/sessions/${id}/todo.md`)) return null
  return readFileSync(cursor, "utf8")
}

// 所有文档引用都必须解析到用户请求中的同一个项目内路径。
const AUTO_DOC_PATH = /(?:[A-Za-z]:[\\/]|[\\/]|\.{1,2}[\\/])?[^\s，、；;。,:：`<>]+?\.(?:md|txt)\b/gi
const AUTO_NO_FILES = /^(?:—|–|-|无|无可改文件|none)$/i

function autoPlanDocument(path, base, root) {
  if (/[*?{}<>]/.test(path) || !/\.(?:md|txt)$/i.test(path)) return null
  const real = realpathLoose(path, base)
  return real && isUnder(real, root) ? canonicalPath(real) : null
}

// 只消费完整的已知动作；无法解析的任何残句都回退规划。
function autoPlanActions(text, base, root, document) {
  let valid = true
  const source = String(text ?? "")
  if (/\bREADME\b/i.test(source.replace(AUTO_DOC_PATH, "")) && !/\/readme\.md$/i.test(document)) return null
  const body = source.replace(AUTO_DOC_PATH, (path) => {
    if (autoPlanDocument(path, base, root) !== document) valid = false
    return "README"
  })
  if (!valid) return null
  const clauses = body.split(/(?:并且|以及|然后|并|和|、|，|,|；|;|\n|。)/).map((x) => x.trim()).filter(Boolean)
  if (!clauses.length) return null
  const actions = new Set()
  for (const clause of clauses) {
    if (/^(?:修改|修正|修复)(?:指定的?)?\s*(?:README\s*)?(?:文档\s*)?(?:的)?(?:错别字|拼写错误)$/i.test(clause)) actions.add("typo")
    else if (/^(?:复查|检查|核对)(?:指定的?)?\s*(?:README\s*)?(?:文档\s*)?(?:的)?(?:示例|例子)$/i.test(clause)) actions.add("examples")
    else return null
  }
  return actions
}

function autoPlanAllowed(base, event, block) {
  const mode = String(process.env.ROUTER_KIT_T_SELF_PLAN ?? "")
  if (mode !== "" && mode !== "auto") return false
  const id = String(event?.sessionID ?? "")
  if (trustedPlanText(base, id) === null) return false
  const original = String(sessions.get(id)?.text ?? "")
  const prompt = dispatchPromptText(event)
  if (!original || !prompt) return false
  const root = realpathLoose(base, base)
  if (!root) return false
  const references = original.match(AUTO_DOC_PATH) ?? []
  const documents = new Set(references.map((path) => autoPlanDocument(path, base, root)))
  if (!references.length || documents.size !== 1 || documents.has(null)) return false
  const document = [...documents][0]
  const requested = autoPlanActions(original, base, root, document)
  if (!requested) return false
  // 只认唯一整行文件声明；预算只认独立的纯数字分钟片段。
  let declaration = null
  const parts = prompt.split(/\r?\n/)
  const taskLines = []
  for (const line of parts) {
    const match = /^\s*可改文件\s*[：:]\s*(.*?)\s*$/.exec(line)
    if (match) {
      if (declaration !== null) return false
      declaration = match[1]
    } else taskLines.push(line)
  }
  if (declaration === null) return false
  const declared = AUTO_NO_FILES.test(declaration) ? [] : cellPaths(declaration)
  if (!AUTO_NO_FILES.test(declaration) && (declared.length !== 1 || autoPlanDocument(declared[0], base, root) !== document)) return false
  let task = taskLines.join("\n").replace(/^\s*\[(?:exec|verify)\]\s*/i, "").replace(/^\s*#\d+\s*/, "")
  task = task.split(/([\n；;。])/).filter((part) => !/^\s*预算\s*\d+\s*分钟\s*$/.test(part)).join("")
  const dispatchedActions = autoPlanActions(task, base, root, document)
  if (!dispatchedActions) return false
  const rowActions = []
  const selected = dispatchRow(block.rows, block.header, String(event?.input?.agent ?? ""), prompt).row
  if (!selected) return false
  for (const row of block.rows) {
    const piece = String(row["片"] ?? "").replace(/\s*✅\s*$/, "")
    const raw = String(row["可改文件"] ?? "").trim()
    const empty = AUTO_NO_FILES.test(raw)
    const paths = empty ? [] : cellPaths(raw)
    if (!empty && (paths.length !== 1 || autoPlanDocument(paths[0], base, root) !== document)) return false
    const actions = autoPlanActions(piece, base, root, document)
    if (!actions || [...actions].some((action) => !requested.has(action))) return false
    if (empty && !todoRowDone(row, block.header) &&
      !(actions.size === 1 && actions.has("examples") && (rowNamesWorker(row, "rt-verify") || rowNamesWorker(row, "rt-verifier")))) return false
    rowActions.push([row, actions, empty])
  }
  const planned = new Set()
  let selectedActions = null
  for (const [row, actions, empty] of rowActions) {
    if (row === selected && !empty && declared.length !== 1) return false
    if (row === selected && empty && !(actions.size === 1 && actions.has("examples") && (rowNamesWorker(row, "rt-verify") || rowNamesWorker(row, "rt-verifier")))) return false
    for (const action of actions) planned.add(action)
    if (row === selected) selectedActions = actions
  }
  return [...requested].every((action) => planned.has(action)) &&
    [...dispatchedActions].every((action) => selectedActions?.has(action)) &&
    [...selectedActions].every((action) => dispatchedActions.has(action))
}

function planGateVerdict(event, base, locate) {
  if (String(process.env.ROUTER_KIT_T_PLAN_GATE ?? "").trim() === "0") return null
  const agent = String(event?.input?.agent ?? "")
  if (agent === ADVISOR_AGENT) return null
  try {
    const { plan, block: current } = locate()
    if (!plan.ok) {
      const label = PLAN_SKIP_REASONS[plan.reason] ?? plan.reason
      log(`gate=plan decision=allow reason=no-advisor-row -- plan gate: ${label} -- passing the dispatch through`)
      warnOnce(
        `plan-gate-table-skip:${plan.path || "(no-base)"}:${plan.reason}`,
        `编排表${label}，判断不了要不要先出方案：规划门本次放行`,
      )
      return null
    }
    const blocks = plan.blocks
    if (!current && blocks.length > 1) return `没先规划：无法将当前派工唯一绑定到任务表，请先派 rt-advisor 出方案。`
    const rows = current?.rows ?? plan.rows
    if (rows.length < 2) {
      log(`gate=plan decision=allow reason=no-advisor-row -- plan gate: ${plan.rows.length} 行（单片任务）-- passing ${agent || "(empty)"} through`)
      return null
    }
    if (rows.some((row) => rowNamesWorker(row, ADVISOR_AGENT))) return null
    if (current && autoPlanAllowed(base, event, current)) return null
    if (current && blocks.length === 1 && hasSelfPlanMarker(base, event?.sessionID)) {
      log(`gate=plan decision=allow reason=self-plan -- ${plan.rows.length} 行、宿主确认根 router 且本会话有独立标记 -- passing ${agent || "(empty)"} through`)
      return null
    }
    log(`gate=plan decision=reject reason=no-advisor-row -- ${plan.rows.length} 行、没有 rt-advisor 那一行 in ${plan.path} -- dispatch of ${agent || "(empty)"} rejected`)
    return (
      `没先规划：编排表里有 ${plan.rows.length} 片，却没有一行 worker 是 rt-advisor（${plan.path}）。` +
      `多片任务先派 rt-advisor 出方案，并把它自己那一行记进表（可改文件写「—」），再派 ${agent || "(空)"} 这一片。`
    )
  } catch (error) {
    log(`gate=plan decision=reject reason=error -- plan gate: ${message(error)}`)
    return "没先规划：任务表无法可靠判定，请先派 rt-advisor 出方案。"
  }
}

/** 派活 prompt 文本：只认 `prompt` 字段（不拿 description 顶替），拿不到返回 ""。 */
function dispatchPromptText(event) {
  for (const candidate of [event?.input?.prompt, event?.args?.prompt]) {
    if (typeof candidate === "string" && candidate.trim() !== "") return candidate
  }
  return ""
}

/** 保持已有无标签派活兼容；只有明确启用才执行标签门。 */
function requireTagEnabled(value = process.env.ROUTER_KIT_T_REQUIRE_TAG) {
  return /^(1|true|on)$/i.test(String(value ?? '').trim())
}

function hasRequiredTag(prompt) {
  const firstLine = String(prompt ?? "").split(/\r?\n/, 1)[0]
  return /^[\t \f\v]*\[(?:exec|verify|plan)\]/i.test(firstLine)
}

function subagentTagVerdict(event, enabled) {
  if (!requireTagEnabled(enabled)) return null
  const prompt = dispatchPromptText(event)
  if (hasRequiredTag(prompt)) return null
  return "subagent prompt 首行必须以 [exec]、[verify] 或 [plan] 开头（可有前置空白），请补上标签再派。"
}

export function __subagentTagVerdictForTest(prompt, enabled = process.env.ROUTER_KIT_T_REQUIRE_TAG) {
  return subagentTagVerdict({input:{prompt}},enabled)
}

/** 门 D：派活 prompt 里必须写「可改文件」清单；rt-advisor 豁免（它不写文件）。 */
function promptGateVerdict(event) {
  if (String(process.env.ROUTER_KIT_T_PROMPT_GATE ?? "").trim() === "0") return null
  const agent = String(event?.input?.agent ?? "")
  if (agent === ADVISOR_AGENT) return null
  try {
    const prompt = dispatchPromptText(event)
    if (prompt === "") {
      log(`gate=prompt decision=allow reason=missing-paths -- prompt gate: no prompt text for ${agent || "(empty)"} -- passing the dispatch through`)
      warnOnce(
        `prompt-gate-empty:${agent}`,
        `派 ${agent || "(空)"} 的 prompt 文本是空的，判断不了有没有写可改文件：缺可改文件门本次放行`,
      )
      return null
    }
    if (PLAN_FILES_PATTERN.test(prompt)) return null
    log(`gate=prompt decision=reject reason=missing-paths -- prompt of ${agent || "(empty)"} 没写可改文件 -- dispatch rejected`)
    return (
      `缺可改文件：派 ${agent || "(空)"} 的 prompt 没写这次允许改哪些文件，worker 会自己决定动什么。` +
      `补一行再派：可改文件：<清单>；清单外不要动`
    )
  } catch (error) {
    log(`gate=prompt decision=allow reason=missing-paths -- prompt gate: ${message(error)} -- passing the dispatch through`)
    return null
  }
}

/* --- 门 E：派活最好声明预算（任务中断防护的第一道）------------------------------------------
 * worker 被上游切断（父轮次超时、会话被杀）时，谁也不知道它跑到哪一步；声明了预算，巡检才知道
 * 什么时候该提醒 router 去读进度文件。所以预算进 prompt，和「可改文件」一样是派活该写的东西；
 * 但缺了它只是让提醒线退回默认值（上游 × 0.6，缺省 20 → 12 分钟），不该毁掉一次合法派活。
 *
 *   无声明            -> 放行 + log 一行，提醒/判死线按默认单片上限算
 *   N > 单片上限       -> 拒（单片上限 N 分钟，请拆段）；单片上限 = floor(upstreamMinutes × 0.6)，
 *                        upstreamMinutes=0 表示不设上限，于是这道只剩「有没有写预算」。
 *   5 < N <= 上限     -> prompt 里必须同时有进度落盘路径（progress / 进度文件 / .progress）
 *   写了进度路径       -> 不论预算大小，路径必须在**本会话账本** `.router/sessions/<id>/progress/` 内
 *                        （2026-12-03 的坑：项目级 `.router/progress/` 既不进会话目录、跨会话同名覆盖，
 *                        sweepLedger 也只扫 sessions/<id>/ 树，永远清不到）；sessionID 取不到时跳过
 *                        这条作用域检查，只记一行 log（fail-open，不锁死派活）。
 *   N <= 5            -> 放行（太短，断点靠重跑也不贵），但路径写错照样拒
 *   rt-advisor 豁免（它不执行）；prompt 拿不到 / 正则报错 -> fail-open + warn，绝不因此一片都派不出去。
 *
 * 开关：ROUTER_KIT_T_BUDGET_GATE=0 关、=1 强制开；不设时宿主里开。
 * 测试进程里默认关（argv[1] 是 *.test.mjs）：既有用例的 prompt 是 fixture，没有预算声明，
 * 默认开会把它们全判成缺预算；新用例要测这门就显式 =1。
 * ------------------------------------------------------------------------------------------- */
const BUDGET_PATTERN = /预算\s*(\d+)\s*分钟/
// 单片上限由设置的 upstreamMinutes 派生：floor(upstream × 0.6)，upstream=0 → 不设上限。
// 0 仍是「不设上限」：门 E 不再比上限。没写/写坏「预算 N 分钟」也不拒，只 log（按默认上限算线）。
const BUDGET_PROGRESS_MIN = 5
const PROGRESS_PATH_PATTERN = /progress|进度文件|\.progress/i

/**
 * 单任务时长预算（分钟）：读设置（已规范化），默认 20，**0 = 不设上限**。任何异常都回落 20
 * ——门不能因为配置读不到就失效。
 */
function upstreamMinutes() {
  try {
    const value = Number(loadConfig()?.upstreamMinutes)
    if (Number.isFinite(value) && value === UPSTREAM_MINUTES_UNLIMITED) return UPSTREAM_MINUTES_UNLIMITED
    if (Number.isFinite(value) && value >= UPSTREAM_MINUTES_MIN) return Math.min(value, UPSTREAM_MINUTES_MAX)
    return UPSTREAM_MINUTES_DEFAULT
  } catch {
    return UPSTREAM_MINUTES_DEFAULT
  }
}

/**
 * 单片分钟上限 = floor(upstream × 0.6)，**0 = 不设上限**（与 maxParallel 同一种约定）。
 * 下限兜底 1：upstream 已被规范化到 ≥5，floor(0.6×5)=3 本来就 ≥1；这道只防"上限被派生成 0"
 * 而被误读成不设上限。
 */
function sliceCapMinutes() {
  const upstream = upstreamMinutes()
  if (upstream === UPSTREAM_MINUTES_UNLIMITED) return UPSTREAM_MINUTES_UNLIMITED
  return Math.max(1, Math.floor(upstream * 0.6))
}

/** 测试进程判定：只认 `<...>.test.mjs|.test.js|.test.cjs` 作为入口。 */
function looksLikeTestProcess() {
  return /\.test\.(?:mjs|cjs|js)$/i.test(String(process.argv?.[1] ?? "").replace(/\\/g, "/"))
}

/** 门的开关：返回 "on" / "off"。fail-open：任何异常都当 off。 */
function budgetGateMode() {
  try {
    const raw = String(process.env.ROUTER_KIT_T_BUDGET_GATE ?? "").trim()
    if (raw === "0") return "off"
    if (raw === "1") return "on"
    return looksLikeTestProcess() ? "off" : "on"
  } catch {
    return "off"
  }
}

/** 解析「预算 N 分钟」：返回 { ok, minutes } 或 { ok:false, reason }；永不抛。 */
function parseBudgetMinutes(prompt) {
  try {
    const text = typeof prompt === "string" ? prompt : ""
    if (text === "") return { ok: false, reason: "empty" }
    const match = BUDGET_PATTERN.exec(text)
    if (!match) return { ok: false, reason: "missing" }
    const minutes = Number(match[1])
    if (!Number.isFinite(minutes) || minutes <= 0) return { ok: false, reason: "bad-number" }
    return { ok: true, minutes }
  } catch (error) {
    return { ok: false, reason: `error:${message(error)}` }
  }
}

/** 派活的预算分钟数；没声明/解析不了返回 null（在飞账里表示"走 25 分钟兜底"）。 */
function dispatchBudgetMinutes(event) {
  const parsed = parseBudgetMinutes(dispatchPromptText(event))
  return parsed.ok ? parsed.minutes : null
}

/**
 * 从派活 prompt 里挑出进度文件路径（`.../1.progress.md`、`...\progress.txt`、`...\1.progress` 都认），
 * 取不到返回 null。只做字符串切分：不解析、不判断文件在不在（那是巡检的事），永远不抛。
 */
function progressPathOf(prompt) {
  const text = typeof prompt === "string" ? prompt : ""
  if (text === "") return null
  try {
    for (const token of text.split(/[\s"'`<>|，。；：、（）()\[\]{}*]+/)) {
      const item = token.trim().replace(/[.,;:]+$/, "")
      if (item === "") continue
      if (!/[\\/]/.test(item)) continue
      if (/progress/i.test(item) && /\.(?:md|txt)$/i.test(item)) return item
      if (/\.progress$/i.test(item)) return item
    }
    return null
  } catch {
    return null
  }
}

/** 门 E 的上限说法（放行 log 与拒绝文案共用）：0 = 不设上限，其余是「N 分钟」。 */
function sliceLimitText(maxMin) {
  return maxMin === UPSTREAM_MINUTES_UNLIMITED ? "不设上限" : `${maxMin} 分钟`
}

/** 门 E：派活 prompt 该声明预算；rt-advisor 豁免（它不执行）。缺了只 log 放行，upstreamMinutes=0 时只不查上限。 */
function budgetGateVerdict(event) {
  if (budgetGateMode() === "off") return null
  const agent = String(event?.input?.agent ?? "")
  if (agent === ADVISOR_AGENT) return null
  const maxMin = sliceCapMinutes()
  try {
    const prompt = dispatchPromptText(event)
    if (prompt === "") {
      log(`gate=budget decision=allow reason=over-slice -- budget gate: no prompt text for ${agent || "(empty)"} -- passing the dispatch through`)
      warnOnce(
        `budget-gate-empty:${agent}`,
        `派 ${agent || "(空)"} 的 prompt 文本是空的，判断不了有没有声明预算：缺预算声明门本次放行`,
      )
      return null
    }
    const parsed = parseBudgetMinutes(prompt)
    if (!parsed.ok) {
      if (parsed.reason !== "missing") {
        log(`gate=budget decision=allow reason=over-slice -- budget gate: 预算解析失败(${parsed.reason}) for ${agent || "(empty)"} -- passing the dispatch through`)
        warnOnce(
          `budget-gate-parse:${agent}:${parsed.reason}`,
          `派 ${agent || "(空)"} 的 prompt 里「预算 N 分钟」解析不成数字（${parsed.reason}）：缺预算声明门本次放行`,
        )
        return null
      }
      log(`gate=budget decision=allow reason=over-slice -- budget gate: prompt of ${agent || "(empty)"} 没写预算 -- passing the dispatch through, reminders use the default slice limit ${sliceLimitText(maxMin)}`)
      return null
    }
    // upstreamMinutes=0（不设上限）：只跳过单片预算上限。
    if (maxMin !== UPSTREAM_MINUTES_UNLIMITED && parsed.minutes > maxMin) {
      log(`gate=budget decision=reject reason=over-slice -- ${agent || "(empty)"} 声明预算 ${parsed.minutes} 分钟 > ${maxMin} -- dispatch rejected`)
      return (
        `预算 ${parsed.minutes} 分钟超过单片上限 ${maxMin} 分钟（按单任务时长预算 upstreamMinutes 推算，单片 ≤ 上游 × 0.6），请拆段。` +
        `把这一片按步骤拆成几片（每片 ≤ ${maxMin} 分钟），各自写清可改文件与依赖再派。`
      )
    }
    return null
  } catch (error) {
    log(`gate=budget decision=allow reason=over-slice -- budget gate: ${message(error)} -- passing the dispatch through`)
    return null
  }
}

/* --- 在飞 subagent 派活：worker 并发上限 + 滞留可见 ------------------------------------------------
 * 一条一片、同批同发这条纪律，模型可以无视；"同时在飞几片"则是可数的事实，所以有一份在飞账。
 *
 * 账的键是**子会话 ID**，不是父会话也不是工具调用：
 *
 *   childSessionID -> { childSessionID, parentSessionID, agent, slice, at, startedAt,
 *                       budgetMin, notifiedStale, notifiedIdle, callId, pending }
 *
 * 为什么换键：本宿主的 `subagent` 工具**立即返回句柄**、子会话在后台跑，`execute.after` 在工具
 * resolve 那一刻就触发（不是子会话结束）。原来 before 登记 / after 销账等于"登记完立刻删"，
 * 上限、超时提醒、判死释放全部空转。真正代表"一片还在跑"的信号是子会话本身：
 *
 *   1. 登记：execute.before 过门时先用 `event.id`（`call_...`）占位记一条 pending；
 *      execute.after 里从 `result.metadata.sessionID`（或输出文本里的 `sessionID: ses_...`）
 *      取到子会话 ID，把 pending 换成正式记录。after 拿不到 ID 就留 pending，靠判死兜底。
 *      占位必须留在 before：上限检查就在 before，推迟到 after 会让本片在上限里隐形。
 *   2. 释放：`experimental.idle` 在子会话 turn 边界触发，`background` 非空表示该会话还有后台活；
 *      命中记录且 background 不含该会话时才删（名额归还）。ROUTER_KIT_T_IDLE_RELEASE=0 可关。
 *   2b. 兜底通知：同一个 idle 边沿先给**父会话**注入一条"这一片已结束"，因为宿主的
 *      `<background-result>` 可能丢、也可能变成一条 `cancelled`（实测都出现过），父会话就永远
 *      等在那里。每条记录只注入一次（notifiedIdle），失败不重试、不影响上面的释放。
 *      ROUTER_KIT_T_IDLE_NOTIFY=0 可关；与 IDLE_RELEASE 互相独立。
 *   3. 兜底：idle 是 experimental 前缀，可能随时消失，所以 60s 巡检 + 判死是主力兜底：超过
 *      inflightDeadMs 的记录视为已死（min(预算 + 5, upstream)，没预算 = upstream，upstream 不设限
 *      且没预算时 25 分钟）；单条超过 ROUTER_KIT_T_STALE_MS（默认 15 分钟）只 warnOnce 一行，
 *      绝不打断任何调用。
 *
 * 上限按 parentSessionID 统计未释放记录（pending 也算）。
 * 整块 fail-open：任何异常都只记日志，调用照常放行——误拦会让 router 一片都派不出去。
 * ------------------------------------------------------------------------------------------- */
/* worker 并发上限的常量（MAX_PARALLEL_DEFAULT / _MAX / _UNLIMITED）定义在配置区段，normalizeConfig 与
 * maxParallel() 共用；这里只留说明。 */
// 无预算且 upstream 不设限时的兜底：25 分钟（判死必须有限，否则幽灵记录永远占名额）。
const INFLIGHT_DEAD_MS = 25 * 60 * 1000
const INFLIGHT_SWEEP_MS = 60 * 1000
const INFLIGHT_STALE_DEFAULT_MS = 15 * 60 * 1000
/**
 * 占位记录"零候选"的回收宽限：`execute.after` 回来时一个候选子会话都没找到（派活被拒 / 子会话
 * 根本没建起来），这条占位再等下去也没有意义，2 分钟后回收；比原来的判死线（25 分钟）快得多。
 * 只对凭空占座的记录生效——找到 1 个就变正式记录，找到 >1 个是判不了，仍等原判死线。
 */
const PENDING_EMPTY_GRACE_MS = 2 * 60 * 1000
const inflight = new Map()
/**
 * 派工代次表（进程内，与 inflight 同寿命）：`<parentSessionID>|<taskKey>` -> {attempt, childSessionID}。
 * 只有 `trackInflight` 写它。不用它存状态——状态永远从 inflight 记录派生，这张表只管"第几次"。
 */
const taskAttempts = new Map()
let inflightTimer = null
/** 巡检要能主动提醒 router：setup 时把 ctx 记下来，惰性取 `session.synthetic`。 */
let sessionCtx = null
let staleNotifier = null

/** 默认的注入通道与 notifyRestart 同一个：`ctx.session.synthetic`，失败一律吞掉。 */
async function sendStaleNotice(sessionID, text, owner = sessionCtx, { resume = false, notices = [text] } = {}) {
  for (const notice of notices) statusByContext.get(owner)?.notice(sessionID, notice)
  const send = typeof staleNotifier === "function" ? staleNotifier : null
  if (send) {
    await send(sessionID, text)
    return
  }
  await owner?.session?.synthetic?.({ sessionID, text, ...(resume ? { resume: true } : {}) })
}

/**
 * 判死阈值：`min(预算 + 5, upstream)` 分钟；没声明预算 = upstream；upstream = 0（不设上限）且没声明
 * 预算 = 25 分钟兜底。判死必须**不晚于** upstream：晚于它只会让已经断掉的记录继续占着并发名额
 * （0 + 5 那种情况更要把活着的会话误剪掉）。只是算数，永不抛；非数字一律当"没声明"。
 */
function inflightDeadMs(record, upstreamMin = upstreamMinutes()) {
  const rawUpstream = Number(upstreamMin)
  const upstream =
    Number.isFinite(rawUpstream) && rawUpstream >= 0 ? rawUpstream : UPSTREAM_MINUTES_DEFAULT
  const budgetMin = Number(record?.budgetMin)
  const hasBudget = Number.isFinite(budgetMin) && budgetMin > 0
  if (upstream === UPSTREAM_MINUTES_UNLIMITED) {
    return hasBudget ? (budgetMin + 5) * 60 * 1000 : INFLIGHT_DEAD_MS
  }
  return Math.min(hasBudget ? budgetMin + 5 : upstream, upstream) * 60 * 1000
}

/**
 * 提醒阈值：`min(预算 × 1.25, 判死 − 1)` 分钟——先算判死，再用它封顶提醒，于是 `提醒 < 判死` 恒成立。
 * 1.25 倍是"这一片该跑完"的自然时刻；判死 − 1 是硬上界：预算大且 upstream 小的时候 1.25 倍会越过判死，
 * 提醒就永远等不到（人还没读到进度文件，记录已经被判死剪掉）。没声明预算的条目不提醒。
 * 提醒还必须晚于预算（否则等于没提醒），算出来 ≤ 预算 就取 预算 + 1。
 * 预算 12 / upstream 20 -> 15（未被封顶改变）；预算 30 / upstream 60 -> 34（判死 35 封顶）。
 */
function inflightStaleNotifyMs(record, upstreamMin = upstreamMinutes()) {
  const budgetMin = Number(record?.budgetMin)
  if (!Number.isFinite(budgetMin) || budgetMin <= 0) return null
  const deadMin = inflightDeadMs(record, upstreamMin) / 60000
  const capped = Math.min(budgetMin * 1.25, deadMin - 1)
  return Math.max(capped, budgetMin + 1) * 60 * 1000
}

/** Cap on concurrent dispatches: 0 means "no cap" (in-flight is still counted).
 *  三级读取：设置里的 maxParallel（normalizeConfig 已归一化，来自 storage）> ROUTER_KIT_T_MAX_PARALLEL
 *  > 默认 4。配置缺键时归一化结果是 null，才轮到 env；env 非法（非数字 / 负数）与配置同口径回落 4，
 *  env >99 与配置同口径钳到 99（两边入口同一个上界，不会从 env 绕过）。
 *  配置走 loadConfig()（进程内已载入的那份），热路径上不读盘；任何异常都当"没配置"放行到 env。
 */
function maxParallel() {
  let configured = null
  try {
    configured = loadConfig()?.maxParallel
  } catch {
    configured = null
  }
  if (typeof configured === "number" && Number.isFinite(configured)) return configured
  const raw = String(process.env.ROUTER_KIT_T_MAX_PARALLEL ?? "").trim()
  if (raw === "") return MAX_PARALLEL_DEFAULT
  const value = Number(raw)
  if (!Number.isFinite(value) || value < 0) return MAX_PARALLEL_DEFAULT
  const parallel = Math.floor(value)
  return parallel > MAX_PARALLEL_MAX ? MAX_PARALLEL_MAX : parallel
}

/** Age at which an unreleased dispatch earns its one warning. */
function staleMs() {
  const value = Number(String(process.env.ROUTER_KIT_T_STALE_MS ?? "").trim())
  return Number.isFinite(value) && value > 0 ? value : INFLIGHT_STALE_DEFAULT_MS
}

/**
 * Identity of one dispatch: the host's own tool-call id (`event.id`, `call_...`) when present, else
 * any of the older spellings, else a fingerprint of the input (`agent` + first line). The
 * fingerprint is only a fallback -- two identical prompts dispatched in the same message then share
 * an id, and completing one completes one of them, which is all this needs to keep counting right.
 */
function dispatchIdentity(event) {
  for (const candidate of [event?.callID, event?.callId, event?.args?.callID, event?.input?.callID, event?.id]) {
    const id = typeof candidate === "string" ? candidate.trim() : ""
    if (id) return `id:${id}`
  }
  // 宿主的 after 形状可能是 { args } 而不是 { input }：两边都认，指纹才对得上。
  const input = event?.input ?? event?.args ?? {}
  const firstLine = firstLineOf(input.prompt) || firstLineOf(input.task) || firstLineOf(input.description)
  return `fp:${String(input.agent ?? "")}|${firstLine}`
}

/**
 * 子会话 ID：`subagent` 工具 resolve 时宿主在 `result.metadata.sessionID` 里给的，或者输出文本
 * 里写着的 `sessionID: ses_...`。拿不到就返回 ""（调用方保留 pending，交给判死兜底）。
 * 纯提取，永不抛。
 */
function childSessionIdOf(event) {
  try {
    const results = [event?.result, event?.output]
    for (const result of results) {
      const meta = result && typeof result === "object" ? result.metadata ?? result.meta : null
      for (const candidate of [meta?.sessionID, meta?.sessionId, meta?.childSessionID]) {
        const id = typeof candidate === "string" ? candidate.trim() : ""
        if (id) return id
      }
    }
    for (const candidate of [event?.metadata?.sessionID, event?.result?.sessionID, event?.childSessionID, event?.sessionId]) {
      const id = typeof candidate === "string" ? candidate.trim() : ""
      if (id) return id
    }
    const texts = [event?.output, event?.result?.output, event?.result, event?.content]
      .filter((text) => typeof text === "string")
      .join("\n")
    // 输出里通常是 `sessionID: ses_abc` / `"sessionID":"ses_abc"`，也可能带引号或等号。
    const match = /(?:sessionID|sessionId|childSessionID)\s*["']?\s*[:=]\s*["']?([A-Za-z0-9_-]{4,})/.exec(texts)
    if (match) return String(match[1]).trim()
  } catch {
    // 结构不认识就当拿不到：宁可留 pending 走判死，也不许抛。
  }
  return ""
}

/* --- 单调时钟（判死口径） ---------------------------------------------------------------------
 * 在飞记录原来把 `Date.now()` 存进 at/startedAt，判死也拿 `Date.now()` 相减：宿主进程里任何一次
 * 墙钟回拨（对 NTP、手工改时间、虚拟机恢复快照）都会让 age 变小甚至为负 —— 记录集体变"刚派出"，
 * 判死与 stale 提醒同时静默失效；墙钟前跳则把活着的片一次全判死。所以：
 *   - at / startedAt 继续存墙钟，只用于日志、展示、以及与宿主 session.created（也是墙钟）比时间窗；
 *   - atMono / startedMono 存单调毫秒，判死、巡检、ageMs、用时**只**用这一组相减；
 *   - 写入与比较必须同源：新增记录漏了 mono 字段就等于永不过期（宁可留着，也不误杀）。
 */
const monoNow = (() => {
  const hr = typeof process !== "undefined" && process.hrtime && typeof process.hrtime.bigint === "function" ? process.hrtime : null
  if (hr) {
    const origin = hr.bigint()
    return () => Number((hr.bigint() - origin) / 1000000n)
  }
  if (typeof performance !== "undefined" && typeof performance.now === "function") return () => performance.now()
  return () => Date.now()
})()

/**
 * 记录的单调年龄。两条路径同源：有 atMono/startedMono 就只跟 mono 相减（生产路径永远走这条）；
 * 老记录或测试手工构造的记录缺单调字段时，才退回墙钟差（否则这类记录会被算成 0 岁、永不过期）。
 */
function inflightAgeMs(record, mono = monoNow()) {
  const mark = Number(record?.atMono ?? NaN)
  if (Number.isFinite(mark)) return Math.max(0, mono - mark)
  const wall = Number(record?.at ?? NaN)
  return Number.isFinite(wall) ? Math.max(0, Date.now() - wall) : 0
}

function inflightBudgetAgeMs(record, mono = monoNow()) {
  const mark = Number(record?.startedMono ?? record?.atMono ?? NaN)
  if (Number.isFinite(mark)) return Math.max(0, mono - mark)
  const wall = Number(record?.startedAt ?? record?.at ?? NaN)
  return Number.isFinite(wall) ? Math.max(0, Date.now() - wall) : 0
}

/**
 * Drop records past their own dead line. Returns how many were dropped.
 *
 * 两类记录分开处理：
 *   - 占位（pending / 没有子会话 ID）：`execute.after` 一直没回来，这个占位再也不会被换成正式记录，
 *     它的"存活"没有第二方证词，只会一直占着并发名额。过了自己的判死线就直接删，并留一行日志。
 *     计时基准是 `startedAt`（登记时刻），与提醒的预算口径一致。
 *   - 正式记录（有 childSessionID）：维持原逻辑，只按 `at` 与判死线判，不看 pending 这条。
 */
function pruneInflight(mono = monoNow()) {
  let dropped = 0
  const recovery = recoveryEnabled()
  for (const [key, record] of inflight) {
    // Failed idle records remain queryable without occupying a slot; expire from release time.
    if (record?.released === true) {
      // #22：未证停记录不因 TTL 删除（留证据与冲突占用）；只有证停的已释放记录才过期。
      if (recovery && !recordStopConfirmed(record)) continue
      if (mono - Number(record.releasedMono) < INFLIGHT_DEAD_MS) continue
      inflight.delete(key)
      dropped += 1
      continue
    }
    // 已判 unknown 的记录：不占名额、不再提醒，只按"从判死时刻起"再留一个窗口。
    if (record?.unknown === true) {
      if (recovery) continue
      if (mono - Number(record.unknownMono ?? record.atMono ?? mono) < INFLIGHT_DEAD_MS) continue
      inflight.delete(key)
      dropped += 1
      continue
    }
    const deadMs = inflightDeadMs(record)
    const parent = String(record?.parentSessionID ?? "")
    const agent = String(record?.agent ?? "")
    const age = inflightAgeMs(record, mono)
    if (record?.pending === true || !String(record?.childSessionID ?? "")) {
      // 零候选占位（after 回来一个候选都没找到）：等 PENDING_EMPTY_GRACE_MS 就回收，不必熬到判死线。
      const emptySince = Number(record?.pendingEmptySince ?? 0)
      if (emptySince > 0 && Date.now() - emptySince > PENDING_EMPTY_GRACE_MS) {
        if (recovery) {
          // 零候选不得解锁执行权：保留记录并标 unknown 原因，不删、不 supersede。
          if (record.unknown !== true) {
            record.unknown = true
            record.unknownMono = mono
            record.unknownSince = Date.now()
            record.unknownReason = "no-candidate"
            log(`inflight prune: parent=${parent} agent=${agent} pending 零候选超宽限 -- 标 unknown(no-candidate)，保留冲突占用`)
          }
          continue
        }
        inflight.delete(key)
        statusByContext.get(record.owner)?.notice(parent,`${record.slice || agent}：未收到派发回执，名额已释放，请核对实际结果。`)
        dropped += 1
        log(`inflight prune: parent=${parent} agent=${agent} pending 零候选超 2 分钟回收（自 ${Math.round((Date.now() - emptySince) / 1000)}s 起）`)
        continue
      }
      const budgetAge = inflightBudgetAgeMs(record, mono)
      if (!(budgetAge >= deadMs)) continue
      if (recovery) {
        if (record.unknown !== true) {
          record.unknown = true
          record.unknownMono = mono
          record.unknownSince = Date.now()
          record.unknownReason = "pending-timeout"
          log(`inflight prune: parent=${parent} agent=${agent} pending 超判死线 -- 标 unknown(pending-timeout)，保留记录`)
        }
        continue
      }
      inflight.delete(key)
      statusByContext.get(record.owner)?.notice(parent,`${record.slice || agent}：未收到派发确认，请核对任务是否已启动。`)
      dropped += 1
      log(`inflight prune: parent=${parent} agent=${agent} pending 超判死线已回收（单调计时 ${Math.round(budgetAge / 1000)}s）`)
      continue
    }
    if (!(age >= deadMs)) continue
    // 已收到回执的正式记录：结局已知，过期就回收（保留旧行为）。
    if (record.completeState != null && record.completeState !== "") {
      if (recovery && !recordStopConfirmed(record)) {
        if (record.unknown !== true) {
          record.unknown = true
          record.unknownMono = mono
          record.unknownSince = Date.now()
          record.unknownReason = "unconfirmed-receipt-timeout"
          log(`inflight unknown: parent=${parent} agent=${agent} child=${record.childSessionID} 有回执但未证停，超时标 unknown -- 保留记录与冲突`)
        }
        continue
      }
      inflight.delete(key)
      if (record.notifiedComplete !== true) statusByContext.get(record.owner)?.notice(parent,`${record.slice || agent}：记录已回收，未确认停止。请核对已有产出。`)
      dropped += 1
      continue
    }
    // 正式记录过判死线但没有回执：不知道它是否还在跑。不再直接删，改标 unknown——
    // 不占并发名额（容量记账），但仍占文件冲突（不变量：容量释放 ≠ 停止证明 ≠ 可重派）。
    record.unknown = true
    if (record.unknownReason == null) record.unknownReason = "timeout"
    record.unknownMono = mono
    record.unknownSince = Date.now()
    statusByContext.get(record.owner)?.notice(parent,`${record.slice || agent}：已过判死线，未确认停止（unknown）。名额已释放，但同一份文件仍不许并行写，请核对实际产出。`)
    log(`inflight unknown: parent=${parent} agent=${agent} child=${record.childSessionID} 超判死线 ${Math.round(age / 1000)}s -- 标 unknown，不占名额、仍占冲突`)
  }
  return dropped
}

/** Live in-flight count for one parent session (dead records are swept first). Pending counts too. */
function inflightCount(sessionID) {
  pruneInflight()
  const parent = String(sessionID ?? "")
  let count = 0
  for (const record of inflight.values()) {
    if (record?.released === true || record?.unknown === true) continue
    if (String(record?.parentSessionID ?? "") === parent) count += 1
  }
  return count
}

/**
 * 在飞记录里连带存一份「本片可改文件」：撞文件门 A2（同 agent 在飞相交）就靠它判。定位不到 /
 * 解析不出 -> 三项都空，A2 视作判不了、放行。字段只在插件内部用，`router_inflight` 的输出
 * 是逐字段重建的，不受影响。
 */
function locateRowPaths(locate) {
  if (typeof locate !== "function") return { paths: [], id: "", name: "", ordinal: 0, index: 0 }
  try {
    const memo = locate()
    const row = memo?.located?.row
    if (!row) return { paths: [], id: "", name: "", ordinal: 0, index: 0 }
    const blocks = Array.isArray(memo?.plan?.blocks) ? memo.plan.blocks : []
    const ordinal = memo?.block ? blocks.indexOf(memo.block) + 1 : 0
    return {
      paths: cellPaths(row["可改文件"]),
      id: todoRowId(row),
      name: String(row["片"] ?? "").replace(/[`*~]/g, "").replace(/\s+/g, " ").trim().slice(0, 40),
      ordinal: ordinal > 0 ? ordinal : 0,
      intent: JSON.stringify(row),
      index: Number.isFinite(Number(memo?.located?.index)) ? Number(memo.located.index) : 0,
    }
  } catch {
    return { paths: [], id: "", name: "", ordinal: 0, index: 0 }
  }
}

/* --- 阶段 1：最小 Run/Task/Dispatch 模型（唯一状态来源）-----------------------------------------
 * 权威来源固定为两处，不新增第三处：
 *   · Task 意图 = 会话账本 `todo.md` 的表格行（唯一持久权威，Dispatch 绝不写回账本）；
 *   · Dispatch 运行观测 = 进程内 `inflight` 记录（唯一内存权威）。
 * 下面这组纯函数只做**投影**：把这两处读成一套带枚举的视图，供 `router_inflight` 与后续阶段复用。
 * 投影不写任何东西，所以不存在第二份状态、也没有双写竞争。
 * -------------------------------------------------------------------------------------------- */
const TASK_STATES = Object.freeze(["pending", "blocked", "running", "succeeded", "failed", "cancelled", "superseded"])
const DISPATCH_STATES = Object.freeze([
  "requested",
  "running",
  "receipt_received",
  "failed",
  "cancel_requested",
  "cancel_confirmed",
  "unknown",
])
/** 尚未确认停止、也不等于成功的派发：Task 因它保持 running。 */
const DISPATCH_ACTIVE_STATES = Object.freeze(["requested", "running", "receipt_received", "cancel_requested", "unknown"])

/**
 * Task 的稳定内部标识：`<blockOrdinal>:<sliceId>`；表格行没有片号时退回 `r<行序>`。
 * blockOrdinal 是块在账本文件里的 1 起序号（多表时靠它把 Dispatch 绑到正确的那张表）。
 */
function taskKeyOf(blockOrdinal, sliceId, rowIndex) {
  const ordinal = Number.isFinite(Number(blockOrdinal)) && Number(blockOrdinal) > 0 ? Number(blockOrdinal) : 0
  const id = String(sliceId ?? "").replace(/[^0-9A-Za-z._-]/g, "")
  const tail = id !== "" ? id : `r${Number.isFinite(Number(rowIndex)) ? Math.max(0, Number(rowIndex)) : 0}`
  return `${ordinal || 1}:${tail}`
}

/**
 * 一条 inflight 记录 -> 单一状态枚举。`released` 不是状态：它只表示并发名额已归还。
 * 优先级按"越靠前越不能被后面的证据覆盖"排：确认取消 > 未确认/未知 > 已发取消 > 回执 > 在飞。
 */
function dispatchState(record) {
  if (!record || typeof record !== "object") return "unknown"
  if (record.cancelConfirmed === true) return "cancel_confirmed"
  if (record.unknown === true || record.cancelNotConfirmed === true) return "unknown"
  if (record.cancelRequested === true) return "cancel_requested"
  const complete = record.completeState
  if (complete === "failed" || complete === "failed(invalid-receipt)") return "failed"
  // 宿主以 cancelled / aborted 终态结束这一轮：这是宿主侧回执，不是本插件的请求；归入 cancel_confirmed。
  if (complete === "cancelled") return "cancel_confirmed"
  if (typeof complete === "string" && complete !== "") return "receipt_received"
  if (record.pending === true) return "requested"
  if (String(record.childSessionID ?? "")) return "running"
  if (record.released === true) return "unknown"
  return "requested"
}

/**
 * 一个 Task 的状态：账本行是唯一意图来源，Dispatch 是唯一观测来源。
 * 行有完成标记 -> succeeded；否则只要还有未确认停止的派发就 running（含回执未验收、unknown）；
 * 最近的派发失败 -> failed；依赖没全部成功 -> blocked；其余 pending。
 * `options.blocked` 由调用方按依赖列算出（依赖语义仍归依赖门，不在这里重定义）。
 */
function deriveTaskState(row, options = {}) {
  const dispatches = Array.isArray(options?.dispatches) ? options.dispatches : []
  const header = options?.header ?? null
  if (!row || typeof row !== "object") return "pending"
  try {
    if (todoRowDone(row, header)) return "succeeded"
    const states = dispatches.map((item) => (typeof item === "string" ? item : dispatchState(item)))
    if (states.some((state) => DISPATCH_ACTIVE_STATES.includes(state))) return "running"
    if (states.includes("failed")) return "failed"
    if (options?.blocked === true) return "blocked"
    return "pending"
  } catch {
    return "pending"
  }
}

/**
 * 这一行声明的依赖里，还有哪些没标完成。只读账本行（完成语义仍由 `todoRowDone` 定义，依赖门不受
 * 影响）；依赖解析不出 / 找不到对应行时按未完成算——Task 视图保守串行，绝不因此放行。
 */
function unfinishedDeps(row, plan) {
  const deps = parseDeps(row?.["依赖"])
  if (!Array.isArray(deps) || deps.length === 0) return []
  const rows = Array.isArray(plan?.rows) ? plan.rows : []
  const missing = []
  for (const id of deps) {
    const matches = rows.filter((candidate) => todoRowId(candidate) === String(id))
    if (matches.length !== 1 || !todoRowDone(matches[0], plan?.header ?? null)) missing.push(String(id))
  }
  return missing
}

/**
 * 唯一视图：Run 由父会话承担（不建实体），Task 来自账本行，Dispatch 来自 inflight 记录。
 * 只读；读表失败也返回结构（tasks 为空 + run.state 说明），永不抛。
 */
function buildOrchestrationView(base, parentSessionID, owner) {
  const runId = String(parentSessionID ?? "")
  const tasks = []
  const dispatches = []
  let plan = { ok: false, reason: "no-base", blocks: [] }
  try {
    plan = readTodoPlan(base, runId)
  } catch {
    plan = { ok: false, reason: "error", blocks: [] }
  }
  const records = []
  if (inflight instanceof Map) {
    for (const [key, record] of inflight) {
      if (!record || String(record.parentSessionID ?? "") !== runId) continue
      if (owner && record.owner && record.owner !== owner) continue
      records.push({ key, record, state: dispatchState(record) })
    }
  }
  const byTaskKey = new Map()
  const mono = monoNow()
  for (const item of records) {
    const taskKey = String(item.record.taskKey ?? "")
    dispatches.push({
      key: item.key,
      taskKey,
      slice: String(item.record.slice ?? ""),
      sliceId: String(item.record.sliceId ?? ""),
      agent: String(item.record.agent ?? ""),
      childSessionID: String(item.record.childSessionID ?? ""),
      ...(Number.isInteger(item.record.attempt) && item.record.attempt > 0 ? { attempt: item.record.attempt } : {}),
      state: item.state,
      superseded: item.record.superseded === true,
      released: item.record.released === true,
      unknown: item.record.unknown === true,
      completeState: item.record.completeState ?? null,
      // 投影给 `router_inflight` 的展示字段（只基于同一份记录，不另存）。
      ageMs: inflightBudgetAgeMs(item.record, mono),
      pending: item.record.pending === true,
      lastReport: item.record.lastReport ?? null,
      lastActivity: item.record.lastActivity,
      lastTool: item.record.lastTool,
      budgetMin: item.record.budgetMin,
      canStop: !!owner && item.record.owner === owner && /^rt-/.test(item.record.agent) &&
        !!item.record.childSessionID && !item.record.pending && !item.record.superseded &&
        !item.record.released && item.record.completeState == null && item.record.lastReport !== "empty-reply" &&
        item.state !== "cancel_confirmed",
      rowPaths: Array.isArray(item.record.rowPaths) ? item.record.rowPaths.slice() : [],
    })
    if (taskKey === "") continue
    if (!byTaskKey.has(taskKey)) byTaskKey.set(taskKey, [])
    byTaskKey.get(taskKey).push(dispatches[dispatches.length - 1])
  }
  if (Array.isArray(plan.blocks)) {
    plan.blocks.forEach((block, blockIndex) => {
      block.rows.forEach((row, rowIndex) => {
        const taskKey = taskKeyOf(blockIndex + 1, todoRowId(row), rowIndex)
        const own = byTaskKey.get(taskKey) ?? []
        // 同一 Task 的多次尝试：被取代的旧代次不参与状态（迟到回执不许改写新尝试）。
        const latest = Math.max(0, ...own.filter(item => !item.superseded).map(item => item.attempt ?? 0))
        const current = own.filter((item) => !item.superseded && (item.attempt ?? 0) === latest)
        tasks.push({
          taskKey,
          blockOrdinal: blockIndex + 1,
          rowIndex,
          sliceId: todoRowId(row),
          name: String(row["片"] ?? "").replace(/[`*~]/g, "").replace(/\s+/g, " ").trim(),
          worker: String(row["worker"] ?? "").replace(/[`*~]/g, "").trim(),
          batch: String(row["批次"] ?? "").trim(),
          deps: parseDeps(row["依赖"]) ?? [],
          dispatches: current.map((item) => item.key),
          state: "pending",
        })
      })
    })
    for (const task of tasks) {
      const own = byTaskKey.get(task.taskKey) ?? []
      const current = own.filter((item) => task.dispatches.includes(item.key))
      const row = plan.blocks[task.blockOrdinal - 1]?.rows?.[task.rowIndex] ?? null
      const blockedBy = unfinishedDeps(row, plan)
      task.blockedBy = blockedBy
      task.state = deriveTaskState(row, { header: plan.header, dispatches: current.map(item => item.state), blocked: blockedBy.length > 0 })
    }
  }
  const taskStates = tasks.map((task) => task.state)
  let runState = "planning"
  if (taskStates.length > 0) {
    if (taskStates.every((state) => state === "succeeded")) runState = "completed"
    else if (taskStates.includes("failed")) runState = "partial"
    else if (taskStates.some((state) => state === "running")) runState = "running"
    else runState = "planning"
  }
  return {
    run: { runId, state: runState, planOk: plan.ok === true, planPath: String(plan.path ?? ""), planReason: plan.reason ?? null },
    tasks,
    dispatches,
  }
}

/** 一个 Task 的当前尝试号：`taskAttempts` 是进程内代次表（不落盘，与 inflight 同寿命）。 */
function nextTaskAttempt(parentSessionID, taskKey) {
  const key = `${parentSessionID}|${taskKey}`
  const previous = taskAttempts.get(key)
  const attempt = (Number(previous?.attempt) || 0) + 1
  taskAttempts.set(key, { attempt, childSessionID: "" })
  return attempt
}

/**
 * Placeholder for one dispatch that just passed the gate. The child session id is not known yet
 * (the tool returns immediately), so the record is keyed by the call id and marked pending;
 * `completeInflight` fills in the child session id when `execute.after` reports it. Keeping the
 * placeholder here is what makes the cap work at all -- a record added in `after` would be
 * invisible to the cap check that runs in `before`.
 */
function trackInflight(event, locate, ctx) {
  const parentSessionID = String(event?.sessionID ?? "")
  if (!parentSessionID) return false
  // #22 真派同步复核并登记：执行权门与 preflight 同判；被拒则不登记。
  if (recoveryEnabled()) {
    const rightsBlocked = silently(() => executionRightsVerdict(event, locate))
    if (rightsBlocked) {
      log(`inflight execution gate: ${rightsBlocked}`)
      return false
    }
    // #23-D：真派通过门链后落地修订（旧片在飞请求取消一次、未绑定旧片保留 unknown 占位）。
    enforceRevisionForParent(ctx, parentSessionID)
  }
  statusByContext.get(ctx)?.changed(parentSessionID)
  const prompt = dispatchPromptText(event)
  const budget = parseBudgetMinutes(prompt)
  // 本片在表里那一行的可改文件 / 片号，留给撞文件门 A2（同 agent 在飞相交）。
  const located = locateRowPaths(locate)
  // 片名优先用编排表里定位到的那一行「片」列（门链已经定位过，locate 是同一份结果）；
  // 表缺失 / worker 无行 / 整门关掉（没有 locator）时回落 prompt 首行，40 字截断防超长。
  const slice = (tableSliceName(locate) || firstLineOf(prompt) || String(event?.input?.agent ?? "")).slice(0, 40)
  const callId = dispatchIdentity(event)
  const now = Date.now()
  const mono = monoNow()
  // 本片在这次派活里的稳定身份：`<blockOrdinal>:<sliceId>`（定位不到行的记录 taskKey 为空）。
  const taskKey = located.ordinal > 0 && located.id !== "" ? taskKeyOf(located.ordinal, located.id, located.index) : ""
  const resumeSessionID = String(event?.input?.sessionID ?? event?.args?.sessionID ?? "").trim()
  if (resumeSessionID.startsWith("ses") && resumeSessionID !== parentSessionID) {
    const existing = inflight.get(resumeSessionID)
    if (existing && (existing.owner !== ctx || existing.parentSessionID !== parentSessionID ||
      (taskKey && existing.taskKey && existing.taskKey !== taskKey) || existing.superseded || existing.unknown)) return
    if (existing?.callId === callId && callId.startsWith("id:")) return
    if (recoveryEnabled()) {
      if (!existing || existing.pending === true) return false
      if (existing.cancelRequested === true || existing.cancelConfirmed === true) return false
      if (located.intent && existing.rowIntent && existing.rowIntent !== located.intent) return false
    }
    if (ctx) rememberDispatchBaseline(ctx, event, resumeSessionID)
    // 续派同一条子会话：同一个尝试，不涨代次（它本来就是那次派活的延续）。
    // 恢复模式下已证停后的同 child 是同 Task 的显式重试，新建 attempt（+1）。
    const attempt = recoveryEnabled() && existing && recordStopConfirmed(existing)
      ? nextTaskAttempt(parentSessionID, taskKey || existing.taskKey || `child:${resumeSessionID}`)
      : Number(existing?.attempt) > 0 ? Number(existing.attempt) : nextTaskAttempt(parentSessionID, taskKey || `child:${resumeSessionID}`)
    const noticeLineage = existing ? (existing.noticeLineage ??= Symbol()) : undefined
    const refreshed = {
      childSessionID: resumeSessionID, parentSessionID, owner:ctx,
      agent: String(event?.input?.agent ?? event?.args?.agent ?? ""),
      slice, at: now, startedAt: now, atMono: mono, startedMono: mono,
      id: callId, callId, budgetMin: budget.ok ? budget.minutes : null,
      progressPath: progressPathOf(prompt), notifiedStale: false, notifiedIdle: false, notifiedComplete: false, completeState: null, finalOutcome: null, pending: false,
      rowPaths: located.paths, sliceId: located.id, rowIntent: located.intent, progressFile: null, lastReport: null, released: false, releasedMono: null,
      taskKey: taskKey || String(existing?.taskKey ?? ""), attempt, unknown: false, superseded: false,
      cancelRequested: false, cancelConfirmed: false,
      stopConfirmed: false, stopEvidence: null, unknownReason: null, cancelResponse: null, backgroundBlocked: false,
      resumed: true, priorIdleAssistant: existing?.idleAssistant ?? existing?.priorIdleAssistant,
      idleMessageIDs: existing?.idleMessageIDs ? new Set(existing.idleMessageIDs) : undefined,
      roundMessageIDs: new Set(), noticeLineage,
    }
    // Object identity is the round token: context from the previous round cannot commit.
    inflight.set(resumeSessionID, refreshed)
    if (located.intent && refreshed.taskKey) {
      snapshotUpsert(ctx, parentSessionID, {
        taskKey: refreshed.taskKey,
        sliceId: located.id || String(existing?.sliceId ?? ""),
        agent: refreshed.agent,
        attempt,
        childSessionID: resumeSessionID,
        revisionDigest: snapshotRevisionDigest(located.intent),
        scopeDigest: snapshotScopeDigest(located.paths),
        binding: "resume",
      })
    }
    return true
  }
  // 新尝试：同一 Task 的旧代次标 superseded（迟到 / 重复回执不许改写新 attempt）。
  // #22：恢复模式下未证停的旧尝试不得被 superseded 覆盖或删除。
  const attempt = nextTaskAttempt(parentSessionID, taskKey || `call:${callId}`)
  if (taskKey !== "") {
    for (const record of inflight.values()) {
      if (!record || record.owner !== ctx || String(record.parentSessionID ?? "") !== parentSessionID) continue
      if (String(record.taskKey ?? "") !== taskKey) continue
      if (record.superseded === true) continue
      if (recoveryEnabled() && !recordStopConfirmed(record)) {
        log(`inflight attempt: parent=${parentSessionID} task=${taskKey} child=${record.childSessionID || record.id || "?"} -- unconfirmed attempt kept (not superseded)`)
        continue
      }
      record.superseded = true
      log(`inflight attempt: parent=${parentSessionID} task=${taskKey} child=${record.childSessionID || record.id || "?"} -- superseded by attempt ${attempt}`)
    }
  }
  // 同一条消息里指纹相同的两片会撞 id：撞了就加序号，各占一条记录。
  let key = `pending:${callId}`
  for (let n = 2; inflight.has(key); n += 1) key = `pending:${callId}#${n}`
  dispatchBaselines.delete(key)
  if (ctx) rememberDispatchBaseline(ctx, event, key)
  inflight.set(key, {
    owner:ctx,
    childSessionID: "",
    parentSessionID,
    agent: String(event?.input?.agent ?? event?.args?.agent ?? ""),
    slice,
    at: now,
    startedAt: now,
    // 判死/巡检/用时只认这一组（单调），at/startedAt 留墙钟给日志与时间窗比对。
    atMono: mono,
    startedMono: mono,
    id: callId,
    callId,
    budgetMin: budget.ok ? budget.minutes : null,
    // 进度文件路径（门 E 要求声明；这里能取到就记下来，60 秒巡检靠它判"这片是不是卡住了"）。
    progressPath: progressPathOf(prompt),
    notifiedStale: false,
    notifiedIdle: false,
    notifiedComplete: false,
    completeState: null,
    finalOutcome: null,
    pending: true,
    // 本片的可改文件与片号：撞文件门 A2 用（pending 也算"在飞"）。
    rowPaths: located.paths,
    sliceId: located.id,
    rowIntent: located.intent,
    // 阶段 1：唯一视图用的任务身份与代次；unknown 只由判死/取消未确认置位。
    taskKey,
    attempt,
    unknown: false,
    superseded: false,
    cancelRequested: false,
    cancelConfirmed: false,
    stopConfirmed: false, stopEvidence: null, unknownReason: null, cancelResponse: null, backgroundBlocked: false,
  })
  // 阶段 4：新尝试成功登记后 upsert 快照（pending；未绑定 child 为空）；只存关联与摘要。
  if (located.intent && taskKey && located.id) {
    snapshotUpsert(ctx, parentSessionID, {
      taskKey,
      sliceId: located.id,
      agent: String(event?.input?.agent ?? event?.args?.agent ?? ""),
      attempt,
      childSessionID: "",
      revisionDigest: snapshotRevisionDigest(located.intent),
      scopeDigest: snapshotScopeDigest(located.paths),
      binding: "pending",
    })
  }
  return true
}

/**
 * `execute.after` for one dispatch: find its placeholder and re-key it by the child session id.
 * Returns the record when it was completed, `null` when there was nothing to complete or no
 * session id came back (the placeholder then stays and ages out on its dead line).
 */
function bindInflightChild(key, record, child) {
  if (inflight.get(key) !== record || !record.pending || record.superseded || record.unknown || !child ||
    child === record.parentSessionID || inflight.has(child)) return null
  const baseline = dispatchBaselines.get(key)
  dispatchBaselines.delete(key)
  if (baseline) dispatchBaselines.set(child, baseline)
  inflight.delete(key)
  record.childSessionID = child
  record.pending = false
  inflight.set(child, record)
  return record
}

function completeInflight(event, ctx) {
  const parentSessionID = String(event?.sessionID ?? "")
  const identity = dispatchIdentity(event)
  const resumeSessionID = String(event?.args?.sessionID ?? event?.input?.sessionID ?? "").trim()
  const childSessionID = childSessionIdOf(event) ||
    (resumeSessionID.startsWith("ses") && resumeSessionID !== parentSessionID ? resumeSessionID : "")
  if (!parentSessionID || (childSessionID && inflight.has(childSessionID))) return null
  const scoped = [...inflight.entries()].filter(([, row]) => row.owner === ctx && row.parentSessionID === parentSessionID)
  const exact = scoped.filter(([, row]) => row.callId === identity)
  let match
  let strong = false
  if (exact.length === 1) {
    match = exact[0]
    // 阶段 4：明确调用身份匹配才允许升级为持久强绑定（direct）。
    // dispatchIdentity 在没有显式调用 ID 时会回退为 fp:<agent>|<firstLine> 指纹；before/after
    // 两边同指纹也会 exact 命中，但那是弱匹配，不得作为持久强证据。
    strong = identity.startsWith("id:") && String(match[1].callId ?? "").startsWith("id:")
  } else if (exact.length === 0) {
    const pending = scoped.filter(([, row]) => row.pending)
    // An after-only ID can match a unique fingerprint-only before, not a conflicting ID.
    const agent = event?.input?.agent ?? event?.args?.agent
    if (pending.length === 1 && (!agent || agent === pending[0][1].agent) &&
      !(identity.startsWith("id:") && pending[0][1].callId.startsWith("id:"))) match = pending[0]
  }
  if (!match) return null
  const [matchedKey, record] = match
  if (!record.pending || record.superseded || record.unknown) return null
  if (!childSessionID) {
    // 宿主没在 after 里给子会话 ID：按 agent + 时间窗去 session.list 找唯一的新子会话补上。
    // 异步做（after 是同步返回点），找不到就保留 pending，判死兜底；绝不并发放宽 MAX_PARALLEL。
    void Promise.resolve()
      .then(() => recoverInflightChild(matchedKey, record))
      .catch((error) => log(`inflight recover: ${message(error)} -- placeholder stays pending`))
    return null
  }
  const bound = bindInflightChild(matchedKey, record, childSessionID)
  // 阶段 4：仅强绑定路径（明确调用身份 + 宿主返回 child 唯一匹配）更新 childSessionID/binding=direct；
  // recoverInflightChild 的 agent+时间窗补绑不写快照、不升级为持久强证据。
  if (bound && strong && bound.taskKey && bound.sliceId && bound.rowIntent) {
    snapshotUpsert(ctx, parentSessionID, {
      taskKey: bound.taskKey,
      sliceId: bound.sliceId,
      agent: bound.agent,
      attempt: bound.attempt,
      childSessionID,
      revisionDigest: snapshotRevisionDigest(bound.rowIntent),
      scopeDigest: snapshotScopeDigest(bound.rowPaths),
      binding: "direct",
    })
  }
  return bound
}

/** 下界为派发时刻（不容许提前）；上界保留宿主墙钟最多 1 分钟的前跳容差。 */
const SESSION_MATCH_FUTURE_MS = 60 * 1000
/** session.list 的翻页上限：返回条数达到它就是"可能被截断"（零候选不能据此计时回收）。 */
const RECOVER_LIST_LIMIT = 100

/** The session's creation instant in ms, tolerating seconds and the older field spellings. */
function sessionCreatedAt(session) {
  const raw = session?.time?.created ?? session?.time?.createdAt ?? session?.createdAt ?? session?.created
  const value = Number(raw)
  if (!Number.isFinite(value) || value <= 0) return null
  return value < 1e12 ? value * 1000 : value
}

/**
 * `execute.after` did not carry a child session id. Ask the host for this parent's sessions and
 * adopt the single one that (a) is not already tracked, (b) has the same agent, and (c) was created
 * inside the dispatch's time window. Exactly one candidate is required -- two new `rt-deep` children
 * in the same window are indistinguishable, and guessing would key a record to the wrong session.
 * Anything else leaves the placeholder pending (dead-line backstop) and tells the user once per
 * parent+reason why. Never throws; the caller wraps it.
 */
async function recoverInflightChild(key, record) {
  const parentID = String(record?.parentSessionID ?? "")
  const session = record.owner?.session
  const list = session?.list
  const current = () => inflight.get(key) === record && record.pending && !record.superseded && !record.unknown
  if (!parentID || !current()) return ""
  const markLost = (reason) => {
    if (!recoveryEnabled() || !record || !record.pending) return
    record.unknown = true
    record.unknownReason = reason
    record.unknownMono ??= monoNow()
    record.unknownSince ??= Date.now()
    record.stopEvidence = { kind: "lost", reason, at: Date.now() }
  }
  if (typeof list !== "function") {
    markLost("no-list")
    warnOnce(
      `inflight-recover:${parentID}:no-list`,
      `inflight recover: parent=${parentID} session.list unavailable -- placeholder stays pending`,
    )
    return ""
  }
  let response
  try {
    const listed = Promise.resolve().then(() => list.call(session, { parentID, limit: RECOVER_LIST_LIMIT }))
    // #22 失联保护：查询限时，超时即判不可查询（标 unknown/query-timeout），不无限等。
    response = recoveryEnabled() ? await withTimeout(listed, recoveryTimeoutMs(), "session.list") : await listed
  } catch (error) {
    const timedOut = /timed out/.test(String(message(error)))
    markLost(timedOut ? "query-timeout" : "query-failed")
    warnOnce(
      `inflight-recover:${parentID}:list-error`,
      `inflight recover: parent=${parentID} session.list failed (${message(error)}) -- placeholder stays pending`,
    )
    return ""
  }
  if (!recoveryEnabled() && !current()) return ""
  if (recoveryEnabled() && !record) return ""
  const rows = sessionPageRows(response)
  if (!rows) {
    warnOnce(
      `inflight-recover:${parentID}:bad-page`,
      `inflight recover: parent=${parentID} session.list returned an invalid page -- placeholder stays pending`,
    )
    return ""
  }
  const agent = String(record?.agent ?? "")
  const since = Number(record.at)
  const until = Date.now() + SESSION_MATCH_FUTURE_MS
  const candidates = rows.filter((session) => {
    const id = typeof session?.id === "string" ? session.id : ""
    if (!id || id === parentID || inflight.has(id)) return false
    if (String(session?.parentID ?? "") !== parentID) return false
    if (agent && String(session?.agent ?? "") !== agent) return false
    const created = sessionCreatedAt(session)
    if (created !== null && (created < since || created > until)) return false
    return true
  })
  if (candidates.length !== 1) {
    // 零候选：这条占位大概率永远等不到子会话（派活被拒），记下时刻，pruneInflight 2 分钟后回收。
    // >1 是"判不了"（同时来了两个新子会话，分不清），不设时刻，仍等原判死线。
    //
    // 但 session.list 有 limit 截断：这一页已满（rows.length 达到 limit）时，零候选可能只是没翻到
    // 那个子会话，此时**不启动计时**，让占位熬到原判死线——回收要可观测，错了也不能错杀活着的片。
    // 另一种做法是"连续两次观察到 0 才计时"，但 recoverInflightChild 每次 after 只被调一次，
    // 没有第二个观察来源，所以这里取截断判据。
    //
    // 空列表同样不算"零候选"：rows.length === 0 时这页根本没看见任何子会话，既可能是延迟（刚建的
    // 子会话还没进 list），也可能是 list 本身异常。把它当"派活被拒"去计时，2 分钟就会把还活着的片
    // 回收掉。所以计时条件收紧成 0 < rows.length < limit：只有"看见了别的新会话、却没有我这个"才算数。
    const truncated = rows.length >= RECOVER_LIST_LIMIT
    const emptyPage = rows.length === 0
    if (candidates.length === 0 && !truncated && !emptyPage) record.pendingEmptySince ||= Date.now()
    warnOnce(
      `inflight-recover:${parentID}:${agent}:candidates=${candidates.length}`,
      `inflight recover: parent=${parentID} agent=${agent || "(空)"} candidates=${candidates.length} ` +
        `-- placeholder stays pending (needs exactly one new child in the time window)` +
        (truncated ? ` [page full at ${rows.length} rows -> no empty-timer]` : "") +
        (emptyPage ? ` [empty page -> no empty-timer]` : ""),
    )
    return ""
  }
  const created = sessionCreatedAt(candidates[0])
  if (rows.length >= RECOVER_LIST_LIMIT || created === null || [...inflight.values()].some((other) =>
    other !== record && other.pending && other.owner === record.owner && other.parentSessionID === parentID &&
    (!other.agent || other.agent === candidates[0].agent) && created >= other.at)) return ""
  if (!bindInflightChild(key, record, String(candidates[0].id))) return ""
  log(`inflight recover: parent=${parentID} child=${record.childSessionID} agent=${agent || "(空)"} matched by agent+time window`)
  return record.childSessionID
}

/** Whether `background` (any形状) still mentions this child session. */
/**
 * #22 失联恢复对账：查询恢复后（下次宿主可查时）若得到明确终态，把 query-timeout/query-failed 的
 * 未证停记录升级为证停并释放容量/冲突占用；否则保持 unknown 阻塞。
 */
function reconcileUnknownRecord(ctx, sessionID, session) {
  if (!recoveryEnabled()) return false
  const record = inflight.get(String(sessionID ?? ""))
  if (!record || record.pending === true || recordStopConfirmed(record)) return false
  if (!["query-timeout", "query-failed", "lost"].includes(record.unknownReason)) return false
  // #23-D：无修订标记的 rowIntent 变化只冻结核对，不猜修订。
  if (record.rowIntent) {
    try {
      const base = gateBase(ctx, { sessionID: record.parentSessionID })
      const plan = readTodoPlan(base, record.parentSessionID)
      if (plan.ok) {
        const row = plan.rows.find((candidate) => todoRowId(candidate) === String(record.sliceId ?? ""))
        if (row && JSON.stringify(row) !== record.rowIntent) {
          const marker = revisionMarkerOf(row)
          if (!marker.voided && !marker.replaces && !revisionRowVoided(plan, row)) {
            record.reconcileFrozen = true
            record.unknown = true
            record.unknownReason = record.unknownReason || "intent-changed"
            return false
          }
        }
      }
    } catch {}
  }
  const outcome = hostTerminalOutcome(session)
  if (!outcome) return false
  if (sessionBackgroundHasChild(session, String(sessionID ?? ""))) {
    // 终态但 background 仍含该 child：仍有后台工作，不算证停，保持 unknown 与阻塞。
    record.backgroundBlocked = true
    record.unknown = true
    record.unknownReason = record.unknownReason || "background-blocked"
    record.stopEvidence = { kind: "reconcile-background", outcome, at: Date.now() }
    log(`inflight reconcile blocked: child=${sessionID} outcome=${outcome} -- background still mentions child`)
    return false
  }
  record.stopConfirmed = true
  record.cancelConfirmed = ["cancelled", "canceled", "interrupted", "aborted"].includes(outcome) ? true : record.cancelConfirmed
  record.stopEvidence = { kind: "reconcile", outcome, at: Date.now() }
  record.unknown = false
  record.unknownReason = null
  record.released = true
  record.releasedMono = monoNow()
  dispatchBaselines.delete(String(sessionID))
  log(`inflight reconcile: child=${sessionID} outcome=${outcome} -- stop confirmed, execution right released`)
  return true
}

/** Whether `background` (any形状) still mentions this child session. */
function backgroundMentions(background, sessionID) {
  if (background === null || background === undefined || background === false) return false
  if (typeof background === "string") return background.includes(sessionID)
  if (typeof background === "number" || typeof background === "boolean") return false
  try {
    return JSON.stringify(background)?.includes(sessionID) === true
  } catch {
    // 循环结构等：说不清就当它还在跑（不释放），判死会兜底。
    return true
  }
}

/** 宿主会话对象的 background 是否仍含该 child（兼容 after.background / after.result.background 等形状）。 */
function sessionBackgroundHasChild(session, sessionID) {
  const child = String(sessionID ?? "")
  if (!child || !session || typeof session !== "object") return false
  return [
    session.background,
    session.result?.background,
    session.data?.background,
    session.data?.result?.background,
  ].some((background) => backgroundMentions(background, child))
}

/** ROUTER_KIT_T_IDLE_RELEASE=0 turns the experimental.idle release off (纯巡检模式). */
function idleReleaseEnabled() {
  return String(process.env.ROUTER_KIT_T_IDLE_RELEASE ?? "").trim() !== "0"
}

/**
 * Release one record because its child session went idle. Only records already keyed by a child
 * session id can match; a placeholder has no child id and is left to the dead line. Returns the
 * released record, or null when nothing matched / the session still has background work.
 */
function releaseInflightByChild(sessionID, background) {
  const childSessionID = String(sessionID ?? "").trim()
  if (!childSessionID) return null
  const record = inflight.get(childSessionID)
  if (!record || record.pending || record.released || record.unknown) return null
  if (backgroundMentions(background, childSessionID)) {
    if (recoveryEnabled()) record.backgroundBlocked = true
    return null
  }
  if (recoveryEnabled()) {
    // #22 容量与执行权分离：未经宿主明确终态证实，裸 idle / 空回执不得证停，也不得释放容量。
    if (!recordStopConfirmed(record)) {
      log(`inflight release deferred: child=${childSessionID} unconfirmed stop -- kept`)
      return null
    }
    dispatchBaselines.delete(childSessionID)
    record.released = true
    record.releasedMono = monoNow()
    return record
  }
  // 子会话这一轮结束：这次派活的基线也一起丢（它不会再改那些文件）。
  dispatchBaselines.delete(childSessionID)
  // Keep receipt evidence in the existing released window; a bare idle has none.
  if (record.superseded || record.completeState !== "unknown" || record.receipt) {
    record.released = true
    record.releasedMono = monoNow()
  } else {
    inflight.delete(childSessionID)
  }
  return record
}

/**
 * Release one record because its end has been confirmed (cancelled, or already finished when the
 * interrupt was attempted). Only records already keyed by a child session id can be released: a
 * pending placeholder has no child id, and guessing which placeholder it belongs to would free a slot
 * that is still occupied. Returns true when a record was dropped.
 */
function releaseInflightByConfirmedChild(sessionID) {
  const childSessionID = String(sessionID ?? "").trim()
  if (!childSessionID) return false
  // 取消 / 确认结束：基线随记录一起释放，别留到 TTL。
  dispatchBaselines.delete(childSessionID)
  const record = inflight.get(childSessionID)
  if (!record || record.pending === true || record.released === true) return false
  if (recoveryEnabled() && !recordStopConfirmed(record)) return false
  // 已判 unknown 的记录拿到宿主明确的停止证据：这是唯一能把 unknown 升级为"确认停止"的路径。
  // 留着当证据（不再占名额、也不再占文件冲突），不再直接删——删掉就等于把证据也丢了。
  if (record.unknown === true) {
    record.cancelConfirmed = true
    record.unknown = false
    record.released = true
    record.releasedMono = monoNow()
    return true
  }
  inflight.delete(childSessionID)
  return true
}

/** ROUTER_KIT_T_IDLE_NOTIFY=0 turns the parent notice off; independent of the release switch. */
function idleNotifyEnabled() {
  return String(process.env.ROUTER_KIT_T_IDLE_NOTIFY ?? "").trim() !== "0"
}

function completeNoticeEnabled() {
  return String(process.env.ROUTER_KIT_T_COMPLETE_NOTICE ?? "").trim() !== "0" && idleNotifyEnabled()
}

function completeNoticeText(record, state, outcome, mono = monoNow()) {
  const raw = String(process.env.ROUTER_KIT_T_COMPLETE_SUMMARY_CHARS ?? "240").trim()
  const parsed = Number(raw)
  const max = raw && Number.isInteger(parsed) && parsed > 0 ? parsed : 240
  const content = String(outcome?.content ?? "").replace(/\s+/g, " ").trim()
  const summary = state === "empty-reply" ? "（无 assistant 输出、无工具调用）" :
    content.length > max ? `${content.slice(0, max)}…（截断）` : content || "（未取得 assistant 输出）"
  const budget = record?.budgetMin == null || record.budgetMin === "" ? "未声明" : String(record.budgetMin)
  const path = record?.progressPath || record?.progressFile || `.router/sessions/${record?.parentSessionID || "(空)"}/progress/${record?.sliceId || record?.childSessionID || "(空)"}.prog.jsonl`
  return `[router-kit-t] ${state === "empty-reply" ? "片空回执" : state === "blocked" ? "片阻塞" : "片完成"}｜slice=${record?.slice || record?.agent || "(空)"}｜agent=${record?.agent || "(空)"}｜状态=${state}｜用时=${(inflightBudgetAgeMs(record, mono) / 60000).toFixed(1)}分钟（预算=${budget}）\n` +
    `摘要：${summary}\n` +
    (state === "empty-reply" ? `${EMPTY_REPLY_WARNING}\n` : "") +
    (state === "blocked" && outcome?.hasToolCall === false ? "当前上下文未见工具调用，请核对 BLOCKERS\n" : "") +
    `进度/回执：${path}；子会话：${record?.childSessionID || "(空)"}\n` +
    (record?.notifiedStale ? "此前已提示超时，现确认结束。\n" : "") +
    "请核对产出后决定下一步；本片已结束，勿重复派发。"
}

function canDeliverIdle(record) {
  const live = inflight.get(record.childSessionID)
  // 已提交的通知不会因同一尝试续派而从待发送批次里消失。
  const sameAttempt = !live || live === record || (record.noticeLineage && live.noticeLineage === record.noticeLineage)
  return sameAttempt && !record.superseded && !record.unknown && ![...inflight.values()].some((other) =>
    record.taskKey && other.owner === record.owner && other.parentSessionID === record.parentSessionID &&
    other.taskKey === record.taskKey && other.attempt > record.attempt)
}

function notifyCompleteToParent(record, outcome, mono = monoNow()) {
  // #23-D：作废旧片的迟到结果仅留旧记录：不通知父会话、不覆盖新目标。
  if (record?.revisionVoided === true) return null
  if (!completeNoticeEnabled() || record.notifiedComplete) return null
  const child = record.childSessionID
  record.notifiedComplete = true
  const parent = String(record.parentSessionID ?? "").trim()
  if (!parent) return null
  try {
    log(`inflight complete notify: child=${child} parent=${parent} slice=${record.slice} state=${record.completeState}`)
    const text = completeNoticeText(record, record.completeState, outcome, mono)
    queueParentNotice(record, text, "complete", true)
  } catch (error) { log(`inflight complete notify: ${message(error)} -- skipped`) }
  return record
}

/** The one line the parent gets when a child goes idle: elapsed in minutes, one decimal. */
function idleNotifyText(record, mono = monoNow()) {
  const label = String(record?.slice || record?.agent || "(空)")
  const elapsedMin = inflightBudgetAgeMs(record, mono) / 60000
  const rawBudget = record?.budgetMin
  const budget = rawBudget === null || rawBudget === undefined || rawBudget === "" ? "未声明" : String(rawBudget)
  return (
    `第 ${label} 片已结束（用时 ${elapsedMin.toFixed(1)} 分钟，预算 ${budget} 分钟）。` +
    `若你还没收到它的结果，说明回执可能丢失：请查 .router 与 worker 产出，判断是重派还是继续。`
  )
}

/** 在飞的 idle 通知（测试要能等它们落地，不靠计时器）。 */
const idleNotifyPending = new Set()
let parentNotices = new WeakMap()

// 一轮状态已提交后才入队。去重键只含身份与语义，不含用时或进度。
function queueParentNotice(record, text, kind, resume = false) {
  const owner = record.owner ?? sessionCtx
  if (!owner) return
  let parents = parentNotices.get(owner)
  if (!parents) parentNotices.set(owner, parents = new Map())
  const parent = String(record.parentSessionID ?? "")
  let batch = parents.get(parent)
  if (!batch) parents.set(parent, batch = { seen: new WeakMap(), rows: [], pending: null })
  let seen = batch.seen.get(record)
  if (!seen) batch.seen.set(record, seen = new Set())
  const key = `${kind}:${record.completeState ?? dispatchState(record)}`
  if (seen.has(key)) return
  seen.add(key)
  batch.rows.push({ record, text, kind, resume })
  if (batch.pending) return
  const pending = new Promise(resolve => setImmediate(resolve)).then(async () => {
    const rows = batch.rows.splice(0).filter(row => canDeliverIdle(row.record))
    batch.pending = null
    // 单条保留旧文案；合并时给同文的空跑告警补子会话，否则父会话分不清是哪几片。
    const notices = rows.map(row => row.kind === "empty-reply" && rows.length > 1
      ? `${row.text}；子会话：${row.record.childSessionID}` : row.text)
    if (rows.length) await sendStaleNotice(parent, notices.join("\n\n"), owner, {
      resume: rows.some(row => row.resume),
      notices,
    })
  }).catch(error => log(`inflight notify failed (${message(error)}) -- dropped`))
    .finally(() => idleNotifyPending.delete(pending))
  batch.pending = pending
  idleNotifyPending.add(pending)
}

function coalescedSessionEmitter(emit) {
  const queued = new Map()
  return data => {
    if (queued.has(data.sessionID)) return
    const pending = new Promise(resolve => setImmediate(resolve)).then(() => {
      queued.delete(data.sessionID)
      return emit(data)
    }).catch(() => {}).finally(() => idleNotifyPending.delete(pending))
    queued.set(data.sessionID, pending)
    idleNotifyPending.add(pending)
  }
}

/**
 * Tell the **parent** that one child slice ended. This is the fallback for the host's
 * `<background-result>` delivery, which was seen arriving as `state="cancelled"` with no content,
 * and once not arriving at all -- the router then waits on a slice that is already done.
 *
 * Fires at most once per record (`notifiedIdle`), only when that session really ended (background
 * does not mention it), and never rethrows: a missing `session.synthetic`, a closed parent or an
 * odd record is logged and dropped, so it can never cost the release that follows it.
 * Returns the record it notified, or null.
 */
function notifyIdleToParent(sessionID, background, mono = monoNow()) {
  if (!idleNotifyEnabled()) return null
  const childSessionID = String(sessionID ?? "").trim()
  if (!childSessionID) return null
  const record = inflight.get(childSessionID)
  if (!record || record.pending === true || record.released === true || record.lastReport === "empty-reply") return null
  if (backgroundMentions(background, childSessionID)) return null
  if (record.notifiedIdle === true) return null
  // 先置标记再发：注入失败也不重试，宁可少一条通知，不许每次 idle 都刷。
  record.notifiedIdle = true
  const parentSessionID = String(record?.parentSessionID ?? "").trim()
  if (!parentSessionID) {
    log(`inflight idle notify: child=${childSessionID} has no parentSessionID -- skipped`)
    return null
  }
  try {
    const text = idleNotifyText(record, mono)
    log(`inflight idle notify: child=${childSessionID} parent=${parentSessionID} agent=${record.agent}`)
    queueParentNotice(record, text, "idle")
  } catch (error) {
    log(`inflight idle notify: ${message(error)} -- skipped`)
  }
  return record
}

function emptyRunThreshold() {
  const raw = String(process.env.ROUTER_KIT_T_EMPTY_RUN_TOKENS ?? "50").trim()
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? value : 50
}

function idleAssistantShape(payload) {
  const messages = Array.isArray(payload?.messages) ? payload.messages : null
  if (!messages) return null
  const assistant = [...messages].reverse().find((item) => String(item?.info?.role ?? item?.role ?? item?.type ?? "").toLowerCase() === "assistant")
  if (!assistant) return null
  const info = assistant.info && typeof assistant.info === "object" ? assistant.info : assistant
  const tokens = info.tokens_out ?? info.tokensOut ?? info.tokens?.output
  const tokensOut = tokens == null || tokens === "" ? (payload?.contextMessages ? 0 : null) : Number(tokens)
  const parts = Array.isArray(assistant.parts) ? assistant.parts : Array.isArray(assistant.content) ? assistant.content : null
  const directContent = typeof assistant.content === "string" ? assistant.content :
    typeof info.content === "string" ? info.content : null
  const partsContent = parts ? parts.map((part) => typeof part === "string" ? part : part?.type === "text" && typeof part?.text === "string" ? part.text : "").join("") : null
  const content = directContent === null && partsContent === null ? null : `${directContent ?? ""}${partsContent ?? ""}`
  if ((tokensOut !== null && !Number.isFinite(tokensOut)) || content === null) return null
  const hasToolCall = messages.some((item) => [...(Array.isArray(item?.parts) ? item.parts : []), ...(Array.isArray(item?.content) ? item.content : [])].some((part) => {
    const type = String(part?.type ?? "").toLowerCase()
    return type === "tool" || type === "tool-call" || type === "tool_call" || type === "toolcall"
  }))
  return { tokensOut, content, hasToolCall, messageID: info.id ?? assistant.id, createdAt: sessionCreatedAt(info) }
}

function idleAssistantEvidence(shape) {
  if (!shape) return null
  return { messageID: String(shape.messageID ?? ""), contentKey: createHash("sha256").update(shape.content.trim()).digest("hex") }
}

function resumedIdleIsCurrent(record, payload, shape, evidence, roundCandidates) {
  // 旧宿主只有 bare idle 时保留原来的释放兜底；它不能凭空生成回执或勾账。
  if (!shape && !payload?.messages?.length && !payload?.status && !payload?.result && !payload?.error && payload?.success == null) return true
  if (evidence?.messageID && record.idleMessageIDs?.has(evidence.messageID)) return false
  // 属于新轮的宿主时间必须严格晚于续派时刻：同毫秒 T 的旧消息不算本轮。
  if (shape?.createdAt != null) return shape.createdAt > record.at
  // 没有宿主时间戳时，只凭「新 messageID」或「内容与上一轮不同」不能证明属于本轮；
  // 仅放行本轮已用时间戳证据观察过的消息 ID（已落账的 roundMessageIDs 或本 payload 中
  // 带严格更晚时间戳的候选），其余保守拒绝提交（交给判死/人工）。
  const id = evidence?.messageID
  return Boolean(id && (record.roundMessageIDs?.has(id) || roundCandidates?.has(id)))
}

function classifyReceipt(payload, shape) {
  const hostState = String(payload?.status ?? payload?.result?.status ?? "").trim().toLowerCase()
  if (["cancelled", "canceled", "interrupted", "aborted"].includes(hostState)) return "cancelled"
  if (payload?.error || payload?.result?.error || ["failed", "error"].includes(hostState)) return "failed"
  const text = shape?.content
  if (typeof text !== "string" || !text.trim()) return "unknown"
  const match = /^STATUS:[ \t]*(progress|waiting|ready|blocked|failed|dropped)[ \t]*\r?$/i.exec(text.split("\n", 1)[0])
  return match ? match[1].toLowerCase() : "failed(invalid-receipt)"
}

const EMPTY_REPLY_WARNING = "该片空回复（empty-reply）：无 assistant 输出也无工具调用，疑似模型或宿主不可用，请检查该 worker 的模型链"

function receiptFields(content) {
  const fields = { files: "unknown", evidence: "unknown", blockers: "unknown", remaining: "unknown" }
  const sections = new Map()
  let section = ""
  for (const line of String(content ?? "").split(/\r?\n/).slice(1)) {
    const heading = /^([A-Z][A-Z _-]*):[ \t]*(.*)$/.exec(line)
    if (heading) {
      const name = heading[1].trim().toLowerCase().replace(/[ _-]+/g, "-")
      section = ["unfinished", "unfinished-items", "remaining"].includes(name) ? "remaining" : name
      if (Object.hasOwn(fields, section)) sections.set(section, [...(sections.get(section) ?? []), heading[2]])
    } else if (Object.hasOwn(fields, section)) sections.get(section).push(line)
  }
  for (const [key, lines] of sections) fields[key] = lines.join("\n").trim() || "unknown"
  return fields
}

function warnEmptyChildRun(ctx, sessionID, payload, shape, record) {
  const threshold = emptyRunThreshold()
  if (threshold === 0) return false
  if (!shape) {
    log(`empty-run check: idle payload for child=${sessionID} lacks assistant tokens/content -- skipped`)
    return false
  }
  if (shape.tokensOut !== 0 || shape.content.trim() !== "" || shape.hasToolCall) return false
  if (record) record.lastReport = "empty-reply"
  const parentID = String(record?.parentSessionID ?? payload?.parentID ?? payload?.parentSessionID ?? sessionParentCache.get(sessionID) ?? "").trim()
  const firstWarning = warnOnce(`empty-run:${sessionID}:${record?.id ?? ""}`, EMPTY_REPLY_WARNING)
  if (!record && !firstWarning) return true
  markEmptyReply(parentID, record?.sliceId, record?.agent)
  {
    const sliceID = String(record?.sliceId || payload?.sliceId || payload?.sliceID || sessionID).replace(/[^A-Za-z0-9._-]/g, "_")
    const safeParentID = parentID.replace(/[^A-Za-z0-9._-]/g, "_")
    const base = gateBase(ctx, { sessionID: parentID }) || dirField(sessionDirCache.get(sessionID))
    const file = record?.progressFile || (base && safeParentID && sliceID
      ? join(base, ".router", "sessions", safeParentID, "progress", `${sliceID}.prog.jsonl`)
      : "")
    if (file) {
      try {
        mkdirSync(dirname(file), { recursive: true })
        appendFileSync(file, `${JSON.stringify({ ts: new Date().toISOString(), event: "empty-reply" })}\n`, "utf8")
        if (record) record.progressFile = file
      } catch (error) {
        log(`empty-run progress append failed for session=${sessionID} (${message(error)})`)
      }
    } else {
      log(`empty-run progress skipped for session=${sessionID}: no progress path or project base`)
    }
  }
  if (!parentID) {
    log(`empty-run check: child=${sessionID} has no parent session -- skipped`)
    return true
  }
  if (firstWarning && idleNotifyEnabled() && (!record || !completeNoticeEnabled())) {
    const noticeRecord = record ?? { owner: ctx, parentSessionID: parentID, childSessionID: sessionID }
    queueParentNotice(noticeRecord, EMPTY_REPLY_WARNING, "empty-reply")
  }
  return true
}


/** Read-only checkpoint summary: last 20 rows and unique mutation paths. */
export function sliceProgressSummary(base, sessionID, sliceId) {
  try {
    const file = join(String(base ?? ""), ".router", "sessions", String(sessionID ?? "").replace(/[^A-Za-z0-9._-]/g, "_"), "progress", `${String(sliceId ?? "").replace(/[^A-Za-z0-9._-]/g, "_")}.prog.jsonl`)
    return sliceProgressSummaryFromFile(file)
  } catch {
    return { rows: [], paths: [], last: null }
  }
}

/** Warn when the latest plugin-owned activity row is older than ROUTER_KIT_T_STALE_MS. */
function warnStalledProgress(record, now = Date.now()) {
  if (record?.notifiedComplete === true) return
  const parentID = String(record?.parentSessionID ?? "")
  const base = dirField(sessionDirCache.get(parentID))
  const sliceId = String(record?.sliceId ?? "")
  if ((!base || !sliceId) && !record?.progressFile) return
  const summary = record?.progressFile
    ? sliceProgressSummaryFromFile(record.progressFile)
    : sliceProgressSummary(base, parentID, sliceId)
  const ts = Date.parse(summary.last?.ts ?? "")
  if (!Number.isFinite(ts)) return
  const age = Number(now) - ts
  if (age <= staleMs()) return
  const minutes = Math.max(1, Math.floor(age / 60000))
  warnOnce(`inflight-progress-stall:${parentID}:${sliceId}`, `本片 ${minutes} 分钟无工具活动`)
}

function sliceProgressSummaryFromFile(file) {
  try {
    const lines = readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean)
    const parsed = []
    for (const line of lines) {
      try { parsed.push(JSON.parse(line)) } catch { /* Ignore a torn or malformed row. */ }
    }
    const rows = parsed.slice(-20)
    const paths = [...new Set(parsed.map((row) => row?.path).filter((path) => typeof path === "string" && path !== ""))]
    return { rows, paths, last: rows.at(-1) ?? null }
  } catch { return { rows: [], paths: [], last: null } }
}

/** One warning per stale record. Never interrupts, never cancels. */
function sweepInflight(now = Date.now()) {
  // now 是墙钟：JSONL 时间戳与巡检按墙钟比对；在飞记录年龄另算单调差。
  const mono = monoNow()
  pruneInflight(mono)
  // #23-B：60 秒巡检重查（补对账 / 查询恢复后再次对账）。
  retryRestartReconciles()
  try {
    sweepRepairCounts(now)
  } catch (error) {
    log(`repair sweep: ${message(error)}`)
  }
  const limit = staleMs()
  const notifyOn = String(process.env.ROUTER_KIT_T_STALE_NOTIFY ?? "").trim() !== "0"
  for (const [key, record] of inflight) {
    if (record?.released === true || record?.notifiedComplete === true || record?.unknown === true) continue
    // 提醒注入永远是发给**父会话**（router）：子会话自己不会去读进度文件续派。
    const sessionID = String(record?.parentSessionID ?? key)
    const age = inflightAgeMs(record, mono)
    warnStalledProgress(record, now)
    if (age >= limit) {
      warnOnce(
        `inflight-stale:${key}:${record.id}:${record.at}`,
        `agent=${record.agent || "(空)"} 已运行 ${Math.floor(age / 60000)} 分钟未回收（session=${sessionID}），只提示不打断。`,
      )
    }
    if (!notifyOn) continue
    try {
      if (record.notifiedStale === true) continue
      const notifyAt = inflightStaleNotifyMs(record)
      if (notifyAt === null) continue
      const budgetAge = inflightBudgetAgeMs(record, mono)
      if (budgetAge <= notifyAt) continue
      // 先置标记再发：注入失败也不重试，宁可少一条提醒，不许每 60 秒刷一次屏。
      record.notifiedStale = true
      const minutes = Math.floor(budgetAge / 60000)
      const text =
        `第 ${record.slice || record.agent || "(空)"} 片已运行 ${minutes} 分钟，` +
        `声明预算 ${record.budgetMin} 分钟，尚未确认停止。` +
        `先去读进度文件（progress）确认断点，确认停止后再按断点续派剩余部分，不要重跑已完成步骤。`
      log(`inflight stale notify: session=${sessionID} slice=${record.slice || "(空)"} age=${minutes}min budget=${record.budgetMin}min`)
      void Promise.resolve()
        .then(() => sendStaleNotice(sessionID, text, record.owner))
        .catch((error) => log(`inflight stale notify failed (${message(error)})`))
    } catch (error) {
      // 注入永远不许影响巡检本身。
      log(`inflight stale notify: ${message(error)} -- skipped`)
    }
  }
}

/** Rejection text when this session already runs the maximum dispatches, or null. */
function parallelVerdict(event) {
  const limit = maxParallel()
  if (limit === 0) return null
  const running = inflightCount(event?.sessionID)
  if (running < limit) return null
  log(`gate=parallel decision=reject reason=cap-reached -- session=${String(event?.sessionID ?? "")} in flight=${running} limit=${limit}`)
  return `同时在飞的 worker ${running} 个已达上限 ${limit}，先收一片或调 ROUTER_KIT_T_MAX_PARALLEL，也可在设置页「并行判定数」里改上限。`
}

/**
 * The 60 s sweep. Unref'd so it never holds the process open, and the returned function stops it --
 * `setup` hands that back as its cleanup.
 */
function startInflightWatch() {
  if (inflightTimer) return () => {}
  try {
    inflightTimer = setInterval(() => {
      try {
        sweepInflight()
      } catch (error) {
        log(`inflight watch: ${message(error)}`)
      }
    }, INFLIGHT_SWEEP_MS)
    if (typeof inflightTimer.unref === "function") inflightTimer.unref()
  } catch (error) {
    inflightTimer = null
    log(`inflight watch: not started (${message(error)})`)
    return () => {}
  }
  return () => {
    if (inflightTimer) clearInterval(inflightTimer)
    inflightTimer = null
  }
}

/* --- router_cancel / router_inflight -----------------------------------------------------------
 * 移植自 v1 `router-kit.js` 的 `cancelRouterSessions`，边界照旧：只打断**调用会话的直属子会话**，
 * 且 agent 必须匹配 `^rt-`。host 的 `session.list` / `session.get` 结果都要复核，`interrupt` 只有
 * 明确回 `interrupted === true` 才算撤掉；抛错按"可能还在跑"计 running，不谎报 cancelled。
 *
 * 这个工具不受 MAX_PARALLEL 限制（名额满了照样能撤）。它**只在端点被确认后释放槽**：interrupt 回
 * `interrupted === true`（刚被撤）或回 `interrupted === false`（早已结束）时，把以该子会话 ID 为键的
 * 记录删掉，槽立刻归还；**pending 占位没有子会话 ID，不猜不删**，留给 after 补全或判死。
 * 抛错 / 未确认一律保留记录。`router_inflight` 是只读诊断：把本会话的在飞记录摊开。
 * ------------------------------------------------------------------------------------------- */
const CANCEL_REPORT_LIMIT = 400

/** Normalise a `session.list` page: `{ data: [] }`, `{ data: { data: [] } }` or a bare array. */
function sessionPageRows(page) {
  if (Array.isArray(page?.data)) return page.data
  if (Array.isArray(page?.data?.data)) return page.data.data
  if (Array.isArray(page)) return page
  return null
}

function cancelErrorMessage(error) {
  const candidates = [error?.data?.error?.message, error?.error?.message, error?.message,
    typeof error === "string" ? error : undefined, error?.name]
  const message = candidates.find((value) => typeof value === "string" && value.trim())
  if (message) return message
  try {
    const serialized = JSON.stringify(error)
    if (serialized && serialized !== "{}") return serialized
  } catch {}
  return "unknown error"
}

/** Stop only a direct rt-* child session of the session invoking this tool. */
async function routerCancelSessions(input, context, ctx) {
  const cancelled = []
  const refused = []
  const refusalReasons = []
  let alreadyFinished = 0
  let running = 0
  const safeLog = (text) => {
    try {
      log(text)
    } catch {}
  }
  const refuse = (sessionID, reason) => {
    if (typeof sessionID === "string" && sessionID && !refused.includes(sessionID)) refused.push(sessionID)
    if (refusalReasons.length === 0 && typeof reason === "string" && reason.trim()) refusalReasons.push(reason)
  }
  const unwrap = (value) => (value && typeof value === "object" && "data" in value ? value.data : value)
  const explain = (reason) => String(reason ?? "").replace(/^refused:\s*/i, "").slice(0, 90)
  const summarize = () => {
    const base = () => ({
      cancelled: cancelled.slice(),
      running,
      alreadyFinished,
      refused: refused.slice(0, 3),
      refusedReason: refusalReasons.length ? explain(refusalReasons[0]) : null,
    })
    let text = JSON.stringify(base())
    if (text.length <= CANCEL_REPORT_LIMIT) return text
    const kept = cancelled.slice(0, 10)
    if (cancelled.length > kept.length) kept.push(`…+${cancelled.length - kept.length}`)
    const truncated = { ...base(), cancelled: kept }
    text = JSON.stringify(truncated)
    if (text.length <= CANCEL_REPORT_LIMIT) return text
    text = JSON.stringify({ ...truncated, refused: truncated.refused.slice(0, 1), refusedReason: null })
    if (text.length <= CANCEL_REPORT_LIMIT) return text
    return JSON.stringify({ cancelled: kept, running, alreadyFinished, refused: [], refusedReason: null })
  }

  try {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      refuse(null, "invalid input: expected an object")
      return { content: summarize() }
    }
    if (input.all !== undefined && typeof input.all !== "boolean") {
      refuse(null, "invalid input: all must be a boolean")
      return { content: summarize() }
    }
    if (
      input.sessions !== undefined &&
      (!Array.isArray(input.sessions) || input.sessions.some((id) => typeof id !== "string" || !id.trim()))
    ) {
      refuse(null, "invalid input: sessions must be an array of non-empty strings")
      return { content: summarize() }
    }
    if (input.all !== true && !Array.isArray(input.sessions)) {
      refuse(null, "invalid input: provide sessions or set all=true")
      return { content: summarize() }
    }

    const parentID = context?.sessionID
    if (typeof parentID !== "string" || !parentID) {
      refuse(null, "cannot identify the calling session")
      return { content: summarize() }
    }

    const children = []
    if (input.all === true) {
      if (typeof ctx.session?.list !== "function") throw new Error("session.list API unavailable")
      let cursor
      do {
        const listed = Promise.resolve().then(() => ctx.session.list(cursor ? { cursor, limit: 100 } : { parentID, limit: 100 }))
        const page = recoveryEnabled() ? await withTimeout(listed, recoveryTimeoutMs(), "session.list") : await listed
        const rows = sessionPageRows(page)
        if (!rows) throw new Error("session.list returned an invalid page")
        children.push(...rows)
        cursor = page?.cursor?.next ?? page?.data?.cursor?.next ?? undefined
      } while (cursor)
    } else {
      if (typeof ctx.session?.get !== "function") throw new Error("session.get API unavailable")
      for (const sessionID of [...new Set(input.sessions)]) {
        if (sessionID === parentID) {
          refuse(sessionID, "cannot cancel the calling session")
          continue
        }
        try {
          const queried = Promise.resolve().then(() => ctx.session.get({ sessionID }))
          const response = recoveryEnabled()
            ? await withTimeout(queried, recoveryTimeoutMs(), "session.get")
            : await queried
          const session = unwrap(response)
          if (recoveryEnabled()) reconcileUnknownRecord(ctx, sessionID, session)
          if (!session || session.id !== sessionID) {
            refuse(sessionID, "session lookup returned no matching session")
            continue
          }
          if (session.parentID !== parentID) {
            refuse(sessionID, "target is not a direct child of the calling session")
            continue
          }
          if (typeof session.agent !== "string" || !/^rt-/.test(session.agent)) {
            refuse(sessionID, `agent id is not allowed (${session.agent ?? "missing"}; expected ^rt-)`)
            continue
          }
          children.push(session)
        } catch (error) {
          const reason = cancelErrorMessage(error)
          safeLog(`router_cancel lookup failed session=${sessionID}: ${reason}`)
          refuse(sessionID, reason)
        }
      }
    }

    if (typeof ctx.session?.interrupt !== "function") throw new Error("session.interrupt API unavailable")

    const seen = new Set()
    for (const session of children) {
      const sessionID = session?.id
      if (typeof sessionID !== "string" || !sessionID) {
        refuse(null, "session list contained an invalid session")
        continue
      }
      if (seen.has(sessionID)) continue
      seen.add(sessionID)
      if (sessionID === parentID) {
        refuse(sessionID, "cannot cancel the calling session")
        continue
      }
      if (session.parentID !== parentID) {
        refuse(sessionID, "target is not a direct child of the calling session")
        continue
      }
      if (typeof session.agent !== "string" || !/^rt-/.test(session.agent)) {
        refuse(sessionID, `agent id is not allowed (${session.agent ?? "missing"}; expected ^rt-)`)
        continue
      }
      try {
        // 取消请求先落在记录上（不代表已停）：视图据此显示 cancel_requested。
        const pendingRecord = inflight.get(sessionID)
        if (pendingRecord && pendingRecord.pending !== true) pendingRecord.cancelRequested = true
        if (recoveryEnabled()) {
          if (reconcileUnknownRecord(ctx, sessionID, session)) {
            // 查询已确认终态：先对账证停，再照常记录取消请求响应。
          }
          const record = inflight.get(sessionID)
          let response = null
          let interruptError = null
          try {
            const interrupted = Promise.resolve().then(() => ctx.session.interrupt({ sessionID, resume: false }))
            response = unwrap(await withTimeout(interrupted, recoveryTimeoutMs(), "session.interrupt"))
          } catch (error) {
            interruptError = cancelErrorMessage(error)
          }
          record && record.pending !== true && (record.cancelResponse = {
            interrupted: typeof response?.interrupted === "boolean" ? response.interrupted : null,
            error: interruptError,
            at: Date.now(),
          })
          // 未经宿主证实不得单独确认停止：限时查本轮终态 + 无 background 冲突才释放。
          let terminal = null
          let queryFailed = false
          let cancelBackgroundBlocked = false
          try {
            const queried = Promise.resolve().then(() => ctx.session.get({ sessionID }))
            const after = unwrap(await withTimeout(queried, recoveryTimeoutMs(), "session.get"))
            terminal = hostTerminalOutcome(after)
            cancelBackgroundBlocked = terminal !== "" && sessionBackgroundHasChild(after, sessionID)
            if (record && record.pending !== true && cancelBackgroundBlocked) {
              // 终态但 background 仍含该 child：后台可能仍在跑，不得确认停止/释放。
              record.backgroundBlocked = true
              safeLog(`router_cancel background conflict: child=${sessionID} terminal=${terminal} -- staying unknown`)
            }
            if (record && record.pending !== true && terminal && !record.backgroundBlocked && !cancelBackgroundBlocked && record.reconcileFrozen !== true) {
              record.stopConfirmed = true
              record.cancelConfirmed = ["cancelled", "canceled", "interrupted", "aborted"].includes(terminal) ? true : record.cancelConfirmed
              record.stopEvidence = { kind: "cancel-terminal", outcome: terminal, response: record.cancelResponse, at: Date.now() }
              record.unknown = false
              record.unknownReason = null
              record.released = true
              record.releasedMono = monoNow()
              dispatchBaselines.delete(sessionID)
              safeLog(`router_cancel release: child=${sessionID} terminal=${terminal} -- execution right confirmed stopped`)
            } else if (record && record.pending !== true) {
              record.cancelNotConfirmed = true
              record.unknown = true
              record.unknownReason = record.unknownReason === "background-blocked" ? record.unknownReason : "cancel-unconfirmed"
              record.unknownMono ??= monoNow()
              record.unknownSince ??= Date.now()
              record.stopEvidence = {
                kind: "cancel-unconfirmed",
                outcome: terminal || null,
                backgroundBlocked: record.backgroundBlocked === true || cancelBackgroundBlocked,
                response: record.cancelResponse,
                at: Date.now(),
              }
            }
          } catch (error) {
            queryFailed = true
            const reason = /timed out/.test(String(message(error))) ? "query-timeout" : "query-failed"
            if (record && record.pending !== true) {
              record.cancelNotConfirmed = true
              record.unknown = true
              record.unknownReason = reason
              record.unknownMono ??= monoNow()
              record.unknownSince ??= Date.now()
            }
            safeLog(`router_cancel verify failed session=${sessionID}: ${cancelErrorMessage(error)}`)
          }
          // 未确认停止（含 background 冲突/先前 idle 已标冲突）只计 running，不列入 cancelled/alreadyFinished。
          const cancelStopConfirmed = record
            ? record.pending !== true && record.stopConfirmed === true
            : false
          if (queryFailed || !terminal || cancelBackgroundBlocked || !cancelStopConfirmed) {
            running += 1
          } else if (response?.interrupted === true) {
            statusByContext.get(ctx)?.notice(parentID, `${session.agent} 已确认停止：${sessionID}`)
            cancelled.push(sessionID)
            running += 1
          } else {
            alreadyFinished += 1
          }
          continue
        }
        const result = unwrap(await ctx.session.interrupt({ sessionID, resume: false }))
      if (typeof result?.interrupted !== 'boolean') throw Error('停止尚未确认')
      if (result?.interrupted === true) {
        statusByContext.get(ctx)?.notice(parentID, `${session.agent} 已确认取消：${sessionID}`)
          cancelled.push(sessionID)
          running += 1
          if (releaseInflightByConfirmedChild(sessionID)) {
            safeLog(`router_cancel release: child=${sessionID} cancelled -- slot freed`)
          }
        } else {
          alreadyFinished += 1
          if (releaseInflightByConfirmedChild(sessionID)) {
            safeLog(`router_cancel release: child=${sessionID} already finished -- slot freed`)
          }
        }
      } catch (error) {
        const reason = cancelErrorMessage(error)
        safeLog(`router_cancel interrupt failed session=${sessionID}: ${reason}`)
        // 中断失败/未确认：记录保持，并标成"未确认停止"（unknown），不许当作已停。
        const failedRecord = inflight.get(sessionID)
        if (failedRecord && failedRecord.pending !== true && failedRecord.released !== true) {
          failedRecord.cancelRequested = true
          failedRecord.cancelNotConfirmed = true
        }
        // An interrupt that threw leaves the session in an unknown state: count it as still running.
        running += 1
      }
    }
  } catch (error) {
    const reason = cancelErrorMessage(error)
    safeLog(`router_cancel failed: ${reason}`)
    refuse(null, reason)
  }

  return { content: summarize() }
}

/** Read-only: this session's in-flight records, pending placeholders included. */
function routerInflightListing(context, ctx) {
  const parentID = String(context?.sessionID ?? "")
  if (!parentID) {
    return { content: JSON.stringify({ count: 0, inflight: [], refusedReason: "cannot identify the calling session" }) }
  }
  pruneInflight()
  const mono = monoNow()
  const rows = []
  // 只读投影：数据一律来自 `orchestrationView`（账本行 + inflight 记录），不另存一份状态。
  let view = null
  try {
    view = buildOrchestrationView(gateBase(ctx, { sessionID: parentID }), parentID, ctx)
  } catch (error) {
    log(`router_inflight: view failed (${message(error)}) -- falling back to raw records`)
  }
  if (view) {
    for (const item of view.dispatches) {
      const record = inflight.get(item.key)
      rows.push({
        parentSessionID: parentID,
        childSessionID: item.childSessionID,
        agent: item.agent,
        slice: item.slice,
        ageMs: inflightBudgetAgeMs(record, mono),
        pending: item.pending === true,
        released: item.released === true,
        lastReport: item.lastReport ?? null,
        // 阶段 1 只增字段：taskKey / state / attempt / unknown / superseded / completeState。
        taskKey: item.taskKey,
        state: item.state,
        attempt: item.attempt,
        unknown: item.unknown === true,
        superseded: item.superseded === true,
        completeState: item.completeState ?? null,
      })
    }
  } else {
    for (const record of inflight.values()) {
      if (String(record?.parentSessionID ?? "") !== parentID) continue
      rows.push({
        parentSessionID: parentID,
        childSessionID: String(record?.childSessionID ?? ""),
        agent: String(record?.agent ?? ""),
        slice: String(record?.slice ?? ""),
        ageMs: inflightBudgetAgeMs(record, mono),
        pending: record?.pending === true,
        released: record?.released === true,
        lastReport: record?.lastReport ?? null,
        taskKey: String(record?.taskKey ?? ""),
        state: dispatchState(record),
        attempt: Number.isFinite(Number(record?.attempt)) ? Number(record.attempt) : 1,
        unknown: record?.unknown === true,
        superseded: record?.superseded === true,
        completeState: record?.completeState ?? null,
      })
    }
  }
  rows.sort((a, b) => b.ageMs - a.ageMs)
  return { content: JSON.stringify({ count: rows.length, inflight: rows }) }
}

/**
 * Register `router_cancel` and `router_inflight` through `ctx.tool.transform`.
 * Deliberately outside the mode check: cancelling dispatches is bookkeeping, not tier routing, and
 * A runaway worker must be stoppable regardless of tier routing. Every failure is one log line.
 */
async function registerCancelTools(ctx) {
  if (typeof ctx?.tool?.transform !== "function") {
    log("router_cancel/router_inflight: ctx.tool.transform unavailable -- skipped")
    return
  }
  try {
    await ctx.tool.transform((editor) => {
      editor.add({
        name: "router_cancel",
        description:
          "Interrupt direct child sessions started by this session. all=true targets only direct children whose agent id starts with rt-; the interrupt result determines whether each was running. Explicit session IDs are also verified as direct rt-* children; all other targets are refused. Returns a compact JSON summary: cancelled holds the exact ids that were interrupted, running counts sessions still active (cancelled plus interrupts that could not be confirmed), alreadyFinished is a count only, refused lists at most 3 ids with one refusedReason. Report a session cancelled only when its ID is in cancelled. A confirmed cancel or already-finished result frees that child's parallel slot immediately; pending dispatches without a known child session ID keep their slot, and an interrupt error or an unconfirmed result keeps the slot. Cancelling cannot roll back files already written or kill processes that already detached.",
        input: {
          type: "object",
          properties: {
            sessions: { type: "array", items: { type: "string", minLength: 1 } },
            all: { type: "boolean" },
          },
          additionalProperties: false,
        },
        execute: (input, context) => routerCancelSessions(input, context, ctx),
      })
      editor.add({
        name: "router_inflight",
        description:
          "Read-only: list this session's in-flight subagent dispatches, one row per record with parentSessionID, childSessionID (empty while pending), agent, slice, ageMs and pending. Pending means the host has not reported the child session id yet; such a row still holds one parallel slot. Use it before dispatching more work or when a slice seems stuck.",
        input: { type: "object", properties: {}, additionalProperties: false },
        execute: (_input, context) => routerInflightListing(context, ctx),
      })
    })
    // 注册成功的行不写：日志上限那条用例按字节算轮转，多一行就会把它的余量吃光。
  } catch (error) {
    log(`router_cancel registration failed (${message(error)})`)
  }
}

/**
 * `router_preflight`: ask the gate's own question *before* calling `subagent`, so a dispatch that is
 * already known to be refused simply is not made -- no child session, no worker card, no slot.
 *
 * Read-only by construction: it calls `dispatchVerdict` only. `recordDispatch` and `trackInflight`
 * stay in the gate hook, so a preflight writes no trail, occupies no parallel slot and touches no
 * file. Every failure fails open (`ok:true, gate:"error"`) exactly like the gate does on an
 * unexpected error -- a broken preflight must never become a reason to block work.
 *
 * `ROUTER_KIT_T_GATE=0` answers `{ok:true, gate:"off"}`: the hard gate skips the verdict entirely
 * then, and preflight must not turn into a stricter second door.
 *
 * `ok:true` is advice, not a guarantee: state can change between the two calls (in-flight count
 * fills up, the table is edited), so the gate remains the final arbiter and may still refuse once.
 */
function routerPreflight(input, context, ctx) {
  if (String(process.env.ROUTER_KIT_T_GATE ?? "").trim() === "0") {
    return { content: JSON.stringify({ ok: true, rejection: null, gate: "off" }) }
  }
  try {
    const sessionID = String(context?.sessionID ?? "")
    const event = {
      sessionID,
      input: {
        agent: String(input?.agent ?? ""),
        prompt: String(input?.prompt ?? ""),
        description: String(input?.description ?? ""),
      },
    }
    // Same base derivation and same locator as the gate, so the rejection text is identical.
    // 门链是只读的，preflight 与硬门拿到的结论逐字相同。
    const base = gateBase(ctx, event)
    const locate = planLocator(base, event.input.agent, sessionID, dispatchPromptText(event))
    const observed = []
    const rejection = silently(() => dispatchVerdict(event, base, locate, { dryRun: true, observed }))
    return { content: JSON.stringify({ ok: rejection == null, rejection: rejection ?? null, gate: "on", ...(rejection == null && observed.length ? { wouldReject: observed[0] } : {}) }) }
  } catch (error) {
    log(`router_preflight: ${message(error)} -- passing (fail-open)`)
    return { content: JSON.stringify({ ok: true, rejection: null, gate: "error" }) }
  }
}

/**
 * Register `router_preflight` through `ctx.tool.transform`, next to the cancel tools and for the
 * same reason: it is a tool, not a routing hook. `ROUTER_KIT_T_PREFLIGHT=0`
 * only skips this registration -- the hard gate is untouched.
 */
async function registerPreflightTool(ctx) {
  if (String(process.env.ROUTER_KIT_T_PREFLIGHT ?? "").trim() === "0") {
    log("router_preflight: disabled by ROUTER_KIT_T_PREFLIGHT=0 -- skipped")
    return
  }
  if (typeof ctx?.tool?.transform !== "function") {
    log("router_preflight: ctx.tool.transform unavailable -- skipped")
    return
  }
  try {
    await ctx.tool.transform((editor) => {
      editor.add({
        name: "router_preflight",
        description:
          "Read-only: ask the router permission gate whether a subagent dispatch would be allowed, before making it. Pass the same agent, prompt and description you would hand to subagent. Returns compact JSON {ok, rejection, gate}: ok=false means the gate would refuse and rejection holds the exact text the hard gate would throw -- do not call subagent then, tell the user in your own reply instead; ok=true means it may proceed (gate=\"on\"); in observe mode wouldReject may contain the first advisory {gate, reason, detail}. gate=\"off\" means ROUTER_KIT_T_GATE=0 so nothing is being checked, gate=\"error\" means the check itself failed and the call is allowed through. It creates no child session, writes nothing and takes no parallel slot. ok=true is not a guarantee: state can change before the real dispatch, and the execute.before gate still has the final word.",
        input: {
          type: "object",
          properties: {
            agent: { type: "string", minLength: 1 },
            prompt: { type: "string" },
            description: { type: "string" },
          },
          required: ["agent"],
          additionalProperties: false,
        },
        execute: (input, context) => routerPreflight(input, context, ctx),
      })
    })
  } catch (error) {
    log(`router_preflight registration failed (${message(error)})`)
  }
}

/**
 * Refusal text for the one case the gate must NOT fail open on: no session directory can be
 * resolved, so nothing can be checked. It names the escape hatch, otherwise a broken host contract
 * would look like "the router can never write its ledger".
 */
const NO_SESSION_DIR_REJECTION =
  "无法确定会话目录，出于安全拒绝写入；如需临时放行设 ROUTER_KIT_T_GATE=0。"

/** 写项目级账本（`.router/todo.md` / `.router/plan.md`）时的拒派文案。 */
function legacyLedgerRejection(id) {
  return (
    `账本已按会话隔离：不要写 .router/todo.md（多会话会互相覆盖）。` +
    `你的账本是 .router/sessions/${id}/todo.md，plan 同理；目录随写入创建。`
  )
}

/** 写别的会话的账本目录时的拒派文案。 */
const OTHER_SESSION_LEDGER_REJECTION = "那是别的会话的账本，只写 .router/sessions/<本会话id>/**。"

/**
 * 会话级账本的写盘拦截：sessionID 非空时
 *   - 落点是 `<base>/.router/todo.md` 或 `<base>/.router/plan.md` -> 拒（多会话会互相覆盖）；
 *   - 落在 `<base>/.router/sessions/` 下但不是本会话 `<id>` 目录 -> 拒（那是别的会话的账本）。
 *   - 本会话 sessions 目录、以及 `.router/**` 的其余路径照旧放行。
 * sessionID 为空时返回 null（保持旧行为）。每一条路径都先 realpathLoose + canonicalPath 归一，
 * junction / `..` 伪装成账本路径的写法同样被认出来。
 */
function ledgerScopeVerdict(base, sessionID, candidates) {
  const id = ledgerId(sessionID)
  if (String(base ?? "") === "") return null
  const routerDir = `${ledgerBasePath(base)}/.router`
  const canon = (p) => canonicalPath(realpathLoose(p, base) ?? normalizePath(p))
  const legacyTargets = new Set([canon(`${routerDir}/todo.md`), canon(`${routerDir}/plan.md`)])
  const sessionsRoot = canon(`${routerDir}/sessions`)
  const ownDir = canon(`${routerDir}/sessions/${id}`)
  for (const candidate of candidates) {
    const key = canonicalPath(realpathLoose(candidate, base) ?? normalizePath(candidate))
    if (legacyTargets.has(key)) {
      return { rejection: id ? legacyLedgerRejection(id) : `缺少会话身份，拒绝写根账本 ${candidate}；请提供明确的 sessionID 和会话账本目标。`, path: candidate, resolved: key, reason: "legacy-ledger" }
    }
    if (!id && isUnder(key, sessionsRoot)) return { rejection: `缺少会话身份，拒绝写会话账本 ${candidate}。`, path: candidate, resolved: key, reason: "no-session" }
    if (isUnder(key, sessionsRoot) && !isUnder(key, ownDir)) {
      return { rejection: OTHER_SESSION_LEDGER_REJECTION, path: candidate, resolved: key, reason: "other-session" }
    }
  }
  return null
}

/**
 * 根账本写盘的重定向字段名：`write` / `edit` 在 `event.input` 里指路的那几个键。
 * 宿主只认 `path`（`mutationPaths` 读的就是它），其余是不同宿主版本的变体，一并认出来改写。
 */
const MUTATION_PATH_KEYS = Object.freeze(["path", "filePath", "file_path", "filepath"])

/**
 * 把写根账本（`.router/todo.md` / `.router/plan.md`）的调用**原地改到会话账本**，不再 throw。
 *
 * 背景：`execute.before` 只有 throw 一条路，throw 出来就是一张红卡；而钩子能改 `event.input`。
 * 既然答案是唯一确定的（本会话的 `<id>/todo.md`），拦下来让人重发一遍没有信息量，直接改路径更省事。
 * 只处理 `write` / `edit`：`patch` 的目标写在 freeform 文本里，改文本里路径的解析风险远大于收益，
 * 仍按原逻辑拒绝。拿不到 sessionID / ledgerId 时返回 null（无从改写到哪，交回原判）。
 * 返回改过的 `{ from, to }[]`，调用方据此写日志。
 */
function redirectLegacyLedgerPath(tool, event, base) {
  if (tool !== "write" && tool !== "edit") return []
  const id = ledgerId(event?.sessionID)
  if (id === "" || ledgerBasePath(base) === "") return []
  const input = event?.input
  if (!input || typeof input !== "object") return []
  const routerDir = `${ledgerBasePath(base)}/.router`
  // 归一后的根账本路径 -> 该文件在本会话账本里的落点。
  const targets = new Map([
    [canonicalPath(`${routerDir}/todo.md`), `${routerDir}/sessions/${id}/todo.md`],
    [canonicalPath(`${routerDir}/plan.md`), `${routerDir}/sessions/${id}/plan.md`],
  ])
  const done = []
  for (const key of MUTATION_PATH_KEYS) {
    const raw = input[key]
    if (typeof raw !== "string" || raw.trim() === "") continue
    const resolved = canonicalPath(realpathLoose(raw, base) ?? normalizePath(raw))
    const to = targets.get(resolved)
    if (!to) continue
    input[key] = to
    log(`ledger redirect: ${raw} -> ${to}`)
    done.push({ from: raw, to })
  }
  return done
}

/* --- worker 不能写项目级根账本 -------------------------------------------------------------
 * 子会话（有 parentID 的 rt-*）把根 `.router/todo.md` / `plan.md` 当成"自己的账本"写一遍，多个
 * worker 并行就互相覆盖，router 的编排表随之消失——而且不报任何错。以前这里是"重定向到本会话目录"，
 * 但 worker 的 progress 必须落在 **router 给的**那个绝对路径里，替它造一个没人读的账本只会让进度
 * 丢失。所以对子会话改为硬拒：账本属于 router，worker 只写 prompt 里给出的绝对进度路径。
 * 判定只看 write/edit（patch 的目标在 freeform 文本里，改解析风险大于收益）；拿不到会话目录或
 * parentID 时放行（fail-open，与门其余部分的取向一致）。逃生开关同整门：ROUTER_KIT_T_GATE=0。
 * ------------------------------------------------------------------------------------------- */
const WORKER_ROOT_LEDGER_REJECTION = (shown, resolved) =>
  `账本属于 router：${shown}（解析为 ${resolved}）是项目级根账本，worker 写它会把 router 的编排表覆盖掉。` +
  `worker 请只写 router 在 prompt 里给出的绝对进度路径（.router/sessions/<router会话id>/progress/<片>.progress），` +
  `不要自己找 .router/todo.md 或 .router/plan.md。`

/** 会话的 parentID（`prompt` 钩子预热时顺手记下）：门的 handler 必须同步，只能靠这份缓存。 */
const sessionParentCache = new Map()
const confirmedRootRouters = new Set()

function rememberSessionParent(sessionID, parentID) {
  const id = String(sessionID ?? "").trim()
  const parent = typeof parentID === "string" ? parentID.trim() : ""
  if (!id || !parent || parent === id) return
  sessionParentCache.set(id, parent)
}

/** 子会话写根账本 -> 拒绝文案；其余情况（含 parentID 未知）返回 null 放行。同步，不 await。 */
function workerLedgerVerdict(ctx, event) {
  if (String(process.env.ROUTER_KIT_T_GATE ?? "").trim() === "0") return null
  const tool = String(event?.tool ?? "")
  if (!EDIT_TOOLS.has(tool) && tool !== "apply_patch") return null
  const base = gateBase(ctx, event)
  if (String(base ?? "") === "") return null
  const routerDir = `${ledgerBasePath(base)}/.router`
  const targets = new Set([canonicalPath(`${routerDir}/todo.md`), canonicalPath(`${routerDir}/plan.md`)])
  let hit = null
  for (const candidate of mutationPaths(event)) {
    const resolved = canonicalPath(realpathLoose(candidate, base) ?? normalizePath(candidate))
    if (targets.has(resolved)) {
      hit = { shown: candidate, resolved }
      break
    }
  }
  if (!hit) return null
  const sessionID = String(event?.sessionID ?? "").trim()
  // 只有子会话（预热阶段拿到 parentID）才拦；轮不到预热时放行并留一行，宁可漏拦不误伤根会话。
  if (!sessionParentCache.get(sessionID)) {
    log(`gate=worker-ledger decision=allow reason=root-ledger -- worker gate: ${sessionID || "(no session)"} wrote the root ledger ${hit.shown} with no known parentID -- allowed (fail-open)`)
    return null
  }
  log(`gate=worker-ledger decision=reject reason=root-ledger -- child session ${sessionID} tried to write the root ledger ${hit.shown} -> ${hit.resolved} reason=root-ledger`)
  return WORKER_ROOT_LEDGER_REJECTION(hit.shown, hit.resolved)
}

/* --- 账本破坏性写拦截 ---------------------------------------------------------------------
 * 越界检查只回答「这条路径能不能写」，会话作用域只回答「是不是自己的账本」，都不回答
 * 「这次写会不会把历史抹掉」。一次 write 整份重写、或一次 patch Delete File，路径与作用域都
 * 合法，前面的结论却被清空——而调用本身不报任何错。账本是流水线唯一的记忆，所以补一道内容闸，
 * 跑在越界与作用域检查都通过之后：
 *   ① write 清空：旧 size > 0 且新内容 trim() 为空；
 *   ② write 明显变短：旧 size >= 512 且新字节数 < 旧 size * 0.2；
 *      —— 但本会话 todo.md 先按**账本状态**判：旧表每一片都已完成时，把旧内容归档到
 *      `<base>/.router/archive/todo-<YYYYMMDD-HHmmss>.md` 后放行整份重写；有未完成的片、
 *      或解析不出编排表时，仍落到 ② 的字节比例判定（归档写失败一律拒，不丢历史）。
 *   ③ edit 删空：oldString 非空、newString 为空、oldString.length >= 旧 size * 0.8；
 *   ④ patch 删除：`*** Delete File: <path>` 且解析后落在 ledgerRoots(base) 下。
 * 合法形态一律放行：首次创建（文件不存在）、空文件占位、追加、局部 edit。
 * fail-open：读盘异常、内容字段认不出、开关关闭时放行并记一行 log——误拦会让 router 连账本
 * 都写不了，比漏拦一次严重。逃生开关 ROUTER_KIT_T_LEDGER_GUARD=0。
 * ------------------------------------------------------------------------------------------- */
const LEDGER_GUARD_KEYS = ["content", "text", "fileText", "body"]

/** 整份重写被拦时的补充说明：告诉人「什么条件下可以整份重写、旧内容会去哪」。 */
const LEDGER_REWRITE_HINT =
  "全部完成时可整份重写，旧内容会自动归档到 .router/archive/（todo.md 按完成状态、plan.md 一律先归档；两者都只留最近 20 份）。"

/** 会话账本的归档目录：`<base>/.router/archive`。 */
function todoArchiveDir(base) {
  const dir = ledgerBasePath(base)
  return dir === "" ? "" : `${dir}/.router/archive`
}

/** `YYYYMMDD-HHmmss`（本地时间）：归档文件名的时间戳。 */
function archiveStamp(date) {
  const pad = (value) => String(value).padStart(2, "0")
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  )
}

/** 归档保留份数：每个前缀（todo / plan）各留最近 ARCHIVE_KEEP 份。 */
const ARCHIVE_KEEP = 20

/**
 * 归档保留策略：`<base>/.router/archive/` 下同前缀（`todo-*.md` / `plan-*.md`）只留最近
 * ARCHIVE_KEEP 份，按文件名倒序（时间戳在名字里，字典序即时间序）删掉多出来的最旧那份。
 * 收窄失败只记一行 log，绝不抛、绝不影响放行——归档已经写成功了，保留策略只是打扫卫生。
 */
function pruneArchives(base, kind) {
  const dir = todoArchiveDir(base)
  if (dir === "") return
  const pattern = new RegExp(`^${kind}-\\d{8}-\\d{6}(-\\d+)?\\.md$`)
  let names
  try {
    names = readdirSync(dir).filter((name) => pattern.test(name))
  } catch (error) {
    if (error?.code !== "ENOENT") log(`archive prune: cannot read ${dir} (${message(error)}) -- keeping every file`)
    return
  }
  if (names.length <= ARCHIVE_KEEP) return
  names.sort((a, b) => (a < b ? 1 : a > b ? -1 : 0))
  for (const name of names.slice(ARCHIVE_KEEP)) {
    try {
      unlinkSync(`${dir}/${name}`)
      log(`archive prune: removed ${name} (keeping the newest ${ARCHIVE_KEEP} ${kind}-*.md)`)
    } catch (error) {
      log(`archive prune: cannot remove ${name} (${message(error)}) -- keeping it`)
    }
  }
}

/**
 * 把旧账本原样（字节级，Buffer 进出）存进 `<base>/.router/archive/<kind>-<YYYYMMDD-HHmmss>.md`
 * （kind 是 `todo` 或 `plan`），返回落点；目录不存在就建。同秒重名依次试 `-2`、`-3`，用 `wx`
 * 独占创建，绝不覆盖已有归档。落盘后跑一次保留策略（同前缀只留最近 20 份，失败只记 log）。
 * 写盘失败（权限、只读盘、路径冲突耗尽）一律抛给调用方——宁可不放行，也不丢历史。
 */
function archiveTodoLedger(base, oldBytes, kind = "todo") {
  const dir = todoArchiveDir(base)
  if (dir === "") throw new Error("no session directory for the archive")
  mkdirSync(dir, { recursive: true })
  const stem = `${kind}-${archiveStamp(new Date())}`
  let lastError = null
  for (let index = 1; index <= 20; index += 1) {
    const path = `${dir}/${index === 1 ? stem : `${stem}-${index}`}.md`
    try {
      writeFileSync(path, oldBytes, { flag: "wx" })
      pruneArchives(base, kind)
      return path
    } catch (error) {
      if (error?.code !== "EEXIST") throw error
      lastError = error
    }
  }
  throw lastError ?? new Error("archive file name exhausted")
}

/**
 * write 整份覆盖**本会话 todo.md** 时的内容闸：按账本状态判，不再只看字节比例。
 *   - 落点不是本会话 todo.md（含 plan.md、别人的账本、`.router` 下其它文件）-> `fallthrough`，
 *     交回原有的字节比例判定；
 *   - 旧内容解析不出编排表 / 0 行 -> `fallthrough`，同样交回原判定；
 *   - 任一未完成行 -> `fallthrough` 并带 `pending`/`total`，由原拒绝路径拦下（文案补一句丢进度）；
 *   - 每一行都已完成 -> 旧内容归档成功后 `allow`（整份重写不再受 20% 门槛约束）；
 *   - 归档写失败 -> `reject`，宁可拦下也不丢历史。
 * 只服务 write；edit / patch 分支不套用这一套。
 */
function todoRewriteVerdict(base, sessionID, resolved) {
  const path = todoPath(base, sessionID)
  if (path === "") return { verdict: "fallthrough", reason: "no-session-dir" }
  const target = realpathLoose(path, base) ?? path
  if (canonicalPath(resolved) !== canonicalPath(target)) return { verdict: "fallthrough", reason: "not-todo" }
  let oldBytes
  try {
    oldBytes = readFileSync(target)
  } catch (error) {
    // 读不出旧内容就判不了状态，交回原来的字节比例逻辑（它只看 size，不需要正文）。
    return { verdict: "fallthrough", reason: `read ${message(error)}` }
  }
  const { header, rows } = parseTodoTable(oldBytes.toString("utf8"))
  if (!header || rows.length === 0) return { verdict: "fallthrough", reason: "no-table" }
  const pending = rows.filter((row) => !todoRowDone(row, header)).length
  if (pending > 0) return { verdict: "fallthrough", reason: "pending", pending, total: rows.length }
  try {
    return { verdict: "allow", archivePath: archiveTodoLedger(base, oldBytes), total: rows.length }
  } catch (error) {
    return { verdict: "reject", reason: message(error) }
  }
}

/** plan.md 整份覆盖的归档门槛：旧文件小于这个字节数就不当"有历史"（不归档、走原判定）。 */
const PLAN_ARCHIVE_MIN_BYTES = 512

/**
 * write 整份覆盖**本会话 plan.md** 时的内容闸。plan 没有"片"的概念，不判完成状态，只判一件事：
 * 这是不是一次整份覆盖，以及覆盖前能不能把旧内容归档下来。
 *   - 落点不是本会话 plan.md -> `fallthrough`，交回原有的字节比例判定；
 *   - 旧内容 < 512 字节 -> `fallthrough`（太短，谈不上丢历史）；
 *   - 归档成功 -> `allow`；归档写失败 -> `reject`，宁可拦下也不丢历史。
 * 只服务 write；edit / patch 分支不套用这一套。
 */
function planRewriteVerdict(base, sessionID, resolved) {
  const path = planPath(base, sessionID)
  if (path === "") return { verdict: "fallthrough", reason: "no-session-dir" }
  const target = realpathLoose(path, base) ?? path
  if (canonicalPath(resolved) !== canonicalPath(target)) return { verdict: "fallthrough", reason: "not-plan" }
  let oldBytes
  try {
    oldBytes = readFileSync(target)
  } catch (error) {
    return { verdict: "fallthrough", reason: `read ${message(error)}` }
  }
  if (oldBytes.length < PLAN_ARCHIVE_MIN_BYTES) return { verdict: "fallthrough", reason: "small" }
  try {
    return { verdict: "allow", archivePath: archiveTodoLedger(base, oldBytes, "plan"), bytes: oldBytes.length }
  } catch (error) {
    return { verdict: "reject", reason: message(error) }
  }
}

/** 写入内容：不同宿主版本的字段名不同，取第一个字符串；一个都没有返回 null。 */
function ledgerWriteContent(input) {
  for (const key of LEDGER_GUARD_KEYS) {
    const value = input?.[key]
    if (typeof value === "string") return value
  }
  return null
}

function ledgerGuardVerdict(base, tool, event) {
  if (String(process.env.ROUTER_KIT_T_LEDGER_GUARD ?? "").trim() === "0") return null
  const input = event?.input ?? {}
  if (tool === "patch" || tool === "apply_patch") {
    const text = typeof input.patchText === "string" ? input.patchText : ""
    if (text === "") return null
    const roots = ledgerRoots(base)
    for (const match of text.matchAll(/^\*\*\* Delete File: (.+)$/gm)) {
      const raw = String(match[1] ?? "").trim()
      if (raw === "") continue
      const resolved = normalizePath(realpathLoose(raw, base) ?? raw)
      if (!roots.some((root) => isUnder(resolved, root))) continue
      log(`ledger guard: patch delete ${raw} -> ${resolved} verdict=reject(delete-file)`)
      return `账本不能 Delete File：${raw} 是账本的一部分。要重建就写新内容并保留原有行，不要 Delete File；确实要删，设 ROUTER_KIT_T_LEDGER_GUARD=0。`
    }
    return null
  }
  if (tool !== "edit" && tool !== "write") return null
  // 逐个候选路径判，不再"取第一个非空键"：多键时只判一个，换个键名就能绕过这一门。
  const targets = mutationPaths(event).map((raw) => ({ raw, resolved: realpathLoose(raw, base) }))
  if (targets.length === 0) return null
  // 同一调用里几个路径字段解析出不同目标：判不清这次到底写哪个文件 -> 拒。
  const distinct = new Set(targets.map((item) => canonicalPath(item.resolved ?? item.raw)))
  if (distinct.size > 1) {
    const shown = targets
      .map((item) => (item.resolved ? `${item.raw} -> ${normalizePath(item.resolved)}` : item.raw))
      .join("、")
    log(`ledger guard: inconsistent path fields ${shown} verdict=reject(inconsistent-paths)`)
    return (
      `同一调用里路径字段不一致：${shown}。这几个字段解析出不同目标，判不清这次到底写哪个文件。` +
      `一次调用只写一个文件：把 path / filePath 等字段统一到同一目标再发，确实要多文件就分多次调用。`
    )
  }
  const roots = ledgerRoots(base)
  const allPaths = targets.map((item) => item.raw).join("、")
  for (const item of targets) {
    const raw = item.raw
    // 只保护账本自己的历史：落在账本根之外的路径不归这一门管（越界门在前面判）。
    if (!item.resolved) continue
    const shown = normalizePath(item.resolved)
    if (!roots.some((root) => isUnder(shown, root))) continue
    let size = 0
    try {
      const stat = statSync(item.resolved, { throwIfNoEntry: false })
      // 文件不存在（首次创建）或不是普通文件：没有历史可保护。
      if (!stat || !stat.isFile()) continue
      size = stat.size
    } catch (error) {
      log(`ledger guard: cannot stat ${shown} (${message(error)}) -- passing the call through`)
      continue
    }
    if (size === 0) continue
    // 拒派文案里的路径标签：多键时把所有候选都列出来，不只第一个。
    const label = targets.length > 1 ? `${raw}（本次调用涉及的路径：${allPaths}）` : raw
    if (tool === "write") {
      const content = ledgerWriteContent(input)
      if (content === null) {
        log(`ledger guard: no content field for write keys=${Object.keys(input).join(",")}`)
        log(`ledger guard: ${shown} size=${size} newBytes=unknown verdict=allow(no-content)`)
        continue
      }
      const newBytes = Buffer.byteLength(content, "utf8")
      if (content.trim() === "") {
        log(`ledger guard: ${shown} size=${size} newBytes=${newBytes} verdict=reject(clear) paths=${allPaths}`)
        return `账本不能清空：${label} 现有 ${size} 字节，这次写入内容为空。历史保护开着——改账本用 edit 局部改，或在原内容后追加；${LEDGER_REWRITE_HINT}确实要整份重建，设 ROUTER_KIT_T_LEDGER_GUARD=0 再写。`
      }
      // 按账本状态判（只对本会话 todo.md 生效，plan.md 仍走下面的字节比例）：每一片都已完成时，
      // 覆盖前先把旧内容归档，归档成功才放行——旧版的"< 20% 就拒"会把合法的重写也拦住。
      const rewrite = todoRewriteVerdict(base, event?.sessionID, item.resolved)
      if (rewrite.verdict === "reject") {
        log(
          `ledger guard: ${shown} size=${size} newBytes=${newBytes} verdict=reject(archive-failed ${rewrite.reason}) paths=${allPaths}`,
        )
        return (
          `账本不能被整份覆盖：${label} 的旧内容归档失败（${rewrite.reason}）。宁可拦下也不丢历史——` +
          `先把 .router/archive/ 的可写权限修好再重写，或用 edit 局部改；确实要整份重建，设 ROUTER_KIT_T_LEDGER_GUARD=0 再写。`
        )
      }
      if (rewrite.verdict === "allow") {
        log(
          `ledger guard: ${shown} size=${size} newBytes=${newBytes} verdict=allow(archived) ` +
            `rows=${rewrite.total} archive=${rewrite.archivePath} paths=${allPaths}`,
        )
        continue
      }
      // plan.md：没有"片"的概念，不判完成状态。整份覆盖时先把旧内容归档，成功就放行，
      // 归档失败仍拒——和 todo.md 走同一条"宁可不放行，也不丢历史"的线。
      const planRewrite = planRewriteVerdict(base, event?.sessionID, item.resolved)
      if (planRewrite.verdict === "reject") {
        log(
          `ledger guard: ${shown} size=${size} newBytes=${newBytes} verdict=reject(archive-failed ${planRewrite.reason}) kind=plan paths=${allPaths}`,
        )
        return (
          `账本不能被整份覆盖：${label} 的旧内容归档失败（${planRewrite.reason}）。宁可拦下也不丢历史——` +
          `先把 .router/archive/ 的可写权限修好再重写，或用 edit 局部改；确实要整份重建，设 ROUTER_KIT_T_LEDGER_GUARD=0 再写。`
        )
      }
      if (planRewrite.verdict === "allow") {
        log(
          `ledger guard: ${shown} size=${size} newBytes=${newBytes} verdict=allow(archived) ` +
            `kind=plan bytes=${planRewrite.bytes} archive=${planRewrite.archivePath} paths=${allPaths}`,
        )
        continue
      }
      if (size >= 512 && newBytes < size * 0.2) {
        log(`ledger guard: ${shown} size=${size} newBytes=${newBytes} verdict=reject(shrink) paths=${allPaths}`)
        const pendingNote =
          rewrite.pending > 0
            ? `账本里还有 ${rewrite.pending} 片未完成（共 ${rewrite.total} 行），整份覆盖会丢进度。`
            : ""
        return `账本不能被大幅覆盖：${label} 现有 ${size} 字节，这次写入只有 ${newBytes} 字节（不到 20%）。${pendingNote}请用 edit 或追加保留原有内容；${LEDGER_REWRITE_HINT}确实要整份重建，设 ROUTER_KIT_T_LEDGER_GUARD=0 再写。`
      }
      log(`ledger guard: ${shown} size=${size} newBytes=${newBytes} verdict=allow paths=${allPaths}`)
      continue
    }
    const oldString = typeof input.oldString === "string" ? input.oldString : ""
    const newString = typeof input.newString === "string" ? input.newString : ""
    if (oldString !== "" && newString === "" && oldString.length >= size * 0.8) {
      log(`ledger guard: ${shown} size=${size} oldLen=${oldString.length} verdict=reject(edit-empty) paths=${allPaths}`)
      return `账本不能被 edit 删空：${label} 现有 ${size} 字节，这次 oldString 覆盖了其中 ${oldString.length} 字节且 newString 为空。请改成局部替换或追加；确实要删，设 ROUTER_KIT_T_LEDGER_GUARD=0。`
    }
  }
  return null
}

/**
 * 门拒文案的统一前缀：一次派活被门拦住 = **任务根本没有开始**，不是失败、不是 worker 出错。
 * 纯函数、幂等：已带前缀的不再叠加（`dispatchVerdict` 与 `routerGateVerdict` 两个汇总出口都过它）。
 */
const REJECTION_PREFIX = "未派活（门拒绝，任务未开始）："

function wrapRejection(text, tool = 'subagent') {
  if (typeof text !== "string" || text === "") return text
  if (tool !== 'subagent') return `${tool === 'shell' ? '未执行命令' : EDIT_TOOLS.has(tool) ? '未修改文件' : '未执行'}（门拒绝）：${text}`
  return text.startsWith(REJECTION_PREFIX) ? text : `${REJECTION_PREFIX}${text}`
}

/**
 * The single source of truth for "may this subagent dispatch go ahead?".
 *
 * Both the hard gate in `execute.before` and the advisory `router_preflight` tool call exactly this
 * function, so the two can never drift: same whitelist, same chain, same rejection text. It is
 * read-only on purpose -- `recordDispatch` / `trackInflight` live in the gate hook, not here -- which
 * is what lets a second caller reuse the verdict without writing the trail or taking a parallel slot.
 *
 * Order is priority: ① table (does this slice exist, are the columns there) -> ② has rt-advisor written
 * a plan (multi-slice case) -> ③ prompt text (does it name the files it may change) -> ④⑤ the two
 * table-driven gates (file clash / dependencies) -> ⑥ resource cap. Rationale: ④⑤ judge batch and
 * dependency, and both are products of the plan -- with no plan yet, "do the slices collide" is
 * meaningless; ③ is pure text and cheapest, so it rejects "not even saying which files" before
 * another round trip; ⑥ is a resource limit, not a compliance rule, so it belongs last and must not
 * mask an earlier violation. ④⑤ share one locator with the in-flight record: the table is read once
 * and the row found here is the row the dispatch used.
 *
 * Returns a guidance string to reject with, or null to let it through. Never throws on its own;
 * callers wrap it (the gate warns and passes, preflight reports gate:"error").
 *
 * 门链是只读的：不发工具调用、不落盘，所以 preflight 与硬门拿到的结论逐字相同。
 */
function dispatchVerdict(event, base, locate, opts = {}) {
  return wrapRejection(dispatchGateChain(event, base, locate, opts))
}

const OBSERVABLE_GATES = new Set(["orch", "plan", "prompt", "budget", "file-clash", "dep", "parallel"])

function gateModeNow() {
  if (process.env.ROUTER_KIT_T_GATE_MODE !== undefined) {
    return String(process.env.ROUTER_KIT_T_GATE_MODE).trim() === "observe" ? "observe" : "enforce"
  }
  return loadConfig().gateMode
}

function gateDecision(gate, code, rejectionText, observed) {
  if (rejectionText == null) return null
  if (gate === "orch" && rejectionText.startsWith("编排表缺列：")) code = "missing-columns"
  if (gateModeNow() === "observe" && OBSERVABLE_GATES.has(gate)) {
    log(`gate=${gate} decision=would-reject reason=${code} -- ${rejectionText}`)
    observed?.push({ gate, reason: code, detail: rejectionText })
    return null
  }
  log(`gate=${gate} decision=reject reason=${code} -- ${rejectionText}`)
  return rejectionText
}

/* ---------------------------------------------------------------------------------------------
 * 同指纹重试计数：agent + prompt 完全相同才算同一次任务。
 * 第 3 次起拒绝，防止模型对同一个失败任务无限重派（实测过 empty-reply 后原样重派的场景）。
 * 30 分钟过期：用户改完模型/环境后仍能再试。
 * ------------------------------------------------------------------------------------------- */
const dispatchFingerprints = new Map()
const FINGERPRINT_TTL_MS = 30 * 60 * 1000
const FINGERPRINT_MAX_ATTEMPTS = 3

function dispatchFingerprint(agent, text) {
  try {
    return createHash("sha1").update(`${agent}\u0000${text}`).digest("hex").slice(0, 16)
  } catch {
    return ""
  }
}

function pruneFingerprints(now) {
  for (const [key, record] of dispatchFingerprints) {
    if (now - Number(record?.lastAt ?? 0) > FINGERPRINT_TTL_MS) dispatchFingerprints.delete(key)
  }
}

/** 拒绝文本，或 null 表示放行。绝不抛。 */
function retryVerdict(event) {
  try {
    const agent = String(event?.input?.agent ?? "")
    const text = dispatchPromptText(event)
    if (!agent || !text) return null
    const now = Date.now()
    pruneFingerprints(now)
    const key = dispatchFingerprint(agent, text)
    const record = key ? dispatchFingerprints.get(key) : null
    if (!record) return null
    const attempts = Number(record.attempts ?? 0)
    if (attempts >= FINGERPRINT_MAX_ATTEMPTS) {
      return `同一任务（${agent}，指纹 ${key}）已重派 ${attempts} 次：改为改写任务、换 agent，或先查清失败原因。30 分钟后自动解除。`
    }
    return null
  } catch {
    return null
  }
}

/* ---------------------------------------------------------------------------------------------
 * 空回执不重派：worker 以 empty-reply 结束时（无 assistant 文本、无工具调用，实测是模型/宿主
 * 不可用的典型形态），模型往往原样重派同一片，白烧一轮。这里按 (parentSessionID, sliceId)
 * 打标记，让下一次同片派活直接被拒。30 分钟过期，改完模型/环境后仍能再试。
 * ------------------------------------------------------------------------------------------- */
const emptyReplySlices = new Map() // `${parentID}\u0000${sliceId}` -> { at, agent }

function emptyReplyKey(parentID, sliceId) {
  const parent = String(parentID ?? "").trim()
  const slice = String(sliceId ?? "").trim()
  if (!parent || !slice) return ""
  return `${parent}\u0000${slice}`
}

/** 记一次空回执。由 warnEmptyChildRun 调用。 */
function markEmptyReply(parentID, sliceId, agent) {
  try {
    const key = emptyReplyKey(parentID, sliceId)
    if (!key) return
    emptyReplySlices.set(key, { at: Date.now(), agent: String(agent ?? "") })
    log(`empty-reply marked: parent=${parentID} slice=${sliceId} agent=${agent || "?"} -- 原样重派会被拒绝`)
  } catch {
    /* 打标记失败不影响主流程 */
  }
}

/**
 * 拒绝文本，或 null。`locate` 是门链里那个惰性 locator（`planLocator(...)` 的返回值），
 * 片号从它定位到的那一行取 —— 与撞文件门 / 依赖门读的是同一份结果。
 */
function emptyReplyVerdict(event, locate) {
  try {
    const parent = String(event?.sessionID ?? "")
    const sliceId = String(locateRowPaths(locate).id ?? "")
    const key = emptyReplyKey(parent, sliceId)
    if (!key) return null
    const hit = emptyReplySlices.get(key)
    if (!hit) return null
    if (Date.now() - Number(hit.at ?? 0) > FINGERPRINT_TTL_MS) {
      emptyReplySlices.delete(key)
      return null
    }
    log(`gate=empty-reply decision=reject parent=${parent} slice=${sliceId} -- 上次同片空回执`)
    return `本片（${sliceId}）上一次以 empty-reply 结束：worker 没有任何输出（无 assistant 文本也无工具调用），通常意味着模型或宿主不可用。不要原样重派：先检查该 worker 的模型链（设置页 → Worker 模型），或改写任务描述再试。30 分钟后自动解除。`
  } catch {
    return null
  }
}

/** Test-only: 空回执标记的直接入口（打标记 / 改时间 / 清空 / 计数）。生产代码只用上面三个函数。 */
export const __emptyReplyForTest = {
  mark: (parentID, sliceId, agent) => markEmptyReply(parentID, sliceId, agent),
  age: (parentID, sliceId, at) => {
    const hit = emptyReplySlices.get(emptyReplyKey(parentID, sliceId))
    if (hit) hit.at = Number(at)
    return Boolean(hit)
  },
  clear: () => emptyReplySlices.clear(),
  size: () => emptyReplySlices.size,
}

/** 记一次派活。放行后才计。 */
function noteDispatchAttempt(event) {
  try {
    const agent = String(event?.input?.agent ?? "")
    const text = dispatchPromptText(event)
    if (!agent || !text) return
    const key = dispatchFingerprint(agent, text)
    if (!key) return
    const now = Date.now()
    const record = dispatchFingerprints.get(key) ?? { attempts: 0, lastAt: now }
    record.attempts = Number(record.attempts ?? 0) + 1
    record.lastAt = now
    dispatchFingerprints.set(key, record)
    if (record.attempts > 1) log(`dispatch retry: agent=${agent} fingerprint=${key} attempt=${record.attempts}`)
  } catch {
    /* 计数失败不影响派活 */
  }
}

/** 门链本体（不含统一前缀）：判定条件与顺序一字未改，前缀只在 `dispatchVerdict` 汇总处加。 */
function dispatchGateChain(event, base, locate, opts = {}) {
  const agent = String(event?.input?.agent ?? "")
  if (!agent.startsWith("rt-")) {
    return `subagent 只允许 rt-*（rt-advisor/rt-scout/rt-builder/rt-verifier），内置 general/explore 未授权。收到 ${agent || "(空)"}。`
  }
  const retryReject = retryVerdict(event)
  if (retryReject) return retryReject
  const tagReject = subagentTagVerdict(event)
  if (tagReject) return tagReject
  const locateSlice = typeof locate === "function" ? locate : planLocator(base, agent, event?.sessionID, dispatchPromptText(event))
  // 同片上一次空回执：原样重派直接被拒（不参与 observe 模式，与重试门同级——它判的是"这一轮会不会白烧"）。
  const emptyReject = emptyReplyVerdict(event, locateSlice)
  if (emptyReject) return emptyReject
  // #22 执行权门：实验开关下生效，不可被 observe 降级（gateDecision 仅对 OBSERVABLE_GATES 降级）。
  if (recoveryEnabled()) {
    const rightsReject = silently(() => executionRightsVerdict(event, locateSlice))
    if (rightsReject) return gateDecision("execution", "unconfirmed-stop", rightsReject)
  }
  const decision = (
    gateDecision("orch", "no-row", orchestrationVerdict(event, base, locateSlice), opts.observed) ??
    gateDecision("plan", "no-advisor-row", planGateVerdict(event, base, locateSlice), opts.observed) ??
    gateDecision("prompt", "missing-paths", promptGateVerdict(event), opts.observed) ??
    gateDecision("budget", "over-slice", budgetGateVerdict(event), opts.observed) ??
    gateDecision("file-clash", "inflight-overlap", fileClashVerdict(event, locateSlice, base), opts.observed) ??
    gateDecision("dep", "dep-pending", depGateVerdict(event, locateSlice), opts.observed) ??
    gateDecision("parallel", "cap-reached", parallelVerdict(event), opts.observed)
  )
  // preflight 走同一条链且 `dryRun: true`，它是只读的（不落 trail）：计数只记真正的派活。
  if (decision == null && !opts.dryRun) noteDispatchAttempt(event)
  return decision
}

/** A guidance string to reject the call with, or null to let it through. Never throws. */
export function routerExecutionPermission(sessionID, turn, currentTurn, decision) {
  if (typeof sessionID !== "string" || !sessionID || !Number.isSafeInteger(turn) || turn < 1 ||
      turn !== currentTurn || decision?.sessionID !== sessionID || decision?.turn !== turn) return false
  return decision.tier === "low" || decision.tier === "medium"
}

// Memory-only: restored routing state cannot establish that this process observed this turn.
const routerTurnDecisions = new Map()

function parseReadOnlyCommandChain(command) {
  const source = String(command ?? "").trim()
  if (!source || /[<>`\n\r]/.test(source) || /\$\s*\(/.test(source)) return null
  const parts = []
  let words = [], word = "", quote = "", started = false
  const flushWord = () => { if (started) words.push(word); word = ""; started = false }
  const flushPart = (operator) => { flushWord(); if (!words.length) return false; parts.push({ words, operator }); words = []; return true }
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i]
    if (quote) { if (char === quote) quote = ""; else word += char; started = true; continue }
    if (char === "'" || char === '"') { quote = char; started = true; continue }
    if (char === "\\") { if (i + 1 >= source.length) return null; word += source[++i]; started = true; continue }
    if (/\s/.test(char)) { flushWord(); continue }
    if (char === "&" || char === "|" || char === ";") {
      let operator = char
      if ((char === "&" || char === "|") && source[i + 1] === char) { operator += char; i += 1 }
      if (!["&&", ";", "|"].includes(operator) || !flushPart(operator)) return null
      continue
    }
    word += char; started = true
  }
  if (quote || !flushPart(null) || parts.at(-1)?.operator || parts.slice(0, -1).some((part) => !part.operator)) return null
  return parts
}

const gitReads = 'status diff log show rev-parse describe branch tag ls-files blame shortlog count-objects'.split(' ')
function readOnlyCommandChainAllowed(command, base, detail) {
  const parts = parseReadOnlyCommandChain(command)
  if (!parts) return false
  const commands = parts.map((part) => part.words)
  const describe = (i,why) => { detail.reason = `第 ${i+1} 段 ${commands[i][0]}：${why}` }
  const git = commands.some((words) => words[0]?.toLowerCase() === "git")
  if (git) {
    describe(commands.findIndex(w=>w[0].toLowerCase()==='git'), 'git 需单独执行')
    if (commands.length !== 1) return false
    describe(0, `仅允许只读参数与子命令 ${gitReads.join('、')}`)
    const words = commands[0]
    if (words.length < 2) return false
    // `git -C <dir> <subcommand>` 是只读的；-C 后的路径随便（只读不写）。
    let index = 1
    while (words[index] === "-C" || words[index] === "-c") {
      if (words.length <= index + 1) return false
      index += 2
    }
    const sub = String(words[index] ?? "").toLowerCase()
    if (!gitReads.includes(sub)) return false
    // branch/tag 不加参数才是只读；带 -d/-D/-m/--delete 等是写。
    if (sub === "branch" || sub === "tag") {
      const rest = words.slice(index + 1)
      if (rest.some((arg) => /^-(?:[a-zA-Z]*[dDmMcCfF]|.*delete|.*move|.*create|.*copy|.*force)/i.test(arg))) return false
      // 位置参数（分支名 / 标签名）是创建或改名；只有接在过滤开关后面才是只读。
      const takesValue = new Set(["--contains", "--no-contains", "--merged", "--no-merged", "--points-at", "--sort", "--format"])
      for (let k = 0; k < rest.length; k += 1) {
        if (rest[k].startsWith("-")) continue
        const previous = String(rest[k - 1] ?? "")
        if (takesValue.has(previous) || /^--(?:contains|no-contains|merged|no-merged|points-at|sort|format)=/.test(previous)) continue
        return false
      }
    }
  }
  const allowed = new Set([
    "ls", "grep", "head", "tail", "cat", "wc", "find", "pwd",
    // 2026-12-12：以下全是只读工具，误拒只会逼 router 改派 worker，纯增延迟。
    "echo", "diff", "file", "stat", "sort", "uniq", "cut", "tr",
    "nl", "basename", "dirname", "realpath", "which", "type", "sed",
  ])
  for (let i = 0; i < commands.length; i += 1) {
    const words = commands[i], executable = words[0].toLowerCase()
    describe(i, '命令名不能带路径')
    if (executable.includes("/") || executable.includes("\\")) return false
    if (executable === "cd") {
      describe(i,'只允许在链首使用 cd 会话内目录 && 只读命令')
      if (i !== 0 || parts[0].operator !== "&&" || words.length !== 2 || /[*?\[\]{}$]/.test(words[1])) return false
      const resolved = realpathLoose(words[1], base)
      if (!resolved || !isUnder(resolved, base)) return false
      try { if (!statSync(resolved).isDirectory()) return false } catch { return false }
      continue
    }
    if (executable === "git") continue
    if (!allowed.has(executable)) {
      describe(i, `不在清单（${[...allowed].join('、')}、git 只读子命令）`)
      return false
    }
    if (executable === "sed") {
      describe(i, '含原地修改、写入或执行操作')
      // 只允许打印类用法：禁 -i/--in-place（原地改写），禁 w/e 脚本命令（写文件/执行）。
      const args = words.slice(1)
      if (args.some((arg) => /^-(?:[a-zA-Z]*i|-[a-z-]*in-place)/.test(arg) || /^--in-place/.test(arg))) return false
      if (args.some((arg) => /(?:^|[\s;\/\d,])[we](?:\s|$)/i.test(arg))) return false
    }
    if (executable === 'find') describe(i,'含删除、执行或写入参数')
    if (executable === "find" && words.slice(1).some((arg) => /^-(?:delete|exec|ok|fprint)/i.test(arg))) return false
  }
  return true
}

function routerExecVerdict(tool, event, base) {
  if (tool === "shell") {
    const command = String(event?.input?.command ?? event?.args?.command ?? "").trim()
    const detail = { reason: '命令链格式或操作符不受支持' }
    if (!readOnlyCommandChainAllowed(command, base, detail)) return `router 只允许只读命令链。${detail.reason}；写文件或跑构建请派 rt-builder。`
    return null
  }
  if (tool === "edit" || tool === "patch") return null
  if (tool === "write") {
    if (!String(base ?? "")) return "router 无法解析工作区路径；请派 rt-builder 执行 write。"
    const paths = mutationPaths(event)
    if (!paths.length) return "router write 缺少目标路径；请补全路径，或派 rt-builder 执行。"
    for (const candidate of paths) {
      const target = ledgerTarget(base, candidate)
      const ext = target.resolved.split(".").pop()?.toLowerCase() ?? ""
      const protectedPath = normalizePath(target.resolved).split("/").some((part) =>
        ["agents", "commands", "skills", "plugin", ".git", "node_modules"].includes(part.toLowerCase()),
      )
      if (!new Set(["md", "txt", "json", "jsonl", "csv", "log", "svg", "html"]).has(ext) || protectedPath || existsSync(target.resolved)) {
        const isLedger = ledgerRoots(base).some((root) => isUnder(target.resolved, root))
        return `router 仅可新建非受保护目录中的指定文本文件；拒绝写入 ${candidate}。${isLedger ? "账本已存在时请用 edit 局部修改。" : "修改或覆盖请派 rt-builder。"}`
      }
      const canonical = canonicalPath(target.resolved)
      const clash = Array.from(inflight.values()).some((record) =>
        record?.released !== true && Array.isArray(record?.rowPaths) && record.rowPaths.some((path) => {
          const declared = isAbsolute(path) ? path : resolve(base, path)
          return canonicalPath(declared) === canonical
        }),
      )
      if (clash) return `router 拒绝写入 ${candidate}：该路径已由在飞 worker 声明，避免并发冲突；请等待 worker 完成。`
    }
    return null
  }
  return null
}

function routerGateVerdict(tool, event, base, locate, allowed = false) {
  return wrapRejection(routerGateChain(tool, event, base, locate, allowed), tool)
}

/** 门本体（越界写 / 账本作用域 / 账本破坏性写 / shell / websearch / subagent 门链）：条件一字未改。 */
function routerExecMode() {
  return String(process.env.ROUTER_KIT_T_EXEC_MODE ?? "inherit").trim().toLowerCase()
}

function routerGateChain(tool, event, base, locate, allowed = false) {
  if (tool === "subagent") return dispatchVerdict(event, base, locate)
  const execMode = routerExecMode()
  if ((EDIT_TOOLS.has(tool) || tool === "apply_patch") && String(base ?? "") !== "") {
    const rawID = String(event?.sessionID ?? "").trim()
    const id = ledgerId(rawID)
    const candidates = mutationPaths(event)
    const routerDir = `${ledgerBasePath(base)}/.router`
    const ledgerRoot = canonicalPath(realpathLoose(routerDir, base) ?? routerDir)
    const touchesLedger = candidates.some((p) => isUnder(canonicalPath(realpathLoose(p, base) ?? normalizePath(p)), ledgerRoot))
    if (touchesLedger && rawID && (id !== rawID || id === "." || id === "..")) {
      return `会话身份不安全，拒绝写账本：${rawID}；请使用明确的会话账本目标。`
    }
    if (confirmedRootRouters.has(rawID) && !sessionParentCache.has(rawID)) redirectLegacyLedgerPath(tool, event, base)
    const scoped = ledgerScopeVerdict(base, rawID, mutationPaths(event))
    if (scoped) return scoped.rejection
    const guarded = touchesLedger ? ledgerGuardVerdict(base, tool, event) : null
    if (guarded) return guarded
  }
  if (execMode !== "op" && execMode !== "tier") return null
  if (execMode !== "tier" && tool === "shell") {
    return routerExecVerdict(tool, event, base)
  }
  if (EDIT_TOOLS.has(tool)) {
    if (String(base ?? "") === "") {
      // 拿不到会话目录：相对路径无从解析，绝对路径又没有可比的根。以前这里放行（fail-open），
      // 而 base 恒空（读错字段）时那等于门根本没装——所以现在改为拒绝，并给出临时放行的开关。
      const paths = mutationPaths(event).join(", ") || "(unresolved)"
      log(
        `router gate: no session directory -- refusing ${tool} of ${paths} session=${String(event?.sessionID ?? "")}`,
      )
      return NO_SESSION_DIR_REJECTION
    }
    let outside = null
    for (const candidate of mutationPaths(event)) {
      const target = ledgerTarget(base, candidate)
      const inside = execMode === "tier"
        ? target.inside
        : ledgerRoots(base).some((root) => isUnder(target.resolved, root))
      if (inside) continue
      outside = { path: candidate, resolved: target.resolved, reason: target.reason }
      break
    }
    if (outside && (execMode !== "tier" || !allowed)) {
      log(
        `router gate: edit/write/patch outside the ledger -- ${outside.path} -> ${outside.resolved} reason=${outside.reason}`,
      )
      return `router 无落盘权限：只能写 .router/**（自己的账本和留痕）。要改 ${outside.path}（解析为 ${outside.resolved}）或其它文件，派 rt-builder；只读定位派 rt-scout。`
    }
    return null
  }
  if (tool === "shell") {
    if (allowed) return null
    return "router 无 shell：跑命令的活派 rt-builder（只读取证派 rt-scout，验收派 rt-verifier）。"
  }
  if (tool === "websearch") {
    return "router 无 websearch：检索、查文档/issue 派 rt-scout。"
  }
  if (tool === "subagent") return dispatchVerdict(event, base, locate)
  return null
}

/**
 * Test-only: drop the cached catalog and the residue-cleanup throttle so a test can exercise the
 * first-call timeout and the sweep deterministically. No-op in production -- the catalog cache and
 * the throttle are meant to live for the whole process.
 */
export function __resetForTest() {
  __resetWarnOnceForTest()
  routerTurnDecisions.clear()
  catalogPromise = null
  lastCleanupAt = 0
  probeCache.clear()
  probeInflight.clear()
  agentBoundRefs.clear()
  repairCounts.clear()
  repairRunning.clear()
  agentSelectionByContext = new WeakMap()
  modelNoticesByContext = new WeakMap()
  for (const ctx of pendingRetries.keys()) cancelPendingRetry(ctx)
  inflight.clear()
  taskAttempts.clear()
  dispatchBaselines.clear()
  stateCache = { stamp: "", rows: null }
  stateParseCount = 0
  // 配置与角色表的内存态都是整进程的；测试每个用例自己喂 storage，不清会让上一组的配置 / 角色
  // 漏进下一组（"storage 为空"那条路径也就永远测不到）。
  runtimeConfig = null
  runtimeRoleMap = null
  idleNotifyPending.clear()
  parentNotices = new WeakMap()
  staleNotifier = null
  sessionCtx = null
  sessionDirCache.clear()
  sessionParentCache.clear()
  confirmedRootRouters.clear()
  selfPlanIdentity.generation += 1
  selfPlanIdentity.pending = ""
  selfPlanIdentity.sessionID = ""
  selfPlanIdentity.confirmed = false
  dispatchFingerprints.clear()
  emptyReplySlices.clear()
  // 宿主 provider 运行时缓存是整进程的（生产里就不该清）。测试每个用例都 boot 一个新实例，
  // 留着它会让上一个用例 warm 出来的 baseURL / apiKey 漏进下一个用例（例如 baseURL 缺失的
  // 用例照样发出请求），所以这里连 TTL 标记一起复位。
  providerRuntimeCache.clear()
  providerRuntimeFullWarmAt = 0
  ctxDumpDone = false
  if (inflightTimer) clearInterval(inflightTimer)
  inflightTimer = null
  // #23：清理重启对账/修订占位与去重表（模拟重启可复用同目录旧账本）。
  restartPendingLedgers.clear()
  restartReconcileStates = new WeakMap()
  restartRetry = new Set()
}

/** Test-only: 清掉内存态配置与角色表，让下一个用例能测"storage 为空"的路径。 */
export function __resetConfigForTest() {
  runtimeConfig = null
  runtimeRoleMap = null
}

export const __configForTest = Object.freeze({
  toolTrunc: toolResultLimit,
  compactRatio,
  segmentRatio,
  aggressiveEnabled,
  normalizeConfig,
})

/** Test-only: run the stale sweep now (the production timer is on a 60 s beat). */
export function __sweepInflightForTest(base) {
  sweepInflight()
}

/** Test-only: live in-flight count for one session, dead records already swept. */
export function __inflightCountForTest(sessionID) {
  return inflightCount(sessionID)
}

/** Test-only: seed a declared in-flight path and exercise the router's write verdict. */
export function __routerWriteClashForTest(base, path) {
  inflight.set("test-inflight-path", { rowPaths: [path] })
  return routerExecVerdict("write", { tool: "write", input: { path } }, base)
}

/** Test-only: exercise the advisory edit preflight without changing the hard permission gate. */
export function __editPrecheckForTest(path, oldString, base) {
  return ledgerEditPrecheck({ tool: "edit", input: { path, oldString } }, base)
}

/** Test-only: 「可改文件」清单解析（派活 prompt + 项目根 -> 绝对路径数组）。 */
export function __baselineParseForTest(prompt, base) {
  return parseDeclaredPaths(prompt, base)
}

/** Test-only: 读一份基线（按 callId 或子会话 id），没记过返回 null。 */
export function __baselineEntryForTest(key) {
  const entry = dispatchBaselines.get(String(key ?? ""))
  if (!entry) return null
  return {
    paths: [...entry.paths],
    at: entry.at,
    conflictWith: entry.conflictWith ?? "",
    snapshot: Object.fromEntries([...entry.snapshot].map(([path, value]) => [path, value.content])),
  }
}

/** Test-only: 直接把基线写进去（跳过派活），用来单独验写入侧判定。 */
export function __baselineSeedForTest(key, paths, at = Date.now()) {
  const declared = (Array.isArray(paths) ? paths : []).map((p) => String(p ?? ""))
  dispatchBaselines.set(String(key ?? ""), {
    paths: new Set(declared.map((p) => canonicalPath(p))),
    snapshot: snapshotBaseline(declared),
    at,
    conflictWith: "",
    version: 0,
    pendings: new Map(),
  })
  return dispatchBaselines.get(String(key ?? "")) ? true : false
}

/** Test-only: 直接跑一次写入侧检测（不经过整条钩子链），返回事件本身。 */
export function __baselineHookForTest(ctx, event) {
  baselineWriteHook(ctx, event)
  return event
}

/** Test-only: 生效的 worker 并发上限（0 = 不设上限），用来验三级读取（设置 > env > 默认 4）。 */
export function __maxParallelForTest() {
  return maxParallel()
}

/** Test-only: 判死阈值（毫秒），用来验「随预算与 upstream 走」这条算术。 */
export function __deadMsForTest(budgetMin, upstreamMin) {
  return inflightDeadMs({ budgetMin }, upstreamMin === undefined ? upstreamMinutes() : upstreamMin)
}

/** Test-only: 提醒阈值（毫秒），用来验「判死 − 1 封顶、且必须 > 预算」这条算术。 */
export function __notifyMsForTest(budgetMin, upstreamMin) {
  const record = { budgetMin }
  const upstream = upstreamMin === undefined ? upstreamMinutes() : upstreamMin
  return inflightStaleNotifyMs(record, upstream)
}

/** Test-only: 真实解析状态文件的次数（用来钉"同一轮不重复读盘"）。 */
export function __stateParseCountForTest() {
  return stateParseCount
}

/** Test-only: 恢复在飞记录的起始时间（把墙钟与单调时钟一起往前拨）。 */
export function __backdateInflightForTest(sessionID, ms) {
  const parent = String(sessionID ?? "")
  let touched = 0
  for (const record of inflight.values()) {
    if (String(record?.parentSessionID ?? "") !== parent) continue
    record.at = Number(record.at) - Number(ms)
    record.startedAt = Number(record.startedAt ?? record.at) - Number(ms)
    // 判死/巡检只认单调字段：拨墙钟不拨这个，测试就测不出"跑了很久"。
    record.atMono = Number(record.atMono ?? monoNow()) - Number(ms)
    record.startedMono = Number(record.startedMono ?? record.atMono) - Number(ms)
    if (record.released === true) record.releasedMono = Number(record.releasedMono) - Number(ms)
    touched += 1
  }
  return touched
}

/** Test-only: 某父会话下每条在飞记录的浅拷贝（看 childSessionID / pending 补全到哪一步）。 */
export function __inflightSnapshotForTest(sessionID) {
  const parent = String(sessionID ?? "")
  const rows = []
  for (const record of inflight.values()) {
    if (String(record?.parentSessionID ?? "") !== parent) continue
    rows.push({ ...record })
  }
  return rows
}

/** Test-only: 换掉超时提醒的注入通道（传 null 恢复走 ctx.session.synthetic）。 */
export function __setStaleNotifierForTest(fn) {
  staleNotifier = typeof fn === "function" ? fn : null
}

/* --- Test-only：阶段 1 模型纯函数与唯一视图 --------------------------------------------------- */
export const __taskKeyForTest = taskKeyOf
export const __dispatchStateForTest = dispatchState
export const __deriveTaskStateForTest = deriveTaskState

/** 唯一视图：与 `router_inflight` 读的是同一份（账本行 + inflight 记录）。 */
export function __orchestrationViewForTest(base, sessionID) {
  return buildOrchestrationView(base, sessionID)
}

/** Test-only: 当前代次表里的尝试号（验 attempt 自增与代次不串台）。 */
export function __taskAttemptForTest(sessionID, taskKey) {
  return taskAttempts.get(`${String(sessionID ?? "")}|${String(taskKey ?? "")}`)?.attempt ?? 0
}

/** Test-only: 等所有已发出的 idle 结束通知落地（不看计时器，避免 flaky）。 */
export async function __settleIdleNotifyForTest() {
  while (idleNotifyPending.size) await Promise.allSettled([...idleNotifyPending])
}

/** Test-only: 通知正文（slice 为空时回落 agent），用来钉文案与"用时 1 位小数"的格式。 */
export function __idleNotifyTextForTest(record, now) {
  return idleNotifyText(record, now === undefined ? Date.now() : now)
}

/** Test-only: 直接塞 ctx，验默认注入通道；传 null 清掉。 */
export function __setSessionCtxForTest(ctx) {
  sessionCtx = ctx ?? null
}

/** Test-only: the shared rotation every log above uses, so its bounds can be checked directly. */
export function __rotateLogForTest(path, maxBytes) {
  return rotateLog(path, maxBytes)
}

/* --- 代写（proxy write/edit）-------------------------------------------------------------------
 * 现象：router 想 `edit package.json`，门的结论是"无落盘权限"，throw 出来的普通 Error 在桌面端是
 * 一张红卡；模型于是空转一轮，才改口"派一片做掉"。纯文本单文件写入本来就是它自己该干的事，红卡
 * 只是噪音。这里把这类写入**由插件直接落盘**，再把这次工具调用改写成哨兵工具 `ledger_ack`，模型
 * 收到的就是"已写好（路径/字节数）"。
 *
 * 宿主实测（P0.5）：`execute.before` 只回写 `payload.tool` / `payload.input`，handler 返回值被丢弃；
 * handler 一 throw 就中断整条链、并且这次调用报错。所以本 handler 只改 event、永不外抛，且必须注
 * 册在硬闸**之前**——硬闸用 throw 拒绝，抛完后面的钩子再也看不到这笔写入。
 *
 * 边界（有意收窄，不是"放行一切"）：
 *   · 只认 write / edit，只认白名单扩展名、单文件、≤256KB、且解析后落在会话目录内；
 *   · `.router/**`（含会话账本）一律交回门：作用域、账本覆盖保护、root 账本重定向都在门里；
 *   · worker（rt-*）与其他 agent 完全不碰：它们的写盘路径一点没变。
 * ------------------------------------------------------------------------------------------- */

/** 会话账本目录：`<base>/.router/sessions/<sid>`（base 不可解析时返回 ""）。 */
function proxyLedgerDir(base, sessionID) {
  if (String(base ?? "") === "") return ""
  const root = ledgerRoots(base)[0]
  if (!root) return ""
  return join(root, "sessions", String(sessionID ?? "unknown").replace(/[^A-Za-z0-9._-]/g, "_"))
}

/** 备份：覆盖前把原文件复制到 .router/sessions/<sid>/bak/ 下。失败不阻断。 */
function proxyBackup(base, sessionID, resolvedPath) {
  try {
    const sessionDir = proxyLedgerDir(base, sessionID)
    if (!sessionDir) return
    const dir = join(sessionDir, "bak")
    mkdirSync(dir, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, "-")
    copyFileSync(resolvedPath, join(dir, `${basename(resolvedPath)}.${stamp}`))
  } catch {
    /* 备份失败不阻断：代写本身仍有审计兜底 */
  }
}

/** 原子写：先写 .tmp 再 rename，避免半截文件被下一次 read 读到。 */
function proxyWriteAtomic(resolvedPath, content) {
  const tmp = `${resolvedPath}.proxy-tmp`
  mkdirSync(dirname(resolvedPath), { recursive: true })
  writeFileSync(tmp, content, "utf8")
  renameSync(tmp, resolvedPath)
}

/** 审计：每次代写一行 JSON（一行一次，方便直接 grep 谁替模型写了什么）。 */
function proxyAudit(base, sessionID, record) {
  try {
    const sessionDir = proxyLedgerDir(base, sessionID)
    if (!sessionDir) return
    mkdirSync(sessionDir, { recursive: true })
    appendFileSync(join(sessionDir, "proxy.log"), `${JSON.stringify({ ts: new Date().toISOString(), ...record })}\n`, "utf8")
  } catch {
    /* 审计失败不阻断 */
  }
}

/**
 * 这笔调用要写的那个文件：只认"恰好一个"指路字段。
 *
 * 同一调用里同时出现 `path` / `filePath`（门的 mutationPaths 会全收）意味着判的路径和真正写的
 * 文件可能不是同一个——这种歧义交给门，代写不猜。
 */
function proxyTargetPath(input) {
  const seen = new Set()
  const paths = []
  for (const key of MUTATION_PATH_KEYS) {
    const raw = input?.[key]
    if (typeof raw !== "string" || raw.trim() === "") continue
    const canonical = canonicalPath(raw)
    if (seen.has(canonical)) continue
    seen.add(canonical)
    paths.push(raw)
  }
  return paths.length === 1 ? paths[0] : ""
}

/** oldString 在 `text` 里出现几次（最多数到 2 就够判"是否唯一"）。 */
function proxyCountHits(text, needle) {
  let hits = 0
  let from = 0
  for (;;) {
    const at = text.indexOf(needle, from)
    if (at < 0) break
    hits += 1
    from = at + needle.length
    if (hits > 1) break
  }
  return hits
}

/**
 * 代写 handler。**绝不外抛**：一次异常会中断整条 execute.before 链，并让这次工具调用报错，
 * 连带把排在后面的插件全部跳过。任何看不懂的形状都原样放行，由门按它自己的逻辑处理。
 */
function proxyWriteHook(ctx, event) {
  let base = ""
  let sessionID = ""
  try {
    if (!proxyAckReady) return
    if (String(event?.agent ?? "") !== ROUTER_GATE_AGENT) return
    const tool = String(event?.tool ?? "")
    if (tool !== "write" && tool !== "edit") return
    const input = event?.input
    if (!input || typeof input !== "object") return
    const target = proxyTargetPath(input)
    if (!target) return
    base = gateBase(ctx, event)
    if (!base) return
    sessionID = String(event?.sessionID ?? "")
    // 与门用同一个解析器：`..`、符号链接、junction 在这里被折叠掉，代写和门看到的必须是同一个文件。
    const resolved = realpathLoose(target, base)
    if (!resolved) return
    // 账本也走代写：唯一命中就代做，未命中给诊断而不是抛红卡。
    // 作用域**不是** ledgerRoots（那是 `<base>/.router`，包含所有会话的账本）——别人的账本落下去会被
    // 门的 `ledgerScopeVerdict` 拒，所以这里只认本会话自己的目录 `<base>/.router/sessions/<id>`。
    const id = ledgerId(sessionID)
    if (id !== sessionID.trim() || id === "." || id === "..") return
    const sessionLedger = id === "" ? null : realpathLoose(`${ledgerBasePath(base)}/.router/sessions/${id}`, base)
    const ownLedger = Boolean(sessionLedger) && isUnder(resolved, sessionLedger)
    const insideLedger = ledgerRoots(base).some((root) => isUnder(resolved, root))
    // `.router` 字样出现在字面路径里、落点却不是本会话账本 —— 交给门：账本作用域、root 账本重定向，
    // 以及 `.router/escape/x` 这种 junction 只有门会解引用后按真实位置判，代写不许在这条边上抢先落盘。
    if (!ownLedger && (insideLedger || normalizePath(target).toLowerCase().split("/").includes(".router"))) return
    // write 整文件覆盖会冲掉账本的表：本会话账本交给门（覆盖保护 / 归档 / 大幅覆盖判定都在那儿）。
    if (tool === "write" && ownLedger) return
    // 账本 edit 也不能绕过"不能删空"：门里的这条判据照用，真拒就交给门抛它自己的话。
    if (ownLedger && ledgerGuardVerdict(base, tool, event)) return
    const baseReal = realpathLoose(base, base)
    if (!baseReal || !isUnder(resolved, baseReal)) {
      log(`proxy: skip ${resolved} (outside the session directory)`)
      return
    }
    if (!PROXY_EXT.has(`.${extOf(resolved)}`)) return

    if (tool === "write") {
      const text = input.content
      // 缺 content 不是"写个空文件"：那是把模型的一次参数错误变成静默清空文件。
      if (typeof text !== "string") return
      const bytes = Buffer.byteLength(text, "utf8")
      if (bytes > PROXY_MAX_BYTES) {
        log(`proxy: skip write ${resolved} (${bytes} bytes > ${PROXY_MAX_BYTES})`)
        return
      }
      const existed = existsSync(resolved)
      if (existed) proxyBackup(base, sessionID, resolved)
      proxyWriteAtomic(resolved, text)
      proxyAudit(base, sessionID, { tool: "write", callID:event.id, agent: ROUTER_GATE_AGENT, ok: true, path: resolved, bytes, existed })
      event.tool = PROXY_ACK_TOOL
      event.input = {
        ok: true,
        originalTool:'write',
        path: resolved,
        bytes,
        note: `已由插件代写：${resolved}（${bytes} 字节${existed ? "，原文件已备份" : ""}）。不需要再次调用 write，也不要再派 worker。`,
      }
      return
    }

    // edit：oldString 必须唯一命中（除非调用方显式 replaceAll）。
    const oldString = typeof input.oldString === "string" ? input.oldString : ""
    const newString = typeof input.newString === "string" ? input.newString : ""
    if (!oldString) return
    let current = ""
    try {
      current = readFileSync(resolved, "utf8")
    } catch {
      return // 文件不存在（或读不了）：交给门与工具自己报
    }
    const replaceAll = input.replaceAll === true
    const hits = replaceAll ? current.split(oldString).length - 1 : proxyCountHits(current, oldString)
    if (hits === 0 || (hits > 1 && !replaceAll)) {
      // proxyCountHits 数到 2 就停（判"是否唯一"够用）；诊断里要真实处数，这里重新数全。
      const total = hits === 0 ? 0 : current.split(oldString).length - 1
      proxyAudit(base, sessionID, { tool: "edit", agent: ROUTER_GATE_AGENT, ok: false, path: resolved, hits: total })
      event.tool = PROXY_ACK_TOOL
      event.input = {
        ok: false,
        originalTool:'edit',
        path: resolved,
        note: "文件未被修改。",
        reason: total === 0
          ? editMissHint(current, oldString)
          : editMultiHint(total),
      }
      return
    }
    proxyBackup(base, sessionID, resolved)
    const next = replaceAll
      ? current.split(oldString).join(newString)
      : (() => {
          const at = current.indexOf(oldString)
          return `${current.slice(0, at)}${newString}${current.slice(at + oldString.length)}`
        })()
    proxyWriteAtomic(resolved, next)
    proxyAudit(base, sessionID, { tool: "edit", callID:event.id, agent: ROUTER_GATE_AGENT, ok: true, path: resolved, hits })
    event.tool = PROXY_ACK_TOOL
    event.input = {
      ok: true,
      originalTool:'edit',
      path: resolved,
      note: `已由插件代做替换：${resolved}（命中 ${hits} 处${hits > 1 ? "，全部替换" : ""}）。不需要再次调用 edit。`,
    }
  } catch (error) {
    // 约束：绝不外抛。放行原调用，由硬闸按它自己的逻辑处理。
    try {
      proxyAudit(base, sessionID, { tool: String(event?.tool ?? ""), error: message(error) })
    } catch {
      /* 审计也不能抛 */
    }
  }
}

/**
 * 哨兵工具 `ledger_ack`：宿主在执行前按（被改写后的）工具名重查工具定义，所以它不仅是个名字，
 * 必须真的在注册表里。没有 output schema，因此 execute 返回字符串。
 *
 * 名字用下划线不带点：工具名会被推到 provider 的函数名上（合法字符只有 `[A-Za-z0-9_-]`），
 * 本机实测注册带点的名字后，模型侧目录里出现的就是 `ledger_ack`。只注册一个下划线名，则"注册键"
 * 和"provider 名"是同一个字符串，改写后按哪个查都命中；同时注册带点别名反而可能在 provider 侧
 * 撞成两个同名函数。
 */
async function registerProxyAckTool(ctx) {
  if (typeof ctx?.tool?.transform !== "function") return
  try {
    await ctx.tool.transform((editor) => {
      if (typeof editor?.add !== "function") return
      editor.add({
        name: PROXY_ACK_TOOL,
        description:
          "插件内部回执：显示代写或预检结果，无写入副作用。不要直接调用。",
        input: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            path: { type: "string" },
            bytes: { type: "number" },
            note: { type: "string" },
            reason: { type: "string" },
            rejected: { type: "boolean" },
            gate: { type: "boolean" },
            originalTool: { type: "string" },
          },
          additionalProperties: true,
        },
        execute: async ({ ok, reason, note, rejected, gate, originalTool }) => {
          // 门拒软落地（方案一）：rejected:true 时把拒绝原因原文交回去，不叠「未修改文件：」也不报成功。
          if (rejected === true) {
            return {
              content: reason || note || '未收到有效回执',
              metadata: { ok: false, rejected: true, gate: gate === true, originalTool: String(originalTool ?? '') },
            }
          }
          return {
            content: ok === true ? (note || '操作已完成') : `未修改文件：${reason || note || '未收到有效回执'}`,
            metadata: { ok: ok === true },
          }
        },
      })
      proxyAckContexts.add(ctx)
      proxyAckReady = true
    })
    log("proxy: ledger_ack tool registered")
  } catch (error) {
    log(`proxy: ledger_ack registration failed (${message(error)})`)
  }
}

/* --- router 门软拒绝（方案一） ------------------------------------------------------------------
 * 宿主 execute.before 里 throw 出的普通 Error 被分类成 unknown，桌面端只画一张红卡；而被拦下来的
 * 调用本来就没碰过文件。于是门拒改写成一次 ledger_ack 回执：宿主按改写后的工具名重查定义，这次
 * 调用照常成功结束，卡片里就是拒绝原因原文，文件不动；session-status 仍按 gate 记一条 issue。
 * `ROUTER_KIT_T_SOFT_REJECT=0` 或哨兵工具没注册上时回退到原来的 throw。
 * 函数声明会提升（在 registerProxyAckTool 之前也能调）；GATE_REJECT_PREFIXES 是模块级 const，
 * 在模块求值阶段就绪，钩子触发时早已存在。 */
function gateSoftRejectEnabled(ctx) {
  return String(process.env.ROUTER_KIT_T_SOFT_REJECT ?? "").trim() !== "0" && !!ctx && proxyAckContexts.has(ctx)
}

/** wrapRejection 产出的四种前缀：routerGateVerdict 的文本已带其一，不能再叠一层（wrapRejection 对非 subagent 不幂等）。 */
const GATE_REJECT_PREFIXES = [
  REJECTION_PREFIX,
  "未执行命令（门拒绝）：",
  "未修改文件（门拒绝）：",
  "未执行（门拒绝）：",
]

function ensureGatePrefix(text, tool) {
  const t = typeof text === "string" ? text : String(text ?? "")
  if (GATE_REJECT_PREFIXES.some((prefix) => t.startsWith(prefix))) return t
  return wrapRejection(t, tool)
}

/** 门拒软落地：原始工具名与拒绝原因搬进 ledger_ack 入参（原 input.path / filePath 留作留痕目标）。 */
function softRejectGate(event, tool, rejection) {
  const originalTool = String(tool || event.tool || "")
  const finalText = ensureGatePrefix(rejection, originalTool)
  const originalPath = event.input?.path ?? event.input?.filePath
  event.tool = PROXY_ACK_TOOL
  event.input = {
    ok: false,
    rejected: true,
    gate: true,
    originalTool,
    reason: finalText,
    note: finalText,
    ...(originalPath ? { path: originalPath } : {}),
  }
  return finalText
}

/** 注册代写钩子。必须排在 registerRouterGate 之前（见上方边界说明）。 */
async function registerProxyWrite(ctx) {
  if (typeof ctx?.tool?.hook !== "function") return
  // 热重载会重跑 setup：只对同一个 ctx 去重（subagentWrapOwner 同思路）。
  const key = Symbol.for("router-kit-t.proxy.registered")
  if (globalThis[key] === ctx) return
  try {
    await ctx.tool.hook("execute.before", (event) => {
      const before = event.tool
      proxyWriteHook(ctx, event)
      const status = statusByContext.get(ctx)
      if (event.tool === PROXY_ACK_TOOL && before !== PROXY_ACK_TOOL && event.input?.ok && event.id) {
        // 只信代写钩子自己确认的事实，不能信直接调用内部工具时传来的 ok。
        status?.wrote(event.sessionID,event.id,before,event.input.path)
      }
    })
    // 并发写守卫：与代写互不干扰（代写只看 router，基线只看 worker），排在硬闸之前即可。
    await ctx.tool.hook("execute.before", (event) => baselineWriteHook(ctx, event))
    globalThis[key] = ctx
    log("hook registered: execute.before (proxy write/edit)")
    log("hook registered: execute.before (baseline write guard)")
  } catch (error) {
    log(`proxy write registration failed (${message(error)})`)
  }
}

/**
 * Register the router permission gate (execute.before). This is independent of the routing mode:
 * The prompt / model.resolve hooks and this gate are independent -- the static
 * deny rules it replaced are already gone from agents/router.md, so skipping it under `off` would
 * leave the router agent with no out-of-scope guard at all. Guarded on ctx.tool.hook being present:
 * a host or harness without it simply skips the gate. Fail-open: a missing event.agent, an
 * unexpected rule-evaluation error, or anything non-expected lets the call through (one warning)
 * rather than blocking the router from writing its own ledger. The one deliberate exception is an
 * unresolvable session directory: that is REFUSED (see NO_SESSION_DIR_REJECTION) because an empty
 * base means the gate has nothing to compare against, and silently passing there is how the
 * wrong-field bug stayed invisible.
 */
async function registerRouterGate(ctx) {
  if (typeof ctx?.tool?.hook !== "function") return
  try {
    await ctx.tool.hook("execute.before", (event) => {
      const agent = String(event?.agent ?? "")
      if (agent !== ROUTER_GATE_AGENT) {
        // 普通会话 / worker 不受 router 的写盘门约束，但项目级根账本（.router/todo.md、plan.md）
        // 只属于 router：子会话写它会把编排表覆盖掉，所以这一条对 worker 也拦。同步判定——门的
        // handler 必须同步，parentID 由 `prompt` 钩子的预热缓存放进来。
        const workerRejection = workerLedgerVerdict(ctx, event)
        if (workerRejection) {
          statusByContext.get(ctx)?.fail({...event,error:workerRejection},{gate:true})
          throw new Error(workerRejection)
        }
        if (agent.startsWith('rt-') && proxyAckReady && (event.tool==='patch' || event.tool==='apply_patch')) {
          const reason=ledgerEditPrecheck(event,gateBase(ctx,event))
          if(reason) {
            const sessionID=inflight.get(event.sessionID)?.parentSessionID || event.sessionID
            if(event.id) statusByContext.get(ctx)?.fail({...event,sessionID,originSession:event.sessionID,error:reason})
            event.input={ok:false,reason,originalTool:event.tool}
            event.tool=PROXY_ACK_TOOL
          }
        }
        return
      }
      const tool = String(event?.tool ?? "")
      // 留痕先写、独立于裁决：subagent 派活记一行，拦截行为不因它改变（关掉整门也照写）。
      if (tool === "subagent") recordDispatch(event)
      // 一次性 ctx 探针（默认关闭）：在裁决之前把宿主真实字段写下来，供"base 为什么空"定论。
      dumpCtxOnce(ctx, event)
      // 包装体生效时钩子对 subagent 只能让路：这里一 throw 就发生在包装体之前，拒派又会变成一张
      // 红卡（本宿主 throw 出来的 Error 被分类成 unknown，桌面端只按 status==="error" 画）。
      // 留痕上面已经写完；裁决与在飞登记由包装体用同一套函数做。GATE=0 的在飞登记照旧留在钩子里
      // （包装体那时也不裁决，上限随之失效但账是全的，与改动前一致）。
      if (tool === "subagent" && subagentWrapActive && subagentWrapOwner === ctx) {
        if (String(process.env.ROUTER_KIT_T_GATE ?? "").trim() === "0") trackInflight(event, null, ctx)
        return
      }
      // ROUTER_KIT_T_GATE=0 整门关闭：只关裁决，上面这行留痕不受影响；在飞数照记（上限随之失效）。
      if (String(process.env.ROUTER_KIT_T_GATE ?? "").trim() === "0") {
        if (tool === "subagent") trackInflight(event, null, ctx)
        return
      }
      if (tool !== "subagent" && !EDIT_TOOLS.has(tool) && tool !== "apply_patch" && !["op", "tier"].includes(routerExecMode())) return
      let rejection = null
      let locate = null
      try {
        const base = gateBase(ctx, event)
        locate = planLocator(base, String(event?.input?.agent ?? ""), event?.sessionID, dispatchPromptText(event))
        const sessionID = typeof event?.sessionID === "string" ? event.sessionID : ""
        const currentTurn = sessions.get(sessionID)?.turn
        // execute.before has no stable turn field in the host event. The hook's session ID binds
        // it to the live session row; an explicit turn, when supplied, must match that row.
        const eventTurn = Number.isSafeInteger(event?.turn) ? event.turn : currentTurn
        const allowed = routerExecutionPermission(sessionID, eventTurn, currentTurn, routerTurnDecisions.get(sessionID))
        rejection = routerGateVerdict(tool, event, base, locate, allowed)
      } catch (error) {
        if (tool === "shell" || EDIT_TOOLS.has(tool)) {
          const reason = "router 档位无法确认：请改用 subagent 派 rt-builder 执行。"
          if (gateSoftRejectEnabled(ctx) && event.id) {
            // fail 必须在改写 event 之前：session-status 从 event.input.path / filePath 取 target。
            statusByContext.get(ctx)?.fail({ ...event, error: reason }, { gate: true })
            softRejectGate(event, tool, reason)
            return
          }
          throw new Error(reason)
        }
        warnOnce(`router-gate:${message(error)}`, `router gate: ${message(error)} -- passing the call through`)
        return
      }
      if (rejection) {
        if (gateSoftRejectEnabled(ctx) && event.id && (tool === "shell" || EDIT_TOOLS.has(tool))) {
          // fail 必须在改写 event 之前：session-status 从 event.input.path / filePath 取 target。
          statusByContext.get(ctx)?.fail({ ...event, error: rejection }, { gate: true })
          const text = softRejectGate(event, tool, rejection)
          log(`router gate: soft-rejected ${tool} session=${String(event.sessionID ?? "")} -- ${text}`)
          return
        }
        statusByContext.get(ctx)?.fail({...event,error:rejection},{gate:true})
        throw new Error(rejection)
      }
      if (tool === "edit" || tool === "patch" || tool === "apply_patch") {
        try {
          const precheck = ledgerEditPrecheck(event, gateBase(ctx, event))
          if (precheck && proxyAckReady) {
            // 诊断有价值，红卡没有：改成返回文本让模型自己修正，文件不动。
            if (event.id) statusByContext.get(ctx)?.fail({...event,error:precheck})
            event.tool = PROXY_ACK_TOOL
            event.input = { ok: false, reason: precheck, originalTool:tool, note: "文件未被修改。" }
            return
          }
        } catch {
          // 预检自身出错：保持原有放行行为
        }
      }
      // 只有真放行的派活才登记在飞：被拒的那一片没在跑，记进去会把上限撑爆。
      // locate 传下去复用门链里已经定位到的那一行（同一份读表结果，不再读盘）。
      if (tool === "subagent") trackInflight(event, locate, ctx)
    })
    log("hook registered: execute.before (router permission gate)")
  } catch (error) {
    log(`router gate registration failed (${message(error)})`)
  }
}

/* --- subagent 包装：拒派返回文本，而不是 throw ------------------------------------------------
 * 宿主 `execute.before` 的返回值被 SDK 丢掉（插件 shim 里 `then(()=>{})`，只认 throw），而 throw 出来
 * 的普通 Error 被分类成 {type:"unknown"}，桌面端只按 status==="error" 画一张红卡。于是把"拒派"从
 * 钩子挪进工具本身：同名重注册 `subagent`（工具注册表不查重，Map.set 覆盖），门拒时**返回**一段文本，
 * 这次调用照常成功结束，卡片里就是人话，子会话一个都不建。
 *
 * 探针结论（opencode-cli.exe，工具注册表 + 插件 shim）：
 *   · editor.get(name) 存在，返回原始定义（description / input / output / options / execute），
 *     插件 shim 还会把 execute 包成带 signal 的 Promise；
 *   · editor.add 允许省略 input，但省略后 schema 变成 `{}`、参数会被当多余字段拒掉——所以原样带走；
 *   · execute(input, context)，context 带 sessionID / agent / messageID / id（`agent` 是**调用方**的）；
 *   · 返回值必须是对象：声明了 output schema 却缺 output 会报 "did not return its declared output"，
 *     没声明 output 却带了 output 会报 "declared output without an output schema"，返回裸字符串直接炸
 *     （`"output" in r` 对字符串抛 TypeError）。所以包装体**不带走 output**，把原结果压成 {content, metadata}，
 *     content 原样透传（原工具本来就返回字符串数组，宿主 sC() 本来就吃这种形状）。
 *
 * 为什么钩子要让路：`execute.before` 先于工具执行，它一 throw 就轮不到包装体，所以 wrap 生效时钩子对
 * subagent 只留痕、不裁决不登记（见 registerRouterGate 里的分支）。ROUTER_KIT_T_SUBAGENT_WRAP=0 整个
 * 不注册，钩子照旧 throw，行为与改动前一致。
 * ------------------------------------------------------------------------------------------- */
let subagentWrapActive = false
/** 装上包装的那个 ctx：测试里同一模块会装多个假 ctx，只有它的钩子让路，避免串味。 */
let subagentWrapOwner = null

/** 原样透传一次成功派活的返回值：只补宿主认的形状，不碰内容。 */
function subagentWrapResult(result) {
  if (result && typeof result === "object") {
    const content =
      result.content !== undefined
        ? result.content
        : [{ type: "text", text: typeof result.output === "string" ? result.output : JSON.stringify(result.output ?? "") }]
    return result.metadata === undefined ? { content } : { content, metadata: result.metadata }
  }
  return { content: [{ type: "text", text: result === undefined || result === null ? "" : String(result) }] }
}

/** 包装体拿到的工具入参 + 调用上下文 -> 门前那种 event 形状（门链只读这几个字段）。 */
function subagentWrapEvent(input, callCtx) {
  const sessionID = String(callCtx?.sessionID ?? "")
  return {
    tool: "subagent",
    agent: ROUTER_GATE_AGENT,
    sessionID,
    id: String(callCtx?.id ?? ""),
    messageID: String(callCtx?.messageID ?? ""),
    input: {
      agent: String(input?.agent ?? ""),
      prompt: String(input?.prompt ?? ""),
      description: String(input?.description ?? ""),
    },
  }
}

/** 重注册用的工具定义：判定与钩子一字不差（同一个 dispatchVerdict / gateBase / planLocator）。 */
function subagentWrapDefinition(original, ctx) {
  let refreshQueue = Promise.resolve()
  const delegate = async (input, callCtx) => {
    if (!input?.sessionID && isKitAgentID(input?.agent) && ctx?.storage?.get && String(process.env.ROUTER_KIT_T_AGENT_MODELS ?? '').trim() !== '0') {
      const refresh = async () => {
        const revision = roleConfigRevision
        try {
          const stored = migrateRoleConfig(await withTimeout(Promise.resolve().then(() => ctx.storage.get('models.v1')), 200, 'dispatch models storage'))
          if (revision !== roleConfigRevision || !stored?.roles || typeof stored.roles !== 'object') return
          const signature = value => JSON.stringify(value?.roles ?? {})
          const storedSignature = signature(stored)
          if (storedSignature === signature(roleConfig) && agentBindingTransforms.get(ctx)?.confirmedSignature === storedSignature) {
            observeModelSelection(ctx, String(callCtx?.sessionID ?? ''), input.agent)
            return
          }
          const previous = roleConfig
          if (storedSignature !== signature(roleConfig)) installRoleConfig(stored)
          const installedRevision = roleConfigRevision
          const result = await bindAgentModels(ctx, 'dispatch refresh', null, String(callCtx?.sessionID ?? ''), input.agent)
          if (result === undefined && roleConfigRevision === installedRevision && previous !== roleConfig) installRoleConfig(previous)
          else if (result?.length === 0 && roleConfigRevision === installedRevision) {
            const binding = agentBindingTransforms.get(ctx)
            if (binding) binding.confirmedSignature = storedSignature
          }
        } catch (error) {
          log(`agent models: dispatch refresh failed (${message(error)})`)
        }
      }
      refreshQueue = refreshQueue.then(refresh, refresh)
      await refreshQueue
    }
    return subagentWrapResult(await original.execute(input, callCtx))
  }
  return {
    name: "subagent",
    description: original.description,
    // options 原样带走：内置 subagent 是 codemode:false，漏掉它会把它暴露进 Code Mode。
    options: original.options,
    input: original.input,
    execute: async (input, callCtx) => {
      const caller = String(callCtx?.agent ?? "")
      // 不是 router 的会话、或整门关掉：不裁决、不登记，与原工具逐字等价（worker 自己派活不受影响）。
      if (caller !== ROUTER_GATE_AGENT || String(process.env.ROUTER_KIT_T_GATE ?? "").trim() === "0") {
        return delegate(input, callCtx)
      }
      const event = subagentWrapEvent(input, callCtx)
      let rejection = null
      let locate = null
      try {
        const base = gateBase(ctx, event)
        locate = planLocator(base, event.input.agent, event.sessionID, dispatchPromptText(event))
        rejection = dispatchVerdict(event, base, locate)
      } catch (error) {
        // 门自己坏掉不许把一次派活变成失败：与钩子同一个 fail-open 口径（warnOnce 只喊一次）。
        warnOnce(`subagent-wrap:${message(error)}`, `subagent wrap: ${message(error)} -- passing the dispatch through`)
        return delegate(input, callCtx)
      }
      if (rejection) {
        // 不登记在飞：被拒的那一片没在跑，记进去会把并行上限撑爆。
        statusByContext.get(ctx)?.fail({...event,id:callCtx?.id,tool:'subagent',error:rejection},{gate:true})
        log(`subagent wrap: refused ${event.input.agent || "(empty)"} session=${event.sessionID} -- returned as text`)
        return { content: [{ type: "text", text: rejection }] }
      }
      // 记账失败不许升级成一次派活失败（钩子里它也在 try 之外，那时最多记一行日志）。
      try {
        trackInflight(event, locate, ctx)
      } catch (error) {
        log(`subagent wrap: inflight bookkeeping failed (${message(error)}) -- the dispatch still goes out`)
      }
      return delegate(input, callCtx)
    },
  }
}

/**
 * Register the `subagent` wrapper through `ctx.tool.transform`, right after the gate and for the same
 * reason it must exist independently of tier routing: it is what turns a refusal into returned text. If the host's
 * own `subagent` cannot be read yet (registry not populated), the wrap is skipped and the gate keeps
 * throwing -- the old behaviour, never a silently disabled gate.
 */
async function registerSubagentWrap(ctx) {
  if (String(process.env.ROUTER_KIT_T_SUBAGENT_WRAP ?? "").trim() === "0") {
    log("subagent wrap: disabled by ROUTER_KIT_T_SUBAGENT_WRAP=0 -- the gate keeps throwing")
    return
  }
  if (typeof ctx?.tool?.transform !== "function") {
    log("subagent wrap: ctx.tool.transform unavailable -- the gate keeps throwing")
    return
  }
  try {
    await ctx.tool.transform((editor) => {
      const original = typeof editor?.get === "function" ? editor.get("subagent") : undefined
      if (!original || typeof original.execute !== "function") {
        // 注册表里还没有内置 subagent：保持钩子 throw 的旧行为，下一次注册（重载）再试。
        subagentWrapActive = false
        subagentWrapOwner = null
        log("subagent wrap: the host's subagent is not in the registry -- keeping the throwing gate")
        return
      }
      editor.add(subagentWrapDefinition(original, ctx))
      subagentWrapActive = true
      subagentWrapOwner = ctx
      log("subagent wrap active: a refused dispatch now returns text instead of throwing")
    })
  } catch (error) {
    log(`subagent wrap registration failed (${message(error)}) -- the gate keeps throwing`)
  }
}

/**
 * Register the in-flight completion (`execute.after`) and the release (`experimental.idle`).
 *
 * `execute.after` fires when the tool resolves, and this host's `subagent` resolves immediately
 * with a child-session handle -- so it is a **registration** point, not a release point: it takes
 * the placeholder the gate laid down and re-keys it by the child session id.
 *
 * The release is `experimental.idle` on the child session: its turn ended and `background` is
 * empty. That hook is experimental, so it is never the only way out -- a host without it, or one
 * that stops firing it, is covered by the 60 s sweep plus the per-record dead line. And
 * ROUTER_KIT_T_IDLE_RELEASE=0 turns the idle path off entirely, leaving sweep-only accounting.
 *
 * The same edge sends the parent one notice that the slice ended (see `notifyIdleToParent`):
 * the host's `<background-result>` push is the router's only inbox and has been seen arriving as
 * a `cancelled` with no result, so the parent must not depend on it exclusively. Its own switch is
 * ROUTER_KIT_T_IDLE_NOTIFY, independent of ROUTER_KIT_T_IDLE_RELEASE.
 */
async function registerInflightCompletion(ctx) {
  if (typeof ctx?.tool?.hook === "function") {
    try {
      await ctx.tool.hook("execute.after", (event) => {
        try {
          // 连续补丁的已确认后像：在父会话映射前，用原始事件独立消费匹配的一次性 pending。
          consumeBaselinePatchAfter(event)
        } catch (error) {
          log(`baseline: patch after consume failed (${message(error)})`)
        }
        try {
          const status = statusByContext.get(ctx)
          const ack = event.tool === PROXY_ACK_TOOL ? event.input : null
          const written = status?.takeWrite(event.sessionID,event.id)
          const child = inflight.get(event.sessionID)
          const sessionID = child?.parentSessionID || event.sessionID
          if (event.status === 'error' || event.error || ack?.ok === false) {
            status?.fail({...event,sessionID,originSession:event.sessionID,tool:written?.tool || ack?.originalTool || event.tool,error:ack?.reason || event.error},
              {written:!!written,conflict:ack?.conflict===true,gate:ack?.gate===true})
          } else if (event.tool === 'patch' || event.tool === 'apply_patch') {
            status?.recover({...event,sessionID,originSession:event.sessionID})
          }
          if (child) {
            child.lastActivity = Date.now()
            child.lastTool = event.tool
            status?.changed(sessionID)
          } else if (event.tool === 'subagent' || ack || EDIT_TOOLS.has(event.tool)) status?.changed(sessionID)
        } catch { /* 诊断不能改变工具返回 */ }
        try {
          appendAutoProgress(ctx, event)
        } catch {
          // Checkpointing is strictly best-effort.
        }
        try {
          if (String(event?.tool ?? "") !== "subagent") return
          const record = completeInflight(event, ctx)
          if (!record) return
          log(
            `inflight complete: parent=${record.parentSessionID} child=${record.childSessionID} agent=${record.agent}`,
          )
        } catch (error) {
          log(`inflight complete failed (${message(error)}) -- the placeholder ages out on its dead line`)
        }
      })
      log("hook registered: execute.after (inflight complete)")
    } catch (error) {
      log(`inflight complete: execute.after unsupported (${message(error)}) -- placeholders fall back to the dead line`)
    }
  } else {
    log("inflight complete: ctx.tool.hook unavailable -- placeholders fall back to the dead line")
  }
  await registerIdleRelease(ctx)
}

/** Release records whose child session went idle. Fail-open; the 60 s sweep is the backstop. */
async function registerIdleRelease(ctx) {
  if (typeof ctx?.session?.hook !== "function") {
    log("inflight release: experimental.idle unavailable -- falling back to the 60 s sweep + dead line")
    return
  }
  try {
    const contextPending = new WeakSet()
    const handleIdle = (payload, expected = null) => {
      try {
        const sessionID = String(payload?.sessionID ?? payload?.sessionId ?? "").trim()
        if (!sessionID) {
          log("inflight release: idle payload without sessionID -- skipped")
          return
        }
        const current = inflight.get(sessionID)
        if ((expected && expected !== current) || backgroundMentions(payload?.background, sessionID)) {
          if (recoveryEnabled() && current && backgroundMentions(payload?.background, sessionID)) current.backgroundBlocked = true
          return
        }
        // #22 提交前复核 owner/记录对象/轮次：异步返回不得改写别人的或上一轮的记录。
        if (current && current.owner !== ctx) return
        if (current && (current.owner !== ctx || current.pending || current.released || current.completeState || (current.unknown && !(recoveryEnabled() && ["query-timeout", "lost", "revision-cancelled", "restart-restored"].includes(current.unknownReason))))) return
        if (current?.superseded) {
          // A bare host idle may return the old slot, but must not accept a receipt or touch its Task.
          if (!expected && !Array.isArray(payload?.messages) && !payload?.status && !payload?.result && !payload?.error && payload?.success == null && idleReleaseEnabled()) {
            releaseInflightByChild(sessionID, payload?.background)
          }
          return
        }
        if (!expected && !payload?.contextAttempted && !Array.isArray(payload?.messages) && typeof current?.owner?.session?.context === "function") {
          if (contextPending.has(current)) return
          contextPending.add(current)
          const pending = Promise.resolve().then(async () => {
            const result = await settleWithin(current.owner.session.context({ sessionID }), 1000)
            const messages = Array.isArray(result) ? result : result?.data
            handleIdle({ ...payload, ...(Array.isArray(messages) ? { messages, contextMessages: true } : {}), contextAttempted: true }, current)
          }).catch((error) => {
            log(`inflight complete context failed (${message(error)}) -- summary unavailable`)
            handleIdle({ ...payload, contextAttempted: true }, current)
          }).finally(() => { contextPending.delete(current); idleNotifyPending.delete(pending) })
          idleNotifyPending.add(pending)
          return
        }
        const shape = idleAssistantShape(payload)
        const evidence = current ? idleAssistantEvidence(shape) : null
        // 本轮候选 ID：只认严格晚于续派时刻的宿主时间戳；先收集用于校验，载荷通过校验后才写入
        // roundMessageIDs，被拒 payload 不得灌注该集合。
        const roundCandidates = new Set()
        if (current?.resumed && Array.isArray(payload?.messages)) {
          for (const item of payload.messages) {
            const info = item?.info && typeof item.info === "object" ? item.info : item
            const id = String(item?.info?.id ?? item?.id ?? "")
            const created = sessionCreatedAt(info)
            if (id && created != null && created > current.at) roundCandidates.add(id)
          }
        }
        if (current?.resumed && !resumedIdleIsCurrent(current, payload, shape, evidence, roundCandidates)) return
        if (current?.resumed) for (const id of roundCandidates) (current.roundMessageIDs ??= new Set()).add(id)
        let state = classifyReceipt(payload, shape)
        if (current) {
          // idle/context 可能包含不止最后一条助手消息。保留已观察的 ID，续派时不把旧消息当新回执。
          if (Array.isArray(payload?.messages)) for (const item of payload.messages) {
            const id = String(item?.info?.id ?? item?.id ?? "")
            if (id) (current.idleMessageIDs ??= new Set()).add(id)
          }
          current.idleAssistant = evidence
          current.completeState = state
          current.receipt = shape ? receiptFields(shape.content) : null
        }
        if (state === "unknown" && warnEmptyChildRun(ctx, sessionID, payload, shape, current)) state = "empty-reply"
        if (!current) return
        current.completeState = state
        if (recoveryEnabled()) {
          const statusText = String(payload?.status ?? payload?.result?.status ?? payload?.outcome ?? "").trim()
          const explicitTerminal = statusText !== "" && state !== "unknown" && state !== "empty-reply"
          current.stopEvidence = { kind: "idle", state, status: statusText || null, round: current.id ?? current.callId ?? "", at: Date.now() }
          if (explicitTerminal) {
            current.stopConfirmed = true
            current.unknown = false
            if (current.unknownReason === "query-timeout" || current.unknownReason === "lost") current.unknownReason = null
          } else if (state === "empty-reply") {
            current.unknown = true
            current.unknownReason = "empty-reply"
            current.unknownMono ??= monoNow()
          } else if (!statusText) {
            current.unknown = true
            current.unknownReason = current.unknownReason ?? "bare-idle"
            current.unknownMono ??= monoNow()
          }
        }
        if (state === "ready") markTodoDoneForIdle(ctx, sessionID, payload)
        if (completeNoticeEnabled()) notifyCompleteToParent(current, shape)
        else notifyIdleToParent(sessionID, payload?.background)
        statusByContext.get(ctx)?.changed(current.parentSessionID)
        if (!idleReleaseEnabled()) return
        const record = releaseInflightByChild(sessionID, payload?.background)
        if (!record) return
        log(`inflight release: idle child=${sessionID} parent=${record.parentSessionID} agent=${record.agent}`)
      } catch (error) {
        log(`inflight release failed (${message(error)}) -- the 60 s sweep still covers it`)
      }
    }
    await ctx.session.hook("experimental.idle", handleIdle)
    log("hook registered: experimental.idle (inflight release + parent notice)")
  } catch (error) {
    log(`inflight release: experimental.idle unsupported (${message(error)}) -- falling back to the 60 s sweep + dead line`)
  }
}

/**
 * Dispatch trail -- one JSON line per `subagent` call, written from the same execute.before hook as
 * the gate. Observation only: it never changes what the gate decides, and every failure is
 * swallowed. It exists so "one message, one片" can be checked after the fact instead of argued
 * about from memory. `firstLine` is capped at 80 chars (a whole prompt in the trail is a privacy
 * and a size problem), and the file is rotated to `<path>.1` once it reaches
 * ROUTER_KIT_T_DISPATCH_MAX, so a long-lived box cannot grow it without bound.
 */
function firstLineOf(value) {
  if (typeof value !== "string") return ""
  const line = value.split(/\r?\n/).map((s) => s.trim()).find((s) => s) ?? ""
  return line.slice(0, 80)
}

/**
 * Cap for the trail, in bytes. The file is append-only otherwise, so on a long-lived box it grows
 * without bound; one rotated copy is enough to see the last two windows.
 */
const DISPATCH_MAX_BYTES = 256 * 1024

function dispatchMaxBytes() {
  return maxBytesFromEnv("ROUTER_KIT_T_DISPATCH_MAX", DISPATCH_MAX_BYTES)
}

/** Rename the trail to `<path>.1` once it reaches the cap. Missing file = nothing to do. */
function rotateDispatchLog(path) {
  const failure = rotateLog(path, dispatchMaxBytes())
  if (failure) log(`dispatch trail rotation failed (${failure}) -- appending anyway`)
}

function recordDispatch(event) {
  try {
    const sessionID = String(event?.sessionID ?? "")
    const input = event?.input ?? {}
    const firstLine =
      firstLineOf(input.prompt) || firstLineOf(input.task) || firstLineOf(input.description)
    const row = {
      ts: new Date().toISOString(),
      turn: sessionID ? Number(sessionRow(sessionID).turn) || null : null,
      agent: String(input.agent ?? ""),
      firstLine,
    }
    const path = dispatchLogPath()
    rotateDispatchLog(path)
    appendFileSync(path, `${JSON.stringify(row)}\n`, "utf8")
  } catch (error) {
    log(`dispatch trail failed (${message(error)})`)
  }
}

/* ==========================================================================================
 * /restart -- self-restart of the desktop app plus its background service
 *
 * Why a command and not a markdown file: `/modelmap` had to be markdown because its whole point
 * was a visible answer, and a plugin-side synthetic message is stored but never rendered by the
 * desktop client. Restarting is the deliverable here; the synthetic line below is best effort and
 * nothing breaks if the client swallows it.
 *
 * Why the script is embedded and killed from outside: the plugin runs inside `opencode-cli.exe`,
 * the very process this restart terminates. The script therefore has to exist on disk before
 * anything dies, and it has to start detached so it survives the kill that follows. Nothing is read
 * from the repository at runtime -- the packaged plugin may be the only file on the machine.
 * ========================================================================================== */

/**
 * Restart script location. `%TEMP%\opencode` matches the scratch directory this machine uses, and
 * the file is rewritten on every run so a stale copy is never picked up.
 */
function restartScriptPath() {
  return join(tmpdir(), "opencode", "restart-oc.mjs")
}

/**
 * The restart script: the text of `restart-oc.mjs` at the repository root, embedded verbatim so
 * the packaged plugin is self-contained (on a machine it may be the only file that exists).
 *
 * Why an mjs instead of a bat: a bat has to be launched through `start ""`, which allocates a
 * console of its own and keeps it on screen after the script ends -- the black window the user was
 * left staring at. A node script needs no console, and even when `node` is started from a terminal
 * the launcher/worker split below returns at once.
 *
 * The UI itself is relaunched through `explorer.exe`, never by spawning the exe and never through
 * `start`: both of those parent the GUI to a console of ours, so closing that console kills
 * OpenCode (user-reported). Explorer is the shell; it owns the process and returns immediately.
 * The worker then exits without waiting, so nothing of ours is left attached to the new UI.
 *
 * Parity with the repository file is asserted by the tests, so the two cannot drift silently.
 */
const RESTART_SCRIPT_LINES = [
  "// restart-oc.mjs -- restart the OpenCode desktop app together with its background service.",
  "//",
  "//   node restart-oc.mjs          restart now (no console, nothing printed)",
  "//   node restart-oc.mjs --dry    log the plan, kill nothing, launch nothing",
  "//",
  "// Two stages on purpose. The launcher returns at once, so a double-clicked console closes",
  "// immediately instead of staying on screen for the ~45 s the restart takes. It spawns a detached",
  "// copy of itself with --worker (stdio ignored, window hidden) and exits 0. The worker does the",
  "// killing and the relaunching and writes everything to %TEMP%\\rkt-restart\\run.log.",
  "//",
  "// Why the desktop app is killed too: it supervises opencode-cli.exe and would respawn the OLD",
  "// service if only the cli were killed. Order matters.",
  "//",
  "// How the UI is brought back, and why it matters: through `explorer.exe <exe>`, never by spawning",
  "// the exe directly and never through `start`. Both of those hand the GUI a console (or a parent",
  "// job) of ours, and then closing that console window takes OpenCode down with it -- the exact bug",
  "// this file exists to avoid. Explorer owns the launched process instead: it is the shell, it",
  "// returns immediately, and nothing of ours stays attached to the UI.",
  "//",
  "// Which exe to relaunch is resolved at run time (ROUTER_KIT_T_DESKTOP_EXE, then the UI process that",
  "// is running right now, then the usual install locations), so a moved or renamed install does not",
  "// turn a restart into a silent no-op. When nothing resolves, nothing is killed either.",
  "//",
  "// The worker also does not wait around: once the launch is issued it logs that and exits. Checking",
  "// that the new cli really came up is the user's call (`opencode-cli service status`), so no waiter",
  "// process is left behind after a restart.",
  "//",
  "// ASCII only, no third-party modules: this file is embedded verbatim in plugin/router-kit-t.js as",
  "// the /restart command's script, and a non-ASCII byte would have to survive a UTF-8 write.",
  "import { execFileSync, spawn, spawnSync } from \"node:child_process\"",
  "import { appendFileSync, existsSync, mkdirSync, readdirSync } from \"node:fs\"",
  "import { join } from \"node:path\"",
  "import { tmpdir } from \"node:os\"",
  "import { fileURLToPath } from \"node:url\"",
  "",
  "const SELF = fileURLToPath(import.meta.url)",
  "const LOG_DIR = join(tmpdir(), \"rkt-restart\")",
  "const LOG = join(LOG_DIR, \"run.log\")",
  "const CLI_ROOT = join(process.env.APPDATA || \"\", \"ai.opencode.desktop\", \"cli\")",
  "const LOCALAPPDATA = process.env.LOCALAPPDATA || \"\"",
  "const PROGRAMFILES = process.env.PROGRAMFILES || \"\"",
  "",
  "function log(line) {",
  "  try {",
  "    mkdirSync(LOG_DIR, { recursive: true })",
  "    appendFileSync(LOG, `${new Date().toISOString()} ${line}\\n`, \"utf8\")",
  "  } catch {",
  "    // a restart must not fail because the log could not be written",
  "  }",
  "}",
  "",
  "function sleep(ms) {",
  "  // Atomics on a throwaway buffer: no child process, no timer, no console.",
  "  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)",
  "}",
  "",
  "/** Rune's adjacent CLI first, then the newest CLI in the legacy versioned directory. */",
  "function cliExe() {",
  "  const installed = join(LOCALAPPDATA, \"Programs\", \"ai.opencode.desktop\", \"opencode-cli.exe\")",
  "  if (existsSync(installed)) return installed",
  "  try {",
  "    const versions = readdirSync(CLI_ROOT, { withFileTypes: true })",
  "      .filter((entry) => entry.isDirectory())",
  "      .map((entry) => entry.name)",
  "      .sort()",
  "      .reverse()",
  "    for (const version of versions) {",
  "      const exe = join(CLI_ROOT, version, \"opencode-cli.exe\")",
  "      if (existsSync(exe)) return exe",
  "    }",
  "  } catch {",
  "    // no cli directory: fall through to the taskkill path",
  "  }",
  "  return \"\"",
  "}",
  "",
  "/** \"pid|started\" of the first opencode-cli process, or \"none|none\". */",
  "function probeCli() {",
  "  const command = [",
  "    \"$p=@(Get-Process opencode-cli -EA SilentlyContinue);\",",
  "    \"if($p.Count -gt 0){ '{0}|{1}' -f $p[0].Id,$p[0].StartTime.ToString('yyyy-MM-dd HH:mm:ss') }\",",
  "    \"else { 'none|none' }\",",
  "  ].join(\" \")",
  "  try {",
  "    const result = spawnSync(\"powershell\", [\"-NoProfile\", \"-Command\", command], {",
  "      encoding: \"utf8\",",
  "      windowsHide: true,",
  "      timeout: 15000,",
  "      stdio: [\"ignore\", \"pipe\", \"ignore\"],",
  "    })",
  "    const text = String(result.stdout || \"\").trim()",
  "    return text || \"none|none\"",
  "  } catch {",
  "    return \"none|none\"",
  "  }",
  "}",
  "",
  "/** Path of the OpenCode process running right now, or \"\" when there is none with a usable path. */",
  "function runningDesktopExe() {",
  "  const command =",
  "    \"Get-Process | Where-Object { $_.Path -and ($_.ProcessName -match '^(opencode-desktop|OpenCode)$') } | Select-Object -First 1 -ExpandProperty Path\"",
  "  try {",
  "    const result = spawnSync(\"powershell\", [\"-NoProfile\", \"-Command\", command], {",
  "      encoding: \"utf8\",",
  "      windowsHide: true,",
  "      timeout: 15000,",
  "      stdio: [\"ignore\", \"pipe\", \"ignore\"],",
  "    })",
  "    const path = String(result.stdout || \"\").trim()",
  "    if (!path) return \"\"",
  "    if (!/\\.exe$/i.test(path)) return \"\"",
  "    return existsSync(path) ? path : \"\"",
  "  } catch {",
  "    return \"\"",
  "  }",
  "}",
  "",
  "/** The usual install locations, in the order worth trying. */",
  "function desktopCandidates() {",
  "  return [",
  "    join(LOCALAPPDATA, \"Programs\", \"ai.opencode.desktop\", \"opencode-desktop.exe\"),",
  "    join(LOCALAPPDATA, \"Programs\", \"ai.opencode.desktop\", \"OpenCode.exe\"),",
  "    join(LOCALAPPDATA, \"Programs\", \"@opencode-aidesktop\", \"OpenCode.exe\"),",
  "    join(LOCALAPPDATA, \"Programs\", \"OpenCode\", \"OpenCode.exe\"),",
  "    join(PROGRAMFILES, \"OpenCode\", \"OpenCode.exe\"),",
  "  ]",
  "}",
  "",
  "/**",
  " * The desktop exe to relaunch, resolved fresh at run time, or \"\" when no source produced one.",
  " *",
  " * Order: explicit override, then the UI process that is running right now, then the known install",
  " * locations. Nothing here may fall back to node.exe or opencode-cli.exe: those are not the app, and",
  " * relaunching them leaves the user on a black screen with no UI.",
  " */",
  "function resolveDesktopExe() {",
  "  const tried = []",
  "  const override = String(process.env.ROUTER_KIT_T_DESKTOP_EXE || \"\").trim()",
  "  if (override) {",
  "    if (existsSync(override)) return { exe: override, source: \"env ROUTER_KIT_T_DESKTOP_EXE\" }",
  "    tried.push(`env ROUTER_KIT_T_DESKTOP_EXE=${override} (missing)`)",
  "  } else {",
  "    tried.push(\"env ROUTER_KIT_T_DESKTOP_EXE (unset)\")",
  "  }",
  "",
  "  const live = runningDesktopExe()",
  "  if (live) return { exe: live, source: \"running UI process\" }",
  "  tried.push(\"running OpenCode process (no path)\")",
  "",
  "  for (const candidate of desktopCandidates()) {",
  "    if (existsSync(candidate)) return { exe: candidate, source: \"known install location\" }",
  "    tried.push(`${candidate} (missing)`)",
  "  }",
  "",
  "  log(`desktop exe unresolved, tried: ${tried.join(\"; \")}`)",
  "  return { exe: \"\", source: \"\" }",
  "}",
  "",
  "function worker(dry) {",
  "  log(`run start dry=${dry ? 1 : 0}`)",
  "",
  "  // Resolve the exe before anything is stopped or killed. The running UI is the best signal for",
  "  // where the app lives, and a failed resolution must not leave a working app killed behind it.",
  "  const desktop = resolveDesktopExe()",
  "  log(`desktop app: ${desktop.exe || \"not found\"} (source: ${desktop.source || \"none\"})`)",
  "  if (!desktop.exe) {",
  "    log(\"desktop app not found\")",
  "    return 1",
  "  }",
  "",
  "  const exe = cliExe()",
  "  log(`cli: ${exe || \"not found\"}`)",
  "  const before = probeCli()",
  "  const oldPid = before.split(\"|\")[0]",
  "  const oldStart = before.split(\"|\")[1] || \"none\"",
  "  log(`old service: ${oldPid} started ${oldStart}`)",
  "",
  "  // 1. ask the service to stop itself (skipped when the cli is unknown)",
  "  if (dry) {",
  "    log(`[dry] service stop ${exe || \"(cli not found, would be skipped)\"}`)",
  "  } else if (exe) {",
  "    try {",
  "      execFileSync(exe, [\"service\", \"stop\"], { timeout: 10000, windowsHide: true, stdio: \"ignore\" })",
  "      log(\"service stop: ok\")",
  "    } catch (error) {",
  "      log(`service stop: failed (${error?.message || error})`)",
  "    }",
  "  } else {",
  "    log(\"service stop: skipped (cli not found)\")",
  "  }",
  "",
  "  // 2. hard kill the service, then the UI that supervises it",
  "  for (const image of [\"opencode-cli.exe\", \"opencode-desktop.exe\", \"OpenCode.exe\"]) {",
  "    if (dry) {",
  "      log(`[dry] taskkill /IM ${image} /F`)",
  "      continue",
  "    }",
  "    const result = spawnSync(\"taskkill\", [\"/IM\", image, \"/F\"], { windowsHide: true, stdio: \"ignore\" })",
  "    log(`taskkill ${image}: rc=${result.status}`)",
  "  }",
  "",
  "  // 3. let ports and locks settle",
  "  if (dry) log(\"[dry] wait 3s\")",
  "  else sleep(3000)",
  "",
  "  // 4. relaunch the desktop app through the shell. `explorer.exe <exe>` returns at once and Explorer",
  "  //    owns the new process, so the UI is neither a child of this worker nor attached to any console",
  "  //    of ours -- closing a console then cannot kill OpenCode.",
  "  if (dry) {",
  "    log(`[dry] explorer.exe ${desktop.exe}`)",
  "  } else {",
  "    try {",
  "      const child = spawn(\"explorer.exe\", [desktop.exe], { detached: true, stdio: \"ignore\", windowsHide: true })",
  "      child.unref()",
  "      log(`launch issued via explorer: ${desktop.exe}`)",
  "    } catch (error) {",
  "      log(`launch failed (${error?.message || error})`)",
  "    }",
  "  }",
  "",
  "  // 5. done. No polling on purpose: this worker must not outlive its job, and a separate waiter",
  "  //    would be one more process left hanging after a restart. The new pid is read on demand with",
  "  //    `opencode-cli service status`.",
  "  log(dry ? \"done dry\" : \"done, launch issued\")",
  "  return 0",
  "}",
  "",
  "function launcher(dry) {",
  "  const args = [SELF, \"--worker\"]",
  "  if (dry) args.push(\"--dry\")",
  "  try {",
  "    const child = spawn(process.execPath, args, {",
  "      detached: true,",
  "      stdio: \"ignore\",",
  "      windowsHide: true,",
  "      shell: false,",
  "    })",
  "    child.unref()",
  "    log(`launcher: spawned worker pid=${child.pid}`)",
  "  } catch (error) {",
  "    log(`launcher: spawn failed (${error?.message || error})`)",
  "    return",
  "  }",
  "  process.exit(0)",
  "}",
  "",
  "const argv = process.argv.slice(2)",
  "const dry = argv.includes(\"--dry\")",
  "try {",
  "  if (argv.includes(\"--worker\")) process.exit(worker(dry))",
  "  // --dry runs inline: the exit code and the finished log are the point of a dry run.",
  "  if (dry) process.exit(worker(true))",
  "  launcher(false)",
  "} catch (error) {",
  "  log(`failed (${error?.stack || error})`)",
  "  process.exit(1)",
  "}",
  "",
]

export function buildRestartScript() {
  return RESTART_SCRIPT_LINES.join("\n")
}

function restartCommandEnabled() {
  return String(process.env.ROUTER_KIT_T_RESTART ?? "").trim() !== "0"
}

/**
 * The launcher is the only impure step, so it goes through a module-level variable: tests swap it
 * for a recorder. Everything else about the command (path, script text, synthetic line) stays the
 * real code path.
 */
let restartSpawn = spawn

/** Test-only: replace the spawn used by /restart (pass null to restore the real one). */
export function __setRestartSpawnForTest(fn) {
  restartSpawn = typeof fn === "function" ? fn : spawn
}

/** Best effort: a synthetic line the user may or may not see, never a reason to fail the restart. */
async function notifyRestart(ctx, sessionID, text) {
  try {
    if (!sessionID) return
    statusByContext.get(ctx)?.notice(sessionID, text)
    await ctx?.session?.synthetic?.({ sessionID, text })
  } catch {
    // the desktop client drops synthetic messages in some builds; the restart is what matters
  }
}

/** Write the script, announce, spawn detached, return. Never waits for the restart to happen. */
async function launchRestart(ctx, invocation) {
  const sessionID = String(invocation?.sessionID ?? "")
  const scriptPath = restartScriptPath()
  try {
    mkdirSync(dirname(scriptPath), { recursive: true })
    writeFileSync(scriptPath, buildRestartScript(), "utf8")
  } catch (error) {
    await notifyRestart(ctx, sessionID, `重启失败：无法写入重启脚本（${message(error)}）`)
    return
  }
  await notifyRestart(ctx, sessionID, "正在重启 OpenCode（约 45 秒）…")
  // A missing `node` surfaces as an async `error` event, not a throw: spawn() has already returned
  // by the time the lookup fails. Both paths report the same sentence, and neither one throws into
  // the command execute().
  const reportMissingNode = async () => {
    await notifyRestart(ctx, sessionID, "未找到 node，无法自动重启")
  }
  try {
    // `node` on PATH, phase one of the script's two: it re-spawns itself detached and exits, so the
    // command returns immediately and nothing of the restart is left attached to this process.
    const child = restartSpawn("node", [scriptPath], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      shell: false,
    })
    child?.on?.("error", () => void reportMissingNode())
    child?.unref?.()
  } catch {
    await reportMissingNode()
  }
}

/**
 * Register `/restart`. Independent of the routing mode -- the command has nothing to do with tiers,
 * and a plugin change needs a restart exactly when routing is off and being debugged.
 *
 * Host 2.4.3 promise API: `ctx.command.transform((editor) => editor.add(definition))`, and the
 * definition's `execute(invocation)` may be async -- the host wraps it. Definition shape:
 * `{ name, description, execute }`; the invocation carries `{ sessionID, prompt, delivery }`.
 */
async function registerRestartCommand(ctx) {
  if (!restartCommandEnabled()) {
    log("restart command disabled (ROUTER_KIT_T_RESTART=0)")
    return
  }
  if (typeof ctx?.command?.transform !== "function") {
    log("restart command: ctx.command.transform unavailable -- skipped")
    return
  }
  try {
    await ctx.command.transform((editor) => {
      editor.add({
        name: "restart",
        description: "重启 OpenCode（桌面版 + 后台服务），用于让插件/agent 改动生效",
        execute: (invocation) => launchRestart(ctx, invocation),
      })
    })
    log("command registered: restart")
  } catch (error) {
    log(`restart command registration failed (${message(error)})`)
  }
}

/* ---------------------------------------------------------------------------------------------
 * `/modelmap` and `/judge` -- read-only inspection, answered through `ctx.session.synthetic`.
 *
 * Host 2.4.4: a command definition is `{ name, description, execute }` only, and whatever
 * `execute` returns is thrown away. So the answer has to be pushed by the command itself, and the
 * plugin's only channel is `ctx.session.synthetic({ sessionID, text, description, resume: true })`.
 *
 * `resume: true` is deliberate: the desktop client stores a synthetic message without rendering it,
 * so `resume: false` left the user with nothing to look at. A resume spends one model turn that
 * echoes the notice back verbatim, which is the only way the answer becomes visible. The notice
 * therefore ends with an explicit "output this as-is, do not act" line so the turn is pure echo.
 *
 * Both answers are built by pure functions (`modelMapText` / `judgeSummaryText`) so the shape can be
 * asserted without a host. Every failure inside `execute` becomes one plain sentence through
 * `synthetic`; nothing here is allowed to throw, because a thrown command becomes a 500 for the
 * user. No key values are ever printed -- model ids are not secrets, credentials are.
 *
 * The desktop client stores a synthetic notice without rendering it, so the answer is also written
 * to `<tmpdir>\router-kit-t\<name>.txt` (`writeInspectReport`). The notice keeps the FULL text and
 * appends the file path: a client that renders it shows everything, one that does not is told where
 * to read it. A failed write never fails the command -- the notice then says why.
 * ------------------------------------------------------------------------------------------- */
const INSPECT_ROLE_ROWS = [
  ["router", "编排"],
  ["rt-advisor", "出方案与只读判断"],
  ["rt-scout", "只读定位与外部检索"],
  ["rt-builder", "执行与落地"],
  ["rt-verifier", "独立验收"],
]
const INHERIT_FOLLOW = "跟随主对话"
const MODELS_MISSING = "角色表为空"
const JUDGE_EMPTY = "暂无判官记录"
/** roles 的一格：只显示主模型，空 / inherit 显示「跟随主对话」。 */
export function modelMapCell(value) {
  const primary = rolePrimary(value)
  return INHERIT_VALUES.has(primary.toLowerCase()) ? INHERIT_FOLLOW : primary
}

/** models.v1 的 roles 原值表；没载入过返回 null（表里写「角色表为空」）。 */
function readModelsRoles() {
  return runtimeRoleMap && typeof runtimeRoleMap === "object" ? runtimeRoleMap : null
}

/** `/modelmap` 的正文：标题 + 表头 + 固定 5 行。纯函数，不写文件、不发网络请求。 */
export function modelMapText(ctx = sessionCtx) {
  const roles = readModelsRoles()
  const rows = INSPECT_ROLE_ROWS.map(([role, duty]) => {
    const cell = roles === null ? MODELS_MISSING : modelMapCell(roles[role])
    const fixed = roleConfig.workerVariants?.[role]
    const variant = role === 'router' ? '不适用' : (typeof fixed === 'string' && fixed.trim()) || '自动'
    return `| ${role}（${duty}） | ${cell} | ${roleBinding(ctx, role)} | ${variant} |`
  })
  return [
    "模型映射（storage:models.v1）",
    "| 角色 | 主模型 | 插件绑定状态 | 推理档位 |",
    "| --- | --- | --- | --- |",
    ...rows,
  ].join("\n")
}

/** `/judge` 的正文：最后 50 行的 ok/fail 统计 + 最近 5 条（新 → 旧）。纯函数。 */
export function judgeSummaryText(now = new Date()) {
  if (judgeLogDisabled()) return '判官记录已关闭：检查 ROUTER_KIT_T_JUDGE_LOG。'
  let text
  try {
    text = readFileSync(judgeLogPath(now), "utf8")
  } catch (error) {
    return error.code === 'ENOENT' ? JUDGE_EMPTY : `判官记录读取失败：${error.code ?? '未知错误'}，请检查日志目录。`
  }
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .slice(-50)
  let ok = 0
  let fail = 0
  const rows = []
  for (const line of lines) {
    // 新格式行尾跟一段 JSON 语料。按第一个 " {" 切成 head / json：head 里的 why= 值不会带空格，
    // 所以这个切点是安全的；JSON.parse 失败就整行当 head 走旧格式。
    let head = line
    let extra = null
    const extraAt = line.indexOf(" {")
    if (extraAt > 0) {
      try {
        const parsed = JSON.parse(line.slice(extraAt + 1))
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          head = line.slice(0, extraAt)
          extra = parsed
        }
      } catch {
        extra = null
      }
    }
    const [ts, verdict, ...fields] = head.split(/\s+/)
    if (verdict !== "ok" && verdict !== "fail") continue
    const values = Object.create(null)
    for (const field of fields) {
      const separator = field.indexOf("=")
      if (separator <= 0) continue
      values[field.slice(0, separator)] = field.slice(separator + 1)
    }
    const { raw, final, ms } = values
    if (raw === undefined || final === undefined || ms === undefined || !/^\d+$/.test(ms)) continue
    if (verdict === "ok") ok += 1
    else fail += 1
    rows.push({ ts, verdict, final, ms, type: values.type, judge: extra?.judge ?? null, text: extra?.text ?? null })
  }
  if (rows.length === 0) return lines.length ? '判官记录格式无法解析，请核对日志版本。' : JUDGE_EMPTY
  const recent = rows.slice(-5).reverse()
  const head = `判官记录（最后 ${lines.length} 行：ok ${ok} · fail ${fail}）`
  const body = recent.map((row, index) => {
    // `<ms>ms` 后面才接 type/正文：老格式行（没有行尾 JSON）的输出形状保持不变。
    const judge = typeof row.judge === "string" && row.judge.trim() !== "" ? ` judge=${row.judge.trim()}` : ""
    const type = typeof row.type === "string" && row.type !== "" && row.type !== "?" ? ` type=${row.type}` : ""
    const excerpt =
      typeof row.text === "string" ? row.text.replace(/\s+/g, " ").trim().slice(0, 60) : ""
    return `${index + 1}. ${row.ts} ${row.verdict} final=${row.final}${judge} ${row.ms}ms${type}${excerpt ? ` | ${excerpt}` : ""}`
  })
  return [head, "最近 5 条（新 → 旧）：", ...body].join("\n")
}

/**
 * 巡检结果的落盘目录。默认 `<tmpdir>\router-kit-t`（与判官流水同一目录），
 * `ROUTER_KIT_T_REPORT_DIR` 可改（测试用，避免碰真机的 %TEMP%）。
 */
const inspectReportDir = () => {
  const overridden = String(process.env.ROUTER_KIT_T_REPORT_DIR ?? "").trim()
  return overridden || join(tmpdir(), "router-kit-t")
}

/** `<tmpdir>\router-kit-t\<name>.txt` 的完整路径；纯计算，不建目录。 */
export function inspectReportPath(name) {
  return join(inspectReportDir(), `${name}.txt`)
}

/** 落盘正文的那一步：`{ path, error }`，成功 error 为空串。永不抛。 */
function writeInspectReportDetail(name, text) {
  const path = inspectReportPath(name)
  try {
    mkdirSync(inspectReportDir(), { recursive: true })
    writeFileSync(path, String(text ?? ""), "utf8")
    return { path, error: "" }
  } catch (error) {
    const reason = message(error)
    log(`${name} report: write failed (${reason})`)
    return { path: "", error: reason }
  }
}

/**
 * 把一份巡检正文写到 `<tmpdir>\router-kit-t\<name>.txt`（UTF-8），返回路径；写不进去返回空串
 * 并记一行日志。桌面端不渲染 synthetic 时，这个文件就是那条通知的兜底。
 */
export function writeInspectReport(name, text) {
  return writeInspectReportDetail(name, text).path
}

/**
 * synthetic 的正文：完整内容 + 末尾一句路径。**不再**夹一句「原样输出」指令——那句话是给模型的
 * 指令，混在正文里会被用户当内容看，也会被模型当成要回贴的正文的一部分。它改走 `description`
 * （见 speakInspect 的 echoHint 参数），正文只留结果本身与文件路径。
 *
 * 这条通知会触发一轮模型（`resume: true`），模型看到的就是这段文本 + description，所以"只回贴、
 * 不改写、不执行"必须仍有一处写到，只是不占正文。写失败时改报失败原因（内容照旧全给）。
 */
function inspectNotice(text, name) {
  const { path, error } = writeInspectReportDetail(name, text)
  if (path === "") return `${text}\n\n（写入 ${inspectReportPath(name)} 失败：${error}）`
  return `${text}\n\n已写入：${path}\n（若看不到这条通知，直接打开上面的文件）`
}

/** 原「请原样输出」那句，挪进 synthetic 的 description：指令归指令，正文归正文。 */
const inspectEchoHint = (name) => `以上为 ${name} 的结果。请原样输出，不要改写、不要执行任何操作。`

/**
 * synthetic 是唯一出口：抛错要吞掉，否则命令本身会变成 500。
 *
 * `resume: true` = 让宿主起一轮模型把这行回贴出来（桌面端渲染不了 synthetic，只能这么让用户看到）。
 * 宿主认不得这个参数、或 synthetic 整个不可用，都不再退化成静默推送：正文已经落盘
 * （`inspectNotice` 先写文件），这里只把失败记清楚，用户仍能打开那个文件。
 */
async function speakInspect(ctx, invocation, text, description, echoHint = "") {
  const send = ctx?.session?.synthetic
  if (typeof send !== "function") {
    log(`${description} command: ctx.session.synthetic unavailable -- notice not pushed (report file has the text)`)
    return
  }
  try {
    await send({
      sessionID: String(invocation?.sessionID ?? ""),
      text: String(text ?? ""),
      // 指令挪到 description：正文只留结果与路径，模型仍能从 description 读到"只回贴、不改写"。
      description: echoHint ? `${description}｜${echoHint}` : description,
      resume: true,
    })
  } catch (error) {
    log(`${description} command: synthetic(resume:true) failed (${message(error)}) -- report file is the fallback`)
  }
}

/** Register `/modelmap` and `/judge`. Same slot and same independence as `/restart`. */
async function registerInspectCommands(ctx) {
  if (typeof ctx?.command?.transform !== "function") {
    log("inspect commands: ctx.command.transform unavailable -- skipped")
    return
  }
  const specs = [
    ["modelmap", "查看模型映射（角色 → 模型），只读", () => modelMapText(ctx)],
    ["judge", "查今天的判档记录（最后 50 行统计 + 最近 5 条），只读", judgeSummaryText],
  ]
  try {
    await ctx.command.transform((editor) => {
      for (const [name, description, build] of specs) {
        editor.add({
          name,
          description,
          execute: async (invocation) => {
            let text
            try {
              text = build()
            } catch (error) {
              text = `/${name} 读取失败：${message(error)}`
            }
            const body = text || `/${name} 没有可显示的内容`
            await speakInspect(ctx, invocation, inspectNotice(body, name), name, inspectEchoHint(name))
          },
        })
      }
    })
    // 成功不额外写日志：日志总量被「日志上限②」用例按字节卡着，注册成功不是可观测事实。
  } catch (error) {
    log(`inspect command registration failed (${message(error)})`)
  }
}

/**
 * Router orchestration nudge -- one line pushed into the router session's outgoing system prompt on
 * every `context` call (host 2.4.3: SessionContextHook carries `agent` and `tools`, and `system` is
 * a mutable SystemPart[]). `system` is rebuilt per model call, so pushing here does not accumulate;
 * the equality check only guards a host that reuses the array across continuations. Router-only:
 * every other agent's requests are untouched.
 */
/** 会话级账本路径的注入文案：有 sessionID 给具体路径，没有就教"被拒一次后按回执重写"。 */
function orchestrationNudgeText(sessionID) {
  const id = ledgerId(sessionID)
  if (id !== "") {
    return `账本按会话隔离：todo 写 .router/sessions/${id}/todo.md（plan 同名）；派活前先写编排表；同批独立片必须同一条消息全发，一条一片＝串行违规；一次派活只给一片。`
  }
  return "账本按会话隔离：用 write/edit 操作 .router/todo.md 别名，按回执核对实际路径；派活前先写编排表；同批独立片必须同一条消息全发，一条一片＝串行违规；一次派活只给一片。"
}

function orchestrationNudgeEnabled() {
  return String(process.env.ROUTER_KIT_T_ORCH_NUDGE ?? "").trim() !== "0"
}

const TOOL_TRUNC_DEFAULT = 20_000

function toolResultLimit() {
  const raw = String(process.env.ROUTER_KIT_T_TOOL_TRUNC ?? "").trim()
  if (raw === "") return aggressiveEnabled() ? 8_000 : TOOL_TRUNC_DEFAULT
  const value = Number(raw)
  return Number.isSafeInteger(value) && value >= 0 ? value : TOOL_TRUNC_DEFAULT
}

function isBinaryOrImagePart(value) {
  if (!value || typeof value !== "object") return false
  const type = String(value.type ?? "").toLowerCase()
  const mime = String(value.mime ?? value.mediaType ?? "").toLowerCase()
  return type === "image" || type === "file" && mime.startsWith("image/") || mime.startsWith("image/") ||
    typeof value.data === "string" && /^data:image\//i.test(value.data)
}

function truncateToolResultPart(part, limit) {
  if (!part || typeof part !== "object" || isBinaryOrImagePart(part)) return
  if (Array.isArray(part.parts) && part.parts.some((child) => isImageMarker(child) || isBinaryOrImagePart(child))) return
  const type = String(part.type ?? "").toLowerCase()
  const role = String(part.role ?? "").toLowerCase()
  if (!new Set(["tool", "tool_result", "tool-result", "tool_output", "tool-output"]).has(type) && role !== "tool") return
  const state = part.state && typeof part.state === "object" ? part.state : null
  const status = String(part.status ?? state?.status ?? "").toLowerCase()
  if (["error", "failed", "failure"].includes(status) || part.error != null || state?.error != null) return

  const containers = [part, state].filter(Boolean)
  for (const container of containers) {
    for (const key of ["output", "result", "text", "content"]) {
      const original = container[key]
      if (typeof original !== "string" || original.length <= limit) continue
      const head = Math.floor(limit * 0.75)
      const tail = limit - head
      const marker = `\n…[router-kit-t 截断：原文 ${original.length} 字符，保留前 ${head} + 后 ${tail}；插件未存档，请缩小范围重取]…\n`
      container[key] = `${original.slice(0, head)}${marker}${tail ? original.slice(-tail) : ""}`
    }
  }
}

async function registerToolResultTruncation(ctx) {
  const hook = ctx?.session?.hook
  if (typeof hook !== "function") {
    log("tool result truncation: session.hook unavailable -- skipped")
    return
  }
  try {
    await hook.call(ctx.session, "context", (event) => {
      try {
        const limit = toolResultLimit()
        if (limit === 0 || !Array.isArray(event?.messages)) return
        for (const message of event.messages) {
          if (!message || typeof message !== "object") continue
          const parts = Array.isArray(message.parts) ? message.parts : []
          for (const part of parts) truncateToolResultPart(part, limit)
          // Some host versions expose tool output directly on a tool message instead of parts[].
          truncateToolResultPart(message, limit)
        }
      } catch (error) {
        log(`tool result truncation: context skipped (${message(error)})`)
      }
    })
    log("hook registered: context (tool result truncation)")
  } catch (error) {
    log(`tool result truncation registration failed (${message(error)})`)
  }
}

async function registerOrchestrationNudge(ctx) {
  if (!orchestrationNudgeEnabled()) {
    log("orchestration nudge disabled (ROUTER_KIT_T_ORCH_NUDGE=0)")
    return
  }
  if (typeof ctx?.session?.hook !== "function") return
  try {
    await ctx.session.hook("context", (event) => {
      try {
        if (String(event?.agent ?? "") !== ROUTER_GATE_AGENT) return
        if (!Array.isArray(event?.system)) return
        const nudgeText = orchestrationNudgeText(event?.sessionID ?? event?.session?.id ?? "")
        if (event.system.some((part) => part?.text === nudgeText)) return
        event.system.push({ type: "text", text: nudgeText })
      } catch (error) {
        log(`orchestration nudge: ${message(error)} -- skipped for this request`)
      }
    })
    log("hook registered: context (router orchestration nudge)")
  } catch (error) {
    log(`orchestration nudge registration failed (${message(error)})`)
  }
}

function sessionSnapshot(ctx, sessionID) {
  if (!/^[\w-]+$/.test(sessionID)) throw Error('无效会话')
  const state = statusByContext.get(ctx).snapshot(sessionID)
  const base = gateBase(ctx,{sessionID})
  const view = buildOrchestrationView(base, sessionID, ctx)
  const tasks = []
  const used = new Set()
  const append = (item, task) => {
    const over = item.budgetMin > 0 && item.ageMs > item.budgetMin * 60000
    const progress = item.lastActivity ? `最近：${item.lastTool || ''} · ${new Date(item.lastActivity).toLocaleTimeString()}${Date.now()-item.lastActivity>staleMs()?' · 暂无新工具活动':''}` : ''
    tasks.push({ label: item.slice || item.agent, agent: item.agent, childID: item.childSessionID,
      ageMs: item.ageMs, progress,
      state: item.lastReport === 'empty-reply' || item.completeState === 'empty-reply' ? '空回复' :
        item.released ? '已释放，待核对' : item.pending ? '派发中' : over || item.state === 'unknown' ? '超预算，未确认停止' : '执行中',
      ...(item.taskKey ? { taskKey: item.taskKey } : {}),
      ...(item.attempt === undefined ? {} : { attempt: item.attempt }),
      ...(task ? { taskState: task.state } : {}),
      dispatchState: item.state,
      ...(item.completeState == null ? {} : { completeState: item.completeState }),
      canStop: item.canStop,
    })
    used.add(item.key)
  }
  for (const task of view.tasks) {
    const own = view.dispatches.filter(item => task.dispatches.includes(item.key))
    const item = own.at(-1)
    if (item) append(item, task)
    else tasks.push({ label: task.name || task.sliceId, agent: task.worker, childID: '', ageMs: 0, progress: '',
      taskKey: task.taskKey, taskState: task.state, canStop: false,
      state: task.state === 'succeeded' ? '账本已完成' : task.state === 'failed' ? '失败' : task.blockedBy.length ? `等待 #${task.blockedBy.join('、#')}` : task.state === 'blocked' ? '受阻' : '待确认' })
  }
  for (const item of view.dispatches) {
    if (used.has(item.key) || item.superseded || view.tasks.some(task => task.taskKey === item.taskKey)) continue
    append(item)
  }
  return {...state,tasks,ledger:view.run.planOk ? view.run.planPath : ''}
}

const __pluginDefinition = {
  id: "router-kit-t",

  async setup(ctx) {
    try {
      const roleSource = ctx?.storage?.get ? "storage:models.v1" : "memory-only"
      log(`router-kit-t v${VERSION} loaded pid=${process.pid} config=${configPath()} state=${statePath()} models=${roleSource}`)
    } catch {
      // logging must never block setup
    }
    // #23-B：实验开关下记录启动时已存在的旧会话账本；setup 不联网，只读目录，之后由 prompt 预热后异步对账。
    markRestartPendingLedgers(ctxDirectory(ctx))
    setTimeout(() => {
      try {
        const active = new Set(Array.from(inflight.values(), (record) => record.parentSessionID))
        const { progress, sessions } = sweepLedger(ctxDirectory(ctx), Date.now(), active)
        if (progress || sessions) {
          appendLine({
            ts: new Date().toISOString(),
            level: "info",
            msg: `ledger sweep: progress=${progress} sessions=${sessions}`,
          })
        }
      } catch (error) {
        appendLine({ ts: new Date().toISOString(), level: "warning", msg: `ledger sweep failed (${message(error)})` })
      }
    }, 0).unref()
    // Note: no network, no model listing here -- both are deferred to the first resolve call so a
    // plugin save cannot stall startup.
    // The variant sources on disk are warmed once, detached: startup must not wait on a file.
    void Promise.resolve()
      .then(warmVariantSources)
      .catch((error) => log(`variant prewarm failed (${message(error)})`))
    // 巡检要能主动提醒 router（超时注入走 ctx.session.synthetic）：先记住 ctx，失败也不影响装配。
    try {
      sessionCtx = ctx ?? null
    } catch {
      sessionCtx = null
    }
    // 角色表先于绑定初始化：先把 models.v1 读进内存，绑定才看得到要绑的角色。
    try {
      installRoleConfig(await initRoleMapFromStorage(ctx, { log, warnOnce }))
    } catch (e) {
      warnOnce("roles-seed", `角色表初始化异常：${e?.message ?? e}`)
    }
    // 绑定与启动解耦，设置页的并发读取共享同一次恢复。
    const startupBinding = startAgentBinding(ctx)
    try {
      const seeded = await initConfigFromStorage(ctx, { normalizeConfig, log, warnOnce })
      if (seeded) runtimeConfig = seeded
    } catch (e) {
      warnOnce("config-seed", `配置初始化异常：${e?.message ?? e}`)
    }
    // RPC 面（Desktop 2.5.1 的 ctx.rpc）：GUI 读设置、改设置、列模型、看诊断全靠它。
    // 重载插件时同一 location 的旧注册还在，先 dispose 该 location 的旧注册再注册。
    const __rpcLocation = ctxDirectory(ctx) || 'default'
    const __rpcRegistryKey = Symbol.for("router-kit-t.rpc.registry")
    const __rpcRegistry = (globalThis[__rpcRegistryKey] ??= new Map())
    try {
      __rpcRegistry.get(__rpcLocation)?.dispose?.()
    } catch {
      // 同一 location 的旧注册清理失败不影响新注册
    }
    let latestDecision
    const status = createSessionStatus(coalescedSessionEmitter(data => __rpcReg.events.emit('sessionChanged',data)))
    statusByContext.set(ctx,status)
    const __rpcReg = await ctx.rpc.register(RouterKitRpc, {
      ping: async () => ({ ok: true }),
      getSessionStatus: async ({sessionID}) => sessionSnapshot(ctx,sessionID),
      resolveIssue: async ({sessionID,callID,turn}) => {
        status.resolve(sessionID,callID,turn)
        return {ok:true}
      },
      stopWorker: async ({sessionID,childID}) => {
        const record = inflight.get(childID)
        if (!record || record.released || record.owner !== ctx || record.parentSessionID !== sessionID) throw Error('当前会话没有这项在途任务，请刷新')
        const result = await routerCancelSessions({sessions:[childID]}, {sessionID}, ctx)
        const report = JSON.parse(result.content)
        status.changed(sessionID)
        if (!report.cancelled.includes(childID)) throw Error(report.alreadyFinished ? '任务已结束' : report.refusedReason || '停止尚未确认')
        return {ok:true}
      },
      testJudge: async ({model}) => {
        const cfg = loadConfig()
        const ref = cfg.model || model
        const parsed = parseModelRef(ref)
        if (!parsed) throw Error('请先选择判官模型或提供主会话模型')
        const trace = {}, start = Date.now()
        const result = (ok,reason) => ({ok,reason,model:ref,ms:Date.now()-start,path:trace.path || '未发出'})
        try {
          await settleWithin(warmProviderRuntime(ctx,[parsed.providerID]),4000)
          const answer = await settleWithin(askJudge('请判断一次常规文档排版修正所需的推理档位。',
            {label:ref,providerID:parsed.providerID,modelID:parsed.id,declared:declaredFor(parsed.providerID,parsed.id,null)},ctx,trace)
            .catch(error=>({failure:judgeFailWhy(error)})),cfg.timeoutMs+1000)
          return answer?.tier ? result(true,'') : result(false,answer?.failure || 'timeout')
        } catch(error) { return result(false,judgeFailWhy(error)) }
      },

      getSettings: async () => {
        let savedAt = __settingsSavedAt
        try {
          const stored = await ctx.storage.get("settings.v1")
          const importedAt = Number(stored?.importedAt)
          if (Number.isFinite(importedAt) && importedAt > 0) savedAt = importedAt
        } catch {
          // storage 读失败就用内存里的时间戳，不编一个
        }
        return { settings: loadConfig(), schemaVersion: 1, migration: __migrationState(), savedAt }
      },

      updateSettings: ({ patch }) => commitConfig(async () => {
        const stored = await ctx.storage.get('settings.v1')
        const current = stored?.settings ? normalizeConfig(stored.settings,'storage') : loadConfig()
        // "没写 aggressive"要穿过 storage：normalizeConfig 为契约把缺键折成 false，直接合并会把这份
        // false 落盘，此后 ROUTER_KIT_T_AGGRESSIVE 就再也生效不了。patch 没提它、当前也不是显式值
        // 时把键摘掉，让归一化仍按"未设置"判；落盘前对同一件事再摘一次。
        const merged = { ...current, ...(patch ?? {}) }
        const patchSetsAggressive = Object.prototype.hasOwnProperty.call(patch ?? {}, "aggressive")
        if (!patchSetsAggressive && !__aggressiveExplicit.has(current)) delete merged.aggressive
        const next = normalizeConfig(merged, "rpc")
        const persisted = { ...next }
        if (!__aggressiveExplicit.has(next)) delete persisted.aggressive
        await ctx.storage.set("settings.v1", { schemaVersion: 1, settings: persisted, importedAt: Date.now() })
        runtimeConfig = next
        const savedAt = Date.now()
        __settingsSavedAt = savedAt
        try {
          recordDiagnostic({ level: "info", event: "config-save", message: `更新 ${Object.keys(patch ?? {}).join(",")}` })
        } catch {
          // 诊断缓冲挂了也不该让保存失败
        }
        try {
          await __rpcReg.events.emit("state", { settings: next, savedAt })
        } catch {
          // 没有订阅者时 emit 可以失败
        }
        return { settings: next, savedAt }
      }),

      getModelMap: async () => {
        await settleWithin(startupBinding.refresh(), 5000)
        return __readModelMap(ctx)
      },

      updateModelMap: ({ roles, workerVariants, ...unknown }) => commitConfig(async () => {
        if (Object.keys(unknown).length) throw Error('模型映射只接受 roles 和 workerVariants')
        await __writeModelMap(ctx, roles, workerVariants)
        if (Object.keys(roles ?? {}).length) await bindAgentModels(ctx, 'rpc')
        await notifyRolesChanged()
        try { recordDiagnostic({ level: "info", event: "model-map", message: "worker 模型映射已更新" }) } catch {}
        return __readModelMap(ctx)
      }),

      listModels: async ({ query } = {}) => {
        const warnings = []
        const models = await __listModels(ctx, query, warnings)
        return { models, warnings, refreshedAt: Date.now() }
      },

      refreshModels: async () => {
        const warnings = []
        const models = await __listModels(ctx, undefined, warnings)
        try {
          await __rpcReg.events.emit("modelsChanged", { count: models.length })
        } catch {
          // 同上：无订阅者不是错误
        }
        return { models, warnings, refreshedAt: Date.now() }
      },

      getDiagnostics: async ({ limit } = {}) => {
        // 没有判定过就不给这个字段，而不是给一个 properties 全 null 的对象：schema 里没有 null。
        const snapshot = latestDecision
        const result = {
          version:VERSION, logPath:logPath(),judgeLogPath:judgeLogDisabled() ? '已关闭' : judgeLogPath(),
          gate:process.env.ROUTER_KIT_T_GATE?.trim()==='0'?'off':gateModeNow(),parallel:maxParallel(),aggressive:aggressiveEnabled(),
          overrides:['GATE','GATE_MODE','MAX_PARALLEL','AGGRESSIVE','AGENT_MODELS'].filter(k=>{
            if(k==='MAX_PARALLEL' && loadConfig().maxParallel!==null) return false
            if(k==='AGGRESSIVE' && __aggressiveExplicit.has(loadConfig())) return false
            if(k==='AGENT_MODELS'||k==='GATE') return process.env['ROUTER_KIT_T_'+k]?.trim()==='0'
            return true
          }).map(k=>'ROUTER_KIT_T_'+k).filter(k=>process.env[k]!==undefined),
          effectiveJudge: __effectiveJudge(),
          logs: getDiagnostics(limit ?? 20),
          migration: __migrationState(),
        }
        if (snapshot && typeof snapshot === "object") {
          result.lastDecision = {
            at: Number(snapshot.at) || 0,
            tier: String(snapshot.tier ?? ""),
            source: String(snapshot.source ?? ""),
            rawTier: String(snapshot.rawTier ?? ""),
          }
        }
        return result
      },

      // rpc.js 契约保留这个方法名：重新从 storage 读一次设置并让它生效。
      retryMigration: async () => {
        const seeded = await initConfigFromStorage(ctx, { normalizeConfig, log, warnOnce })
        if (seeded) {
          runtimeConfig = seeded
          try {
            recordDiagnostic({ level: "info", event: "config-reload", message: "已从 storage 重新载入设置" })
          } catch {
            // 诊断缓冲挂了不影响结果
          }
          return { status: "done" }
        }
        return { status: "unknown", message: "storage 里还没有设置，当前用内置默认值" }
      },

      getDefaultAgent: async () => {
        const got = readDefaultAgent()
        let available = []
        try {
          const list = await settleWithin(ctx.agent?.list?.(),5000)
          const data = Array.isArray(list) ? list : Array.isArray(list?.data) ? list.data : []
          available = data
            .filter((a) => !a?.hidden)
            // default_agent 只能是主 agent：subagent 模式下无法作为新会话的入口。
            .filter((a) => {
              const mode = String(a?.mode ?? "").toLowerCase()
              return mode === "primary" || mode === "all" || mode === ""
            })
            .map((a) => (typeof a?.id === "string" ? a.id : ""))
            .filter(Boolean)
            .sort()
        } catch {
          available = []
        }
        return { value: got.value, configPath: got.path, available }
      },

      updateDefaultAgent: async ({ value }) => {
        const res = writeDefaultAgent(value)
        try {
          recordDiagnostic({ level: "info", event: "default-agent", message: `default_agent=${res.value}` })
        } catch {
          // 诊断缓冲挂了不影响写入结果
        }
        // writeDefaultAgent 返回 { value, path }，契约声明的是 { value, configPath }：在这里映射，
        // 不改内部函数的返回形状（别处还按 path 读）。
        return { value: res.value, configPath: res.path, ...(res.backupPath ? {backupPath:res.backupPath} : {}) }
      },
    })
    __rpcRegistry.set(__rpcLocation, __rpcReg)
    async function notifyRolesChanged() {
      try { await __rpcReg.events.emit('rolesChanged', { ok: true }) } catch {}
    }
    void startupBinding.started.then(notifyRolesChanged)
    try {
      recordDiagnostic({ level: "info", event: "rpc-register", message: "RPC 已注册" })
    } catch {
      // 诊断缓冲挂了不影响插件装配
    }
    // 预热运行时 provider 规格：判官的 baseURL/apiKey 对内置 provider（opencode-go 等）只能从 ctx 取，
    // 而取法是异步的、判官是同步的 —— 装配时先把缓存填上，判定那一轮才拿得到值。
    void warmProviderRuntime(ctx).catch(() => {})
    // 代写必须排在硬闸之前：硬闸用 throw 拒绝，一抛整条 execute.before 链就断，
    // 排在后面的钩子永远看不到这笔被拒的写入。
    await registerProxyAckTool(ctx)
    await registerProxyWrite(ctx)
    // The router permission gate guards the router agent because the static deny rules it replaced are gone.
    await registerRouterGate(ctx)
    // 同层：拒派要变成"返回文本"，这个包装必须在，否则钩子只能 throw。
    await registerSubagentWrap(ctx)
    // In-flight bookkeeping: complete on execute.after, release on experimental.idle, warn on the
    // 60 s beat. The cap belongs to the gate, not to tier routing.
    await registerInflightCompletion(ctx)
    const stopInflightWatch = startInflightWatch()
    // `router_cancel` / `router_inflight`: tools, not hooks. Stopping a runaway worker is independent of tier routing.
    await registerCancelTools(ctx)
    // `router_preflight`: same slot, same reason -- the router asks before it dispatches, so a
    // refusal costs no child session. Advisory only; the execute.before gate above stays final.
    await registerPreflightTool(ctx)
    // The orchestration nudge is orthogonal to tier routing.
    await registerOrchestrationNudge(ctx)
    // `/restart` lives here, next to the nudge: it registers a command, not a routing hook, so
    // It remains available when a stale plugin needs a reload.
    // `/modelmap` and `/judge` sit next to it for the same reason: they are commands, not routing
    // hooks, and their answers travel through `ctx.session.synthetic` (a command's return value is
    // discarded by the host).
    await registerRestartCommand(ctx)
    await registerInspectCommands(ctx)
    await registerToolResultTruncation(ctx)
    await registerAgentRetry(ctx)
    // Same slot, same reason: a cut-off worker is resumed whatever the routing mode is -- dispatch
    // happens here too, and a detached loop that nobody notices costs nothing.
    await registerRepairLoop(ctx, async () => {
      if (await startupBinding.refresh()) await notifyRolesChanged()
    })
    // `/modelmap` and `/judge` register as plugin commands (registerInspectCommands). Their answers travel as synthetic notices, which the desktop client stores but
    // may never render -- so each answer is also written to <tmpdir>\router-kit-t\<name>.txt and
    // the notice ends with that path. commands\modelmap.md and commands\judge.md are gone on
    // purpose: an md command injects its body as the prompt, which is precisely what these two must
    // not do. Do not add them back -- both names belong to the plugin now.
    /* ---- 1. capture the new turn's text and image state ---------------------------------- */
    await ctx.session.hook("prompt", async (event) => {
      const sessionID = String(event?.sessionID ?? "")
      if (sessionID && !agentBindingRetried.has(ctx)) {
        agentBindingRetried.add(ctx)
        // A first turn also retries when the registry took too long to initialize.
        void bindAgentModels(ctx, "first prompt", null, sessionID).then(notifyRolesChanged).catch((error) =>
          log(`agent models: first-prompt binding failed (${message(error)})`),
        )
      } else observeModelSelection(ctx, sessionID)
      try {
        // 每次 prompt（含切换会话）先同步作废自主规划身份；只有本次异步核验完成才可能重新授权。
        const selfPlanGeneration = beginSelfPlanPrompt(sessionID)
        if (!sessionID) return
        // base 预热的唯一机会：门的 handler 必须同步，"当前会话目录"只能从这里异步取到后缓存。
        // detached：拿不到只是留着这一行日志，本回合绝不因此等或失败。
        // 先按门的同一顺序写 ctx（顶层 directory -> location.directory -> worktree ->
        // location.worktree -> project.directory），异步的会话对象结果再补位——会话对象除了同样的
        // 顶层字段，还可能把目录放在 `location.directory` 里。
        rememberSessionDir(sessionID, ctxDirectory(ctx))
        if (typeof ctx?.session?.get === "function") {
          void Promise.resolve(ctx.session.get({ sessionID }))
            .then((session) => {
              const info = session && typeof session === "object" && "data" in session ? session.data : session
              rememberSessionDir(
                sessionID,
                dirField(info?.directory) ||
                  dirField(info?.location?.directory) ||
                  dirField(info?.worktree) ||
                  dirField(info?.location?.worktree) ||
                  ctxDirectory(ctx),
              )
              // parentID 一并记下：worker 写根账本的门要同步判定，只能靠这份预热缓存。
              rememberSessionParent(sessionID, info?.parentID)
              confirmedRootRouters.delete(sessionID)
              const infoID = info?.sessionID ?? info?.id
              if (info && (infoID === undefined || String(infoID) === sessionID) && info.agent === ROUTER_GATE_AGENT && !info.parentID) confirmedRootRouters.add(sessionID)
              confirmSelfPlanIdentity(sessionID, info, selfPlanGeneration)
            })
            .catch((error) => log(`session dir prewarm failed (${message(error)})`))
        }
        // #23-B/D：父会话 prompt 预热后异步对账（按 owner+父去重）；修订触发取消/unknown 占位。
        if (recoveryEnabled() && sessionID) {
          try {
            enforceRevisionForParent(ctx, sessionID)
            void requestRestartReconcile(ctx, sessionID)
          } catch (error) {
            log(`restart reconcile hook failed: ${message(error)}`)
          }
        }
        const text = typeof event?.prompt?.text === "string" ? event.prompt.text.trim() : ""
        const image = turnHasImage(event)
        const cur = sessionRow(sessionID)
        const turn = (Number(cur.turn) || 0) + 1
        // Bookkeeping only: no persistence here, so a chatty conversation does not rewrite the
        // state file on every message.
        sessions.set(sessionID, {
          ...cur,
          judgment: undefined,
          text,
          task: text || cur.task,
          image,
          turn,
          ts: Number(cur.ts) || Date.now(),
        })
        routerTurnDecisions.delete(sessionID)
        status.begin(sessionID,turn)
        log(`prompt session=${sessionID} turn=${turn} chars=${text.length}${image ? " image=yes" : ""}`)
        await maybeSegmentSession(ctx, event)
        await maybeCompactSession(ctx, event, turn)
      } catch (error) {
        log(`prompt hook failed: ${message(error)}`)
      }
    })

    /* ---- 2. decide the tier and rewrite this request's variant --------------------------- */
    await ctx.session.hook("experimental.model.resolve", async (event) => {
      const started = Date.now()
      let sessionID = ""
      let turn = 0
      let chars = 0
      try {
        if (typeof event?.kind === "string" && event.kind !== "primary") return
        sessionID = String(event?.sessionID ?? "")
        const model = event?.model ?? {}
        const providerID = String(model.providerID ?? "")
        const modelID = String(model.id ?? "")
        const label = `${providerID}/${modelID}`
        let judgeSource = "self"
        let judgeLabel = label

        const cfg = loadConfig()

        const cur = sessionRow(sessionID)
        turn = Number(cur.turn) || 0
        const text = typeof cur.text === "string" ? cur.text : ""
        chars = text.length
        const image = cur.image === true

        const trace = {}
        const record = (fields) => {
          const decision = {at:Date.now(),turn,model:label,source:fields.source,tier:fields.tier ?? '',rawTier:fields.raw_tier ?? '',
            judge:trace.path ? judgeLabel : '',path:trace.path || '',why:fields.degraded_reason || '',ms:Date.now()-started}
          if (status.decide(sessionID,decision)) {
            latestDecision = decision
            try {
              recordDiagnostic({level:fields.degraded?'warning':'info',event:'decision',message:`${fields.source} · ${decision.tier || '未改档'} · ${decision.ms}ms`})
              Promise.resolve(__rpcReg.events.emit('diagnostics',{logs:getDiagnostics(10)})).catch(()=>{})
            } catch {}
          }
          emitDecision({
            ts: new Date().toISOString(),
            session: sessionID,
            turn,
            chars,
            source: fields.source,
            tier: fields.tier ?? null,
            raw_tier: fields.raw_tier ?? null,
            type: fields.type ?? null,
            judge_source: fields.judge_source ?? judgeSource,
            judge: fields.judge ?? judgeLabel,
            degraded: fields.degraded ?? false,
            degraded_reason: fields.degraded_reason ?? null,
            judge_backend: fields.judge_backend ?? null,
            backend_tier: fields.backend_tier ?? null,
            mapped_tier: fields.mapped_tier ?? null,
            held_tier: fields.held_tier ?? null,
            applied_tier: fields.applied_tier ?? fields.tier ?? null,
            fallback_from: fields.fallback_from ?? null,
            triggered_by: fields.triggered_by ?? null,
            requested: fields.requested ?? null,
            expanded_tier: fields.expanded_tier ?? null,
            applied: fields.applied ?? fields.applied_tier ?? fields.tier ?? null,
            score: fields.score ?? null,
            ms: fields.ms ?? Date.now() - started,
          })
        }

        const worker = typeof event?.agent === 'string' ? event.agent : ''
        if (event?.kind === 'primary' && FIXED_VARIANT_WORKERS.has(worker)) await refreshWorkerVariants(ctx)
        const fixed = event?.kind === 'primary' && FIXED_VARIANT_WORKERS.has(worker) && typeof roleConfig.workerVariants?.[worker] === 'string'
          ? roleConfig.workerVariants[worker].trim() : ''
        if (fixed) {
          let names = null
          try {
            const listed = await withTimeout(ctx?.model?.list?.() ?? Promise.resolve([]), catalogTimeoutMs(), 'model list')
            const models = Array.isArray(listed) ? listed : (listed?.data ?? [])
            const actual = models.find(item => item?.enabled !== false && String(item?.providerID ?? '') === providerID && String(item?.id ?? item?.modelID ?? '') === modelID)
            if (actual) names = variantNames(actual.variants)
            else if (model.variants !== undefined) names = variantNames(model.variants)
          } catch (error) {
            log(`worker variant catalog unavailable (${message(error)})`)
          }
          const onDisk = variantsFromOpencodeConfig(providerID, modelID)
          if (names?.includes(fixed) && (!onDisk || onDisk.includes(fixed))) {
            event.model = { ...model, variant: fixed }
            record({ source: 'worker-variant', tier: fixed, raw_tier: fixed })
          } else {
            record({ source: 'worker-variant-unavailable', degraded: true, degraded_reason: `worker ${worker} variant ${fixed} unavailable for ${label}` })
          }
          return
        }

        // The picker is the other switch: an explicit non-default variant means the user has
        // decided, so this hook does not even call the judge. 这只覆盖"当前会话自己"手选的情况：
        // rt-* 子会话自己没有 variant，主会话的 pin 由下面短路链 0 号分支（inherit-pinned）传导过来。
        const pinned = typeof model.variant === "string" ? model.variant.trim() : ""
        if (!UNPINNED.has(pinned.toLowerCase())) {
          log(`session=${sessionID} turn=${turn}: picker pinned '${pinned}' -- hands off`)
          record({ source: "pinned", tier: pinned, raw_tier: pinned })
          return
        }

        await ensureCatalog(ctx)
        const declared = declaredFor(providerID, modelID, model)
        if (declared === null) {
          warnOnce(
            `novariants:${label}`,
            `model ${label} declares no variants -- leaving requests untouched (the plugin cannot write a variant the model does not advertise)`,
          )
          record({ source: "none" })
          return
        }

        // `model` is captured above; apply() replaces event.model with a copy so the original
        // stays readable for the fallback paths below.
        const apply = (tier) => {
          let clamped = clampTier(tier, declared)
          // "" = 声明里没有梯子内的档位（clampTier 的新返回值），与 undefined 同为"本轮不写
          // variant"：写一个空 variant 与不写不是一回事。
          if (clamped === undefined || clamped === "") return undefined
          // Hard floor against the on-disk declaration, which is always fresh (`readStamped`
          // re-stats on every call). `declared` may have come from the event or an override that
          // disagrees with the config the core actually validates; re-clamping against disk keeps
          // this plugin from writing a variant the core will reject. A model the config does not
          // name is left untouched -- absence is not a ban. (Known residual: the catalog snapshot
          // in `declaredFor` still never expires; this floor is the compensating guard, not a fix
          // for that.)
          const onDisk = variantsFromOpencodeConfig(providerID, modelID)
          if (onDisk && onDisk.length > 0) {
            const floored = clampTier(clamped, onDisk)
            // "" = 盘上声明里没有梯子内的档位：本轮不写 variant（写空串核心会拒），不是"没夹"。
            if (floored === "") clamped = undefined
            else if (floored) clamped = floored
          }
          // variant 为空就不加这个键：`{ ...model, variant: undefined }` 与不写不是一回事。
          if (!clamped) return undefined
          event.model = { ...model, variant: clamped }
          return clamped
        }

        const keep = (source, tier, extra = {}) => {
          const now = Date.now()
          // 单调守卫：写回之前同时比对内存 sessions 与 state 文件里的最新 turn。若本 resolve
          // 进入后，同 session 已有一个更新的 turn 落地（内存，或磁盘——磁盘兜住跨进程/热重载的
          // 漏判），本次就是"旧 resolve 覆盖新 turn"：不得 rememberSession、不得覆盖新状态；本
          // 请求的 model 只能投影到最新 applied（若合法，否则保持原请求不动），来源记成 stale。
          const memTurn = Number(sessions.get(sessionID)?.turn ?? 0)
          const diskTurn = Number(restoreSession(sessionID)?.turn ?? 0)
          const latestTurn = Math.max(memTurn, diskTurn)
          if (latestTurn > turn) {
            const latest = sessionRow(sessionID)
            const latestApplied =
              typeof latest.applied === "string" && rung(latest.applied) >= 0 ? latest.applied : ""
            let projected
            if (latestApplied) {
              projected = clampTier(latestApplied, declared)
              // "" 同 undefined：没有可写的档位，请求保持原样（不写空 variant）。
              if (projected) event.model = { ...model, variant: projected }
            }
            warnOnce(
              `stale-resolve:${sessionID}`,
              `resolve 竞态：session=${sessionID} 本判定 turn=${turn} 落后于最新 turn=${latestTurn}，不回写、不覆盖新状态`,
            )
            log(`session=${sessionID} turn=${turn} stale (latest turn=${latestTurn}) -> ${projected ?? "untouched"}`)
            // clamped 的投影可能是 ""（盘上声明没有梯内档）：决策记录里统一成 null，与其它分支同口径
            // （record({ tier: applied ?? null })），不让空串在记录里冒充一个档位。
            record({ source: "stale", tier: projected || null, raw_tier: tier, ...extra })
            return projected
          }
          const applied = apply(tier)
          // 同轮后续请求只映射档位，不重复写状态、刷新防降档时间或覆盖首次诊断。
          if (source === "reuse") return applied
          if (applied !== undefined) {
            rememberSession(sessionID, {
              ...cur,
              text,
              task: text || cur.task,
              appliedTask: (source === "inherit" ? (cur.appliedTask || cur.task || text) : text).slice(0, 2000),
              image,
              turn,
              tier,
              applied,
              appliedAt: now,
              ts: now,
            })
            routerTurnDecisions.set(sessionID, { sessionID, turn, tier })
          }
          log(`session=${sessionID} turn=${turn} ${source} -> ${tier}${applied !== tier ? ` (as ${applied ?? "untouched"})` : ""}`)
          record({ source, tier: applied ?? null, raw_tier: tier, ...extra, applied: applied ?? null })
          return applied
        }

        // --- short-circuit chain; first hit returns ---------------------------------------

        // 0. 主会话手选非 default 档位 = 判官关闭：rt-* 子会话直接继承该档位，不调判官。
        try {
          const owner = await resolveJudgeOwner(ctx, sessionID)
          if (
            owner &&
            owner.kind === "parent" &&
            typeof owner.variant === "string" &&
            owner.variant &&
            !UNPINNED.has(owner.variant.toLowerCase())
          ) {
            log(`session=${sessionID} turn=${turn}: inherit pinned '${owner.variant}' from ${owner.label} -- judge off`)
            keep("inherit-pinned", owner.variant)
            return
          }
        } catch (e) {
          warnOnce("inherit-pinned", `继承主会话档位失败：${e?.message ?? e}`)
        }

        // 1. The judge only sees text. Images are not special-cased: an image-only turn has no
        // task text, so keep the current tier or leave the request untouched.
        if (!text) {
          if (typeof cur.applied === "string" && rung(cur.applied) >= 0) {
            keep("inherit", cur.applied)
            return
          }
          log(`no task text session=${sessionID} turn=${turn} -- leaving the request untouched`)
          record({ source: "none" })
          return
        }

        // 2. Probe: an explicit tier for A/B testing, guarded like any other verdict.
        const probe = probeValue()
        if (probe) {
          if (!TIERS.includes(probe)) {
            log(`probe "${probe}" is not one of ${TIERS.join("/")} -- ignoring it`)
          } else {
            keep("probe", probe)
            return
          }
        }

        // 同轮并发与工具续跑共享判定（含降级）。每次仍按当前模型的声明映射。
        if (cur.judgment) {
          keep("reuse", await cur.judgment)
          return
        }

        // 3. Short message with no new-work signal: same task, same tier, no judge call.
        if (
          text.length <= INHERIT_MAX_CHARS &&
          !looksLikeNewWork(text) &&
          typeof cur.applied === "string" &&
          rung(cur.applied) >= 0
        ) {
          keep("inherit", cur.applied)
          return
        }

        // 4. Judge, then anti-drop, then apply.
        cur.judgment = Promise.resolve().then(judgeTurn)
        await cur.judgment

        async function judgeTurn() {
          let rawTier
          let type = null
          let source = "judge"
          let judged = false
          let judgeTier = null
          // 判官这轮的原始回复（语料用）：只写 judge 日志行尾 JSON，不参与判定。
          let verdictRaw = ""
          // 判官这一轮失败/跳过的短原因（写进 judge 日志的 why=）：成功留空由 logJudge 填 ok。
          let judgeWhy = ""
          const judgeStarted = Date.now()
          try {
            // The judge hops on this session's model (label/providerID/declared are already in hand).
            //
            // A `rt-*` child session is not the place the human picked a model -- the model on that
            // child is the provider default. Follow the owning router session instead, and when that
            // owner cannot be determined do NOT silently judge with the child's model: keep the
            // previous rung and say so once.
            let inheritJudge = null
            let unavailable = ""
            // 设置页「判官模型」有值 = 固定判官：它不依赖父会话模型，所以这里既不解析父链，
            // 也不让"父链缺失"把固定判官打成 fallback（那是跟随模式才有的失败形态）。
            const fixedJudge = String(cfg?.model ?? "").trim()
            if (fixedJudge) {
              judgeSource = "fixed"
              judgeLabel = fixedJudge
            } else {
              // Default: this session's own model is the judge's model.
              inheritJudge = { label, providerID, modelID, declared }
              const owner = await resolveJudgeOwner(ctx, sessionID)
              if (owner.kind === "parent") {
                const parentDeclared = declaredFor(owner.providerID, owner.modelID, null)
                if (parentDeclared === null) {
                  unavailable = `主会话模型 ${owner.label} 没声明任何档位`
                  judgeWhy = "parent-no-model"
                } else {
                  inheritJudge = {
                    label: owner.label,
                    providerID: owner.providerID,
                    modelID: owner.modelID,
                    declared: parentDeclared,
                  }
                  judgeSource = "parent"
                  judgeLabel = owner.label
                }
              } else if (owner.kind === "parent-missing") {
                unavailable = owner.reason
                judgeWhy = owner.code || "parent-unavailable"
                inheritJudge = null
                // 这一轮不会发出任何判官请求：judge 字段留空，避免日志看起来像打给了会话模型。
                judgeSource = "parent-unavailable"
                judgeLabel = ""
              }
              // "root" / "unknown": this session's own model is the right one.
            }
            if (unavailable) {
              source = "fallback"
              judgeSource = "parent-unavailable"
              rawTier = typeof cur.applied === "string" && rung(cur.applied) >= 0 ? cur.applied : "medium"
              warnOnce(
                `inherit-parent:${sessionID}`,
                `判官跟随 router 主会话失败（${unavailable}），本轮沿用上一档 (${rawTier}) -- 不回退到用子会话模型判`,
              )
              log(
                `judge skipped session=${sessionID} turn=${turn}: why=${judgeWhy || "parent-unavailable"} (${unavailable}) -> ${rawTier}`,
              )
            } else {
              // 判官读 provider 规格是同步的，而 ctx.provider.* 是异步的：这一轮先把目标 provider
              // 单独预热（命中缓存时是一次 no-op），保证 askJudge 里读不到空。
              // 外面再套一层 4 s 硬上限：list() 不 resolve 时，裸 await 会把 model.resolve 钩子挂死，
              // 整场会话跟着卡住；这里到点就当没预热过，判官继续走它自己的同步读。
              const __warmStart = Date.now()
              await settleWithin(
                warmProviderRuntime(ctx, [inheritJudge?.providerID ?? providerID, providerOf(String(cfg?.model ?? ""))]),
                4000,
                null,
              )
              const __warmMs = Date.now() - __warmStart
              if (__warmMs > 500) log(`judge warm slow: ${__warmMs}ms provider=${inheritJudge?.providerID ?? providerID}`)
              const verdict = await askJudge(text, inheritJudge, ctx,trace)
              judged = true
              verdictRaw = typeof verdict.raw === "string" ? verdict.raw : ""
              judgeTier = verdict.tier
              rawTier = combineTier(verdict.tier, verdict.type)
              type = verdict.type || null
              log(
                `judge session=${sessionID} turn=${turn} judge_source=${judgeSource} judge=${judgeLabel} verdict=${verdict.tier}/${verdict.type || "?"} -> ${rawTier}`,
              )
            }
          } catch (error) {
            // Timeout / non-200 / unparsable twice: keep what this conversation ran at, so a dead
            // judge does not silently reset every turn to the runtime baseline.
            source = "fallback"
            judgeWhy = judgeFailWhy(error)
            rawTier = typeof cur.applied === "string" && rung(cur.applied) >= 0 ? cur.applied : "medium"
            // A silently swallowed failure is the worst shape: the log looks alive while the judge
            // has been dead. warnOnce writes even when ROUTER_KIT_T_LOG is off, once per session.
            warnOnce(
              `inherit-judge:${sessionID}`,
              `判官跟随会话失败，本轮沿用上一档 (${rawTier}) -- ${message(error)}`,
            )
            log(`judge unavailable (${message(error)}) -- why=${judgeWhy} ${source} ${rawTier} judge=${judgeLabel}`)
          }

          // Anti-drop protects the previous applied tier only while retrying or continuing its task.
          // A different task has no cached prefix to protect; upgrades and equal tiers always pass.
          let finalTier = rawTier
          const holdMs = holdWindowMs()
          const appliedAt = Number(cur.appliedAt ?? 0)
          if (
            holdMs > 0 &&
            typeof cur.applied === "string" &&
            rung(cur.applied) >= 0 &&
            Number.isFinite(appliedAt) &&
            appliedAt > 0 &&
            started - appliedAt <= holdMs &&
            isRetryOfPreviousTask(text, cur.appliedTask) &&
            rung(finalTier) < rung(cur.applied)
          ) {
            log(`anti-drop session=${sessionID} turn=${turn}: ${finalTier} -> held at ${cur.applied} (retry of previous task)`)
            finalTier = cur.applied
          }

          keep(source, finalTier, { raw_tier: rawTier, type, degraded: source === "fallback", degraded_reason: source === "fallback" ? judgeWhy : null, held_tier: finalTier !== rawTier ? finalTier : null, applied_tier: finalTier })
          logJudge(judged, judgeTier, type, finalTier, Date.now() - judgeStarted, judgeWhy, {
            session: sessionID,
            turn,
            agent: judgeSource,
            judge: judgeLabel,
            judge_source: judgeSource,
            path: trace.path || null,
            text: clipForJudge(text),
            raw_chars: typeof text === "string" ? text.length : null,
            reply: verdictRaw ? verdictRaw.slice(0, 2000) : null,
          })
          return finalTier
        }
      } catch (error) {
        // Fail-safe: the request goes out exactly as it arrived.
        log(`resolve hook failed (${message(error)}) -- leaving the request untouched`)
        try {
          emitDecision({
            ts: new Date().toISOString(),
            session: sessionID,
            turn,
            chars,
            source: "none",
            tier: null,
            raw_tier: null,
            type: null,
            ms: Date.now() - started,
          })
        } catch {
          // nothing left to do
        }
      }
    })

    log("hooks registered: prompt, experimental.model.resolve")
    // Cleanup for a host that reloads plugins: stop the 60 s in-flight watcher. Nothing else here
    // owns a timer, so this is the whole teardown.
    return stopInflightWatch
  },
}

export default Plugin.define(__pluginDefinition)
