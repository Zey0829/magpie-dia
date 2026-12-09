import assert from "node:assert/strict"
import crypto from "node:crypto"
import test from "node:test"

import {
  _pureAead,
  openErrorBody,
  aeadOpen,
  aeadSeal,
  buildRequestBodyAad,
  buildResponseEventAad,
  contextHeader,
  generateClientKeyPair,
  newContext,
  openEvent,
  parseContextHeader,
  sealBody,
} from "../src/watchtower.mjs"

const KEY = Buffer.from("50b76db2577631b4aad5edda306429d566e3dfa9b507a54c370affd4b2629442", "hex")
const CTX = Buffer.from("0123456789abcdef", "utf8")
const PATH = "/claude/messages"

test("请求 AAD 的字节布局与逆向结果逐字节一致", () => {
  const aad = buildRequestBodyAad(CTX, PATH)
  const expected = Buffer.concat([
    Buffer.from("ai-watchtower/e2e/v1", "utf8"),
    Buffer.from([0x00, 0x00]),
    CTX,
    Buffer.from([0, 0, 0, 0, 0, 0, 0, 4]),
    Buffer.from("POST", "utf8"),
    Buffer.from([0, 0, 0, 0, 0, 0, 0, PATH.length]),
    Buffer.from(PATH, "utf8"),
    Buffer.alloc(16),
    Buffer.from([0, 0, 0, 0, 0, 0, 0, 4]),
    Buffer.from("body", "utf8"),
  ])
  assert.deepEqual(Array.from(aad), Array.from(expected))
})

test("响应 AAD 的字节布局：00 01 + seq + status + sse:事件名", () => {
  const aad = buildResponseEventAad(CTX, { path: PATH, seq: 7, status: "200", event: "message_start" })
  const expected = Buffer.concat([
    Buffer.from("ai-watchtower/e2e/v1", "utf8"),
    Buffer.from([0x00, 0x01]),
    CTX,
    Buffer.from([0, 0, 0, 0, 0, 0, 0, 4]),
    Buffer.from("POST", "utf8"),
    Buffer.from([0, 0, 0, 0, 0, 0, 0, PATH.length]),
    Buffer.from(PATH, "utf8"),
    Buffer.from([0, 0, 0, 0, 0, 0, 0, 7]),
    Buffer.from([0, 0, 0, 0, 0, 0, 0, 3]),
    Buffer.from("200", "utf8"),
    Buffer.from([0, 0, 0, 0, 0, 0, 0, 17]),
    Buffer.from("sse:message_start", "utf8"),
  ])
  assert.deepEqual(Array.from(aad), Array.from(expected))
})

test("原生实现与纯 JS 实现产出同一份密文", () => {
  const nonce = Buffer.alloc(12, 9)
  const plaintext = Buffer.from('{"hello":"世界"}', "utf8")
  const aad = buildRequestBodyAad(CTX, PATH)
  const native = aeadSeal(KEY, nonce, plaintext, aad)
  const pure = _pureAead.seal(KEY, nonce, plaintext, aad)
  assert.deepEqual(Array.from(native), Array.from(pure))
  assert.deepEqual(Array.from(_pureAead.open(KEY, nonce, pure, aad)), Array.from(plaintext))
})

test("封包再开包：wire = nonce‖密文，长度与内容都对得上", () => {
  const plaintext = Buffer.from(JSON.stringify({ model: "claude-opus-5-5" }), "utf8")
  const wire = sealBody(plaintext, KEY, CTX, PATH)
  assert.equal(wire.length, 12 + plaintext.length + 16)
  const nonce = wire.subarray(0, 12)
  const sealed = wire.subarray(12)
  assert.deepEqual(Array.from(aeadOpen(KEY, nonce, sealed, buildRequestBodyAad(CTX, PATH))), Array.from(plaintext))
})

test("密文被改一个字节就解不开（tag 校验真的在跑）", () => {
  const plaintext = Buffer.from("abc", "utf8")
  const wire = sealBody(plaintext, KEY, CTX, PATH)
  wire[wire.length - 1] ^= 0x01
  assert.throws(() => aeadOpen(KEY, wire.subarray(0, 12), wire.subarray(12), buildRequestBodyAad(CTX, PATH)))
})

test("SSE 事件：seq 与事件名一起进 AAD，错一个就解不开", () => {
  const json = Buffer.from('{"type":"message_start"}', "utf8")
  const nonce = Buffer.alloc(12, 3)
  const sealed = aeadSeal(KEY, nonce, json, buildResponseEventAad(CTX, { path: PATH, seq: 2, status: "200", event: "sse:message_start" }))
  const b64 = Buffer.concat([nonce, sealed]).toString("base64")
  assert.deepEqual(
    Array.from(openEvent(b64, KEY, CTX, { path: PATH, seq: 2, status: "200", event: "message_start" })),
    Array.from(json),
  )
  assert.throws(() => openEvent(b64, KEY, CTX, { path: PATH, seq: 3, status: "200", event: "message_start" }))
  assert.throws(() => openEvent(b64, KEY, CTX, { path: PATH, seq: 2, status: "200", event: "content_block_delta" }))
})

test("context 头是 v1:base64url 且能原样解析回来", () => {
  const ctx = newContext()
  assert.equal(ctx.length, 16)
  const header = contextHeader(ctx)
  assert.match(header, /^v1:[A-Za-z0-9_-]+$/)
  assert.deepEqual(Array.from(parseContextHeader(header)), Array.from(ctx))
  assert.throws(() => parseContextHeader("v2:abc"))
})

test("ECDH：两端算出的 sessionKey 相同，且等于 SHA256(shared)", () => {
  const ours = generateClientKeyPair()
  const server = crypto.createECDH("prime256v1")
  server.generateKeys()
  // 服务端回的是 64 字节 X‖Y（无 0x04 前缀）
  const serverPublicRaw = server.getPublicKey().subarray(1)
  const sessionKey = ours.finish(serverPublicRaw)
  const shared = server.computeSecret(ours.publicKey)
  assert.deepEqual(Array.from(sessionKey), Array.from(crypto.createHash("sha256").update(shared).digest()))
  assert.equal(sessionKey.length, 32)
})

test("加密错误体：AAD 事件名是 body，seq 按 [1,0] 试", () => {
  const payload = Buffer.from('{"error":{"message":"额度已用完"}}', "utf8")
  const nonce = Buffer.alloc(12, 7)
  // 用 seq=1 封（上游实际就这么发）
  const sealed = aeadSeal(KEY, nonce, payload, buildResponseEventAad(CTX, { path: PATH, seq: 1, status: "400", event: "body" }))
  const wire = Buffer.concat([nonce, sealed]).toString("base64")
  const plain = openErrorBody(wire, KEY, CTX, { path: PATH, status: "400" })
  assert.ok(plain, "应当能解开")
  assert.match(plain.toString("utf8"), /额度已用完/)
})

test("加密错误体：给了错的密钥返回 null，不抛也不吐乱码", () => {
  const payload = Buffer.from("{}", "utf8")
  const nonce = Buffer.alloc(12, 9)
  const sealed = aeadSeal(KEY, nonce, payload, buildResponseEventAad(CTX, { path: PATH, seq: 1, status: "500", event: "body" }))
  const wire = Buffer.concat([nonce, sealed]).toString("base64")
  assert.equal(openErrorBody(wire, Buffer.alloc(32, 1), CTX, { path: PATH, status: "500" }), null)
  assert.equal(openErrorBody("not-base64!!", KEY, CTX, { path: PATH, status: "500" }), null)
})
