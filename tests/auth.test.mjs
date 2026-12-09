import assert from "node:assert/strict"
import test from "node:test"

import { createAccountClient, parseCallbackInput, stateFromRedirect } from "../src/auth.mjs"

const DEVICE = {
  deviceId: "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE",
  signedHeader: () => "dev:blob",
  deviceFields: () => ({ deviceId: "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE", deviceSignature: "sig" }),
}

function recorder(response) {
  const calls = []
  return {
    calls,
    transport: {
      async fetch(url, init) {
        calls.push({ url, init })
        return new Response(JSON.stringify(response), { status: 200, headers: { "content-type": "application/json" } })
      },
    },
  }
}

test("signin/method 带 embed_flow 与 rebrand，抠出 SSO 地址与 state", async () => {
  const redirect = "https://id.atlassian.com/login?continue=" + encodeURIComponent("https://account.diabrowser.engineering/cb?state=STATE123")
  const { calls, transport } = recorder({
    result: { methods: [{ protocol: "google", sso: { redirectUrl: redirect } }] },
  })
  const client = createAccountClient({ transport, device: DEVICE })
  const flow = await client.beginSso("a@b.com")
  assert.equal(flow.redirectUrl, redirect)
  assert.equal(flow.state, "STATE123")
  assert.match(calls[0].url, /\/signin\/method\?embed_flow=true&rebrand=true$/)
  assert.deepEqual(JSON.parse(calls[0].init.body), { email: "a@b.com" })
  assert.equal(calls[0].init.headers["X-Dia-Device-Id"], "dev:blob")
  assert.equal(calls[0].init.headers["X-Client-Version"].startsWith("Dia Windows"), true)
})

test("没有 SSO 地址时给一句能看懂的话，不是裸异常", async () => {
  const { transport } = recorder({ result: { methods: [] } })
  const client = createAccountClient({ transport, device: DEVICE })
  await assert.rejects(() => client.beginSso("a@b.com"), (err) => {
    assert.match(err.message, /没有返回 SSO 跳转地址/)
    return true
  })
})

test("initialAuth 的 body 必须带 deviceId + deviceSignature（缺了会被 400）", async () => {
  const { calls, transport } = recorder({
    credentials: { accessToken: "at", refreshToken: "rt", expiresIn: 3600, email: "a@b.com", userID: "u1" },
  })
  const client = createAccountClient({ transport, device: DEVICE })
  const creds = await client.completeSso({ email: "a@b.com", code: "CODE", state: "STATE123" })
  assert.match(calls[0].url, /\/signin\/initialAuth\?embed_flow=true$/)
  const body = JSON.parse(calls[0].init.body)
  assert.equal(body.code, "CODE")
  assert.equal(body.state, "STATE123")
  assert.equal(body.deviceId, DEVICE.deviceId)
  assert.equal(body.deviceSignature, "sig")
  assert.equal(creds.access, "at")
  assert.equal(creds.refresh, "rt")
  assert.equal(creds.email, "a@b.com")
  assert.equal(creds.userId, "u1")
  assert.ok(creds.expires > Date.now())
})

test("refreshToken 也要带设备字段，只发 token 会被拒", async () => {
  const { calls, transport } = recorder({ result: { accessToken: "at2", expiresIn: 1800 } })
  const client = createAccountClient({ transport, device: DEVICE })
  const creds = await client.refresh("rt-old")
  const body = JSON.parse(calls[0].init.body)
  assert.deepEqual(Object.keys(body).sort(), ["deviceId", "deviceSignature", "refreshToken"])
  assert.equal(creds.access, "at2")
  assert.equal(creds.refresh, "rt-old", "服务端没轮换就沿用旧 refresh")
})

test("credential 嵌套在 result/credentials/data 里都能取到", async () => {
  const { transport } = recorder({ data: { credentials: { access_token: "a3", refresh_token: "r3", expires_in: 10 } } })
  const client = createAccountClient({ transport, device: DEVICE })
  const creds = await client.refresh("rt")
  assert.equal(creds.access, "a3")
  assert.equal(creds.refresh, "r3")
})

test("用户粘回调地址、粘查询串、只粘 code 三种都能解析", () => {
  assert.deepEqual(parseCallbackInput("https://x/cb?code=ABC&state=S1", "FALLBACK"), { code: "ABC", state: "S1" })
  assert.deepEqual(parseCallbackInput("code=ABC&state=S1", "FALLBACK"), { code: "ABC", state: "S1" })
  assert.deepEqual(parseCallbackInput("ABC", "FALLBACK"), { code: "ABC", state: "FALLBACK" })
  assert.deepEqual(parseCallbackInput("", "FALLBACK"), { code: "", state: "FALLBACK" })
})

test("state 既能从顶层取，也能从 continue 下一层取", () => {
  assert.equal(stateFromRedirect("https://a/b?state=TOP"), "TOP")
  const nested = "https://id.atlassian.com/login?continue=" + encodeURIComponent("https://a/cb?state=NESTED")
  assert.equal(stateFromRedirect(nested), "NESTED")
  assert.equal(stateFromRedirect("not a url"), "")
})

test("服务端不回 expiresIn 时也不能写 0（0 在宿主里意味着永不续期）", async () => {
  const { transport } = recorder({ credentials: { accessToken: "at", refreshToken: "rt" } })
  const client = createAccountClient({ transport, device: DEVICE })
  const creds = await client.completeSso({ email: "a@b.com", code: "C", state: "S" })
  const minutes = (creds.expires - Date.now()) / 60000
  assert.ok(creds.expires > Date.now(), "必须给出未来的过期时间")
  assert.ok(minutes > 40 && minutes <= 45, `默认应约 45 分钟，实际 ${minutes.toFixed(1)}`)
})
