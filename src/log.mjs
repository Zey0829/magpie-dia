/**
 * 一行一事件的诊断日志。
 *
 * 为什么需要：宿主把插件的 stdout/stderr 收进自己的日志，但插件平时什么都不说 ——
 * 出问题时只能看到「回答变短了」这种结果，看不到原因（例如丢了几帧、密钥重协商了几次）。
 *
 * 规矩：
 *   · **只写 stderr**，一行一个 JSON，方便 grep；不写文件、不占用户磁盘。
 *   · **绝不写凭据**：token / cookie / 邮箱 / 设备签名一律不进日志。只写计数、状态码、路径。
 *   · 默认只输出 warn/error；`DIA_DEBUG=1` 时把 info 也打出来。
 */
const DEBUG = process.env.DIA_DEBUG === "1" || process.env.DIA_DEBUG === "true"

const SECRET_KEYS = /token|secret|cookie|authorization|signature|password|email/i

function scrub(fields) {
  const out = {}
  for (const [k, v] of Object.entries(fields || {})) {
    if (SECRET_KEYS.test(k)) {
      out[k] = "[redacted]"
      continue
    }
    if (typeof v === "string" && v.length > 200) out[k] = v.slice(0, 200) + "…"
    else out[k] = v
  }
  return out
}

function emit(level, event, fields) {
  if (level === "info" && !DEBUG) return
  const line = JSON.stringify({ t: new Date().toISOString(), lvl: level, ev: event, ...scrub(fields) })
  try {
    process.stderr.write("dia-plugin " + line + "\n")
  } catch {
    // 宿主不收 stderr 也不能让插件崩
  }
}

export const log = {
  info: (event, fields) => emit("info", event, fields),
  warn: (event, fields) => emit("warn", event, fields),
  error: (event, fields) => emit("error", event, fields),
  get debug() {
    return DEBUG
  },
}
