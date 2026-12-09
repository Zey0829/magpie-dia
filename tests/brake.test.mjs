import assert from "node:assert/strict"
import test from "node:test"

import { createRejectionBrake, REJECT_COOLDOWN_MS } from "../src/brake.mjs"

function fakeClock(start = 1_000_000) {
  let t = start
  return { now: () => t, advance: (ms) => (t += ms) }
}

test("没被拒过时放行", () => {
  const clock = fakeClock()
  const brake = createRejectionBrake({ now: clock.now })
  assert.equal(brake.check(), null)
})

test("470 之后 10 分钟内不放行，且话说清楚还剩多久", () => {
  const clock = fakeClock()
  const brake = createRejectionBrake({ now: clock.now })
  brake.trip("counterabuse")
  const blocked = brake.check()
  assert.equal(blocked.code, "counterabuse")
  assert.match(blocked.message, /470/)
  assert.ok(blocked.wait > 500 && blocked.wait <= 600, `应剩约 600 秒，实际 ${blocked.wait}`)
  clock.advance(9 * 60_000)
  assert.ok(brake.check(), "9 分钟时仍应拦住")
  clock.advance(61_000)
  assert.equal(brake.check(), null, "10 分钟后应放行")
})

test("403 冷却短（3 分钟），因为换个节点就该好", () => {
  const clock = fakeClock()
  const brake = createRejectionBrake({ now: clock.now })
  brake.trip("blocked")
  assert.equal(brake.check().code, "blocked")
  clock.advance(2 * 60_000)
  assert.ok(brake.check(), "2 分钟时仍应拦住")
  clock.advance(61_000)
  assert.equal(brake.check(), null)
})

test("连续被拒会叠加冷却（最多翻倍），避免「等一会儿再撞一次」", () => {
  const clock = fakeClock()
  const brake = createRejectionBrake({ now: clock.now })
  brake.trip("blocked")
  brake.trip("blocked")
  const state = brake.state
  assert.equal(state.hits, 2)
  assert.equal(state.until - clock.now(), 6 * 60_000, "第二次应翻倍到 6 分钟")
})

test("成功一次就清零", () => {
  const clock = fakeClock()
  const brake = createRejectionBrake({ now: clock.now })
  brake.trip("counterabuse")
  brake.reset()
  assert.equal(brake.check(), null)
  assert.equal(brake.state.hits, 0)
})

test("用户可以手动解除（换成能用的节点之后）", () => {
  const clock = fakeClock()
  const brake = createRejectionBrake({ now: clock.now })
  brake.trip("blocked")
  brake.clear()
  assert.equal(brake.check(), null)
})

test("suspicious_activity 的冷却是 60 分钟，话里给出分辨办法", () => {
  const clock = fakeClock()
  const brake = createRejectionBrake({ now: clock.now })
  brake.trip("banned")
  const blocked = brake.check()
  assert.equal(blocked.code, "banned")
  assert.match(blocked.message, /官方 Dia 客户端/, "要告诉用户怎么分辨真假封禁")
  assert.match(blocked.message, /换号/)
  clock.advance(REJECT_COOLDOWN_MS.banned - 60_000)
  assert.ok(brake.check(), "差一分钟仍应拦住")
  clock.advance(61_000)
  assert.equal(brake.check(), null)
})
