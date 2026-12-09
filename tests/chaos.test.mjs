// 故障注入：不测「正常路径」，专门喂坏数据。
// 这些场景在真实网络里都会出现，而它们出错的方式通常是**静默**的（界面一直转圈、内容重复、少一段）。
import assert from "node:assert/strict"
import test from "node:test"

import { createSseDecryptor } from "../src/client.mjs"
import { createBridgeRewriter } from "../src/bridge-stream.mjs"
import { aeadSeal, buildResponseEventAad } from "../src/watchtower.mjs"

const KEY = Buffer.alloc(32, 3)
const CTX = Buffer.from("0123456789abcdef", "utf8")
const PATH = "/claude/messages"

function frame(seq, event, payload, { key = KEY, eol = "\n" } = {}) {
  const json = Buffer.from(JSON.stringify(payload), "utf8")
  const nonce = Buffer.from(String(seq).padStart(12, "0"), "utf8")
  const sealed = aeadSeal(key, nonce, json, buildResponseEventAad(CTX, { path: PATH, seq, status: "200", event }))
  return `event: ${event}${eol}data: ${Buffer.concat([nonce, sealed]).toString("base64")}${eol}${eol}`
}

const textDelta = (t) => ({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: t } })

test("上游在帧中间断掉：不抛、不吐半帧，收尾仍合法", () => {
  const d = createSseDecryptor({ sessionKey: KEY, context: CTX, path: PATH })
  const full = frame(0, "message_start", { type: "message_start" }) + frame(1, "content_block_delta", textDelta("hello"))
  const out = d.push(full.slice(0, full.length - 10)) // 砍掉尾部
  assert.equal(out.length, 1, "完整的那帧照常出")
  assert.equal(out[0].event, "message_start")
  // 半帧留在缓冲里，不产生任何事件（也不能当明文透出去）
  assert.equal(d.push("").length, 0)
})

test("缺一个 seq：后面全解不开，但只记账、不崩、不吐垃圾", () => {
  const d = createSseDecryptor({ sessionKey: KEY, context: CTX, path: PATH })
  d.push(frame(0, "message_start", { type: "message_start" }))
  // 跳过 seq=1，直接给 seq=2 的帧（上游丢帧时就是这个样子）
  const out = d.push(frame(2, "content_block_delta", textDelta("x")))
  assert.equal(out.length, 0, "顺序对不上就不该硬解")
  assert.ok(d.dropped >= 1, "必须记账，而不是假装没发生")
})

test("seq 乱序：严格丢帧、不硬解、不崩（这是设计，不是缺陷）", () => {
  // seq 是 AAD 的一部分，顺序错了就解不开；解密器仍然为每一条 data 消耗一个 seq，
  // 所以乱序之后不会「自动对齐」—— 宁可丢，也不要吐半截乱码。
  const d = createSseDecryptor({ sessionKey: KEY, context: CTX, path: PATH })
  assert.equal(d.push(frame(1, "content_block_delta", textDelta("b"))).length, 0)
  assert.equal(d.push(frame(2, "content_block_delta", textDelta("c"))).length, 0)
  assert.equal(d.dropped, 2)
  // 计数器此时停在 2：上游若从这里继续（seq=2），仍然解得开，不会因为前面乱了就永久失能
  assert.equal(d.push(frame(2, "content_block_delta", textDelta("d"))).length, 1)
})

test("单帧正文 1MB 也能解（不分片爆栈、不截断）", () => {
  const big = "x".repeat(1024 * 1024)
  const d = createSseDecryptor({ sessionKey: KEY, context: CTX, path: PATH })
  const out = d.push(frame(0, "content_block_delta", textDelta(big)))
  assert.equal(out.length, 1)
  assert.equal(JSON.parse(out[0].json).delta.text.length, big.length)
})

test("注释行、空行、CRLF 混在一起：照样认帧", () => {
  const d = createSseDecryptor({ sessionKey: KEY, context: CTX, path: PATH })
  const mixed = ": ping\r\n\r\n" + frame(0, "message_start", { type: "message_start" }, { eol: "\r\n" }) + "\r\n"
  const out = d.push(mixed)
  assert.equal(out.length, 1)
  assert.equal(out[0].event, "message_start")
})

test("上游中途发 error 事件：明文透传，不吞", () => {
  const d = createSseDecryptor({ sessionKey: KEY, context: CTX, path: PATH })
  const out = d.push('event: error\ndata: {"type":"error","error":{"type":"overloaded_error"}}\n\n')
  assert.equal(out.length, 1)
  assert.equal(JSON.parse(out[0].json).error.type, "overloaded_error")
})

test("桥接改写器：上游断在标签中间，收尾把字吐出去而不是丢掉", () => {
  const rw = createBridgeRewriter()
  rw.push({ event: "message_start", json: JSON.stringify({ message: { id: "m" } }) })
  rw.push({ event: "content_block_delta", json: JSON.stringify(textDelta("前<client_tool_call>{\"name\":\"Ba")) })
  const tail = rw.finish().join("")
  assert.match(tail, /message_stop/, "收尾帧必须有")
  assert.match(tail, /text_delta/, "半截标签要当文本发出去")
  assert.doesNotMatch(tail, /"type":"tool_use"/, "没凑齐标签就不能编一个调用")
})

test("桥接改写器：正文里出现类似标签的普通文本（不闭合）不该被吃掉", () => {
  const rw = createBridgeRewriter()
  rw.push({ event: "message_start", json: JSON.stringify({ message: { id: "m" } }) })
  rw.push({ event: "content_block_delta", json: JSON.stringify(textDelta("代码里写 <client_tool_call 是标签开头")) })
  const out = rw.push({ event: "content_block_delta", json: JSON.stringify(textDelta("，这里只是说明")) }).join("") + rw.finish().join("")
  const texts = [...out.matchAll(/"text":"((?:[^"\\]|\\.)*)"/g)].map((m) => JSON.parse(`"${m[1]}"`)).join("")
  assert.match(texts, /这里只是说明/)
})
