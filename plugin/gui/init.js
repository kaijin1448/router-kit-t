const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")

module.exports = plugin.defineWindow((ctx) => {
  const server = ctx.GetService("Server")
  const dialog = ctx.GetService("Dialog")
  const toast = ctx.GetService("Toast")
  const layout = ctx.GetService("Layout")
  const SOURCE_LABEL = { pinned: "手动选档", "inherit-pinned": "继承手选", inherit: "沿用上轮", judge: "自动选档", fallback: "判官回退", probe: "测试档位", none: "未调整档位", "worker-variant": "Worker 固定档位", "worker-variant-unavailable": "Worker 固定档位不可用" }
  const ACTIVE = new Set(["执行中", "派发中", "超预算，未确认停止", "空回复"])
  const changed = ctx.CreateSignal()
  const state = { settings: null, map: {}, diagnostics: {}, models: [], modelWarnings: [], agent: {}, error: "", test: "" }
  let loading = false, sessionKey = "", session = null, request = 0, timer
  const fire = () => changed.Fire()
  // 宿主启动期插件 RPC 尚未注册时返回该错误，重试 120 次 × 500ms（约 60s 窗口）后放弃。
  const RPC_UNAVAILABLE = /^RPC is unavailable\b/i
  const rpcUnavailable = (value) => {
    const message = typeof value === "string" ? value : String(value?.message ?? value ?? "")
    return RPC_UNAVAILABLE.test(message) || message.includes("rpc.unavailable")
  }
  const rpc = async (method, input = {}, directory) => {
    for (let attempt = 0; ; attempt++) {
      let result
      try {
        result = await server.RpcAsync("router-kit-t", method, input, directory ? { directory } : {})
      } catch (e) {
        if (attempt < 120 && rpcUnavailable(e)) {
          await new Promise((resolve) => setTimeout(resolve, 500))
          continue
        }
        throw e
      }
      if (!result.ok) {
        const error = result.error || result.text || `RPC ${method} 失败`
        if (attempt < 120 && (rpcUnavailable(result.error) || rpcUnavailable(result.text))) {
          await new Promise((resolve) => setTimeout(resolve, 500))
          continue
        }
        throw Error(error)
      }
      const body = result.json
      return body && typeof body === "object" && Object.prototype.hasOwnProperty.call(body, "output") ? body.output : body
    }
  }
  const fail = (e) => { state.error = String(e?.message || e); toast.Error("Router 操作失败", state.error); fire() }
  const load = async () => {
    if (loading) return
    loading = true
    try {
      const [settings, map, diagnostics, models, agent] = await Promise.all([
        rpc("getSettings"), rpc("getModelMap"), rpc("getDiagnostics", { limit: 10 }), rpc("listModels"), rpc("getDefaultAgent"),
      ])
      Object.assign(state, { settings: settings.settings, map, diagnostics, models: models.models || [], modelWarnings: models.warnings || [], agent, error: "" })
    } catch (e) { fail(e) } finally { loading = false; fire() }
  }
  const save = async (patch) => {
    try { state.settings = (await rpc("updateSettings", { patch })).settings; state.error = ""; fire() } catch (e) { fail(e) }
  }
  const saveMap = async (patch) => {
    try { state.map = await rpc("updateModelMap", patch); state.error = ""; fire() } catch (e) { fail(e) }
  }
  const button = (view, text, fn) => ui.button({ text, onPress: view.Handler(fn) })
  const text = (value) => ui.text(String(value ?? ""), { wrap: true })
  const runtimeModels = () => state.models.filter((m) => m.source === "runtime")
  const modelLabel = (m) => `${m.name || m.id} · ${m.providerName || m.providerID || m.id}`
  const pickModel = async (title, current, noneLabel) => {
    const runtime = runtimeModels()
    const options = [{ value: "__none__", label: noneLabel }, ...runtime.map((m) => ({
      value: m.id,
      label: modelLabel(m),
    }))]
    if (current && !runtime.some((m) => m.id === current)) {
      options.splice(1, 0, { value: current, label: `${current}（未确认）` })
    }
    const chosen = await dialog.SelectAsync({ title, value: current || "__none__", placeholder: "搜索模型", options })
    return chosen == null ? undefined : chosen === "__none__" ? "" : chosen
  }
  const roleNames = { router: "主对话", "rt-advisor": "顾问", "rt-scout": "侦察", "rt-builder": "执行", "rt-verifier": "验收" }
  const splitRef = (ref) => {
    if (typeof ref !== "string") return
    const slash = ref.indexOf("/")
    if (slash < 1) return
    const providerID = ref.slice(0, slash).trim(), modelID = ref.slice(slash + 1).trim()
    if (providerID && modelID) return { providerID, modelID }
  }
  const providerGroups = () => {
    const groups = new Map()
    for (const id of ["rt-advisor", "rt-scout", "rt-builder", "rt-verifier"]) {
      const primary = state.map.roles?.[id]?.primary
      const ref = splitRef(primary)
      if (!ref) continue
      const { modelID, providerID } = ref
      if (!groups.has(modelID)) groups.set(modelID, { modelID, members: [], candidates: [] })
      groups.get(modelID).members.push({ id, primary, providerID, variant: state.map.workerVariants?.[id] || "" })
    }
    for (const model of runtimeModels()) {
      const ref = splitRef(model.id)
      const group = groups.get(ref?.modelID)
      if (!group || group.members.length < 2) continue
      const { providerID, modelID } = ref
      if (group.candidates.some(c => c.providerID === providerID)) continue
      group.candidates.push({ providerID, name: model.providerName || providerID, value: `${providerID}/${modelID}`, variants: model.variants || [] })
    }
    return [...groups.values()].filter(group => group.members.length >= 2)
  }
  let switchingProvider = false
  const pickProvider = async (group) => {
    if (switchingProvider) return
    const { modelID, members, candidates } = group
    if (!candidates.length) return toast.Error("统一供应商", "暂无可用供应商，请刷新模型")
    const snapshot = JSON.stringify(group)
    const stale = () => {
      const latest = providerGroups().find(g => g.modelID === modelID)
      if (JSON.stringify(latest) === snapshot) return false
      toast.Error("统一供应商", "模型或供应商已变化，请刷新后重试")
      return true
    }
    const changes = target => members.filter(m => m.providerID !== target.providerID)
    switchingProvider = true
    try {
      const chosen = await dialog.SelectAsync({
        title: `${modelID} · 统一 ${members.length} 个 worker 的供应商`,
        value: candidates.find(c => !changes(c).length)?.value || "",
        options: candidates.map(c => ({ value: c.value, label: `${c.name}（${c.providerID}）· 更改 ${changes(c).length} 个 worker` })),
      })
      const target = candidates.find(c => c.value === chosen)
      if (!target || stale()) return
      const changedMembers = changes(target)
      if (!changedMembers.length) return
      const missing = changedMembers.filter(m => m.variant && !target.variants.includes(m.variant))
      if (missing.length) {
        const names = missing.map(m => `${roleNames[m.id]} ${m.variant}`).join("、")
        const confirmed = await dialog.ConfirmAsync({ title: "确认切换供应商", body: `以下固定档位在目标清单中未列出：${names}。保留设置，运行时可能不生效。继续切换？` })
        if (!confirmed || stale()) return
      }
      const roles = {}
      for (const { id } of changedMembers) roles[id] = { primary: chosen }
      await saveMap({ roles })
    } catch (e) { fail(e) } finally { switchingProvider = false }
  }
  const taskState = (t) => {
    if (t.completeState === "empty-reply" || t.state === "空回复") return "空回复"
    if (t.completeState === "failed" || t.completeState === "failed(invalid-receipt)") return "失败"
    switch (t.dispatchState) {
      case "requested": return "派发中"
      case "running": return "执行中"
      case "receipt_received": return "待验收"
      case "failed": return "失败"
      case "cancel_requested": return "取消中"
      case "cancel_confirmed": return "已取消"
      case "unknown": return "未知"
    }
    switch (t.taskState) {
      case "pending": return "派发中"
      case "running": return "执行中"
      case "blocked": return "受阻"
      case "failed": return "失败"
      case "cancelled": return "已取消"
      case "succeeded": return "账本已完成"
      case "superseded": return "已取代"
    }
    return t.state || "待确认"
  }
  const legacyInFlight = (t) => ["执行中", "派发中", "超预算，未确认停止"].includes(t.state)
  const hasMachineState = (t) => t.dispatchState !== undefined || t.taskState !== undefined || t.completeState !== undefined
  const released = (t) => t.state === "已释放，待核对"
  // 与后端 inflightCount 同口径：只有已释放项（旧标签）不算在途；带 completeState 但未释放
  // （如 ROUTER_KIT_T_IDLE_RELEASE=0）仍按 Dispatch 观测计入在途。
  const settled = (t) => released(t)
  // Dispatch 观测决定在途计数；回执和取消请求都不是已确认停止。
  const inFlight = (t) => !settled(t) && (t.dispatchState !== undefined
    ? ["requested", "running", "receipt_received", "cancel_requested", "unknown"].includes(t.dispatchState)
    : hasMachineState(t) ? t.taskState === "running" : legacyInFlight(t))
  const stoppable = (t) => !!t.childID && !released(t) && taskState(t) !== "空回复" &&
    (t.canStop === true || (t.canStop === undefined && !hasMachineState(t) && legacyInFlight(t)))
  const taskRank = (t) => ["失败", "受阻", "空回复", "未知"].includes(taskState(t)) ? 0
    : settled(t) ? 2 : inFlight(t) ? 0 : 1
  const visibleTasks = (tasks = []) => tasks.filter((t) => !["待确认", "账本已完成"].includes(taskState(t)))
    .sort((a, b) => taskRank(a) - taskRank(b)).slice(0, 5)
  const variantModel = (id) => {
    const ref = state.map.bindingRefs?.[id]
    if (!ref?.providerID || !ref?.id) return undefined
    return runtimeModels().find((m) => m.providerID === ref.providerID && m.id === `${ref.providerID}/${ref.id}`)
  }
  const pickVariant = async (id) => {
    const current = state.map.workerVariants?.[id] || ""
    const names = variantModel(id)?.variants || []
    if (!names.length) {
      toast.Error("推理档位不可用", "当前模型清单没有返回可用档位，请先刷新模型清单。")
      return
    }
    const options = [{ value: "auto", label: "自动（清除固定档位）" }, ...names.map((name) => ({ value: `variant:${name}`, label: name }))]
    if (current && !names.includes(current)) options.push({ value: `variant:${current}`, label: `${current}（未确认）` })
    const chosen = await dialog.SelectAsync({ title: `${id} · 推理档位`, value: current ? `variant:${current}` : "auto", options })
    if (chosen == null) return
    if (chosen === "auto") return saveMap({ workerVariants: { [id]: "" } })
    if (typeof chosen === "string" && chosen.startsWith("variant:")) return saveMap({ workerVariants: { [id]: chosen.slice(8) } })
  }
  const refreshSession = async (id, directory) => {
    if (!id) return
    const key = `${directory || ""}\n${id}`, seq = ++request
    try {
      const result = await rpc("getSessionStatus", { sessionID: id }, directory)
      if (key !== sessionKey || seq !== request) return
      session = result; fire()
    } catch (e) { if (key === sessionKey && seq === request) fail(e) }
  }
  const selectSession = (id, directory) => {
    const key = `${directory || ""}\n${id || ""}`
    if (key === sessionKey) return
    sessionKey = key; session = null; request++
    if (id) void refreshSession(id, directory)
  }
  for (const prefix of ["session.", "message."]) {
    server.OnEvent(prefix).Connect(() => {
      if (timer) return
      timer = setTimeout(() => {
        timer = null
        const [directory, id] = sessionKey.split("\n")
        if (id) void refreshSession(id, directory)
      }, 150)
    })
  }
  ctx.AddSettingsPage({
    id: "router-kit-t", title: "Router", description: "判官与角色模型设置",
    entries: [{ id: "overview", title: "运行概况", keywords: "模型 判官 worker" }],
    render: (view) => {
      return view.Memo("router-settings", String(changed.Version()), () => {
        const s = state.settings, d = state.diagnostics, nodes = []
        if (state.error) nodes.push(text(`错误：${state.error}`))
        if (!s) return ui.col({ gap: 16, pad: 24 }, [...nodes, button(view, "刷新状态", load)])
        const small = (label, fn) => ui.button({ text: String(label), size: "small", onPress: view.Handler(fn) })
        const row = (id, title, description, control) => ui.settingsRow({ id: `rtk-${id}`, title, description: String(description ?? "") }, control)
        const section = (title, rows) => ui.settingsList({ title }, rows)
        const select = (key, choices, parse = (v) => v) => {
          const current = s[key] == null ? "default" : String(s[key])
          const options = choices.map(([value, label]) => ({ value: String(value), label }))
          if (!options.some((option) => option.value === current)) options.push({ value: current, label: current })
          return ui.select({ value: current, options, onChange: view.Handler((e) => save({ [key]: parse(e.value) })) })
        }
        nodes.push(section("运行概况", [
          row("overview", `Router ${d.version || ""}`, `门模式 ${s.gateMode || "未知"} · 并行上限 ${s.maxParallel ?? "默认"} · 当前服务器设置`, small("刷新状态", load)),
          row("default-agent", "新会话默认 Agent", `${state.agent.configPath || "配置尚未读到"} · 当前 ${state.agent.value || "默认"}`, small(state.agent.value || "默认", async () => {
            try {
              const agent = await rpc("getDefaultAgent")
              const value = await dialog.SelectAsync({ title: "新会话默认 Agent", value: agent.value, options: (agent.available || []).map((name) => ({ value: name, label: name })) })
              if (value == null) return
              if (!await dialog.ConfirmAsync({ title: `新会话默认使用 ${value}？`, body: `将修改 ${agent.configPath}` })) return
              state.agent = { ...agent, ...await rpc("updateDefaultAgent", { value }) }; fire()
            } catch (e) { fail(e) }
          })),
        ]))
        const runtime = state.models.filter((m) => m.source === "runtime").length
        nodes.push(section("推理档位", [
          row("models", "模型清单", `运行时 ${runtime} · 仅声明 ${state.models.length - runtime} · ${state.modelWarnings.join("、") || "无警告"}`, small("刷新模型", async () => {
            try { const result = await rpc("listModels"); state.models = result.models || []; state.modelWarnings = result.warnings || []; fire() } catch (e) { fail(e) }
          })),
          row("judge-model", "判官模型", `Default 时自动判断。手动选档会跳过判官。当前：${s.model || "跟随主对话"}`, small(s.model || "跟随主对话", async () => {
          const value = await pickModel("判官模型", s.model, "跟随主对话")
          if (value !== undefined) await save({ model: value })
        })),
          row("judge-test", "判官连接测试", state.test || "尚未测试。显式点击会发送一次真实请求，可能产生费用。", small("测试连接", async () => {
          try { const r = await rpc("testJudge", { model: "" }); state.test = r.ok ? `成功：${r.model} · ${r.ms} ms` : `失败：${r.reason}`; fire() } catch (e) { fail(e) }
        })),
        ]))
        const roles = []
        for (const id of new Set([...Object.keys(roleNames), ...Object.keys(state.map.roles || {})])) {
          const savedPrimary = state.map.roles?.[id]?.primary || ""
          const primary = savedPrimary.toLowerCase() === "inherit" ? "" : savedPrimary
          const controls = [small(primary || "跟随主对话", async () => {
            const value = await pickModel(`${roleNames[id] || id} · 主模型`, primary, "跟随主对话")
            if (value !== undefined) await saveMap({ roles: { [id]: { primary: value } } })
          })]
          if (id !== "router") controls.push(small(`档位：${state.map.workerVariants?.[id] || "自动"}`, async () => {
            await pickVariant(id)
          }))
          roles.push(row(`role-${id}`, `${roleNames[id] || id} · ${id}`, `主模型：${primary || "跟随主对话"}\n运行时：${state.map.bindings?.[id] || "待确认绑定"}`, ui.row({ gap: 6 }, controls)))
        }
        for (const group of providerGroups()) {
          const { modelID, members, candidates } = group
          const counts = new Map()
          for (const { providerID } of members) counts.set(providerID, (counts.get(providerID) || 0) + 1)
          const name = id => candidates.find(c => c.providerID === id)?.name || id
          const description = counts.size === 1
            ? `${members.map(m => roleNames[m.id]).join("、")} · 当前供应商 ${name(members[0].providerID)}`
            : `供应商混用：${[...counts].map(([id, n]) => `${name(id)} × ${n}`).join("、")}`
          const only = candidates.length === 1 && members.every(m => m.providerID === candidates[0].providerID)
          roles.push(row(`provider-${encodeURIComponent(modelID)}`, `统一供应商 · ${modelID}`, description,
            only ? text("仅此一家") : small("切换供应商", () => pickProvider(group))))
        }
        roles.push(row("parallel", "并行 worker 数", "同时运行的 worker 上限。", select("maxParallel", [["default", "默认"], [0, "不限"], ...[1, 2, 4, 6, 8].map((n) => [n, String(n)])], (v) => v === "default" ? null : Number(v))))
        roles.push(row("budget", "单任务时间预算", "单片声明上限；到期回收不代表任务已经停止。", select("upstreamMinutes", [0, 5, 10, 20, 40, 60, 120, 240].map((n) => [n, n ? `${n} 分钟` : "不限"]), Number)))
        nodes.push(section("任务编排", roles))
        nodes.push(section("高级与诊断", [
          row("gate", "派活规则", "执行规则或仅观察。", select("gateMode", [["enforce", "执行"], ["observe", "观察"]])),
          row("timeout", "判官请求超时", "超时沿用上一档，首次为 medium。", select("timeoutMs", [5000, 10000, 15000, 30000, 60000].map((n) => [n, `${n} 毫秒`]), Number)),
          row("tokens", "判官最大输出 Token", "限制判官响应长度。", select("maxTokens", [256, 512, 1024, 2048].map((n) => [n, String(n)]), Number)),
          row("overrides", "环境设置覆盖", (d.overrides || []).join("、") || "无覆盖"),
          row("decision", "服务器最近一次判定", d.lastDecision ? `${SOURCE_LABEL[d.lastDecision.source] || d.lastDecision.source || "判定"} · ${d.lastDecision.tier}${d.lastDecision.at ? ` · ${new Date(d.lastDecision.at).toLocaleTimeString()}` : ""}` : "尚无判定记录"),
          row("logs-path", "本机日志", `日志：${d.logPath || "未知"} · 判官日志：${d.judgeLogPath || "未知"}。判官日志可能含请求原文。`),
        ]))
        if (d.logs?.length) nodes.push(section("最近日志", d.logs.map((entry, index) => row(`log-${index}`, `${entry.event || "日志"} · ${entry.level || ""}`, `${entry.time || ""} ${entry.message || ""}`))))
        return ui.col({ w: "full", gap: 16, pad: 24 }, nodes)
      })
    },
  })
  ctx.AddSlot({ id: "session-header", at: "session.header", order: 10, render: (view, props) => {
    if (props.active !== false && `${props.directory || ""}\n${props.sessionId || ""}` !== sessionKey) task.defer(() => selectSession(props.sessionId, props.directory))
    return view.Memo("router-header", `${props.directory}:${props.sessionId}:${props.compact}:${changed.Version()}`, () => {
      const current = `${props.directory || ""}\n${props.sessionId || ""}` === sessionKey ? session : null
      const decision = current?.decision, active = (current?.tasks || []).filter(inFlight).length
      const label = decision ? (props.compact ? decision.tier : `${SOURCE_LABEL[decision.source] || decision.source || "判定"} · ${decision.tier}`) : "Router"
      return ui.button({ text: `${label}${!props.compact && active ? ` · ${active} 在途` : ""}`, variant: "ghost", size: "small", onPress: view.Handler(() => { if (`${props.directory || ""}\n${props.sessionId || ""}` === sessionKey) void refreshSession(props.sessionId, props.directory); else selectSession(props.sessionId, props.directory); dialog.Open("session", { sessionId: props.sessionId, directory: props.directory }) }) })
    })
  } })
  ctx.AddDialog({ id: "session", title: "Router · 当前会话", size: "normal", render: (view, props) => {
    const { sessionId, directory } = props.data || {}
    return view.Memo("router-session", `${sessionId}:${changed.Version()}`, () => {
      const current = `${directory || ""}\n${sessionId || ""}` === sessionKey ? session : null
      const decision = current?.decision
      const nodes = [text(decision ? `本轮：${SOURCE_LABEL[decision.source] || decision.source} · ${decision.tier}${Number.isFinite(decision.ms) ? ` · ${(decision.ms / 1000).toFixed(1)} 秒` : ""}` : "本轮尚未返回判定")]
      for (const notice of current?.notices || []) {
        if (notice.text?.startsWith("主模型不可用：")) nodes.push(text(notice.text))
      }
      for (const task of visibleTasks(current?.tasks)) {
        const children = [text(`${task.label || task.agent} · ${taskState(task)}`)]
        if (stoppable(task)) children.push(ui.button({ text: "停止", size: "small", variant: "ghost", onPress: view.Handler(async () => {
          if (!await dialog.ConfirmAsync({ title: "停止任务？", body: task.label || task.agent, destructive: true })) return
          try { await rpc("stopWorker", { sessionID: sessionId, childID: task.childID }, directory); await refreshSession(sessionId, directory) } catch (e) { fail(e) }
        }) }))
        nodes.push(ui.row({ gap: 8, w: "full" }, children))
      }
      for (const issue of (current?.issues || []).slice(0, 2)) nodes.push(text(issue.title || "提醒"))
      nodes.push(ui.text(`账本：${current?.ledger?.split(/[\\/]/).pop() || "暂无"}`, { size: 12, color: "text-weak", truncate: true }))
      nodes.push(ui.row({ gap: 8, justify: "end", w: "full" }, [ui.button({ text: "刷新", size: "small", onPress: view.Handler(() => refreshSession(sessionId, directory)) }), ui.button({ text: "打开设置", size: "small", onPress: view.Handler(() => { dialog.Close(); layout.OpenSettings("router-kit-t") }) })]))
      if (state.error) nodes.push(text("Router 操作失败"))
      return ui.col({ gap: 10, pad: 16 }, nodes)
    })
  } })
  void load()
})
