import assert from "node:assert/strict"
import test from "node:test"

import {
  CODES,
  DiaError,
  anthropicError,
  classify470,
  describe,
  isCloudflareBlock,
  isCounterAbuse,
} from "../src/errors.mjs"

test("470 与 counterabuse 都能认出来，普通 429 不会误判", () => {
  assert.equal(isCounterAbuse(470, ""), true)
  assert.equal(isCounterAbuse(200, '{"error":{"code":"suspicious_activity"}}'), true)
  assert.equal(isCounterAbuse(429, "rate limited"), false)
  assert.equal(isCounterAbuse(403, "forbidden"), false)
})

test("Cloudflare 的两种说法都算：challenge 页与「被封锁」页", () => {
  assert.equal(isCloudflareBlock(403, "<title>Attention Required! | Cloudflare</title>"), true)
  assert.equal(isCloudflareBlock(403, "Sorry, you have been blocked"), false, "这句单独出现时不算证据")
  assert.equal(isCloudflareBlock(403, "You have been blocked ... Cloudflare Ray ID"), true)
  assert.equal(isCloudflareBlock(403, '{"error":"invalid token"}'), false)
  assert.equal(isCloudflareBlock(401, "Attention Required! | Cloudflare"), false, "只有 403 才走这条判断")
})

test("Anthropic 错误信封：code 稳定，message 是人话", () => {
  const err = new DiaError("上游把这单判成非官方客户端", { code: CODES.COUNTERABUSE, status: 470 })
  const mapped = anthropicError(err)
  assert.equal(mapped.status, 470)
  assert.equal(mapped.body.type, "error")
  assert.equal(mapped.body.error.type, "counterabuse")
  assert.equal(mapped.body.error.code, "dia_counterabuse")
  assert.equal(mapped.body.error.message, "上游把这单判成非官方客户端")
})

test("状态码不合法时退回 502，不把 0 或 200 当错误码发出去", () => {
  assert.equal(anthropicError(new DiaError("x", { status: 0 })).status, 502)
  assert.equal(anthropicError(new DiaError("x", { status: 200 })).status, 502)
  assert.equal(anthropicError(new DiaError("x", { status: 401 })).status, 401)
})

test("describe 对非 DiaError 也不炸", () => {
  const out = describe(new Error("boom"))
  assert.equal(out.code, CODES.UPSTREAM)
  assert.equal(out.message, "boom")
})

test("470 必须分成两类：账号封禁 vs 传输风控", () => {
  assert.equal(
    classify470('{"error":{"code":"suspicious_activity","message":"request blocked by counterabuse"}}'),
    "banned",
    "带 suspicious_activity 的是账号封禁",
  )
  assert.equal(classify470('{"error":{"code":"counterabuse"}}'), "counterabuse")
  assert.equal(classify470(""), "counterabuse", "看不出是封禁时按传输风控处理，别误判成封号")
})
