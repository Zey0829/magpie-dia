import assert from "node:assert/strict"
import test from "node:test"

import { log } from "../src/log.mjs"

function capture(fn) {
  const chunks = []
  const original = process.stderr.write
  process.stderr.write = (chunk) => {
    chunks.push(String(chunk))
    return true
  }
  try {
    fn()
  } finally {
    process.stderr.write = original
  }
  return chunks.join("")
}

test("一行一个 JSON，带时间与事件名", () => {
  const out = capture(() => log.warn("demo-event", { a: 1 }))
  const line = out.trim().split("\n")[0]
  const rec = JSON.parse(line.replace(/^dia-plugin /, ""))
  assert.equal(rec.ev, "demo-event")
  assert.equal(rec.lvl, "warn")
  assert.equal(rec.a, 1)
  assert.match(rec.t, /^\d{4}-\d{2}-\d{2}T/)
})

test("凭据类字段一律打码（防止日志泄露）", () => {
  const out = capture(() =>
    log.error("x", { token: "abc", authorization: "Bearer xyz", email: "a@b.com", cookie: "c", status: 403 }),
  )
  assert.doesNotMatch(out, /abc|xyz|a@b\.com/)
  assert.match(out, /\[redacted\]/)
  assert.match(out, /"status":403/, "非敏感字段要保留")
})

test("超长字符串被截断，不会把整段响应写进日志", () => {
  const out = capture(() => log.warn("x", { body: "y".repeat(1000) }))
  assert.ok(out.length < 400, `日志过长：${out.length}`)
})

test("info 默认不输出（DIA_DEBUG 未开），warn/error 总是输出", () => {
  const info = capture(() => log.info("quiet", { a: 1 }))
  assert.equal(info, "")
  const warn = capture(() => log.warn("loud", { a: 1 }))
  assert.match(warn, /loud/)
})

test("嵌套对象与值里的凭据也会被打码，不只看顶层 key", () => {
  const out = capture(() =>
    log.warn("nested", {
      detail: { access_token: "abc", nested: { email: "a@b.com" } },
      note: "Bearer abcdefghijklmnop",
      callback: "https://x/sso?code=secretcode&state=xyz",
      list: [{ cookie: "c" }],
    }),
  )
  assert.doesNotMatch(out, /abc|a@b\.com|secretcode|Bearer abcdef/)
  assert.match(out, /\[redacted\]/)
})
