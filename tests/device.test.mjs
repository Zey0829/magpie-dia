import assert from "node:assert/strict"
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { createDeviceIdentity, publicKeyFromSeed } from "../src/device.mjs"

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "dia-device-"))
}

test("设备身份落盘后复用：同一目录两次拿到同一 UUID 与同一遥测 id", () => {
  const dir = tempDir()
  const a = createDeviceIdentity({ stateDir: dir })
  const b = createDeviceIdentity({ stateDir: dir })
  assert.equal(a.deviceId, b.deviceId)
  assert.equal(a.telemetryId, b.telemetryId)
  assert.match(a.deviceId, /^[0-9A-F]{8}(-[0-9A-F]{4}){3}-[0-9A-F]{12}$/)
  assert.match(a.telemetryId, /^[0-9a-f]{64}$/)
})

test("不同目录就是不同设备（不会串号）", () => {
  const a = createDeviceIdentity({ stateDir: tempDir() })
  const b = createDeviceIdentity({ stateDir: tempDir() })
  assert.notEqual(a.deviceId, b.deviceId)
  assert.notEqual(a.telemetryId, b.telemetryId)
})

test("头与 body 的签名块同源，且都能用公钥验过", () => {
  const dir = tempDir()
  const device = createDeviceIdentity({ stateDir: dir })
  const now = 1_790_000_000_000
  const header = device.signedHeader(now)
  const fields = device.deviceFields(now)

  assert.equal(header, `${device.deviceId}:${fields.deviceSignature}`)

  const blob = Buffer.from(fields.deviceSignature, "base64url").toString("ascii")
  const [tsHex, sigHex, pubHex] = blob.split("|")
  assert.equal(Buffer.from(tsHex, "hex").toString("utf8"), String(now))

  const stored = JSON.parse(fs.readFileSync(path.join(dir, "device.json"), "utf8"))
  const seed = Buffer.from(stored.deviceSeed, "base64url")
  const pub = publicKeyFromSeed(seed)
  assert.equal(pubHex, pub.toString("hex"))

  const ok = crypto.verify(
    null,
    Buffer.from(`${device.deviceId}|${now}`, "utf8"),
    crypto.createPublicKey({ key: buildSpki(pub), format: "der", type: "spki" }),
    Buffer.from(sigHex, "hex"),
  )
  assert.equal(ok, true, "签名必须能被自己的公钥验过")
})

test("只读盘也不会崩（persist 关掉就每次新设备，但不抛）", () => {
  const device = createDeviceIdentity({ stateDir: "", persist: false })
  assert.ok(device.deviceId)
  assert.equal(device.signedHeader(1).startsWith(device.deviceId + ":"), true)
})

test("坏掉的 device.json 先备份再报错，不静默换新身份", () => {
  const dir = tempDir()
  const file = path.join(dir, "device.json")
  fs.writeFileSync(file, "{not json")
  const device = createDeviceIdentity({ stateDir: dir })
  assert.throws(() => device.deviceId, /设备身份文件损坏/)
  const backups = fs.readdirSync(dir).filter((f) => f.startsWith("device.json.corrupt-"))
  assert.equal(backups.length, 1, "原文件要先备份")
  assert.equal(fs.readFileSync(path.join(dir, backups[0]), "utf8"), "{not json")
  assert.equal(fs.readFileSync(file, "utf8"), "{not json", "原文件不被覆盖")
})

function buildSpki(rawPublicKey) {
  // Ed25519 SPKI 前缀 + 32 字节公钥
  const prefix = Buffer.from("302a300506032b6570032100", "hex")
  return Buffer.concat([prefix, rawPublicKey])
}

test("合法 JSON 但形状不对的 device.json 也先备份再报错，不生成新身份", () => {
  const dir = tempDir()
  const file = path.join(dir, "device.json")
  fs.writeFileSync(file, "{}")
  const device = createDeviceIdentity({ stateDir: dir })
  assert.throws(() => device.deviceId, /设备身份文件损坏/)
  assert.equal(fs.readFileSync(file, "utf8"), "{}", "原文件不被覆盖")
  assert.equal(fs.readdirSync(dir).filter((f) => f.startsWith("device.json.corrupt-")).length, 1)
})
