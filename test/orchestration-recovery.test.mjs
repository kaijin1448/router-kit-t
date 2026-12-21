/**
 * 阶段 4 最小关联快照存储（plugin/orchestration-recovery.js）行为测试。
 * 全部在隔离临时目录执行，不碰真实宿主配置；先构建真实文件再读/改/回读。
 */
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { fileURLToPath } from "node:url"

import {
  backupSnapshot,
  readSnapshot,
  snapshotEnabled,
  snapshotPath,
  snapshotPaths,
  updateSnapshot,
  SNAPSHOT_VERSION,
} from "../plugin/orchestration-recovery.js"
import { pluginFiles } from "../bin/ownership.mjs"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = path.resolve(HERE, "..")
const INSTALL = path.join(PKG_ROOT, "bin", "install.mjs")
const VERIFY = path.join(PKG_ROOT, "bin", "verify.mjs")

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "rkt-recovery-"))
after(() => fs.rmSync(ROOT, { recursive: true, force: true }))

let seq = 0
function makeBase() {
  const base = path.join(ROOT, `case-${++seq}`)
  fs.mkdirSync(base, { recursive: true })
  return base
}

const PARENT = "ses_parent1"
const ON = Object.freeze({ ROUTER_KIT_T_RECOVERY: "1", ROUTER_KIT_T_RECOVERY_SNAPSHOT: "1" })

function mkSession(base, id = PARENT) {
  const dir = path.join(base, ".router", "sessions", id)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, "todo.md"), "# 会话账本\n")
  return dir
}

function entry(over = {}) {
  return {
    taskKey: "1:18",
    sliceId: "18",
    agent: "rt-scout",
    attempt: 1,
    childSessionID: "",
    revisionDigest: "rev-a",
    scopeDigest: "scope-a",
    binding: "pending",
    ...over,
  }
}

function snapshot(over = {}) {
  return { version: 1, parentSessionID: PARENT, generation: 1, entries: [entry()], ...over }
}

const withEnv = (env) => ({ env })

function writeRaw(dir, obj) {
  const file = path.join(dir, "recovery.v1.json")
  const raw = typeof obj === "string" ? obj : JSON.stringify(obj, null, 2) + "\n"
  fs.writeFileSync(file, raw)
  return { file, raw }
}

/* ============================== 1. 开关与纯函数 ============================== */

test("开关：仅 RECOVERY==='1' 且 SNAPSHOT==='1' 且 GATE 未 trim 关才启用", () => {
  assert.equal(snapshotEnabled({}), false)
  assert.equal(snapshotEnabled({ ROUTER_KIT_T_RECOVERY: "1" }), false)
  assert.equal(snapshotEnabled({ ROUTER_KIT_T_RECOVERY_SNAPSHOT: "1" }), false)
  assert.equal(snapshotEnabled({ ...ON, ROUTER_KIT_T_RECOVERY: "0" }), false)
  assert.equal(snapshotEnabled({ ...ON, ROUTER_KIT_T_RECOVERY: " 1 " }), false)
  assert.equal(snapshotEnabled({ ROUTER_KIT_T_RECOVERY: " 1 ", ROUTER_KIT_T_RECOVERY_SNAPSHOT: "1" }), false)
  assert.equal(snapshotEnabled({ ROUTER_KIT_T_RECOVERY: "1", ROUTER_KIT_T_RECOVERY_SNAPSHOT: " 1 " }), false)
  assert.equal(snapshotEnabled({ ROUTER_KIT_T_RECOVERY: "1", ROUTER_KIT_T_RECOVERY_SNAPSHOT: "true" }), false)
  assert.equal(snapshotEnabled({ ...ON, ROUTER_KIT_T_GATE: "0" }), false)
  assert.equal(snapshotEnabled({ ...ON, ROUTER_KIT_T_GATE: " 0 " }), false)
  assert.equal(snapshotEnabled({ ...ON, ROUTER_KIT_T_GATE: "1" }), true)
  assert.equal(snapshotEnabled({ ...ON, ROUTER_KIT_T_GATE: "" }), true)
  assert.equal(snapshotEnabled({ ...ON }), true)
  assert.equal(SNAPSHOT_VERSION, 1)
})

test("路径解析：合法 id 落在 .router/sessions/<id>/recovery.v1.json，非法 id 拒绝", () => {
  const base = makeBase()
  const p = snapshotPath(base, PARENT)
  assert.equal(p, path.join(base, ".router", "sessions", PARENT, "recovery.v1.json"))
  const paths = snapshotPaths(base, PARENT)
  assert.equal(paths.file, p)
  assert.equal(path.dirname(paths.lock), path.dirname(p))
  assert.equal(path.dirname(paths.prev), path.dirname(p))
  assert.notEqual(paths.lock, p)
  assert.notEqual(paths.prev, p)
  for (const bad of ["", ".", "..", "../x", "a/b", "a\\b", "ses x", "ses.x", null, undefined, 123, "a".repeat(200)]) {
    assert.throws(() => snapshotPath(base, bad), `应拒绝非法 sessionID：${String(bad)}`)
  }
})

/* ============================== 2. 正常读改写 ============================== */

test("正常：写→读回 entries、未知字段保留、generation 递增、.prev 可读", () => {
  const base = makeBase()
  const dir = mkSession(base)
  const env = ON

  // 预置一份带未知字段的有效上一版
  const legacy = snapshot({
    generation: 3,
    futureMeta: { note: "keep-top", nested: [1, 2] },
    entries: [entry({ note: "keep-entry", extraFuture: { a: 1 } })],
  })
  const { file, raw } = writeRaw(dir, legacy)

  const r0 = readSnapshot(base, PARENT, env)
  assert.equal(r0.status, "ok")
  assert.equal(r0.snapshot.generation, 3)
  assert.deepEqual(r0.snapshot.futureMeta, { note: "keep-top", nested: [1, 2] })
  assert.equal(r0.snapshot.entries[0].note, "keep-entry")

  // mutate 故意不带上一个版本的未知字段，仅按 schema 返回新 entries
  const res = updateSnapshot(
    base,
    PARENT,
    (cur) => {
      assert.equal(cur.generation, 3)
      const next = cur.entries.map((e) => ({
        taskKey: e.taskKey,
        sliceId: e.sliceId,
        agent: e.agent,
        attempt: e.attempt,
        childSessionID: "ses_childA",
        revisionDigest: e.revisionDigest,
        scopeDigest: e.scopeDigest,
        binding: "direct",
      }))
      return { entries: next }
    },
    { env },
  )
  assert.equal(res.status, "ok")
  assert.equal(res.snapshot.generation, 4)
  assert.equal(res.snapshot.entries[0].childSessionID, "ses_childA")
  assert.equal(res.snapshot.entries[0].binding, "direct")
  // 未知字段保留
  assert.deepEqual(res.snapshot.futureMeta, { note: "keep-top", nested: [1, 2] })
  assert.equal(res.snapshot.entries[0].note, "keep-entry")
  assert.deepEqual(res.snapshot.entries[0].extraFuture, { a: 1 })

  // 磁盘读回一致
  const r1 = readSnapshot(base, PARENT, env)
  assert.equal(r1.status, "ok")
  assert.equal(r1.snapshot.generation, 4)
  assert.equal(r1.snapshot.entries[0].childSessionID, "ses_childA")

  // .prev 是上一版原文（generation 3）
  const prevFile = snapshotPaths(base, PARENT).prev
  const prev = JSON.parse(fs.readFileSync(prevFile, "utf8"))
  assert.equal(prev.generation, 3)
  assert.equal(prev.entries[0].childSessionID, "")
  assert.equal(prev.entries[0].note, "keep-entry")

  // 第二次写入：.prev 升级为 generation 4，磁盘两版都能读出
  const res2 = updateSnapshot(
    base,
    PARENT,
    (cur) => ({ entries: [...cur.entries, entry({ taskKey: "1:19", sliceId: "19", agent: "rt-builder" })] }),
    { env },
  )
  assert.equal(res2.status, "ok")
  assert.equal(res2.snapshot.generation, 5)
  assert.equal(res2.snapshot.entries.length, 2)
  assert.equal(JSON.parse(fs.readFileSync(prevFile, "utf8")).generation, 4)
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).generation, 5)
  assert.notEqual(raw, fs.readFileSync(file, "utf8"))
})

test("正常：按 taskKey 合并更新已有项并新增项，显式 generation 必须递增", () => {
  const base = makeBase()
  const dir = mkSession(base)
  writeRaw(dir, snapshot({ entries: [entry(), entry({ taskKey: "1:19", sliceId: "19", agent: "rt-builder" })] }))
  const res = updateSnapshot(
    base,
    PARENT,
    (cur) => ({
      entries: cur.entries.map((e) =>
        e.taskKey === "1:18" ? { ...e, childSessionID: "ses_c18", binding: "direct", attempt: 2 } : e,
      ).concat(entry({ taskKey: "1:20", sliceId: "20", agent: "rt-verifier" })),
    }),
    { env: ON },
  )
  assert.equal(res.status, "ok")
  assert.equal(res.snapshot.generation, 2)
  assert.equal(res.snapshot.entries.length, 3)
  const e18 = res.snapshot.entries.find((e) => e.taskKey === "1:18")
  assert.equal(e18.childSessionID, "ses_c18")
  assert.equal(e18.attempt, 2)
  const e19 = res.snapshot.entries.find((e) => e.taskKey === "1:19")
  assert.equal(e19.childSessionID, "")
  assert.equal(e19.binding, "pending")

  // 显式给 generation（需大于当前 2）
  const res2 = updateSnapshot(base, PARENT, (cur) => ({ entries: cur.entries, generation: 8 }), { env: ON })
  assert.equal(res2.status, "ok")
  assert.equal(res2.snapshot.generation, 8)

  // 显式 generation <= 当前 → 冲突，不写盘
  const before = fs.readFileSync(snapshotPath(base, PARENT), "utf8")
  const conflict = updateSnapshot(base, PARENT, (cur) => ({ entries: cur.entries, generation: 8 }), { env: ON })
  assert.equal(conflict.status, "conflict")
  assert.equal(fs.readFileSync(snapshotPath(base, PARENT), "utf8"), before)
})

test("正常：baseGeneration 基线陈旧（磁盘 generation 更大）拒绝写入并返回冲突", () => {
  const base = makeBase()
  const dir = mkSession(base)
  writeRaw(dir, snapshot({ generation: 5 }))
  const before = fs.readFileSync(snapshotPath(base, PARENT), "utf8")
  const res = updateSnapshot(base, PARENT, () => ({ entries: [entry({ binding: "pending" })] }), {
    env: ON,
    baseGeneration: 4,
  })
  assert.equal(res.status, "conflict")
  assert.equal(res.snapshot.generation, 5)
  assert.equal(fs.readFileSync(snapshotPath(base, PARENT), "utf8"), before)
  assert.equal(fs.existsSync(snapshotPaths(base, PARENT).lock), false)

  // 基线一致时正常写入
  const ok = updateSnapshot(base, PARENT, (cur) => ({ entries: cur.entries }), { env: ON, baseGeneration: 5 })
  assert.equal(ok.status, "ok")
  assert.equal(ok.snapshot.generation, 6)
})

test("隔离：两会话各自文件互不影响；mutate 抛错不改盘且释放锁", () => {
  const a = makeBase()
  const b = makeBase()
  const da = mkSession(a, "ses_a")
  const db = mkSession(b, "ses_b")
  writeRaw(da, snapshot({ parentSessionID: "ses_a", entries: [entry({ taskKey: "1:1", sliceId: "1" })] }))
  writeRaw(db, snapshot({ parentSessionID: "ses_b", entries: [entry({ taskKey: "2:2", sliceId: "2" })] }))

  const ra = updateSnapshot(a, "ses_a", (cur) => ({ entries: [...cur.entries, entry({ taskKey: "1:3", sliceId: "3" })] }), { env: ON })
  assert.equal(ra.status, "ok")
  const rb = readSnapshot(b, "ses_b", ON)
  assert.equal(rb.snapshot.generation, 1)
  assert.equal(rb.snapshot.entries.length, 1)
  assert.equal(rb.snapshot.entries[0].taskKey, "2:2")

  // 抛错：不改盘、锁释放、临时文件清理
  const before = fs.readFileSync(snapshotPath(a, "ses_a"), "utf8")
  const boom = updateSnapshot(a, "ses_a", () => { throw new Error("mutate boom") }, { env: ON })
  assert.equal(boom.status, "error")
  assert.equal(fs.readFileSync(snapshotPath(a, "ses_a"), "utf8"), before)
  assert.equal(fs.existsSync(snapshotPaths(a, "ses_a").lock), false)
  const files = fs.readdirSync(path.dirname(snapshotPath(a, "ses_a")))
  assert.equal(files.filter((f) => f.includes(".tmp-")).length, 0)

  // 非法输出（重复 taskKey / 非法 binding / 存 prompt）→ error 不写盘
  for (const bad of [
    () => ({ entries: [entry({ taskKey: "1:1" }), entry({ taskKey: "1:1" })] }),
    () => ({ entries: [entry({ taskKey: "1:4", binding: "weird" })] }),
    () => ({ entries: [entry({ binding: "pending", childSessionID: "ses_x" })] }),
    () => ({ entries: [entry({ prompt: "secret" })] }),
    () => ({ entries: "not-array" }),
    () => ({ entries: [], generation: 0 }),
  ]) {
    const r = updateSnapshot(a, "ses_a", bad, { env: ON })
    assert.notEqual(r.status, "ok")
    assert.equal(fs.readFileSync(snapshotPath(a, "ses_a"), "utf8"), before)
    assert.equal(fs.existsSync(snapshotPaths(a, "ses_a").lock), false)
  }
})

/* ============================== 3. 损坏与拒绝 ============================== */

test("损坏：截断 JSON / 错父 / 重复 taskKey / 重复 child / 非法形状 → unknown 只读不改字节", () => {
  const badCases = [
    ["截断 JSON", '{"version":1,"parentSessionID":"ses_parent1","generation":1,"entries":[{"taskKey":', {}],
    ["JSON 非对象", "null", {}],
    ["错父", snapshot({ parentSessionID: "ses_other" }), {}],
    ["版本 2", snapshot({ version: 2 }), {}],
    ["版本字符串", snapshot({ version: "1" }), {}],
    ["generation 0", snapshot({ generation: 0 }), {}],
    ["generation 小数", snapshot({ generation: 1.5 }), {}],
    ["generation 字符串", snapshot({ generation: "2" }), {}],
    ["entries 非数组", { ...snapshot(), entries: {} }, {}],
    ["重复 taskKey", snapshot({ entries: [entry(), entry({ sliceId: "18x" })] }), {}],
    ["重复 child", snapshot({ entries: [entry({ childSessionID: "ses_c", binding: "direct" }), entry({ taskKey: "1:19", sliceId: "19", childSessionID: "ses_c", binding: "resume" })] }), {}],
    ["非法 binding", snapshot({ entries: [entry({ binding: "bound" })] }), {}],
    ["pending 带 child", snapshot({ entries: [entry({ binding: "pending", childSessionID: "ses_c" })] }), {}],
    ["direct 无 child", snapshot({ entries: [entry({ binding: "direct", childSessionID: "" })] }), {}],
    ["attempt 0", snapshot({ entries: [entry({ attempt: 0 })] }), {}],
    ["缺 taskKey", snapshot({ entries: [{ ...entry(), taskKey: "" }] }), {}],
    ["taskKey 类型", snapshot({ entries: [{ ...entry(), taskKey: 18 }] }), {}],
  ]
  for (const [label, content, opts] of badCases) {
    const base = makeBase()
    const dir = mkSession(base)
    const { file, raw } = writeRaw(dir, content)
    const r = readSnapshot(base, PARENT, ON)
    assert.equal(r.status, "unknown", `${label} 应 unknown，实际 ${r.status}`)
    assert.equal(fs.readFileSync(file, "utf8"), raw, `${label} 读不应改字节`)
    const u = updateSnapshot(base, PARENT, () => ({ entries: [] }), { env: ON, ...opts })
    assert.equal(u.status, "unknown", `${label} update 应 unknown，实际 ${u.status}`)
    assert.equal(fs.readFileSync(file, "utf8"), raw, `${label} update 不应改字节`)
    assert.equal(fs.existsSync(snapshotPaths(base, PARENT).lock), false)
    if (r.reason) assert.equal(typeof r.reason, "string")
  }
})

test("路径攻击：符号链接会话目录 / 非法 id / 跨目录一律拒绝，不碰目标外文件", () => {
  const base = makeBase()
  const outside = path.join(ROOT, `outside-${++seq}`)
  fs.mkdirSync(outside, { recursive: true })
  const outsideFile = path.join(outside, "recovery.v1.json")
  const raw = JSON.stringify(snapshot())
  fs.writeFileSync(outsideFile, raw)

  // 符号链接会话目录（junction 在 Windows 无需管理员）
  const sessions = path.join(base, ".router", "sessions")
  fs.mkdirSync(sessions, { recursive: true })
  const linked = path.join(sessions, PARENT)
  fs.symlinkSync(outside, linked, "junction")
  assert.throws(() => snapshotPath(base, PARENT), /链接|symbolic/i)
  const r = readSnapshot(base, PARENT, ON)
  assert.equal(r.status, "unknown")
  const u = updateSnapshot(base, PARENT, () => ({ entries: [] }), { env: ON })
  assert.equal(u.status, "unknown")
  assert.equal(fs.readFileSync(outsideFile, "utf8"), raw)
  assert.deepEqual(fs.readdirSync(outside), ["recovery.v1.json"])

  // 非法 id / 跨目录：read unknown，update 不创建任何东西
  const base2 = makeBase()
  const outside2 = path.join(ROOT, `outside2-${++seq}`)
  fs.mkdirSync(outside2, { recursive: true })
  for (const badId of ["../outside", "..", ".", "a/b", "a\\b", "", "ses bad"]) {
    assert.equal(readSnapshot(base2, badId, ON).status, "unknown", `read 应拒绝 ${badId}`)
    assert.equal(updateSnapshot(base2, badId, () => ({ entries: [] }), { env: ON }).status, "unknown")
  }
  assert.equal(fs.existsSync(path.join(base2, ".router")), false, "非法 id 不应创建目录")

  // 文件本身是链接（权限不足时退化为只验证目录链接已覆盖）
  const base3 = makeBase()
  const dir3 = mkSession(base3)
  const outside3 = path.join(ROOT, `outside3-${++seq}`)
  fs.mkdirSync(outside3, { recursive: true })
  const target3 = path.join(outside3, "real.json")
  fs.writeFileSync(target3, raw)
  let fileLinkMade = false
  try {
    fs.symlinkSync(target3, path.join(dir3, "recovery.v1.json"), "file")
    fileLinkMade = true
  } catch {
    /* Windows 无权限创建文件符号链接时，目录链接用例已覆盖 */
  }
  if (fileLinkMade) {
    const fr = readSnapshot(base3, PARENT, ON)
    assert.equal(fr.status, "unknown")
    const fu = updateSnapshot(base3, PARENT, () => ({ entries: [] }), { env: ON })
    assert.equal(fu.status, "unknown")
    assert.equal(fs.readFileSync(target3, "utf8"), raw)
  }
})

/* ============================== 4. 锁与写失败 ============================== */

test("锁：锁文件已存在/残留 → update 只读降级 locked，不抢锁不删残锁；read 仍可读", () => {
  const base = makeBase()
  const dir = mkSession(base)
  const { file, raw } = writeRaw(dir, snapshot({ generation: 2 }))
  const { lock } = snapshotPaths(base, PARENT)
  fs.writeFileSync(lock, '{"pid":999999,"at":1}\n')

  const u = updateSnapshot(base, PARENT, () => ({ entries: [] }), { env: ON })
  assert.equal(u.status, "locked")
  assert.equal(fs.readFileSync(file, "utf8"), raw)
  assert.equal(fs.existsSync(lock), true)
  assert.equal(fs.readFileSync(lock, "utf8"), '{"pid":999999,"at":1}\n')
  assert.equal(fs.existsSync(snapshotPaths(base, PARENT).prev), false)

  const r = readSnapshot(base, PARENT, ON)
  assert.equal(r.status, "ok")
  assert.equal(r.snapshot.generation, 2)

  // 人工清除残锁后可写
  fs.unlinkSync(lock)
  const ok = updateSnapshot(base, PARENT, (cur) => ({ entries: cur.entries }), { env: ON })
  assert.equal(ok.status, "ok")
  assert.equal(ok.snapshot.generation, 3)
  assert.equal(fs.existsSync(lock), false)
})

test("写失败：fsync 失败 / rename 失败 / 备份失败 → 原件与上版不变、临时文件清理、锁释放", () => {
  for (const [label, ioFor] of [
    ["fsync 失败", (file) => ({ fsyncSync() { throw new Error(`inject fsync ${file}`) } })],
    [
      "rename 目标失败",
      (file) => ({
        renameSync: (from, to) => {
          if (to === file) throw new Error("inject rename target")
          return fs.renameSync(from, to)
        },
      }),
    ],
    [
      "备份 rename 失败",
      (file, prev) => ({
        renameSync: (from, to) => {
          if (to === prev) throw new Error("inject rename prev")
          return fs.renameSync(from, to)
        },
      }),
    ],
    [
      "写入失败",
      () => ({
        writeSync: () => {
          throw new Error("inject write")
        },
      }),
    ],
  ]) {
    const base = makeBase()
    const dir = mkSession(base)
    const { file, raw } = writeRaw(dir, snapshot({ generation: 2 }))
    const paths = snapshotPaths(base, PARENT)
    const io = typeof ioFor === "function" ? ioFor(paths.file, paths.prev) : ioFor
    const res = updateSnapshot(
      base,
      PARENT,
      (cur) => ({ entries: [...cur.entries, entry({ taskKey: "1:99", sliceId: "99" })] }),
      { env: ON, io },
    )
    assert.equal(res.status, "error", `${label} 应 error，实际 ${res.status}: ${res.reason}`)
    assert.equal(fs.readFileSync(file, "utf8"), raw, `${label} 原件被改`)
    assert.equal(fs.existsSync(paths.lock), false, `${label} 锁未释放`)
    assert.equal(fs.readdirSync(dir).filter((f) => f.includes(".tmp-")).length, 0, `${label} 临时文件残留`)
    if (label === "备份 rename 失败") assert.equal(fs.existsSync(paths.prev), false, `${label} .prev 不应产生`)
    else if (fs.existsSync(paths.prev)) {
      // 目标写入失败时，已完成的 .prev 必须与原件上一版一致
      assert.equal(fs.readFileSync(paths.prev, "utf8"), raw, `${label} .prev 内容异常`)
    }
    // 之后正常写仍可用
    const ok = updateSnapshot(base, PARENT, (cur) => ({ entries: cur.entries }), { env: ON })
    assert.equal(ok.status, "ok", `${label} 后续正常写入失败`)
  }
})

/* ============================== 5. 升级与兼容 ============================== */

test("升级：旧状态无快照为 missing；未来版本只读 unknown；升级前可另存原始版本备份", () => {
  const base = makeBase()
  const dir = mkSession(base)
  assert.equal(readSnapshot(base, PARENT, ON).status, "missing")
  // 无目录也无快照仍是 missing（不创建）
  const base0 = makeBase()
  assert.equal(readSnapshot(base0, PARENT, ON).status, "missing")
  assert.equal(fs.existsSync(path.join(base0, ".router")), false)

  // 首次写入从 generation 1 开始
  const first = updateSnapshot(base, PARENT, (cur) => {
    assert.equal(cur.version, 1)
    assert.equal(cur.generation, 0)
    assert.deepEqual(cur.entries, [])
    return { entries: [entry()] }
  }, { env: ON })
  assert.equal(first.status, "ok")
  assert.equal(first.snapshot.generation, 1)
  assert.equal(readSnapshot(base, PARENT, ON).status, "ok")
  assert.equal(fs.existsSync(snapshotPaths(base, PARENT).prev), false, "首次写入无上版可备份")

  // 未来版本 v2：只读 unknown，不覆盖
  const v2 = JSON.stringify({ version: 2, parentSessionID: PARENT, generation: 9, entries: [], future: true }) + "\n"
  fs.writeFileSync(path.join(dir, "recovery.v1.json"), v2)
  const rv2 = readSnapshot(base, PARENT, ON)
  assert.equal(rv2.status, "unknown")
  assert.match(String(rv2.reason), /version|版本/i)
  assert.equal(updateSnapshot(base, PARENT, () => ({ entries: [] }), { env: ON }).status, "unknown")
  assert.equal(fs.readFileSync(path.join(dir, "recovery.v1.json"), "utf8"), v2)

  // 未来升级约定：写前另存原始版本备份
  const bk = backupSnapshot(base, PARENT, "v2")
  assert.equal(bk.status, "ok")
  assert.equal(fs.readFileSync(bk.path, "utf8"), v2)
  assert.ok(path.dirname(bk.path) === dir)
  // 重复同 tag 不覆盖既有备份
  const bk2 = backupSnapshot(base, PARENT, "v2")
  assert.notEqual(bk2.status, "ok")
  assert.equal(fs.readFileSync(bk.path, "utf8"), v2)
})

/* ============================== 6. 禁用与回退 ============================== */

test("禁用：未设/0/' 1 '/仅开一个开关/总门关 → read disabled 不读内容、update 不产生文件", () => {
  const base = makeBase()
  const dir = mkSession(base)
  const { file, raw } = writeRaw(dir, snapshot())
  const dirsBefore = fs.readdirSync(dir).sort()
  const disabledEnvs = [
    {},
    { ROUTER_KIT_T_RECOVERY: "0", ROUTER_KIT_T_RECOVERY_SNAPSHOT: "0" },
    { ROUTER_KIT_T_RECOVERY: "1" },
    { ROUTER_KIT_T_RECOVERY_SNAPSHOT: "1" },
    { ROUTER_KIT_T_RECOVERY: " 1 ", ROUTER_KIT_T_RECOVERY_SNAPSHOT: "1" },
    { ROUTER_KIT_T_RECOVERY: "1", ROUTER_KIT_T_RECOVERY_SNAPSHOT: " 1 " },
    { ...ON, ROUTER_KIT_T_GATE: "0" },
    { ...ON, ROUTER_KIT_T_GATE: " 0 " },
  ]
  let called = false
  for (const env of disabledEnvs) {
    assert.equal(snapshotEnabled(env), false)
    const r = readSnapshot(base, PARENT, env)
    assert.equal(r.status, "disabled")
    assert.equal(r.snapshot, undefined)
    // 即使目标不存在/非法 id 也直接 disabled，证明不读内容
    assert.equal(readSnapshot("/no/such/base", "../bad", env).status, "disabled")
    const u = updateSnapshot(base, PARENT, () => { called = true; return { entries: [] } }, { env })
    assert.equal(u.status, "disabled")
    assert.equal(called, false)
  }
  assert.equal(called, false)
  assert.equal(fs.readFileSync(file, "utf8"), raw, "禁用时不得改快照")
  assert.deepEqual(fs.readdirSync(dir).sort(), dirsBefore, "禁用时不得产生锁/临时/快照")

  // 无快照的会话，禁用时 update 不创建文件与目录
  const base2 = makeBase()
  const dir2 = mkSession(base2)
  const res = updateSnapshot(base2, PARENT, () => ({ entries: [entry()] }), { env: { ROUTER_KIT_T_RECOVERY: "1" } })
  assert.equal(res.status, "disabled")
  assert.equal(fs.existsSync(path.join(dir2, "recovery.v1.json")), false)
  assert.equal(fs.existsSync(snapshotPaths(base2, PARENT).lock), false)
})

test("回退：关 ROUTER_KIT_T_RECOVERY_SNAPSHOT 后快照原样保留，重开后仍可读", () => {
  const base = makeBase()
  const dir = mkSession(base)
  const ok = updateSnapshot(base, PARENT, () => ({ entries: [entry({ childSessionID: "ses_c", binding: "direct" })] }), { env: ON })
  assert.equal(ok.status, "ok")
  const file = snapshotPath(base, PARENT)
  const raw = fs.readFileSync(file, "utf8")

  const off = { ROUTER_KIT_T_RECOVERY: "1", ROUTER_KIT_T_RECOVERY_SNAPSHOT: "0" }
  assert.equal(snapshotEnabled(off), false)
  assert.equal(readSnapshot(base, PARENT, off).status, "disabled")
  assert.equal(updateSnapshot(base, PARENT, () => ({ entries: [] }), { env: off }).status, "disabled")
  assert.equal(fs.readFileSync(file, "utf8"), raw, "关闭开关不得改/删快照")

  // 仅关 SNAPSHOT（未设）也不影响已有文件
  assert.equal(readSnapshot(base, PARENT, { ROUTER_KIT_T_RECOVERY: "1" }).status, "disabled")
  assert.equal(fs.readFileSync(file, "utf8"), raw)

  // 重新开启兼容读取
  const back = readSnapshot(base, PARENT, ON)
  assert.equal(back.status, "ok")
  assert.equal(back.snapshot.entries[0].childSessionID, "ses_c")
  assert.equal(back.snapshot.entries[0].binding, "direct")
})

/* ============================== 7. 打包清单与隔离安装 ============================== */

test("打包：package.json files 与 ownership.pluginFiles 含新模块，隔离安装复制且体检通过", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, "package.json"), "utf8"))
  assert.ok(pkg.files.includes("plugin/orchestration-recovery.js"), "package.json files 缺 plugin/orchestration-recovery.js")
  assert.ok(pluginFiles.includes("orchestration-recovery.js"), "ownership pluginFiles 缺 orchestration-recovery.js")

  const configDir = path.join(ROOT, `install-${++seq}`)
  fs.mkdirSync(configDir, { recursive: true })
  const env = { ...process.env, OPENCODE_CONFIG_DIR: configDir }
  const inst = spawnSync(process.execPath, [INSTALL], { env, encoding: "utf8", timeout: 60_000 })
  assert.equal(inst.status, 0, inst.stderr || inst.stdout)
  const installed = path.join(configDir, "router-kit-t", "orchestration-recovery.js")
  assert.equal(fs.existsSync(installed), true, "安装后缺少 orchestration-recovery.js")
  assert.equal(
    fs.readFileSync(installed, "utf8"),
    fs.readFileSync(path.join(PKG_ROOT, "plugin", "orchestration-recovery.js"), "utf8"),
    "安装副本与包内模块字节不一致",
  )
  const ver = spawnSync(process.execPath, [VERIFY], { env, encoding: "utf8", timeout: 60_000 })
  assert.equal(ver.status, 0, ver.stderr || ver.stdout)
})
