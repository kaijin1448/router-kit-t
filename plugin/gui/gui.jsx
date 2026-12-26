import { createEffect, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { Plugin, SettingsPage } from "@opencode/plugin/gui"
import { RouterKitRpc } from "../rpc.js"
import { registerSession, describeDecision } from "./session.jsx"

const ROLES = [
  ["router", "主对话", "对话与任务调度"],
  ["rt-advisor", "顾问", "方案、根因和取舍"],
  ["rt-scout", "侦察", "只读定位与资料查证"],
  ["rt-builder", "执行", "修改文件和运行命令"],
  ["rt-verifier", "验收", "独立核对结果"],
]
const roleNames = Object.fromEntries(ROLES.map(([id, label]) => [id, label]))
function groupWorkers(state) {
  const runtimeModels = () => state.models.filter((m) => m.source === "runtime")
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
  return providerGroups()
}
const customOptions = (values, current, unit = "") => {
  const items = values.map((v) => ({ value: String(v), label: v === 0 ? "不限" : `${v}${unit}` }))
  if (!items.some((i) => i.value === String(current)))
    items.push({ value: String(current), label: `${current}${unit}（自定义）` })
  return items
}

export default Plugin.define({
  i18n: { en: { title: "Router" } },
  setup(ctx) {
    const ui = ctx.ui
    registerSession(ctx)
    function Page() {
      const [cfg, setCfg] = createSignal()
      const [map, setMap] = createSignal({ roles: {}, bindings: {}, bindingRefs: {}, workerVariants: {} })
      const [models, setModels] = createSignal([])
      const [modelWarning, setModelWarning] = createSignal("")
      const [runtimeCatalogConfirmed, setRuntimeCatalogConfirmed] = createSignal(false)
      const [agent, setAgent] = createSignal()
      const [diag, setDiag] = createSignal()
      const [loadErrors, setLoadErrors] = createSignal({})
      const [states, setStates] = createSignal({})
      const [busy, setBusy] = createSignal("")
      const [retry, setRetry] = createSignal()
      const [failedKey, setFailedKey] = createSignal("")
      const [testResult, setTestResult] = createSignal()
      const [loadBusy, setLoadBusy] = createSignal(false)
      const [modelBusy, setModelBusy] = createSignal(false)
      let alive = true,
        generation = 0
      const client = () => ctx.servers.get("sidecar")?.client ?? ctx.client
      const api = () => client().rpc(RouterKitRpc)
      const errors = (key, message) => setLoadErrors((prev) => ({ ...prev, [key]: message }))
      const failText = (e) => String(e?.message ?? e)
      const options = async (key, fn) => {
        try {
          const result = await fn()
          if (alive) errors(key, "")
          return result
        } catch (e) {
          if (alive) errors(key, failText(e))
        }
      }
      const updateModels = async (refresh = false) => {
        if (modelBusy()) return
        setModelBusy(true)
        setRuntimeCatalogConfirmed(false)
        try {
          const result = await (refresh ? api().refreshModels({}) : api().listModels({}))
          if (!alive) return
          if (!result.warnings?.length || result.models.length) setModels(result.models)
          setRuntimeCatalogConfirmed(
            (!result.warnings?.length || result.models.length > 0) &&
              !result.warnings?.some((warning) => warning.startsWith("运行时模型清单不可用")),
          )
          setModelWarning(
            result.warnings?.join("；") || (result.models.length ? "" : "未列出可用模型，可刷新或手填模型 ID"),
          )
        } catch (e) {
          if (alive) setModelWarning(`模型清单读取失败：${failText(e)}。保留上次清单，可刷新或手填。`)
        } finally {
          if (alive) setModelBusy(false)
        }
      }
      const load = async () => {
        if (loadBusy() || busy()) return
        const gen = ++generation
        setLoadBusy(true)
        const port = api()
        const apply = (fn, set, key) =>
          options(key, async () => {
            const result = await fn()
            if (alive && gen === generation) set(result)
          })
        await Promise.all([
          apply(
            () => port.getSettings({}),
            (v) => setCfg(v.settings),
            "settings",
          ),
          apply(() => port.getModelMap({}), setMap, "roles"),
          apply(() => port.getDefaultAgent({}), setAgent, "agent"),
          apply(() => port.getDiagnostics({ limit: 10 }), setDiag, "diagnostics"),
          updateModels(),
        ])
        if (alive && gen === generation) setLoadBusy(false)
      }
      onMount(() => void load())
      onCleanup(() => {
        alive = false
        generation++
      })
      createEffect(() => {
        const port = api()
        let revision = 0
        const off = [
          port.events.on("state", (event) => {
            if (!busy() && event.data?.settings) setCfg(event.data.settings)
          }),
          port.events.on("rolesChanged", () => {
            const seq = ++revision
            if (!busy())
              void options("roles", async () => {
                const next = await port.getModelMap({})
                if (alive && seq === revision && !busy()) setMap(next)
              })
          }),
          port.events.on(
            "diagnostics",
            () => void options("diagnostics", async () => setDiag(await port.getDiagnostics({ limit: 10 }))),
          ),
        ]
        onCleanup(() => off.forEach((stop) => stop()))
      })
      const commit = async (key, fn) => {
        if (busy()) return
        setBusy(key)
        setStates((prev) => ({ ...prev, [key]: "保存中" }))
        if (failedKey() === key) {
          setRetry(undefined)
          setFailedKey("")
        }
        try {
          await fn()
          if (alive) setStates((prev) => ({ ...prev, [key]: "已保存" }))
        } catch (e) {
          if (alive) {
            setStates((prev) => ({ ...prev, [key]: `失败：${failText(e)}。请核对保存状态` }))
            setFailedKey(key)
            setRetry(() => () => commit(key, fn))
          }
        } finally {
          if (alive) setBusy("")
        }
      }
      const save = (key, patch) =>
        commit(key, async () => {
          const result = await api().updateSettings({ patch })
          if (alive) setCfg(result.settings)
          if (key === "judge") setTestResult(undefined)
          void options("diagnostics", async () => setDiag(await api().getDiagnostics({ limit: 10 })))
        })
      const saveRoles = (key, patch) =>
        commit(key, async () => {
          const result = await api().updateModelMap(patch)
          if (alive) setMap(result)
        })
      const pick = async (title, current, none = "跟随主对话") => {
        const chosen = await ctx.dialogs.select({
          title,
          placeholder: "搜索模型",
          current: current || "__none__",
          options: [
            { title: none, value: "__none__" },
            ...models().map((m) => ({
              title: `${m.name} · ${m.providerName}`,
              value: m.id,
              description: m.source === "runtime" ? "运行时已列出" : "仅配置声明，尚未确认运行时可用",
            })),
            { title: "手动输入模型 ID", value: "__manual__" },
          ],
        })
        if (chosen === "__manual__") {
          const input = await ctx.dialogs.prompt({
            title: "模型 ID",
            description: "格式为 provider/model，手填不保证可用。",
            value: current || "",
            placeholder: "provider/model",
          })
          if (input === undefined) return
          if (!/^[^/\s]+\/\S+$/.test(input.trim())) {
            await ctx.dialogs.alert({ title: "模型 ID 格式不正确", description: "请使用 provider/model" })
            return
          }
          return input.trim()
        }
        return chosen === "__none__" ? "" : chosen
      }
      const pickJudge = async () => {
        const model = await pick("判官模型", cfg()?.model)
        if (model !== undefined) void save("judge", { model })
      }
      const rolePrimary = (id) => {
        const primary = map().roles[id]?.primary || ""
        return primary.toLowerCase() === "inherit" ? "" : primary
      }
      const pickRole = async (id) => {
        const primary = await pick(`${id} · 主模型`, rolePrimary(id))
        if (primary !== undefined) void saveRoles(id, { roles: { [id]: { primary } } })
      }
      const variantModel = (id) => {
        const ref = map().bindingRefs?.[id]
        if (!runtimeCatalogConfirmed() || !ref?.providerID || !ref?.id) return undefined
        return models().find((m) => m.source === "runtime" && m.providerID === ref.providerID && m.id === `${ref.providerID}/${ref.id}`)
      }
      const pickVariant = async (id) => {
        const current = map().workerVariants?.[id] || ""
        const names = variantModel(id)?.variants ?? []
        const chosen = await ctx.dialogs.select({
          title: `${id} · 推理档位`,
          current: current ? `variant:${current}` : "auto",
          options: [
            { title: "自动（清除固定档位）", value: "auto" },
            ...names.map((name) => ({ title: name, value: `variant:${name}` })),
          ],
        })
        if (!chosen) return
        const value = chosen === "auto" ? "" : chosen.startsWith("variant:") ? chosen.slice(8) : undefined
        if (value !== undefined) void saveRoles(`${id}-variant`, { workerVariants: { [id]: value } })
      }
      const currentGroups = () => groupWorkers({ map: map(), models: runtimeCatalogConfirmed() ? models() : [] })
      let switchingProvider = false
      const pickProvider = async (group) => {
        if (switchingProvider || busy()) return
        const { modelID, members, candidates } = group
        const alert = description => ctx.dialogs.alert({ title: "统一供应商", description })
        if (!candidates.length) return alert("暂无可用供应商，请刷新模型")
        const snapshot = JSON.stringify(group)
        const stale = () => JSON.stringify(currentGroups().find(g => g.modelID === modelID)) !== snapshot
        const refresh = () => alert("模型或供应商已变化，请刷新后重试")
        const changes = target => members.filter(m => m.providerID !== target.providerID)
        switchingProvider = true
        try {
          const chosen = await ctx.dialogs.select({
            title: `${modelID} · 统一 ${members.length} 个 worker 的供应商`,
            current: candidates.find(c => !changes(c).length)?.value || "",
            options: candidates.map(c => ({ value: c.value, title: `${c.name}（${c.providerID}）· 更改 ${changes(c).length} 个 worker` })),
          })
          const target = candidates.find(c => c.value === chosen)
          if (!target || !alive) return
          if (stale()) return refresh()
          const changed = changes(target)
          if (!changed.length) return
          const missing = changed.filter(m => m.variant && !target.variants.includes(m.variant))
          if (missing.length) {
            const names = missing.map(m => `${roleNames[m.id]} ${m.variant}`).join("、")
            const confirmed = await ctx.dialogs.confirm({
              title: "确认切换供应商",
              description: `以下固定档位在目标清单中未列出：${names}。保留设置，运行时可能不生效。继续切换？`,
              confirm: "继续切换",
            })
            if (!confirmed || !alive) return
            if (stale()) return refresh()
          }
          const roles = Object.fromEntries(changed.map(({ id }) => [id, { primary: chosen }]))
          await saveRoles(`provider-${modelID}`, { roles })
        } finally {
          switchingProvider = false
        }
      }
      const test = async () => {
        if (busy()) return
        setBusy("test")
        setTestResult(undefined)
        const m = ctx.screen.current()?.composer.model()
        try {
          setTestResult(await api().testJudge({ model: m ? `${m.providerID}/${m.modelID}` : "" }))
        } catch (e) {
          setTestResult({ ok: false, reason: failText(e) })
        } finally {
          setBusy("")
        }
      }
      const defaultAgent = async (value) => {
        if (
          !(await ctx.dialogs.confirm({
            title: `新会话默认使用 ${value}？`,
            description: `将修改 ${agent()?.configPath} 的顶层 default_agent。保留旧配置备份，已有会话保持原 Agent。`,
            confirm: "保存默认 Agent",
          }))
        )
          return
        void commit("agent", async () => {
          const result = await api().updateDefaultAgent({ value })
          setAgent((prev) => ({ ...prev, value: result.value }))
          if (result.backupPath) setStates((prev) => ({ ...prev, backup: result.backupPath }))
        })
      }
      const status = (key) => states()[key] || ""
      const busyProps = () => ({ disabled: !!busy() || loadBusy() })
      const exportDiagnostics = async () => {
        const data = diag()
        if (!data) return
        const report = JSON.stringify(
          {
            version: data.version,
            gate: data.gate,
            parallel: data.parallel,
            overrides: data.overrides,
            events: data.logs.map(({ time, level, event }) => ({ time, level, event })),
          },
          null,
          2,
        )
        if (await ctx.dialogs.confirm({ title: "预览脱敏诊断", description: report, confirm: "另存为 JSON" }))
          await ctx.system.save({ name: "router-diagnostics.json", content: report })
      }
      const numeric = (key, values, unit, group) => (
        <ui.Select
          {...busyProps()}
          label={key}
          options={customOptions(values, cfg()?.[key], unit)}
          value={String(cfg()?.[key])}
          onChange={(v) => void save(group, { [key]: Number(v) })}
        />
      )
      return (
        <ui.SettingsLayout
          title="Router"
          description="自动选择推理档位，按角色执行复杂任务。当前连接的服务器设置。"
        >
          <ui.SettingsSection title="运行概况">
            <ui.SettingsRow
              id="rtk-overview"
              title={diag() ? `Router ${diag().version}` : "正在连接插件"}
              description={
                diag()
                  ? `门模式 ${diag().gate} · 并行上限 ${diag().parallel || "不限"} · 当前服务器 ${ctx.servers.get("sidecar")?.name || "默认服务器"}`
                  : "读取插件状态。各区独立加载。"
              }
            >
              <ui.Button disabled={!!busy() || loadBusy()} busy={loadBusy()} onClick={() => void load()}>
                刷新状态
              </ui.Button>
            </ui.SettingsRow>
            <For each={Object.entries(loadErrors()).filter(([, v]) => v)}>
              {([key, value]) => (
                <ui.SettingsRow
                  title={`${{ settings: "设置", roles: "角色", agent: "默认 Agent", diagnostics: "诊断" }[key]}读取失败`}
                  description={value}
                />
              )}
            </For>
            <Show when={retry()}>
              <ui.SettingsRow title="上次保存未确认" description="可刷新核对或重试原操作。">
                <ui.Button disabled={!!busy()} onClick={() => void retry()?.()}>
                  重试保存
                </ui.Button>
              </ui.SettingsRow>
            </Show>
            <ui.SettingsRow
              id="rtk-default-agent"
              title="新会话默认 Agent"
              description={
                <>
                  {agent()?.configPath || "配置尚未读到"}
                  {agent() &&
                    (agent().available.includes("router")
                      ? agent().value === "router"
                        ? " · 新会话默认编排"
                        : " · 可在会话中手动选择 router"
                      : " · 未列出 router，请刷新或核对 Agent 安装")}
                  <br />
                  {status("agent")} {states().backup ? `备份 ${states().backup}` : ""}
                </>
              }
            >
              <Show when={agent()}>
                <ui.Select
                  {...busyProps()}
                  label="新会话默认 Agent"
                  value={agent().value}
                  options={[...new Set([agent().value, ...agent().available].filter(Boolean))].map((id) => ({
                    value: id,
                    label: id,
                  }))}
                  onChange={(value) => void defaultAgent(value)}
                />
              </Show>
            </ui.SettingsRow>
          </ui.SettingsSection>
          <Show
            when={cfg()}
            fallback={
              <ui.SettingsSection title="配置尚未加载">
                <ui.SettingsRow title="请检查插件连接后刷新" />
              </ui.SettingsSection>
            }
          >
            <ui.SettingsSection title="推理档位">
              <ui.SettingsRow
                title="模型清单"
                description={
                  modelWarning() ||
                  `运行时已列出 ${models().filter((m) => m.source === "runtime").length} 个 · 仅配置声明 ${models().filter((m) => m.source === "config").length} 个`
                }
              >
                <ui.Button
                  disabled={!!busy() || modelBusy()}
                  busy={modelBusy()}
                  onClick={() => void updateModels(true)}
                >
                  刷新模型
                </ui.Button>
              </ui.SettingsRow>
              <ui.SettingsRow
                id="rtk-model"
                title="判官模型"
                description={status("judge") || "Default 时自动判断。手动选档会跳过判官。"}
              >
                <ui.Button {...busyProps()} onClick={() => void pickJudge()}>
                  {cfg().model || "跟随主对话"}
                </ui.Button>
              </ui.SettingsRow>
              <ui.SettingsRow
                title="判官连接测试"
                description={
                  testResult()
                    ? `${testResult().ok ? "测试通过" : "测试未通过"} · ${testResult().path || ""} · ${testResult().ms ?? 0} ms · ${testResult().reason || testResult().model || ""}`
                    : "尚未测试。显式点击会发送一次真实请求，可能产生费用。"
                }
              >
                <ui.Button disabled={!!busy()} busy={busy() === "test"} onClick={() => void test()}>
                  测试连接
                </ui.Button>
              </ui.SettingsRow>
            </ui.SettingsSection>
            <ui.SettingsSection title="任务编排">
              <For each={ROLES}>
                {([id, label, hint]) => (
                  <ui.SettingsRow
                    id={`rtk-role-${id}`}
                    title={`${label} · ${id}`}
                    description={
                      <>
                        {hint}
                        <br />
                        主模型：{rolePrimary(id) || "跟随主对话"}
                        <br />
                        运行时：{map().bindings[id] || "待确认绑定"}
                        <br />
                        {status(id)} {status(`${id}-variant`)}
                        <Show when={id !== "router" && map().workerVariants?.[id]}>
                          <br />
                          {variantModel(id)
                            ? variantModel(id).variants.includes(map().workerVariants[id])
                              ? `固定档位：${map().workerVariants[id]}`
                              : `已保存档位 ${map().workerVariants[id]} 当前不可用`
                            : `已保存档位 ${map().workerVariants[id]}；绑定或运行时清单尚未确认`}
                        </Show>
                      </>
                    }
                  >
                    <div style={{ display: "flex", "flex-wrap": "wrap", gap: "8px", "justify-content": "flex-end", "min-width": "0" }}>
                      <ui.Button {...busyProps()} onClick={() => void pickRole(id)}>
                        {rolePrimary(id) || "跟随主对话"}
                      </ui.Button>
                      <Show when={id !== "router"}>
                        <ui.Button {...busyProps()} variant="ghost" onClick={() => void pickVariant(id)}>
                          档位：{map().workerVariants?.[id] || "自动"}
                        </ui.Button>
                      </Show>
                    </div>
                  </ui.SettingsRow>
                )}
              </For>
              <For each={currentGroups()}>
                {(group) => {
                  const { modelID, members, candidates } = group
                  const counts = new Map()
                  for (const { providerID } of members) counts.set(providerID, (counts.get(providerID) || 0) + 1)
                  const name = id => candidates.find(c => c.providerID === id)?.name || id
                  const description = counts.size === 1
                    ? `${members.map(m => roleNames[m.id]).join("、")} · 当前供应商 ${name(members[0].providerID)}`
                    : `供应商混用：${[...counts].map(([id, n]) => `${name(id)} × ${n}`).join("、")}`
                  const only = candidates.length === 1 && members.every(m => m.providerID === candidates[0].providerID)
                  return (
                    <ui.SettingsRow
                      id={`rtk-provider-${encodeURIComponent(modelID)}`}
                      title={`统一供应商 · ${modelID}`}
                      description={<>{description} {status(`provider-${modelID}`)}</>}
                    >
                      <Show when={!only} fallback="仅此一家">
                        <ui.Button {...busyProps()} variant="ghost" onClick={() => void pickProvider(group)}>
                          切换供应商
                        </ui.Button>
                      </Show>
                    </ui.SettingsRow>
                  )
                }}
              </For>
              <ui.SettingsRow
                id="rtk-parallel"
                title="并行 worker 数"
                description={status("parallel") || `实际上限 ${diag()?.parallel ?? 4}，0 表示不限。`}
              >
                <ui.Select
                  {...busyProps()}
                  label="并行 worker 数"
                  value={String(cfg().maxParallel)}
                  options={[
                    { value: "null", label: "默认（环境设置或 4）" },
                    ...customOptions([0, 1, 2, 4, 6, 8], cfg().maxParallel ?? 4),
                  ]}
                  onChange={(v) => void save("parallel", { maxParallel: v === "null" ? null : Number(v) })}
                />
              </ui.SettingsRow>
              <ui.SettingsRow
                id="rtk-upstream"
                title="单任务时间预算"
                description={
                  status("budget") +
                  " " +
                  (cfg().upstreamMinutes
                    ? `单片声明上限 ${Math.floor(cfg().upstreamMinutes * 0.6)} 分钟。到期回收记录不代表任务已停止。`
                    : "不限制声明预算；无声明记录仍有 25 分钟回收线，不等于取消任务。")
                }
              >
                {numeric("upstreamMinutes", [0, 5, 10, 20, 40, 60, 120, 240], " 分钟", "budget")}
              </ui.SettingsRow>
            </ui.SettingsSection>
            <ui.SettingsSection title="高级与诊断">
              <ui.SettingsRow
                id="rtk-gate"
                title="派活规则"
                description={status("gate") || "观察模式仅记录派活规则；文件与权限保护继续生效。"}
              >
                <ui.Select
                  {...busyProps()}
                  label="派活规则"
                  value={cfg().gateMode}
                  options={[
                    { value: "enforce", label: "执行规则" },
                    { value: "observe", label: "仅观察派活" },
                  ]}
                  onChange={(v) => void save("gate", { gateMode: v })}
                />
              </ui.SettingsRow>
              <ui.SettingsRow
                title="判官请求超时"
                description={status("timeout") || "超时沿用上一档，首次使用 medium。"}
              >
                {numeric("timeoutMs", [5000, 8000, 10000, 15000, 30000, 60000], " ms", "timeout")}
              </ui.SettingsRow>
              <ui.SettingsRow title="判官最大输出 Token" description={status("tokens")}>
                {numeric("maxTokens", [256, 384, 518, 768, 1024, 2048], "", "tokens")}
              </ui.SettingsRow>
              <ui.SettingsRow
                title="环境设置覆盖"
                description={diag()?.overrides.join("、") || "无覆盖。会话标题区可查看本轮真实状态。"}
              />
              <ui.SettingsRow
                title="服务器最近一次判定"
                description={
                  diag()?.lastDecision
                    ? `${describeDecision(diag().lastDecision)} · ${new Date(diag().lastDecision.at).toLocaleTimeString()}。可能来自其他会话。`
                    : "尚无判定记录"
                }
              />
              <ui.SettingsRow
                title="本机日志"
                description={
                  <>
                    {diag()?.logPath}
                    <br />
                    {diag()?.judgeLogPath}
                    <br />
                    判官日志可能含请求原文，分享前请检查。
                  </>
                }
              />
              <ui.SettingsRow
                title="分享诊断"
                description="只含版本、有效开关和事件类别，不含路径、模型、用户原文和会话标识。"
              >
                <ui.Button disabled={!diag()} onClick={() => void exportDiagnostics()}>
                  预览并导出
                </ui.Button>
              </ui.SettingsRow>
              <For each={diag()?.logs}>
                {(entry) => (
                  <ui.SettingsRow
                    title={`${entry.event} · ${entry.level}`}
                    description={`${entry.time} ${entry.message}`}
                  />
                )}
              </For>
            </ui.SettingsSection>
          </Show>
        </ui.SettingsLayout>
      )
    }
    ctx.add(SettingsPage, {
      id: "router-kit-t",
      icon: "server",
      title: "Router",
      entries: [
        { id: "rtk-overview", title: "Router 运行概况", keywords: "status 配置 安装 就绪 诊断" },
        { id: "rtk-model", title: "判官模型", keywords: "judge model Default 自动档位" },
        { id: "rtk-role-rt-builder", title: "Worker 模型", keywords: "worker 主模型 角色 模型" },
        { id: "rtk-parallel", title: "并行 worker 数", keywords: "maxParallel 并发" },
        { id: "rtk-upstream", title: "单任务时间预算", keywords: "upstreamMinutes 上游时间窗口" },
        { id: "rtk-default-agent", title: "新会话默认 Agent" },
      ],
      render: () => <Page />,
    })
  },
})
