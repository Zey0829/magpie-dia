// 真机冒烟：只验「浏览器通道」这一层，不需要 Dia 账号。
//   1. 起 headless Edge/Chrome，落 CDP 端点
//   2. 在页面里 GET www.diabrowser.com —— 证明通道本身能上网、能读正文
//   3. 在页面里 POST ai-service/…/claude/messages —— 证明 Cloudflare 那一层过得去
//      （裸 curl 在这里拿到的是 403 + "Attention Required!"，见 README）
// 用法：node scripts/smoke-transport.mjs [stateDir]
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { ChromiumTransport, findChromiumBinary } from "../src/chromium.mjs"
import { acquireProbeSlot } from "../src/brake.mjs"

const stateDir = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), "dia-smoke-"))
const binary = findChromiumBinary()
console.log("browser:", binary || "(none)")
if (!binary) process.exit(2)

const transport = new ChromiumTransport({ stateDir, timeoutMs: 60_000 })
const report = { stateDir, browser: binary, steps: [] }

function note(step, ok, extra) {
  report.steps.push({ step, ok, ...extra })
  console.log(`${ok ? "PASS" : "FAIL"} ${step}${extra ? " " + JSON.stringify(extra) : ""}`)
}

try {
  const start = Date.now()
  const res = await transport.fetch("https://example.com/", { method: "GET", headers: {} })
  const body = await res.text()
  note("plain-page", res.status === 200 && /Example Domain/i.test(body), {
    status: res.status,
    bytes: body.length,
    ms: Date.now() - start,
  })

  // 流式：证明页面里的 ReadableStream 能一段段搬回 Node（聊天靠它）
  const streamStart = Date.now()
  const sres = await transport.fetch("https://httpbingo.org/stream/5", { method: "GET", headers: {} })
  const sbody = await sres.text()
  note("stream", sres.status === 200 && sbody.length > 0, {
    status: sres.status,
    bytes: sbody.length,
    ms: Date.now() - streamStart,
  })

  // 这一步是「出口体检」，不进退出码：
  // 上游按出口 IP 封的时候，真浏览器也过不去，那是环境问题不是插件问题。
  let apiVerdict = ""
  try {
    const slot = acquireProbeSlot(stateDir)
    if (!slot.ok) {
      apiVerdict = slot.reason === "cooldown" || slot.reason === "busy" ? "skipped-by-brake" : `skipped-${slot.reason || "unknown"}`
      console.log(`ADVISORY api: ${apiVerdict}`)
    } else {
      const api = await transport.fetch("https://ai-service.diabrowser.engineering/claude/messages", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: Buffer.from(JSON.stringify({})),
      })
      const apiBody = await api.text()
      const cloudflare = /attention required|just a moment|cf-error|have been blocked/i.test(apiBody)
      apiVerdict = cloudflare ? "blocked-by-cloudflare" : `reachable status=${api.status}`
      console.log(`ADVISORY api: ${apiVerdict}`)
    }
  } catch (err) {
    apiVerdict = /blocked|拦截|Failed to fetch/i.test(String(err?.message)) ? "blocked-by-cloudflare" : String(err?.message)
    console.log(`ADVISORY api: ${apiVerdict}`)
  }
  report.advisory = { api: apiVerdict }
} catch (err) {
  note("exception", false, { message: String(err?.message || err) })
} finally {
  transport.close()
}

fs.writeFileSync(path.join(process.cwd(), "smoke-report.json"), JSON.stringify(report, null, 2))
const failed = report.steps.filter((s) => !s.ok)
process.exit(failed.length === 0 ? 0 : 1)
