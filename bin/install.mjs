#!/usr/bin/env node
// 安装器：把包内插件复制进 OpenCode 配置目录，并在全局 opencode.jsonc 登记插件条目。
// 零依赖（只用 node: 内置模块）。幂等：重复执行只逐文件覆盖，从不删文件、从不动 data/。
//
// 用法：router-kit-t [--dry-run]
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { ownership, pluginFiles as PLUGIN_FILES, docs } from './ownership.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = path.resolve(HERE, "..")
const PLUGIN_ID = "./router-kit-t"
const DRY = process.argv.slice(2).includes("--dry-run")

// ---------------------------------------------------------------- JSONC 极简处理
// 只为一个动作服务：在顶层数组里追加/判断一个条目。注释、尾逗号、缩进原样保留。

/** 扫描成 token，丢掉注释与空白。字符串 token 保留起止偏移，供原地插入。 */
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

/** 找到顶层 `"key": [` 的数组，返回括号 token 与按逗号切开的条目。 */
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

/** 条目是否就是这个包：字符串形态、或对象里的 package/name 字段。 */
export function entryIsOurs(entry) {
  const t = entry.tokens
  if (t.length === 1 && t[0].type === "string") return normalizeId(t[0].value) === normalizeId(PLUGIN_ID)
  let depth = 0
  for (let k = 0; k < t.length; k++) {
    if (t[k].type === 'punct') {
      if (['{','['].includes(t[k].value)) depth++
      if (['}',']'].includes(t[k].value)) depth--
    }
    if (depth !== 1) continue
    if (t[k].type !== "string") continue
    if (t[k].value !== "package" && t[k].value !== "name") continue
    if (t[k + 1]?.value !== ":" || t[k + 2]?.type !== "string") continue
    if (normalizeId(t[k + 2].value) === normalizeId(PLUGIN_ID)) return true
  }
  return false
}

/** 校验用：去注释 + 去尾逗号，让 JSON.parse 能吃。仅用于自检，不用于写出。 */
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

/** 插入片段自带的括号/引号数，就是允许的结构增量。 */
const deltas = (snippet) => ({
  "{": snippet.split("{").length - 1,
  "}": snippet.split("}").length - 1,
  "[": snippet.split("[").length - 1,
  "]": snippet.split("]").length - 1,
  '"': quoteCount(snippet),
})

/** 结构不变量：括号与引号增量必须与插入片段一致、行级 diff 只有一处增删。 */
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

export function configHasPlugin(configText) {
  const found = findTopLevelArray(configText, "plugins")
  if (!found || found.error) return false
  return found.entries.some(entryIsOurs)
}

/** 在 configText 里加上插件条目。返回 { next } 或 { error }。 */
function addPluginEntry(configText) {
  const found = findTopLevelArray(configText, "plugins")

  // 没有 plugins 键：在顶层对象开头插一个。
  if (found === null) {
    const firstBrace = tokenize(configText).find((t) => t.type === "punct" && t.value === "{")
    if (!firstBrace) return { error: "配置文件里找不到顶层 {，拒绝改动" }
    const open = firstBrace.start
    const insert = `\n  "plugins": ["${PLUGIN_ID}"],`
    const next = configText.slice(0, open + 1) + insert + configText.slice(open + 1)
    const bad = structuralCheck(configText, next, deltas(insert))
    if (bad) return { error: bad }
    const parsed = safeParse(next)
    if (!parsed || !Array.isArray(parsed.plugins) || !parsed.plugins.some((e) => matchesEntry(e))) {
      return { error: "插入后自检解析不通过" }
    }
    return { next, kind: "key" }
  }
  if (found.error) return { error: found.error }

  const useObject = found.entries.some((e) => e.tokens[0]?.type === "punct" && e.tokens[0].value === "{")
  const token = useObject ? `{ "package": "${PLUGIN_ID}" }` : `"${PLUGIN_ID}"`

  let pos
  let insert
  if (found.entries.length === 0) {
    pos = found.open.end
    insert = token
  } else {
    const last = found.entries[found.entries.length - 1]
    const between = configText.slice(last.end, found.close.start)
    const comma = between.indexOf(",")
    if (comma >= 0) {
      pos = last.end + comma + 1
      insert = ` ${token}`
    } else {
      pos = last.end
      insert = `, ${token}`
    }
  }

  const next = configText.slice(0, pos) + insert + configText.slice(pos)
  const bad = structuralCheck(configText, next, deltas(insert))
  if (bad) return { error: bad }
  const parsed = safeParse(next)
  if (!parsed || !Array.isArray(parsed.plugins) || !parsed.plugins.some((e) => matchesEntry(e))) {
    return { error: "插入后自检解析不通过" }
  }
  return { next, kind: useObject ? "object" : "string" }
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

// ---------------------------------------------------------------- 文件复制

function copyFile(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true })
  fs.copyFileSync(src, dst)
}

/** 复制目录下的 *.md，返回文件名列表；目录不存在则返回空数组（agents/commands 可选）。 */
function copyMarkdownDir(srcDir, dstDir) {
  if (!fs.existsSync(srcDir)) return []
  const names = docs.filter(rel=>path.dirname(rel) === path.basename(srcDir)).map(rel=>path.basename(rel))
  for (const name of names) copyFile(path.join(srcDir, name), path.join(dstDir, name))
  return names
}

function copyPluginFiles(srcDir, dstDir) {
  const missing = PLUGIN_FILES.filter((f) => !fs.existsSync(path.join(srcDir, f)))
  if (missing.length) throw new Error(`包不完整，缺文件：${missing.join(", ")}（${srcDir}）`)
  for (const f of PLUGIN_FILES) copyFile(path.join(srcDir, f), path.join(dstDir, f))
  return PLUGIN_FILES.length
}

/** 目标包的 package.json：目录是平铺的，所以 exports 要改写成平铺路径。 */
function writeTargetPackageJson(dstDir) {
  const rootPkg = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, "package.json"), "utf8"))
  const target = {
    name: rootPkg.name,
    version: rootPkg.version,
    type: rootPkg.type ?? "module",
    license: rootPkg.license,
    exports: {
      ".": "./router-kit-t.js",
      "./rpc": "./rpc.js",
      "./gui-experimental": "./gui-experimental.cjs",
    },
    peerDependencies: rootPkg.peerDependencies ?? { "@opencode/plugin": "*" },
  }
  const text = `${JSON.stringify(target, null, 2)}\n`
  const file = path.join(dstDir, "package.json")
  if (fs.existsSync(file) && fs.readFileSync(file, "utf8") === text) return false
  fs.writeFileSync(file, text, "utf8")
  return true
}

function pickConfigFile(configDir) {
  const jsonc = path.join(configDir, "opencode.jsonc")
  const json = path.join(configDir, "opencode.json")
  if (fs.existsSync(jsonc)) return { file: jsonc, created: false }
  if (fs.existsSync(json)) return { file: json, created: false }
  return { file: jsonc, created: true }
}

// ---------------------------------------------------------------- 主流程

function main() {
  const home = os.homedir()
  const configDir = process.env.OPENCODE_CONFIG_DIR || path.join(home, ".config", "opencode")
  const pkgTarget = path.join(configDir, "router-kit-t")

  if (!fs.existsSync(configDir)) {
    // OpenCode 没装过时不自作主张造目录树，直接报错。
    throw new Error(`OpenCode 配置目录不存在：${configDir}（先装 OpenCode Desktop，或用 OPENCODE_CONFIG_DIR 指定）`)
  }

  const plan = []
  plan.push(`复制插件 → ${pkgTarget}`)
  plan.push(`复制 agents → ${path.join(configDir, "agents")}`)
  plan.push(`复制 commands → ${path.join(configDir, "commands")}`)
  plan.push(`复制规划 Skill → ${path.join(configDir, "skills", "router-kit-t-plan")}`)

  const { file: configFile, created } = pickConfigFile(configDir)
  const before = created ? "" : fs.readFileSync(configFile, "utf8")
  const already = before ? configHasPlugin(before) : false
  plan.push(already ? `插件已在 ${configFile} 登记，跳过配置改动` : `登记 "${PLUGIN_ID}" → ${configFile}`)

  const owner = ownership(configDir)
  for (const rel of [...docs, ...PLUGIN_FILES.map(name=>`plugin/${name}`)]) {
    if (!fs.existsSync(path.join(PKG_ROOT,rel))) throw Error(`安装包缺少 ${rel}，请重新获取完整发布包`)
  }
  const registration = already ? null : created || !before.trim()
    ? {next: `{\n  "plugins": ["${PLUGIN_ID}"]\n}\n`} : addPluginEntry(before)
  if (registration && !registration.next) throw Error(`配置未写入：${registration.error}`)
  owner.prepare(DRY)
  if (DRY) {
    console.log(`[dry-run] 目标：${pkgTarget}`)
    for (const line of plan) console.log(`  - ${line}`)
    console.log("[dry-run] 未写任何文件")
    return 0
  }

  fs.mkdirSync(pkgTarget, { recursive: true })
  const copiedFiles = copyPluginFiles(path.join(PKG_ROOT, "plugin"), pkgTarget)
  const pkgJsonWritten = writeTargetPackageJson(pkgTarget)
  const agents = copyMarkdownDir(path.join(PKG_ROOT, "agents"), path.join(configDir, "agents"))
  const commands = copyMarkdownDir(path.join(PKG_ROOT, "commands"), path.join(configDir, "commands"))
  copyFile(path.join(PKG_ROOT, "skills/router-kit-t-plan/SKILL.md"), path.join(configDir, "skills/router-kit-t-plan/SKILL.md"))
  owner.commit()

  let configNote = "无需改动"
  let backup = null
  if (!already) {
    const next = registration.next
    const bom = before.startsWith("\uFEFF") ? "\uFEFF" : ""
    const payload = bom + next.replace(/^\uFEFF/, "")
    if (before && !DRY) {
      backup = `${configFile}.bak-${Date.now()}`
      fs.writeFileSync(backup, before, "utf8")
    }
    const tmp = `${configFile}.tmp-${process.pid}`
    fs.writeFileSync(tmp, payload, "utf8")
    fs.renameSync(tmp, configFile)
    configNote = backup ? `已登记（备份 ${path.basename(backup)}）` : "已登记"
  }

  console.log(`已安装到 ${pkgTarget}`)
  console.log(`  plugin/: ${copiedFiles} 个文件${pkgJsonWritten ? " + package.json（版本已刷新）" : ""}`)
  console.log(`  agents/: ${agents.length ? agents.join(", ") : "无"}`)
  console.log(`  commands/: ${commands.length ? commands.join(", ") : "无"}`)
  console.log(`已登记到 ${configFile} — ${configNote}`)

  console.log("下一步：打开 OpenCode 设置 → Router，确认运行概况。自动选档请使用 Default；要并行编排，请在会话选择 router。")
  return 0
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  try { process.exitCode = main() }
  catch (e) { console.error(`安装失败：${e?.message ?? e}`); process.exitCode = 1 }
}
