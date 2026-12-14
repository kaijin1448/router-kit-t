#!/usr/bin/env node
// 卸载器：从全局 opencode.jsonc 撤掉插件条目，删除插件目录，但默认保住 data/。
// 零依赖。用法：node ./bin/uninstall.mjs [--purge] [--dry-run]
import fs from "node:fs"
import { ownership } from './ownership.mjs'
import { entryIsOurs } from './install.mjs'
import os from "node:os"
import path from "node:path"

const PLUGIN_ID = "./router-kit-t"
const args = process.argv.slice(2)
const PURGE = args.includes("--purge")
const DRY = args.includes("--dry-run")

// ---------------------------------------------------------------- JSONC 极简处理
// 与 install.mjs 同款扫描器：只做「判断条目 / 删掉条目」两件事，注释与缩进原样保留。

function tokenize(text) {
  const tokens = []
  let i = 0
  while (i < text.length) {
    const c = text[i]
    if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++
      continue
    }
    if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2)
      i = end < 0 ? text.length : end + 2
      continue
    }
    if (c === '"') {
      let j = i + 1
      while (j < text.length) {
        if (text[j] === "\\") {
          j += 2
          continue
        }
        if (text[j] === '"') break
        j++
      }
      const raw = text.slice(i + 1, j)
      tokens.push({ type: "string", value: raw.replace(/\\"/g, '"').replace(/\\\\/g, "\\"), start: i, end: j + 1 })
      i = j + 1
      continue
    }
    if (c === "{" || c === "}" || c === "[" || c === "]" || c === ":" || c === ",") {
      tokens.push({ type: "punct", value: c, start: i, end: i + 1 })
      i++
      continue
    }
    if (/\s/.test(c) || c === "\uFEFF") {
      i++
      continue
    }
    let j = i
    while (j < text.length && !/[\s,{}[\]:]/.test(text[j])) j++
    tokens.push({ type: "literal", value: text.slice(i, j), start: i, end: j })
    i = j
  }
  return tokens
}

function findTopLevelArray(text, key) {
  const tokens = tokenize(text)
  let depth = 0
  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k]
    if (t.type === "punct" && (t.value === "{" || t.value === "[")) {
      depth++
      continue
    }
    if (t.type === "punct" && (t.value === "}" || t.value === "]")) {
      depth--
      continue
    }
    if (depth !== 1) continue
    if (t.type !== "string" || t.value !== key) continue
    if (tokens[k + 1]?.value !== ":") continue

    const openIdx = k + 2
    if (tokens[openIdx]?.value !== "[") return { error: `顶层 ${key} 不是数组，拒绝改动` }
    let d = 0
    let closeIdx = -1
    for (let n = openIdx; n < tokens.length; n++) {
      if (tokens[n].value === "[") d++
      else if (tokens[n].value === "]") {
        d--
        if (d === 0) {
          closeIdx = n
          break
        }
      }
    }
    if (closeIdx < 0) return { error: `顶层 ${key} 数组未闭合，拒绝改动` }

    const entries = []
    let cur = null
    let inner = 0
    for (const tok of tokens.slice(openIdx + 1, closeIdx)) {
      if (tok.type === "punct" && (tok.value === "{" || tok.value === "[")) inner++
      else if (tok.type === "punct" && (tok.value === "}" || tok.value === "]")) inner--
      else if (tok.type === "punct" && tok.value === "," && inner === 0) {
        if (cur) {
          entries.push(cur)
          cur = null
        }
        continue
      }
      if (!cur) cur = { tokens: [], start: tok.start, end: tok.end }
      cur.tokens.push(tok)
      cur.end = tok.end
    }
    if (cur) entries.push(cur)
    return { open: tokens[openIdx], close: tokens[closeIdx], entries }
  }
  return null
}

const normalizeId = (v) => String(v).trim().replace(/\/+$/, "").replace(/^\.\//, "")

function stripJsonc(text) {
  let out = ""
  let i = 0
  while (i < text.length) {
    const c = text[i]
    if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++
      continue
    }
    if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2)
      i = end < 0 ? text.length : end + 2
      continue
    }
    if (c === '"') {
      let j = i + 1
      while (j < text.length) {
        if (text[j] === "\\") {
          j += 2
          continue
        }
        if (text[j] === '"') break
        j++
      }
      out += text.slice(i, j + 1)
      i = j + 1
      continue
    }
    out += c
    i++
  }
  let clean = ""
  for (let k = 0; k < out.length; k++) {
    const c = out[k]
    if (c === '"') {
      let j = k + 1
      while (j < out.length) {
        if (out[j] === "\\") {
          j += 2
          continue
        }
        if (out[j] === '"') break
        j++
      }
      clean += out.slice(k, j + 1)
      k = j
      continue
    }
    if (c === ",") {
      let j = k + 1
      while (j < out.length && /\s/.test(out[j])) j++
      if (out[j] === "}" || out[j] === "]") continue
    }
    clean += c
  }
  return clean.replace(/^\uFEFF/, "")
}

const quoteCount = (s) => {
  let n = 0
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "\\") {
      i++
      continue
    }
    if (s[i] === '"') n++
  }
  return n
}

/** 被删片段自带的括号/引号数取负，就是允许的结构增量。 */
const deltas = (snippet) => ({
  "{": -(snippet.split("{").length - 1),
  "}": -(snippet.split("}").length - 1),
  "[": -(snippet.split("[").length - 1),
  "]": -(snippet.split("]").length - 1),
  '"': -quoteCount(snippet),
})

function structuralCheck(before, after, expected) {
  for (const ch of ["{", "}", "[", "]"]) {
    const delta = after.split(ch).length - before.split(ch).length
    if (delta !== expected[ch]) return `括号 ${ch} 计数变化 ${delta}，预期 ${expected[ch]}`
  }
  const qdelta = quoteCount(after) - quoteCount(before)
  if (qdelta !== expected['"']) return `引号数变化 ${qdelta}，预期 ${expected['"']}`

  const a = before.split("\n")
  const b = after.split("\n")
  let p = 0
  while (p < a.length && p < b.length && a[p] === b[p]) p++
  let s = 0
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++
  const removed = a.length - p - s
  const added = b.length - p - s
  if (removed > 1 || added > 1) return `改动散落在多处（删除 ${removed} 行 / 新增 ${added} 行），拒绝写入`
  return null
}

function safeParse(text) {
  try {
    return JSON.parse(stripJsonc(text))
  } catch {
    return null
  }
}

function matchesEntry(entry) {
  if (typeof entry === "string") return normalizeId(entry) === normalizeId(PLUGIN_ID)
  if (entry && typeof entry === "object") {
    return [entry.package, entry.name].some((v) => typeof v === "string" && normalizeId(v) === normalizeId(PLUGIN_ID))
  }
  return false
}

/** 删掉一处条目，返回新文本；校验不过则返回 error。 */
function removeOneEntry(text) {
  const found = findTopLevelArray(text, "plugins")
  if (!found || found.error) return { error: found?.error ?? "找不到顶层 plugins 数组" }
  const idx = found.entries.findIndex(entryIsOurs)
  if (idx < 0) return { error: "条目不存在" }

  const entries = found.entries
  const entry = entries[idx]
  let start
  let end

  if (entries.length === 1) {
    start = found.open.end
    end = found.close.start
  } else if (idx < entries.length - 1) {
    // 删条目本身 + 紧跟其后的逗号
    const commaAt = text.indexOf(",", entry.end)
    start = entry.start
    end = commaAt < 0 ? entry.end : commaAt + 1
  } else {
    // 末条：从它前面那个逗号开始删
    const prevEnd = entries[idx - 1].end
    const commaAt = text.indexOf(",", prevEnd)
    start = commaAt < 0 ? entry.start : commaAt
    end = entry.end
  }

  const removedText = text.slice(start, end)
  const next = text.slice(0, start) + text.slice(end)
  const bad = structuralCheck(text, next, deltas(removedText))
  if (bad) return { error: bad }
  const parsed = safeParse(next)
  if (!parsed || !Array.isArray(parsed.plugins)) return { error: "删除后自检解析不通过" }
  if (parsed.plugins.some(matchesEntry)) return { error: "删除后仍能匹配到该条目" }
  return { next, removedText }
}

function pickConfigFile(configDir) {
  const jsonc = path.join(configDir, "opencode.jsonc")
  const json = path.join(configDir, "opencode.json")
  if (fs.existsSync(jsonc)) return jsonc
  if (fs.existsSync(json)) return json
  return null
}

// ---------------------------------------------------------------- 主流程

function main() {
  const home = os.homedir()
  const configDir = process.env.OPENCODE_CONFIG_DIR || path.join(home, ".config", "opencode")
  const pkgTarget = path.join(configDir, "router-kit-t")
  const dataDir = path.join(pkgTarget, "data")
  const owner = ownership(configDir)

  if (!fs.existsSync(configDir)) throw new Error(`OpenCode 配置目录不存在：${configDir}`)

  // 1) 撤登记
  const configFile = pickConfigFile(configDir)
  let configNote = "配置文件不存在，无需改动"
  let backup = null
  if (configFile) {
    let text = fs.readFileSync(configFile, "utf8")
    let changed = false
    for (let i = 0; i < 10; i++) {
      const found = findTopLevelArray(text, "plugins")
      if (!found || found.error) break
      if (!found.entries.some(entryIsOurs)) break
      const res = removeOneEntry(text)
      if (!res.next) throw new Error(`配置未写入：${res.error}`)
      text = res.next
      changed = true
    }
    if (changed) {
      if (DRY) {
        configNote = `[dry-run] 将从 ${configFile} 移除条目`
      } else {
        backup = `${configFile}.bak-${Date.now()}`
        fs.writeFileSync(backup, fs.readFileSync(configFile, "utf8"), "utf8")
        const tmp = `${configFile}.tmp-${process.pid}`
        fs.writeFileSync(tmp, text, "utf8")
        fs.renameSync(tmp, configFile)
        configNote = `已从 ${configFile} 移除（备份 ${path.basename(backup)}）`
      }
    } else {
      configNote = `${configFile} 里没有这条登记，跳过`
    }
  }

  // 2) data/ 先搬家，再删目录
  let dataBackup = null
  if (fs.existsSync(dataDir)) {
    dataBackup = path.join(configDir, `router-kit-t-data-backup-${Date.now()}`)
    if (!DRY) {
      try {
        fs.renameSync(dataDir, dataBackup)
      } catch {
        // 跨卷或被占用时退回复制
        fs.cpSync(dataDir, dataBackup, { recursive: true })
        fs.rmSync(dataDir, { recursive: true, force: true })
      }
    }
  }

  const mdNotes = owner.remove(DRY)

  console.log(configNote)
  if (dataBackup && DRY) console.log(`[dry-run] 将把 data/ 备份到 ${dataBackup}`)
  else if (dataBackup) console.log(`data/ 已备份到 ${dataBackup}`)
  else console.log("没有 data/ 需要保留")
  if (!DRY) console.log(fs.existsSync(pkgTarget) ? `插件目录仍在：${pkgTarget}` : `插件目录已删除：${pkgTarget}`)
  console.log(mdNotes.length ? mdNotes.join("\n") : "没有本包的 agent / command 需要清理")

  // 3) --purge：连同数据备份一起删
  if (PURGE) {
    const purged = []
    const candidates = fs
      .readdirSync(configDir)
      .filter((n) => n === path.basename(dataBackup ?? "") || n.startsWith("router-kit-t-data-backup-"))
    for (const name of candidates) {
      const p = path.join(configDir, name)
      if (DRY) {
        console.log(`[dry-run] 将删除备份 ${p}`)
        continue
      }
      fs.rmSync(p, { recursive: true, force: true })
      purged.push(p)
    }
    if (!DRY) console.log(purged.length ? `已删除数据备份 ${purged.length} 份` : "没有数据备份可删")
  }

  const legacy = path.join(home, ".router-kit-t")
  if (fs.existsSync(legacy)) console.log(`注：旧数据目录仍在 ${legacy}（不自动删，确认没用可手动删）`)
  if (!DRY) console.log("请在 OpenCode 中确认 Router 已卸载；必要时使用 /reload。")
  return 0
}

try {
  process.exitCode = main()
} catch (e) {
  console.error(`卸载失败：${e?.message ?? e}`)
  process.exitCode = 1
}
