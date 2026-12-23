import { createEffect, createSignal, For, onCleanup, Show } from "solid-js"
import { Slot } from "@opencode/plugin/gui"
import { RouterKitRpc } from "../rpc.js"

const sources = {
  pinned: "手动选档",
  "inherit-pinned": "继承手选",
  inherit: "沿用上轮",
  judge: "自动选档",
  fallback: "判官回退",
  probe: "测试档位",
  none: "未调整档位",
  "worker-variant": "Worker 固定档位",
  "worker-variant-unavailable": "Worker 固定档位不可用",
}
export const describeDecision = (d) =>
  d ? [sources[d.source] || d.source, d.tier].filter(Boolean).join(" · ") : "尚无本轮判定"
const clock = (at) => new Date(at).toLocaleTimeString()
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

export function registerSession(ctx) {
  const ui = ctx.ui
  function Entry(props) {
    const [snapshot, setSnapshot] = createSignal()
    const [error, setError] = createSignal("")
    const [busy, setBusy] = createSignal("")
    let refresh = () => {}
    createEffect(() => {
      const session = props.session
      const sessionID = session.id
      setSnapshot(undefined)
      setError("")
      refresh = () => {}
      if (!props.active || session.pending) return
      if (!session.server.connected) {
        setError("服务器未连接")
        return
      }
      const api = session.server.client.rpc(RouterKitRpc)
      const options = { location: { directory: session.directory } }
      let alive = true,
        seq = 0,
        timer
      const load = async () => {
        const request = ++seq
        try {
          const next = await api.getSessionStatus({ sessionID }, options)
          if (!alive || request !== seq) return
          setSnapshot(next)
          setError("")
        } catch (e) {
          if (alive && request === seq) setError(String(e.message ?? e))
        }
      }
      refresh = load
      const off = api.events?.on("sessionChanged", (event) => {
        if (event.data?.sessionID !== sessionID || timer) return
        timer = setTimeout(() => {
          timer = undefined
          void load()
        }, 150)
      })
      void load()
      // 有在途工作才校准耗时和超预算提示，空闲会话只响应事件。
      const tick = setInterval(() => {
        if (active().length) void load()
      }, 15000)
      onCleanup(() => {
        alive = false
        clearInterval(tick)
        clearTimeout(timer)
        off?.()
      })
    })
    const displayed = () => visibleTasks(snapshot()?.tasks)
    const active = () => (snapshot()?.tasks || []).filter(inFlight)
    const title = () => {
      if (error()) return "Router · 未连接"
      const d = snapshot()?.decision
      const label = props.compact ? d?.tier || "Router" : d ? describeDecision(d) : "Router"
      const count = active().length
      return !props.compact && count ? `${label} · ${count} 在途` : label
    }
    const notices = () => (snapshot()?.notices || []).filter((n) => n.text?.startsWith("主模型不可用："))
    function show() {
      const session = props.session,
        sessionID = session.id
      const api = session.server.client.rpc(RouterKitRpc)
      const options = { location: { directory: session.directory } }
      const act = async (key, fn) => {
        if (busy()) return
        setBusy(key)
        try {
          await fn()
          await refresh()
        } catch (e) {
          ctx.toast.show({ title: "操作未完成", description: String(e.message ?? e), variant: "error" })
        } finally {
          setBusy("")
        }
      }
      void refresh()
      ctx.dialogs.open((dialog) => (
        <ui.Dialog
          title="Router · 当前会话"
          size="fit"
          footer={
            <>
              <ui.Button onClick={() => void refresh()}>刷新</ui.Button>
              <ui.Button
                onClick={() => {
                  dialog.close()
                  ctx.layout.settings("router-kit-t")
                }}
              >
                打开设置
              </ui.Button>
            </>
          }
        >
          <div
            style={{
              "max-height": "60vh",
              width: "min(510px, 76vw)",
              "box-sizing": "border-box",
              overflow: "auto",
              padding: "0 20px 16px",
              "overflow-wrap": "anywhere",
              "line-height": "1.6",
            }}
          >
            <Show when={error()}>
              <p role="alert">快照读取失败，显示上次结果。</p>
            </Show>
            <Show when={snapshot()?.decision} fallback={<p>本轮尚未返回判定。使用 Default 启用自动选档。</p>}>
              {(d) => (
                <>
                  <strong>{describeDecision(d())}</strong> · 第 {d().turn} 轮 · {d().ms} ms
                  <p>
                    请求模型：{d().model} · {d().judge ? `判官：${d().judge}` : "本轮未调用判官"}
                  </p>
                </>
              )}
            </Show>
            <Show when={snapshot() && !displayed().length && !notices().length}>
              <p style={{ opacity: 0.75, "margin-top": "12px" }}>当前没有编排任务。</p>
            </Show>
            <Show when={displayed().length}>
              <h3>编排任务</h3>
              <For each={displayed()}>
                {(t) => (
                  <div style={{ padding: "8px 0" }}>
                    <strong>{taskState(t)}</strong> · {t.label} · {t.agent}{" "}
                    {t.ageMs ? `· ${Math.floor(t.ageMs / 1000)} 秒` : ""}
                    <Show when={stoppable(t)}>
                      <ui.Button
                        size="small"
                        disabled={!!busy()}
                        onClick={() =>
                          void act(t.childID, async () => {
                            if (
                              await ctx.dialogs.confirm({
                                title: `停止 ${t.label}？`,
                                description: "仅停止当前子任务，不撤销已有改动。",
                                confirm: "停止任务",
                              })
                            )
                              await api.stopWorker({ sessionID, childID: t.childID }, options)
                          })
                        }
                      >
                        停止任务
                      </ui.Button>
                    </Show>
                  </div>
                )}
              </For>
              <Show when={snapshot()?.ledger}>
                <ui.Button size="small" onClick={() => ctx.system.copy(snapshot().ledger)}>
                  复制账本路径
                </ui.Button>
              </Show>
            </Show>
            <For each={notices()}>
              {(n) => (
                <p>
                  {clock(n.at)} · {n.text}
                </p>
              )}
            </For>
            <For each={(snapshot()?.issues || []).slice(0, 2)}>
              {(issue) => (
                <div style={{ "margin-top": "10px", "white-space": "normal" }}>
                  <strong>{issue.title || "提醒"}</strong>
                  <Show when={issue.action?.trim()}>
                    {(action) => <div style={{ opacity: 0.8 }}>建议：{action()}</div>}
                  </Show>
                </div>
              )}
            </For>
          </div>
        </ui.Dialog>
      ))
    }
    return (
      <ui.Button size="small" variant="ghost" onClick={show}>
        {title()}
      </ui.Button>
    )
  }
  ctx.add(Slot, {
    at: "session.header",
    order: 10,
    render: (input) => <Entry session={input.session} active={input.active} compact={input.compact} />,
  })
}
