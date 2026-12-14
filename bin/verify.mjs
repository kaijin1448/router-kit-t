#!/usr/bin/env node
// 体检：只读检查，不写任何文件。全过 exit 0，有 ✗ 就 exit 1。
// 用法：node ./bin/verify.mjs
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const PLUGIN_ID = "./router-kit-t"
import { configHasPlugin } from './install.mjs'
import { pluginFiles, docs } from './ownership.mjs'
const KEY_FILES = [...pluginFiles,'package.json']

function pickConfigFile(configDir) {
  for (const name of ["opencode.jsonc", "opencode.json"]) {
    const p = path.join(configDir, name)
    if (fs.existsSync(p)) return p
  }
  return null
}

function pluginVersion(jsFile) {
  try {
    const head = fs.readFileSync(jsFile, "utf8").slice(0, 4000)
    const m = head.match(/const VERSION\s*=\s*"([^"]+)"/)
    return m ? m[1] : null
  } catch {
    return null
  }
}

function main() {
  const home = os.homedir()
  const configDir = process.env.OPENCODE_CONFIG_DIR || path.join(home, ".config", "opencode")
  const pkgTarget = path.join(configDir, "router-kit-t")
  const results = []
  const add = (ok, label, detail) => results.push({ ok, label, detail })

  // 1) 发布文件和入口文档
  const missing = KEY_FILES.filter((f) => !fs.existsSync(path.join(pkgTarget, f))).concat(docs.filter(f=>!fs.existsSync(path.join(configDir,f))))
  add(
    missing.length === 0,
    "插件文件",
    missing.length ? `缺 ${missing.join(", ")}` : `插件、Agent 和命令文件齐全（${pkgTarget}）`,
  )

  // 2) 配置登记
  const configFile = pickConfigFile(configDir)
  if (!configFile) {
    add(false, "配置登记", `${configDir} 下没有 opencode.jsonc / opencode.json`)
  } else {
    let registered
    try {
      registered = configHasPlugin(fs.readFileSync(configFile, "utf8"))
    } catch (e) {
      add(false, "配置登记", `读不了 ${configFile}：${e?.message ?? e}`)
    }
    if (registered === false) add(false, "配置登记", `${configFile} 里没有 "${PLUGIN_ID}"`)
    else if (registered) add(true, "配置登记", configFile)
  }

  // 3) 插件入口冒烟（插件入口含 Plugin.define）
  const entryFile = path.join(pkgTarget, "router-kit-t.js")
  let entryOk = false
  if (fs.existsSync(entryFile)) {
    try {
      entryOk = fs.readFileSync(entryFile, "utf8").includes("Plugin.define")
    } catch {
      entryOk = false
    }
  }
  add(entryOk, "插件入口", entryOk ? "router-kit-t.js 含 Plugin.define" : "router-kit-t.js 缺失或不含 Plugin.define")

  for (const r of results) console.log(`${r.ok ? "✓" : "✗"} ${r.label}：${r.detail}${r.ok ? '' : '。核对配置目录后运行 node ./bin/install.mjs'}`)

  const pkgJson = path.join(pkgTarget, "package.json")
  const pkgVersion = (() => {
    try {
      return JSON.parse(fs.readFileSync(pkgJson, "utf8")).version ?? null
    } catch {
      return null
    }
  })()
  const jsVersion = pluginVersion(entryFile)
  if (pkgVersion && jsVersion && pkgVersion !== jsVersion) {
    console.log(`ℹ 版本：package.json ${pkgVersion} ≠ 插件 VERSION ${jsVersion}（插件内 VERSION 是运行时真值）`)
  } else if (jsVersion) {
    console.log(`ℹ 版本：${jsVersion}`)
  }

  console.log(`插件目录：${pkgTarget}`)
  console.log(`配置目录：${configDir}`)

  const failed = results.filter((r) => !r.ok).length
  console.log(failed === 0 ? "静态体检通过。实际加载与模型连接请在 OpenCode 设置 → Router 中确认。" : `体检未通过（${failed} 项 ✗）。`)
  return failed === 0 ? 0 : 1
}

try {
  process.exitCode = main()
} catch (e) {
  console.error(`体检异常：${e?.message ?? e}`)
  process.exitCode = 1
}
