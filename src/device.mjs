/**
 * 设备身份。Dia 有两套设备标识，别混：
 *
 *   签名用的 UUID（大写带连字符）→ 头里的 X-Dia-Device-Id 与 body 的 deviceId
 *   遥测用的 64 位小写 hex      → 请求体 metadata.user_id 里的 device_id
 *
 * 头与 body 里的 deviceSignature 是同一份东西：
 *   base64url( hex(毫秒时间戳) | hex(Ed25519 签名) | hex(公钥) )
 * 签名内容是 "<UUID>|<毫秒时间戳>"（十进制字符串）。
 *
 * 种子落盘一次长期复用；换种子等于换设备，登录态会被判成异地。
 */
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"

const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex")
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const TELEMETRY_RE = /^[0-9a-f]{64}$/

function privateKeyFromSeed(seed) {
  const der = Buffer.concat([PKCS8_ED25519_PREFIX, seed])
  return crypto.createPrivateKey({ key: der, format: "der", type: "pkcs8" })
}

export function publicKeyFromSeed(seed) {
  const spki = crypto.createPublicKey(privateKeyFromSeed(seed)).export({ type: "spki", format: "der" })
  return spki.subarray(spki.length - 32)
}

export function createDeviceIdentity({ stateDir, persist = true } = {}) {
  const file = stateDir ? path.join(stateDir, "device.json") : ""
  let cached = null

  function readFileOnce() {
    if (!persist || !file) return null
    try {
      return JSON.parse(fs.readFileSync(file, "utf8"))
    } catch {
      return null
    }
  }

  function load() {
    if (cached) return cached
    const raw = readFileOnce()

    let seed = null
    if (typeof raw?.deviceSeed === "string") {
      const decoded = Buffer.from(raw.deviceSeed, "base64url")
      if (decoded.length === 32) seed = decoded
    }
    const deviceUuid = UUID_RE.test(String(raw?.deviceId || "")) ? String(raw.deviceId).toUpperCase() : crypto.randomUUID().toUpperCase()
    const telemetryId = TELEMETRY_RE.test(String(raw?.telemetryId || "")) ? String(raw.telemetryId) : crypto.randomBytes(32).toString("hex")

    cached = { seed: seed || crypto.randomBytes(32), deviceUuid, telemetryId }

    if (persist && file && (!seed || !UUID_RE.test(String(raw?.deviceId || "")) || !TELEMETRY_RE.test(String(raw?.telemetryId || "")))) {
      try {
        fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
        fs.writeFileSync(
          file,
          JSON.stringify(
            {
              deviceSeed: cached.seed.toString("base64url"),
              deviceId: cached.deviceUuid,
              telemetryId: cached.telemetryId,
            },
            null,
            2,
          ),
          { mode: 0o600 },
        )
      } catch {
        // 只读盘也能跑，只是每次启动换设备
      }
    }
    return cached
  }

  /** 头与 body 共用的签名块。 */
  function signedBlob(nowMs = Date.now()) {
    const { seed, deviceUuid } = load()
    const ts = String(Math.floor(Number(nowMs)))
    const tsHex = Buffer.from(ts, "utf8").toString("hex")
    const sigHex = crypto
      .sign(null, Buffer.from(`${deviceUuid}|${ts}`, "utf8"), privateKeyFromSeed(seed))
      .toString("hex")
    const pubHex = publicKeyFromSeed(seed).toString("hex")
    return Buffer.from(`${tsHex}|${sigHex}|${pubHex}`, "utf8").toString("base64url")
  }

  return {
    /** 签名用的设备 UUID。 */
    get deviceId() {
      return load().deviceUuid
    },
    /** metadata.user_id 里那个 64 位小写 hex，与上面那套是两个标识。 */
    get telemetryId() {
      return load().telemetryId
    },
    /** X-Dia-Device-Id 的形状：<UUID>:<签名块> */
    signedHeader(nowMs = Date.now()) {
      return `${load().deviceUuid}:${signedBlob(nowMs)}`
    },
    /** initialAuth / refreshToken 的 body 字段。设备签名与头里是同一块，不是对 JSON 再签一次。 */
    deviceFields(nowMs = Date.now()) {
      return { deviceId: load().deviceUuid, deviceSignature: signedBlob(nowMs) }
    },
  }
}
