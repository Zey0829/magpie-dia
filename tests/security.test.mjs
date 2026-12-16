import assert from "node:assert/strict"
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { DiaPlugin, _testing } from "../index.mjs"
import { _internal as chromiumInternal, ChromiumTransport } from "../src/chromium.mjs"

process.env.DIA_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "dia-sec-state-"))

function keyExchangeResponse(init) {
  const server = crypto.createECDH("prime256v1")
  server.generateKeys()
  const shared = server.computeSecret(Buffer.from(JSON.parse(init.body).clientPublicKey, "base64"))
  return {
    key: crypto.createHash("sha256").update(shared).digest(),
    res: new Response(
      JSON.stringify({
        result: {
          serverEphemeralPublicKey: server.getPublicKey().subarray(1).toString("base64"),
          encryptedSharedSecret: "kms",
        },
      }),
      { status: 200 },
    ),
  }
}

function chatRequest(loader) {
  return loader.fetch("https://ai-service.diabrowser.engineering/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "claude-opus-5-5", messages: [{ role: "user", content: "hi" }], max_tokens: 8 }),
  })
}

const AUTH_A = async () => ({ access: "tok-A", refresh: "rt-A", accountId: "a@example.invalid", type: "oauth" })
const AUTH_B = async () => ({ access: "tok-B", refresh: "rt-B", accountId: "b@example.invalid", type: "oauth" })

test("470 组合体响应按 counterabuse 处理并落盘冷却：换新宿主进程也拦住，零请求", async () => {
  _testing.resetRuntime()
  let calls = 0
  const body = JSON.stringify({
    success: false,
    error: { code: "suspicious_activity", status_code: 470, message: "request blocked by counterabuse" },
  })
  const transport = {
    async fetch(url, init) {
      calls += 1
      if (url.endsWith("/key-exchange")) return keyExchangeResponse(init).res
      return new Response(body, { status: 470 })
    },
  }
  const p1 = await DiaPlugin({ transport })
  const res1 = await chatRequest(await p1.auth.loader(AUTH_A))
  const b1 = await res1.json()
  assert.equal(res1.status, 470)
  assert.equal(b1.error.code, "dia_counterabuse", "组合体不能被判成封号")
  assert.equal(calls, 2)

  // 模拟新宿主进程：新建插件实例，同一账号；transport 仍计数
  const p2 = await DiaPlugin({ transport })
  const res2 = await chatRequest(await p2.auth.loader(AUTH_A))
  const b2 = await res2.json()
  assert.equal(res2.status, 470)
  assert.equal(b2.error.code, "dia_counterabuse")
  assert.equal(calls, 2, "冷却期内一个字节都不该发出去")

  // 另一账号不受连坐
  await chatRequest(await p2.auth.loader(AUTH_B)).catch(() => {})
  assert.ok(calls > 2, "B 号应照常发送，不被 A 号的冷却挡住")
  _testing.resetRuntime()
})

test("账号级 470 冷却期内映射回 dia_banned / 470，不变成 dia_blocked / 502", async () => {
  _testing.resetRuntime()
  const body = JSON.stringify({ error: { code: "suspicious_activity", message: "account_mining" } })
  const transport = {
    async fetch(url, init) {
      if (url.endsWith("/key-exchange")) return keyExchangeResponse(init).res
      return new Response(body, { status: 470 })
    },
  }
  const p = await DiaPlugin({ transport })
  const res1 = await chatRequest(await p.auth.loader(AUTH_A))
  const b1 = await res1.json()
  assert.equal(b1.error.code, "dia_banned")
  const res2 = await chatRequest(await p.auth.loader(AUTH_A))
  const b2 = await res2.json()
  assert.equal(res2.status, 470)
  assert.equal(b2.error.code, "dia_banned")
  _testing.resetRuntime()
})

test("只允许回环 CDP 地址；伪造的非回环端点记录被拒绝", async () => {
  const { isLoopbackWebSocket } = chromiumInternal
  assert.equal(isLoopbackWebSocket("ws://127.0.0.1:9222/devtools/browser/x"), true)
  assert.equal(isLoopbackWebSocket("ws://[::1]:9222/x"), true)
  assert.equal(isLoopbackWebSocket("ws://192.168.1.5:9222/x"), false)
  assert.equal(isLoopbackWebSocket("https://127.0.0.1:9222/x"), false)
  assert.equal(isLoopbackWebSocket("not a url"), false)

  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "dia-cdp-bad-"))
  fs.writeFileSync(
    path.join(stateDir, "cdp-endpoint.json"),
    JSON.stringify({
      port: 12345,
      wsUrl: "ws://10.0.0.9:12345/devtools/browser/x",
      pid: process.pid,
      profileDir: path.join(stateDir, "chromium-profile"),
      proxy: "",
    }),
  )
  const t = new ChromiumTransport({ stateDir, executablePath: path.join(stateDir, "nope.exe") })
  await assert.rejects(() => t.fetch("https://example.invalid/x", {}, { launch: false }), (err) => {
    assert.equal(err.reason, "no-launch")
    return true
  })
})

test("额度读取撞上 403 会落入风控账本：下一次直接拒绝，不再发请求", async () => {
  _testing.resetRuntime()
  let calls = 0
  const plugin = await DiaPlugin({
    transport: {
      async fetch() {
        calls += 1
        return new Response("<title>Attention Required! | Cloudflare</title>", { status: 403 })
      },
    },
  })
  const auth = { access: "tok-U", refresh: "rt-U", accountId: "u@example.invalid" }
  const first = await plugin.auth.usage(async () => auth)
  assert.match(first.error, /403|Cloudflare/)
  assert.equal(calls, 1)
  // 续期/额度共用冷却账本：同一账号的额度调用在冷却期内零请求
  const second = await plugin.auth.usage(async () => auth)
  assert.match(second.error, /403|Cloudflare|冷却|不再发请求/)
  assert.equal(calls, 1)
  _testing.resetRuntime()
})

test("取消流时的 abort 表达式把 requestId 当字符串传入（不能是裸 UUID）", async () => {
  const source = fs.readFileSync(new URL("../src/chromium.mjs", import.meta.url), "utf8")
  assert.ok(source.includes("window.__diaAbort(${JSON.stringify(requestId)})"), "abort 必须 JSON.stringify(requestId)")
  assert.ok(!source.includes("window.__diaAbort(${requestId})"), "裸 requestId 会在页面里报错")
})
