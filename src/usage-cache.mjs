/**
 * 额度读取缓存：成功 60 秒、失败 5 秒、并发请求合并。
 *
 * 为什么：宿主会因为面板刷新、路由排序、定时轮询频繁调 usage。
 * Dia 的额度读取走浏览器通道（只复用已有浏览器），重复调用既慢又多触达上游。
 * 缓存 key 必须按账号指纹区分，不能按 provider id，否则多账号会串值。
 */
export function createUsageCache({ ttlMs = 60_000, failTtlMs = 5_000, now = () => Date.now() } = {}) {
  const entries = new Map()
  const inflight = new Map()

  return {
    async get(key, loader) {
      const k = String(key || "default")
      const t = now()
      const hit = entries.get(k)
      if (hit && hit.expiresAt > t) {
        if (hit.error) throw hit.error
        return hit.value
      }
      if (inflight.has(k)) return inflight.get(k)
      const p = (async () => {
        try {
          const value = await loader()
          entries.set(k, { value, expiresAt: now() + ttlMs, error: null })
          return value
        } catch (err) {
          entries.set(k, { value: null, expiresAt: now() + failTtlMs, error: err })
          throw err
        } finally {
          inflight.delete(k)
        }
      })()
      inflight.set(k, p)
      return p
    },
    clear(key) {
      if (key === undefined) entries.clear()
      else entries.delete(String(key))
    },
  }
}
