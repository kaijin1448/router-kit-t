import { createHash } from "node:crypto"

// 仅关联同会话同轮、同文件、同修改意图的明确成功。上下文可以变化，新增/删除行不能变。
// 进程内只保留指纹，不把补丁文本送到 GUI。
function intent(event) {
  if (!["patch", "apply_patch"].includes(event.tool)) return ""
  const lines = String(event.input?.patchText ?? "").split(/\r?\n/)
  if (
    lines.filter((line) => line.startsWith("*** Update File: ")).length !== 1 ||
    lines.some((l) => /^\*\*\* (Add File|Delete File|Move to):/.test(l))
  )
    return ""
  const ops = lines.filter((line) => /^[+-]/.test(line))
  if (!ops.length) return ""
  const target = lines.find((l) => l.startsWith("*** Update File: "))
  return createHash("sha256")
    .update(JSON.stringify([event.originSession ?? event.sessionID, target, ops]))
    .digest("hex")
}

// 只保留该服务实例内最近的会话摘要。事件只广播失效信号，正文按会话拉取。
export function classifyFailure(tool, error, evidence = {}) {
  const text = String(error?.message ?? error ?? "")
  const result = (kind, effect, title, action) => ({ kind, effect, title, action })
  const patch = tool === "patch" || tool === "apply_patch"
  const verification = patch && /^patch verification failed:/i.test(text)
  if (evidence.written)
    return result("contract", "written", "文件已写入，回执异常", "先读回核对修改，不要重复写入")
  if (evidence.conflict)
    return result("conflict", "none", "文件在派发后发生变化", "对照最新差异，保留其他任务的修改")
  if (evidence.gate) return result("gate", "none", "操作未获准", "按门拒提示处理后再继续")
  if (patch && /Completed before failure:|Wrote .+ but failed to remove/i.test(text) && !verification)
    return result("partial", "partial", "补丁部分完成", "逐文件核对，只继续未完成的修改")
  if (
    (verification &&
      /: Failed to find (expected lines|context|an expected blank line|\d+ consecutive blank lines)/i.test(
        text,
      )) ||
    (tool === "edit" &&
      (/未命中|多处|oldString not found|multiple matches/i.test(text) ||
        /^oldString 命中 (?:[2-9]|[1-9]\d+) 处(?:，|$)/.test(text)))
  )
    return result("context", "none", "修改未匹配当前内容", "重新读取相关段落，使用完整且唯一的上下文")
  if (
    patch &&
    /^(patch rejected: empty patch|patchText is required|hunk 不能为空|patch verification failed: (Invalid|Expected|Unexpected|Missing))/i.test(
      text,
    )
  )
    return result("format", "none", "补丁格式有误", "检查区块标记、行前缀和有效修改")
  if (
    verification ||
    /\b(ENOENT|EACCES|EPERM|EBUSY|ENOSPC)\b|^Failed to (write|read|rename|sync|delete)/i.test(text)
  )
    return result(
      "io",
      verification ? "none" : "unknown",
      "文件访问失败",
      verification ? "检查路径、权限和文件状态" : "核对目标文件、可用空间和已完成项",
    )
  if (/not an Object|"output" in |result schema/i.test(text))
    return result("contract", "unknown", "工具回执格式异常", "核对实际产出，再决定是否重试")
  if (/^Permission denied|^User rejected|^未派活|^未修改文件|^未执行命令/.test(text))
    return result("permission", "unknown", "权限或规则限制", "查看拒绝原因，核对允许的操作范围")
  if (/timeout|timed out|ECONN|\b(401|403|429|50[0234])\b|model_not_found/i.test(text))
    return result("service", "unknown", "连接或模型服务异常", "检查服务与模型配置，先确认请求是否已执行")
  if (/cancel|abort|中断|取消/i.test(text))
    return result("interrupt", "unknown", "操作中断", "核对任务是否停止及已有产出")
  if (tool === "shell") return result("execution", "unknown", "命令执行异常", "查看退出码和关键输出，核对已有改动")
  return result("unknown", "unknown", "工具结果待核对", "查看原始错误与实际结果，避免重复操作")
}

export function createSessionStatus(emit) {
  const sessions = new Map()
  const writes = new Map()
  const intents = new WeakMap()
  const row = (id) => {
    if (!sessions.has(id)) {
      if (sessions.size >= 128) sessions.delete(sessions.keys().next().value)
      sessions.set(id, { turn: 0, issues: [], notices: [] })
    }
    return sessions.get(id)
  }
  const changed = (id) => {
    try {
      Promise.resolve(emit({ sessionID: id })).catch(() => {})
    } catch {
      /* 通知失败不影响执行 */
    }
  }
  return {
    changed,
    wrote(id, callID, tool, path) {
      if (writes.size >= 256) writes.delete(writes.keys().next().value)
      writes.set(`${id}:${callID}`, { tool, path })
    },
    takeWrite(id, callID) {
      const key = `${id}:${callID}`
      const value = writes.get(key)
      writes.delete(key)
      return value
    },
    begin(id, turn) {
      if (!id || row(id).turn >= turn) return
      row(id).turn = turn
      delete row(id).decision
      changed(id)
    },
    decide(id, decision) {
      if (!id || decision.source === "stale" || decision.turn < row(id).turn) return false
      Object.assign(row(id), { decision, turn: decision.turn })
      changed(id)
      return true
    },
    snapshot(id) {
      return structuredClone(sessions.get(id) ?? { turn: 0, issues: [], notices: [] })
    },
    notice(id, text) {
      if (!id || !text) return
      const list = row(id).notices
      if (list[0]?.text === text) return
      list.unshift({ at: Date.now(), text: String(text).slice(0, 480) })
      list.splice(12)
      changed(id)
    },
    fail(event, evidence = {}) {
      const { sessionID: id, tool, error } = event
      if (!id || !tool) return
      const current = row(id)
      const callID = String(event.id ?? "")
      const detail = String(error?.message ?? error ?? "").slice(0, 700)
      const type = classifyFailure(tool, error, evidence)
      const target = String(
        event.input?.path ??
          event.input?.filePath ??
          event.input?.patchText?.match?.(/^\*\*\* Update File: (.+)$/m)?.[1] ??
          "",
      ).slice(0, 250)
      const prior = current.issues.find((i) => i.callID === callID && i.turn === current.turn && callID)
      if (prior) return
      const issue = { ...type, tool, target, callID, turn: current.turn, at: Date.now(), detail }
      if (type.effect === "none" && callID && ["context", "format"].includes(type.kind))
        intents.set(issue, evidence.intent || intent(event))
      current.issues.unshift(issue)
      current.issues.splice(20)
      changed(id)
    },
    recover(event) {
      if (
        !event.id ||
        event.status !== "completed" ||
        !event.result ||
        event.result.metadata?.ok === false ||
        !sessions.has(event.sessionID)
      )
        return
      const state = row(event.sessionID)
      if (!state.issues.length) return
      const key = intent(event)
      if (!key) return
      const matches = state.issues.filter(
        (issue) =>
          !issue.resolvedAt &&
          issue.turn === state.turn &&
          issue.callID !== event.id &&
          intents.get(issue) === key,
      )
      if (matches.length !== 1) return
      matches[0].resolvedAt = Date.now()
      matches[0].recoveredBy = String(event.id)
      changed(event.sessionID)
    },
    resolve(id, callID, turn) {
      const issue = row(id).issues.find((i) => i.callID === callID && i.turn === turn)
      if (!issue) throw Error("问题记录已过期，请刷新")
      issue.resolvedAt = Date.now()
      changed(id)
    },
  }
}
