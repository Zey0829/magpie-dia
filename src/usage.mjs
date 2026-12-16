/**
 * 额度。两个来源，按可靠性排：
 *   ① `POST /subscription/v2/usage`（带设备签名头）——反推实现里真在用的那个，
 *      回 `trialLimit.currentSession.usageLimitUnits/usedUnits.minorUnits` 与 `period.endsAt`；
 *   ② 账号域几个 GET 路径的兜底猜测。
 * 都拿不到就如实说读不到，不编数字：
 *   · 读得到就报（有上限报占比，只有余额报钱包型 —— 钱包型仍然参与路由）
 *   · 读不到就如实说读不到，不编一个 0% 出来
 *
 * 为什么不编：`used` 是路由排序的输入。漏报 `used` 等价于 0% =「满额」，
 * 会把一个耗尽的号顶到路由队首（HOOKS 十一节，实测赔过）。
 */
import { AUTH_ORIGIN, TASK_UNIT } from "./constants.mjs"
import { DiaError, CODES, classify470 } from "./errors.mjs"
import { accountHeaders } from "./auth.mjs"
import { usage } from "./quota.mjs"
import { log } from "./log.mjs"

// Dia 没有公开的「读 Tasks」端点，这几个是 HAR 里出现过、或形状最接近的猜测。
// 谁先给得出数字就用谁；全都读不到就如实说读不到（见 fetchUsage 末尾）。
/** 已知可用：POST + 设备签名头；返回 trialLimit。 */
export const SUBSCRIPTION_USAGE_PATH = "/subscription/v2/usage"

const CANDIDATE_PATHS = [
  "/account/attributes",
  "/account",
  "/account/me",
  "/account/subscription",
  "/subscription",
  "/subscription/current",
  "/account/usage",
  "/account/entitlements",
  "/entitlements",
]

const TASK_KEYS = /task/i
const USED_KEYS = /(used|consumed|spent)/i
const LIMIT_KEYS = /(limit|total|allowance|quota|included)/i
const LEFT_KEYS = /(remaining|left|balance|available)/i
const RESET_KEYS = /(reset|renew|period.?end|cycle.?end|next.?period|expires)/i

function num(v) {
  const n = Number(v)
  return Number.isFinite(n) ? n : undefined
}

/** 在任意上游 JSON 里找一组「tasks」数字。找到就返回证据，找不到返回 null。 */
export function pickTasks(node, depth = 0) {
  if (!node || typeof node !== "object" || depth > 6) return null
  const found = { used: undefined, limit: undefined, left: undefined, resetsAt: undefined, plan: undefined, raw: [] }
  const walk = (obj, trail, d) => {
    if (!obj || typeof obj !== "object" || d > 6) return
    for (const [key, value] of Object.entries(obj)) {
      const path = trail ? `${trail}.${key}` : key
      if (value && typeof value === "object") {
        walk(value, path, d + 1)
        continue
      }
      const n = num(value)
      if (n === undefined) {
        if (/plan|tier/i.test(key) && typeof value === "string" && !found.plan) found.plan = value
        continue
      }
      const taskish = TASK_KEYS.test(path)
      if (!taskish) {
        if (/plan|tier/i.test(key) === false) continue
      }
      if (USED_KEYS.test(key) && found.used === undefined) found.used = n
      else if (LIMIT_KEYS.test(key) && found.limit === undefined) found.limit = n
      else if (LEFT_KEYS.test(key) && found.left === undefined) found.left = n
      else if (RESET_KEYS.test(key) && found.resetsAt === undefined && n > 1e9) found.resetsAt = n
      found.raw.push({ path, value: n })
    }
  }
  walk(node, "", depth)
  if (found.used === undefined && found.limit === undefined && found.left === undefined) return null

  // 只有 left 也能算出 used（left + used = limit 的常见形状里缺一个就补）
  if (found.used === undefined && found.limit !== undefined && found.left !== undefined) {
    found.used = Math.max(0, found.limit - found.left)
  }
  return found
}

function pickReset(node) {
  if (!node || typeof node !== "object") return undefined
  for (const [key, value] of Object.entries(node)) {
    if (value && typeof value === "object") {
      const inner = pickReset(value)
      if (inner) return inner
      continue
    }
    if (RESET_KEYS.test(key)) {
      if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value)) return value
      const n = num(value)
      if (n !== undefined && n > 1e9) return n
    }
  }
  return undefined
}

/**
 * 解析 `POST /subscription/v2/usage` 的形状（来自反推实现的 app.py:67-122）：
 *   trialLimit.currentSession.usageLimitUnits.minorUnits / usedUnits.minorUnits
 *   trialLimit.currentSession.period.endsAt / trialLimit.tier
 * 金额是「最小单位」，所以只用来算占比，不直接显示货币。
 */
export function pickTrialLimit(node) {
  const trial = node?.trialLimit ?? node?.result?.trialLimit ?? null
  if (!trial || typeof trial !== "object") return null
  const session = trial.currentSession ?? trial.session ?? null
  if (!session || typeof session !== "object") return null
  const limit = num(session.usageLimitUnits?.minorUnits ?? session.usageLimitUnits)
  const used = num(session.usedUnits?.minorUnits ?? session.usedUnits)
  const endsAt = session.period?.endsAt ?? session.endsAt
  const tier = trial.tier ?? session.tier
  const unit = session.usageLimitUnits?.currency || session.usageLimitUnits?.unit || "额度"
  if (limit === undefined || used === undefined || limit <= 0) return null
  return { used, limit, endsAt, unit, tier: typeof tier === "string" ? tier : undefined }
}

export function buildUsageResponse(payloads) {
  for (const payload of payloads) {
    if (!payload) continue
    // ① 先认已知形状（trialLimit）：这是唯一有实现背书的来源
    const trial = pickTrialLimit(payload)
    if (trial) {
      // 上游这套单位有两种：货币最小单位，或 percent（试用期就是百分比）。
      // percent 时直接按占比显示，别把 "1 / 100 percent" 摆给用户看。
      const isPercent = /percent|%/i.test(String(trial.unit || ""))
      return usage({
        plan: trial.tier,
        windows: [
          {
            name: isPercent ? "试用额度" : "用量",
            used: Math.round((trial.used / trial.limit) * 10000) / 100,
            amount: trial.used,
            limit: trial.limit,
            unit: isPercent ? "%" : trial.unit || undefined,
            display: isPercent ? `已用 ${trial.used}%` : undefined,
            resetsAt: trial.endsAt,
          },
        ],
      })
    }
    const tasks = pickTasks(payload)
    if (!tasks) continue
    const resetsAt = tasks.resetsAt || pickReset(payload)
    if (tasks.limit !== undefined && tasks.limit > 0 && tasks.used !== undefined) {
      return usage({
        plan: tasks.plan,
        windows: [
          {
            name: "Tasks",
            used: Math.round((tasks.used / tasks.limit) * 10000) / 100,
            amount: tasks.used,
            limit: tasks.limit,
            unit: TASK_UNIT,
            resetsAt,
          },
        ],
      })
    }
    if (tasks.used !== undefined && tasks.limit === undefined) {
      // 上限读不到 ⇒ 算不出占比。三条错路都不能走：
      //   写成 used: 0 的非 aside 窗口 = 告诉路由「满额」，耗尽的号会被顶到队首；
      //   写成 aside 窗口 = 这个号在路由页等于不存在；
      //   编一个 limit = 谎报占比。
      // 所以只把事实说出来，额度区显示这句话，路由按「没读到」处理。
      return usage({
        plan: tasks.plan,
        error: `上游只给了已用 ${tasks.used} ${TASK_UNIT}，没有下发上限，算不出占比。`,
        windows: [],
      })
    }
    if (tasks.left !== undefined) {
      return usage({
        plan: tasks.plan,
        windows: [{ name: "Tasks 余额", balance: tasks.left, unit: TASK_UNIT, resetsAt }],
      })
    }
  }
  return null
}

/**
 * 上游已经回答过就收手：403/470/401/429 都直接抛出，交上层按风控/登录处理。
 * 其它非 2xx（404、5xx 等）也立即停，不再扇出 9 条已知全 404 的 GET 候选路径。
 * 旧候选路径只在显式设 DIA_USAGE_LEGACY_FALLBACK=1 时启用。
 */
function mustStop(err) {
  if (err?.reason === "no-launch") return true
  return (
    err?.code === CODES.BLOCKED ||
    err?.code === CODES.COUNTERABUSE ||
    err?.code === CODES.BANNED ||
    err?.code === CODES.UNAUTHORIZED ||
    err?.code === CODES.RATE_LIMITED
  )
}

function statusError(status, text) {
  if (status === 470) {
    const kind = classify470(text)
    if (kind === "banned") {
      return new DiaError("额度接口回了 470（账号级可疑活动）。若聊天还正常，就是传输层；否则换账号。", {
        code: CODES.BANNED,
        status: 470,
      })
    }
    return new DiaError("额度接口回了 470（counterabuse）。已停止继续请求，等冷却结束再试。", {
      code: CODES.COUNTERABUSE,
      status: 470,
    })
  }
  if (status === 403) {
    return new DiaError("额度接口被 Cloudflare 挡住（403）：出口 IP 被拒，换个节点再试。", {
      code: CODES.BLOCKED,
      status: 403,
    })
  }
  if (status === 401) {
    return new DiaError("额度接口回了 401：登录态过期。", { code: CODES.UNAUTHORIZED, status: 401 })
  }
  if (status === 429) {
    return new DiaError("额度接口回了 429：上游限流。", { code: CODES.RATE_LIMITED, status: 429 })
  }
  return null
}

export async function fetchUsage({
  transport,
  token,
  device,
  signal,
  legacyFallback = process.env.DIA_USAGE_LEGACY_FALLBACK === "1",
} = {}) {
  const payloads = []
  const seen = []
  let requests = 0
  let stoppedHard = false

  // ① 唯一主路径：POST + 设备签名头（GET 猜路径全 404 的教训见 docs/GAPS-AND-METHODS.md）
  try {
    requests += 1
    const res = await transport.fetch(AUTH_ORIGIN + SUBSCRIPTION_USAGE_PATH, {
      method: "POST",
      headers: accountHeaders({ token, deviceHeader: device.signedHeader() }),
      body: "{}",
      signal,
    })
    if (res.ok) {
      const text = await res.text()
      try {
        payloads.push(JSON.parse(text))
        seen.push(`${SUBSCRIPTION_USAGE_PATH} 200`)
      } catch {
        seen.push(`${SUBSCRIPTION_USAGE_PATH} 非 JSON`)
      }
    } else {
      const text = await res.text().catch(() => "")
      seen.push(`${SUBSCRIPTION_USAGE_PATH} ${res.status}`)
      const err = statusError(res.status, text)
      if (err) {
        stoppedHard = true
        throw err
      }
    }
  } catch (err) {
    if (mustStop(err) || stoppedHard) throw err
    seen.push(`${SUBSCRIPTION_USAGE_PATH} network`)
  }
  const first = buildUsageResponse(payloads)
  if (first) return first

  if (legacyFallback && !stoppedHard) {
    for (const pathName of CANDIDATE_PATHS) {
      try {
        requests += 1
        const res = await transport.fetch(AUTH_ORIGIN + pathName, {
          method: "GET",
          headers: accountHeaders({ token, deviceHeader: device.signedHeader() }),
          signal,
        })
        if (!res.ok) {
          seen.push(`${pathName} ${res.status}`)
          const err = statusError(res.status, "")
          if (err) throw err
          continue
        }
        const text = await res.text()
        try {
          payloads.push(JSON.parse(text))
          seen.push(`${pathName} 200`)
        } catch {
          seen.push(`${pathName} 非 JSON`)
        }
      } catch (err) {
        if (mustStop(err)) throw err
        seen.push(`${pathName} network`)
      }
      const early = buildUsageResponse(payloads)
      if (early) return early
    }
  }
  const built = buildUsageResponse(payloads)
  if (built) return built
  log.warn("usage-unavailable", { seen: seen.slice(0, 6).join(" | "), requests })
  throw new DiaError("在 Dia 设置 → Usage 里看", {
    code: CODES.QUOTA,
  })
}
