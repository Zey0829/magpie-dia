<div align="center">

<img src="assets/icon.svg" width="112" alt="Dia">

# Dia for magpie

### 把 Dia 浏览器自带的 Claude 模型接进 magpie：加密、设备签名、真浏览器最后一跳，插件全包。

[![version](https://img.shields.io/badge/version-0.1.0-111111)](CHANGELOG.md)
[![models](https://img.shields.io/badge/models-7-6ea8fe)](#模型)
[![channel](https://img.shields.io/badge/channel-Dia%20private%20protocol-2f81f7)](#它解决的三件事)
[![license](https://img.shields.io/badge/license-MIT-111111)](LICENSE)

<sub>非官方 · 私人分支 · 维护 <a href="https://github.com/Zey0829">Zey0829</a></sub>

</div>

---

把 **Dia**（[diabrowser.com](https://www.diabrowser.com/forwork)，The Browser Company / Atlassian 的浏览器）自带的 Claude 模型接进 [magpie](https://usemagpie.ai)。接好之后，Claude Code、Cherry Studio、Codex 这些客户端里就能像选普通模型一样选 `dia/claude-opus-5-5`。

> **非官方、非官方、非官方。** 走的是 Dia 客户端自己的私有协议，不是公开 API。用你自己的账号、自己承担风险：上游有反滥用策略（见下），触发限流或封号与本插件无关。

---

## 它解决的三件事

Dia 的聊天不是「发一个 HTTP 请求」那么简单，直连要同时过三道关：

| 关 | 现象 | 本插件的做法 |
|---|---|---|
| **加密** | 请求体必须是 `nonce(12) ‖ ChaCha20-Poly1305(明文)`，AAD 里还拼着 label、context、方法、路径、`body` | `src/watchtower.mjs`，原生 OpenSSL 与纯 JS 两份实现逐字节一致 |
| **身份** | 登录走 Atlassian 邮箱 SSO；每个请求要带 Ed25519 签名的 `X-Dia-Device-Id` | `src/auth.mjs` + `src/device.mjs`，设备种子落盘一次长期复用 |
| **传输指纹** | 同一份请求：Node 发 → `470 counterabuse`；真 Chromium 页面发 → `200`。裸 curl 还会被 Cloudflare 403 | `src/chromium.mjs`：加密仍在本机算，只把最后一跳放进后台 headless Edge/Chrome |

三道缺一，请求就到不了模型。

---

## 怎么用

1. magpie 里装本插件（本地路径或 npm 包名都行）。
2. 点「**浏览器登录 Dia**」。宿主不问任何问题，插件**自己弹出 Atlassian 的官方页面**（交回宿主的只是一条入口地址，真正打开窗口的是插件）——注册和登录都在那一页，和你在浏览器里登 Dia 看到的是同一个。
3. 用你的 Dia 账号登完。窗口会变成「**登录完成**」，可以关掉。
4. 插件自己换 token，账号卡片变已登录。
5. 随便挑个客户端，选 `dia/claude-opus-5-5` 开聊。

另外两种方式留着备用：

- **手动粘贴回调地址**：机器上没有浏览器、或自动窗口起不来时用。在自己浏览器里登录，把落到 `auth.diabrowser.com/sso?code=…&state=…` 的整条地址粘回去。
- **粘贴 refresh token**：已有 token 的账号直接用。

> 为什么还要先登一次官方页：Dia 换 token 的接口**必须带邮箱**（空邮箱直接 400 invalid_request），而邮箱只有 Atlassian 知道。所以流程是：官方页登录 → 从 Atlassian 自己的登录请求里读出邮箱 → 带着这个邮箱再走一次 Dia 的 SSO（此时会话已存在，通常直接放行到回调）。全程没有自制的登录表单。
>
> 为什么能自动收尾：回调不是一个本地端口，而是 `https://auth.diabrowser.com/sso`（它自己会把 code 用掉）。所以窗口是插件开的**受控窗口**，用 CDP 的 `Fetch` 域在请求发出之前把它停住，取走 code，再喂一张「登录完成」静态页。

### 前提

- 本机要有 **Edge / Chrome / Chromium** 之一（Windows 一般自带 Edge）。没有的话「真浏览器通道」起不来，而纯 Node 通道大概率被 470 拦下。
- **浏览器会被显式指到本机代理**（默认 `127.0.0.1:7897`，先探测再指；也可用 `HTTPS_PROXY` 覆盖，或设 `DIA_NO_BROWSER_PROXY=1` 强制直连）。原因是 Edge 有自己的 PAC，会绕过系统代理 —— 表现就是「curl 通、浏览器 403」。
- **那台后台浏览器有两条收敛规则**：① 读额度只搭开着的浏览器，绝不为此新起一台，也不走裸 Node；② 聊完之后空闲 `DIA_BROWSER_IDLE_MS`（默认 10 分钟）就自己收工，连子进程一起关。以前它一次聊天后就一直挂到下次重启（实测 11 个进程、约 520MB）。
- 客户端自己要有 Dia 账号。新账号有一段试用（`trialLimit.tier` 形如 `trial-2026-07-b`）；试用结束后的订阅条件以 Dia 自己的定价页为准 —— **这一条本仓库没有验证过**。
- 同一账号别在两台机器同时登：token 会互相挤掉。

---

## 账号安全（先看这段）

上游有反滥用层，**反复触发会把自己搞进风控**。插件在这一点上的规矩是硬的：

| 情况 | 插件怎么做 |
|---|---|
| 收到 470 `counterabuse` | **一次就是一次，绝不换通道重试**。换条路再把同一单发一遍等于主动往封号上撞。然后**静默 10 分钟**：这期间一个字节都不发 |
| 收到 470 `suspicious_activity`（账号被封） | 同样不重试；**静默 60 分钟**并提示换号。这个等不会好 |
| 被 Cloudflare 403（出口被封） | 同样不重试；**静默 3 分钟**（换个节点就能好）。连续被拒会叠加到最多 6 分钟 |
| 单纯网络错误（连不上/断开） | 换另一条通道试一次，仅此一次 |
| 自己测 | `scripts/doctor.mjs --probe` 有 10 分钟冷却：反复探测会被拒 |

排查顺序：先 `node scripts/doctor.mjs`（只读，不花额度），确认浏览器、代理、网关、模型都在；**再**考虑 `--probe`。

---

## 没有开关

插件**不开任何选项**。真浏览器通道、工具过滤、工具桥接这三件事都是「不这么做就坏」的行为：

- 裸 HTTP 客户端会被上游 470 拦下 → 最后一跳永远走真浏览器（本机没有浏览器时才退回 Node）；
- 上游对名单外的工具名整单 400 → 工具永远先过滤；
- 被过滤掉的工具如果不桥接，就等于永远用不了 → 永远桥接。

把它们做成开关，只会让人关掉然后怪插件。

---

## 模型

| id | 说明 |
|---|---|
| `claude-opus-5-5` | 默认首选，200K 上下文 |
| `claude-opus-5` / `claude-opus-4-8` / `claude-opus-4-6` | 同族 |
| `claude-sonnet-5-5` / `claude-sonnet-5` | 快一些 |
| `claude-haiku-5-5` | 最轻 |

上游没有「列模型」端点，这张表是静态的（共 7 个）。账号实际能调哪些，以 Dia 自己的界面为准。

---

## 额度

额度走账号域的 **`POST https://account.diabrowser.engineering/subscription/v2/usage`**（空 body + 设备签名头 `X-Dia-Device-Id`），回 `trialLimit`：套餐代号（如 `trial-2026-07-b`）、`currentSession.usedUnits` / `usageLimitUnits`、以及本周期 `period.endsAt`。插件把它翻译成卡片上的一条进度条 —— **试用期上游给的单位是百分比**，所以卡片上是「试用额度 · 已用 1%」这种占比，不是一个余额数字。

证据：2026-12-09 在本机宿主里用真账号读到 `trialLimit`，账号卡片显示「试用额度 · 已用 1%」（`docs/VERIFICATION.md` 的额度一行）。早期版本用 **GET** 猜了 9 条 `account/*` 路径全 404，据此写过「Dia 不下发额度」—— 那是方法猜错，不是上游没有这个端点。

读不到时才显示一行说明，**绝不编一个 0%**。

为什么不编：magpie 用 `used` 给账号排路由顺序，漏报等价于「满额」，会把一个用完的号顶到队首。宁可显示「不知道」。

---

## 文件对照

```
index.mjs              插件入口（只导出 DiaPlugin 一个函数）
src/constants.mjs      地址、客户端版本、工具白名单（21 个）、模型表（7 个）
src/watchtower.mjs     ChaCha20-Poly1305 + AAD 构造 + ECDH
src/device.mjs         Ed25519 设备身份
src/auth.mjs           账号域：SSO / 初登 / 续期
src/client.mjs         请求体整形、工具过滤与桥接、SSE 解密
src/chromium.mjs       CDP 驱动的真浏览器最后一跳
src/models.mjs         模型条目
src/usage.mjs          额度读取（subscription/v2/usage → trialLimit）
src/quota.mjs          额度窗口构造守卫（来自 magpie-plugin-scaffold，MIT）
src/browser-login.mjs  浏览器登录（官方页 → 读邮箱 → 拦回调）
src/idle.mjs           浏览器空闲收工（默认 10 分钟）
src/bridge-stream.mjs  流式桥接改写器（增量化，不再憋整条流）
src/brake.mjs          风控闸（470 静默 10 分钟 / 403 静默 3 分钟 / 封禁静默 60 分钟（落盘，按账号分开））
src/errors.mjs         错误码与 Anthropic 信封
src/log.mjs            一行一 JSON 的 stderr 日志（凭据字段打码）
src/private-capture.mjs 私密事件取样（只记事件名与字段名，不记值）
scripts/               自检、排查、冒烟、清理浏览器（随 npm 包发布）
```

入口 + `src/` 共 17 个源文件（`scripts/check.mjs` 的「17 个源文件」就是这个数）。

---

## 自检

```bash
node --test "tests/**/*.test.mjs"   # 139 个用例（15 个文件）：AAD 布局、原生/纯 JS 一致、SSE 分帧与 CRLF、故障注入、桥接改写、整条链路、额度语义、风控闸、日志脱敏、宿主契约
node scripts/check.mjs              # 发布前静态检查：17 个源文件、7 个模型、0 个开关、3 种登录
```

两条命令都**不联网、不需要账号**，也是 CI 跑的两条（`.github/workflows/ci.yml`，Node 22 与 24）。本地复跑记录在 `docs/VERIFICATION.md`。用例数会随开发变化，**以命令输出为准**（上面是 2026-12-17 的复跑结果）。

运行时：宿主 magpie 用 **Bun** 跑插件（本仓库在 Bun 1.4.4 下 `bun test` 通过），`package.json` 的 `engines` 只约束 Node —— 因为 `check` / `test` / `doctor` 都是 Node 脚本，而 Node 22 那一格由 CI 负责。

---

## 常见故障（按症状查）

| 症状 | 真正的原因 | 怎么办 |
|---|---|---|
| `dia_blocked`（403，Cloudflare「Attention Required」） | 出口 IP 被 Dia 的 Cloudflare 策略挡了。本机实测：某几个香港/台湾节点 403，换新加坡节点即通 | 换个节点。**换完必须把旧浏览器关掉**（`node scripts/cleanup-browsers.mjs`）—— 浏览器的代理隧道在连接那一刻就绑死了出口，不关它，`cf-ray` 还会是旧地区。另：同一个节点上 `curl` 403 而真浏览器 404 是正常现象，别拿 curl 判断节点好坏 |
| `dia_counterabuse`（470） | 402 层过了，但被判成非官方客户端：通常是本机没有 Edge/Chrome（退回了纯 Node 通道），或浏览器没走代理 | 装 Edge/Chrome 或设 `DIA_CHROMIUM_BIN`；确认 Clash 的 7897 在监听（插件会自动探测并把浏览器指过去）。静默期内别再点 |
| `dia_banned`（470 `suspicious_activity`） | 这个账号被上游标了 | 换账号。不是网络问题，等一下不会好；插件对该账号静默 60 分钟（按 refreshToken 记，落盘） |
| 明明改好了，还是不通 | 多半是上一个账号的冷却还没到点 | 跑 `node scripts/doctor.mjs`，它会说还要等多久、该删哪个文件；确定上游不拦了可以 `node scripts/cleanup-browsers.mjs --clear-brake` |
| 登录页打不开 / 403 | 账号域同样在 Cloudflare 后面 | 同上，先解决出口 |
| 登录后立刻又要求登录 | refreshToken 被服务端拒（400） | 重新走 SSO 登录；粘 token 时确认整段都在 |
| 模型能回但工具不生效 | 客户端给的工具名不在上游白名单里（21 个），桥接也没接上 | 看 `docs/ERROR-CODES.md`；桥接是固定行为，不生效请提 issue |
| 额度显示「读不到」 | 响应里没有 `trialLimit`（账号形态不同），或 `subscription/v2/usage` 回错 | 插件不编数字；去 Dia 的 Settings → Usage 看，或先跑 `node scripts/doctor.mjs` |
| 登录窗口没弹出来 | 本机没有 Chrome/Edge，或被安全软件拦了 | 用「手动粘贴回调地址」这条路，或用 `DIA_CHROMIUM_BIN` 指一个浏览器 |

完整错误码（12 条）与静默期规则见 [`ERROR-CODES.md`](ERROR-CODES.md)。

### 自检脚本

```powershell
# 一眼看清哪一层不通（只读，不花额度；需要宿主在跑）
node scripts/doctor.mjs

# 静态检查 + 全部用例（不联网、不需要账号、不需要浏览器）
node scripts/check.mjs
node --test "tests/**/*.test.mjs"

# 通道冒烟：起一个 headless Edge，验证最后一跳（需要本机有 Edge/Chrome + 能出网）
node scripts/smoke-transport.mjs

# 登录机制冒烟：验证「官方页 → 读邮箱 → 拦回调」整条链（不需要账号）
node scripts/smoke-login.mjs

# 差分：把我们的协议常量与两份第三方逆向实现机械对一遍
# 需要先有参考副本，否则每项都是「找不到」并 exit 2
node scripts/diff-vendor.mjs            # 读 $env:DIA_REF_DIR；没设就用仓库旁边的 ./.ref

# 清理自己起过的浏览器（只认记录里的 pid，不按名字扫）
node scripts/cleanup-browsers.mjs --dry
```

`smoke-transport.mjs` 会打印三段：普通页面、流式响应、上游可达性（最后一段是 `ADVISORY`，被墙时不算失败）。报告落在 `smoke-report.json`。

`scripts/` 会随 npm 包一起发布，所以装完也能跑上面这些命令；**`tests/` 不进包**，`node --test` 那条要在仓库里跑。

---

## 环境变量

| 变量 | 作用 |
|---|---|
| `DIA_STATE_DIR` | 状态目录（设备种子、CDP 端点、续期冷却），默认 `~/.config/magpie/dia` |
| `DIA_BROWSER_TIMEOUT_MS` | 浏览器通道单次请求超时，默认 300000 |
| `DIA_BROWSER_IDLE_MS` | 聊完之后浏览器多久自己收工，默认 600000（10 分钟）；设 `0` 表示一直留着 |
| `DIA_CHROMIUM_BIN` | 指定用哪个浏览器（默认按 Chrome → Edge 顺序找） |
| `HTTPS_PROXY` / `HTTP_PROXY` | 浏览器最后一跳走哪个代理（默认探测本机 7897） |
| `DIA_NO_BROWSER_PROXY` | 设了就不给浏览器加代理参数 |
| `DIA_CAPTURE_PRIVATE` | 设 `0` 关掉私密事件取样（默认开：只记事件名与字段名，不记值，最多 60 行） |

---

## 已知边界

- 同一进程里并发起两个 headless 浏览器是没意义的，所以 `maxConcurrency` 给的是 2，通道内部串行复用同一个 tab。
- 工具桥接模式下响应不流式（要先读全才能判断模型是不是在调桥接工具），其余情况正常流式。
- 上游的 `session_metadata` / `safety_check_result` 这类私有事件会被丢弃，不转给客户端。
- 只做 Anthropic 形状。客户端要 `@ai-sdk/openai-compatible` 的请走别的插件。

---

## 验证到哪一步

这张表是**证据索引**：每条都指向一个具体产物（测试、命令输出、宿主数据），追不到产物的一律写「未验证」。

| 项 | 状态 | 证据 |
|---|---|---|
| 宿主加载、7 个模型 | 已验证 | `magpie plugin list` → `dia (Dia, 7 models)`；`docs/VERIFICATION.md` 宿主内加载验收 |
| 浏览器登录（真账号） | 已验证 | 账号卡片已登录；`node scripts/doctor.mjs` 读到 7 个 `dia/*` 模型 + 登录态文件在（2026-12-09） |
| 登录的回调拦截（CDP） | 已验证（模拟页） | `node scripts/smoke-login.mjs` → `PASS`；官方页换成一个写着邮箱的静态页，其余流程一样 |
| 真对话（流式 + thinking） | **成功过一次，改动后未复验** | `docs/VERIFICATION.md` 末段 |
| 工具白名单过滤 + 桥接 | 离线用例通过；**真上游未验** | `tests/toolbridge.test.mjs`、`tests/chaos.test.mjs` |
| 额度（`trialLimit` → 百分比） | 已验证 | 卡片「试用额度 · 已用 1%」（2026-12-09，真账号） |
| 协议形状（AAD / 封包 / ECDH） | 已验证（离线，逐字节比对） | `tests/watchtower.test.mjs`；形状来源是第三方逆向，见 `docs/PROTOCOL.md` |
| 加密原生实现与纯 JS 实现一致 | 已验证 | `tests/watchtower.test.mjs`「原生实现与纯 JS 实现产出同一份密文」 |
| Node 22 能跑测试 | **未在本机验证**（本机 Node 24.22.1） | CI 的 Node 22 / 24 矩阵会跑 |
| 真机抓包比对（body 逐字段与官方客户端一致） | **未做，也没有能力做** | 见 `docs/GAPS-AND-METHODS.md` 第四节 |

协议、宿主契约、错误码的细节分别见 `docs/PROTOCOL.md`、`docs/VERIFICATION.md`、[`ERROR-CODES.md`](ERROR-CODES.md)。

---

## 安装与卸载

```powershell
magpie plugin add <本仓库路径>                # 从本地装（路径指向你 clone 下来的这个目录）
magpie plugin add github:Zey0829/magpie-dia  # 或直接从 GitHub 装
magpie plugin list                           # 确认它出现在列表里
magpie plugin rm magpie-dia                  # 卸
```

装完要重启 magpie 宿主才会加载（`magpie` 的常规行为：插件在宿主启动时读入）。

---

## 参与

- **报错 / 装不上**：先读 [`ERROR-CODES.md`](ERROR-CODES.md)，再跑 `node scripts/doctor.mjs`（只读、不花额度），然后按 issue 模板提。**不要贴 token、cookie、邮箱、完整回调地址。**
- **想改代码**：[`CONTRIBUTING.md`](CONTRIBUTING.md) 写了怎么本地跑、提交前必须全绿什么、哪些改动不会被接受。
- **发现安全问题**：[`SECURITY.md`](SECURITY.md) —— 走 GitHub 的私密 advisory，别开公开 issue 贴凭据。
- **第三方来源、许可与商标**：[`NOTICE.md`](NOTICE.md)。本项目与 Dia / Atlassian / The Browser Company 无任何关联。

---

## 许可

MIT。与 Dia / Atlassian / The Browser Company 无任何关联。
