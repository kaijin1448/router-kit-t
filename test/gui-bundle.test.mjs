import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import vm from "node:vm"

const read = (name) => readFileSync(new URL(`../${name}`, import.meta.url), "utf8")

test("Psychoscript 清单、导出、注册和 RPC", async () => {
  const manifest = read("plugin/gui/plugin.toml")
  for (const line of ['id = "router-kit-t"', 'name = "Router"', 'version = "3.6.0"', 'contract = "1.21"', 'capabilities = ["server-write"]']) assert.ok(manifest.includes(line))
  assert.equal(JSON.parse(read("package.json")).exports["./gui-experimental"], "./plugin/gui/plugin.toml")
  assert.equal(JSON.parse(read("plugin/package.json")).exports["./gui-experimental"], "./gui/plugin.toml")
  const registrations = {}, calls = []
  const nodes = new Proxy({}, { get: (_, type) => (...args) => ({ type, args }) })
  const answers = { getSettings: { settings: { gateMode: "enforce", model: "example/judge" } }, getModelMap: { roles: { worker: { primary: "example/worker", fallback: "" } } }, getDiagnostics: { version: "3.6.0", logs: [] }, listModels: { models: [{ source: "runtime" }, { source: "config" }], warnings: ["模型警告"] }, getDefaultAgent: {}, getSessionStatus: { decision: { tier: "T2" }, tasks: [], notices: [], issues: [], ledger: "示例账本" } }
  answers.getSessionStatus = { decision: { tier: "T2", source: "judge", ms: 1200, why: "隐藏原因" }, tasks: [...Array.from({ length: 30 }, (_, i) => ({ label: `历史${i}`, state: "账本已完成", progress: "/secret/历史路径" })), ...Array.from({ length: 6 }, (_, i) => ({ label: `活跃${i}`, state: "执行中", childID: `c${i}`, progress: "/secret/进度路径" }))], notices: [{ text: "隐藏通知" }], issues: [{ title: "提醒一", detail: "隐藏详情" }, { title: "提醒二" }, { title: "提醒三" }], ledger: "示例账本" }
  answers.getDiagnostics.lastDecision = { source: "judge", tier: "T2", why: "隐藏原因" }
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
  const walk = (node) => !node || typeof node !== "object" ? [] : Array.isArray(node) ? node.flatMap(walk) : [node, ...walk(node.args || [])]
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
  for (const value of ["3.6.0", "enforce", "example/judge", "example/worker"]) assert.ok(rendered.includes(value), value)
  const sessionRendered = JSON.stringify(registrations.dialog.render(view, { data: { sessionId: "s", directory: "/project" } }))
  assert.ok(sessionRendered.includes("T2"))
  assert.ok(sessionRendered.includes("示例账本"))
  for (const value of ["本轮：自动选档 · T2 · 1.2 秒", "活跃0", "活跃4", "提醒一", "提醒二"]) assert.ok(sessionRendered.includes(value), value)
  for (const value of ["历史0", "活跃5", "/secret/", "隐藏原因", "隐藏详情", "隐藏通知", "提醒三"]) assert.ok(!sessionRendered.includes(value), value)
  assert.ok(registrations.slot.render(view, { sessionId: "s", directory: "/project" }).args[0].text.includes("自动选档 · T2"))
  assert.equal(registrations.slot.render(view, { sessionId: "s", directory: "/project", compact: true }).args[0].text, "T2")
  for (const method of ["getSettings", "getModelMap", "getDiagnostics", "listModels", "getDefaultAgent", "getSessionStatus"]) assert.ok(calls.some(([name]) => name === method), method)
  assert.deepEqual(calls.find(([name]) => name === "getSessionStatus")[1].sessionID, "s")
})
