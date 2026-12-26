/**
 * router-kit-t -- 阶段 1：最小 Run/Task/Dispatch 模型与唯一状态来源。
 *
 * 这套只钉"唯一来源 + 状态派生"的**可观察行为**：
 *   - Task 由会话账本 todo.md 的表格行派生（taskKey = blockOrdinal:sliceId）；
 *   - Dispatch 由 inflight 记录经纯函数映射到单一状态枚举，带 attempt；
 *   - 判死线到的记录不再直接删，标 unknown：不占并发名额但仍占文件冲突；
 *   - 统一视图 `orchestrationView` 是唯一读点，`router_inflight` 只增字段不删旧字段；
 *   - 迟到 / 重复回执不覆盖新 attempt；重复 idle 不二次转移、不重复通知。
 *
 * 不做宿主能力假设：证据全部来自插件导出的纯函数与两个工具入口（execute / 两个 hook）。
 * 装置与 router-kit-t.test.mjs 同一套（fake ctx + scratch 目录），但不共享那个文件里的辅助函数。
 */
import test, { after } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const scratch = mkdtempSync(join(tmpdir(), "router-kit-t-orch-"))
process.env.ROUTER_KIT_T_STATE_FILE = join(scratch, "state.json")
process.env.ROUTER_KIT_T_LOG_FILE = join(scratch, "log.jsonl")
process.env.ROUTER_KIT_T_PROBE_FILE = join(scratch, "probe")
process.env.ROUTER_KIT_T_DISPATCH_LOG = join(scratch, "dispatch.log")
process.env.ROUTER_KIT_T_REPORT_DIR = join(scratch, "reports")
process.env.ROUTER_KIT_OPENCODE_DIR = join(scratch, "no-opencode-config")
process.env.ROUTER_KIT_T_VARIANTS_FILE = join(scratch, "no-variants-override.json")
delete process.env.ROUTER_KIT_T_AGENT_MODELS
process.env.ROUTER_KIT_T_LOG = "1"
process.env.ROUTER_KIT_T_EXEC_MODE = "tier"
process.env.TEST_JUDGE_KEY = "test-key"
delete process.env.ROUTER_KIT_T_PROBE
delete process.env.ROUTER_KIT_T_HOLD_MS
delete process.env.ROUTER_KIT_T_LEDGER_SWEEP
delete process.env.ROUTER_KIT_T_PROGRESS_DAYS
delete process.env.ROUTER_KIT_T_SESSION_DAYS
delete process.env.ROUTER_KIT_T_CTXDUMP
delete process.env.ROUTER_KIT_T_CTXDUMP_FILE
delete process.env.ROUTER_KIT_T_LEDGER_GUARD
delete process.env.ROUTER_KIT_T_GATE_MODE
// 本套只测编排模型：规划门、自动补 ✅、并发上限都由用例自己开关。
process.env.ROUTER_KIT_T_PLAN_GATE = "0"
delete process.env.ROUTER_KIT_T_MAX_PARALLEL
delete process.env.ROUTER_KIT_T_AUTO_DONE

const SETTINGS_ROW = Object.freeze({
  schemaVersion: 1,
  settings: { baseUrl: "http://judge.local/v1", model: "", keyEnv: "TEST_JUDGE_KEY", timeoutMs: 50 },
  importedAt: 0,
})
const storage = () => {
  const map = new Map([["settings.v1", SETTINGS_ROW]])
  return {
    map,
    get: async (key) => (map.has(key) ? map.get(key) : null),
    set: async (key, value) => {
      map.set(key, value)
      return true
    },
  }
}
const rpcMock = () => Object.assign(() => ({ ping: async () => ({ ok: true }) }), {
  registrations: [],
  register: async () => ({ dispose: () => {}, events: { emit: () => {} } }),
})

const plugin = await import("../plugin/router-kit-t.js")
const {
  __resetForTest,
  __inflightSnapshotForTest,
  __backdateInflightForTest,
  __inflightCountForTest,
  __setStaleNotifierForTest,
  __settleIdleNotifyForTest,
  __deriveTaskStateForTest,
  __dispatchStateForTest,
  __orchestrationViewForTest,
  __taskKeyForTest,
} = plugin

after(() => {
  try {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  } catch (error) {
    if (!["EBUSY", "EPERM", "EACCES", "ENOTEMPTY"].includes(error?.code)) throw error
  }
})

const flush = () => new Promise((resolve) => setImmediate(resolve))

async function boot() {
  const hooks = new Map()
  const toolHooks = new Map()
  const tools = new Map()
  const syntheticCalls = []
  const sessions = []
  const ctx = {
    session: {
      hook: async (name, fn) => {
        const previous = hooks.get(name)
        hooks.set(name, previous ? (event) => { previous(event); return fn(event) } : fn)
      },
      get: async ({ sessionID }) => {
        const known = sessions.find((item) => item.id === sessionID)
        return known ? { ...known, sessionID, directory: process.cwd() } : { sessionID, directory: process.cwd() }
      },
      list: async ({ parentID } = {}) => ({
        data: sessions.filter((item) => !parentID || item.parentID === parentID).map((item) => ({ ...item, time: { created: Date.now() } })),
      }),
      interrupt: async () => ({ data: { interrupted: true } }),
      synthetic: async (payload) => syntheticCalls.push(payload),
    },
    model: { list: async () => [] },
    provider: { list: async () => [{ id: "example", name: "example", settings: { baseURL: "http://judge.local/v1" } }] },
    tool: {
      hook: async (name, fn) => {
        const previous = toolHooks.get(name)
        if (typeof previous !== "function") return void toolHooks.set(name, fn)
        toolHooks.set(name, (event, ...rest) => {
          const first = previous(event, ...rest)
          const second = fn(event, ...rest)
          return second === undefined ? first : second
        })
      },
      transform: async (fn) => fn({ add: (definition) => tools.set(definition.name, definition), get: () => undefined }),
    },
    command: { transform: async (fn) => fn({ add: () => {} }) },
    rpc: rpcMock(),
    storage: storage(),
  }
  Object.defineProperty(ctx, "directory", { get: () => process.cwd(), enumerable: true, configurable: true })
  await plugin.default.setup(ctx)
  await flush()
  // 每次派活带一个唯一序号：同指纹重试门不该被 fixture 文本撞上。
  let seq = 0
  return {
    ctx,
    syntheticCalls,
    sessions,
    tool: (name) => tools.get(name),
    toolBefore: (event) => {
      const prompt = String(event?.input?.prompt ?? "")
      const body = /^\s*\[(?:exec|verify|plan)\]/i.test(prompt) ? prompt : `[exec] ${prompt}`
      seq += 1
      return toolHooks.get("execute.before")({ ...event, input: { ...event.input, prompt: `${body}\n<!-- fixture ${seq} -->` } })
    },
    toolAfter: (event) => toolHooks.get("execute.after")(event),
    idle: (payload) => hooks.get("experimental.idle")(payload),
  }
}

/* --- 编排表 fixture ------------------------------------------------------------------------- */
const HEADER = "| # | 片 | worker | 可改文件 | 批次 | 依赖 |"
const SEP = "| --- | --- | --- | --- | --- | --- |"
const row = (id, piece, worker, files, batch, deps = "—") => `| ${id} | ${piece} | ${worker} | ${files} | ${batch} | ${deps} |`
const advisorRow = (id = 0) => row(id, "出方案（只读）", "rt-advisor", "—", "B0")

const TWO_SLICES = [HEADER, SEP, advisorRow(), row(1, "甲片", "rt-deep", "plugin/one.js", "B1"), row(2, "乙片", "rt-verify", "plugin/two.js", "B1")]

/** 把编排表写进会话级账本（插件按 ctx.directory + sessionID 定位，不读项目级路径）。 */
function writeScopedLedger(dir, sessionID, lines) {
  const target = join(dir, ".router", "sessions", sessionID)
  mkdirSync(target, { recursive: true })
  writeFileSync(join(target, "todo.md"), `${lines.join("\n")}\n`)
}

/** 一个独立目录 = 一个项目根；插件读的是 ctx.directory（绑到 process.cwd()），所以这里切目录。 */
async function inFreshDir(name, fn) {
  const dir = join(scratch, name)
  mkdirSync(join(dir, ".router"), { recursive: true })
  const previous = process.cwd()
  process.chdir(dir)
  try {
    return await fn({ dir })
  } finally {
    process.chdir(previous)
  }
}

const dispatch = (sessionID, agent, prompt, callId) => ({
  agent: "router",
  tool: "subagent",
  sessionID,
  ...(callId ? { id: callId } : {}),
  input: { agent, prompt },
})

/** 派一片并补全子会话 id（等价于一次真实派活的 before + after）。 */
function dispatchTo(kit, parent, agent, prompt, callId, child) {
  kit.toolBefore(dispatch(parent, agent, prompt, callId))
  if (child) {
    kit.toolAfter({
      tool: "subagent",
      sessionID: parent,
      ...(callId ? { id: callId } : {}),
      result: { metadata: { sessionID: child } },
      input: { agent, prompt },
    })
  }
}

/* --- 1 关联：Task 由账本行派生，Dispatch 唯一关联到正确 Task ------------------------------- */
test("orchmodel①：Task 由账本行派生，Dispatch 唯一关联到正确 Task", async () => {
  __resetForTest()
  try {
    await inFreshDir("assoc", async ({ dir }) => {
      const parent = "ses-orch-assoc"
      writeScopedLedger(dir, parent, TWO_SLICES)
      const kit = await boot()
      dispatchTo(kit, parent, "rt-verify", "#2 乙片\n可改文件：plugin/two.js", "call-2", "ses-child-2")
      const view = __orchestrationViewForTest(dir, parent)
      assert.equal(view.run.runId, parent, "Run 就是父会话")
      const keys = view.tasks.map((task) => task.taskKey)
      assert.ok(keys.includes(__taskKeyForTest(1, "1")), `taskKey 含 1:1，实际 ${keys.join(",")}`)
      const dispatched = view.dispatches.find((item) => item.childSessionID === "ses-child-2")
      assert.ok(dispatched, "在飞记录出现在视图里")
      assert.equal(dispatched.taskKey, __taskKeyForTest(1, "2"), "唯一关联到 #2 那一行")
      assert.equal(dispatched.attempt, 1)
      const task2 = view.tasks.find((task) => task.taskKey === dispatched.taskKey)
      assert.equal(task2.sliceId, "2")
      assert.equal(task2.name, "乙片")
      assert.equal(task2.state, "running", "有未确认停止的 Dispatch -> running")
      assert.equal(view.tasks.filter((task) => task.state === "running").length, 1, "只有被派的那一片是 running")
      assert.ok(!view.dispatches.some((item) => item.taskKey === __taskKeyForTest(1, "1")), "#1 没派过")
    })
  } finally {
    __resetForTest()
  }
})

/* --- 2 转换：requested -> running -> receipt_received，重复 idle 不二次转移 ---------------- */
test("orchmodel②：requested→running→receipt_received，重复 idle 不二次转移、不重复通知", async () => {
  __resetForTest()
  const notices = []
  __setStaleNotifierForTest(async (sessionID, text) => notices.push({ sessionID, text }))
  try {
    await inFreshDir("transition", async ({ dir }) => {
      const parent = "ses-orch-trans"
      writeScopedLedger(dir, parent, TWO_SLICES)
      // 释放（默认 idle 即归还名额并删记录）会带走回执证据，所以这条关掉释放：
      // 本阶段不改变释放语义（既有用例钉着"idle 后记录从账上删掉"），只在记录存活期间观察状态。
      process.env.ROUTER_KIT_T_IDLE_RELEASE = "0"
      const kit = await boot()
      const prompt = "甲片\n可改文件：plugin/one.js"
      kit.toolBefore(dispatch(parent, "rt-deep", prompt, "call-t1"))
      const [pendingRecord] = __inflightSnapshotForTest(parent)
      assert.equal(__dispatchStateForTest(pendingRecord), "requested", "占位 = requested")
      kit.toolAfter({ tool: "subagent", sessionID: parent, id: "call-t1", result: { metadata: { sessionID: "ses-child-t1" } }, input: { agent: "rt-deep", prompt } })
      const [runningRecord] = __inflightSnapshotForTest(parent)
      assert.equal(__dispatchStateForTest(runningRecord), "running", "补全子会话 id = running")
      assert.equal(runningRecord.attempt, 1, "第一次尝试 attempt=1")
      kit.idle({ sessionID: "ses-child-t1", background: [], messages: [{ role: "assistant", tokens_out: 3, content: "STATUS: ready\n做完了" }] })
      await __settleIdleNotifyForTest()
      const [doneRecord] = __inflightSnapshotForTest(parent)
      assert.equal(__dispatchStateForTest(doneRecord), "receipt_received", "有回执 = receipt_received")
      assert.equal(doneRecord.attempt, 1, "回执不涨 attempt")
      const firstCount = notices.length
      kit.idle({ sessionID: "ses-child-t1", background: [], messages: [{ role: "assistant", tokens_out: 3, content: "STATUS: ready\n做完了" }] })
      await __settleIdleNotifyForTest()
      assert.equal(notices.length, firstCount, "重复 idle 不再通知")
      const [again] = __inflightSnapshotForTest(parent)
      assert.equal(again.completeState, doneRecord.completeState, "重复 idle 不改状态")
      assert.equal(again.attempt, 1)
      const view = __orchestrationViewForTest(dir, parent)
      assert.equal(view.tasks.find((task) => task.sliceId === "1").state, "running", "回执尚未验收：Task 不自动成功")
    })
  } finally {
    __setStaleNotifierForTest(null)
    delete process.env.ROUTER_KIT_T_IDLE_RELEASE
    __resetForTest()
  }
})

/* --- 3 超时：过判死线 -> unknown；容量释放但同文件仍被拒；Task 不回到 pending/succeeded -- */
test("orchmodel③：过判死线 -> unknown（不删、不占并发、仍占文件冲突），Task 不回到 pending", async () => {
  __resetForTest()
  try {
    await inFreshDir("deadline", async ({ dir }) => {
      const parent = "ses-orch-dead"
      writeScopedLedger(dir, parent, [
        HEADER,
        SEP,
        advisorRow(),
        row(1, "甲片", "rt-deep", "plugin/shared.js", "B1"),
        row(2, "乙片", "rt-deep", "plugin/shared.js", "B2"),
      ])
      const kit = await boot()
      dispatchTo(kit, parent, "rt-deep", "甲片\n预算 5 分钟\n可改文件：plugin/shared.js", "call-d1", "ses-child-d1")
      assert.equal(__inflightCountForTest(parent), 1)
      // 预算 5 分钟 -> 判死线 min(5+5, upstream 20) = 10 分钟
      __backdateInflightForTest(parent, 11 * 60 * 1000)
      assert.equal(__inflightCountForTest(parent), 0, "判死线到：不再占并发名额")
      const rows = __inflightSnapshotForTest(parent)
      assert.equal(rows.length, 1, "记录不再被直接删掉")
      assert.equal(rows[0].unknown, true, "标成 unknown")
      assert.equal(__dispatchStateForTest(rows[0]), "unknown", "单一枚举里是 unknown")
      assert.equal(rows[0].childSessionID, "ses-child-d1", "unknown 保留关联")
      const view = __orchestrationViewForTest(dir, parent)
      const task = view.tasks.find((item) => item.sliceId === "1")
      assert.ok(!["pending", "succeeded"].includes(task.state), `Task 不许回到 pending/succeeded，实际 ${task.state}`)
      assert.equal(view.dispatches.find((item) => item.childSessionID === "ses-child-d1").state, "unknown")
      // 另一片：可改文件相交。名额已释放，但撞文件门仍要拒。
      assert.throws(
        () => kit.toolBefore(dispatch(parent, "rt-deep", "#2 乙片\n可改文件：plugin/shared.js", "call-d2")),
        /撞文件：/,
        "unknown 记录仍占文件冲突",
      )
    })
  } finally {
    __resetForTest()
  }
})

/* --- 4 取消：cancel_confirmed 只在宿主明确确认时；未确认保持 unknown ------------------------ */
test("orchmodel④：取消经中断确认才 cancel_confirmed；未确认保持 unknown", async () => {
  __resetForTest()
  try {
    await inFreshDir("cancel", async ({ dir }) => {
      const parent = "ses-orch-cancel"
      writeScopedLedger(dir, parent, TWO_SLICES)
      const kit = await boot()
      const children = [
        { id: "ses-c-ok", parentID: parent, agent: "rt-deep" },
        { id: "ses-c-boom", parentID: parent, agent: "rt-deep" },
      ]
      kit.sessions.push(...children)
      const baseInterrupt = kit.ctx.session.interrupt
      kit.ctx.session.interrupt = async (payload) => {
        if (payload.sessionID === "ses-c-boom") throw new Error("interrupt transport died")
        return baseInterrupt(payload)
      }
      dispatchTo(kit, parent, "rt-deep", "甲片\n可改文件：plugin/one.js", "call-c1", "ses-c-ok")
      dispatchTo(kit, parent, "rt-deep", "乙片\n可改文件：plugin/two.js", "call-c2", "ses-c-boom")
      assert.equal(__dispatchStateForTest(__inflightSnapshotForTest(parent).find((item) => item.childSessionID === "ses-c-ok")), "running")
      const result = JSON.parse((await kit.tool("router_cancel").execute({ sessions: ["ses-c-ok", "ses-c-boom"] }, { sessionID: parent })).content)
      assert.deepEqual(result.cancelled, ["ses-c-ok"], "只有确认中断的算 cancelled")
      const remaining = __inflightSnapshotForTest(parent)
      const boom = remaining.find((item) => item.childSessionID === "ses-c-boom")
      assert.ok(boom, "抛错的那条记录保留")
      assert.equal(__dispatchStateForTest(boom), "unknown", "中断抛错 = 未确认 = unknown")
      assert.equal(remaining.some((item) => item.childSessionID === "ses-c-ok"), false, "确认撤掉的不再占账")
      const view = __orchestrationViewForTest(dir, parent)
      assert.equal(view.dispatches.find((item) => item.childSessionID === "ses-c-boom").state, "unknown")
      assert.ok(!view.dispatches.some((item) => item.childSessionID === "ses-c-ok" && item.state === "running"), "确认撤掉的不再是 running")
    })
  } finally {
    __resetForTest()
  }
})

/* --- 5 代次：attempt 自增；旧 child 迟到 idle 不覆盖新 attempt ------------------------------ */
test("orchmodel⑤：重派生成 attempt=2；旧 child 迟到 idle 不覆盖新 attempt", async () => {
  __resetForTest()
  try {
    await inFreshDir("attempt", async ({ dir }) => {
      const parent = "ses-orch-attempt"
      writeScopedLedger(dir, parent, TWO_SLICES)
      const kit = await boot()
      const prompt = "甲片\n可改文件：plugin/one.js"
      // ① 上一 attempt 确认停止（idle 释放）后重派 -> attempt=2
      dispatchTo(kit, parent, "rt-deep", prompt, "call-a1", "ses-attempt-1")
      assert.equal(__inflightSnapshotForTest(parent)[0].attempt, 1)
      kit.idle({ sessionID: "ses-attempt-1", background: [], messages: [{ role: "assistant", tokens_out: 2, content: "STATUS: blocked\n卡住了" }] })
      await __settleIdleNotifyForTest()
      dispatchTo(kit, parent, "rt-deep", prompt, "call-a2", "ses-attempt-2")
      const second = __inflightSnapshotForTest(parent).find((item) => item.childSessionID === "ses-attempt-2")
      assert.ok(second, "新尝试的记录在账上")
      assert.equal(second.attempt, 2, "重派 = 新代次")
      assert.equal(__dispatchStateForTest(second), "running")
      // 旧 child 的迟到 idle：不许给新尝试写回执，也不许把它标成 receipt_received
      kit.idle({ sessionID: "ses-attempt-1", background: [], messages: [{ role: "assistant", tokens_out: 9, content: "STATUS: ready\n旧结果迟到" }] })
      await __settleIdleNotifyForTest()
      const still = __inflightSnapshotForTest(parent).find((item) => item.childSessionID === "ses-attempt-2")
      assert.ok(still, "旧 idle 不许删掉新尝试")
      assert.equal(still.completeState, null, "旧 idle 不许给新尝试写回执")
      assert.equal(__dispatchStateForTest(still), "running", "新尝试仍是 running")
      assert.equal(still.attempt, 2)
      // ② 旧 attempt 记录还在账上时被新代次取代：迟到回执不许改写它，也不许影响新代次
      process.env.ROUTER_KIT_T_IDLE_RELEASE = "0"
      const supersededParent = "ses-orch-superseded"
      writeScopedLedger(dir, supersededParent, TWO_SLICES)
      dispatchTo(kit, supersededParent, "rt-deep", prompt, "call-s1", "ses-sup-1")
      dispatchTo(kit, supersededParent, "rt-deep", prompt, "call-s2", "ses-sup-2")
      const rows = __inflightSnapshotForTest(supersededParent)
      const old = rows.find((item) => item.childSessionID === "ses-sup-1")
      const cur = rows.find((item) => item.childSessionID === "ses-sup-2")
      assert.equal(old.superseded, true, "旧代次被标 superseded")
      assert.equal(cur.attempt, 2)
      kit.idle({ sessionID: "ses-sup-1", background: [], messages: [{ role: "assistant", tokens_out: 9, content: "STATUS: ready\n旧结果迟到" }] })
      await __settleIdleNotifyForTest()
      const afterRows = __inflightSnapshotForTest(supersededParent)
      assert.equal(afterRows.find((item) => item.childSessionID === "ses-sup-1")?.completeState, null, "迟到回执不写进旧代次")
      assert.equal(afterRows.find((item) => item.childSessionID === "ses-sup-2")?.completeState, null, "更不许写进新代次")
      const view = __orchestrationViewForTest(dir, supersededParent)
      assert.equal(view.tasks.find((task) => task.sliceId === "1").state, "running", "Task 跟当前代次走")
      delete process.env.ROUTER_KIT_T_IDLE_RELEASE
    })
  } finally {
    delete process.env.ROUTER_KIT_T_IDLE_RELEASE
    __resetForTest()
  }
})

/* --- 6 依赖：前置未完成 -> Task=blocked ---------------------------------------------------- */
test("orchmodel⑥：依赖未完成 -> Task=blocked，依赖门仍拒派", async () => {
  __resetForTest()
  try {
    await inFreshDir("deps", async ({ dir }) => {
      const parent = "ses-orch-deps"
      const table = [
        HEADER,
        SEP,
        advisorRow(),
        row(1, "前置片", "rt-deep", "plugin/one.js", "B1"),
        row(2, "后继片", "rt-verify", "plugin/two.js", "B2", "#1"),
      ]
      writeScopedLedger(dir, parent, table)
      const kit = await boot()
      const before = __orchestrationViewForTest(dir, parent)
      assert.equal(before.tasks.find((task) => task.sliceId === "1").state, "pending", "#1 没有依赖 -> pending")
      assert.equal(before.tasks.find((task) => task.sliceId === "2").state, "blocked", "#1 未完成 -> 后继 blocked")
      assert.throws(
        () => kit.toolBefore(dispatch(parent, "rt-verify", "后继片\n可改文件：plugin/two.js", "call-dep")),
        /依赖未完成：/,
        "依赖门照旧拒派",
      )
      // 前置标完成 -> 后继回到 pending
      writeScopedLedger(dir, parent, table.map((line) => (line.includes("| 1 |") ? line.replace("前置片", "前置片 ✅") : line)))
      const after = __orchestrationViewForTest(dir, parent)
      assert.equal(after.tasks.find((task) => task.sliceId === "1").state, "succeeded")
      assert.equal(after.tasks.find((task) => task.sliceId === "2").state, "pending", "前置完成 -> 后继可跑")
    })
  } finally {
    __resetForTest()
  }
})

/* --- 7 并发：同批独立片在上限内同时放行，达上限拒第三片 ------------------------------------ */
test("orchmodel⑦：上限 2 时两片同时放行、第三片被拒", async () => {
  __resetForTest()
  process.env.ROUTER_KIT_T_MAX_PARALLEL = "2"
  try {
    await inFreshDir("parallel", async ({ dir }) => {
      const parent = "ses-orch-par"
      writeScopedLedger(dir, parent, [
        HEADER,
        SEP,
        advisorRow(),
        row(1, "甲片", "rt-deep", "plugin/one.js", "B1"),
        row(2, "乙片", "rt-verify", "plugin/two.js", "B1"),
        row(3, "丙片", "rt-builder", "plugin/three.js", "B1"),
      ])
      const kit = await boot()
      kit.toolBefore(dispatch(parent, "rt-deep", "甲片\n可改文件：plugin/one.js", "call-p1"))
      kit.toolBefore(dispatch(parent, "rt-verify", "乙片\n可改文件：plugin/two.js", "call-p2"))
      assert.equal(__inflightCountForTest(parent), 2, "两片同时占名额")
      assert.throws(() => kit.toolBefore(dispatch(parent, "rt-scout", "丙片\n可改文件：plugin/three.js", "call-p3")), /已达上限 2/)
      const view = __orchestrationViewForTest(dir, parent)
      assert.equal(view.dispatches.length, 2, "被拒的那片不在视图里")
      assert.ok(view.dispatches.every((item) => item.state === "requested"))
    })
  } finally {
    delete process.env.ROUTER_KIT_T_MAX_PARALLEL
    __resetForTest()
  }
})

/* --- 8 冲突：在飞 rowPaths 相交拒派；unknown 记录仍占冲突 ---------------------------------- */
test("orchmodel⑧：在飞片路径相交 -> 拒派；unknown 也占冲突", async () => {
  __resetForTest()
  try {
    await inFreshDir("clash", async ({ dir }) => {
      const parent = "ses-orch-clash"
      writeScopedLedger(dir, parent, [
        HEADER,
        SEP,
        advisorRow(),
        row(1, "甲片", "rt-deep", "plugin/shared.js", "B1"),
        row(2, "乙片", "rt-deep", "plugin/shared.js", "B1"),
      ])
      const kit = await boot()
      dispatchTo(kit, parent, "rt-deep", "#1 甲片\n可改文件：plugin/shared.js", "call-x1", "ses-child-x1")
      assert.throws(() => kit.toolBefore(dispatch(parent, "rt-deep", "#2 乙片\n可改文件：plugin/shared.js", "call-x2")), /撞文件：/, "在飞相交拒派")
      __backdateInflightForTest(parent, 26 * 60 * 1000)
      assert.equal(__inflightCountForTest(parent), 0, "判死线到：名额释放（同时触发 prune 标 unknown）")
      assert.equal(__inflightSnapshotForTest(parent)[0].unknown, true, "前提：判死线到、标 unknown")
      assert.throws(() => kit.toolBefore(dispatch(parent, "rt-deep", "#2 乙片\n可改文件：plugin/shared.js", "call-x3")), /撞文件：/, "unknown 仍占冲突")
    })
  } finally {
    __resetForTest()
  }
})

/* --- 9 无第二源：整轮派发→完成→释放后 todo.md 字节不变 ------------------------------------- */
test("orchmodel⑨：派发→完成→释放整轮后 todo.md 字节不变，账本不被写回", async () => {
  __resetForTest()
  try {
    await inFreshDir("nosecond", async ({ dir }) => {
      const parent = "ses-orch-ns"
      writeScopedLedger(dir, parent, TWO_SLICES)
      const todo = join(dir, ".router", "sessions", parent, "todo.md")
      const before = readFileSync(todo, "utf8")
      const kit = await boot()
      dispatchTo(kit, parent, "rt-deep", "甲片\n可改文件：plugin/one.js", "call-n1", "ses-child-n1")
      __orchestrationViewForTest(dir, parent)
      kit.idle({ sessionID: "ses-child-n1", background: [], messages: [{ role: "assistant", tokens_out: 4, content: "STATUS: ready\nok" }] })
      await __settleIdleNotifyForTest()
      __orchestrationViewForTest(dir, parent)
      assert.equal(readFileSync(todo, "utf8"), before, "账本一个字节都不许动")
      assert.equal(
        readFileSync(join(dir, ".router", "sessions", parent, "todo.md"), "utf8"),
        before,
        "视图读的是账本本身，不写第二份",
      )
    })
  } finally {
    __resetForTest()
  }
})

/* --- 10 失败回执：STATUS failed -> Task=failed --------------------------------------------- */
test("orchmodel⑩：STATUS failed 回执 -> Task=failed，不误标 succeeded", async () => {
  __resetForTest()
  try {
    await inFreshDir("failed", async ({ dir }) => {
      const parent = "ses-orch-fail"
      writeScopedLedger(dir, parent, TWO_SLICES)
      const kit = await boot()
      dispatchTo(kit, parent, "rt-deep", "甲片\n可改文件：plugin/one.js", "call-f1", "ses-child-f1")
      kit.idle({ sessionID: "ses-child-f1", background: [], status: "failed", messages: [{ role: "assistant", tokens_out: 5, content: "STATUS: failed\n做砸了" }] })
      await __settleIdleNotifyForTest()
      const record = __inflightSnapshotForTest(parent).find((item) => item.childSessionID === "ses-child-f1")
      assert.ok(record, "失败记录保留")
      assert.equal(__dispatchStateForTest(record), "failed")
      const view = __orchestrationViewForTest(dir, parent)
      const task = view.tasks.find((item) => item.sliceId === "1")
      assert.equal(task.state, "failed", "Task 跟着 Dispatch 失败")
      assert.notEqual(task.state, "succeeded")
    })
  } finally {
    __resetForTest()
  }
})

/* --- 派生纯函数的边界（同步、不依赖装置） --------------------------------------------------- */
test("orchmodel⑪：派生纯函数对缺字段/畸形输入不抛，状态都在枚举内", () => {
  __resetForTest()
  const STATES = ["pending", "blocked", "running", "succeeded", "failed", "cancelled", "superseded"]
  const DISPATCH_STATES = ["requested", "running", "receipt_received", "failed", "cancel_requested", "cancel_confirmed", "unknown"]
  for (const input of [null, undefined, {}, { row: null }, { header: null }, { row: { 片: "" } }]) {
    const state = __deriveTaskStateForTest(input, { dispatches: [] })
    assert.ok(STATES.includes(state), `${JSON.stringify(input)} -> ${state} 在枚举内`)
  }
  for (const record of [null, undefined, {}, { pending: true }, { childSessionID: "ses-1" }, { released: true }, { completeState: "ready" }, { completeState: "failed" }]) {
    assert.ok(DISPATCH_STATES.includes(__dispatchStateForTest(record)), `${JSON.stringify(record)} 在枚举内`)
  }
  assert.equal(__taskKeyForTest(2, "3"), "2:3")
  assert.equal(__taskKeyForTest(1, ""), "1:r0", "空片号退回行序")
})