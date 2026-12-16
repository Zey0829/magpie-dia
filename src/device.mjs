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
 * 损坏或不可读时先备份再报错，绝不静默换一个新身份。
 */
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { atomicWriteJson } from "./state-file.mjs"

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
  let warnedWriteFailure = false
  let backedUp = false

  function backupAndThrow(reason) {
    let backup = "(备份失败)"
    if (!backedUp) {
      backup = `${file}.corrupt-${Date.now()}`
      try {
        fs.copyFileSync(file, backup)
        backedUp = true
      } catch {
        backup = "(备份失败)"
      }
    }
    throw new Error(
      `设备身份文件损坏（${file}）：${reason}。原文件已备份到 ${backup}；请恢复该文件或手动删除后再登录，插件不会静默换设备身份。`,
    )
  }

  function readFileOnce() {
    if (!persist || !file) return { status: "missing" }
    let text
    try {
      text = fs.readFileSync(file, "utf8")
    } catch (err) {
      if (err?.code === "ENOENT") return { status: "missing" }
      throw new Error(`设备身份文件不可读（${file}）：${err?.message || err}。请检查磁盘权限后再试，插件不会换一个新身份。`)
    }
    try {
      return { status: "ok", data: JSON.parse(text) }
    } catch {
      // 损坏：先备份原文件，然后明确报错，不自动轮换身份
      backupAndThrow("不是合法 JSON")
    }
  }

  function load() {
    if (cached) return cached
    const read = readFileOnce()
    if (read.status === "ok" && (!read.data || typeof read.data !== "object" || Array.isArray(read.data))) {
      backupAndThrow("顶层不是对象")
    }
    const raw = read.status === "ok" ? read.data : null

    let seed = null
    if (typeof raw?.deviceSeed === "string") {
      const decoded = Buffer.from(raw.deviceSeed, "base64url")
      if (decoded.length === 32) seed = decoded
    }
    // 文件存在且是合法 JSON，但关键字段坏了：同样先备份再报错，不能生成新身份把原文件覆盖掉
    if (raw) {
      if (!seed) backupAndThrow("deviceSeed 缺失或不是 32 字节")
      if (!UUID_RE.test(String(raw?.deviceId || ""))) backupAndThrow("deviceId 缺失或格式不对")
      if (!TELEMETRY_RE.test(String(raw?.telemetryId || ""))) backupAndThrow("telemetryId 缺失或格式不对")
    }
    const deviceUuid = UUID_RE.test(String(raw?.deviceId || "")) ? String(raw.deviceId).toUpperCase() : crypto.randomUUID().toUpperCase()
    const telemetryId = TELEMETRY_RE.test(String(raw?.telemetryId || "")) ? String(raw.telemetryId) : crypto.randomBytes(32).toString("hex")

    cached = { seed: seed || crypto.randomBytes(32), deviceUuid, telemetryId }

    const needsWrite = !seed || !UUID_RE.test(String(raw?.deviceId || "")) || !TELEMETRY_RE.test(String(raw?.telemetryId || ""))
    if (persist && file && needsWrite) {
      const written = atomicWriteJson(
        file,
        {
          deviceSeed: cached.seed.toString("base64url"),
          deviceId: cached.deviceUuid,
          telemetryId: cached.telemetryId,
        },
        { mode: 0o600 },
      )
      if (!written && !warnedWriteFailure) {
        warnedWriteFailure = true
        try {
          process.stderr.write(`dia-plugin device-unwritable: 无法写入 ${file}；本次使用临时身份，登录态可能被判异地。\n`)
        } catch {
          // ignore
        }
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
