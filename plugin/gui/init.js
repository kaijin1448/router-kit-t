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
  const rpc = async (method, input = {}, directory) => {
    const result = await server.RpcAsync("router-kit-t", method, input, directory ? { directory } : {})
    if (!result.ok) throw Error(result.error || result.text || `RPC ${method} 失败`)
    const body = result.json
    return body && typeof body === "object" && Object.prototype.hasOwnProperty.call(body, "output") ? body.output : body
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
  const edit = async (title, value) => dialog.PromptAsync({ title, initial: String(value ?? "") })
  const numeric = (view, label, key) => button(view, `${label}：${state.settings[key] ?? "自动"}`, async () => {
    const value = await edit(label, state.settings[key] ?? "")
    if (value === null) return
    const n = Number(value)
    if (!value.trim() && key === "maxParallel") return save({ [key]: null })
    if (!value.trim() || !Number.isFinite(n) || n < 0) return fail(Error("请输入非负数字"))
    await save({ [key]: n })
  })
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
          const value = await edit("判官模型 ID（留空跟随主对话）", s.model)
          if (value != null) await save({ model: value })
        })),
          row("judge-test", "判官连接测试", state.test || "尚未测试。显式点击会发送一次真实请求，可能产生费用。", small("测试连接", async () => {
          try { const r = await rpc("testJudge", { model: "" }); state.test = r.ok ? `成功：${r.model} · ${r.ms} ms` : `失败：${r.reason}`; fire() } catch (e) { fail(e) }
        })),
        ]))
        const roles = []
        const roleNames = { router: "主对话", "rt-advisor": "顾问", "rt-scout": "侦察", "rt-builder": "执行", "rt-verifier": "验收" }
        for (const id of new Set([...Object.keys(roleNames), ...Object.keys(state.map.roles || {})])) {
          const role = state.map.roles?.[id] || {}
          const controls = [small(role.primary || "跟随主对话", async () => {
            const value = await edit(`${id} 主模型`, role.primary)
            if (value != null) await saveMap({ roles: { [id]: { primary: value } } })
          }), small(`回退：${state.map.modes?.[id] || "common"}`, async () => {
            const mode = await dialog.SelectAsync({ title: `${id} 回退方式`, value: state.map.modes?.[id] || "common", options: [{ value: "common", label: "共用兜底" }, { value: "off", label: "跟随会话" }, { value: "custom", label: "自定义回退链" }] })
            if (mode === null) return
            let tail = mode === "off" ? ["inherit"] : []
            if (mode === "custom") {
              const value = await edit("回退模型 ID，以逗号分隔", (state.map.chains?.[id] || []).slice(1).join(", "))
              if (value === null) return
              tail = value.split(/[,，]/).map((v) => v.trim()).filter(Boolean)
              if (tail.some((v) => v !== "inherit" && !/^[^/\s]+\/\S+$/.test(v))) return fail(Error("回退链格式不正确"))
            }
            await saveMap({ roles: { [id]: { tail } } })
          })]
          if (id !== "router") controls.push(small(`档位：${state.map.workerVariants?.[id] || "自动"}`, async () => {
            const value = await edit(`${id} 固定档位（留空自动）`, state.map.workerVariants?.[id])
            if (value !== null) await saveMap({ workerVariants: { [id]: value } })
          }))
          roles.push(row(`role-${id}`, `${roleNames[id] || id} · ${id}`, `配置链：${state.map.chains?.[id]?.map((x) => x === "inherit" ? "跟随会话（停止回退）" : x).join(" → ") || "跟随会话"}\n运行时：${state.map.bindings?.[id] || "跟随会话"}`, ui.row({ gap: 6 }, controls)))
        }
        roles.push(row("fallback", "共用兜底", state.map.commonFallback || "未设置", small(state.map.commonFallback || "设置", async () => {
          const value = await edit("共用兜底模型", state.map.commonFallback)
          if (value !== null) await saveMap({ commonFallback: value })
        })))
        roles.push(row("parallel", "并行 worker 数", "同时运行的 worker 上限。", select("maxParallel", [["default", "默认"], [0, "不限"], ...[1, 2, 4, 6, 8].map((n) => [n, String(n)])], (v) => v === "default" ? null : Number(v))))
        roles.push(row("budget", "单任务时间预算", "单片声明上限；到期回收不代表任务已经停止。", select("upstreamMinutes", [0, 5, 10, 20, 40, 60, 120, 240].map((n) => [n, n ? `${n} 分钟` : "不限"]), Number)))
        nodes.push(section("任务编排", roles))
        nodes.push(section("高级与诊断", [
          row("gate", "派活规则", "执行规则或仅观察。", select("gateMode", [["enforce", "执行"], ["observe", "观察"]])),
          row("timeout", "判官请求超时", "超时沿用上一档，首次为 medium。", select("timeoutMs", [5000, 10000, 15000, 30000, 60000].map((n) => [n, `${n} 毫秒`]), Number)),
          row("tokens", "判官最大输出 Token", "限制判官响应长度。", select("maxTokens", [256, 512, 1024, 2048].map((n) => [n, String(n)]), Number)),
          row("aggressive", "激进上下文策略", `当前：${s.aggressive ? "开启" : "关闭"}`, ui.switch({ checked: !!s.aggressive, onChange: view.Handler((e) => save({ aggressive: e.checked })) })),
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
      const decision = current?.decision, active = (current?.tasks || []).filter((t) => ["执行中", "派发中", "超预算，未确认停止"].includes(t.state)).length
      const label = decision ? (props.compact ? decision.tier : `${SOURCE_LABEL[decision.source] || decision.source || "判定"} · ${decision.tier}`) : "Router"
      return ui.button({ text: `${label}${!props.compact && active ? ` · ${active} 在途` : ""}`, variant: "ghost", size: "small", onPress: view.Handler(() => { if (`${props.directory || ""}\n${props.sessionId || ""}` === sessionKey) void refreshSession(props.sessionId, props.directory); else selectSession(props.sessionId, props.directory); dialog.Open("session", { sessionId: props.sessionId, directory: props.directory }) }) })
    })
  } })
  ctx.AddDialog({ id: "session", title: "Router · 当前会话", size: "normal", render: (view, props) => {
    const { sessionId, directory } = props.data || {}
    return view.Memo("router-session", `${sessionId}:${changed.Version()}`, () => {
      const decision = session?.decision
      const nodes = [text(decision ? `本轮：${SOURCE_LABEL[decision.source] || decision.source} · ${decision.tier}${Number.isFinite(decision.ms) ? ` · ${(decision.ms / 1000).toFixed(1)} 秒` : ""}` : "本轮尚未返回判定")]
      const active = (session?.tasks || []).filter((t) => ACTIVE.has(t.state)).slice(0, 5)
      for (const task of active) {
        const children = [text(`${task.label || task.agent} · ${task.state}`)]
        if (task.childID) children.push(ui.button({ text: "停止", size: "small", variant: "ghost", onPress: view.Handler(async () => {
          if (!await dialog.ConfirmAsync({ title: "停止任务？", body: task.label || task.agent, destructive: true })) return
          try { await rpc("stopWorker", { sessionID: sessionId, childID: task.childID }, directory); await refreshSession(sessionId, directory) } catch (e) { fail(e) }
        }) }))
        nodes.push(ui.row({ gap: 8, w: "full" }, children))
      }
      for (const issue of (session?.issues || []).slice(0, 2)) nodes.push(text(issue.title || "提醒"))
      nodes.push(ui.text(`账本：${session?.ledger || "暂无"}`, { size: 12, color: "text-weak", truncate: true }))
      nodes.push(ui.row({ gap: 8, justify: "end", w: "full" }, [ui.button({ text: "刷新", size: "small", onPress: view.Handler(() => refreshSession(sessionId, directory)) }), ui.button({ text: "打开设置", size: "small", onPress: view.Handler(() => { dialog.Close(); layout.OpenSettings("router-kit-t") }) })]))
      if (state.error) nodes.push(text(`错误：${state.error}`))
      return ui.col({ gap: 10, pad: 16 }, nodes)
    })
  } })
  void load()
})
