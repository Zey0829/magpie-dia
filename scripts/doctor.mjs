// 一条命令看清楚「现在到底哪一层不通」。不改任何东西，只读。
//   node scripts/doctor.mjs           看环境与宿主状态
//   node scripts/doctor.mjs --probe   再真发一次最小对话（会消耗一次 Dia 额度）
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import net from "node:net"

import { findChromiumBinary } from "../src/chromium.mjs"
import { findLoginBrowser } from "../src/browser-login.mjs"
import { acquireProbeSlot } from "../src/brake.mjs"

// 项目规则：Code/Desktop → 3426 shim → magpie 3425；禁止直连 3425
const GW = process.env.MAGPIE_GATEWAY || "http://127.0.0.1:3426"
const rows = []
const add = (name, ok, detail) => {
  rows.push({ name, ok, detail })
  console.log(`${ok === null ? "·" : ok ? "OK" : "NO"}  ${name.padEnd(14)} ${detail}`)
}

function redactProxy(raw) {
  try {
    const u = new URL(String(raw))
    const auth = u.username || u.password ? "（含凭据，已隐藏）" : ""
    return `${u.protocol}//${u.host}${auth}`
  } catch {
    return "（代理值无法解析）"
  }
}

function portOpen(host, port) {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port })
    const done = (ok) => {
      sock.destroy()
      resolve(ok)
    }
    sock.setTimeout(900, () => done(false))
    sock.once("connect", () => done(true))
    sock.once("error", () => done(false))
  })
}

const browser = findChromiumBinary() || findLoginBrowser()
add("浏览器", Boolean(browser), browser || "找不到 Edge/Chrome —— 真浏览器通道起不来")

const proxy = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || ""
const proxyOn = proxy ? true : await portOpen("127.0.0.1", 7897)
add("代理 7897", proxyOn, proxy ? `来自环境变量 ${redactProxy(proxy)}` : proxyOn ? "本机 Clash mixed 端口在监听" : "没监听（直连出口，可能被 Cloudflare 403）")

let models = []
try {
  const res = await fetch(`${GW}/v1/models`, { signal: AbortSignal.timeout(8000) })
  const body = await res.json()
  models = (body.data || []).map((m) => m.id)
  add("网关 3426", true, `${models.length} 个模型`)
} catch (err) {
  add("网关 3426", false, String(err.message).slice(0, 80))
}

const dia = models.filter((m) => m.startsWith("dia/"))
add("dia 模型", dia.length > 0, dia.length ? `${dia.length} 个：${dia.slice(0, 3).join(", ")}…` : "没有 —— 没登录或插件没加载")
if (dia.length === 0) {
  add("提示", null, "先登录：magpie 里点「浏览器授权登录」，或 magpie plugin login dia")
}

const quotasFile = `${process.env.USERPROFILE || ""}/.config/magpie/plugin-auth.json`
add("登录态文件", fs.existsSync(quotasFile), quotasFile)

// 风控冷却：续期冷却与聊天/登录/额度冷却都落盘；这一行给「明明改好了怎么还是不通」准备
const stateDir = process.env.DIA_STATE_DIR || path.join(os.homedir(), ".config", "magpie", "dia")
function brakeRows(label, fileName) {
  const file = path.join(stateDir, fileName)
  try {
    const ledger = JSON.parse(fs.readFileSync(file, "utf8"))
    const live = Object.entries(ledger).filter(([, v]) => Number(v?.until) > Date.now())
    if (live.length === 0) add(label, true, "没有生效中的冷却")
    else {
      const waitMin = Math.ceil((Math.max(...live.map(([, v]) => Number(v.until))) - Date.now()) / 60000)
      add(label, false, `${live.length} 个账号仍在冷却，最长还要 ${waitMin} 分钟；确认好了可删 ${file}`)
    }
  } catch {
    add(label, true, "没有冷却记录")
  }
}
brakeRows("聊天冷却", "chat-brake.json")
brakeRows("续期冷却", "refresh-brake.json")

// 状态文件权限与时钟粗检：device.json 的 mtime 跑到未来，说明系统时间被回拨过
try {
  const deviceFile = path.join(stateDir, "device.json")
  const st = fs.statSync(deviceFile)
  if (st.mtimeMs > Date.now() + 5 * 60_000) add("系统时钟", false, "device.json 时间戳在未来 5 分钟以上，检查系统时间")
  else add("系统时钟", true, "未见明显回拨")
} catch {
  add("系统时钟", null, "还没有 device.json，登录后再看")
}

// ⚠ 真对话会消耗额度，而且**反复探测会触发上游风控**（470）。落盘 10 分钟冷却，先占位再发。
if (process.argv.includes("--probe") && dia.length > 0) {
  const slot = acquireProbeSlot(stateDir)
  if (!slot.ok) {
    if (slot.reason === "cooldown") add("真对话", null, `刚刚探过（${Math.ceil(slot.waitMs / 1000)} 秒后才能再探）。反复探测有封号风险，别催。`)
    else add("真对话", false, `无法写入探测冷却文件（${slot.reason || "unknown"}）${slot.error ? "：" + String(slot.error).slice(0, 60) : ""}`)
  } else {
    const started = Date.now()
    try {
      const res = await fetch(`${GW}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
        body: JSON.stringify({
          model: "dia/claude-haiku-5-5",
          max_tokens: 16,
          stream: true,
          messages: [{ role: "user", content: "只回复两个字：通了" }],
        }),
        signal: AbortSignal.timeout(120_000),
      })
      const text = await res.text()
      const gotText = /content_block_delta/.test(text)
      add("真对话", res.ok && gotText, `HTTP ${res.status}，${text.length} 字节，${Date.now() - started}ms`)
    } catch (err) {
      add("真对话", false, `${String(err.message).slice(0, 60)}（${Date.now() - started}ms）`)
    }
  }
}

const bad = rows.filter((r) => r.ok === false)
console.log(bad.length === 0 ? "\n全部通过。" : `\n有 ${bad.length} 项要处理。`)
process.exit(bad.length === 0 ? 0 : 1)
