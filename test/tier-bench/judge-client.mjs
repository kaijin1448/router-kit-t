/**
 * judge-client.mjs — router-kit-t tier-bench harness, judge driver.
 *
 * Replicates the plugin's `askJudge` exactly (it is not exported), importing what IS
 * exported (parseVerdict, combineTier, resolveJudgeKey). The rubric is kept in rubric.txt
 * (single source of truth, generated from the plugin source); on load we re-extract the
 * rubric from the plugin source and refuse to judge if rubric.txt has drifted.
 *
 * What must stay faithful to plugin/router-kit-t.js:
 *   - JUDGE_SYSTEM_PROMPT / TIER_ONLY_PROMPT  (L98-117)
 *   - request body: temperature 0, thinking disabled, max_tokens = cfg.maxTokens (default 256), stream false
 *   - transport/HTTP failure = no retry; only a parse failure gets the one tier-only retry
 *   - clipForJudge (4000 chars: 3200 head + 600 tail)
 *   - completionsUrl (append /chat/completions unless already there)
 *   - model id sent WITHOUT the provider prefix (bare id)
 *   - key resolution delegated to the imported resolveJudgeKey (keyEnv env -> auth.json)
 */
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join, dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { parseVerdict, combineTier, resolveJudgeKey } from "../../plugin/router-kit-t.js"

const __dirname = dirname(fileURLToPath(import.meta.url))
const PLUGIN_PATH = join(__dirname, "..", "..", "plugin", "router-kit-t.js")
const RUBRIC_PATH = join(__dirname, "rubric.txt")

const DEFAULT_TIMEOUT_MS = 8000
/** Mirrors the plugin's maxTokens invariants: default 256, legal 16–4096, out-of-range is clamped. */
const MAX_TOKENS_DEFAULT = 256
const MAX_TOKENS_MIN = 16
const MAX_TOKENS_MAX = 4096
const JUDGE_MAX_CHARS = 4000
const JUDGE_HEAD_CHARS = 3200
const JUDGE_TAIL_CHARS = 600

/* ------------------------------------------------------------------ config ---
 * replicate plugin normalizeConfig / loadConfig (loadConfig is not exported)
 * --------------------------------------------------------------------------- */
function homeDir() {
  return process.env.USERPROFILE || process.env.HOME || homedir()
}
function configPath() {
  return process.env.ROUTER_KIT_T_CONFIG ?? join(homeDir(), ".router-kit-t", "judge.json")
}
function normalizeConfig(raw) {
  const timeout = Number(raw?.timeoutMs)
  const rawTokens = raw?.maxTokens
  const tokensNumberish =
    typeof rawTokens === "number" || (typeof rawTokens === "string" && rawTokens.trim() !== "")
  const tokens = tokensNumberish ? Number(rawTokens) : NaN
  const keyEnv = typeof raw?.keyEnv === "string" ? raw.keyEnv.trim() : ""
  return {
    baseUrl: typeof raw?.baseUrl === "string" ? raw.baseUrl.trim() : "",
    model: typeof raw?.model === "string" ? raw.model.trim() : "",
    keyEnv: keyEnv || "ROUTER_KIT_JUDGE_KEY",
    timeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_TIMEOUT_MS,
    maxTokens:
      Number.isFinite(tokens) && Number.isInteger(tokens)
        ? Math.min(Math.max(tokens, MAX_TOKENS_MIN), MAX_TOKENS_MAX)
        : MAX_TOKENS_DEFAULT,
    mode: typeof raw?.mode === "string" && raw.mode.trim() ? raw.mode.trim().toLowerCase() : "auto",
  }
}
export function loadConfig() {
  let raw
  try {
    raw = JSON.parse(readFileSync(configPath(), "utf8"))
  } catch (error) {
    if (error?.code === "ENOENT") return normalizeConfig(null)
    throw new Error(`judge config ${configPath()} unreadable (${error?.message ?? error})`)
  }
  return normalizeConfig(raw)
}

/* ------------------------------------------------ helpers replicated from plugin --- */
function clipForJudge(text) {
  const source = typeof text === "string" ? text : String(text ?? "")
  if (source.length <= JUDGE_MAX_CHARS) return source
  return `${source.slice(0, JUDGE_HEAD_CHARS)}\n…\n${source.slice(source.length - JUDGE_TAIL_CHARS)}`
}
function completionsUrl(baseUrl) {
  const trimmed = String(baseUrl ?? "").replace(/\/+$/, "")
  return /\/chat\/completions$/.test(trimmed) ? trimmed : `${trimmed}/chat/completions`
}
function providerOf(model) {
  const name = String(model ?? "").trim()
  const slash = name.indexOf("/")
  return slash > 0 ? name.slice(0, slash) : ""
}
function extractContent(body) {
  const content = body?.choices?.[0]?.message?.content
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .map((p) => (typeof p === "string" ? p : typeof p?.text === "string" ? p.text : ""))
      .join("")
  }
  return ""
}

/* ------------------------------------------------ rubric extraction (source = truth) --- */
function jsUnescape(s) {
  return s.replace(/\\(.)/g, (_, c) => ({ n: "\n", t: "\t", r: "\r", '"': '"', "'": "'", "\\": "\\" }[c] ?? c))
}
function extractJudgePrompt(source) {
  const anchor = "const JUDGE_SYSTEM_PROMPT = ["
  const start = source.indexOf(anchor)
  if (start < 0) throw new Error("JUDGE_SYSTEM_PROMPT not found in plugin source")
  const end = source.indexOf('].join("\\n")', start)
  if (end < 0) throw new Error("JUDGE_SYSTEM_PROMPT .join not found in plugin source")
  const body = source.slice(start + anchor.length, end)
  const parts = []
  const re = /"((?:[^"\\]|\\.)*)"/g
  let m
  while ((m = re.exec(body)) !== null) parts.push(jsUnescape(m[1]))
  return parts.join("\n")
}
function extractTierOnlyPrompt(source) {
  const re = /const TIER_ONLY_PROMPT\s*=\s*\r?\n\s*'((?:[^'\\]|\\.)*)'/
  const m = re.exec(source)
  if (!m) throw new Error("TIER_ONLY_PROMPT not found in plugin source")
  return jsUnescape(m[1])
}
function extractFromSource() {
  const source = readFileSync(PLUGIN_PATH, "utf8")
  return {
    system: extractJudgePrompt(source),
    tierOnly: extractTierOnlyPrompt(source),
    bodyOk: source.includes("max_tokens: cfg.maxTokens") && source.includes('thinking: { type: "disabled" }'),
  }
}

/* ------------------------------------------------ rubric.txt --- */
function extractSection(text, marker) {
  const startTag = `<<<${marker}>>>`
  const endTag = `<<<END_${marker}>>>`
  const s = text.indexOf(startTag)
  const e = text.indexOf(endTag)
  if (s < 0 || e < 0) throw new Error(`rubric.txt missing ${marker} section`)
  return text.slice(s + startTag.length, e).replace(/^\r?\n/, "").replace(/\r?\n$/, "")
}
function diffLines(a, b) {
  const al = a.split("\n")
  const bl = b.split("\n")
  const out = []
  const n = Math.max(al.length, bl.length)
  for (let i = 0; i < n; i++) {
    if (al[i] !== bl[i]) {
      out.push(`  line ${i + 1}:\n    source : ${JSON.stringify(al[i] ?? "<missing>")}\n    rubric : ${JSON.stringify(bl[i] ?? "<missing>")}`)
    }
  }
  return out
}

function runDriftCheck() {
  let src
  try {
    src = extractFromSource()
  } catch (error) {
    return { ok: false, error: `cannot extract rubric from plugin source: ${error.message}`, diff: [], system: null, tierOnly: null }
  }
  const diffs = []
  let rbSystem = null
  let rbTierOnly = null
  try {
    const rubricText = readFileSync(RUBRIC_PATH, "utf8")
    rbSystem = extractSection(rubricText, "JUDGE_SYSTEM_PROMPT")
    rbTierOnly = extractSection(rubricText, "TIER_ONLY_PROMPT")
  } catch (error) {
    diffs.push(`rubric.txt unavailable (${error?.code ?? error?.message ?? error}) — regenerate: node judge-client.mjs --emit-rubric > rubric.txt`)
  }
  if (rbSystem !== null && src.system !== rbSystem) {
    diffs.push("JUDGE_SYSTEM_PROMPT drifted. Diff (source vs rubric.txt):")
    diffs.push(...diffLines(src.system, rbSystem))
  }
  if (rbTierOnly !== null && src.tierOnly !== rbTierOnly) {
    diffs.push("TIER_ONLY_PROMPT drifted. Diff (source vs rubric.txt):")
    diffs.push(...diffLines(src.tierOnly, rbTierOnly))
  }
  if (!src.bodyOk) diffs.push("request body drifted: max_tokens is no longer cfg.maxTokens and/or thinking is no longer disabled")
  if (diffs.length > 0) {
    return { ok: false, error: "rubric/request drifted from plugin source", diff: diffs, system: src.system, tierOnly: src.tierOnly }
  }
  return { ok: true, error: null, diff: [], system: src.system, tierOnly: src.tierOnly }
}

export const driftStatus = runDriftCheck()
export const judgeSystemPrompt = driftStatus.system
export const tierOnlyPrompt = driftStatus.tierOnly

/* ------------------------------------------------ judgeOne --- */
function benchTimeout(opts) {
  if (Number(opts?.timeoutMs) > 0) return Number(opts.timeoutMs)
  const env = Number(process.env.ROUTER_KIT_T_BENCH_TIMEOUT_MS)
  return env > 0 ? env : 15000
}

export async function judgeOne(userMessage, opts = {}) {
  if (!driftStatus.ok) {
    return {
      rawTier: null, type: null, finalTier: null, ms: 0,
      httpStatus: null, replyText: "", error: `rubric drift refused: ${driftStatus.error}`,
    }
  }
  const started = Date.now()
  let httpStatus = null
  try {
    const cfg = loadConfig()
    if (!cfg.baseUrl || !cfg.model) throw new Error("judge is not configured (baseUrl/model empty)")
    const url = completionsUrl(cfg.baseUrl)
    const key = resolveJudgeKey(cfg) // imported; env var named by keyEnv, else auth.json[provider]
    const headers = { "Content-Type": "application/json" }
    if (key) headers.Authorization = `Bearer ${key}`
    const task = clipForJudge(userMessage)
    const provider = providerOf(cfg.model)
    const modelId = provider ? cfg.model.trim().slice(provider.length + 1) : cfg.model

    const request = async (systemPrompt) => {
      let response
      try {
        response = await fetch(url, {
          method: "POST",
          headers,
          body: JSON.stringify({
            model: modelId,
            messages: [
              { role: "system", content: systemPrompt },
              { role: "user", content: task },
            ],
            temperature: 0,
            thinking: { type: "disabled" },
            max_tokens: cfg.maxTokens,
            stream: false,
          }),
          signal: AbortSignal.timeout(benchTimeout(opts)),
        })
      } catch (error) {
        const err = new Error(
          `judge transport ${error?.name === "TimeoutError" || error?.name === "AbortError" ? "timeout" : error?.message ?? error}`,
        )
        err.httpStatus = null
        throw err
      }
      httpStatus = response?.status ?? null
      if (!response || response.ok !== true) {
        const err = new Error(`judge HTTP ${response?.status ?? "?"}`)
        err.httpStatus = httpStatus
        throw err
      }
      return extractContent(await response.json())
    }

    const first = await request(judgeSystemPrompt)
    let replyText = first
    let verdict
    try {
      verdict = parseVerdict(first) // imported
    } catch (error) {
      const second = await request(tierOnlyPrompt) // the one tier-only retry on parse failure
      replyText = second
      verdict = parseVerdict(second)
    }
    const finalTier = combineTier(verdict.tier, verdict.type) // imported; never "improved"
    return {
      rawTier: verdict.tier,
      type: verdict.type,
      finalTier,
      ms: Date.now() - started,
      httpStatus: 200,
      replyText,
      error: null,
    }
  } catch (error) {
    return {
      rawTier: null, type: null, finalTier: null,
      ms: Date.now() - started,
      httpStatus: error?.httpStatus ?? httpStatus ?? null,
      replyText: "",
      error: String(error?.message ?? error),
    }
  }
}

/* ------------------------------------------------ rubric.txt emission --- */
export function buildRubricText(system, tierOnly) {
  return [
    "# router-kit-t 判官 rubric —— 逐字副本（盲标唯一标准，勿改）",
    `# 出处: ${PLUGIN_PATH}`,
    "#   JUDGE_SYSTEM_PROMPT  L98-115（join(\"\\n\") 后的完整串）",
    "#   TIER_ONLY_PROMPT     L116-117",
    "# 生成: tier-bench harness（node judge-client.mjs --emit-rubric，从插件源码逐字提取）",
    "# 机器按 <<<...>>> 标记切分本节；请勿增删任何一行或一个字符。",
    "",
    "<<<JUDGE_SYSTEM_PROMPT>>>",
    system,
    "<<<END_JUDGE_SYSTEM_PROMPT>>>",
    "<<<TIER_ONLY_PROMPT>>>",
    tierOnly,
    "<<<END_TIER_ONLY_PROMPT>>>",
    "",
  ].join("\n")
}

/* ------------------------------------------------ CLI --- */
function isMain() {
  try {
    if (typeof import.meta.main === "boolean") return import.meta.main
    return process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
  } catch {
    return false
  }
}

if (isMain()) {
  const args = process.argv.slice(2)
  if (args[0] === "--emit-rubric") {
    const src = extractFromSource()
    process.stdout.write(buildRubricText(src.system, src.tierOnly))
    process.exit(0)
  }
  if (args[0] === "--probe-one" && args[1] !== undefined) {
    const text = args.slice(1).join(" ")
    const res = await judgeOne(text)
    process.stdout.write(JSON.stringify(res) + "\n")
    process.exit(res.error ? 1 : 0)
  }
  // default: drift check only
  if (!driftStatus.ok) {
    process.stderr.write("[tier-bench] RUBRIC DRIFT — refusing to judge:\n" + driftStatus.diff.join("\n") + "\n")
    process.exit(1)
  }
  process.stdout.write("[tier-bench] drift check OK: rubric.txt matches plugin source\n")
  process.exit(0)
}
