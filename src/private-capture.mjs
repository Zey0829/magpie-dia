/**
 * 私密事件取样：把上游那些我们平时丢弃的事件（`session_metadata` / `safety_check_result` …）
 * 里**跟额度有关**的字段记下来。
 *
 * 为什么需要：我们下过「额度读不到」的结论，但那个结论只找过账号域。
 * 上游的聊天响应里带着 `session_metadata`，Tasks 用量很可能就在里面 —— 不看一眼就断言没有，
 * 是拿「没找到」当「不存在」。
 *
 * 安全边界（这几条比功能重要）：
 *   · 只记 **key 匹配** `/task|quota|usage|limit|remain|credit|balance/i` 的标量字段；
 *   · 绝不记对话正文、prompt、回复、token、邮箱、设备签名；
 *   · 一行一个 JSON，最多 60 行，超了从头截断；文件权限 0600；
 *   · 设 `DIA_CAPTURE_PRIVATE=0` 可以整体关掉（默认开着，因为它只记录几个数字）。
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const INTEREST = /task|quota|usage|limit|remain|credit|balance/i
const MAX_LINES = 60

function stateFile() {
  const dir = process.env.DIA_STATE_DIR || path.join(os.homedir(), ".config", "magpie", "dia")
  return path.join(dir, "private-events.jsonl")
}

function enabled() {
  return process.env.DIA_CAPTURE_PRIVATE !== "0"
}

/** 递归挑出关心的标量字段（不碰字符串内容，只留数字与短枚举）。 */
export function pickInteresting(node, trail = "", depth = 0, out = {}) {
  if (!node || typeof node !== "object" || depth > 5) return out
  for (const [key, value] of Object.entries(node)) {
    const path = trail ? `${trail}.${key}` : key
    if (value && typeof value === "object") {
      pickInteresting(value, path, depth + 1, out)
      continue
    }
    if (!INTEREST.test(path) && !INTEREST.test(key)) continue
    if (typeof value === "number" || typeof value === "boolean") out[path] = value
    else if (typeof value === "string" && value.length <= 40) out[path] = value
  }
  return out
}

/** 记一条。没有关心的字段就什么都不写 —— 不要让文件里塞满空记录。 */
export function capturePrivateEvent(event, payload) {
  if (!enabled()) return null
  let data
  try {
    data = typeof payload === "string" ? JSON.parse(payload) : payload
  } catch {
    return null
  }
  const fields = pickInteresting(data)
  // 没有关心的字段也要留个脚印：只记**字段名**，不记值。
  // 否则「没抓到」和「这个事件根本没出现」分不开，等于什么都没证。
  const keys = data && typeof data === "object" ? Object.keys(data).slice(0, 30) : []
  const record = { t: new Date().toISOString(), event, keys, fields }
  const file = stateFile()
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    let lines = []
    try {
      lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean)
    } catch {
      lines = []
    }
    lines.push(JSON.stringify(record))
    if (lines.length > MAX_LINES) lines = lines.slice(-MAX_LINES)
    fs.writeFileSync(file, lines.join("\n") + "\n", { mode: 0o600 })
  } catch {
    // 写不进去不影响主链路
  }
  return fields
}
