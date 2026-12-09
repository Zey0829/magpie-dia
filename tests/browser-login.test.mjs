import assert from "node:assert/strict"
import test from "node:test"

import { _internal } from "../src/browser-login.mjs"

const { CALLBACK_PATTERN, firstRealEmail } = _internal

test("回调只认 Dia 的那一条地址", () => {
  assert.equal(CALLBACK_PATTERN.test("https://auth.diabrowser.com/sso?code=x&state=y"), true)
  assert.equal(CALLBACK_PATTERN.test("https://auth.atlassian.com/authorize?x=1"), false)
  assert.equal(CALLBACK_PATTERN.test("https://evil.example/sso?code=x"), false)
})

test("页面文字里的邮箱：跳过 Atlassian 客服之类，取第一个真实账号", () => {
  const text = "帮助中心 support@atlassian.com 或 noreply@atlassian.com\n已登录 real.user@example.org"
  assert.equal(firstRealEmail(text), "real.user@example.org")
})

test("页面上只有 Atlassian 域名邮箱时返回空，别把客服地址当账号", () => {
  assert.equal(firstRealEmail("Contact support@atlassian.com for help"), "")
  assert.equal(firstRealEmail(""), "")
})

test("example.com 也被排除（测试数据不该被当成真账号）", () => {
  assert.equal(firstRealEmail("demo@example.com"), "")
})
