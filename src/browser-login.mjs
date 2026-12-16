/**
 * 浏览器登录：点一下按钮 → 弹出一个网页 → 全在网页里完成，magpie 不问任何问题。
 *
 * 窗口里走三步，都是同一个受控窗口：
 *   1. 直接打开 Atlassian 官方注册/登录页（没有任何自制表单）
 *   2. 从 Atlassian 自己的登录请求里读出邮箱
 *   3. 用这个邮箱走 Dia 的 SSO；回调在请求**发出之前**被 CDP 拦下，code 交给 Node 换 token
 *
 * 为什么不让 magpie 弹表单：别的插件（officeace / mcloud / croli）的体验都是
 * 「点了就开浏览器，在里面登」，用户不该在宿主的对话框里填厂商的账号。
 * 而 Dia 的 SSO 链接必须带邮箱（空邮箱服务端直接 400），所以这个输入框只能放进窗口里。
 *
 * 为什么要在 Request 阶段拦住回调：
 *   `https://auth.diabrowser.com/sso?code=…` 的后端会把 code 用掉（一次性）。
 *   让浏览器真跳过去，我们就换不到 token 了。
 */
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"

import { DiaError, CODES } from "./errors.mjs"
import { chromeUserAgent } from "./auth.mjs"
import { findChromiumBinary, isLoopbackWebSocket, killProcessTree, verifyOwnedProcess } from "./chromium.mjs"

const CALLBACK_PATTERN = /^https:\/\/auth\.diabrowser\.com\/sso/i

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g
const IGNORE_EMAIL = /(atlassian\.com|sentry\.io|example\.com|noreply|no-reply|support@|help@)/i
const firstRealEmail = (text) => {
  for (const hit of String(text || "").match(EMAIL_RE) || []) {
    if (!IGNORE_EMAIL.test(hit)) return hit
  }
  return ""
}

export function findLoginBrowser() {
  return findChromiumBinary()
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function portOpen(host, port, timeout = 800) {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port })
    const done = (ok) => {
      sock.destroy()
      resolve(ok)
    }
    sock.setTimeout(timeout, () => done(false))
    sock.once("connect", () => done(true))
    sock.once("error", () => done(false))
  })
}

async function proxyUrl() {
  const env = process.env
  if (env.DIA_NO_BROWSER_PROXY) return ""
  const raw = env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy || ""
  const pick = String(raw).trim()
  if (pick) {
    if (/^https?:/i.test(pick)) return pick.replace(/\/+$/, "")
    if (/^socks5h?:/i.test(pick)) return pick.replace(/^socks5h:/i, "socks5:").replace(/\/+$/, "")
    throw new DiaError("代理地址协议不支持（只认 http/https/socks5）。", { code: CODES.CHROMIUM })
  }
  return (await portOpen("127.0.0.1", 7897)) ? "http://127.0.0.1:7897" : ""
}

const DONE_PAGE =
  '<!doctype html><meta charset="utf-8"><title>登录完成</title>' +
  '<body style="margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:#0b0b0d;color:#e8e8ea;font:16px/1.6 system-ui,sans-serif">' +
  '<div style="text-align:center"><h2 style="font-weight:600">登录完成</h2><p style="color:#9a9aa2">可以关掉这个窗口了，magpie 会自己继续。</p></div></body>'

/**
 * 打开登录窗口，全程在窗口里完成。
 * @param {object} opts
 * @param {(email: string) => Promise<{redirectUrl: string, state: string, email: string}>} opts.beginSso 用邮箱换 SSO 地址
 * @param {number} [opts.timeoutMs]
 * @returns {Promise<{code: string, state: string, email: string}>}
 */
export async function browserLogin({ beginSso, startUrl = "", timeoutMs = 240_000 } = {}) {
  if (typeof beginSso !== "function") throw new DiaError("缺少 beginSso。", { code: CODES.BAD_REQUEST })
  const binary = findLoginBrowser()
  if (!binary) {
    throw new DiaError("本机找不到 Chrome / Edge / Chromium，无法打开登录窗口。", { code: CODES.CHROMIUM })
  }

  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "dia-login-"))
  const portFile = path.join(profile, "DevToolsActivePort")
  const proxy = await proxyUrl()
  const args = [
    `--user-data-dir=${profile}`, // 有头窗口：headless 会被风控一眼看穿
    "--remote-debugging-port=0",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-blink-features=AutomationControlled",
    "--disable-extensions",
    "--disable-background-networking",
    proxy ? `--proxy-server=${proxy}` : "",
    proxy ? "--proxy-bypass-list=<-loopback>" : "",
    "about:blank",
  ].filter(Boolean)

  const child = spawn(binary, args, { stdio: "ignore", windowsHide: true })
  child.on("error", () => {})
  let ws = null
  const deadline = Date.now() + timeoutMs

  try {
    let port = 0
    while (!port && Date.now() < deadline) {
      try {
        const parsed = Number(String(fs.readFileSync(portFile, "utf8")).split("\n")[0].trim())
        if (Number.isInteger(parsed) && parsed > 0) port = parsed
      } catch {
        // 还没写出来
      }
      if (!port) await sleep(120)
    }
    if (!port) throw new DiaError("登录窗口的调试端口没有起来。", { code: CODES.CHROMIUM })

    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
    const page = (Array.isArray(targets) ? targets : []).find((t) => t.type === "page")
    if (!page?.webSocketDebuggerUrl) throw new DiaError("登录窗口没有可用的页面。", { code: CODES.CHROMIUM })
    if (!isLoopbackWebSocket(page.webSocketDebuggerUrl)) {
      throw new DiaError("登录窗口的 CDP 地址不是回环地址，拒绝连接。", { code: CODES.CHROMIUM })
    }

    ws = new WebSocket(page.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("登录窗口连接超时")), 10_000)
      ws.addEventListener("open", () => {
        clearTimeout(timer)
        resolve()
      }, { once: true })
      ws.addEventListener("error", () => {
        clearTimeout(timer)
        reject(new Error("登录窗口连接失败"))
      }, { once: true })
    })

    let nextId = 1
    const pending = new Map()
    let seenEmail = ""
    let onCallback = null
    const callbackSeen = new Promise((resolve) => {
      onCallback = resolve
    })
    let closed = false

    ws.addEventListener("close", () => {
      closed = true
    })
    ws.addEventListener("message", (ev) => {
      let msg
      try {
        msg = JSON.parse(typeof ev.data === "string" ? ev.data : "")
      } catch {
        return
      }
      if (msg.method === "Fetch.requestPaused") {
        const { requestId, request } = msg.params || {}
        const requestUrl = String(request?.url || "")
        // 登录/注册请求里带着邮箱：读出来，请求照常放行
        try {
          const body = String(request?.postData || "")
          if (body && /email/i.test(body) && !seenEmail) {
            let decoded = body
            try {
              decoded = decodeURIComponent(body)
            } catch {
              // 不是 urlencoded 就用原文
            }
            const hit = decoded.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/)
            if (hit && !IGNORE_EMAIL.test(hit[0])) seenEmail = hit[0]
          }
        } catch {
          // 读不出来就算了
        }
        if (CALLBACK_PATTERN.test(requestUrl)) {
          send("Fetch.fulfillRequest", {
            requestId,
            responseCode: 200,
            responseHeaders: [{ name: "content-type", value: "text/html; charset=utf-8" }],
            body: Buffer.from(DONE_PAGE, "utf8").toString("base64"),
          }).catch(() => {})
          onCallback?.(requestUrl)
          return
        }
        send("Fetch.continueRequest", { requestId }).catch(() => {})
        return
      }
      const waiter = pending.get(msg.id)
      if (!waiter) return
      pending.delete(msg.id)
      msg.error ? waiter.reject(new Error(msg.error.message)) : waiter.resolve(msg.result)
    })

    function send(method, params = {}, timeout = 15_000) {
      const id = nextId++
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new Error(`CDP ${method} 超时`))
        }, timeout)
        pending.set(id, {
          resolve: (v) => {
            clearTimeout(timer)
            resolve(v)
          },
          reject: (e) => {
            clearTimeout(timer)
            reject(e)
          },
        })
        ws.send(JSON.stringify({ id, method, params }))
      })
    }

    async function evaluate(expression) {
      const res = await send("Runtime.evaluate", { expression, returnByValue: true })
      return res?.result?.value
    }

    await send("Page.enable")
    await send("Runtime.enable")
    try {
      await send("Emulation.setUserAgentOverride", {
        userAgent: chromeUserAgent(),
        acceptLanguage: "zh-CN,zh;q=0.9,en;q=0.8",
        platform: "Win32",
      })
    } catch {
      // 旧版 CDP 没这个域
    }
    // ⚠ 回调拦截必须早于任何可能跳到 auth.diabrowser.com 的导航
    await send("Fetch.enable", {
      patterns: [
        { urlPattern: "*auth.diabrowser.com/sso*", requestStage: "Request" },
        // 只为嗅探邮箱；命中后照常 continueRequest，不阻断登录
        { urlPattern: "*id.atlassian.com/*", requestStage: "Request" },
      ],
    })

    // ① 直接打开官方的 Atlassian 注册/登录页 —— 用户看到的每一屏都是官方的
    const ATLASSIAN = "https://id.atlassian.com/signup?application=dia--windowsv2"
    await send("Page.navigate", { url: startUrl || ATLASSIAN })

    // ② 从 Atlassian 自己的登录请求里读邮箱（不猜、不问）
    //    登录/注册时它会把 email 放进 POST body；Google 一键登录没有 body，就从页面文字里找。
    let email = ""
    let lastHref = ""
    while (Date.now() < deadline && !email) {
      if (closed) throw new DiaError("登录窗口被关掉了。", { code: CODES.TIMEOUT })
      if (seenEmail) {
        email = seenEmail
        break
      }
      try {
        const href = String((await evaluate("location.href")) || "")
        const text = String((await evaluate("document.body ? document.body.innerText.slice(0, 4000) : ''")) || "")
        const found = firstRealEmail(text)
        if (found) email = found
        lastHref = href
      } catch {
        // 导航中执行上下文会失效
      }
      await sleep(300)
    }
    if (!email) throw new DiaError("没从登录页读到你的邮箱，没法继续。", { code: CODES.TIMEOUT })

    // ③ 用真实邮箱重新走一次 Dia 的 SSO；此时 Atlassian 会话已在，通常直接放行到回调
    const flow = await beginSso(email)
    await send("Page.navigate", { url: flow.redirectUrl })

    // ③ 等回调被拦下
    const remaining = Math.max(5_000, deadline - Date.now())
    const callbackUrl = await Promise.race([
      callbackSeen,
      new Promise((resolve) => setTimeout(() => resolve(""), remaining)),
    ])
    if (!callbackUrl) {
      if (closed) throw new DiaError("登录窗口被关掉了。", { code: CODES.TIMEOUT })
      throw new DiaError("等了 5 分钟还没完成登录。", { code: CODES.TIMEOUT })
    }

    let code = ""
    let state = flow.state
    try {
      const parsed = new URL(callbackUrl)
      code = parsed.searchParams.get("code") || ""
      state = parsed.searchParams.get("state") || flow.state
    } catch {
      // 交给上层判断
    }
    if (!code) throw new DiaError("回调地址里没有 code。", { code: CODES.UNAUTHORIZED })
    return { code, state, email }
  } finally {
    try {
      ws?.close()
    } catch {
      // ignore
    }
    try {
      // 先树杀（核对命令行），再 child.kill 兜底；反过来主进程先没了，verify 就认不出子进程了
      if (child.pid && verifyOwnedProcess(child.pid, profile)) killProcessTree(child.pid)
    } catch {
      // ignore
    }
    try {
      child.kill()
    } catch {
      // ignore
    }
    // Windows 上文件被占用时立即删除会失败：有界重试；失败留给下次启动/cleanup 提示
    for (let i = 0; i < 10; i++) {
      try {
        fs.rmSync(profile, { recursive: true, force: true })
        break
      } catch {
        await sleep(200)
      }
    }
  }
}

export const _internal = { CALLBACK_PATTERN, firstRealEmail }
