import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { build } from "vite"

test("交付的 GUI 与当前 Solid 源码和 RPC 契约一致", async () => {
  const root = fileURLToPath(new URL("../plugin/", import.meta.url))
  const result = await build({ root, configLoader: "runner", logLevel: "error", build: { write: false } })
  const chunk = [result]
    .flat()
    .flatMap((r) => r.output)
    .find((f) => f.fileName === "gui-experimental.cjs")
  assert.ok(chunk, "没有生成 GUI bundle")
  const actual = readFileSync(new URL("../plugin/gui-experimental.cjs", import.meta.url), "utf8")
  assert.ok(
    actual.replaceAll("\r\n", "\n") === chunk.code.replaceAll("\r\n", "\n"),
    "运行 npm run build:gui 同步发布包",
  )
})
