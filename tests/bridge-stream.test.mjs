import assert from "node:assert/strict"
import test from "node:test"

import { createBridgeRewriter, drainToolCalls, safeSplitPoint } from "../src/bridge-stream.mjs"

const delta = (text, index = 0) =>
  JSON.stringify({ type: "content_block_delta", index, delta: { type: "text_delta", text } })
const start = (type = "text") =>
  JSON.stringify({ type: "content_block_start", index: 0, content_block: { type, text: "" } })

function run(chunks) {
  const rw = createBridgeRewriter()
  let out = rw.push({ event: "message_start", json: JSON.stringify({ type: "message_start", message: { id: "m1" } }) }).join("")
  out += rw.push({ event: "content_block_start", json: start() }).join("")
  for (const chunk of chunks) {
    out += rw.push({ event: "content_block_delta", json: delta(chunk) }).join("")
  }
  out += rw.push({ event: "content_block_stop", json: JSON.stringify({ type: "content_block_stop", index: 0 }) }).join("")
  out += rw.push({ event: "message_delta", json: JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" } }) }).join("")
  out += rw.push({ event: "message_stop", json: JSON.stringify({ type: "message_stop" }) }).join("")
  out += rw.finish().join("")
  return out
}

function texts(out) {
  return [...out.matchAll(/"type":"text_delta","text":"((?:[^"\\]|\\.)*)"/g)].map((m) => JSON.parse(`"${m[1]}"`)).join("")
}

test("safeSplitPoint：半截标签必须留在缓冲里", () => {
  assert.equal(safeSplitPoint("hello"), 5)
  assert.equal(safeSplitPoint("hello<"), 5)
  assert.equal(safeSplitPoint("hello<client_tool"), 5)
  assert.equal(safeSplitPoint("hello"), 5)
  // 完整标签不在这里切（交给 drainToolCalls）
  const full = 'a<client_tool_call>{"name":"X"}</client_tool_call>'
  assert.equal(safeSplitPoint(full), full.length)
})

test("drainToolCalls：抠出调用、保留其余文本", () => {
  const { calls, rest } = drainToolCalls('前<client_tool_call>{"name":"WebFetch","input":{"url":"u"}}</client_tool_call>后')
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], { name: "WebFetch", input: { url: "u" } })
  assert.equal(rest, "前后")
})

test("整段一次到：正文照发，标签翻成 tool_use，且不漏标签原文", () => {
  const out = run(['前<client_tool_call>{"name":"WebFetch","input":{"url":"https://x"}}</client_tool_call>后'])
  assert.equal(texts(out), "前后")
  assert.match(out, /"type":"tool_use"/)
  assert.match(out, /"name":"WebFetch"/)
  assert.doesNotMatch(out, /client_tool_call/)
  assert.match(out, /"stop_reason":"tool_use"/)
})

test("分片到达不改变结果（任意切点都不变）—— 这是流式改写最要紧的性质", () => {
  const full = '前<client_tool_call>{"name":"Bash","input":{"command":"ls"}}</client_tool_call>后'
  const expected = texts(run([full]))
  const expectedCalls = (run([full]).match(/"name":"Bash"/g) || []).length
  for (let cut = 1; cut < full.length; cut++) {
    const out = run([full.slice(0, cut), full.slice(cut)])
    assert.equal(texts(out), expected, `切在第 ${cut} 个字符时正文不一致`)
    assert.equal((out.match(/"name":"Bash"/g) || []).length, expectedCalls, `切在第 ${cut} 个字符时调用数不一致`)
  }
})

test("逐字符到达也不丢不重", () => {
  const full = 'a<client_tool_call>{"name":"Read","input":{"path":"p"}}</client_tool_call>b'
  const out = run([...full])
  assert.equal(texts(out), "ab")
  assert.equal((out.match(/"name":"Read"/g) || []).length, 1)
})

test("一次回答里两个调用都能翻出来", () => {
  const full =
    'x<client_tool_call>{"name":"A","input":{}}</client_tool_call>' +
    'y<client_tool_call>{"name":"B","input":{"k":1}}</client_tool_call>z'
  const out = run([full])
  assert.equal(texts(out), "xyz")
  assert.equal((out.match(/"type":"tool_use"/g) || []).length, 2)
  assert.match(out, /"name":"A"/)
  assert.match(out, /"name":"B"/)
})

test("半截标签收尾时当普通文本发出去，不吞掉模型的话", () => {
  const out = run(["看起来像标签<client_tool"])
  assert.match(texts(out), /看起来像标签/)
  assert.match(texts(out), /<client_tool/)
})

test("坏 JSON 不当成调用，正文原样保留", () => {
  const out = run(["<client_tool_call>{oops</client_tool_call>"])
  assert.equal((out.match(/"type":"tool_use"/g) || []).length, 0)
  assert.match(texts(out), /oops/)
})

test("思考块照原样透传，序号重新排过（不会和正文撞号）", () => {
  const rw = createBridgeRewriter()
  const frames = []
  frames.push(...rw.push({ event: "message_start", json: JSON.stringify({ message: { id: "m" } }) }))
  frames.push(...rw.push({ event: "content_block_start", json: start("thinking") }))
  frames.push(...rw.push({ event: "content_block_delta", json: JSON.stringify({ index: 0, delta: { type: "thinking_delta", thinking: "想" } }) }))
  frames.push(...rw.push({ event: "content_block_stop", json: JSON.stringify({ index: 0 }) }))
  frames.push(...rw.push({ event: "content_block_start", json: start("text") }))
  frames.push(...rw.push({ event: "content_block_delta", json: delta("答案") }))
  frames.push(...rw.finish())
  const joined = frames.join("")
  assert.match(joined, /thinking_delta/)
  assert.match(joined, /"text_delta","text":"答案"/)
  // 每个 content_block_start 的 index 都不重复
  const indices = [...joined.matchAll(/event: content_block_start\ndata: (\{.*?\})\n\n/g)].map((m) => JSON.parse(m[1]).index)
  assert.equal(new Set(indices).size, indices.length, "块序号必须唯一")
})

test("没有消息开始也能收尾（上游异常时不留半截流）", () => {
  const rw = createBridgeRewriter()
  rw.push({ event: "content_block_delta", json: delta("hi") })
  const tail = rw.finish().join("")
  assert.match(tail, /message_delta/)
  assert.match(tail, /message_stop/)
})
