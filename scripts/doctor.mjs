// 一条命令看清楚「现在到底哪一层不通」。不改任何东西，只读。
//   node scripts/doctor.mjs           看环境与宿主状态
//   node scripts/doctor.mjs --probe   再真发一次最小对话（会消耗一次 Dia 额度）
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import net from "node:net"

import { findChromiumBinary } from "../src/chromium.mjs"
import { findLoginBrowser } from "../src/browser-login.mjs"

const GW = process.env.MAGPIE_GATEWAY || "http://127.0.0.1:3425"
const rows = []
const add = (name, ok, detail) => {
  rows.push({ name, ok, detail })
  console.log(`${ok === null ? "·" : ok ? "OK" : "NO"}  ${name.padEnd(14)} ${detail}`)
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

const proxy = process.env.HTTPS_PROXY || process.env.HTTP_PROXY || ""
const proxyOn = proxy ? true : await portOpen("127.0.0.1", 7897)
add("代理 7897", proxyOn, proxy ? `来自环境变量 ${proxy}` : proxyOn ? "本机 Clash mixed 端口在监听" : "没监听（直连出口，可能被 Cloudflare 403）")

let models = []
try {
  const res = await fetch(`${GW}/v1/models`, { signal: AbortSignal.timeout(8000) })
  const body = await res.json()
  models = (body.data || []).map((m) => m.id)
  add("网关 3425", true, `${models.length} 个模型`)
} catch (err) {
  add("网关 3425", false, String(err.message).slice(0, 80))
}

const dia = models.filter((m) => m.startsWith("dia/"))
add("dia 模型", dia.length > 0, dia.length ? `${dia.length} 个：${dia.slice(0, 3).join(", ")}…` : "没有 —— 没登录或插件没加载")
if (dia.length === 0) {
  add("提示", null, "先登录：magpie 里点「浏览器授权登录」，或 magpie plugin login dia")
}

const quotasFile = `${process.env.USERPROFILE || ""}/.config/magpie/plugin-auth.json`
add("登录态文件", fs.existsSync(quotasFile), quotasFile)

// 续期冷却：被 403/470 拒过之后，插件会安静一段时间（按账号记，落盘）。
// 这一行是给「明明改好了怎么还是不通」准备的 —— 多半是冷却还没到点。
const stateDir = process.env.DIA_STATE_DIR || path.join(os.homedir(), ".config", "magpie", "dia")
const brakeFile = path.join(stateDir, "refresh-brake.json")
try {
  const ledger = JSON.parse(fs.readFileSync(brakeFile, "utf8"))
  const live = Object.entries(ledger).filter(([, v]) => Number(v?.until) > Date.now())
  if (live.length === 0) {
    add("续期冷却", true, "没有生效中的冷却")
  } else {
    const waitMin = Math.ceil((Math.max(...live.map(([, v]) => Number(v.until))) - Date.now()) / 60000)
    add("续期冷却", false, `${live.length} 个账号仍在冷却，最长还要 ${waitMin} 分钟（原因 ${live[0][1]?.reason}）；换号或改好后删掉 ${brakeFile}`)
  }
} catch {
  add("续期冷却", true, "没有冷却记录")
}

// ⚠ 真对话会消耗额度，而且**反复探测会触发上游风控**（470）。所以限速：10 分钟一次。
const STAMP = path.join(os.tmpdir(), "magpie-dia-last-probe.json")
if (process.argv.includes("--probe") && dia.length > 0) {
  let last = 0
  try {
    last = Number(JSON.parse(fs.readFileSync(STAMP, "utf8")).at) || 0
  } catch {
    last = 0
  }
  const wait = 10 * 60 * 1000 - (Date.now() - last)
  if (wait > 0) {
    add("真对话", null, `刚刚探过（${Math.ceil(wait / 1000)} 秒后才能再探）。反复探测有封号风险，别催。`)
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
    // 到这里说明请求真的到了上游：这才算用掉一次额度，开始冷却
    try {
      fs.writeFileSync(STAMP, JSON.stringify({ at: Date.now() }))
    } catch {
      // 写不进去也不影响这次探测
    }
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
