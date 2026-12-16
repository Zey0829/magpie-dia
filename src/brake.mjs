import fs from "node:fs"
import path from "node:path"

/**
 * 风控闸：被上游拒过一次之后，一段时间内**不再发任何请求**。
 *
 * 为什么要有它：上游是按行为判人的。短时间内连着被 470/403，最坏的结果不是这次失败，
 * 是号被标记。插件自己都忘了刚才被拒过，客户端一重试就又发一条 —— 那才是真正的风险。
 *
 * 两种拒绝的冷却不同：
 *   470 counterabuse（风控判定）  10 分钟，且必须用户主动「我已换好」才提前解除
 *   403 Cloudflare（出口被封）     3 分钟，换节点后自然会过去
 *
 * 冷却期内的请求**一个字节都不发出去**，直接把原因和时间告诉调用方。
 */
export const REJECT_COOLDOWN_MS = {
  counterabuse: 10 * 60_000,
  blocked: 3 * 60_000,
  // suspicious_activity 有两种可能：账号被标记，或传输层判定升级。
  // 官方客户端在 Win10 上装不了（Dia 要求 Windows 11），所以这两种在本机分不开——
  // 取 60 分钟：够长到不当场连撞，又不至于把一个还能用的号停掉一天。
  banned: 60 * 60_000,
}

export function createRejectionBrake({ now = () => Date.now(), cooldowns = REJECT_COOLDOWN_MS } = {}) {
  let until = 0
  let reason = ""
  let hits = 0

  return {
    /** 现在还能不能发。返回 null 表示可以，否则返回该报给用户的话。 */
    check() {
      const t = now()
      if (until && t < until) {
        const wait = Math.ceil((until - t) / 1000)
        return {
          code: reason,
          wait,
          message:
            reason === "banned"
              ? `上游把这次调用标成可疑活动（470 suspicious_activity）：可能是账号被标记，也可能只是传输层。本机是 Win10，官方 Dia 客户端装不了（要求 Win11），所以要去一台 Win11 或 Mac 上登官方端试一句——能聊就是传输层，等 ${wait} 秒再试；聊不了才是真封，换号。`
              : reason === "counterabuse"
                ? `上游刚把请求判成非官方客户端（470）。为了不把号搞进风控，${wait} 秒内不再发请求；等一会儿再试。`
                : `出口刚被 Cloudflare 挡住（403）。${wait} 秒内不再发请求；换个节点会更快。`,
        }
      }
      if (until && t >= until) {
        until = 0
        reason = ""
      }
      return null
    },
    /** 被拒之后记账。连续被拒会叠加冷却（最多翻倍一次），避免「等 3 分钟再撞一次」。 */
    trip(kind) {
      hits += 1
      const base = cooldowns[kind] ?? cooldowns.blocked
      const factor = hits >= 2 ? 2 : 1
      until = now() + base * factor
      reason = kind
      return { until, reason, hits }
    },
    /** 真成功了就清零。 */
    reset() {
      until = 0
      reason = ""
      hits = 0
    },
    /** 用户明确说「我换好了」时手动解除。 */
    clear() {
      until = 0
      reason = ""
    },
    /**
     * 把上一次进程记下的冷却搬回来。
     * 宿主的插件宿主是短命的：每次调用常常是一个新进程，进程内冷却跨不过去 ——
     * 于是同一个号每八十秒被重试一次，每次还顺手拉起一台浏览器。
     */
    restore(state) {
      const u = Number(state?.until)
      if (!Number.isFinite(u) || u <= now()) return false
      until = u
      reason = String(state?.reason || "blocked")
      hits = Number(state?.hits) || 1
      return true
    },
    get state() {
      return { until, reason, hits }
    },
  }
}

/** 真机探测闸（doctor --probe 与 smoke-transport 共用）：落盘 10 分钟冷却，失败也计数。 */
export const PROBE_COOLDOWN_MS = 10 * 60_000
export function probeGateFile(stateDir) {
  return path.join(stateDir, "probe-brake.json")
}
export function probeGateStatus(stateDir, { now = () => Date.now(), cooldownMs = PROBE_COOLDOWN_MS } = {}) {
  try {
    const raw = JSON.parse(fs.readFileSync(probeGateFile(stateDir), "utf8"))
    const at = Number(raw?.at) || 0
    const wait = cooldownMs - (now() - at)
    if (wait > 0) return { allowed: false, waitMs: wait, at }
  } catch {
    // 没有记录或坏了：当作可以
  }
  return { allowed: true, waitMs: 0, at: 0 }
}
/** 先用独占锁文件占位，再原子改名成正式记录 —— 并发调用只有一个能拿到额度。 */
export function acquireProbeSlot(stateDir, { now = () => Date.now(), cooldownMs = PROBE_COOLDOWN_MS } = {}) {
  const status = probeGateStatus(stateDir, { now, cooldownMs })
  if (!status.allowed) return { ok: false, waitMs: status.waitMs, reason: "cooldown" }
  const file = probeGateFile(stateDir)
  const lock = file + ".lock"
  try {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  } catch (err) {
    return { ok: false, waitMs: 0, reason: "cannot-write", error: String(err?.message || err) }
  }
  let fd = null
  try {
    try {
      fd = fs.openSync(lock, "wx")
    } catch (err) {
      if (err?.code !== "EEXIST") return { ok: false, waitMs: 0, reason: "cannot-write", error: String(err?.message || err) }
      // 锁文件可能来自中途退出的进程：超过 30 秒或记录进程已死就回收一次
      let stale = false
      try {
        const raw = JSON.parse(fs.readFileSync(lock, "utf8"))
        const at = Number(raw?.at) || 0
        const pid = Number(raw?.pid) || 0
        let alive = false
        try {
          if (pid > 0) { process.kill(pid, 0); alive = true }
        } catch {
          alive = false
        }
        stale = !alive || now() - at > 30_000
      } catch {
        stale = true
      }
      if (!stale) return { ok: false, waitMs: 0, reason: "busy" }
      try { fs.rmSync(lock, { force: true }) } catch {}
      try {
        fd = fs.openSync(lock, "wx")
      } catch {
        return { ok: false, waitMs: 0, reason: "busy" }
      }
    }
    fs.writeFileSync(fd, JSON.stringify({ at: now(), pid: process.pid }))
    try {
      fs.renameSync(lock, file)
    } catch {
      fs.writeFileSync(file, JSON.stringify({ at: now(), pid: process.pid }), { mode: 0o600 })
      try { fs.rmSync(lock, { force: true }) } catch {}
    }
    return { ok: true, waitMs: 0 }
  } catch (err) {
    return { ok: false, waitMs: 0, reason: "cannot-write", error: String(err?.message || err) }
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd) } catch {}
    }
    try { if (fs.existsSync(lock)) fs.rmSync(lock, { force: true }) } catch {}
  }
}
