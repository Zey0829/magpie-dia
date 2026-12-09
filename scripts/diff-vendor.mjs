// 差分测试：把我们的协议常量和另外两份独立逆向实现机械地对一遍。
// 目的不是「证明我们对」，是「让不一致自己冒出来」——任何一处差异都可能是 bug 信号。
// 用法：node scripts/diff-vendor.mjs [--json]
import fs from "node:fs"
import path from "node:path"

import { ALLOWED_TOOLS, ANTHROPIC_BETA, CLIENT_VERSION, MODELS, WATCHTOWER_LABEL } from "../src/constants.mjs"

// 参考副本不在本仓库内：用 DIA_REF_DIR 指过去，或放在仓库旁边的 .ref/ 下
const REF = process.env.DIA_REF_DIR || "./.ref"
const json = process.argv.includes("--json")
const rows = []
const add = (group, item, ours, theirs, source) => {
  const same = String(ours) === String(theirs)
  rows.push({ group, item, ours, theirs, source, same })
  return same
}

function readIfExists(p) {
  try {
    return fs.readFileSync(p, "utf8")
  } catch {
    return ""
  }
}

function quotesIn(text, startMarker, endMarker) {
  const start = text.indexOf(startMarker)
  if (start === -1) return []
  const end = text.indexOf(endMarker, start)
  const slice = text.slice(start, end === -1 ? start + 4000 : end)
  return [...slice.matchAll(/"([^"\\]{1,80})"/g)].map((m) => m[1])
}

const bridge = readIfExists(path.join(REF, "dia-bridge/src/dia-client.mjs"))
const bridgeTower = readIfExists(path.join(REF, "dia-bridge/src/watchtower.mjs"))
const pyConfig = readIfExists(path.join(REF, "dia2api/src/config.py"))
const pyTower = readIfExists(path.join(REF, "dia2api/src/watchtower.py"))

// ── 1. Watchtower label ────────────────────────────────────────────────
const bridgeLabel = /WATCHTOWER_LABEL\s*=\s*Buffer\.from\("([^"]+)"/.exec(bridgeTower)?.[1] || "(找不到)"
const pyLabel = /LABEL\s*=\s*b"([^"]+)"/.exec(pyTower)?.[1] || "(找不到)"
add("watchtower", "label（我们 vs dia-bridge）", WATCHTOWER_LABEL, bridgeLabel, "dia-bridge/src/watchtower.mjs")
add("watchtower", "label（我们 vs dia2api）", WATCHTOWER_LABEL, pyLabel, "dia2api/src/watchtower.py")

// ── 2. 工具白名单 ─────────────────────────────────────────────────────
const pyTools = quotesIn(pyConfig, "DIA_ALLOWED_TOOLS", ")")
const oursOnly = ALLOWED_TOOLS.filter((t) => pyTools.length > 0 && !pyTools.includes(t))
const theirsOnly = pyTools.filter((t) => t.includes("_") || /^[A-Z]/.test(t)).filter((t) => !ALLOWED_TOOLS.includes(t))
add("tools", "白名单条数（我们 vs dia2api）", ALLOWED_TOOLS.length, pyTools.filter((t) => /^[A-Za-z]/.test(t)).length, "dia2api/src/config.py")
for (const t of oursOnly) add("tools", "只有我们有", t, "(无)", "dia2api/src/config.py")
for (const t of theirsOnly.slice(0, 8)) add("tools", "只有他们有", "(无)", t, "dia2api/src/config.py")

// ── 3. 模型 id ────────────────────────────────────────────────────────
const bridgeModels = [...bridge.matchAll(/\{\s*id:\s*"([^"]+)"/g)].map((m) => m[1])
const ourModels = MODELS.map((m) => m.id)
const missing = bridgeModels.filter((id) => !ourModels.includes(id))
const extra = ourModels.filter((id) => bridgeModels.length > 0 && !bridgeModels.includes(id))
add("models", "模型条数（我们 vs dia-bridge）", ourModels.length, bridgeModels.length, "dia-bridge/src/dia-client.mjs")
for (const id of missing) add("models", "只有他们有", "(无)", id, "dia-bridge/src/dia-client.mjs")
for (const id of extra) add("models", "只有我们有", id, "(无)", "dia-bridge/src/dia-client.mjs")

// ── 4. beta 列表 / 客户端自称 ─────────────────────────────────────────
const bridgeBeta = quotesIn(bridge, "ANTHROPIC_BETA = [", "]").filter((x) => x.includes("-20"))
const ourBeta = ANTHROPIC_BETA.split(",")
if (bridgeBeta.length > 0) {
  const betaMissing = bridgeBeta.filter((b) => !ourBeta.includes(b))
  const betaExtra = ourBeta.filter((b) => !bridgeBeta.includes(b))
  add("headers", "anthropic-beta 条数（我们 vs dia-bridge）", ourBeta.length, bridgeBeta.length, "dia-bridge/src/dia-client.mjs")
  for (const b of betaMissing) add("headers", "只有他们有 beta", "(无)", b, "dia-bridge/src/dia-client.mjs")
  for (const b of betaExtra) add("headers", "只有我们有 beta", b, "(无)", "dia-bridge/src/dia-client.mjs")
} else {
  add("headers", "anthropic-beta", ANTHROPIC_BETA, "(对方源码里没找到)", "dia-bridge/src/dia-client.mjs")
}

const pyClientVersion = /client_version:\s*str\s*=\s*"([^"]+)"/.exec(pyConfig)?.[1] || "(找不到)"
add("headers", "x-client-version（我们 vs dia2api）", CLIENT_VERSION, pyClientVersion, "dia2api/src/config.py")

// ── 5. 端点 ───────────────────────────────────────────────────────────
const pyApiBase = /api_base:\s*str\s*=\s*"([^"]+)"/.exec(pyConfig)?.[1] || "(找不到)"
add("endpoints", "聊天端点（我们 vs dia2api）", "https://ai-service.diabrowser.engineering/claude/messages", pyApiBase, "dia2api/src/config.py")
const pyAuthBase = /auth_base:\s*str\s*=\s*"([^"]+)"/.exec(pyConfig)?.[1] || "(找不到)"
add("endpoints", "账号端点（我们 vs dia2api）", "https://account.diabrowser.engineering", pyAuthBase, "dia2api/src/config.py")

// ── 输出 ──────────────────────────────────────────────────────────────
if (json) {
  console.log(JSON.stringify(rows, null, 2))
} else {
  const pad = (s, n) => String(s).padEnd(n).slice(0, n)
  console.log(`${pad("组", 12)}${pad("项", 30)}${pad("我们", 26)}${pad("对方", 26)}结论`)
  for (const r of rows) {
    console.log(`${pad(r.group, 12)}${pad(r.item, 30)}${pad(r.ours, 26)}${pad(r.theirs, 26)}${r.same ? "一致" : "**差异**"}`)
  }
}
const diffs = rows.filter((r) => !r.same).length
console.error(`\n共 ${rows.length} 项，差异 ${diffs} 项。差异不一定是错——但每一处都要能解释。`)
process.exit(diffs === 0 ? 0 : 2)
