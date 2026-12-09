import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import {
  bridgeSection,
  buildPayload,
  createSseDecryptor,
  extractToolCalls,
  filterTools,
  systemWithBridge,
} from "../src/client.mjs"
import { aeadSeal, buildResponseEventAad, openEvent } from "../src/watchtower.mjs"

// 私密事件取样会把事件名写进状态目录；用例不许碰用户真实的那一份。
// private-capture 在调用时才读这个变量，所以在 import 之后设也来得及。
process.env.DIA_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "dia-test-state-"))

const KEY = Buffer.alloc(32, 7)
const CTX = Buffer.from("0123456789abcdef", "utf8")
const PATH = "/claude/messages"

function frame(ctx, seq, event, payload, { key = KEY } = {}) {
  const json = Buffer.from(JSON.stringify(payload), "utf8")
  const nonce = Buffer.alloc(12, seq)
  const sealed = aeadSeal(key, nonce, json, buildResponseEventAad(ctx, { path: PATH, seq, status: "200", event: "sse:" + event }))
  return `event: ${event}\ndata: ${Buffer.concat([nonce, sealed]).toString("base64")}\n\n`
}

test("buildPayload 补齐 Dia 认的字段，且不塞 undefined", () => {
  const payload = buildPayload(
    { model: "claude-opus-5-5", messages: [{ role: "user", content: "hi" }], stream: true, max_tokens: 100 },
    { model: "claude-opus-5-5", deviceId: "dev", sessionId: "sess" },
  )
  assert.equal(payload.anthropic_version, "vertex-2023-10-16")
  assert.equal(payload.feature, "clia")
  assert.equal(payload.sub_feature, "chat")
  assert.equal(payload.qos, "user_blocking")
  assert.equal(payload.stream, true)
  assert.equal(payload.max_tokens, 100)
  assert.deepEqual(payload.thinking, { type: "adaptive", display: "summarized" })
  assert.equal(JSON.parse(payload.metadata.user_id).device_id, "dev")
  assert.ok(!("tool_choice" in payload))
  assert.ok(!("tools" in payload))
})

test("buildPayload 在没有 max_tokens 时给 32000，不传 0", () => {
  const payload = buildPayload({ messages: [] }, { model: "m", deviceId: "d", sessionId: "s" })
  assert.equal(payload.max_tokens, 32000)
})

test("工具过滤只留上游白名单里的名字", () => {
  const { kept, removed } = filterTools([
    { name: "Bash" },
    { name: "WebFetch" },
    { name: "Read" },
    { name: "mcp__figma__get_file" },
  ])
  assert.deepEqual(kept.map((t) => t.name), ["Bash", "Read"])
  assert.deepEqual(removed.map((t) => t.name), ["WebFetch", "mcp__figma__get_file"])
})

test("关掉过滤时原样透传，一个不丢", () => {
  const tools = [{ name: "WebFetch" }]
  const { kept, removed } = filterTools(tools, { enabled: false })
  assert.equal(kept, tools)
  assert.deepEqual(removed, [])
})

test("桥接段写进系统提示，字符串与 block 数组两种形状都支持", () => {
  const section = bridgeSection([{ name: "WebFetch", description: "抓网页", input_schema: { type: "object" } }])
  assert.match(section, /<client_tools>/)
  assert.match(section, /WebFetch/)

  assert.equal(systemWithBridge("base", section), "base" + section)
  const array = systemWithBridge([{ type: "text", text: "base", cache_control: { type: "ephemeral" } }], section)
  assert.equal(array[0].text, "base" + section)
  assert.equal(array[0].cache_control.type, "ephemeral")
  assert.equal(systemWithBridge(undefined, "x").trim(), "x")
})

test("从正文里抠出 <client_tool_call> 并还原成调用", () => {
  const { calls, text } = extractToolCalls(
    '好的\n<client_tool_call>{"name":"WebFetch","input":{"url":"https://x"}}</client_tool_call>\n',
  )
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "WebFetch")
  assert.deepEqual(calls[0].input, { url: "https://x" })
  assert.equal(text, "好的")
})

test("坏 JSON 的 tool_call 不吞掉正文", () => {
  const { calls, text } = extractToolCalls('<client_tool_call>{oops</client_tool_call>')
  assert.equal(calls.length, 0)
  assert.match(text, /oops/)
})

test("SSE 解密：逐帧解开、丢上游私有事件、seq 连续", () => {
  const decryptor = createSseDecryptor({ sessionKey: KEY, context: CTX, path: PATH })
  const chunk =
    frame(CTX, 0, "message_start", { type: "message_start", message: { id: "msg_1" } }) +
    frame(CTX, 1, "session_metadata", { backend_hint: "aig-claude-bedrock" }) +
    frame(CTX, 2, "content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } })
  const out = decryptor.push(chunk)
  assert.deepEqual(out.map((f) => f.event), ["message_start", "content_block_delta"])
  assert.equal(JSON.parse(out[1].json).delta.text, "hi")
  assert.equal(decryptor.seq, 3)
  assert.equal(decryptor.dropped, 0)
})

test("SSE 解密：解不开的帧消耗一个 seq，后续帧仍然对得上", () => {
  const decryptor = createSseDecryptor({ sessionKey: KEY, context: CTX, path: PATH })
  const broken = frame(CTX, 0, "message_start", { type: "x" }, { key: Buffer.alloc(32, 1) })
  const good = frame(CTX, 1, "content_block_delta", { type: "content_block_delta", index: 0, delta: { text: "ok" } })
  const out = decryptor.push(broken + good)
  assert.equal(out.length, 1)
  assert.equal(out[0].event, "content_block_delta")
  assert.equal(decryptor.dropped, 1)
})

test("SSE 解密：分片到达（一次只到半帧）也能拼回来", () => {
  const decryptor = createSseDecryptor({ sessionKey: KEY, context: CTX, path: PATH })
  const one = frame(CTX, 0, "message_start", { type: "message_start" })
  const half = Math.floor(one.length / 2)
  assert.deepEqual(decryptor.push(one.slice(0, half)), [])
  const out = decryptor.push(one.slice(half))
  assert.equal(out.length, 1)
  assert.equal(out[0].event, "message_start")
})

test("SSE 解密：明文 JSON 帧透传，不当成密文吃掉", () => {
  const decryptor = createSseDecryptor({ sessionKey: KEY, context: CTX, path: PATH })
  const out = decryptor.push('event: error\ndata: {"type":"error"}\n\n')
  assert.equal(out.length, 1)
  assert.equal(JSON.parse(out[0].json).type, "error")
  assert.equal(decryptor.passedThrough, 1)
})

test("openEvent 与解密器用的是同一套 AAD（交叉验证）", () => {
  const decryptor = createSseDecryptor({ sessionKey: KEY, context: CTX, path: PATH })
  const json = Buffer.from('{"a":1}', "utf8")
  const nonce = Buffer.alloc(12, 5)
  const sealed = aeadSeal(KEY, nonce, json, buildResponseEventAad(CTX, { path: PATH, seq: 0, status: "200", event: "sse:ping" }))
  const b64 = Buffer.concat([nonce, sealed]).toString("base64")
  assert.deepEqual(
    Array.from(openEvent(b64, KEY, CTX, { path: PATH, seq: 0, status: "200", event: "ping" })),
    Array.from(json),
  )
  const out = decryptor.push(`event: ping\ndata: ${b64}\n\n`)
  assert.equal(out.length, 1)
  assert.equal(out[0].event, "ping")
})

test("CRLF 分帧也能解开（上游换成行尾就全瞎）", () => {
  const decryptor = createSseDecryptor({ sessionKey: KEY, context: CTX, path: PATH })
  const lf = frame(CTX, 0, "message_start", { type: "message_start" })
  const crlf = lf.split("\n").join("\r\n")
  const out = decryptor.push(crlf)
  assert.equal(out.length, 1)
  assert.equal(out[0].event, "message_start")
})

test("一次到达两帧（含 CRLF）也都能解", () => {
  const decryptor = createSseDecryptor({ sessionKey: KEY, context: CTX, path: PATH })
  const two = (frame(CTX, 0, "message_start", { type: "message_start" }) + frame(CTX, 1, "ping", { type: "ping" })).split("\n").join("\r\n")
  const out = decryptor.push(two)
  assert.deepEqual(out.map((f) => f.event), ["message_start", "ping"])
})

test("安全策略拦截要报出来，不能静默丢掉", () => {
  const d = createSseDecryptor({ sessionKey: KEY, context: CTX, path: PATH })
  const out = d.push(frame(CTX, 0, "safety_check_result", { result: "blocked", advisories: ["x"] }))
  assert.equal(out.length, 1)
  assert.equal(out[0].event, "error")
  assert.match(out[0].json, /safety_block/)
})

test("安全策略放行时照旧丢弃（别把私有事件透给客户端）", () => {
  const d = createSseDecryptor({ sessionKey: KEY, context: CTX, path: PATH })
  assert.equal(d.push(frame(CTX, 0, "safety_check_result", { result: "allowed" })).length, 0)
})
