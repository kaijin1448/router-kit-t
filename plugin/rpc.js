import { Rpc } from "@opencode/plugin/rpc"

/** The judge config keeps exactly these fields after `normalizeConfig`; `patch` reuses the shape. */
const settingsProperties = {
  baseUrl: { type: "string" },
  model: { type: "string" },
  keyEnv: { type: "string" },
  timeoutMs: { type: "number" },
  gateMode: { type: "string", enum: ["enforce", "observe"] },
  upstreamMinutes: { type: "number" },
  maxTokens: { type: "number" },
  maxParallel: { anyOf: [{ type: "number" }, { type: "null" }] },
  aggressive: { type: "boolean" },
}

const settingsSchema = {
  type: "object",
  properties: settingsProperties,
  additionalProperties: false,
}

/**
 * 输出侧的 settings：`normalizeConfig` 恒返回这九个键，契约就把它们写成必填。
 * patch 侧不能带 required —— GUI 每次只传改动的字段（`save({ timeoutMs })`），
 * 给 patch 加必填会让逐字段保存整条失败。所以两份分开：输入宽、输出严。
 */
const settingsOutputSchema = {
  type: "object",
  properties: settingsProperties,
  required: [
    "baseUrl",
    "model",
    "keyEnv",
    "timeoutMs",
    "gateMode",
    "upstreamMinutes",
    "maxTokens",
    "maxParallel",
    "aggressive",
  ],
  additionalProperties: false,
}

const migrationSchema = {
  type: "object",
  properties: {
    status: { type: "string", enum: ["done", "unknown", "skipped", "failed"] },
    message: { type: "string" },
  },
  required: ["status"],
  additionalProperties: false,
}

const modelSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    name: { type: "string" },
    providerID: { type: "string" },
    providerName: { type: "string" },
    source: { type: "string", enum: ["runtime", "config"] },
    supportsTools: { type: "boolean" },
    variants: { type: "array", items: { type: "string" } },
  },
  required: ["id", "name", "providerID", "providerName", "source", "variants"],
  additionalProperties: false,
}

const logEntrySchema = {
  type: "object",
  properties: {
    time: { type: "string" },
    level: { type: "string" },
    event: { type: "string" },
    message: { type: "string" },
  },
  required: ["time", "level", "event", "message"],
  additionalProperties: false,
}

const effectiveJudgeSchema = {
  type: "object",
  properties: {
    mode: { type: "string", enum: ["follow", "fixed"] },
    modelID: { type: "string" },
    modelName: { type: "string" },
    providerName: { type: "string" },
  },
  required: ["mode"],
  additionalProperties: false,
}

const lastDecisionSchema = {
  type: "object",
  properties: {
    at: { type: "number" },
    tier: { type: "string" },
    source: { type: "string" },
    rawTier: { type: "string" },
    turn: { type: "number" },
    model: { type: "string" },
    judge: { type: "string" },
    path: { type: "string" },
    why: { type: "string" },
    ms: { type: "number" },
  },
  additionalProperties: false,
}

const string = { type: "string" }
const number = { type: "number" }
const array = (items) => ({ type: "array", items })
const dictionary = (additionalProperties) => ({ type: "object", additionalProperties })
const object = (properties, required = Object.keys(properties)) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
})
const roleDetails = {
  chains: dictionary(array(string)),
  bindings: dictionary(string),
  bindingRefs: dictionary(object({ providerID: string, id: string }, ["providerID", "id"])),
  workerVariants: dictionary(string),
  modes: dictionary(string),
  commonFallback: string,
  roleStates: dictionary(object({ state: string, reason: string })),
}
const session = { sessionID: string }
const issue = object(
  {
    kind: string,
    effect: string,
    title: string,
    action: string,
    tool: string,
    target: string,
    callID: string,
    turn: number,
    at: number,
    detail: string,
    resolvedAt: number,
    recoveredBy: string,
  },
  ["kind", "effect", "title", "action", "tool", "turn", "at", "detail", "callID", "target"],
)
const ok = object({ ok: { type: "boolean" } })

export const RouterKitRpc = Rpc.define({
  id: "router-kit-t",
  methods: {
    ping: {
      input: { type: "object", properties: {}, additionalProperties: false },
      output: {
        type: "object",
        properties: { ok: { type: "boolean" } },
        required: ["ok"],
        additionalProperties: false,
      },
    },
    getSettings: {
      input: { type: "object", properties: {}, additionalProperties: false },
      output: {
        type: "object",
        properties: {
          settings: settingsOutputSchema,
          schemaVersion: { type: "number" },
          migration: migrationSchema,
          savedAt: { type: "number" },
        },
        required: ["settings", "schemaVersion", "migration"],
        additionalProperties: false,
      },
    },
    updateSettings: {
      input: {
        type: "object",
        properties: { patch: settingsSchema },
        required: ["patch"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { settings: settingsOutputSchema, savedAt: { type: "number" } },
        required: ["settings", "savedAt"],
        additionalProperties: false,
      },
    },
    getModelMap: {
      input: { type: "object", properties: {}, additionalProperties: false },
      output: {
        type: "object",
        properties: {
          ...roleDetails,
          path: { type: "string" },
          roles: {
            type: "object",
            additionalProperties: {
              type: "object",
              properties: { primary: { type: "string" }, fallback: { type: "string" } },
              required: ["primary", "fallback"],
              additionalProperties: false,
            },
          },
        },
        required: ["path", "roles"],
        additionalProperties: false,
      },
    },
    updateModelMap: {
      input: {
        type: "object",
        properties: {
          commonFallback: string,
          workerVariants: dictionary(string),
          roles: {
            type: "object",
            additionalProperties: {
              type: "object",
              properties: { primary: string, fallback: string, tail: array(string) },
              minProperties: 1,
              additionalProperties: false,
            },
          },
        },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ...roleDetails,
          path: { type: "string" },
          roles: {
            type: "object",
            additionalProperties: {
              type: "object",
              properties: { primary: { type: "string" }, fallback: { type: "string" } },
              required: ["primary", "fallback"],
              additionalProperties: false,
            },
          },
        },
        required: ["path", "roles", ...Object.keys(roleDetails)],
        additionalProperties: false,
      },
    },
    getSessionStatus: {
      input: object(session),
      output: object(
        {
          turn: number,
          decision: lastDecisionSchema,
          issues: array(issue),
          notices: array(object({ text: string, at: number })),
          tasks: array(
            object({
              label: string,
              agent: string,
              childID: string,
              state: string,
              ageMs: number,
              progress: string,
            }),
          ),
          ledger: string,
        },
        ["turn", "issues", "notices", "tasks", "ledger"],
      ),
    },
    resolveIssue: { input: object({ ...session, turn: number, callID: string }), output: ok },
    stopWorker: { input: object({ ...session, childID: string }), output: ok },
    testJudge: {
      input: object({ model: string }),
      output: object({ ok: { type: "boolean" }, model: string, path: string, ms: number, reason: string }),
    },
    listModels: {
      input: {
        type: "object",
        properties: { query: { type: "string" } },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { models: array(modelSchema), warnings: array(string), refreshedAt: number },
        required: ["models", "refreshedAt"],
        additionalProperties: false,
      },
    },
    getDiagnostics: {
      input: {
        type: "object",
        properties: { limit: { type: "number" } },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          effectiveJudge: effectiveJudgeSchema,
          version: string,
          logPath: string,
          judgeLogPath: string,
          gate: string,
          parallel: number,
          overrides: array(string),
          aggressive: { type: "boolean" },
          lastDecision: lastDecisionSchema,
          logs: { type: "array", items: logEntrySchema },
          migration: migrationSchema,
        },
        required: ["effectiveJudge", "logs", "migration"],
        additionalProperties: false,
      },
    },
    retryMigration: {
      input: { type: "object", properties: {}, additionalProperties: false },
      output: migrationSchema,
    },
    getDefaultAgent: {
      input: { type: "object", properties: {}, additionalProperties: false },
      output: {
        type: "object",
        properties: {
          value: { type: "string" },
          configPath: { type: "string" },
          available: { type: "array", items: { type: "string" } },
        },
        required: ["value", "configPath", "available"],
        additionalProperties: false,
      },
    },
    updateDefaultAgent: {
      input: {
        type: "object",
        properties: { value: { type: "string" } },
        required: ["value"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { value: { type: "string" }, configPath: { type: "string" }, backupPath: string },
        required: ["value", "configPath"],
        additionalProperties: false,
      },
    },
    refreshModels: {
      input: { type: "object", properties: {}, additionalProperties: false },
      output: {
        type: "object",
        properties: { models: array(modelSchema), warnings: array(string), refreshedAt: number },
        required: ["models", "refreshedAt"],
        additionalProperties: false,
      },
    },
  },
  events: {
    sessionChanged: { schema: object(session) },
    rolesChanged: { schema: ok },
    // 宿主读的是 `{ schema }` 这层（见 `opencode.goal` 的定义），直接写 schema 会让它取到
    // undefined 再去做 `"~standard" in undefined`，整个 register 抛错、RPC 变成 unavailable。
    state: {
      schema: {
        type: "object",
        properties: { settings: settingsOutputSchema, savedAt: { type: "number" } },
        required: ["settings", "savedAt"],
        additionalProperties: false,
      },
    },
    diagnostics: {
      schema: {
        type: "object",
        properties: { logs: { type: "array", items: logEntrySchema } },
        required: ["logs"],
        additionalProperties: false,
      },
    },
    modelsChanged: {
      schema: {
        type: "object",
        properties: { count: { type: "number" } },
        required: ["count"],
        additionalProperties: false,
      },
    },
  },
})
