import assert from "node:assert/strict"
import test from "node:test"

import { classifyUpstreamError } from "../src/status.mjs"
import { CODES } from "../src/errors.mjs"

test("上游 400 的语义错误被翻译成人话，保留 400 状态", () => {
  const prefill = classifyUpstreamError(400, inband("This model does not support assistant message prefill"))
  assert.equal(prefill.code, CODES.BAD_REQUEST)
  assert.equal(prefill.status, 400)
  assert.match(prefill.message, /user/)

  const temp = classifyUpstreamError(400, "temperature: range: 0..1")
  assert.equal(temp.code, CODES.BAD_REQUEST)
  assert.match(temp.message, /0..1|0 到 1/)

  const tool = classifyUpstreamError(400, "Request contains an unrecognized tool")
  assert.equal(tool.code, CODES.BAD_REQUEST)
  assert.match(tool.message, /工具/)
})

test("sso_state_expired 归到登录过期，交给宿主重新登录", () => {
  const hit = classifyUpstreamError(401, "sso_state_expired")
  assert.equal(hit.code, CODES.UNAUTHORIZED)
  assert.equal(hit.status, 401)
})

test("429 reached_token_limit 提示是额度到顶，不是普通限流", () => {
  const hit = classifyUpstreamError(429, '{"type":"error","error":{"type":"reached_token_limit","message":"usage limit exceeded"}}')
  assert.equal(hit.code, CODES.RATE_LIMITED)
  assert.equal(hit.status, 429)
  assert.match(hit.message, /额度|用量/)
})

test("未知错误原样返回 null，不吞不改", () => {
  assert.equal(classifyUpstreamError(400, "这个模型今天用完了"), null)
  assert.equal(classifyUpstreamError(500, "internal error"), null)
  assert.equal(classifyUpstreamError(403, "cloudflare"), null)
  assert.equal(classifyUpstreamError(470, "counterabuse"), null)
})

function inband(s) {
  return JSON.stringify({ error: { message: s } })
}
