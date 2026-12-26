import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createHash } from "node:crypto"

export const pluginFiles = [
  "router-kit-t.js",
  "rpc.js",
  "config-storage.js",
  "diagnostics.js",
  "session-status.js",
  "gui-experimental.cjs",
  "gui/plugin.toml",
  "gui/init.js",
]
const retiredDocs = ["agents/rt-scout.md"]
export const docs = ["router", "rt-advisor", "rt-builder", "rt-verifier"]
  .map((name) => `agents/${name}.md`)
  .concat("commands/fanout.md", "skills/router-kit-t-plan/SKILL.md")
const manifestName = "router-kit-t/.installed.json"
const owned = [...docs, ...[...pluginFiles, "package.json"].map((name) => `router-kit-t/${name}`)]
const digest = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex")

// 只处理包清单中的固定路径；来自旧清单的任意路径都不可作为删除/还原目标。
export function ownership(root) {
  const resolvedRoot = path.resolve(root)
  if (fs.lstatSync(resolvedRoot, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw Error(`遇到链接，未操作：${resolvedRoot}`)
  }
  const manifest = path.join(root, manifestName)
  const file = (rel) => path.join(root, rel)
  for (const rel of [...owned, manifestName, "router-kit-t/data"]) {
    const parts = rel.split("/")
    for (let i = 1; i <= parts.length; i++) {
      const p = file(parts.slice(0, i).join("/"))
      if (!fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) continue
      if (rel === "skills/router-kit-t-plan/SKILL.md" && i === 1) {
        try {
          if (
            fs.statSync(p, { throwIfNoEntry: false })?.isDirectory() &&
            fs.realpathSync.native(p) === path.join(fs.realpathSync.native(os.homedir()), ".agents", "skills")
          ) continue
        } catch {
          // 无法确认共享目录时，按普通链接拒绝。
        }
      }
      throw Error(`遇到链接，未操作：${p}`)
    }
  }
  const old = fs.existsSync(manifest) ? JSON.parse(fs.readFileSync(manifest, "utf8")) : {}
  const entries = {}
  const stamp = `router-kit-t-files-backup-${Date.now()}`
  const backupPath = (key, rel) => {
    if (!/^router-kit-t-files-backup-\d+$/.test(key)) throw Error("安装清单的备份目录无效")
    return path.join(root, key, rel)
  }
  return {
    prepare(dry) {
      for (const rel of owned) {
        const prior = old[rel]
        entries[rel] = { restore: prior?.restore }
        if (!fs.existsSync(file(rel)) || prior?.hash === digest(file(rel))) continue
        const dest = backupPath(stamp, rel)
        console.log(`${dry ? "[dry-run] 将备份" : "冲突备份"} ${rel} → ${dest}`)
        // 首次接管老版本文件也备份，但卸载时不重新启用旧版插件。
        const legacy =
          !prior &&
          (docs.includes(rel)
            ? /^\uFEFF?---\r?\n# router-kit-t\s*$/m.test(fs.readFileSync(file(rel), "utf8"))
            : fs.existsSync(file("router-kit-t/router-kit-t.js")) &&
              fs.readFileSync(file("router-kit-t/router-kit-t.js"), "utf8").includes("Plugin.define"))
        if (!legacy) entries[rel].restore = stamp
        if (!dry) {
          fs.mkdirSync(path.dirname(dest), { recursive: true })
          fs.copyFileSync(file(rel), dest, fs.constants.COPYFILE_EXCL)
        }
      }
    },
    commit() {
      for (const rel of owned) entries[rel].hash = digest(file(rel))
      // 退役文件沿用旧归属，不能把用户改动重新认作安装内容。
      for (const rel of retiredDocs) {
        if (old[rel]) entries[rel] = old[rel]
      }
      const tmp = `${manifest}.${process.pid}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(entries, null, 2) + "\n", { flag: "wx" })
      fs.renameSync(tmp, manifest)
    },
    remove(dry) {
      const notes = []
      for (const rel of [...owned, ...retiredDocs]) {
        const entry = old[rel]
        const dest = file(rel)
        if (retiredDocs.includes(rel)) {
          if (!entry) continue
          const stat = fs.lstatSync(dest, { throwIfNoEntry: false })
          if (!stat) continue
          if (stat.isSymbolicLink()) {
            notes.push(`保留 ${rel}（符号链接）`)
            continue
          }
        } else if (!fs.existsSync(dest)) continue
        if (!entry || digest(dest) !== entry.hash) {
          notes.push(
            `保留 ${rel}（${entry ? "安装后有改动" : "无归属记录"}）${entry?.restore ? `，旧版备份：${backupPath(entry.restore, rel)}` : ""}`,
          )
          continue
        }
        const backup = entry.restore && backupPath(entry.restore, rel)
        if (backup && !fs.existsSync(backup)) throw Error(`找不到原始备份：${backup}，已保留 ${rel}`)
        notes.push(`${dry ? "[dry-run] 将" : "已"}${backup ? "还原" : "删除"} ${rel}`)
        if (!dry) {
          if (backup) fs.copyFileSync(backup, dest)
          else fs.unlinkSync(dest)
        }
      }
      if (!dry && fs.existsSync(manifest)) fs.unlinkSync(manifest)
      const dir = path.dirname(manifest)
      if (!dry && fs.existsSync(dir) && !fs.readdirSync(dir).length) fs.rmdirSync(dir)
      return notes
    },
  }
}
