import assert from "node:assert/strict"
import http from "node:http"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { createIdleCloser } from "../src/idle.mjs"
import { ChromiumTransport } from "../src/chromium.mjs"
import { createRejectionBrake } from "../src/brake.mjs"

function fakeClock() {
  let seq = 0
  const jobs = new Map()
  return {
    setTimer(fn, ms) {
      const id = ++seq
      jobs.set(id, { fn, ms })
      return { id, unref() {} }
    },
    clearTimer(handle) {
      jobs.delete(handle.id)
    },
    fire() {
      const pending = [...jobs]
      jobs.clear()
      for (const [, job] of pending) job.fn()
    },
    get armed() {
      return jobs.size
    },
  }
}

test("空闲计时：请求在飞时不计时，全部走完才开始等", () => {
  const clock = fakeClock()
  let fired = 0
  const idle = createIdleCloser({ idleMs: 1000, onIdle: () => fired++, setTimer: clock.setTimer, clearTimer: clock.clearTimer })
  idle.enter()
  idle.enter()
  idle.leave()
  assert.equal(clock.armed, 0, "还有一个请求在飞，不该开始计时")
  idle.leave()
  assert.equal(clock.armed, 1, "都走完了才计一次")
  clock.fire()
  assert.equal(fired, 1)
})

test("空闲计时：等的时候又来请求，计时作废", () => {
  const clock = fakeClock()
  let fired = 0
  const idle = createIdleCloser({ idleMs: 1000, onIdle: () => fired++, setTimer: clock.setTimer, clearTimer: clock.clearTimer })
  idle.enter()
  idle.leave()
  assert.equal(clock.armed, 1)
  idle.enter()
  assert.equal(clock.armed, 0, "新请求进来就把收工作废")
  idle.leave()
  assert.equal(clock.armed, 1)
})

test("空闲计时：idleMs 为 0 表示永不收工", () => {
  const clock = fakeClock()
  let fired = 0
  const idle = createIdleCloser({ idleMs: 0, onIdle: () => fired++, setTimer: clock.setTimer, clearTimer: clock.clearTimer })
  idle.enter()
  idle.leave()
  assert.equal(clock.armed, 0)
  assert.equal(fired, 0)
})

test("空闲计时：dispose 之后不再计时（关浏览器时用）", () => {
  const clock = fakeClock()
  let fired = 0
  const idle = createIdleCloser({ idleMs: 1000, onIdle: () => fired++, setTimer: clock.setTimer, clearTimer: clock.clearTimer })
  idle.enter()
  idle.leave()
  idle.dispose()
  assert.equal(clock.armed, 0)
  assert.equal(fired, 0)
})

test("只复用不新起：没有活端点时直接说没有，且绝不启动进程", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "dia-reuse-none-"))
  // 故意给一个不存在的可执行文件：只要它试图启动，报的就不是 no-launch
  const transport = new ChromiumTransport({ stateDir, executablePath: path.join(stateDir, "nope.exe") })
  const started = Date.now()
  await assert.rejects(
    () => transport.fetch("https://example.invalid/x", {}, { launch: false }),
    (err) => {
      assert.equal(err.reason, "no-launch")
      return true
    },
  )
  assert.ok(Date.now() - started < 3000, "应当立刻拒绝，而不是等启动超时")
  assert.equal(transport.proc, null)
  assert.equal(transport.port, 0)
})

test("只复用不新起：上一轮留下的端点还活着就挂上去，且不记成自己起的", async () => {
  const server = http.createServer((req, res) => {
    if (req.url === "/json/version") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${server.address().port}/devtools/browser/fake` }))
      return
    }
    res.writeHead(404, { "content-type": "text/plain" })
    res.end("no")
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const port = server.address().port
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "dia-reuse-live-"))
  const oldProxy = process.env.DIA_NO_BROWSER_PROXY
  process.env.DIA_NO_BROWSER_PROXY = "1"
  fs.writeFileSync(
    path.join(stateDir, "cdp-endpoint.json"),
    JSON.stringify({
      port,
      wsUrl: `ws://127.0.0.1:${port}/devtools/browser/fake`,
      pid: process.pid,
      profileDir: path.join(stateDir, "chromium-profile"),
      proxy: "",
      createdAt: Date.now(),
    }),
  )
  const transport = new ChromiumTransport({ stateDir, executablePath: path.join(stateDir, "nope.exe") })
  try {
    await assert.rejects(
      () => transport.fetch("https://example.invalid/x", {}, { launch: false }),
      (err) => {
        assert.notEqual(err.reason, "no-launch", "有活端点就不该报没有浏览器")
        return true
      },
    )
    assert.equal(transport.port, port, "应当挂到已有端点上")
    assert.equal(transport.proc, null, "复用来的浏览器不归我们杀")
  } finally {
    if (oldProxy === undefined) delete process.env.DIA_NO_BROWSER_PROXY
    else process.env.DIA_NO_BROWSER_PROXY = oldProxy
    server.close()
  }
})

test("close 只抹自己那台的端点记录，别人起的不动", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "dia-close-"))
  const file = path.join(stateDir, "cdp-endpoint.json")
  fs.writeFileSync(file, JSON.stringify({ port: 1234, wsUrl: "ws://x/y", pid: 999999 }))
  const transport = new ChromiumTransport({ stateDir, executablePath: path.join(stateDir, "nope.exe") })
  transport.close()
  assert.ok(fs.existsSync(file), "记录不是我们写的，不该删")
})

test("冷却能从盘上搬回来：宿主的插件进程很短命，进程内的闸跨不过去", () => {
  let now = 1_000_000
  const brake = createRejectionBrake({ now: () => now })
  const restored = brake.restore({ until: now + 60_000, reason: "blocked", hits: 1 })
  assert.equal(restored, true)
  assert.equal(brake.state.reason, "blocked")
  assert.ok(brake.check()?.wait > 0, "冷却期内应当拒绝")
  now += 61_000
  assert.equal(brake.check(), null, "时间过了就该自己解开")
})

test("冷却记录指向过去时不生效，不为一个过期文件挡住续期", () => {
  const brake = createRejectionBrake({ now: () => 2_000_000 })
  assert.equal(brake.restore({ until: 1_000_000, reason: "banned" }), false)
  assert.equal(brake.check(), null)
})
