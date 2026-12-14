// 诊断环形缓冲：进程内、只读给 RPC 的 getDiagnostics 用。不写盘，进程没了就没了。
// 选 20 条是因为它只回答「刚才发生了什么」，不承担审计职责（审计看 router-kit-t.log）。
const CAPACITY = 20

/** 新→旧读取的底层顺序是旧→新压入；用 Array 当环，超出容量时从头丢最老的。 */
const buffer = []

export function recordDiagnostic(entry) {
  const raw = entry !== null && typeof entry === "object" ? entry : { message: entry }
  const level = typeof raw.level === "string" && raw.level ? raw.level : "info"
  const event = typeof raw.event === "string" ? raw.event : ""
  const message = typeof raw.message === "string" ? raw.message : String(raw.message ?? "")
  buffer.push({ time: new Date().toISOString(), level, event, message })
  if (buffer.length > CAPACITY) buffer.splice(0, buffer.length - CAPACITY)
}

/** 默认 20 条，新→旧。limit 非正数或非数字时退回默认值，不让调用方拿到空数组。 */
export function getDiagnostics(limit = 20) {
  const requested = Number(limit)
  const take = Number.isFinite(requested) && requested > 0 ? Math.min(Math.floor(requested), buffer.length) : Math.min(CAPACITY, buffer.length)
  return buffer.slice(buffer.length - take).reverse()
}

export function clearDiagnostics() {
  buffer.length = 0
}
