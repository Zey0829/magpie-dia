/**
 * 状态文件的小工具：原子写、容错读、目录权限收紧。
 *
 * 为什么单独拆出来：风控冷却、设备身份、续期冷却都是短命宿主之间共享的状态，
 * 直接 writeFileSync 一旦写了一半就留下半截 JSON；读的时候把所有错误当成「没有文件」
 * 又会静默换掉设备身份。这里把两件事分开：文件不存在 = 没有；文件损坏/不可读 = 明确报错。
 */
import fs from "node:fs"
import path from "node:path"
import { spawnSync } from "node:child_process"

const hardenedDirs = new Set()

/** 失败时只返回原因，不抛；调用方决定是降级还是报错。 */
export function readJsonSafe(file) {
  if (!file) return { exists: false, ok: false, value: null, error: "no-file" }
  let text
  try {
    text = fs.readFileSync(file, "utf8")
  } catch (err) {
    if (err?.code === "ENOENT") return { exists: false, ok: false, value: null, error: "missing" }
    return { exists: true, ok: false, value: null, error: String(err?.message || err) }
  }
  try {
    return { exists: true, ok: true, value: JSON.parse(text), error: "" }
  } catch (err) {
    return { exists: true, ok: false, value: null, error: `invalid-json: ${err.message}` }
  }
}

/** 写入临时文件再改名；Windows 上改名可能被占用，退化为覆盖写。 */
export function atomicWriteFile(file, data, { mode = 0o600 } = {}) {
  if (!file) return false
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (process.platform === "win32") hardenStateDir(dir)
  const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`
  try {
    fs.writeFileSync(tmp, data, { mode })
    try {
      fs.renameSync(tmp, file)
    } catch {
      // Windows 目标被占用时 rename 会失败：退回到覆盖写，再删临时文件
      fs.writeFileSync(file, data, { mode })
      try {
        fs.rmSync(tmp, { force: true })
      } catch {
        // ignore
      }
    }
    return true
  } catch {
    try {
      fs.rmSync(tmp, { force: true })
    } catch {
      // ignore
    }
    return false
  }
}

export function atomicWriteJson(file, value, opts) {
  return atomicWriteFile(file, JSON.stringify(value), opts)
}

/**
 * Windows 上 Node 的 mode 0o600/0o700 对 NTFS ACL 不生效。
 * 目录首次创建时用 icacls 收紧到当前用户 + SYSTEM（只跑一次，失败不影响主链路）。
 * 设 DIA_SKIP_ACL=1 可跳过（测试或受限环境）。
 */
export function hardenStateDir(dir) {
  if (process.platform !== "win32") return false
  if (process.env.DIA_SKIP_ACL === "1") return false
  const key = path.resolve(dir)
  if (hardenedDirs.has(key)) return true
  hardenedDirs.add(key)
  try {
    if (fs.existsSync(path.join(key, ".acl-hardened"))) return true
  } catch {
    return false
  }
  const user = process.env.USERNAME || process.env.USER || ""
  if (!user) return false
  try {
    const r = spawnSync(
      "icacls",
      [key, "/inheritance:r", "/grant:r", `${user}:(OI)(CI)F`, "/grant:r", "SYSTEM:(OI)(CI)F"],
      { stdio: "ignore", windowsHide: true, timeout: 4000 },
    )
    if (r.status === 0) {
      try {
        fs.writeFileSync(path.join(key, ".acl-hardened"), "", { mode: 0o600 })
      } catch {
        // ignore
      }
      return true
    }
  } catch {
    // icacls 不可用就保留系统默认 ACL，不阻断主链路
  }
  return false
}
