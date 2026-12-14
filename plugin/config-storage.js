// 配置存储：ctx.storage 是唯一真相源 —— settings.v1 存判官配置，models.v1 存角色表。

/**
 * 角色表：只读 models.v1。storage 里没有就返回 null，调用方按空表处理（每个角色跟随会话模型）。
 */
export async function initRoleMapFromStorage(ctx, deps) {
  const { log, warnOnce } = deps
  try {
    const store = ctx?.storage
    if (!store?.get) {
      log("[roles] ctx.storage 不可用，本轮角色表为空")
      return null
    }
    const existing = await store.get("models.v1")
    if (existing?.roles && typeof existing.roles === "object") {
      log(`[roles] source=storage count=${Object.keys(existing.roles).length}`)
      return existing
    }
    log("[roles] source=default（storage 为空，角色表为空）")
    return null
  } catch (error) {
    warnOnce("roles-init", `角色表初始化失败，本轮角色表为空：${error?.message ?? error}`)
    return null
  }
}

/** 判官配置：只读 settings.v1，没有就返回 null 让调用方用内置默认值。 */
export async function initConfigFromStorage(ctx, deps) {
  const { normalizeConfig, log, warnOnce } = deps
  try {
    const store = ctx?.storage
    if (!store?.get) {
      log("[config] ctx.storage 不可用，本轮使用内置默认值")
      return null
    }
    const existing = await store.get("settings.v1")
    if (existing?.settings) {
      const cfg = normalizeConfig(existing.settings, "storage")
      log(`[config] source=storage model=${JSON.stringify(cfg.model ?? "")} timeoutMs=${cfg.timeoutMs} maxParallel=${cfg.maxParallel} aggressive=${cfg.aggressive}`)
      return cfg
    }
    log("[config] source=default（storage 为空，使用内置默认值）")
    return null
  } catch (error) {
    warnOnce("config-init", `配置初始化失败，使用内置默认值：${error?.message ?? error}`)
    return null
  }
}
