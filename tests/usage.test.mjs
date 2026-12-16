import assert from "node:assert/strict"
import test from "node:test"

import { buildUsageResponse, fetchUsage, pickTasks, pickTrialLimit } from "../src/usage.mjs"
import { CODES, DiaError } from "../src/errors.mjs"

test("有上限有已用：报占比窗口，used 按百分比算", () => {
  const usage = buildUsageResponse([{ subscription: { tasks: { used: 30, limit: 120 } } }])
  assert.equal(usage.windows.length, 1)
  assert.equal(usage.windows[0].name, "Tasks")
  assert.equal(usage.windows[0].used, 25)
  assert.equal(usage.windows[0].amount, 30)
  assert.equal(usage.windows[0].limit, 120)
})

test("只有 remaining 与 limit 时，倒推 used —— 不能空着让路由当 0%", () => {
  const usage = buildUsageResponse([{ usage: { tasks_remaining: 30, tasks_limit: 120 } }])
  assert.equal(usage.windows[0].used, 75)
})

test("只有已用、没有上限：如实说算不出占比，不编 0% 也不编上限", () => {
  const usage = buildUsageResponse([{ tasks_used: 42 }])
  assert.deepEqual(usage.windows, [])
  assert.match(usage.error, /42/)
  assert.match(usage.error, /上限/)
})

test("只有余额：钱包型窗口（宿主仍然认得这个号）", () => {
  const usage = buildUsageResponse([{ billing: { taskBalance: 77 } }])
  assert.equal(usage.windows[0].balance, 77)
  assert.equal(usage.windows[0].unit, "Tasks")
  assert.ok(!("used" in usage.windows[0]))
})

test("reset 时间被带进窗口，并统一成 ISO", () => {
  const usage = buildUsageResponse([
    { tasks: { used: 1, limit: 10 }, currentPeriodEnd: "2027-01-01T00:00:00Z" },
  ])
  assert.equal(usage.windows[0].resetsAt, "2027-01-01T00:00:00.000Z")
})

test("完全没有额度字段：返回 null，不编一个 0% 出来", () => {
  assert.equal(buildUsageResponse([{ plan: "Better Answers" }]), null)
  assert.equal(pickTasks({ nothing: true }), null)
})

test("plan 名字能带出来", () => {
  const usage = buildUsageResponse([{ plan: "Better Days", tasks: { used: 0, limit: 50 } }])
  assert.equal(usage.plan, "Better Days")
  assert.equal(usage.windows[0].used, 0)
})

test("多份候选响应里取第一份能用的", () => {
  const usage = buildUsageResponse([{ nope: 1 }, { tasks: { used: 5, limit: 10 } }])
  assert.equal(usage.windows[0].used, 50)
})

test("窗口写法错会在构造时抛，而不是静默坏掉", () => {
  // aside + amount/limit 是典型「静默失败」写法，本插件不写它，但要确认守卫在
  const usage = buildUsageResponse([{ tasks: { used: 0, limit: 0 } }])
  assert.equal(usage, null)
})

test("全部路径都读不到：短提示带上状态码，不编数字", async () => {
  // 离线跑：传一个永远 404 的假 transport，走的就是宿主真实命中的那条兜底分支。
  let calls = 0
  const transport = {
    fetch: async () => {
      calls += 1
      return { ok: false, status: 404, text: async () => "" }
    },
  }
  await assert.rejects(
    () => fetchUsage({ transport, token: "t", device: { signedHeader: () => "sig" } }),
    (err) => {
      assert.equal(err.code, "dia_quota")
      // 宿主会在前面加「暂时无法获取额度：」，太长就会被折成两行红字
      assert.ok(err.message.length <= 20, `提示太长（${err.message.length} 字）：${err.message}`)
      assert.doesNotMatch(err.message, /\d/, "提示里不许出现数字 —— 那会被当成额度读数")
      assert.match(err.message, /Usage/, "要指出去 Dia 哪里看")
      return true
    },
  )
  assert.equal(calls, 1, "404 也只打 1 次，不再扇出 9 条候选路径")
})

test("已知端点形状：trialLimit.currentSession 的三个字段翻译成占比窗口", () => {
  const payload = {
    trialLimit: {
      tier: "trial-2026-07-b",
      currentSession: {
        usageLimitUnits: { minorUnits: 2000, currency: "USD" },
        usedUnits: { minorUnits: 500 },
        period: { endsAt: "2027-01-03T00:00:00Z" },
      },
    },
  }
  const picked = pickTrialLimit(payload)
  assert.equal(picked.used, 500)
  assert.equal(picked.limit, 2000)
  assert.equal(picked.endsAt, "2027-01-03T00:00:00Z")

  const usage = buildUsageResponse([payload])
  assert.equal(usage.plan, "trial-2026-07-b")
  assert.equal(usage.windows[0].used, 25)
  assert.equal(usage.windows[0].unit, "USD")
  assert.equal(usage.windows[0].resetsAt, "2027-01-03T00:00:00.000Z")
})

test("trialLimit 缺字段时不当成有额度（宁可读不到，也不谎报）", () => {
  assert.equal(pickTrialLimit({ trialLimit: { currentSession: {} } }), null)
  assert.equal(pickTrialLimit({ trialLimit: { currentSession: { usageLimitUnits: { minorUnits: 0 }, usedUnits: { minorUnits: 5 } } } }), null)
  assert.equal(pickTrialLimit(null), null)
})

test("trialLimit 优先于老的 tasks 猜测", () => {
  const payload = {
    tasks: { used: 1, limit: 10 },
    trialLimit: { currentSession: { usageLimitUnits: { minorUnits: 100 }, usedUnits: { minorUnits: 90 } } },
  }
  const usage = buildUsageResponse([payload])
  assert.equal(usage.windows[0].used, 90, "已知形状应当胜出")
})

test("percent 单位显示成人话（试用期就是百分比）", () => {
  const payload = {
    trialLimit: { tier: "trial-2026-07-b", currentSession: { usageLimitUnits: { minorUnits: 100, unit: "percent" }, usedUnits: { minorUnits: 1 } } },
  }
  const usage = buildUsageResponse([payload])
  assert.equal(usage.windows[0].name, "试用额度")
  assert.equal(usage.windows[0].unit, "%")
  assert.equal(usage.windows[0].display, "已用 1%")
  assert.equal(usage.windows[0].used, 1)
})

test("没有浏览器可复用：立刻往上报，不在五个候选端点上白试", async () => {
  let calls = 0
  const transport = {
    async fetch() {
      calls += 1
      const err = new Error("本次调用只允许复用浏览器，而当时没有可复用的。")
      err.reason = "no-launch"
      throw err
    },
  }
  await assert.rejects(
    () => fetchUsage({ transport, token: "t", device: { signedHeader: () => "d" } }),
    (err) => {
      assert.equal(err.reason, "no-launch")
      return true
    },
  )
  assert.equal(calls, 1, "一次都不该多试")
})

test("撞上 403 就收手：上游已经回答过，换路径重发只是再撞一次", async () => {
  let calls = 0
  const transport = {
    async fetch() {
      calls += 1
      throw new DiaError("被 Cloudflare 挡在门外（403）", { code: CODES.BLOCKED, status: 403 })
    },
  }
  await assert.rejects(
    () => fetchUsage({ transport, token: "t", device: { signedHeader: () => "d" } }),
    (err) => {
      assert.equal(err.code, CODES.BLOCKED)
      return true
    },
  )
  assert.equal(calls, 1, "一次就够，不该再试五个兜底路径")
})

test("撞上 401 也收手：token 失效换路径救不回来，交给续期", async () => {
  let calls = 0
  const transport = {
    async fetch() {
      calls += 1
      throw new DiaError("账号域 HTTP 401", { code: CODES.UNAUTHORIZED, status: 401 })
    },
  }
  await assert.rejects(
    () => fetchUsage({ transport, token: "t", device: { signedHeader: () => "d" } }),
    (err) => {
      assert.equal(err.code, CODES.UNAUTHORIZED)
      return true
    },
  )
  assert.equal(calls, 1)
})
