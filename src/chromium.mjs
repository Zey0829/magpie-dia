/**
 * 最后一跳交给真浏览器。
 *
 * 为什么必须有这一层：2026-12-07 起 Dia 后端按「传输层指纹」拦非官方客户端 ——
 * 同一份请求，Node 发出去是 470 counterabuse，真 Chromium 页面发出去是 200；
 * Cloudflare 那一层对裸 curl 直接 403。补 header、换 TLS 库都过不去，
 * 所以加密照旧在 Node 里算，只把 send 这一步放进后台 headless Chromium 的同源页面里。
 *
 * 做法：起一个独立 profile 的 headless 实例（随机端口 + CDP），
 * 打开目标 origin 的空白页，在页面里 fetch，把流式 chunk 用轮询搬回 Node。
 */
import { spawn } from "node:child_process"
import crypto from "node:crypto"
import fs from "node:fs"
import net from "node:net"
import path from "node:path"
import { DiaError, CODES } from "./errors.mjs"
import { chromeUserAgent } from "./auth.mjs"
import { createIdleCloser } from "./idle.mjs"

const CHROME_UA = chromeUserAgent()

const CANDIDATES = [
  process.env.DIA_CHROMIUM_BIN,
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/usr/bin/microsoft-edge",
]

export function findChromiumBinary() {
  for (const candidate of CANDIDATES) {
    if (!candidate) continue
    try {
      if (fs.statSync(candidate).isFile()) return candidate
    } catch {
      // 下一个
    }
  }
  return ""
}

async function httpJson(url, init, timeoutMs) {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), timeoutMs)
  try {
    const res = await fetch(url, { ...init, signal: ctl.signal })
    const text = await res.text()
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`)
    return JSON.parse(text)
  } finally {
    clearTimeout(timer)
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 端口通不通（1 秒）。代理端口不监听时，把浏览器指过去等于自杀。 */
function tcpReachable(host, port, timeout = 1000) {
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

class CdpSocket {
  constructor(wsUrl) {
    this.wsUrl = wsUrl
    this.ws = null
    this.nextId = 1
    this.pending = new Map()
    this.listeners = new Map()
  }

  /** 监听 CDP 事件（不带 id 的消息）。 */
  on(method, handler) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set())
    this.listeners.get(method).add(handler)
    return () => this.listeners.get(method)?.delete(handler)
  }

  async open() {
    const ws = new WebSocket(this.wsUrl)
    this.ws = ws
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("CDP websocket open timed out")), 10_000)
      ws.addEventListener("open", () => {
        clearTimeout(timer)
        resolve()
      }, { once: true })
      ws.addEventListener("error", () => {
        clearTimeout(timer)
        reject(new Error("CDP websocket failed"))
      }, { once: true })
    })
    ws.addEventListener("message", (ev) => {
      let msg
      try {
        msg = JSON.parse(typeof ev.data === "string" ? ev.data : "")
      } catch {
        return
      }
      if (msg.method) {
        const handlers = this.listeners.get(msg.method)
        if (handlers) for (const fn of handlers) {
          try {
            fn(msg.params || {})
          } catch {
            // 监听器自己的错不该弄死连接
          }
        }
      }
      const pending = this.pending.get(msg.id)
      if (!pending) return
      this.pending.delete(msg.id)
      if (msg.error) pending.reject(new Error(msg.error.message || "CDP error"))
      else pending.resolve(msg.result)
    })
    ws.addEventListener("close", () => {
      for (const [, p] of this.pending) p.reject(new Error("CDP socket closed"))
      this.pending.clear()
    })
    return this
  }

  send(method, params = {}, timeoutMs = 30_000) {
    if (!this.ws || this.ws.readyState !== 1) {
      return Promise.reject(new Error("CDP socket is not open"))
    }
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`CDP ${method} timed out`))
      }, timeoutMs)
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer)
          resolve(v)
        },
        reject: (e) => {
          clearTimeout(timer)
          reject(e)
        },
      })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }

  close() {
    try {
      this.ws?.close()
    } catch {
      // 已经关了
    }
  }
}

/** 在页面里跑起来的取数器：把 chunk 攒在 window 上，Node 侧轮询搬回来。 */
const PAGE_SCRIPT = (requestId, url, method, headers, bodyB64) => `(() => {
  const id = ${JSON.stringify(requestId)};
  const slot = { state: "pending", status: 0, headers: {}, chunks: [], error: "", done: false };
  window.__diaFetches = window.__diaFetches || {};
  window.__diaFetches[id] = slot;
  // 客户端取消时（用户点了停止），要真的把上游连接断掉 —— 否则 token 还在流，账还在走
  const controller = new AbortController();
  slot.abort = () => { try { controller.abort(); } catch {} };
  window.__diaAbort = window.__diaAbort || ((rid) => { const s = (window.__diaFetches||{})[rid]; if (s && s.abort) s.abort(); });
  const method = ${JSON.stringify(method)};
  (async () => {
    try {
      const init = {
        method,
        headers: ${JSON.stringify(headers)},
        credentials: "include",
        mode: "cors",
        signal: controller.signal,
      };
      // GET / HEAD 带 body 会被浏览器直接拒绝
      const b64 = ${JSON.stringify(bodyB64)};
      if (method !== "GET" && method !== "HEAD" && b64) {
        const raw = atob(b64);
        const bytes = new Uint8Array(raw.length);
        for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
        init.body = bytes;
      }
      const res = await fetch(${JSON.stringify(url)}, init);
      slot.status = res.status;
      res.headers.forEach((v, k) => { slot.headers[k] = v; });
      slot.state = "streaming";
      if (!res.body) { slot.state = "done"; slot.done = true; return; }
      const reader = res.body.getReader();
      const dec = new TextDecoder("utf-8");
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        slot.chunks.push(dec.decode(value, { stream: true }));
      }
      slot.chunks.push(dec.decode());
      slot.state = "done";
      slot.done = true;
    } catch (e) {
      slot.error = String((e && e.message) || e);
      slot.state = "error";
      slot.done = true;
    }
  })();
  return "started";
})()`

const PAGE_HEAD = (requestId) => `(() => {
  const slot = (window.__diaFetches || {})[${JSON.stringify(requestId)}];
  if (!slot) return JSON.stringify({ missing: true });
  const out = JSON.stringify({ state: slot.state, status: slot.status, headers: slot.headers, error: slot.error, chunk: slot.chunks.length ? slot.chunks.splice(0, slot.chunks.length).join("") : "" });
  return out;
})()`

const PAGE_POLL = (requestId) => `(() => {
  const slot = (window.__diaFetches || {})[${JSON.stringify(requestId)}];
  if (!slot) return JSON.stringify({ missing: true });
  const out = slot.chunks.splice(0, slot.chunks.length).join("");
  const payload = JSON.stringify({ state: slot.state, status: slot.status, headers: slot.headers, chunk: out, error: slot.error });
  // 收尾后把槽位删掉，长会话里不会有几千条挂着的记录
  if (slot.state === "done" || slot.state === "error") delete window.__diaFetches[${JSON.stringify(requestId)}];
  return payload;
})()`

export class ChromiumTransport {
  constructor({ stateDir, timeoutMs = 180_000, executablePath = "", idleMs = 0 } = {}) {
    this.stateDir = stateDir
    this.timeoutMs = timeoutMs
    this.binary = executablePath || findChromiumBinary()
    this.proc = null
    this.port = 0
    this.wsUrl = ""
    this.tabs = new Map() // origin → CdpSocket
    this.origin = ""
    // 空闲收工：没有请求在跑就先等着，等满 idleMs 再关掉，别让它整晚占着内存
    this.idle = createIdleCloser({ idleMs, onIdle: () => this.close() })
  }

  get available() {
    return Boolean(this.binary)
  }

  /** 「没有浏览器可复用」——不是故障，也不是风控信号，调用方据此换通道。 */
  #noLaunchError() {
    return new DiaError("本次调用只允许复用浏览器，而当时没有可复用的。", {
      code: CODES.CHROMIUM,
      reason: "no-launch",
    })
  }

  /**
   * 挂到已经在跑的浏览器上（上一轮留下的 CDP 端点）。
   * 这是「复用」与「新起」的分界线：只挂不启，挂不上就返回 false。
   * 挂上时 proc 保持 null —— 不是我们起的，就不归我们杀。
   */
  async #attachExisting() {
    const previous = this.#readEndpoint()
    if (!previous) return false
    if (!(await this.#probeEndpoint(previous))) return false
    this.port = previous.port
    this.wsUrl = previous.wsUrl
    this.proc = null
    return true
  }

  async #launch() {
    if (!this.binary) {
      throw new DiaError("找不到 Chrome / Edge / Chromium，无法走真浏览器通道。", { code: CODES.CHROMIUM })
    }
    // 先看上一轮留下的 CDP 端点还活着没有 —— 复用能省一次冷启动，
    // 也避开「上一个进程还占着 profile」这个最常见的启动失败。
    if (await this.#attachExisting()) return

    // profile 被占（另一个 magpie 宿主、或上一轮没退干净）时，用一次性 profile 重来一次
    const profiles = [this.stateDir ? path.join(this.stateDir, "chromium-profile") : null, null]
    let lastError = null
    for (const profileDir of profiles) {
      try {
        await this.#spawnWith(profileDir)
        this.#writeEndpoint({ port: this.port, wsUrl: this.wsUrl, pid: this.proc?.pid })
        return
      } catch (err) {
        lastError = err
        try {
          this.proc?.kill()
        } catch {
          // ignore
        }
        this.proc = null
        this.wsUrl = ""
      }
    }
    throw lastError || new DiaError("Chromium 起不来。", { code: CODES.CHROMIUM })
  }

  #endpointFile() {
    return this.stateDir ? path.join(this.stateDir, "cdp-endpoint.json") : ""
  }

  #readEndpoint() {
    const file = this.#endpointFile()
    if (!file) return null
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8"))
      if (Number.isInteger(raw?.port) && typeof raw?.wsUrl === "string") return raw
    } catch {
      // 没有或坏了
    }
    return null
  }

  #writeEndpoint(record) {
    const file = this.#endpointFile()
    if (!file) return
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, JSON.stringify(record), { mode: 0o600 })
    } catch {
      // 只读盘也能跑
    }
  }

  async #probeEndpoint(record) {
    try {
      const version = await httpJson(`http://127.0.0.1:${record.port}/json/version`, {}, 1_500)
      return typeof version?.webSocketDebuggerUrl === "string"
    } catch {
      return false
    }
  }

  /**
   * 出口：宿主给的代理环境变量优先，其次本机 Clash 的 mixed 端口（探一下，不通就当没有）。
   * 浏览器有自己的 PAC / 直连策略，不显式指定就会绕过代理 ——
   * 「curl 通、浏览器 403」这种怪现象就是这么来的。
   */
  async #proxyUrl() {
    const env = process.env
    const raw = env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy || ""
    const pick = String(raw).trim()
    if (pick && /^https?:/i.test(pick)) return pick.replace(/\/+$/, "")
    if (env.DIA_NO_BROWSER_PROXY) return ""
    const host = "127.0.0.1"
    const port = 7897
    if (await tcpReachable(host, port)) return `http://${host}:${port}`
    return ""
  }

  async #spawnWith(profileDir) {
    const proxyUrl = await this.#proxyUrl()
    // port=0：让浏览器自己挑一个空闲端口，再把真实端口写进 profile 里的
    // DevToolsActivePort。固定/随机端口都会撞，这一点本地几个插件都踩过。
    const portFileCandidate = profileDir ? path.join(profileDir, "DevToolsActivePort") : ""
    const args = [
      "--headless=new",
      "--remote-debugging-port=0",
      "--disable-blink-features=AutomationControlled",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--disable-extensions",
      "--disable-background-networking",
      "--disable-features=Translate,BackForwardCache",
      "--hide-scrollbars",
      "--mute-audio",
      ...(profileDir ? [`--user-data-dir=${profileDir}`] : []),
      // 浏览器有自己的 PAC/直连策略，必须显式告诉它出口在哪，
      // 否则它可能绕过代理：同一个地址 curl 通、浏览器 403 就是这么来的。
      ...(proxyUrl ? [`--proxy-server=${proxyUrl}`, "--proxy-bypass-list=<-loopback>"] : []),
      "about:blank",
    ]
    // 上一轮留下的 DevToolsActivePort 会指向已经死掉的端口：先删掉，免得读到旧值
    if (portFileCandidate) {
      try {
        fs.rmSync(portFileCandidate, { force: true })
      } catch {
        // 删不掉就靠下面的端口探测兜底
      }
    }
    const child = spawn(this.binary, args, { stdio: "ignore", windowsHide: true })
    child.on("error", () => {})
    this.proc = child
    this.port = 0

    const portFile = profileDir ? path.join(profileDir, "DevToolsActivePort") : ""
    const deadline = Date.now() + 25_000
    for (;;) {
      if (this.port === 0 && portFile) {
        try {
          const first = String(fs.readFileSync(portFile, "utf8")).split(String.fromCharCode(10))[0].trim()
          const parsed = Number(first)
          if (Number.isInteger(parsed) && parsed > 0) this.port = parsed
        } catch {
          // 还没写出来
        }
      }
      if (this.port > 0) {
        try {
          const version = await httpJson(`http://127.0.0.1:${this.port}/json/version`, {}, 2_000)
          if (typeof version?.webSocketDebuggerUrl === "string") {
            this.wsUrl = version.webSocketDebuggerUrl
            return
          }
        } catch {
          // 端口有了但服务还没起好
        }
      }
      // 退出码不可靠（有的浏览器会吞掉调试参数直接退出），以端口能不能连上为准
      if (child.exitCode !== null && this.port === 0) {
        throw new DiaError("Chromium 启动即退出（调试端口没打开）。", { code: CODES.CHROMIUM })
      }
      if (Date.now() > deadline) throw new DiaError("Chromium 的 CDP 端口没有起来。", { code: CODES.CHROMIUM })
      await sleep(120)
    }
  }

  async #openTab(origin) {
    const info = await httpJson(`http://127.0.0.1:${this.port}/json/new?about:blank`, { method: "PUT" }, 5_000)
    const tab = await new CdpSocket(info.webSocketDebuggerUrl).open()
    await tab.send("Page.enable")
    await tab.send("Runtime.enable")
    // 去掉 headless 自带的 UA 标记；失败不算错（旧版 CDP 没有这个域）
    try {
      await tab.send("Emulation.setUserAgentOverride", {
        userAgent: CHROME_UA,
        acceptLanguage: "zh-CN,zh;q=0.9,en;q=0.8",
        platform: "Win32",
      })
    } catch {
      // 忽略
    }
    await tab.send("Page.navigate", { url: `${origin}/` })

    // 等文档真的落到这个 origin：about:blank 上发的请求会变成跨源，拿不到响应体
    const deadline = Date.now() + 20_000
    let landed = ""
    for (;;) {
      try {
        const res = await tab.send("Runtime.evaluate", {
          expression: "document.readyState === 'loading' && location.href === 'about:blank' ? '' : location.origin",
          returnByValue: true,
        })
        landed = String(res?.result?.value || "")
      } catch {
        // 导航把执行上下文冲掉了，下一轮再读
      }
      if (landed && landed !== "null") {
        if (landed === origin) return { tab, origin }
        // 被重定向到别的源：直接说清楚落在哪，别让上层以为成功了
        if (Date.now() > deadline - 12_000) {
          throw new DiaError(
            `页面被重定向到 ${landed}，无法在 ${origin} 上发同源请求。`,
            { code: CODES.CHROMIUM },
          )
        }
      }
      if (Date.now() > deadline) {
        throw new DiaError(`Chromium 没有在 20 秒内落到 ${origin}。`, { code: CODES.CHROMIUM })
      }
      await sleep(120)
    }
  }

  async #ensureTab(origin, { launch = true } = {}) {
    const existing = this.tabs.get(origin)
    if (existing && existing.ws && existing.ws.readyState === 1) return existing
    this.tabs.delete(origin)

    if (!this.port) {
      if (launch) {
        // 并发进来两个请求时，只允许一个去起浏览器，另一个等它
        this.launching ??= this.#launch().finally(() => {
          this.launching = null
        })
        await this.launching
      } else if (!(await this.#attachExisting())) {
        throw this.#noLaunchError()
      }
    }
    // 进程死了：整套重来（端口与端点文件都失效了）
    if (this.proc && this.proc.exitCode !== null) {
      this.tabs.clear()
      this.proc = null
      this.port = 0
      this.wsUrl = ""
      if (launch) {
        await this.#launch()
      } else if (!(await this.#attachExisting())) {
        throw this.#noLaunchError()
      }
    }

    const { tab } = await this.#openTab(origin)
    this.tabs.set(origin, tab)
    return tab
  }

  /**
   * fetch 的替身：签名与全局 fetch 一致，返回真正的 Response。
   * options.launch=false 表示「只复用、不新起」：没有活着的浏览器就抛 no-launch，
   * 由调用方换通道 —— 读一个百分比不值得开一台 520MB 的浏览器。
   */
  async fetch(input, init = {}, { launch = true } = {}) {
    const url = typeof input === "string" ? input : String(input?.url || input)
    const origin = new URL(url).origin
    const method = (init.method || "GET").toUpperCase()
    const headers = {}
    const rawHeaders = init.headers || {}
    if (typeof rawHeaders.forEach === "function" && !Array.isArray(rawHeaders)) {
      rawHeaders.forEach((v, k) => {
        headers[k] = v
      })
    } else if (Array.isArray(rawHeaders)) {
      for (const [k, v] of rawHeaders) headers[k] = v
    } else {
      Object.assign(headers, rawHeaders)
    }

    let bodyBuf = Buffer.alloc(0)
    if (init.body !== undefined && init.body !== null) {
      const b = init.body
      if (Buffer.isBuffer(b)) bodyBuf = b
      else if (b instanceof Uint8Array) bodyBuf = Buffer.from(b)
      else if (typeof b === "string") bodyBuf = Buffer.from(b, "utf8")
      else bodyBuf = Buffer.from(await new Response(b).arrayBuffer())
    }
    // 页面里发出的请求由浏览器自己补 content-length / origin / sec-fetch-*
    delete headers["content-length"]
    delete headers["Content-Length"]
    delete headers["host"]
    delete headers["Host"]

    // 同一条 tab 串行，避免 CDP 会话互相踩
    const run = async () => {
      const tab = await this.#ensureTab(origin, { launch })
      const requestId = crypto.randomUUID()
      await tab.send("Runtime.evaluate", {
        expression: PAGE_SCRIPT(requestId, url, method, headers, bodyBuf.toString("base64")),
        returnByValue: true,
      })

      // ① 先等「响应头」：状态码和头必须先定下来，才能构造 Response。
      //    拿不到就报错 —— 不拿 200 冒充成功。
      const headDeadline = Date.now() + 45_000
      let head = null
      while (Date.now() < headDeadline) {
        try {
          const res = await tab.send("Runtime.evaluate", {
            expression: PAGE_HEAD(requestId),
            returnByValue: true,
          })
          const parsed = res?.result?.value ? JSON.parse(res.result.value) : null
          if (parsed?.missing) {
            await sleep(80)
            continue
          }
          if (parsed && (parsed.status || parsed.state === "error")) {
            head = parsed
            break
          }
        } catch (err) {
          throw new DiaError(`Chromium 通道中断：${err.message}`, { code: CODES.CHROMIUM })
        }
        await sleep(80)
      }
      if (!head) throw new DiaError("浏览器通道没在 45 秒内拿到响应状态。", { code: CODES.TIMEOUT })
      if (head.state === "error") {
        const text = String(head.error || "")
        // 页面里 fetch 抛 "Failed to fetch" 只有三种原因：跨源被拒、CSP 拦了、
        // 或者落地的根本是一个 Cloudflare 拦截页（它的 CSP 不许再发请求）。
        if (/failed to fetch|networkerror|load failed/i.test(text)) {
          throw new DiaError(
            "浏览器页面里的 fetch 被拒（Failed to fetch）：落地的多半是 Cloudflare 拦截页，或跨源被 CSP 挡住。先确认出口 IP 没被 Dia 后端封掉。",
            { code: CODES.BLOCKED },
          )
        }
        throw new DiaError(`浏览器里请求失败：${text}`, { code: CODES.CHROMIUM })
      }

      const respHeaders = new Headers()
      for (const [k, v] of Object.entries(head.headers || {})) {
        try {
          respHeaders.set(k, v)
        } catch {
          // 跳过头里不合法的
        }
      }
      // fetch 自动解压了，长度和编码都对不上真实 body
      respHeaders.delete("content-encoding")
      respHeaders.delete("content-length")

      // ② 再把剩下的 chunk 一段段搬回来
      // ReadableStream 的 start/cancel 里的 this 是底层源对象，不是本 transport ——
      // 以前这里写 this.timeoutMs，取到的是 undefined，超时判断等于永远不触发。
      const transport = this
      let stopped = false
      const stream = new ReadableStream({
        async start(controller) {
          const deadline = Date.now() + transport.timeoutMs
          try {
            // 头探测阶段可能已经带回了正文，先吐出去
            if (head.chunk) {
              try {
                controller.enqueue(new TextEncoder().encode(head.chunk))
              } catch {
                return
              }
            }
            if (head.state === "done") {
              controller.close()
              return
            }
            while (!stopped) {
              let poll
              try {
                const res = await tab.send("Runtime.evaluate", {
                  expression: PAGE_POLL(requestId),
                  returnByValue: true,
                })
                poll = JSON.parse(res?.result?.value || "{}")
              } catch (err) {
                controller.error(new DiaError(`Chromium 通道中断：${err.message}`, { code: CODES.CHROMIUM }))
                return
              }
              if (poll.missing) {
                await sleep(80)
                continue
              }
              if (poll.chunk) {
                try {
                  controller.enqueue(new TextEncoder().encode(poll.chunk))
                } catch {
                  return
                }
              }
              if (poll.state === "error") {
                controller.error(new DiaError(`浏览器里请求失败：${poll.error}`, { code: CODES.CHROMIUM }))
                return
              }
              if (poll.state === "done") {
                controller.close()
                return
              }
              if (Date.now() > deadline) {
                controller.error(new DiaError("浏览器通道超时。", { code: CODES.TIMEOUT }))
                return
              }
              await sleep(80)
            }
          } finally {
            // 这一段搬完才开始算空闲；提前退出也算
            transport.idle.leave()
          }
        },
        cancel() {
          stopped = true
          // 用户点了停止：把页面里那条 fetch 也断掉，别让上游继续烧额度
          tab
            .send("Runtime.evaluate", { expression: `window.__diaAbort && window.__diaAbort(${JSON.stringify(requestId)})`, returnByValue: true })
            .catch(() => {})
          transport.idle.leave()
        },
      })

      return new Response(stream, { status: head.status || 502, headers: respHeaders })
    }

    // 不再全局串行：每个请求有自己的 requestId，CDP 的 Runtime.evaluate 本身支持并发。
    // 之前串行会让第二个请求干等第一个跑完（长回答时直接超时）。
    // 空闲计时按「请求在飞」算：进来加一，流结束（或这里抛错）减一。
    this.idle.enter()
    try {
      return await run()
    } catch (err) {
      this.idle.leave()
      throw err
    }
  }

  /** 收工：关掉**自己起的**浏览器（连子进程一起）并抹掉端点记录。复用来的不杀。 */
  close() {
    this.idle.dispose()
    for (const tab of this.tabs.values()) {
      try {
        tab?.close?.()
      } catch {
        // ignore
      }
    }
    this.tabs = new Map() // origin → CdpSocket
    this.origin = ""

    const child = this.proc
    const pid = child?.pid || 0
    this.proc = null
    this.port = 0
    this.wsUrl = ""
    if (pid) {
      try {
        if (process.platform === "win32") {
          // TerminateProcess 不带走子进程，渲染进程会变孤儿继续占内存 —— 按树杀
          spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on("error", () => {})
        } else {
          child.kill("SIGKILL")
        }
      } catch {
        // 已经退了
      }
    }
    // 端点文件指的是这一台才删；别人起的浏览器把记录留着
    const file = this.#endpointFile()
    if (file && pid) {
      const record = this.#readEndpoint()
      if (record && Number(record.pid) === pid) {
        try {
          fs.rmSync(file, { force: true })
        } catch {
          // 删不掉就算了，下一轮探测会发现它死了
        }
      }
    }
  }
}
