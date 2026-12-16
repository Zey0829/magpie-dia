import assert from "node:assert/strict"
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { DiaPlugin, _testing } from "../index.mjs"
import { aeadSeal, buildResponseEventAad, parseContextHeader } from "../src/watchtower.mjs"

process.env.DIA_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "dia-empty-state-"))
const PATH = "/claude/messages"

function frame(key, ctx, seq, event, payload) {
  const json = Buffer.from(JSON.stringify(payload), "utf8")
  const nonce = crypto.randomBytes(12)
  const sealed = aeadSeal(key, nonce, json, buildResponseEventAad(ctx, { path: PATH, seq, status: "200", event }))
  return `event: ${event}\ndata: ${Buffer.concat([nonce, sealed]).toString("base64")}\n\n`
}

function emptyTurnTransport() {
  const server = crypto.createECDH("prime256v1")
  server.generateKeys()
  return {
    async fetch(url, init) {
      if (url.endsWith("/key-exchange")) {
        const shared = server.computeSecret(Buffer.from(JSON.parse(init.body).clientPublicKey, "base64"))
        this.sessionKey = crypto.createHash("sha256").update(shared).digest()
        return new Response(
          JSON.stringify({
            result: {
              serverEphemeralPublicKey: server.getPublicKey().subarray(1).toString("base64"),
              encryptedSharedSecret: "kms",
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      const ctx = parseContextHeader(init.headers["x-bcny-encryption-context"])
      const sse =
        frame(this.sessionKey, ctx, 0, "message_start", {
          type: "message_start",
          message: { id: "msg_empty", model: "claude-haiku-5-5", usage: { input_tokens: 1, output_tokens: 0 } },
        }) +
        frame(this.sessionKey, ctx, 1, "session_metadata", {
          backend_hint: "aig-claude-bedrock",
          accumulated_risk: { last_processed_msg_index: 2 },
        })
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } })
    },
  }
}

async function run(stream) {
  _testing.resetRuntime()
  const hooks = await DiaPlugin({ transport: emptyTurnTransport() })
  const loader = await hooks.auth.loader(async () => ({ access: `tok-empty-${Math.random()}`, refresh: "rt", type: "oauth" }))
  const res = await loader.fetch("https://ai-service.diabrowser.engineering/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-magpie-session": "s" },
    body: JSON.stringify({
      model: "claude-haiku-5-5",
      max_tokens: 16,
      stream,
      messages: [{ role: "user", content: "hi" }],
    }),
  })
  return { res, text: await res.text() }
}

test("空回合（200 只有 message_start + session_metadata）流式：补合法收尾，不给半截流", async () => {
  const { res, text } = await run(true)
  assert.equal(res.status, 200)
  assert.match(text, /event: message_start/)
  assert.match(text, /event: message_delta/)
  assert.match(text, /"stop_reason":"end_turn"/)
  assert.match(text, /event: message_stop/, "必须有 message_stop 收尾")
  assert.doesNotMatch(text, /session_metadata/)
  _testing.resetRuntime()
})

test("空回合非流式：返回空 content 的合法 message，不报上游错误", async () => {
  const { res, text } = await run(false)
  assert.equal(res.status, 200)
  const msg = JSON.parse(text)
  assert.equal(msg.type, "message")
  assert.deepEqual(msg.content, [])
  assert.equal(msg.stop_reason, "end_turn")
  _testing.resetRuntime()
})
