// 验「点一下 → 弹窗 → 在网页里填 → 自动收尾」这一整条，不需要真账号。
// 用一个假的 beginSso：把窗口送去一个会立刻跳到 Dia 回调的页面，
// 看插件能不能在请求发出之前把 code 抓走。真账号只是把中间那步换成 Atlassian 登录页。
import { browserLogin } from "../src/browser-login.mjs"

// 模拟「官方登录页」：页面上写着用户邮箱（现实里这来自 Atlassian 的登录请求/页面）
const fakeAtlassian =
  "data:text/html;charset=utf-8," +
  encodeURIComponent('<meta charset="utf-8"><h3>Sign in to continue</h3><p>Signed in as real.user@example.org</p>')

const jump =
  "data:text/html;charset=utf-8," +
  encodeURIComponent(
    '<meta charset="utf-8"><p>模拟 Atlassian 登录成功，正在回调…</p>' +
      '<script>setTimeout(()=>{location.href="https://auth.diabrowser.com/sso?code=FAKE-CODE-123&state=SIMULATED"},400)</script>',
  )

const started = Date.now()
const calls = []
try {
  const got = await browserLogin({
    startUrl: fakeAtlassian,
    timeoutMs: 60_000,
    beginSso: async (email) => {
      calls.push(email)
      return { redirectUrl: jump, state: "SIMULATED", email }
    },
  })
  const ok = got.code === "FAKE-CODE-123" && got.state === "SIMULATED" && got.email === "real.user@example.org" && calls[0] === "real.user@example.org"
  console.log(ok ? "PASS" : "FAIL", JSON.stringify({ ...got, beginSsoCalledWith: calls, ms: Date.now() - started }))
  process.exit(ok ? 0 : 1)
} catch (err) {
  console.log("FAIL", err.code || "", String(err.message).slice(0, 160))
  process.exit(1)
}
