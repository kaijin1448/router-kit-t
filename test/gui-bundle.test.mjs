import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import vm from "node:vm"

const read = (name) => readFileSync(new URL(`../${name}`, import.meta.url), "utf8")

const walk = (node) => !node || typeof node !== "object" ? [] : Array.isArray(node) ? node.flatMap(walk) : [node, ...walk(node.args || [])]
const taskRow = (label, state, fields = {}) => ({ label, agent: "rt-builder", childID: `child-${label}`, state, ageMs: 1250, progress: "/secret/进度路径", ...fields })

async function renderSession(tasks, snapshot = {}) {
  const registrations = {}, deferred = [], calls = []
  const nodes = new Proxy({}, { get: (_, type) => (...args) => ({ type, args }) })
  const answers = { getSessionStatus: { decision: { source: "judge", tier: "T2" }, notices: [], issues: [], tasks, ...snapshot } }
  const services = {
    Server: {
      RpcAsync: async (_, method, input, options) => {
        calls.push({ method, input: { ...input }, options: { ...options } })
        return { ok: true, json: { output: answers[method] || {} } }
      },
      OnEvent: () => ({ Connect() {} }),
    },
    Dialog: { Open() {}, ConfirmAsync: async () => true }, Toast: { Error() {} }, Layout: {},
  }
  const sandbox = { module: { exports: {} }, require: (name) => name === "@opencode/plugin" ? { defineWindow: (fn) => fn } : nodes, setTimeout, task: { defer: (fn) => deferred.push(fn) } }
  vm.runInNewContext(read("plugin/gui/init.js"), sandbox)
  sandbox.module.exports({ GetService: (name) => services[name], CreateSignal: () => ({ Fire() {}, Version: () => 1 }), AddSettingsPage() {}, AddSlot: (x) => registrations.slot = x, AddDialog: (x) => registrations.dialog = x })
  const view = { Memo: (_, __, fn) => fn(), Handler: (fn) => fn }
  const props = { sessionId: "parent", directory: "/project" }
  registrations.slot.render(view, props)
  while (deferred.length) deferred.shift()()
  await new Promise((resolve) => setImmediate(resolve))
  const header = (compact = false) => walk(registrations.slot.render(view, { ...props, compact })).find((n) => n.type === "button").args[0].text
  const dialog = walk(registrations.dialog.render(view, { data: props }))
  const rows = dialog.filter((n) => n.type === "row" && walk(n).some((child) => child.type === "text"))
  const rowText = (row) => walk(row).find((n) => n.type === "text").args[0]
  return { header, dialog, rows: rows.map(rowText), calls,
    stops: rows.flatMap((row) => walk(row).filter((n) => n.type === "button" && n.args[0].text === "停止").map((n) => ({ row: rowText(row), press: n.args[0].onPress }))),
  }
}

test("P2-window 弹层按机器状态显示标签，而非旧状态", async () => {
  const cases = [
    [{ dispatchState: "unknown", taskState: "running" }, "超预算，未确认停止", "未知"],
    [{ dispatchState: "requested" }, "待确认", "派发中"],
    [{ taskState: "pending" }, "待确认", "派发中"],
    [{ dispatchState: "running" }, "派发中", "执行中"],
    [{ taskState: "running" }, "待确认", "执行中"],
    [{ dispatchState: "receipt_received", taskState: "running" }, "执行中", "待验收"],
    [{ completeState: "empty-reply", dispatchState: "receipt_received" }, "执行中", "空回复"],
    [{ dispatchState: "failed" }, "账本已完成", "失败"],
    [{ taskState: "failed" }, "待确认", "失败"],
    [{ taskState: "blocked" }, "等待 #2", "受阻"],
    [{ dispatchState: "cancel_requested", taskState: "running" }, "执行中", "取消中"],
    [{ dispatchState: "cancel_confirmed" }, "执行中", "已取消"],
    [{ taskState: "cancelled" }, "派发中", "已取消"],
  ]
  const rendered = await Promise.all(cases.map(([fields, old]) => renderSession([taskRow("片一", old, { canStop: false, ...fields })])))
  assert.deepEqual(rendered.map(({ rows }) => rows), cases.map(([, , label]) => [`片一 · ${label}`]))
})

test("P2-window 头部汇总所有在途派发，不受弹层五项限制，并保留紧凑标题", async () => {
  const tasks = ["requested", "running", "receipt_received", "cancel_requested", "unknown", "failed", "cancel_confirmed"].map((dispatchState) => taskRow(dispatchState, "账本已完成", { dispatchState, canStop: false }))
  const { header, rows } = await renderSession([...tasks, taskRow("旧在途", "执行中")])
  assert.equal(header(), "自动选档 · T2 · 6 在途")
  assert.equal(header(true), "T2")
  assert.equal(rows.length, 5)
  const individual = await Promise.all(tasks.map(async (task) => (await renderSession([task])).header()))
  assert.deepEqual(individual, [...Array(5).fill("自动选档 · T2 · 1 在途"), "自动选档 · T2", "自动选档 · T2"])
})

test("P2-window 停止按钮只绑定当前可停止的子任务", async () => {
  const { rows, stops, calls } = await renderSession([
    taskRow("当前", "执行中", { dispatchState: "unknown", canStop: true }),
    taskRow("不准停止", "执行中", { dispatchState: "running", canStop: false }),
    taskRow("空回执", "执行中", { dispatchState: "receipt_received", completeState: "empty-reply", canStop: true }),
    taskRow("已释放", "已释放，待核对", { dispatchState: "running", canStop: true }),
    taskRow("无子会话", "派发中", { dispatchState: "requested", childID: "", canStop: true }),
  ])
  assert.equal(rows.length, 5, "所有反例都须实际渲染")
  assert.deepEqual(stops.map(({ row }) => row), ["当前 · 未知"])
  await stops[0].press()
  assert.deepEqual(calls.filter(({ method }) => method === "stopWorker"), [{ method: "stopWorker", input: { sessionID: "parent", childID: "child-当前" }, options: { directory: "/project" } }])
  const partial = await renderSession([taskRow("缺少停止资格", "执行中", { dispatchState: "running" })])
  assert.deepEqual(partial.rows, ["缺少停止资格 · 执行中"])
  assert.deepEqual(partial.stops, [])
})

test("P2-window 兼容旧快照标签、在途和停止资格", async () => {
  const states = ["执行中", "派发中", "超预算，未确认停止", "空回复", "已释放，待核对"]
  const expected = states.map((state, index) => `旧片${index} · ${state}`)
  const { header, rows, stops } = await renderSession(states.map((state, index) => taskRow(`旧片${index}`, state)))
  assert.equal(header(), "自动选档 · T2 · 3 在途")
  assert.deepEqual(rows, expected)
  assert.deepEqual(stops.map(({ row }) => row), expected.slice(0, 3))
})

test("P2-window 五项优先显示未确认停止与异常，诊断项排后", async () => {
  const { rows } = await renderSession([
    taskRow("已释放", "已释放，待核对", { dispatchState: "running", canStop: false }),
    taskRow("待确认", "待确认"), taskRow("账本完成", "账本已完成"),
    taskRow("异常一", "待确认", { dispatchState: "unknown", canStop: false }),
    taskRow("异常二", "账本已完成", { taskState: "failed", canStop: false }),
    taskRow("异常三", "等待 #2", { taskState: "blocked", canStop: false }),
    taskRow("旧超预算", "超预算，未确认停止"),
    taskRow("在途", "待确认", { dispatchState: "cancel_requested", canStop: false }),
  ])
  assert.deepEqual(rows, ["异常一 · 未知", "异常二 · 失败", "异常三 · 受阻", "旧超预算 · 超预算，未确认停止", "在途 · 取消中"])
})

test("P2-fix 四项在途加取消历史时仍显示已释放的失败证据", async () => {
  const running = Array.from({ length: 4 }, (_, i) => taskRow(`在途${i}`, "执行中", { dispatchState: "running" }))
  const cancelled = taskRow("取消历史", "已取消", { dispatchState: "cancel_confirmed", canStop: false })
  for (const evidence of [{ dispatchState: "failed", taskState: "failed" }, { taskState: "failed" }, { completeState: "failed" }]) {
    const { rows } = await renderSession([...running, cancelled,
      taskRow("释放后失败", "已释放，待核对", { ...evidence, canStop: false }),
    ])
    assert.equal(rows.length, 5)
    assert.ok(rows.includes("释放后失败 · 失败"), JSON.stringify({ evidence, rows }))
    assert.ok(!rows.some(row => row.includes("取消历史")))
  }
})

test("P2-fix2 五个账本待派项不挤掉在途或失败证据，也不隐藏待派列表", async () => {
  const pending = Array.from({ length: 5 }, (_, i) => taskRow(`待派${i}`, i ? `等待 #${i}` : "待确认", { taskState: "pending", childID: "", canStop: false }))
  const running = ["requested", "running", "cancel_requested", "unknown"].map((dispatchState, i) =>
    taskRow(`在途${i}`, "待确认", { dispatchState, canStop: i === 1 }))
  const failure = taskRow("释放后失败", "已释放，待核对", { completeState: "failed", canStop: false })
  const mixed = await renderSession([...pending, ...running, failure])
  assert.equal(mixed.header(), "自动选档 · T2 · 4 在途")
  assert.deepEqual(mixed.rows, ["在途0 · 派发中", "在途1 · 执行中", "在途2 · 取消中", "在途3 · 未知", "释放后失败 · 失败"])
  assert.deepEqual(mixed.stops.map(({ row }) => row), ["在途1 · 执行中"])
  const waiting = await renderSession(pending)
  assert.equal(waiting.header(), "自动选档 · T2")
  assert.deepEqual(waiting.rows, pending.map(row => `${row.label} · 派发中`))
  assert.deepEqual(waiting.stops, [])
})

test("P2-fix3 头部在途计数排除已释放项（真实 RPC 4 运行 + 1 已释放 ready）", async () => {
  const running = ["requested", "running", "cancel_requested", "unknown"].map((dispatchState, i) =>
    taskRow(`运行${i}`, "执行中", { dispatchState, taskState: "running", canStop: false }))
  for (const dispatchState of ["receipt_received", "running"]) {
    const releasedReady = taskRow("已释放 ready", "已释放，待核对", { dispatchState, taskState: "running", completeState: "ready", canStop: false })
    const { header, rows, stops } = await renderSession([...running, releasedReady])
    assert.equal(header(), "自动选档 · T2 · 4 在途", dispatchState)
    assert.equal(rows.length, 5)
    assert.ok(rows.includes("已释放 ready · 待验收") || rows.includes("已释放 ready · 执行中"), JSON.stringify(rows))
    assert.equal(stops.length, 0)
  }
  // 与后端 inflightCount 同口径：带回执但未释放（state 不是「已释放，待核对」）仍算在途 → 4 运行 + 1 = 5；
  // 同一项一旦释放（state=已释放，待核对）才不计在途 → 4。
  const evidenceOnly = await renderSession([...running, taskRow("回执项", "执行中", { dispatchState: "receipt_received", completeState: "ready", canStop: false })])
  assert.equal(evidenceOnly.header(), "自动选档 · T2 · 5 在途")
  const releasedEvidence = await renderSession([...running, taskRow("回执项", "已释放，待核对", { dispatchState: "receipt_received", completeState: "ready", canStop: false })])
  assert.equal(releasedEvidence.header(), "自动选档 · T2 · 4 在途")
  const legacy = await renderSession(["执行中", "派发中", "超预算，未确认停止", "已释放，待核对"].map((state, i) => taskRow(`旧${i}`, state)))
  assert.equal(legacy.header(), "自动选档 · T2 · 3 在途")
})

test("P2-fix4 未释放的回执项计入在途，只有已释放项按后端口径排除", async () => {
  // IDLE_RELEASE=0：收到完整回执 ready 但记录未释放，后端 inflightCount 仍为 1，头部也须显示 1 在途。
  for (const dispatchState of ["running", "receipt_received"]) {
    const unreleased = taskRow("未释放回执", "执行中", { dispatchState, taskState: "running", completeState: "ready", canStop: false })
    const { header } = await renderSession([unreleased])
    assert.equal(header(), "自动选档 · T2 · 1 在途", dispatchState)
  }
  const released = taskRow("已释放回执", "已释放，待核对", { dispatchState: "receipt_received", taskState: "running", completeState: "ready", canStop: false })
  const { header, rows } = await renderSession([released])
  assert.equal(header(), "自动选档 · T2")
  assert.deepEqual(rows, ["已释放回执 · 待验收"])
})

test("P2-window 两处渲染不泄露账本路径、隐藏通知、原因、详情或回执", async () => {
  const { header, dialog } = await renderSession([taskRow("当前", "执行中", { dispatchState: "receipt_received", canStop: false, completeState: "隐藏回执原文" })], {
    decision: { source: "judge", tier: "T2", why: "隐藏原因", path: "/secret/判官路径" },
    notices: [{ text: "隐藏通知" }], issues: [{ title: "可见提醒", detail: "隐藏详情" }], ledger: "/secret/账本.md",
  })
  const text = [header(), header(true), ...dialog.flatMap((n) => n.type === "text" ? [n.args[0]] : n.type === "button" ? [n.args[0].text] : [])].join("\n")
  for (const hidden of ["/secret/", "隐藏通知", "隐藏原因", "隐藏详情", "隐藏回执原文"]) assert.ok(!text.includes(hidden), `渲染泄露：${hidden}`)
  assert.match(text, /可见提醒/)
})

test("P2-window Solid 使用与已行为验证的入口相同的任务投影", () => {
  const projection = (file) => read(file).match(/const taskState = [\s\S]*?\.slice\(0, 5\)/)?.[0].split("\n").map((line) => line.trim()).join("\n")
  const desktop = projection("plugin/gui/init.js")
  assert.ok(desktop, "找不到 Desktop 任务投影")
  assert.equal(projection("plugin/gui/session.jsx"), desktop)
})

test("Psychoscript 清单、导出、注册和 RPC", async () => {
  const manifest = read("plugin/gui/plugin.toml")
  for (const line of ['id = "router-kit-t"', 'name = "Router"', 'version = "3.7.0"', 'contract = "1.21"', 'capabilities = ["server-write"]']) assert.ok(manifest.includes(line))
  assert.equal(JSON.parse(read("package.json")).exports["./gui-experimental"], "./plugin/gui/plugin.toml")
  assert.equal(JSON.parse(read("plugin/package.json")).exports["./gui-experimental"], "./gui/plugin.toml")
  const registrations = {}, calls = []
  const nodes = new Proxy({}, { get: (_, type) => (...args) => ({ type, args }) })
  const answers = { getSettings: { settings: { gateMode: "enforce", model: "example/judge" } }, getModelMap: { roles: { "rt-builder": { primary: "example/worker" } } }, getDiagnostics: { version: "3.7.0", logs: [] }, listModels: { models: [{ source: "runtime" }, { source: "config" }], warnings: ["模型警告"] }, getDefaultAgent: {}, getSessionStatus: { decision: { tier: "T2" }, tasks: [], notices: [], issues: [], ledger: "示例账本" } }
  answers.getSessionStatus = { decision: { tier: "T2", source: "judge", ms: 1200, why: "隐藏原因" }, tasks: [...Array.from({ length: 30 }, (_, i) => ({ label: `历史${i}`, state: "账本已完成", progress: "/secret/历史路径" })), ...Array.from({ length: 6 }, (_, i) => ({ label: `活跃${i}`, state: "执行中", childID: `c${i}`, progress: "/secret/进度路径" }))], notices: [{ text: "隐藏通知" }], issues: [{ title: "提醒一", detail: "隐藏详情" }, { title: "提醒二" }, { title: "提醒三" }], ledger: "示例账本" }
  answers.getDiagnostics.lastDecision = { source: "judge", tier: "T2", why: "隐藏原因" }
  const unavailable = "主模型不可用：角色 rt-builder，模型 \"example/worker\"，原因：HTTP 404。请到 Router 设置页修改主模型，或改成「跟随会话」。"
  answers.getSessionStatus.notices.push({ text: unavailable })
  const server = { RpcAsync: async (_, method, input) => { calls.push([method, input]); return { ok: true, json: { output: answers[method] || {} } } }, OnEvent: () => ({ Connect() {} }) }
  const actions = []
  const services = { Server: server, Dialog: { Open() {}, Close() { actions.push("close") } }, Toast: { Error() {} }, Layout: { OpenSettings(id) { actions.push(`settings:${id}`) } } }
  const ctx = { GetService: (name) => services[name], CreateSignal: () => ({ Fire() {}, Version: () => 1 }), AddSettingsPage: (x) => registrations.page = x, AddSlot: (x) => registrations.slot = x, AddDialog: (x) => registrations.dialog = x }
  const deferred = []
  const sandbox = { module: { exports: {} }, require: (name) => name === "@opencode/plugin" ? { defineWindow: (fn) => fn } : nodes, setTimeout, task: { defer: (fn) => deferred.push(fn) } }
  vm.runInNewContext(read("plugin/gui/init.js"), sandbox)
  sandbox.module.exports(ctx)
  assert.equal(registrations.page.id, "router-kit-t")
  assert.equal(registrations.slot.at, "session.header")
  assert.equal(registrations.dialog.id, "session")
  assert.equal(registrations.dialog.size, "normal")
  assert.equal(registrations.page.icon, undefined)
  const view = { Memo: (_, __, fn) => fn(), Handler: (fn) => fn }
  const initialCalls = calls.length
  assert.equal(initialCalls, 5, "setup starts the settings load")
  assert.ok(registrations.page.render(view))
  const header = registrations.slot.render(view, { sessionId: "s", directory: "/project" })
  assert.ok(header)
  assert.equal(header.args[0].variant, "ghost")
  assert.ok(registrations.dialog.render(view, { data: { sessionId: "s", directory: "/project" } }))
  assert.equal(calls.length, initialCalls, "render must not start RPCs synchronously")
  while (deferred.length) deferred.shift()()
  assert.equal(calls.filter(([name]) => name === "getSessionStatus").length, 1)
  header.args[0].onPress()
  assert.equal(calls.filter(([name]) => name === "getSessionStatus").length, 2)
  await new Promise((resolve) => setImmediate(resolve))
  const page = registrations.page.render(view)
  const settingsButton = walk(registrations.dialog.render(view, { data: { sessionId: "s", directory: "/project" } })).find((n) => n.type === "button" && n.args[0].text === "打开设置")
  assert.ok(settingsButton)
  settingsButton.args[0].onPress()
  assert.deepEqual(actions, ["close", "settings:router-kit-t"])
  const all = walk(page)
  assert.deepEqual(all.filter((n) => n.type === "settingsList").map((n) => n.args[0].title), ["运行概况", "推理档位", "任务编排", "高级与诊断"])
  const rows = all.filter((n) => n.type === "settingsRow")
  assert.equal(new Set(rows.map((n) => n.args[0].id)).size, rows.length)
  assert.ok(rows.find((n) => n.args[0].id === "rtk-models").args[0].description.includes("运行时 1 · 仅声明 1 · 模型警告"))
  assert.equal(rows.find((n) => n.args[0].id === "rtk-decision").args[0].description, "自动选档 · T2")
  const parallel = rows.find((n) => n.args[0].id === "rtk-parallel").args[1]
  await parallel.args[0].onChange({ value: "0" })
  assert.equal(calls.find(([name]) => name === "updateSettings")[1].patch.maxParallel, 0)
  const rendered = JSON.stringify(page)
  for (const value of ["3.7.0", "enforce", "example/judge", "example/worker"]) assert.ok(rendered.includes(value), value)
  const sessionRendered = JSON.stringify(registrations.dialog.render(view, { data: { sessionId: "s", directory: "/project" } }))
  assert.equal(walk(registrations.dialog.render(view, { data: { sessionId: "s", directory: "/project" } })).filter(n => n.type === "text" && n.args[0] === unavailable).length, 1)
  assert.ok(!JSON.stringify(registrations.dialog.render(view, { data: { sessionId: "other", directory: "/project" } })).includes("主模型不可用"))
  assert.ok(sessionRendered.includes("T2"))
  assert.ok(sessionRendered.includes("示例账本"))
  for (const value of ["本轮：自动选档 · T2 · 1.2 秒", "活跃0", "活跃4", "提醒一", "提醒二"]) assert.ok(sessionRendered.includes(value), value)
  for (const value of ["历史0", "活跃5", "/secret/", "隐藏原因", "隐藏详情", "隐藏通知", "提醒三"]) assert.ok(!sessionRendered.includes(value), value)
  assert.ok(registrations.slot.render(view, { sessionId: "s", directory: "/project" }).args[0].text.includes("自动选档 · T2"))
  assert.equal(registrations.slot.render(view, { sessionId: "s", directory: "/project", compact: true }).args[0].text, "T2")
  for (const method of ["getSettings", "getModelMap", "getDiagnostics", "listModels", "getDefaultAgent", "getSessionStatus"]) assert.ok(calls.some(([name]) => name === method), method)
  assert.deepEqual(calls.find(([name]) => name === "getSessionStatus")[1].sessionID, "s")
})

async function renderSettings({ map, models, select, confirm, update } = {}) {
  const registrations = {}, calls = [], prompts = [], selects = []
  const confirms = [], errors = []
  const nodes = new Proxy({}, { get: (_, type) => (...args) => ({ type, args }) })
  const answers = {
    getSettings: { settings: { gateMode: "enforce", model: "", timeoutMs: 8000, maxParallel: 4, upstreamMinutes: 20, maxTokens: 256 } },
    getModelMap: {
      roles: { "rt-advisor": { primary: "p/m1" }, "rt-builder": { primary: "inherit" } },
      bindingRefs: { "rt-advisor": { providerID: "p", id: "m1" } },
      workerVariants: {}, bindings: {}, roleStates: {},
    },
    listModels: { models: [
      { id: "p/m1", name: "M1", providerID: "p", providerName: "P", source: "runtime", variants: ["low", "high"] },
      { id: "p/m2", name: "M2", providerID: "p", providerName: "P", source: "runtime", variants: ["low"] },
    ], warnings: [] },
    getDiagnostics: { version: "3.7.0", logs: [] },
    getDefaultAgent: { value: "router", configPath: "", available: ["router"] },
  }
  answers.updateSettings = { settings: { ...answers.getSettings.settings, model: "p/m1" } }
  if (map) answers.getModelMap = map
  if (models) answers.listModels.models = models
  answers.updateModelMap = answers.getModelMap
  const server = {
    RpcAsync: async (_, method, input) => {
      calls.push([method, input])
      if (method === "updateModelMap" && update) return update(input)
      return { ok: true, json: { output: answers[method] || {} } }
    },
    OnEvent: () => ({ Connect() {} }),
  }
  const dialog = {
    ConfirmAsync: async (opts) => { confirms.push(opts); return confirm?.(opts) },
    PromptAsync: async (...args) => { prompts.push(args); return null },
    SelectAsync: async (opts) => {
      selects.push(opts)
      if (select) return select(opts)
      if (String(opts.title).endsWith("推理档位")) return "variant:low"
       if (String(opts.title).startsWith("执行") || String(opts.title).startsWith("侦察")) return "__none__"
      return opts.value && opts.value !== "__none__" ? opts.value : opts.options.find((o) => o.value !== "__none__")?.value ?? null
    },
    Open() {}, Close() {},
  }
  const services = { Server: server, Dialog: dialog, Toast: { Error: (...args) => errors.push(args) }, Layout: { OpenSettings() {} } }
  const ctx = { GetService: (name) => services[name], CreateSignal: () => ({ Fire() {}, Version: () => 1 }), AddSettingsPage: (x) => registrations.page = x, AddSlot() {}, AddDialog() {} }
  const deferred = []
  const sandbox = { module: { exports: {} }, require: (name) => name === "@opencode/plugin" ? { defineWindow: (fn) => fn } : nodes, setTimeout, task: { defer: (fn) => deferred.push(fn) } }
  vm.runInNewContext(read("plugin/gui/init.js"), sandbox)
  sandbox.module.exports(ctx)
  while (deferred.length) deferred.shift()()
  await new Promise((resolve) => setImmediate(resolve))
  const view = { Memo: (_, __, fn) => fn(), Handler: (fn) => fn }
  const rows = () => walk(registrations.page.render(view)).filter((n) => n.type === "settingsRow")
  const buttons = (id) => walk(rows().find((n) => n.args[0].id === id)).filter((n) => n.type === "button")
  const press = async (id, index = 0) => {
    const button = buttons(id)[index]
    assert.ok(button, `缺少按钮 ${id} #${index}`)
    await button.args[0].onPress()
    await new Promise((resolve) => setImmediate(resolve))
  }
  const groups = () => rows().map(n => n.args[0]).filter(r => r.id.startsWith("rtk-provider-"))
  const writes = () => calls.filter(([method]) => method === "updateModelMap").map(([, patch]) => structuredClone(patch))
  return { rows, buttons, press, answers, calls, prompts, selects, confirms, errors, groups, writes }
}

test("Psychoscript 设置页模型与档位都走下拉，不使用手写输入", async () => {
  assert.ok(!read("plugin/gui/init.js").includes("PromptAsync"), "设置页不应再有 PromptAsync 手写输入")
  const { rows, buttons, press, answers, calls, prompts, selects } = await renderSettings()
  assert.equal(rows().some((n) => n.args[0].id === "rtk-aggressive"), false)
  assert.ok(rows().some((n) => n.args[0].id === "rtk-tokens"))
  assert.ok(rows().some((n) => n.args[0].id === "rtk-overrides"))

  await press("rtk-judge-model")
  assert.equal(selects.at(-1).title, "判官模型")
  assert.deepEqual([...selects.at(-1).options].map((o) => o.value), ["__none__", "p/m1", "p/m2"])
  assert.equal(calls.findLast(([name]) => name === "updateSettings")[1].patch.model, "p/m1")

  await press("rtk-role-rt-advisor", 0)
  assert.match(selects.at(-1).title, /· 主模型$/)
  assert.equal(calls.findLast(([name]) => name === "updateModelMap")[1].roles["rt-advisor"].primary, "p/m1")

  assert.equal(buttons("rtk-role-rt-advisor").length, 2, "worker 只有主模型、档位两个入口")
  assert.equal(buttons("rtk-role-router").length, 1)
  await press("rtk-role-rt-advisor", 1)
  assert.equal(selects.at(-1).title, "rt-advisor · 推理档位")
  assert.deepEqual([...selects.at(-1).options].map((o) => o.value), ["auto", "variant:low", "variant:high"])
  assert.deepEqual({ ...calls.findLast(([name]) => name === "updateModelMap")[1].workerVariants }, { "rt-advisor": "low" })

  assert.ok(!JSON.stringify(rows()).match(/共用兜底|回退方式|自定义回退链/))
  assert.equal(buttons("rtk-role-rt-builder")[0].args[0].text, "跟随主对话")
  answers.listModels = { models: [], warnings: [] }
  await press("rtk-models")
  await press("rtk-role-rt-builder")
  assert.deepEqual([...selects.at(-1).options].map(o => o.value), ["__none__"], "清单为空也能改成跟随主对话")
  const builderWrite = calls.findLast(([name, input]) => name === "updateModelMap" && input.roles?.["rt-builder"])
  assert.equal(builderWrite?.[1].roles["rt-builder"]?.primary, "")
  assert.equal(prompts.length, 0, "模型与档位选择不得走 PromptAsync 手写")
})

const workers = ["rt-advisor", "rt-builder", "rt-verifier"]
const workerMap = (...refs) => ({ roles: Object.fromEntries(refs.map((primary, i) => [workers[i], { primary }])) })
const runtime = (...refs) => refs.map(id => {
  const providerID = id.split("/")[0]
  return { id, providerID, providerName: providerID.toUpperCase(), source: "runtime", variants: ["low"] }
})
const groupID = "rtk-provider-m"

test("统一供应商：仅内置 worker 成组，入口紧邻并行数，取消、同值和非法返回均不写", async () => {
  const map = workerMap(...workers.map(() => "a/m"))
  map.roles.router = map.roles.extra = { primary: "a/m" }
  const choices = [null, undefined, "a/m", "other/m", { value: "b/m" }]
  const page = await renderSettings({ map, models: runtime("a/m", "b/m"), select: () => choices.shift() })
  assert.equal(page.groups().length, 1)
  const [group] = page.groups()
  assert.equal(group.id, groupID)
  assert.equal(group.title, "统一供应商 · m")
  assert.equal(group.description, "顾问、执行、验收 · 当前供应商 A")
  const ids = page.rows().map(n => n.args[0].id)
  assert.equal(ids[ids.indexOf("rtk-parallel") - 1], groupID)
  assert.equal(page.buttons(groupID)[0].args[0].text, "切换供应商")
  for (const id of workers) assert.equal(page.buttons(`rtk-role-${id}`).length, 2)
  assert.equal(page.buttons("rtk-role-router").length, 1)
  for (let i = 0; i < 5; i++) await page.press(groupID)
  assert.equal(page.selects.length, 5)
  assert.equal(page.selects[0].value, "a/m")
  assert.deepEqual(page.writes(), [])
  assert.deepEqual(page.errors, [])
})

test("统一供应商：3 人、2 人、单人和残留角色键边界", async () => {
  const allSame = workerMap("a/m", "b/m", "c/m")
  const allPage = await renderSettings({ map: allSame, models: runtime("a/m", "b/m", "c/m") })
  assert.equal(allPage.groups()[0].title, "统一供应商 · m")
  assert.equal(allPage.groups()[0].description, "供应商混用：A × 1、B × 1、C × 1")
  await allPage.press(groupID)
  assert.deepEqual([...allPage.selects[0].options].map(o => o.value), ["a/m", "b/m", "c/m"])
  assert.deepEqual(allPage.writes(), [{ roles: { "rt-builder": { primary: "a/m" }, "rt-verifier": { primary: "a/m" } } }])
  const twoPage = await renderSettings({ map: workerMap("a/m", "b/m"), models: runtime("a/m", "b/m") })
  assert.equal(twoPage.groups().length, 1)
  assert.equal(twoPage.groups()[0].description, "供应商混用：A × 1、B × 1")
  const onePage = await renderSettings({ map: workerMap("a/m"), models: runtime("a/m") })
  assert.deepEqual(onePage.groups(), [])
  const stale = workerMap("a/m", "b/m")
  stale.roles["rt-scout"] = { primary: "c/m" }
  const stalePage = await renderSettings({ map: stale, models: runtime("a/m", "b/m", "c/m") })
  assert.equal(stalePage.groups().length, 1)
  assert.equal(stalePage.groups()[0].description, "供应商混用：A × 1、B × 1")
  assert.equal(stalePage.rows().some(n => n.args[0].id === "rtk-role-rt-scout"), false)
})

test("统一供应商：混用无预选，候选去重，整组一次提交，按返回 map 重绘", async () => {
  const map = workerMap("a/m", "b/m", "a/m")
  const patch = workerMap(...workers.map(() => "c/m"))
  const page = await renderSettings({ map, models: runtime("a/m", "b/m", "c/m", "c/m"), select: () => "c/m" })
  page.answers.updateModelMap = patch
  assert.equal(page.groups()[0]?.description, "供应商混用：A × 2、B × 1")
  await page.press(groupID)
  const [dialog] = page.selects
  assert.ok(!dialog.value)
  assert.equal(dialog.title, "m · 统一 3 个 worker 的供应商")
  assert.deepEqual(structuredClone(dialog.options), ["a", "b", "c"].map(p => ({
    value: `${p}/m`, label: `${p.toUpperCase()}（${p}）· 更改 ${p === "c" ? 3 : (p === "a" ? 1 : 2)} 个 worker`,
  })))
  assert.deepEqual(page.writes(), [patch])
  assert.match(page.groups()[0].description, /当前供应商 C$/)
})

test("统一供应商：嵌套模型完整匹配，组按首次出现排序且独立保存", async () => {
  const map = workerMap("p1/org/m", "a/M", " p2 / org/m ")
  const models = runtime("p1/org/m", "p2/org/m", "a/M", "z/m", "q/org/M")
  const page = await renderSettings({ map, models, select: opts => opts.options[0].value })
  const ids = ["rtk-provider-org%2Fm"]
  assert.deepEqual(page.groups().map(g => g.id), ids)
  for (const id of ids) await page.press(id)
  assert.deepEqual(page.selects.map(s => Array.from(s.options, o => o.value)), [["p1/org/m", "p2/org/m"]])
  assert.deepEqual(page.writes(), [{ roles: { "rt-verifier": { primary: "p1/org/m" } } }])
})

test("统一供应商：大小写不同、单人、继承、空值和非法引用不成组", async () => {
  for (const invalid of ["InHerit", "", "bad", "/m", "a/", "a/ ", " /m"]) {
    const map = workerMap("p1/M", "p2/m", invalid, invalid)
    map.roles.router = map.roles.extra = { primary: "p1/M" }
    assert.deepEqual((await renderSettings({ map })).groups(), [])
  }
})

test("统一供应商：排除仅配置项，无候选只提示，唯一候选仅在有差异时可切", async () => {
  const map = workerMap("a/m", "a/m")
  const config = { ...runtime("b/m")[0], source: "config" }
  const empty = await renderSettings({ map, models: [config] })
  await empty.press(groupID)
  assert.match(empty.errors.flat().join(""), /暂无可用供应商，请刷新模型/)
  assert.equal(empty.selects.length, 0)
  assert.deepEqual(empty.writes(), [])
  const only = await renderSettings({ map, models: [...runtime("a/m"), config] })
  assert.equal(only.buttons(groupID).length, 0)
  assert.match(JSON.stringify(only.rows().find(n => n.args[0].id === groupID)), /仅此一家/)
  const mixed = await renderSettings({ map: workerMap("a/m", "b/m"), models: [...runtime("a/m"), config], select: () => "a/m" })
  await mixed.press(groupID)
  assert.equal(mixed.selects[0].options.length, 1)
  assert.deepEqual(mixed.writes(), [{ roles: { "rt-builder": { primary: "a/m" } } }])
})

test("统一供应商：只确认变更成员缺失档位，拒绝不写，同意保留档位", async () => {
  const map = workerMap("a/m", "b/m", "b/m")
  map.workerVariants = { "rt-advisor": "max", "rt-builder": "high", "rt-verifier": "low" }
  let accept = false
  const page = await renderSettings({ map, models: runtime("a/m"), select: () => "a/m", confirm: () => accept })
  await page.press(groupID)
  assert.match(page.confirms[0].body, /以下固定档位在目标清单中未列出：执行.*high。保留设置，运行时可能不生效。继续切换？/)
  assert.doesNotMatch(page.confirms[0].body, /顾问/)
  assert.deepEqual(page.writes(), [])
  accept = true
  await page.press(groupID)
  assert.equal(page.confirms.length, 2)
  assert.deepEqual(page.writes(), [{ roles: { "rt-builder": { primary: "a/m" }, "rt-verifier": { primary: "a/m" } } }])
})

test("统一供应商：选择时原引用变化或确认时清单变化，均提示刷新并中止", async () => {
  for (const changeRef of [true, false]) {
    const map = workerMap("a/m", "a/m")
    map.workerVariants = { "rt-builder": "high" }
    const models = runtime("b/m")
    const page = await renderSettings({ map, models,
      select: () => { if (changeRef) map.roles["rt-advisor"].primary = "z/m"; return "b/m" },
      confirm: () => { models.push(...runtime("c/m")); return true },
    })
    await page.press(groupID)
    assert.equal(page.confirms.length, changeRef ? 0 : 1)
    assert.match(page.errors.flat().join(""), /刷新/)
    assert.deepEqual(page.writes(), [])
  }
})

test("统一供应商：保存中拒绝重复提交，失败提示，成功失败均可再操作", async () => {
  let finish, started
  const pending = new Promise(resolve => { started = resolve })
  const map = workerMap("a/m", "a/m")
  const page = await renderSettings({ map, models: runtime("b/m"), select: () => "b/m",
    update: () => new Promise(resolve => { finish = resolve; started() }),
  })
  const first = page.press(groupID)
  await Promise.race([pending, first])
  await page.press(groupID)
  assert.equal(page.writes().length, 1)
  finish({ ok: false, error: "保存失败" })
  await first
  assert.deepEqual(page.errors, [["Router 操作失败", "保存失败"]])
  for (const count of [2, 3]) {
    const next = page.press(groupID)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(page.writes().length, count)
    finish({ ok: true, json: { output: map } })
    await next
  }
})

async function rpcRetryHarness(handler) {
  const registrations = {}, timers = [], toasts = [], calls = []
  const nodes = new Proxy({}, { get: (_, type) => (...args) => ({ type, args }) })
  const answers = {
    getSettings: { settings: { gateMode: "enforce", model: "example/judge" } },
    getModelMap: { roles: {}, bindingRefs: {}, workerVariants: {}, bindings: {} },
    getDiagnostics: { version: "3.7.0", logs: [] },
    listModels: { models: [], warnings: [] },
    getDefaultAgent: { value: "router", configPath: "", available: [] },
  }
  const server = {
    RpcAsync: async (_, method) => {
      calls.push(method)
      const outcome = await handler(method, calls.length)
      return outcome || { ok: true, json: { output: answers[method] || {} } }
    },
    OnEvent: () => ({ Connect() {} }),
  }
  const services = { Server: server, Dialog: {}, Toast: { Error: (...args) => toasts.push(args) }, Layout: {} }
  const ctx = { GetService: (name) => services[name], CreateSignal: () => ({ Fire() {}, Version: () => 1 }), AddSettingsPage: (x) => registrations.page = x, AddSlot: (x) => registrations.slot = x, AddDialog: (x) => registrations.dialog = x }
  const sandbox = {
    module: { exports: {} },
    require: (name) => name === "@opencode/plugin" ? { defineWindow: (fn) => fn } : nodes,
    setTimeout: (fn) => { timers.push(fn); return timers.length },
    task: { defer: (fn) => fn() },
  }
  vm.runInNewContext(read("plugin/gui/init.js"), sandbox)
  sandbox.module.exports(ctx)
  const flush = () => new Promise((resolve) => setImmediate(resolve))
  await flush()
  const drive = async (maxRounds = 500) => {
    let rounds = 0
    while (timers.length && rounds < maxRounds) {
      const batch = timers.splice(0)
      rounds++
      for (const fn of batch) fn()
      await flush()
    }
    await flush()
    return rounds
  }
  const view = { Memo: (_, __, fn) => fn(), Handler: (fn) => fn }
  return { registrations, timers, toasts, calls, drive, page: () => registrations.page.render(view) }
}

test("hotfix RPC 启动期不可用：先失败后成功会重试并正常加载设置", async () => {
  const h = await rpcRetryHarness((method, n) => n <= 5 ? { ok: false, error: "RPC is unavailable: router-kit-t" } : null)
  assert.equal(h.calls.length, 5, "首轮并发 5 个 RPC")
  assert.equal(h.timers.length, 5, "每个不可用 RPC 都应调度一次 500ms 重试")
  const rounds = await h.drive()
  assert.equal(rounds, 1, "只重试一轮即可恢复")
  assert.equal(h.toasts.length, 0, "恢复成功不应弹 toast")
  assert.equal(h.calls.length, 10)
  const rendered = JSON.stringify(h.page())
  assert.ok(rendered.includes("settingsList"), "应渲染设置分区")
  assert.ok(rendered.includes("运行概况"), "应渲染设置内容")
  assert.ok(rendered.includes("3.7.0"), "应显示诊断版本")
  assert.ok(!rendered.includes("RPC is unavailable"), "不应残留错误文案")
  assert.ok(!rendered.includes("错误："), "不应显示错误节点")
})

test("hotfix RPC 一直不可用：最多重试 120 次后报错且不无限循环", async () => {
  const h = await rpcRetryHarness(() => ({ ok: false, error: "RPC is unavailable: router-kit-t" }))
  assert.equal(h.timers.length, 5)
  const rounds = await h.drive(500)
  assert.equal(rounds, 120, "每轮 5 个 RPC 各重试，共 120 轮")
  assert.equal(h.timers.length, 0, "重试耗尽后不再调度 timer")
  assert.equal(h.calls.length, 5 * 121, "每个 RPC 1 次首调 + 120 次重试")
  assert.equal(h.toasts.length, 1, "Promise.all 失败只弹一次 toast")
  assert.equal(h.toasts[0][0], "Router 操作失败")
  assert.equal(h.toasts[0][1], "RPC is unavailable: router-kit-t")
  const rendered = JSON.stringify(h.page())
  assert.ok(rendered.includes("错误：RPC is unavailable: router-kit-t"))
})

test("hotfix RPC 重试只针对启动期不可用：抛出的同文本 error 也重试，其它错误立即抛", async () => {
  const thrown = await rpcRetryHarness((method, n) => {
    if (n === 1) throw new Error("RPC is unavailable: router-kit-t")
    return null
  })
  await thrown.drive()
  assert.equal(thrown.toasts.length, 0)
  assert.equal(thrown.calls.length, 6, "抛错的那个 RPC 重试一次后成功")

  const other = await rpcRetryHarness(() => ({ ok: false, error: "boom: permission denied" }))
  await other.drive()
  assert.equal(other.timers.length, 0, "非启动期错误不调度重试")
  assert.equal(other.calls.length, 5)
  assert.equal(other.toasts.length, 1)
  assert.equal(other.toasts[0][1], "boom: permission denied")
})

test("统一供应商：Solid 与 Psychoscript 的引用解析、分组和候选一致", () => {
  const init = read("plugin/gui/init.js"), solid = read("plugin/gui/gui.jsx")
  const slice = (src, pattern) => {
    const match = src.replaceAll("\r\n", "\n").match(pattern)
    assert.ok(match, `未找到 ${pattern}`)
    return match[0]
  }
  const block = src => [
    slice(src, /const runtimeModels = [^\n]+/),
    slice(src, /const splitRef = [\s\S]*?\n  }/),
    slice(src, /const providerGroups = [\s\S]*?\n  }/),
  ].join("\n")
  assert.equal(block(solid), block(init))
  const project = src => vm.runInNewContext(`state => { ${block(src)}\nreturn providerGroups() }`)
  const reference = project(init), actual = project(solid)
  for (const refs of [
    workers.map(() => "a/m"), ["a/m", "b/m", "a/m", "b/m"], ["a/n/x", "b/m", "b/n/x", "a/m"],
    ["a/M", "b/m"], ["a/m", "INHERIT", "/m", "a/"], [" a / n/x ", "a/n/x"],
  ]) {
    const state = { map: workerMap(...refs), models: [...runtime("a/m", "b/m", "a/m", "a/n/x"), { id: "c/m", source: "config" }] }
    assert.deepEqual(structuredClone(actual(state)), structuredClone(reference(state)))
  }
})

test("统一供应商：Solid 设置行和构建产物包含入口", () => {
  const solid = read("plugin/gui/gui.jsx"), bundle = read("plugin/gui-experimental.cjs")
  for (const text of ["rtk-provider-", "统一供应商", "切换供应商", "仅此一家", "暂无可用供应商，请刷新模型", "供应商混用", "以下固定档位在目标清单中未列出"])
    assert.ok(solid.includes(text), text)
  for (const text of ["统一供应商", "rtk-provider-"]) assert.ok(bundle.includes(text), text)
})
