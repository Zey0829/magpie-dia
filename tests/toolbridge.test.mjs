// 工具配对与历史裁剪：这两件事上游不会告诉你错在哪，只会 400 或者答得莫名。
import assert from "node:assert/strict"
import test from "node:test"

import { estimateTokens, repairToolPairs, trimHistory } from "../src/client.mjs"

test("缺结果的 tool_use 会被补一条「没有返回」，而不是删掉调用", () => {
  const messages = [
    { role: "user", content: "跑一下" },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }] },
    { role: "user", content: "那算了" },
  ]
  const fixed = repairToolPairs(messages)
  const results = fixed.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((b) => b.type === "tool_result")
  assert.equal(results.length, 1)
  assert.equal(results[0].tool_use_id, "t1")
  assert.equal(results[0].is_error, true)
  // 原本那条 user 消息不能丢
  assert.ok(fixed.some((m) => m.content === "那算了"))
})

test("孤儿 tool_result 会被丢掉（上游认为配对断了）", () => {
  const messages = [
    { role: "user", content: "开始" },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "ghost", content: "x" }] },
    { role: "user", content: "继续" },
  ]
  const fixed = repairToolPairs(messages)
  const orphans = fixed.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((b) => b.tool_use_id === "ghost")
  assert.equal(orphans.length, 0)
})

test("配对完整的历史一个字都不改", () => {
  const messages = [
    { role: "user", content: "跑" },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
  ]
  assert.deepEqual(repairToolPairs(messages), messages)
})

test("纯文本历史不会被动手脚", () => {
  const messages = [
    { role: "user", content: "hi" },
    { role: "assistant", content: "hello" },
  ]
  assert.deepEqual(repairToolPairs(messages), messages)
})

test("历史超预算时从中间最老的开始丢，首条与最后两条保住", () => {
  const big = "字".repeat(4000)
  const messages = [
    { role: "user", content: "开场" },
    { role: "user", content: big },
    { role: "assistant", content: big },
    { role: "user", content: big },
    { role: "assistant", content: big },
    { role: "user", content: "最后的问题" },
    { role: "assistant", content: "最后的回答" },
  ]
  const trimmed = trimHistory(messages, 3000)
  assert.equal(trimmed[0].content, "开场", "首条必须保住")
  assert.equal(trimmed.at(-2).content, "最后的问题")
  assert.equal(trimmed.at(-1).content, "最后的回答")
  assert.ok(trimmed.length < messages.length)
})

test("没超预算就原样返回", () => {
  const messages = [{ role: "user", content: "hi" }]
  assert.equal(trimHistory(messages, 12000), messages)
})

test("估算 token 与 count_tokens 的口径一致（chars/3.5）", () => {
  const messages = [{ role: "user", content: "abcdefg" }]
  assert.equal(estimateTokens(messages), Math.ceil(JSON.stringify(messages).length / 3.5))
})
