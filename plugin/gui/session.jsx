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
const running = (t) => ["执行中", "派发中", "超预算，未确认停止"].includes(t.state)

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
    const visibleTasks = () => snapshot()?.tasks.filter((t) => t.state !== "待确认") ?? []
    const active = () => visibleTasks().filter(running)
    const title = () => {
      if (error()) return "Router · 未连接"
      const d = snapshot()?.decision
      const label = props.compact ? d?.tier || "Router" : d ? describeDecision(d) : "Router"
      const warning = snapshot()?.tasks.find((t) => t.state === "空回复" || t.state.startsWith("超预算"))
      const unread = snapshot()?.notices?.[0]
      return [
        label,
        warning ? warning.state.split("，")[0] : active().length ? `${active().length} 在途` : "",
        unread && /空回复|未确认停止|重启失败|无法自动重启/.test(unread.text) && !warning ? "有提醒" : "",
      ]
        .filter(Boolean)
        .join(" · ")
    }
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
              <p role="alert">快照读取失败，显示上次结果：{error()}</p>
            </Show>
            <Show when={snapshot()?.decision} fallback={<p>本轮尚未返回判定。使用 Default 启用自动选档。</p>}>
              {(d) => (
                <>
                  <strong>{describeDecision(d())}</strong> · 第 {d().turn} 轮 · {d().ms} ms
                  <p>
                    请求模型：{d().model} · {d().judge ? `判官：${d().judge}（${d().path}）` : "本轮未调用判官"}{" "}
                    {d().why}
                  </p>
                </>
              )}
            </Show>
            <Show when={snapshot() && !visibleTasks().length && !snapshot().notices.length}>
              <p style={{ opacity: 0.75, "margin-top": "12px" }}>当前没有编排任务。</p>
            </Show>
            <Show when={visibleTasks().length}>
              <h3>编排任务</h3>
              <For each={visibleTasks()}>
                {(t) => (
                  <div style={{ padding: "8px 0" }}>
                    <strong>{t.state}</strong> · {t.label} · {t.agent}{" "}
                    {t.ageMs ? `· ${Math.floor(t.ageMs / 1000)} 秒` : ""}
                    <Show when={t.progress}>
                      <p>{t.progress}</p>
                    </Show>
                    <Show when={t.childID && running(t)}>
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
            <For each={snapshot()?.notices}>
              {(n) => (
                <p>
                  {clock(n.at)} · {n.text}
                </p>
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
