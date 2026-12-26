/**
 * 安装器的回归（bin/install.mjs）。
 *
 * 被测的是安装器**现在**真正做的事，别的都不测了：
 *   1. 把包内 plugin 文件复制进 <config>/router-kit-t，并写一份平铺 exports 的 package.json
 *   2. 把 agents/ 与 commands/ 下的 *.md 复制进 <config>/agents、<config>/commands
 *   3. 在 opencode.jsonc 的顶层 plugins 数组里登记 "./router-kit-t"，改动前落一份 .bak-<时间戳>
 *   4. 已登记则跳过（幂等）：配置一个字节不变、不再产生备份
 *   5. --dry-run 只打印计划，不落盘
 *
 * data/ 初始化与 judge.json / models.json 的导入分支已经整条删掉（配置真相源是插件 storage），
 * 所以这里一条都不测它们；取而代之的是上面五条真实行为。
 *
 * 沙箱：每个用例自建 OPENCODE_CONFIG_DIR，真实 ~/.config/opencode 一个字节都不碰。安装器是独立
 * CLI，所以用 spawnSync 起子进程，只观察磁盘结果与 stdout。
 */
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { after, test } from "node:test"
import { fileURLToPath } from "node:url"

const INSTALL = fileURLToPath(new URL("../bin/install.mjs", import.meta.url))
const PKG_ROOT = join(dirname(INSTALL), "..")
const PKG = JSON.parse(readFileSync(join(PKG_ROOT, "package.json"), "utf8"))

const base = mkdtempSync(join(tmpdir(), "rkt-install-"))
let caseSeq = 0

function makeConfigDir(name) {
  const dir = join(base, `${++caseSeq}-${name}`)
  mkdirSync(dir, { recursive: true })
  return dir
}

/** 在沙箱里跑一次安装器；返回 { status, stdout, stderr }。 */
function runInstall(configDir, args = []) {
  const env = { ...process.env, OPENCODE_CONFIG_DIR: configDir }
  const res = spawnSync(process.execPath, [INSTALL, ...args], { env, encoding: "utf8", timeout: 60_000 })
  return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "" }
}

const listMd = (dir) =>
  existsSync(dir)
    ? readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".md"))
        .map((entry) => entry.name)
        .sort()
    : []

function runBin(configDir, name, ...args) {
  return spawnSync(process.execPath, [join(PKG_ROOT, 'bin', name + '.mjs'), ...args], {
    env: { ...process.env, OPENCODE_CONFIG_DIR: configDir }, encoding: 'utf8',
  })
}

const scout = "agents/rt-scout.md"
const original = "旧版 scout"
const hash = createHash("sha256").update(original).digest("hex")

function scoutSandbox() {
  const dir = makeConfigDir("retired-scout")
  const file = join(dir, scout)
  const manifest = join(dir, "router-kit-t", ".installed.json")
  const entries = () => JSON.parse(readFileSync(manifest, "utf8"))
  function run(name, status = 0) {
    const res = runBin(dir, name)
    assert.equal(res.status, status, res.stderr || res.stdout)
    return res.stdout + res.stderr
  }
  function installOld(entry = { hash }) {
    run("install")
    writeFileSync(file, original)
    writeFileSync(manifest, JSON.stringify({ ...entries(), [scout]: entry }))
  }
  return { dir, file, entries, run, installOld }
}

test("退役 scout：新装只有四个 agent，清单不接管 scout", () => {
  const { dir, entries, run } = scoutSandbox()
  run("install")
  assert.deepEqual(listMd(join(dir, "agents")), ["router.md", "rt-advisor.md", "rt-builder.md", "rt-verifier.md"])
  assert.equal(Object.hasOwn(entries(), scout), false)
})

test("退役 scout：升级保留旧文件和归属，卸载删除未改动文件", () => {
  const { file, entries, run, installOld } = scoutSandbox()
  installOld()
  run("install")
  assert.equal(readFileSync(file, "utf8"), original)
  assert.deepEqual(entries()[scout], { hash })
  run("uninstall")
  assert.equal(existsSync(file), false)
})

test("退役 scout：升级保留 restore，卸载还原备份", () => {
  const { dir, file, entries, run, installOld } = scoutSandbox()
  const entry = { hash, restore: "router-kit-t-files-backup-123" }
  installOld(entry)
  const backup = join(dir, entry.restore, scout)
  mkdirSync(dirname(backup), { recursive: true })
  writeFileSync(backup, "安装前的原件")
  run("install")
  assert.deepEqual(entries()[scout], entry)
  run("uninstall")
  assert.equal(readFileSync(file, "utf8"), "安装前的原件")
})

test("退役 scout：备份缺失时卸载报错并保留文件", () => {
  const { file, run, installOld } = scoutSandbox()
  installOld({ hash, restore: "router-kit-t-files-backup-123" })
  assert.match(run("uninstall", 1), /找不到原始备份/)
  assert.equal(readFileSync(file, "utf8"), original)
})

test("退役 scout：升级不刷新旧 hash，卸载保留用户改动并提示", () => {
  const { file, entries, run, installOld } = scoutSandbox()
  installOld()
  writeFileSync(file, "用户改动")
  run("install")
  assert.equal(readFileSync(file, "utf8"), "用户改动")
  assert.equal(entries()[scout].hash, hash)
  assert.ok(run("uninstall").includes(`保留 ${scout}（安装后有改动）`))
  assert.equal(readFileSync(file, "utf8"), "用户改动")
})

test("退役 scout：无归属的同名文件不接管也不删除", () => {
  const { file, entries, run } = scoutSandbox()
  mkdirSync(dirname(file))
  writeFileSync(file, "用户自建")
  run("install")
  assert.equal(readFileSync(file, "utf8"), "用户自建")
  assert.equal(Object.hasOwn(entries(), scout), false)
  run("uninstall")
  assert.equal(readFileSync(file, "utf8"), "用户自建")
})

test("退役 scout：已删除文件卸载时跳过", () => {
  const { file, run, installOld } = scoutSandbox()
  installOld()
  rmSync(file)
  run("uninstall")
  assert.equal(existsSync(file), false)
})

test("退役 scout：即使链接目标内容匹配也保留链接并提示", (t) => {
  const { dir, file, run, installOld } = scoutSandbox()
  installOld()
  const target = join(dir, "target.md")
  writeFileSync(target, original)
  rmSync(file)
  try {
    symlinkSync(target, file, "file")
  } catch (error) {
    if (!["EPERM", "EACCES", "UNKNOWN"].includes(error.code)) throw error
    return t.skip(error.code)
  }
  assert.match(run("uninstall"), /保留 agents\/rt-scout\.md.*链接/)
  assert.ok(lstatSync(file).isSymbolicLink())
  assert.equal(readFileSync(target, "utf8"), original)
})

test('plan-skill：预演、安装、体检、冲突恢复及用户修改保留', () => {
  const dir = makeConfigDir('plan-skill')
  const target = join(dir, 'skills', 'router-kit-t-plan', 'SKILL.md')
  assert.equal(runInstall(dir, ['--dry-run']).status, 0)
  assert.equal(existsSync(target), false)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, '用户原有技能')
  assert.equal(runInstall(dir).status, 0)
  assert.match(readFileSync(target, 'utf8'), /router-kit-t-plan/)
  assert.equal(runInstall(dir).status, 0)
  assert.equal(runBin(dir, 'verify').status, 0)
  rmSync(target)
  assert.equal(runBin(dir, 'verify').status, 1)
  assert.equal(runInstall(dir).status, 0)
  assert.equal(runBin(dir, 'uninstall').status, 0)
  assert.equal(readFileSync(target, 'utf8'), '用户原有技能')
  assert.equal(runInstall(dir).status, 0)
  writeFileSync(target, '安装后用户修改')
  assert.equal(runBin(dir, 'uninstall').status, 0)
  assert.equal(readFileSync(target, 'utf8'), '安装后用户修改')
})

test('UX：体检只认顶层登记，安装与体检识别一致', () => {
  const dir = makeConfigDir('verify')
  assert.equal(runInstall(dir).status, 0)
  const config = join(dir, 'opencode.jsonc')
  writeFileSync(config, '{"plugins":[],"other":"./router-kit-t"}')
  assert.equal(runBin(dir,'verify').status, 1)
  writeFileSync(config, '{"plugins":["router-kit-t"]}')
  assert.equal(runBin(dir,'verify').status, 0)
})

test('UX：同名文件可恢复，安装后改动及用户新增文件在卸载后仍在', () => {
  const dir = makeConfigDir('custom')
  mkdirSync(join(dir,'agents'))
  const file = join(dir,'agents','router.md')
  const custom = join(dir,'commands','fanout.md')
  const extra = join(dir,'router-kit-t','mine.txt')
  writeFileSync(file,'start-here')
  assert.equal(runInstall(dir).status, 0)
  assert.equal(runInstall(dir).status, 0)
  writeFileSync(custom,'# router-kit-t\nmy fanout')
  writeFileSync(extra,'mine')
  assert.equal(runBin(dir,'uninstall').status,0)
  assert.equal(readFileSync(file,'utf8'),'start-here')
  assert.equal(readFileSync(custom,'utf8'),'# router-kit-t\nmy fanout')
  assert.equal(readFileSync(extra,'utf8'),'mine')
})

const backupsIn = (configDir) =>
  readdirSync(configDir)
    .filter((name) => /^opencode\.jsonc?\.bak-\d+$/.test(name))
    .sort()

after(() => {
  rmSync(base, { recursive: true, force: true })
})

/* ---------------------------------------------------------------------------------------------
 * 1. 干净目标：插件文件 / agents / commands / package.json 全部到位，配置登记一条
 * ------------------------------------------------------------------------------------------- */
test("干净目标：复制插件与 agents/commands，配置登记 \"./router-kit-t\"，无需备份", () => {
  const configDir = makeConfigDir("clean")
  const pkgTarget = join(configDir, "router-kit-t")

  const res = runInstall(configDir)
  assert.equal(res.status, 0, res.stderr || res.stdout)

  // 插件文件：与包内 plugin/ 同名同内容
  for (const name of ["router-kit-t.js", "rpc.js", "config-storage.js", "diagnostics.js", "gui-experimental.cjs", "gui/plugin.toml", "gui/init.js"]) {
    const installed = join(pkgTarget, name)
    assert.ok(existsSync(installed), `${name} 未复制到 ${pkgTarget}`)
    assert.equal(
      readFileSync(installed, "utf8"),
      readFileSync(join(PKG_ROOT, "plugin", name), "utf8"),
      `${name} 与包内文件不一致`,
    )
  }

  // package.json：平铺 exports（目标目录是平铺的，不是包的 plugin/ 子目录）
  const targetPkg = JSON.parse(readFileSync(join(pkgTarget, "package.json"), "utf8"))
  assert.equal(targetPkg.name, PKG.name)
  assert.equal(targetPkg.version, PKG.version, "版本号跟包走")
  assert.equal(targetPkg.type, "module")
  assert.deepEqual(targetPkg.exports, {
    ".": "./router-kit-t.js",
    "./rpc": "./rpc.js",
    "./gui-experimental": "./gui/plugin.toml",
  })

  // agents / commands：源目录里的每一个 *.md 都在
  assert.deepEqual(listMd(join(configDir, "agents")), listMd(join(PKG_ROOT, "agents")))
  assert.ok(listMd(join(configDir, "agents")).length > 0, "agents/ 不该是空的")
  assert.deepEqual(listMd(join(configDir, "commands")), listMd(join(PKG_ROOT, "commands")))
  assert.ok(listMd(join(configDir, "commands")).length > 0, "commands/ 不该是空的")

  // 配置：新建的 opencode.jsonc 里就一条插件
  const configFile = join(configDir, "opencode.jsonc")
  const config = JSON.parse(readFileSync(configFile, "utf8"))
  assert.deepEqual(config, { plugins: ["./router-kit-t"] })
  assert.deepEqual(backupsIn(configDir), [], "没有旧配置就不该产生备份")

  assert.match(res.stdout, /已安装到/)
  assert.match(res.stdout, /已登记/)
  assert.doesNotMatch(res.stdout, /judge\.json|models\.json|\bdata\b/, "安装器不该再提数据文件")
})

/* ---------------------------------------------------------------------------------------------
 * 2. 已有配置未登记：追加一条，改前生成 .bak-<时间戳>，注释与其它条目原样保留
 * ------------------------------------------------------------------------------------------- */
test("已有 opencode.jsonc：追加登记、保留注释与其它条目，改前生成 .bak-<时间戳>", () => {
  const configDir = makeConfigDir("existing-config")
  const configFile = join(configDir, "opencode.jsonc")
  const original = [
    "{",
    "  // 我自己的注释，安装器不许动",
    '  "plugins": ["./other-plugin"],',
    '  "model": "example/deepseek-v4-pro"',
    "}",
    "",
  ].join("\n")
  writeFileSync(configFile, original, "utf8")

  const before = Date.now()
  const res = runInstall(configDir)
  assert.equal(res.status, 0, res.stderr || res.stdout)

  const after = readFileSync(configFile, "utf8")
  assert.match(after, /"\.\/router-kit-t"/, "新条目没写进去")
  assert.ok(after.includes('./other-plugin'), "已有条目被弄丢了")
  assert.ok(after.includes("// 我自己的注释，安装器不许动"), "注释被弄丢了")
  assert.ok(after.includes('"model": "example/deepseek-v4-pro"'), "其它键被弄丢了")

  // 备份：文件名带时间戳，内容就是改前那份，一个字节不差
  const backups = backupsIn(configDir)
  assert.equal(backups.length, 1, `应恰有一份备份，实际：${readdirSync(configDir).join(", ")}`)
  const backupPath = join(configDir, backups[0])
  assert.equal(readFileSync(backupPath, "utf8"), original, "备份内容必须等于改前的文件")
  const stamp = Number(backups[0].match(/-(\d+)$/)[1])
  assert.ok(stamp >= before - 1000 && stamp <= Date.now() + 1000, `备份时间戳不合理：${backups[0]}`)
  assert.match(res.stdout, /备份/)
})

/* ---------------------------------------------------------------------------------------------
 * 3. 已登记：第二次安装不再改配置，也不再产生备份（幂等）
 * ------------------------------------------------------------------------------------------- */
test("幂等：已登记则跳过配置改动，配置内容与备份数量都不变", () => {
  const configDir = makeConfigDir("idempotent")
  const configFile = join(configDir, "opencode.jsonc")
  writeFileSync(configFile, JSON.stringify({ plugins: ["./other-plugin"] }, null, 2) + "\n", "utf8")

  const first = runInstall(configDir)
  assert.equal(first.status, 0, first.stderr || first.stdout)
  const afterFirst = readFileSync(configFile, "utf8")
  const backupsAfterFirst = backupsIn(configDir)
  assert.equal(backupsAfterFirst.length, 1)
  const mtimeAfterFirst = statSync(configFile).mtimeMs

  const second = runInstall(configDir)
  assert.equal(second.status, 0, second.stderr || second.stdout)
  assert.equal(readFileSync(configFile, "utf8"), afterFirst, "第二次安装改写了配置")
  assert.equal(statSync(configFile).mtimeMs, mtimeAfterFirst, "第二次安装重写了配置文件")
  assert.deepEqual(backupsIn(configDir), backupsAfterFirst, "已登记时不该再产生备份")
  assert.match(second.stdout, /已登记到 .* — 无需改动/, "已登记时应报告「无需改动」")
})

/* ---------------------------------------------------------------------------------------------
 * 4. --dry-run：打印计划，一个文件都不写
 * ------------------------------------------------------------------------------------------- */
test("--dry-run：打印计划但不落盘", () => {
  const configDir = makeConfigDir("dry-run")
  const pkgTarget = join(configDir, "router-kit-t")

  const res = runInstall(configDir, ["--dry-run"])
  assert.equal(res.status, 0, res.stderr || res.stdout)
  assert.match(res.stdout, /\[dry-run\]/)
  assert.match(res.stdout, /复制插件/)
  assert.match(res.stdout, /未写任何文件/)
  assert.equal(existsSync(pkgTarget), false, "dry-run 创建了插件目录")
  assert.equal(existsSync(join(configDir, "agents")), false, "dry-run 复制了 agents")
  assert.equal(existsSync(join(configDir, "commands")), false, "dry-run 复制了 commands")
  assert.equal(existsSync(join(configDir, "opencode.jsonc")), false, "dry-run 写了配置")
})

/* ---------------------------------------------------------------------------------------------
 * 5. 配置目录不存在：报错退出，不自作主张造目录树
 * ------------------------------------------------------------------------------------------- */
test("配置目录不存在：安装失败退出，不创建目录树", () => {
  const configDir = join(base, `${++caseSeq}-missing-config`, "opencode")

  const res = runInstall(configDir)
  assert.equal(res.status, 1, "配置目录不存在应以非零码退出")
  assert.match(res.stderr, /安装失败/)
  assert.match(res.stderr, /OPENCODE_CONFIG_DIR/)
  assert.equal(existsSync(configDir), false, "安装器造了配置目录树")
})

/* ---------------------------------------------------------------------------------------------
 * 6. 只有 opencode.json（没有 .jsonc）：登记进 json 那份，不新造 jsonc
 * ------------------------------------------------------------------------------------------- */
test("只有 opencode.json：登记进已有那份 json，不另造 jsonc", () => {
  const configDir = makeConfigDir("json-only")
  const jsonFile = join(configDir, "opencode.json")
  writeFileSync(jsonFile, JSON.stringify({ plugins: [] }, null, 2) + "\n", "utf8")

  const res = runInstall(configDir)
  assert.equal(res.status, 0, res.stderr || res.stdout)

  assert.equal(existsSync(join(configDir, "opencode.jsonc")), false, "不该另造 opencode.jsonc")
  const config = JSON.parse(readFileSync(jsonFile, "utf8"))
  assert.deepEqual(config.plugins, ["./router-kit-t"], "条目没进 json 那份")
  assert.deepEqual(backupsIn(configDir).length, 1, "改前应留一份备份")
})

function linkSandbox(t) {
  const home = makeConfigDir("link-home")
  const config = join(home, "config")
  const shared = join(home, ".agents", "skills")
  const skill = join(shared, "router-kit-t-plan", "SKILL.md")
  mkdirSync(shared, { recursive: true })
  function link(target, dest, type = process.platform === "win32" ? "junction" : "dir") {
    mkdirSync(dirname(dest), { recursive: true })
    try {
      symlinkSync(target, dest, type)
      return true
    } catch (error) {
      if (!["EPERM", "EACCES", "UNKNOWN"].includes(error.code)) throw error
      t.skip(error.code)
      return false
    }
  }
  function run(name, status = 0, ...args) {
    const res = spawnSync(process.execPath, [join(PKG_ROOT, "bin", `${name}.mjs`), ...args], {
      env: { ...process.env, HOME: home, USERPROFILE: home, OPENCODE_CONFIG_DIR: config },
      encoding: "utf8", timeout: 60_000,
    })
    assert.equal(res.status, status, res.stderr || res.stdout)
    if (status === 1) assert.match(res.stderr + res.stdout, /遇到链接，未操作/)
  }
  return { home, config, shared, skill, link, run }
}

// 不跟随链接，分别比对链接本身和沙箱里的实际目标。
function snapshot(dir) {
  return readdirSync(dir).sort().map((name) => {
    const path = join(dir, name)
    const stat = lstatSync(path)
    if (stat.isSymbolicLink()) return [name, "link", readlinkSync(path)]
    return [name, stat.isDirectory() ? snapshot(path) : readFileSync(path)]
  })
}

test("共享 skills：预演、重复安装、体检和卸载恢复", (t) => {
  const { home, config, shared, skill, link, run } = linkSandbox(t)
  const skills = join(config, "skills")
  if (!link(shared, skills)) return
  mkdirSync(dirname(skill))
  writeFileSync(skill, "用户原有技能")
  const before = snapshot(home)
  run("install", 0, "--dry-run")
  assert.deepEqual(snapshot(home), before)
  run("install")
  assert.deepEqual(readFileSync(skill), readFileSync(join(PKG_ROOT, "skills/router-kit-t-plan/SKILL.md")))
  const backups = () => readdirSync(config).filter((name) => name.startsWith("router-kit-t-files-backup-"))
  const first = backups()
  assert.equal(first.length, 1)
  run("install")
  assert.deepEqual(backups(), first)
  run("verify")
  run("uninstall")
  assert.equal(readFileSync(skill, "utf8"), "用户原有技能")
  assert.ok(lstatSync(skills).isSymbolicLink())
})

for (const edited of [false, true]) {
  test(`共享 skills：卸载${edited ? "保留用户修改" : "删除新装技能"}`, (t) => {
    const { config, shared, skill, link, run } = linkSandbox(t)
    if (!link(shared, join(config, "skills"))) return
    run("install")
    assert.ok(existsSync(skill))
    if (edited) writeFileSync(skill, "用户修改")
    run("uninstall")
    if (edited) assert.equal(readFileSync(skill, "utf8"), "用户修改")
    else assert.equal(existsSync(skill), false)
  })
}

for (const rel of ["skills", "skills/router-kit-t-plan", "skills/router-kit-t-plan/SKILL.md", "agents", ""]) {
  test(`安装和卸载拒绝链接：${rel || "配置根"}`, (t) => {
    const { home, config, link, run } = linkSandbox(t)
    const target = join(home, "other")
    if (rel.endsWith(".md")) {
      writeFileSync(target, "用户原有技能")
      if (!link(target, join(config, rel), "file")) return
    } else {
      mkdirSync(target)
      writeFileSync(join(target, "keep"), "保留")
      if (!link(target, join(config, rel))) return
    }
    writeFileSync(join(config, "opencode.jsonc"), '{}')
    const before = snapshot(home)
    for (const name of ["install", "uninstall"]) {
      run(name, 1)
      assert.deepEqual(snapshot(home), before)
    }
  })
}
