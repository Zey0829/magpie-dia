import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { pickInteresting } from "../src/private-capture.mjs"

test("只挑额度相关字段，正文与凭据一律不碰", () => {
  const payload = {
    backend_hint: "aig-claude-bedrock",
    accumulated_risk: { dlp_state: 0, tasks_remaining: 42 },
    usage: { input_tokens: 4, output_tokens: 77 },
    quota: { limit: 300, used: 12 },
    prompt: "用户的隐私原文",
    authorization: "Bearer abc",
  }
  const picked = pickInteresting(payload)
  assert.equal(picked["accumulated_risk.tasks_remaining"], 42)
  assert.equal(picked["usage.input_tokens"], 4)
  assert.equal(picked["quota.limit"], 300)
  // 正文和凭据不该出现在结果里
  const dump = JSON.stringify(picked)
  assert.doesNotMatch(dump, /隐私|Bearer/)
  assert.doesNotMatch(dump, /backend_hint/, "不含额度关键词的字段不记")
})

test("嵌套再深也能挑到，但不无限递归", () => {
  const deep = { a: { b: { c: { d: { e: { f: { tasks_count: 1 } } } } } } }
  const picked = pickInteresting(deep)
  assert.equal(picked["a.b.c.d.e.f.tasks_count"], undefined, "超过 5 层就停")
})

test("没有任何关心字段时返回空对象", () => {
  assert.deepEqual(pickInteresting({ hello: "world", n: 1 }), {})
})
