import test from "node:test"
import assert from "node:assert/strict"
import { classifyFailure, createSessionStatus } from "../plugin/session-status.js"

test("补丁成功只关联同一轮同一修改意图，不能把同名文件的其他修改标成恢复", () => {
  const api = createSessionStatus(() => {})
  const attempt = {
    sessionID: "s",
    tool: "patch",
    id: "bad",
    input: { patchText: "*** Update File: a.md\n@@\n-foo\n+bar\n@@\n 点击" },
    error: "patch verification failed: Failed to find expected lines in a.md:\n点击",
  }
  api.fail(attempt)
  const success = {
    sessionID: "s",
    id: "other",
    tool: "patch",
    status: "completed",
    result: { content: "success" },
  }
  api.recover({ ...success, input: { patchText: "*** Update File: a.md\n@@\n-foo\n+other" } })
  assert.equal(api.snapshot("s").issues[0].resolvedAt, undefined)
  api.recover({ ...success, id: "retry", input: { patchText: "*** Update File: a.md\n@@\n-foo\n+bar" } })
  assert.equal(api.snapshot("s").issues[0].recoveredBy, "retry")
})

test("edit 的命中次数不是 HTTP 状态码", () => {
  for (const count of [429, 2, 10, 100]) {
    const message = `oldString 命中 ${count} 处，加长上下文或带上前后各一行使其唯一。`
    const { kind, effect } = classifyFailure("edit", message)
    assert.deepEqual([kind, effect], ["context", "none"], message)
  }
  assert.equal(classifyFailure("edit", "oldString 命中 1 处").kind, "unknown")
})

test("红卡：阶段决定副作用，不能按关键字盲目重试", () => {
  for (const [tool, message, kind, effect] of [
    ["edit", "HTTP 429 Too Many Requests", "service", "unknown"],
    ["patch", "patch verification failed: Failed to find expected lines in doc.md:\n点击", "context", "none"],
    ["patch", "patch verification failed: Invalid hunk at line 3", "format", "none"],
    ["patch", "Failed to write b.js. Completed before failure: a.js", "partial", "partial"],
    ["patch", "Wrote b but failed to remove a", "partial", "partial"],
    ["patch", "patch verification failed: Failed to read file to update x", "io", "none"],
    ["patch", "EPERM", "io", "unknown"],
    ["shell", "exit 1", "execution", "unknown"],
    ["write", "timeout", "service", "unknown"],
    ["write", "cancelled", "interrupt", "unknown"],
    ["ledger_ack", "t is not an Object", "contract", "unknown"],
    ["custom", "unknown", "unknown", "unknown"],
  ]) {
    const r = classifyFailure(tool, Error(message))
    assert.deepEqual([r.kind, r.effect], [kind, effect], message)
  }
})

test("红卡：跨会话、跨轮次及失效事件隔离，核对只影响指定失败", () => {
  const status = createSessionStatus(() => {
    throw Error("offline")
  })
  status.begin("a", 2)
  status.decide("a", { turn: 2, tier: "high", source: "pinned" })
  status.decide("a", { turn: 1, tier: "low", source: "judge" })
  assert.equal(status.snapshot("a").decision.tier, "high")
  for (const sessionID of ["a", "b"])
    for (const id of ["call1", "call2"]) status.fail({ sessionID, id, tool: "patch", error: "timeout" })
  status.resolve("a", "call1", 2)
  assert.equal(status.snapshot("a").issues.filter((i) => !i.resolvedAt).length, 1)
  assert.equal(status.snapshot("b").issues.filter((i) => !i.resolvedAt).length, 2)
})
