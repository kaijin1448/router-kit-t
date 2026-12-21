/**
 * 阶段 4：父子会话关联的最小持久化快照（独立存储模块，唯一写者）。
 *
 * 文件位置：每个合法父会话的账本同目录 `<base>/.router/sessions/<parentSessionID>/recovery.v1.json`
 * 结构：{ version: 1, parentSessionID, generation, entries: [{
 *   taskKey, sliceId, agent, attempt, childSessionID, revisionDigest, scopeDigest, binding
 * }] }
 * - generation 为正安全整数；每次都递增（调用方可显式给更大值）。
 * - binding ∈ pending | direct | resume；未绑定时 childSessionID 为空串。
 * - 只存关联与摘要，不存 prompt、原始 call 指纹、回执、停止标志（这些字段被校验拒绝）。
 * - 未知字段（顶层与条目级）在读取/读-改-写时保留，供未来版本兼容。
 * - 默认关闭：仅 ROUTER_KIT_T_RECOVERY === "1"（严格，不 trim）且
 *   ROUTER_KIT_T_RECOVERY_SNAPSHOT === "1"（严格）且 ROUTER_KIT_T_GATE trim !== "0" 时启用。
 *   禁用时任何函数不读写快照、不创建目录/锁/临时文件。
 *
 * 事务（唯一写者）：
 *   规范路径解析 + 父会话 ID 校验（拒绝符号链接、非法 ID、跨目录）
 *   → 同目录排他锁文件（独占创建；拿不到/残留锁 → 只读降级 locked，不抢锁、不删残锁）
 *   → 锁内读取并校验（损坏 / 错父 / 重复 taskKey / 重复 child / version≠1 一律只读 unknown，不覆盖）
 *   → 校验基线 generation（磁盘大于基线 → conflict，不写）
 *   → mutate(条目副本) 得到新 entries（可带 generation）
 *   → 先把有效上版原子备份为 .prev
 *   → 同目录独占临时文件写入 + fsync + close → rename 原子替换目标
 *   任一步失败：保留原件与上版，清理本次临时文件，释放锁。
 *
 * 未来升级约定：遇到 version ≠ 1 只读 unknown，不迁移、不覆盖；确需升级时先调用
 * backupSnapshot(base, parentSessionID, tag) 另存原始版本字节，再另写迁移逻辑。
 *
 * 导出：
 *   snapshotEnabled(env = process.env) -> boolean
 *   snapshotPath(base, parentSessionID) -> string（非法/链接抛错）
 *   snapshotPaths(base, parentSessionID) -> { root, id, dir, file, lock, prev }（非法/链接抛错）
 *   readSnapshot(base, parentSessionID, env = process.env)
 *     -> { status: "disabled" | "missing" | "ok" | "unknown" | "locked", snapshot?, reason? }，永不抛
 *   updateSnapshot(base, parentSessionID, mutate, options?)
 *     options: { env?, io?, baseGeneration? }
 *     mutate(current) 在锁内收到当前快照的深拷贝（entries 可改；首次写入为 generation 0、entries []）；
 *       返回 { entries, generation? , ...额外顶层字段 } 或直接返回 entries 数组；抛错则不改盘。
 *     -> { status: "ok" | "disabled" | "locked" | "unknown" | "conflict" | "error", snapshot?, reason?, ... }
 *   backupSnapshot(base, parentSessionID, tag) -> { status: "ok" | "missing" | "error", path?, reason? }
 */
import fs from "node:fs"
import path from "node:path"
import { randomBytes } from "node:crypto"

export const SNAPSHOT_VERSION = 1

const FILE_NAME = "recovery.v1.json"
const ID_RE = /^[A-Za-z0-9_-]{1,128}$/
const BINDINGS = new Set(["pending", "direct", "resume"])
// 这些字段即使被塞进未知字段也必须拒绝持久化。
const FORBIDDEN_KEYS = new Set([
  "prompt",
  "rawCall",
  "callFingerprint",
  "receipt",
  "stop",
  "stopped",
  "stopFlag",
  "stopConfirmed",
  "cancelConfirmed",
  "stopRequested",
])
const KNOWN_TOP = new Set(["version", "parentSessionID", "generation", "entries"])
const KNOWN_ENTRY = new Set([
  "taskKey",
  "sliceId",
  "agent",
  "attempt",
  "childSessionID",
  "revisionDigest",
  "scopeDigest",
  "binding",
])

const errMsg = (e) => (e && typeof e === "object" && "message" in e ? String(e.message) : String(e))
const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v)
const isPositiveSafeInt = (v) => Number.isSafeInteger(v) && v > 0
const isNonNegativeSafeInt = (v) => Number.isSafeInteger(v) && v >= 0
const clone = (v) => JSON.parse(JSON.stringify(v))

export function snapshotEnabled(env = process.env) {
  const e = env ?? {}
  if (String(e.ROUTER_KIT_T_GATE ?? "").trim() === "0") return false
  return e.ROUTER_KIT_T_RECOVERY === "1" && e.ROUTER_KIT_T_RECOVERY_SNAPSHOT === "1"
}

function validateSessionId(parentSessionID) {
  if (typeof parentSessionID !== "string" || !ID_RE.test(parentSessionID)) {
    throw new Error(`非法父会话 ID：${String(parentSessionID)}`)
  }
  if (parentSessionID === "." || parentSessionID === "..") throw new Error(`非法父会话 ID：${parentSessionID}`)
  return parentSessionID
}

/** 从 base 向下逐段检查符号链接；不存在的层级直接返回（后续也不会存在）。 */
function assertNoLinks(root, segments) {
  let cur = root
  for (const seg of segments) {
    cur = path.join(cur, seg)
    let st
    try {
      st = fs.lstatSync(cur)
    } catch (e) {
      if (e?.code === "ENOENT") return
      throw e
    }
    if (st.isSymbolicLink()) throw new Error(`拒绝符号链接：${cur}`)
  }
}

export function snapshotPaths(base, parentSessionID) {
  if (typeof base !== "string" || base.length === 0) throw new Error("base 必须是非空路径字符串")
  const root = path.resolve(base)
  const id = validateSessionId(parentSessionID)
  const sessionsRoot = path.join(root, ".router", "sessions")
  const dir = path.join(sessionsRoot, id)
  // 跨目录检查：解析后必须恰好是 sessions 下的直接子目录
  const rel = path.relative(sessionsRoot, dir)
  if (!rel || rel !== id || path.isAbsolute(rel) || rel.split(path.sep).includes("..")) {
    throw new Error(`拒绝跨目录路径：${String(parentSessionID)}`)
  }
  if (path.basename(dir) !== id) throw new Error(`拒绝跨目录路径：${String(parentSessionID)}`)
  assertNoLinks(root, [".router", "sessions", id])
  const file = path.join(dir, FILE_NAME)
  // 文件本身存在时也拒绝链接
  const fileStat = fs.lstatSync(file, { throwIfNoEntry: false })
  if (fileStat?.isSymbolicLink()) throw new Error(`拒绝符号链接：${file}`)
  return Object.freeze({
    root,
    id,
    dir,
    file,
    lock: `${file}.lock`,
    prev: `${file}.prev`,
  })
}

export function snapshotPath(base, parentSessionID) {
  return snapshotPaths(base, parentSessionID).file
}

function validateEntry(e, index) {
  if (!isPlainObject(e)) return `entries[${index}] 不是对象`
  for (const k of Object.keys(e)) {
    if (FORBIDDEN_KEYS.has(k)) return `entries[${index}] 含禁止持久化字段：${k}`
  }
  if (typeof e.taskKey !== "string" || e.taskKey.length === 0) return `entries[${index}].taskKey 非法`
  if (typeof e.sliceId !== "string" || e.sliceId.length === 0) return `entries[${index}].sliceId 非法`
  if (typeof e.agent !== "string" || e.agent.length === 0) return `entries[${index}].agent 非法`
  if (!isPositiveSafeInt(e.attempt)) return `entries[${index}].attempt 必须为正安全整数`
  if (typeof e.childSessionID !== "string") return `entries[${index}].childSessionID 非法`
  if (e.childSessionID !== "" && !ID_RE.test(e.childSessionID)) {
    return `entries[${index}].childSessionID 非法`
  }
  if (typeof e.revisionDigest !== "string") return `entries[${index}].revisionDigest 非法`
  if (typeof e.scopeDigest !== "string") return `entries[${index}].scopeDigest 非法`
  if (!BINDINGS.has(e.binding)) return `entries[${index}].binding 非法`
  if (e.childSessionID === "" && e.binding !== "pending") {
    return `entries[${index}] 未绑定但 binding=${e.binding}`
  }
  if (e.childSessionID !== "" && e.binding === "pending") {
    return `entries[${index}] 已绑定 child 但 binding=pending`
  }
  return null
}

function validateSnapshot(obj, parentSessionID) {
  if (!isPlainObject(obj)) return { ok: false, reason: "快照不是对象" }
  if (obj.version !== SNAPSHOT_VERSION) {
    return { ok: false, reason: `不支持的快照版本：${JSON.stringify(obj.version)}（当前只认 version 1）` }
  }
  if (obj.parentSessionID !== parentSessionID) return { ok: false, reason: "父会话不匹配" }
  if (!isPositiveSafeInt(obj.generation)) return { ok: false, reason: "generation 必须为正安全整数" }
  if (!Array.isArray(obj.entries)) return { ok: false, reason: "entries 不是数组" }
  for (const k of Object.keys(obj)) {
    if (FORBIDDEN_KEYS.has(k)) return { ok: false, reason: `快照含禁止持久化字段：${k}` }
  }
  const taskKeys = new Set()
  const children = new Set()
  for (let i = 0; i < obj.entries.length; i++) {
    const e = obj.entries[i]
    const problem = validateEntry(e, i)
    if (problem) return { ok: false, reason: problem }
    if (taskKeys.has(e.taskKey)) return { ok: false, reason: `重复 taskKey：${e.taskKey}` }
    taskKeys.add(e.taskKey)
    if (e.childSessionID !== "") {
      if (children.has(e.childSessionID)) {
        return { ok: false, reason: `重复 childSessionID：${e.childSessionID}` }
      }
      children.add(e.childSessionID)
    }
  }
  return { ok: true }
}

function unknown(reason) {
  return { status: "unknown", reason }
}

export function readSnapshot(base, parentSessionID, env = process.env) {
  try {
    if (!snapshotEnabled(env)) return { status: "disabled" }
    let paths
    try {
      paths = snapshotPaths(base, parentSessionID)
    } catch (e) {
      return unknown(errMsg(e))
    }
    const st = fs.lstatSync(paths.file, { throwIfNoEntry: false })
    if (!st) return { status: "missing" }
    if (st.isSymbolicLink()) return unknown("拒绝符号链接")
    if (!st.isFile()) return unknown("快照不是普通文件")
    let raw
    try {
      raw = fs.readFileSync(paths.file, "utf8")
    } catch (e) {
      if (e?.code === "ENOENT") return { status: "missing" }
      return unknown(`读取失败：${errMsg(e)}`)
    }
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      return unknown("JSON 解析失败")
    }
    const verdict = validateSnapshot(parsed, parentSessionID)
    if (!verdict.ok) return unknown(verdict.reason)
    return { status: "ok", snapshot: parsed }
  } catch (e) {
    return unknown(errMsg(e))
  }
}

export function updateSnapshot(base, parentSessionID, mutate, options = {}) {
  const env = options.env ?? process.env
  if (!snapshotEnabled(env)) return { status: "disabled" }
  if (typeof mutate !== "function") return { status: "error", reason: "mutate 必须是函数" }
  const io = {
    openSync: fs.openSync,
    writeSync: fs.writeSync,
    fsyncSync: fs.fsyncSync,
    closeSync: fs.closeSync,
    renameSync: fs.renameSync,
    unlinkSync: fs.unlinkSync,
    ...(options.io && typeof options.io === "object" ? options.io : {}),
  }
  let paths
  try {
    paths = snapshotPaths(base, parentSessionID)
  } catch (e) {
    return unknown(errMsg(e))
  }
  // 会话目录必须已存在（不替不存在的会话造目录）
  try {
    const dirStat = fs.lstatSync(paths.dir)
    if (dirStat.isSymbolicLink()) return unknown("拒绝符号链接")
    if (!dirStat.isDirectory()) return unknown("会话目录不是目录")
  } catch (e) {
    if (e?.code === "ENOENT") return unknown("会话目录不存在")
    return unknown(errMsg(e))
  }

  // 排他锁：同目录独占创建；拿不到一律只读降级，不抢锁、不删残锁
  let lockFd = null
  let lockHeld = false
  try {
    try {
      lockFd = fs.openSync(paths.lock, "wx")
      lockHeld = true
    } catch (e) {
      if (e?.code === "EEXIST") {
        const current = readSnapshot(base, parentSessionID, env)
        return current.status === "ok"
          ? { status: "locked", snapshot: current.snapshot }
          : { status: "locked", reason: "锁被占用或存在残留锁文件" }
      }
      return { status: "error", reason: `获取锁失败：${errMsg(e)}` }
    }
    try {
      const info = Buffer.from(JSON.stringify({ pid: process.pid, at: Date.now(), parentSessionID }) + "\n", "utf8")
      io.writeSync(lockFd, info, 0, info.length, 0)
    } catch {
      /* 锁文件内容仅诊断用，写失败不影响排他性 */
    }
    try {
      io.fsyncSync(lockFd)
    } catch {
      /* 锁文件不必强制落盘 */
    }
    try {
      io.closeSync(lockFd)
    } catch {
      /* 已关闭/不可关闭都不影响后续 */
    }
    lockFd = null

    // 锁内读取 + 校验当前版本
    let raw = null
    let current
    const st = fs.lstatSync(paths.file, { throwIfNoEntry: false })
    if (!st) {
      current = { version: SNAPSHOT_VERSION, parentSessionID, generation: 0, entries: [] }
    } else {
      if (st.isSymbolicLink()) return unknown("拒绝符号链接")
      if (!st.isFile()) return unknown("快照不是普通文件")
      try {
        raw = fs.readFileSync(paths.file, "utf8")
      } catch (e) {
        if (e?.code === "ENOENT") {
          raw = null
          current = { version: SNAPSHOT_VERSION, parentSessionID, generation: 0, entries: [] }
        } else {
          return unknown(`读取失败：${errMsg(e)}`)
        }
      }
      if (raw !== null) {
        let parsed
        try {
          parsed = JSON.parse(raw)
        } catch {
          return unknown("JSON 解析失败")
        }
        const verdict = validateSnapshot(parsed, parentSessionID)
        if (!verdict.ok) return unknown(verdict.reason)
        current = parsed
      }
    }

    // 陈旧 generation：磁盘 generation 大于请求基线 → 冲突，不写
    if (options.baseGeneration !== undefined) {
      if (!isNonNegativeSafeInt(options.baseGeneration)) {
        return { status: "error", reason: "baseGeneration 必须为非负安全整数" }
      }
      if (current.generation !== options.baseGeneration) {
        return {
          status: "conflict",
          reason: `磁盘 generation ${current.generation} 与请求基线 ${options.baseGeneration} 不一致`,
          snapshot: current,
        }
      }
    }

    // 在锁内把副本交给 mutate
    const draft = clone(current)
    let mutated
    try {
      mutated = mutate(draft, { generation: current.generation })
    } catch (e) {
      return { status: "error", reason: `mutate 失败：${errMsg(e)}` }
    }

    let entriesOut
    let generationOut
    const topPatch = {}
    if (Array.isArray(mutated)) {
      entriesOut = mutated
      generationOut = current.generation + 1
    } else if (isPlainObject(mutated)) {
      if (mutated.entries === undefined) return { status: "error", reason: "mutate 未返回 entries" }
      entriesOut = mutated.entries
      for (const k of Object.keys(mutated)) {
        if (k === "entries" || k === "generation") continue
        if (KNOWN_TOP.has(k)) continue
        topPatch[k] = mutated[k]
      }
      generationOut = mutated.generation === undefined ? current.generation + 1 : mutated.generation
    } else {
      return { status: "error", reason: "mutate 返回值必须是对象或 entries 数组" }
    }
    if (!Array.isArray(entriesOut)) return { status: "error", reason: "entries 必须为数组" }
    if (!isPositiveSafeInt(generationOut)) return { status: "error", reason: "generation 必须为正安全整数" }
    if (generationOut <= current.generation) {
      return {
        status: "conflict",
        reason: `generation ${generationOut} 不大于磁盘 generation ${current.generation}`,
        snapshot: current,
      }
    }

    // 条目级未知字段保留：按 taskKey 把上一版缺失的未知字段补回
    const prevByKey = new Map()
    for (const e of Array.isArray(current.entries) ? current.entries : []) {
      if (isPlainObject(e) && typeof e.taskKey === "string") prevByKey.set(e.taskKey, e)
    }
    const mergedEntries = entriesOut.map((e) => {
      if (!isPlainObject(e)) return e
      const prev = prevByKey.get(e.taskKey)
      if (!prev) return e
      const out = { ...e }
      for (const k of Object.keys(prev)) {
        if (!(k in out)) out[k] = prev[k]
      }
      return out
    })

    // 顶层未知字段保留（current 的未知字段 + mutate 显式新增覆盖）
    const next = {
      ...current,
      ...topPatch,
      version: SNAPSHOT_VERSION,
      parentSessionID,
      generation: generationOut,
      entries: mergedEntries,
    }
    // 已知 schema 字段不允许通过未知字段注入改名（保持结构固定）
    for (const k of Object.keys(next)) {
      if (!KNOWN_TOP.has(k) && FORBIDDEN_KEYS.has(k)) delete next[k]
    }
    const verdict = validateSnapshot(next, parentSessionID)
    if (!verdict.ok) return { status: "error", reason: verdict.reason }

    const bytes = Buffer.from(JSON.stringify(next, null, 2) + "\n", "utf8")

    // 1) 先把有效上版原子备份为 .prev
    if (raw !== null) {
      const prevBytes = Buffer.from(raw, "utf8")
      const prevTmp = `${paths.prev}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`
      let pfd = null
      try {
        pfd = io.openSync(prevTmp, "wx")
        io.writeSync(pfd, prevBytes, 0, prevBytes.length, 0)
        io.fsyncSync(pfd)
        io.closeSync(pfd)
        pfd = null
        io.renameSync(prevTmp, paths.prev)
      } catch (e) {
        if (pfd !== null) {
          try {
            io.closeSync(pfd)
          } catch {
            /* ignore */
          }
        }
        try {
          if (fs.existsSync(prevTmp)) io.unlinkSync(prevTmp)
        } catch {
          /* ignore */
        }
        return { status: "error", reason: `备份上版失败：${errMsg(e)}` }
      }
    }

    // 2) 同目录独占临时文件写入 + fsync + close
    const tmp = `${paths.file}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`
    let fd = null
    try {
      fd = io.openSync(tmp, "wx")
      io.writeSync(fd, bytes, 0, bytes.length, 0)
      io.fsyncSync(fd)
      io.closeSync(fd)
      fd = null
    } catch (e) {
      if (fd !== null) {
        try {
          io.closeSync(fd)
        } catch {
          /* ignore */
        }
      }
      try {
        if (fs.existsSync(tmp)) io.unlinkSync(tmp)
      } catch {
        /* ignore */
      }
      return { status: "error", reason: `写临时文件失败：${errMsg(e)}` }
    }

    // 3) rename 原子替换目标
    try {
      io.renameSync(tmp, paths.file)
    } catch (e) {
      try {
        if (fs.existsSync(tmp)) io.unlinkSync(tmp)
      } catch {
        /* ignore */
      }
      return { status: "error", reason: `替换目标失败：${errMsg(e)}` }
    }

    // 目录 fsync 尽力而为（Windows 上打开目录可能失败）
    try {
      const dfd = fs.openSync(paths.dir, "r")
      try {
        fs.fsyncSync(dfd)
      } finally {
        fs.closeSync(dfd)
      }
    } catch {
      /* ignore */
    }

    return {
      status: "ok",
      snapshot: next,
      path: paths.file,
      ...(raw !== null ? { backup: paths.prev } : {}),
    }
  } catch (e) {
    return { status: "error", reason: errMsg(e) }
  } finally {
    if (lockFd !== null) {
      try {
        io.closeSync(lockFd)
      } catch {
        /* ignore */
      }
    }
    if (lockHeld) {
      try {
        fs.unlinkSync(paths.lock)
      } catch {
        /* 锁已被外部移除时不报错 */
      }
    }
  }
}

/**
 * 未来升级约定：把当前原始版本字节另存为同目录 `<file>.<tag>.bak`（不覆盖既有备份）。
 */
export function backupSnapshot(base, parentSessionID, tag = "raw") {
  try {
    if (typeof tag !== "string" || !/^[A-Za-z0-9_-]{1,32}$/.test(tag)) {
      return { status: "error", reason: "备份标签非法（仅字母数字下划线连字符，≤32）" }
    }
    let paths
    try {
      paths = snapshotPaths(base, parentSessionID)
    } catch (e) {
      return unknown(errMsg(e))
    }
    const st = fs.lstatSync(paths.file, { throwIfNoEntry: false })
    if (!st) return { status: "missing" }
    if (st.isSymbolicLink()) return unknown("拒绝符号链接")
    if (!st.isFile()) return unknown("快照不是普通文件")
    const raw = fs.readFileSync(paths.file)
    const dest = `${paths.file}.${tag}.bak`
    let fd = null
    try {
      fd = fs.openSync(dest, "wx")
      fs.writeSync(fd, raw, 0, raw.length, 0)
      fs.fsyncSync(fd)
      fs.closeSync(fd)
      fd = null
      return { status: "ok", path: dest }
    } catch (e) {
      if (fd !== null) {
        try {
          fs.closeSync(fd)
        } catch {
          /* ignore */
        }
      }
      try {
        if (e?.code !== "EEXIST" && fs.existsSync(dest)) fs.unlinkSync(dest)
      } catch {
        /* ignore */
      }
      return { status: "error", reason: e?.code === "EEXIST" ? `备份已存在：${dest}` : `备份失败：${errMsg(e)}` }
    }
  } catch (e) {
    return unknown(errMsg(e))
  }
}
