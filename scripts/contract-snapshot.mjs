// 契约快照：把「我们发出去的请求体字段名/类型」与协议常量固化成 JSON。
// 只记字段名、类型与静态常量 —— 不记密文、token、邮箱、设备签名。
// 用法：node scripts/contract-snapshot.mjs [--write]
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { buildPayload, chatHeaders } from "../src/client.mjs"
import { ALLOWED_TOOLS, ANTHROPIC_BETA, CLIENT_VERSION, CHROME_VERSION, API_ORIGIN, AUTH_ORIGIN, CHAT_PATH, KEY_PATH } from "../src/constants.mjs"
import { MODELS } from "../src/constants.mjs"
import { newContext } from "../src/watchtower.mjs"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const fixture = path.join(root, "tests", "fixtures", "contract-snapshot.json")

function shape(value, depth = 0) {
  if (value === null) return "null"
  if (Array.isArray(value)) return "array"
  if (typeof value === "object") {
    if (depth >= 2) return "object"
    const out = {}
    for (const k of Object.keys(value).sort()) out[k] = shape(value[k], depth + 1)
    return out
  }
  return typeof value
}

function buildSnapshot() {
  const payload = buildPayload(
    {
      model: "claude-opus-5-5",
      max_tokens: 64,
      stream: true,
      messages: [{ role: "user", content: "hi" }],
      system: "sys",
      tools: [{ name: "Bash", input_schema: { type: "object" } }],
    },
    { model: "claude-opus-5-5", deviceId: "d", sessionId: "s", accountUuid: "" },
  )
  const payloadKeys = Object.keys(payload).sort()
  const payloadTypes = Object.fromEntries(payloadKeys.map((k) => [k, shape(payload[k])]))
  const ctx = newContext()
  const headerNames = Object.keys(
    chatHeaders({ token: "x", deviceHeader: "x", context: ctx, kms: "x", messageId: "x", sessionId: "x" }),
  ).sort()
  return {
    schema: 1,
    snapshotDate: "2026-12-17",
    clientVersion: CLIENT_VERSION,
    chromeVersion: CHROME_VERSION,
    endpoints: { apiOrigin: API_ORIGIN, authOrigin: AUTH_ORIGIN, chatPath: CHAT_PATH, keyPath: KEY_PATH },
    payloadKeys,
    payloadTypes,
    nested: {
      thinking: shape(payload.thinking),
      outputConfig: shape(payload.output_config),
      metadataUserId: JSON.parse(payload.metadata.user_id),
    },
    chatHeaderNames: headerNames,
    allowedTools: [...ALLOWED_TOOLS],
    anthropicBeta: [...ANTHROPIC_BETA],
    modelIds: MODELS.map((m) => m.id),
  }
}

const snapshot = buildSnapshot()
if (process.argv.includes("--write")) {
  fs.mkdirSync(path.dirname(fixture), { recursive: true })
  fs.writeFileSync(fixture, JSON.stringify(snapshot, null, 2) + "\n")
  console.log("contract snapshot written:", fixture)
} else {
  let expected
  try {
    expected = JSON.parse(fs.readFileSync(fixture, "utf8"))
  } catch {
    console.error("缺少契约快照；先用 --write 生成：", fixture)
    process.exit(2)
  }
  const same = JSON.stringify(snapshot) === JSON.stringify(expected)
  if (!same) {
    console.error("契约快照不一致：请求字段/常量变了。确认是有意改动后运行 node scripts/contract-snapshot.mjs --write 更新。")
    const a = Object.keys(flatten(expected, ""))
    const b = Object.keys(flatten(snapshot, ""))
    for (const k of new Set([...a, ...b])) {
      const va = JSON.stringify(flatten(expected, "")[k])
      const vb = JSON.stringify(flatten(snapshot, "")[k])
      if (va !== vb) console.error(`  ${k}: ${va} -> ${vb}`)
    }
    process.exit(1)
  }
  console.log("契约快照一致。")
}

function flatten(obj, prefix, out = {}) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    out[prefix] = obj
    return out
  }
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k
    if (v && typeof v === "object" && !Array.isArray(v)) flatten(v, key, out)
    else out[key] = v
  }
  return out
}
