# 更新记录

## 未发布 — 2026-12-09（文档与仓库收口）

只动文档与包元数据：`index.mjs`、`src/`、`tests/`、`scripts/` 一行没改。
（本轮期间会话里的其他人还在改代码，用例数从 112 涨到 124；下面所有数字按当时的真实输出写。）

- **CI**：新增 `.github/workflows/ci.yml` —— push 与 PR 时在 Node 22、24 上跑
  `node scripts/check.mjs` 与 `node --test "tests/**/*.test.mjs"`。不引用任何密钥，没有发布步骤。
  仓库还没推 GitHub，所以它**还没真跑过**。
- **`package.json`**：`files` 补上 `scripts`（README 让人跑的 `doctor` / `smoke-*` / `cleanup-browsers`
  得跟着包一起走），`index.mjs`、`src`、`docs`、`README.md`、`ERROR-CODES.md`、`LICENSE`、
  `registry-entry.json` 原本就在。`engines` 保持 `^22.19.0 || >=24.0.0`；本机只有 Node 24.22.1，
  **Node 22 下界未在本机复验**，由 CI 的 22 那一格覆盖。依赖没动。
- **`registry-entry.json`**：summary 中英两版都写清真实能力 —— 7 个 Claude 模型、浏览器登录官方
  Atlassian 页、额度走 `subscription/v2/usage`（试用期是百分比）、非官方。
- **额度写回事实**：全文把「读不到额度 / Dia 不下发 Tasks」改成 —— 额度走
  `POST https://account.diabrowser.engineering/subscription/v2/usage`，回 `trialLimit`，
  试用期给的是百分比（真账号读到「试用额度 · 已用 1%」）。早期那 9 条 GET 路径 404 是方法猜错，
  已逐处标注。涉及 `README.md`、`docs/UI-GAPS.md`、`docs/GAPS-AND-METHODS.md`、
  `docs/FAILURE-MODES.md`、`ERROR-CODES.md`。
- **出处改准**：`docs/PROTOCOL.md` 开头加了来源表 —— 协议结论来自第三方 `huajiqaq/dia2api`
  （静态逆向，其文档里的真机抓包**由该项目用户提供**）与 `DaBinBinah/dia-bridge`；
  **本项目从未做过真机抓包，也没装官方客户端**。凡写「真机」的段落都标明出处，
  标「本机实测」的才是我们自己发请求得到的（例如 `/signin/method` 返回的 SSO 地址）。
  `docs/VERIFICATION.md` 的静态核对栏同步改口。
- **数字对齐真实输出**：`node scripts/check.mjs` → `16 个源文件、7 个模型、0 个开关、3 种登录`；
  `node --test "tests/**/*.test.mjs"` → `124 pass / 0 fail`（2026-12-09 18:17）。文档里
  105 / 112 / 14 源文件 / 100 条用例这类旧数字全部改对，并注明「以命令输出为准」；
  README 的文件清单补上漏掉的 `src/log.mjs`、`src/private-capture.mjs`。
- **错误码补全两条 470**：`dia_banned`（470 `suspicious_activity`＝账号封禁，静默 24 小时）与
  `dia_counterabuse`（传输层，静默 10 分钟）在 `ERROR-CODES.md` 里各自成行，另加一张表把两者
  的判定层、能否靠换通道解决、该怎么办分开写；静默期表里的翻倍规则跟 `src/brake.mjs` 对齐
  （封禁连拒翻倍到 48 小时）。
- **README 补「验证到哪一步」**：一张证据索引表，每条指向测试、宿主数据或明确的「未验证」，
  外部工程师不用猜哪句是吹的。另外修掉两处自相矛盾：故障表让人「打开开关」（本插件 0 个开关），
  以及「工具桥接关着」的说法。
- **README 自检段**：注明 `tests/` 不进 npm 包、`scripts/diff-vendor.mjs` 需要 `DIA_REF_DIR`
  指向参考副本，否则每项都是「找不到」并 exit 2。`package.json` 的五条脚本逐条实跑过
  （`check` / `diff` / `doctor` 都有输出；`test` 同上；`smoke` 会向上游发请求，本轮按约定没跑）。

## 未发布 — 2026-12-09（卡片 UI 对齐 ShadowBot）

照 `docs/UI-GAPS.md` 第三节做，只动呈现，不动协议与计费语义。

- **官网链接**：`config` 钩子给 `cfg.provider.dia.website`，值取自 `package.json` 的
  `magpie.providers.dia.website`（`https://www.diabrowser.com/forwork`），宿主已有的值不覆盖。
  读不到就当没有，不让一个链接拖垮插件。参照 `magpie-shadowbot/index.mjs:368`。
- **模型芯片的上下文标记**：宿主自己的上下文徽章只画 ≥1M 的模型
  （`internal/gui/assets/app.js` 的 `contextTag`：`if (!(n >= 1e6)) return null`，
  注释原话「128K–400K 一律不标，几乎每个模型都有」），所以 200K 得靠插件自己的灰标签：
  `src/models.mjs` 的 `configModels()` 与 `defaultEntry()` 都加 `tag: "200K"`
  （宿主规矩在 `host.js` 的 `tagOf`：一行纯文本、最多 16 字、超了静默截断）。
  `limit.context / limit.output` 本来就有，这次补的是用例与发布检查，以后删了会先红。
  UI-GAPS 第二节那句「现在只有 provider.models 那边有」是过期结论。
- **额度区从两行红字收成一行**：上游 9 个候选路径全 404 时，报错文案由
  「Dia 不下发 Tasks 用量，只能在 Dia 自己的 Settings → Usage 里看。」缩到
  「在 Dia 设置 → Usage 里看」。宿主会在前面加「暂时无法获取额度：」，短句才不会被折成两行。
  仍然**不给任何数字**、不写 `used`、不编 `limit` —— `used` 是路由排序输入，编了等于谎报。
  新增离线用例走真实兜底分支（假 transport 全 404），断言 code、长度与「不含数字」。
- 不做：倍率 `1x`（Dia 按 Tasks 计费，编就是谎报）；签到（Dia 没有签到机制）。

## 0.1.0 — 2026-12-09

首个版本。

- Dia 私有协议直连：`/key-exchange` 换会话密钥（P-256 ECDH → SHA256），
  请求体 `nonce‖ChaCha20-Poly1305`，响应逐事件解密。
- 登录三种：**浏览器登录**（点一下直接弹 Atlassian 官方注册/登录页，注册登录都在官方页；
  插件从登录请求里读邮箱、再走 Dia 的 SSO，回调在发出前被 CDP 拦下，登完自动继续）、
  手动粘回调地址（备用）、直接粘 refreshToken。
- 设备身份：Ed25519 签名的 `X-Dia-Device-Id`，种子落盘复用。
- 真浏览器通道：CDP 驱动 headless Edge/Chrome 发出最后一跳，过 Cloudflare 与 470。
- 工具：按上游白名单过滤，名单外的走系统提示桥接再翻回 tool_use。
- 额度：读得到就报占比 / 余额，读不到就说读不到，不编 0%。（0.1.0 时只试过 9 条 GET 猜测路径，
  真实端点是 `POST /subscription/v2/usage`，见上面一节）
- 去掉全部插件开关：真浏览器通道 / 工具过滤 / 工具桥接改为固定行为（开了才正常的事不该给人关）。
- 边界：模型白名单（不认识回 404）、空 messages 回 400、max_tokens 夹到模型上限；
  风控闸；流式桥接；传输层并发（不再全局串行）与页面槽位回收。
- 审计修复（三份子代理报告逐条落地）：SSE 分帧改 CRLF 安全；登录的邮箱过滤 TDZ bug；
  429 映射到 `dia_rate_limited`；错误文案不再提已删的开关；`DIA_BROWSER_TIMEOUT_MS`；
  `magpie.providers`；文档三处越档改写。
- 宿主内加载验收通过：`magpie plugin add` → 重启 → `dia (Dia, 7 models)`。
- 用例：0.1.0 时 105 条（当前 124 条）：AAD 字节布局、原生与纯 JS 加密一致、SSE 分帧与 seq（含 CRLF）、故障注入（断流/丢帧/乱序/1MB/标签截断）、流式桥接改写的「任意切点结果不变」、整条链路（假 Dia 服务端验包+回密文）、额度语义、设备身份、错误分类、风控闸、日志脱敏、宿主契约。
