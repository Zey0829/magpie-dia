import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { atomicWriteJson, readJsonSafe } from "../src/state-file.mjs"
import { createBrakeLedger } from "../src/brake-store.mjs"
import { acquireProbeSlot, probeGateStatus } from "../src/brake.mjs"
import { createUsageCache } from "../src/usage-cache.mjs"

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "dia-state-"))
}

test("readJsonSafe 区分不存在、损坏与正常", () => {
  const dir = tempDir()
  const missing = readJsonSafe(path.join(dir, "nope.json"))
  assert.equal(missing.exists, false)
  assert.equal(missing.error, "missing")
  const bad = path.join(dir, "bad.json")
  fs.writeFileSync(bad, "{oops")
  const r = readJsonSafe(bad)
  assert.equal(r.exists, true)
  assert.equal(r.ok, false)
  assert.match(r.error, /invalid-json/)
})

test("atomicWriteJson 落盘完整，没有遗留临时文件", () => {
  const dir = tempDir()
  const file = path.join(dir, "a.json")
  assert.equal(atomicWriteJson(file, { x: 1 }), true)
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { x: 1 })
  assert.equal(fs.readdirSync(dir).filter((f) => f.endsWith(".tmp")).length, 0)
})

test("风控账本跨实例落盘：新实例读到同一个冷却，按账号隔离", () => {
  const dir = tempDir()
  const file = path.join(dir, "chat-brake.json")
  let t = 1_000_000
  const now = () => t
  const a = createBrakeLedger({ file, now })
  a.trip("acct:A", "counterabuse")
  // 模拟短命宿主换了一个进程：新账本实例，内存缓存为空
  const b = createBrakeLedger({ file, now })
  const blocked = b.check("acct:A")
  assert.ok(blocked)
  assert.equal(blocked.code, "counterabuse")
  assert.equal(b.check("acct:B"), null, "B 号不被 A 号连坐")
  b.reset("acct:A")
  assert.equal(b.check("acct:A"), null, "成功一次只清自己的冷却")
  assert.equal(b.state("acct:A").hits, 0)
  t += 1000
})

test("账本里的过期记录在下一次写入时清掉", () => {
  const dir = tempDir()
  const file = path.join(dir, "chat-brake.json")
  let t = 1_000_000
  const ledger = createBrakeLedger({ file, now: () => t })
  ledger.trip("acct:A", "blocked")
  t += 10 * 60_000
  ledger.reset("acct:B")
  const raw = JSON.parse(fs.readFileSync(file, "utf8"))
  assert.deepEqual(raw, {})
})

test("真机探测闸落盘：第一次放行，第二次拒绝，失败/并发都占位", () => {
  const dir = tempDir()
  const now = () => 5_000_000
  const a = acquireProbeSlot(dir, { now })
  assert.equal(a.ok, true)
  const b = acquireProbeSlot(dir, { now })
  assert.equal(b.ok, false)
  assert.ok(b.waitMs > 0)
  assert.equal(probeGateStatus(dir, { now }).allowed, false)
})

test("额度缓存：并发合并只调用一次 loader，成功与失败 TTL 分开", async () => {
  let t = 1000
  const cache = createUsageCache({ ttlMs: 60_000, failTtlMs: 5_000, now: () => t })
  let calls = 0
  const loader = async () => {
    calls += 1
    await new Promise((r) => setTimeout(r, 5))
    return { windows: [] }
  }
  const [a, b] = await Promise.all([cache.get("acct:A", loader), cache.get("acct:A", loader)])
  assert.deepEqual(a, { windows: [] })
  assert.deepEqual(b, { windows: [] })
  assert.equal(calls, 1, "并发两次只发一次")
  await cache.get("acct:A", loader)
  assert.equal(calls, 1, "TTL 内命中缓存")
  t += 61_000
  await cache.get("acct:A", loader)
  assert.equal(calls, 2, "过期后重新取")

  let failing = 0
  const bad = async () => {
    failing += 1
    throw new Error("boom")
  }
  await assert.rejects(() => cache.get("acct:B", bad))
  t += 1000
  await assert.rejects(() => cache.get("acct:B", bad))
  assert.equal(failing, 1, "失败短 TTL 内不重试")
  t += 5000
  await assert.rejects(() => cache.get("acct:B", bad))
  assert.equal(failing, 2, "失败 TTL 过了才重试")
})

test("探测闸：过期或死进程留下的锁文件会被回收；不可写目录返回明确原因", () => {
  const dir = tempDir()
  const lock = path.join(dir, "probe-brake.json.lock")
  fs.writeFileSync(lock, JSON.stringify({ at: 1, pid: 999999 }))
  const got = acquireProbeSlot(dir, { now: () => 5_000_000 })
  assert.equal(got.ok, true, "死进程的锁应被回收")
  assert.equal(fs.existsSync(lock), false)
  const bad = acquireProbeSlot(path.join(dir, "no-such-drive", "\0bad"), { now: () => 5_000_000 })
  assert.equal(bad.ok, false)
  assert.equal(bad.reason, "cannot-write")
})
