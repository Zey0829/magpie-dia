/**
 * 风控闸账本：每个账号一份冷却，落盘到状态目录，跨短命宿主进程生效。
 *
 * 为什么落盘：magpie 插件宿主常常每个请求一个新进程，停留在内存里的冷却等于没有。
 * 为什么要按账号分开：旧号的冷却挡住新号是最难查的故障；反过来一个号成功也不能
 * 把别的号的冷却清掉。
 */
import fs from "node:fs"
import { readJsonSafe, atomicWriteJson } from "./state-file.mjs"

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    // ignore
  }
}

/** 跨进程最多等 ~100ms 的写锁；拿不到就退化为无锁写（单机最坏只丢一次更新）。 */
function withLedgerLock(file, fn) {
  if (!file) return fn()
  const lock = file + ".lock"
  for (let i = 0; i < 20; i++) {
    let fd = null
    try {
      fs.mkdirSync(requireDir(file), { recursive: true, mode: 0o700 })
      fd = fs.openSync(lock, "wx")
      return fn()
    } catch (err) {
      if (err?.code !== "EEXIST") return fn()
      sleepSync(10)
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd) } catch {}
        try { fs.rmSync(lock, { force: true }) } catch {}
      }
    }
  }
  return fn()
}

function requireDir(file) {
  const i = Math.max(file.lastIndexOf("/"), file.lastIndexOf("\\"))
  return i > 0 ? file.slice(0, i) : "."
}
import { createRejectionBrake, REJECT_COOLDOWN_MS } from "./brake.mjs"

export function createBrakeLedger({ file, now = () => Date.now(), cooldowns = REJECT_COOLDOWN_MS } = {}) {
  const cache = new Map()
  const resolveFile = () => (typeof file === "function" ? file() : file)

  function readLedger() {
    const f = resolveFile()
    if (!f) return {}
    const raw = readJsonSafe(f)
    if (!raw.ok) return {}
    return raw.value && typeof raw.value === "object" && !Array.isArray(raw.value) ? raw.value : {}
  }

  function saveLedger(ledger) {
    const f = resolveFile()
    if (!f) return false
    const t = now()
    for (const [k, v] of Object.entries(ledger)) {
      if (!(Number(v?.until) > t)) delete ledger[k]
    }
    return atomicWriteJson(f, ledger, { mode: 0o600 })
  }

  function get(key) {
    const k = String(key || "default")
    const onDisk = readLedger()[k]
    let brake = cache.get(k)
    if (!brake) {
      brake = createRejectionBrake({ now, cooldowns })
      brake.restore(onDisk)
      cache.set(k, brake)
      return brake
    }
    // 其它宿主进程可能刚写入/清除了冷却：每次从盘上同步（文件很小）
    if (onDisk) {
      if (brake.state.until !== Number(onDisk?.until) || brake.state.reason !== String(onDisk?.reason || "")) brake.restore(onDisk)
    } else if (brake.state.until > 0) {
      brake.clear()
    }
    return brake
  }

  return {
    check(key) {
      return get(key).check()
    },
    trip(key, kind) {
      const k = String(key || "default")
      return withLedgerLock(resolveFile(), () => {
        const brake = get(k)
        const out = brake.trip(kind)
        const ledger = readLedger()
        ledger[k] = brake.state
        saveLedger(ledger)
        return out
      })
    },
    reset(key) {
      const k = String(key || "default")
      withLedgerLock(resolveFile(), () => {
        get(k).reset()
        const ledger = readLedger()
        delete ledger[k]
        saveLedger(ledger)
      })
    },
    clear(key) {
      const k = String(key || "default")
      withLedgerLock(resolveFile(), () => {
        get(k).clear()
        const ledger = readLedger()
        delete ledger[k]
        saveLedger(ledger)
      })
    },
    state(key) {
      return get(key).state
    },
    clearAll() {
      cache.clear()
      const f = resolveFile()
      if (!f) return
      try {
        // 只清理账本文件本身，不碰状态目录里的其他文件
        fs.rmSync(f, { force: true })
      } catch {
        // ignore
      }
    },
  }
}
