# 错误码

每条错误都带一个稳定的 `code`（机器读）和一句人话（人读）。共 12 条，清单以
`src/errors.mjs` 的 `CODES` 为准。插件把错误按 Anthropic 的信封吐回 magpie：

```json
{ "type": "error", "error": { "type": "counterabuse", "message": "…", "code": "dia_counterabuse" } }
```

| code | HTTP | 意思 | 用户该做什么 |
|---|---|---|---|
| `dia_network` | 502 | 通道没把请求发出去（断网、代理断开、DNS） | 查网络 / 代理；Clash 断了就会这样 |
| `dia_blocked` | 502 | Cloudflare 403：这个出口 IP 被上游拒了 | 换出口节点。换完等冷却过去（3 分钟）再试 |
| `dia_counterabuse` | 470 | 上游判定不是官方客户端（传输层），响应里是 `counterabuse` | 确认本机有 Edge/Chrome（真浏览器通道是唯一能过的路）。**别连点**，静默 10 分钟 |
| `dia_banned` | 470 | 上游把这次调用标成**可疑活动**（`suspicious_activity`）。可能是账号被标记，也可能只是传输层判定 —— 本机装不了官方客户端（Dia 要求 Windows 11），两者分不开 | 去 Win11/Mac 上登官方客户端试一句（本机 Win10 装不了）：能聊＝传输层，等一小时再试；聊不了＝真封，换号 |
| `dia_unauthorized` | 401 | 登录被拒（401），或 SSO 换 token 失败 | 重新登录。响应头会带 `X-Magpie-Sign-In: expired` |
| `dia_rate_limited` | 429 | 上游限流（原话透传，`Retry-After` 一起带回） | 等；或在 Dia 里换号 |
| `dia_quota` | 502 | 读不到额度：`POST https://account.diabrowser.engineering/subscription/v2/usage` 没给出 `trialLimit`，或这个账号的响应里没有额度字段 | 插件不编数字。先在 Dia 自己的 Settings → Usage 里核对；`docs/PROTOCOL.md` 有端点形状 |
| `dia_upstream` | 上游原码 | 上游其它错误，`message` 里是上游原话 | 看原话 |
| `dia_watchtower` | 502 | 加密协商失败（ECDH / 密钥派生 / 封包）。**响应解密失败不走这个码**：那种情况插件丢掉解不开的帧并换掉缓存的会话密钥 | 重试一次；持续失败请提 issue |
| `dia_timeout` | 502 | 浏览器通道超时（默认 300 秒，可用 `DIA_BROWSER_TIMEOUT_MS` 调整） | 调大 `DIA_BROWSER_TIMEOUT_MS`，或换通道 |
| `dia_chromium` | 502 | 起不了 headless 浏览器 / CDP 断了 | 装 Edge/Chrome，或用 `DIA_CHROMIUM_BIN` 指定路径 |
| `dia_bad_request` | 400 | 插件自己发请求前就发现请求体不对 | 客户端侧的问题 |

## 被拒之后的静默期（风控闸）

上游给过一次 403/470 之后，插件会**安静一段时间**，这期间一个字节都不发：

| 上一次的拒绝 | 静默多久 | 为什么 |
|---|---|---|
| 470 `counterabuse` → `dia_counterabuse` | 10 分钟（连续被拒翻倍到 20 分钟） | 传输层判定，多发一次都是在给自己加分 |
| 470 `suspicious_activity` → `dia_banned` | 60 分钟 | 取中间值：够长到不当场连撞，又不至于把一个还能用的号停一天 |
| 403 Cloudflare → `dia_blocked` | 3 分钟（连续被拒翻倍到 6 分钟） | 出口被封，换节点就能好，所以给的时间短 |

静默期内的请求**不会发到网络**，直接返回对应的 code，`message` 里写明还剩多少秒。
成功一次就清零（连续被拒的计数一起清）。`src/brake.mjs` 是这条规则的实现。

## 两条 470 必须分清

| | `dia_banned`（470 `suspicious_activity`） | `dia_counterabuse`（470 `counterabuse`） |
|---|---|---|
| 判定层 | 账号层：这个号被标记封禁 | 传输层：这一单看起来不像官方客户端发的 |
| 换设备 / 换通道有用吗 | 没用 | 有用（真 Chromium 最后一跳） |
| 等一会儿会好吗 | 不会 | 会（10 分钟后可以再试一次） |
| 插件做什么 | 静默 24 小时，提示换号 | 静默 10 分钟，**绝不换通道重发同一单** |
| 该怎么处理 | 换一个账号登录 | 确认本机有 Edge/Chrome、浏览器走代理，再试 |

两条都**不重试**。这是本项目最硬的一条规则：同一单被上游回过 403/470 之后，换条路再发一遍等于主动往封号上撞。

## 几条判定规则

- **470 ≠ 登录失效。** 它是传输层风控：换 Node / Chromium 才可能过，重新登录没用。所以这种情况不标 `expired`，只让宿主 30 秒后重试。
- **401 才是登录失效。** 只有它会让账号被标成「需要重新登录」。
- **限流、5xx 原样透传**，交给 magpie 自己换号或换模型。限流会标成 `dia_rate_limited`，但 body 仍是上游原话。
- **续期被拒之后宿主 30 秒再试**，这是 magpie 自己的重试节奏，不是插件的。插件只负责把「一次性的 refresh token 没被用第二次」守住。
- 上游的原始消息优先：能把上游的话带回来就带回来，不自己编一句「服务异常」。
