// 配置存储：ctx.storage 是唯一真相源 —— settings.v1 存判官配置，models.v1 存角色表。

export function rolePrimary(value) {
  const first = Array.isArray(value) ? value[0] : value
  return typeof first === "string" ? first.trim() : ""
}

/** 保留未知字段，旧数组只读第一项；返回原对象表示无需再次写盘。 */
export function migrateRoleConfig(config) {
  if (!config || typeof config !== "object") return config
  const { ["common" + "Fallback"]: retired, ...current } = config
  const roles = Object.fromEntries(Object.entries(config.roles ?? {}).map(([role, value]) => [role, rolePrimary(value)]))
  if (Object.hasOwn(roles, "rt-scout")) {
    const scoutRole = roles["rt-scout"]
    const builderRole = roles["rt-builder"]
    if (!builderRole || builderRole.toLowerCase() === "inherit") roles["rt-builder"] = scoutRole
    delete roles["rt-scout"]
  }
  const workerVariants = { ...(config.workerVariants ?? {}) }
  if (Object.hasOwn(workerVariants, "rt-scout")) {
    const scoutVariant = workerVariants["rt-scout"]
    if (!(typeof workerVariants["rt-builder"] === "string" && workerVariants["rt-builder"].trim()) && typeof scoutVariant === "string" && scoutVariant.trim()) workerVariants["rt-builder"] = scoutVariant
    delete workerVariants["rt-scout"]
  }
  const changed = Object.hasOwn(config, "commonFallback") || Object.values(config.roles ?? {}).some(value => value !== rolePrimary(value)) || Object.hasOwn(config.roles ?? {}, "rt-scout") || Object.hasOwn(config.workerVariants ?? {}, "rt-scout")
  return changed ? { ...current, roles, workerVariants } : config
}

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
      const migrated = migrateRoleConfig(existing)
      if (migrated !== existing && typeof store.set === "function") {
        try {
          await store.set("models.v1", migrated)
        } catch (error) {
          warnOnce("roles-migrate", `角色表迁移写入失败，本轮仍只使用主模型：${error?.message ?? error}`)
        }
      }
      return migrated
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
      log(`[config] source=storage model=${JSON.stringify(cfg.model ?? "")} timeoutMs=${cfg.timeoutMs} maxParallel=${cfg.maxParallel}`)
      return cfg
    }
    log("[config] source=default（storage 为空，使用内置默认值）")
    return null
  } catch (error) {
    warnOnce("config-init", `配置初始化失败，使用内置默认值：${error?.message ?? error}`)
    return null
  }
}
