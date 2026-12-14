/**
 * run-bench.mjs — run the router-kit-t judge over a corpus, score against a reference key.
 *
 *   node run-bench.mjs --corpus <jsonl> --key <jsonl> [--limit N] [--concurrency N] [--assume-ms N] [--dry]
 *
 * corpus line (实际格式，见 data/tier-bench/corpus.jsonl):
 *   {"id":"A001","kind":"real|anchor","user_message":"<判官看到的用户消息>",
 *    "label_tier_set":[...],"short_turn":bool,...}
 *   - kind "real"  = 真实消息，按单值档位判据记 exact/±1/偏移/混淆矩阵。
 *   - kind "anchor" = 数据集锚点（数学题），只按候选档位集合判命中 + 格式体检，不计档位准确率。
 *   - short_turn=true 的条目不调模型（插件走 inherit），单列、不进任何聚合。
 * key line (参考答案，实际格式 label-a.jsonl / label-b.jsonl):
 *   {"id":"A001","tier":"low","excluded":false,...}
 *   - tier（别名 label_tier）: 单一参考档。anchor 的候选集合缺省取 corpus 的 label_tier_set。
 *   - excluded=true: 机器残片（CSV 切错列产生的代码/JSON 片段、纯异常串、Traceback、PS 错误日志、
 *     含评测器结论模板的自污染条目）。不进任何档位指标（exact、±1、偏移、混淆矩阵、锚点集合命中都排除），
 *     但保留在 results.jsonl 并打 excluded 标记，汇总单列一行。
 */
import { readFileSync, writeFileSync } from "node:fs"
import { join, dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { judgeOne, driftStatus } from "./judge-client.mjs"

const __dirname = dirname(fileURLToPath(import.meta.url))
const TIERS = ["low", "medium", "high", "xhigh", "max"]
const LADDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max"]
const rung = (t) => LADDER.indexOf(t)

function parseArgs(argv) {
  const args = { corpus: null, key: null, limit: 0, concurrency: 0, assumeMs: 0, dry: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === "--corpus") args.corpus = argv[++i]
    else if (a === "--key") args.key = argv[++i]
    else if (a === "--limit") args.limit = parseInt(argv[++i], 10) || 0
    else if (a === "--concurrency") args.concurrency = parseInt(argv[++i], 10) || 0
    else if (a === "--assume-ms") args.assumeMs = parseInt(argv[++i], 10) || 0
    else if (a === "--dry") args.dry = true
  }
  return args
}

function readJsonl(path) {
  const out = []
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const t = line.trim()
    if (!t) continue
    out.push(JSON.parse(t))
  }
  return out
}

/* 从 key（label 文件）拼参考对象；anchor 候选集合缺省回落 corpus 的 label_tier_set。 */
function refFor(key, c) {
  if (!key) return null
  return {
    label_tier: key.label_tier ?? key.tier ?? null,
    label_tier_set: key.label_tier_set ?? c?.label_tier_set ?? null,
  }
}

/* Pure summary computation over a results array (exported for testing). */
export function computeSummary(results) {
  const excluded = results.filter((r) => r.excluded === true)
  const shortTurn = results.filter((r) => r.excluded !== true && r.kind === "short_turn")
  const scored = results.filter((r) => r.excluded !== true && r.kind !== "short_turn")

  const real = scored.filter((r) => r.kind !== "anchor")
  const anchors = scored.filter((r) => r.kind === "anchor")

  /* ---- real 组：exact / ±1 / 每档偏移 / 混淆矩阵 ---- */
  const realSucceeded = real.filter((r) => r.finalTier)
  const realFailed = real.filter((r) => !r.finalTier)
  const withLabel = realSucceeded.filter(
    (r) => r.reference && typeof r.reference.label_tier === "string" && TIERS.includes(r.reference.label_tier),
  )

  let exact = 0
  let pm1 = 0
  for (const r of withLabel) {
    if (r.finalTier === r.reference.label_tier) exact++
    if (Math.abs(rung(r.finalTier) - rung(r.reference.label_tier)) <= 1) pm1++
  }
  const denom = withLabel.length

  const byRef = { low: [], medium: [], high: [], xhigh: [], max: [] }
  for (const r of withLabel) byRef[r.reference.label_tier].push(rung(r.finalTier))
  const offset = {}
  for (const t of TIERS) {
    if (byRef[t].length === 0) { offset[t] = null; continue }
    offset[t] = +(byRef[t].reduce((a, b) => a + b, 0) / byRef[t].length - rung(t)).toFixed(2)
  }
  let dsum = 0
  for (const r of withLabel) dsum += rung(r.finalTier) - rung(r.reference.label_tier)
  const overall = withLabel.length ? +(dsum / withLabel.length).toFixed(2) : null

  const mat = {}
  for (const t of TIERS) mat[t] = { low: 0, medium: 0, high: 0, xhigh: 0, max: 0 }
  for (const r of withLabel) mat[r.reference.label_tier][r.finalTier]++

  const lifts = realSucceeded.filter((r) => r.rawTier && r.rawTier !== r.finalTier)
  const liftsByType = {}
  for (const r of lifts) { const k = r.type || "?"; liftsByType[k] = (liftsByType[k] || 0) + 1 }

  /* ---- anchor 组：候选集合命中 + 格式鲁棒性（不报档位准确率） ---- */
  const anchorWithSet = anchors.filter(
    (r) => Array.isArray(r.reference?.label_tier_set) && r.reference.label_tier_set.length > 0,
  )
  const anchorParseOk = anchors.filter((r) => r.finalTier && TIERS.includes(r.finalTier)).length
  const anchorIllegal = anchors.filter((r) => r.finalTier && !TIERS.includes(r.finalTier)).length
  const anchorFailed = anchors.filter((r) => !r.finalTier).length

  let anchorHit = 0
  let anchorLower = 0
  let anchorUpper = 0
  for (const r of anchorWithSet) {
    if (!r.finalTier) continue
    const set = r.reference.label_tier_set
    const ordered = [...set].sort((a, b) => rung(a) - rung(b))
    const lo = ordered[0]
    const hi = ordered[ordered.length - 1]
    if (set.includes(r.finalTier)) anchorHit++
    if (r.finalTier === lo) anchorLower++
    if (r.finalTier === hi) anchorUpper++
  }

  /* ---- 高档位覆盖体检：参考档 xhigh/max 各多少条 + 判官命中 ----
   * 参考档计数必须看参考标签本身（real 组所有带合法档位的条目），不能只看判官判成功的子集，
   * 否则 xhigh/max 条目若判官超时/失败会被误当成"参考集没有高档"，触发错误的警告。 */
  const refLabeled = real.filter(
    (r) => r.reference && typeof r.reference.label_tier === "string" && TIERS.includes(r.reference.label_tier),
  )
  const refXhigh = refLabeled.filter((r) => r.reference.label_tier === "xhigh")
  const refMax = refLabeled.filter((r) => r.reference.label_tier === "max")
  const hitXhigh = refXhigh.filter((r) => r.finalTier === "xhigh").length
  const hitMax = refMax.filter((r) => r.finalTier === "max").length

  return {
    total: results.length,
    excludedCount: excluded.length,
    excludedIds: excluded.map((r) => r.id),
    shortTurn: shortTurn.length,
    shortIds: shortTurn.map((r) => r.id),
    real: {
      judged: real.length,
      succeeded: realSucceeded.length,
      failures: realFailed.length,
      exactHits: exact,
      exactDenom: denom,
      pm1Hits: pm1,
      pm1Denom: denom,
      offset,
      overall,
      mat,
      lifts: lifts.length,
      liftsByType,
    },
    anchor: {
      judged: anchors.length,
      withSet: anchorWithSet.length,
      parseOk: anchorParseOk,
      illegal: anchorIllegal,
      failed: anchorFailed,
      hit: anchorHit,
      denom: anchorWithSet.length,
      lower: anchorLower,
      upper: anchorUpper,
    },
    coverage: {
      xhighCount: refXhigh.length,
      xhighHits: hitXhigh,
      maxCount: refMax.length,
      maxHits: hitMax,
    },
  }
}

function pct(hit, denom) {
  return denom ? (hit / denom * 100).toFixed(1) + "%" : "0.0%"
}

function fmtOffset(v) {
  return v === null || v === undefined ? "n/a" : (v > 0 ? "+" : "") + v
}

export function printSummary(s) {
  const out = []
  out.push("==== tier-bench 汇总 ====")
  out.push(`total=${s.total}  short_turn=${s.shortTurn} 条（不调模型，单列）`)
  out.push(`excluded=${s.excludedCount} 条（已从指标剔除）`)
  if (s.excludedCount) out.push(`  excluded ids: ${s.excludedIds.join(" ")}`)

  out.push("")
  out.push(`── real 组（真实消息，单值档位判据）  judged=${s.real.judged}  succeeded=${s.real.succeeded}  failures=${s.real.failures}`)
  out.push(`  exact 命中率=${pct(s.real.exactHits, s.real.exactDenom)}  (${s.real.exactHits}/${s.real.exactDenom})`)
  out.push(`  ±1 命中率=${pct(s.real.pm1Hits, s.real.pm1Denom)}  (${s.real.pm1Hits}/${s.real.pm1Denom})`)
  out.push("  每档系统性偏移(判官均值−参考均值, 阶梯索引差):")
  for (const t of TIERS) {
    out.push(`    ${t}: ${fmtOffset(s.real.offset[t])}`)
  }
  out.push(`  整体偏移=${fmtOffset(s.real.overall)}`)
  out.push("  混淆矩阵(行=参考档, 列=判官 finalTier):")
  out.push("            " + TIERS.map((c) => c.padStart(6)).join(""))
  for (const t of TIERS) {
    out.push(`    ${t.padEnd(7)} ${TIERS.map((c) => String(s.real.mat[t][c]).padStart(6)).join("")}`)
  }
  out.push(`  rawTier≠finalTier(type 腿抬档) 计数=${s.real.lifts}/${s.real.succeeded}`)
  if (s.real.lifts) out.push(`    按 type: ${Object.entries(s.real.liftsByType).map(([k, v]) => `${k}=${v}`).join(" ")}`)

  out.push("")
  out.push(`── anchor 组（数学题，rubric 无对应判据，仅作格式与非法档位体检，不计档位准确率）  judged=${s.anchor.judged}`)
  out.push(`  候选集合命中率=${pct(s.anchor.hit, s.anchor.denom)}  (${s.anchor.hit}/${s.anchor.denom})  等于集合下界=${s.anchor.lower}  等于集合上界=${s.anchor.upper}`)
  out.push(`  格式鲁棒性: parseVerdict 可解析=${s.anchor.parseOk}  非法档位=${s.anchor.illegal}  超时/失败=${s.anchor.failed}`)

  out.push("")
  out.push(`── 高档位覆盖体检  参考档 xhigh=${s.coverage.xhighCount} 条(判官命中 ${s.coverage.xhighHits})  max=${s.coverage.maxCount} 条(判官命中 ${s.coverage.maxHits})`)
  if (s.coverage.xhighCount + s.coverage.maxCount === 0) {
    out.push("  警告：参考集内 xhigh/max 为 0，本次无法评估判官的上抬能力，以下分数只代表低档位表现。")
  }
  console.log(out.join("\n"))
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (!args.corpus || !args.key) {
    console.error("usage: run-bench.mjs --corpus <jsonl> --key <jsonl> [--limit N] [--concurrency N] [--assume-ms N] [--dry]")
    process.exit(2)
  }
  if (!driftStatus.ok) {
    console.error("[tier-bench] refusing: rubric drifted\n" + driftStatus.diff.join("\n"))
    process.exit(1)
  }

  const corpusAll = readJsonl(args.corpus)
  const keyAll = readJsonl(args.key)
  const keyMap = new Map(keyAll.map((k) => [String(k.id), k]))

  const concurrency = args.concurrency > 0
    ? args.concurrency
    : Number(process.env.ROUTER_KIT_T_BENCH_CONCURRENCY) > 0
      ? Number(process.env.ROUTER_KIT_T_BENCH_CONCURRENCY)
      : 4
  const corpus = args.limit > 0 ? corpusAll.slice(0, args.limit) : corpusAll

  const results = new Array(corpus.length)
  const judgedIdx = []
  let nExcluded = 0
  let nShortTurn = 0
  for (let i = 0; i < corpus.length; i++) {
    const c = corpus[i]
    const key = keyMap.get(String(c.id))
    const kind = c.kind ?? "normal"
    const isShortTurn = c.short_turn === true || kind === "short_turn"
    const reference = refFor(key, c)

    if (key?.excluded === true) {
      nExcluded++
      results[i] = {
        id: String(c.id), kind,
        excluded: true,
        reference,
        rawTier: null, type: null, finalTier: null, ms: 0, httpStatus: null,
        error: "excluded: 机器残片/非人话样本（label excluded=true），不进档位指标", skipped: true,
      }
    } else if (isShortTurn) {
      nShortTurn++
      results[i] = {
        id: String(c.id), kind: "short_turn",
        excluded: false,
        reference,
        rawTier: null, type: null, finalTier: null, ms: 0, httpStatus: null,
        error: "skipped: short_turn (plugin inherits, no judge call)", skipped: true,
      }
    } else {
      results[i] = {
        id: String(c.id), kind,
        excluded: false,
        reference,
        rawTier: null, type: null, finalTier: null, ms: 0, httpStatus: null, error: null,
      }
      judgedIdx.push(i)
    }
  }

  const assumeMs = args.assumeMs > 0 ? args.assumeMs : 1500
  const estSeconds = Math.ceil(judgedIdx.length / concurrency) * assumeMs / 1000
  console.log(`[tier-bench] corpus=${corpus.length} judged=${judgedIdx.length} excluded=${nExcluded} short_turn=${nShortTurn} concurrency=${concurrency}`)

  if (args.dry) {
    console.log("[tier-bench] dry mode: 不调模型，只做解析 / 字段可读 / excluded 计数校验")
    for (const i of judgedIdx) results[i].error = "dry: not judged"
    printSummary(computeSummary(results))
    return
  }

  console.log(`[tier-bench] 预计调用 ${judgedIdx.length} 次；按单请求 ${assumeMs}ms 假设，估算 ${estSeconds.toFixed(1)}s`)

  let cursor = 0
  async function worker() {
    while (true) {
      const k = cursor++
      if (k >= judgedIdx.length) return
      const i = judgedIdx[k]
      const c = corpus[i]
      const text = c.user_message ?? c.text
      const res = await judgeOne(text)
      results[i] = {
        id: String(c.id),
        kind: c.kind ?? "normal",
        excluded: false,
        reference: results[i].reference,
        rawTier: res.rawTier, type: res.type, finalTier: res.finalTier,
        ms: res.ms, httpStatus: res.httpStatus, error: res.error,
        replyText: res.replyText,
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, judgedIdx.length) }, () => worker()))

  writeFileSync(join(__dirname, "results.jsonl"), results.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8")
  printSummary(computeSummary(results))
}

function isMain() {
  try {
    if (typeof import.meta.main === "boolean") return import.meta.main
    return process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
  } catch {
    return false
  }
}

if (isMain()) {
  main().catch((e) => {
    console.error(e)
    process.exit(1)
  })
}
