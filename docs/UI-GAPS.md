# UI 差距清单（照现役插件的卡片增补）

来源：维护者 2026-12-09 给的 5 张界面截图（含账号行，已打码）。
**截图不随仓库提供**——它们带界面里的账号痕迹，只在本地用于对照，看完即删。
下面按「哪一处界面元素」描述，不依赖图片。
该目录被 `.gitignore` 排除，**不会进公开仓库**，所以下文对截图的引用在 GitHub 上看不到原图。
对照对象：影刀 ShadowBot（`@baijiu666/magpie-shadowbot`）、MonkeyCode（`@magpie-community/opencode-*`）。

## 一、截图里圈出来的到底是什么

| 截图 | 圈的位置 | 它其实是 |
|---|---|---|
| `ref-dia-card.png` | 卡片右上角空白 | **供应商官网链接**。ShadowBot 那儿显示 `www.yingdao.com ↗` |
| `ref-dia-card.png` | 账号区 | 账号行的「首选 / 设为首选」（这是我们没有第二个账号时看不到的宿主行为） |
| `ref-dia-card.png` | 模型区 | 模型芯片：`Claude Haiku 5.5` 等；ShadowBot 的芯片多了 **倍率 `1x`** 与 **上下文 `1.0M`** |
| `ref-shadowbot-card.png` | 模型区分组标题 | `OpenAI` / `DeepSeek` / `智谱` —— 按模型归属厂商自动分组，不是插件写的 |
| `ref-shadowbot-card.png` | 账号行的两条进度条 | **额度窗口**：`AI对话次数 0/300次 · 剩余0%` |
| `ref-checkin-rows.png` | 签到四行 | 每日自动签到开关 + 签到时间 + 立即签到（`auth.checkin` 钩子） |
| `ref-usage-panel.png` | 右侧 Dia 两张卡 | 截图当时的样子：只有一句「暂时无法获取额度」。**现在不是这样了**：真实端点接上后卡片显示「试用额度 · 已用 1%」（见第五节第 3 行） |

## 二、已查清的字段来源（别猜）

| 界面元素 | 从哪来 | 证据 |
|---|---|---|
| 卡片右上角官网链接 | `config` 钩子里 `cfg.provider[id].website`，值取自 `package.json` 的 `magpie.providers.<id>.website` | `magpie-shadowbot/index.mjs:357` 读 package.json、`:368` 写进 provider |
| 模型芯片的上下文 `1.0M` | 模型条目 `limit.context` | `magpie-shadowbot/src/models.mjs:161` |
| 模型芯片的倍率 `1x` | 模型条目 `rate` | ShadowBot 没写 rate（它按次计费），MonkeyCode 有倍率才显示 |
| 模型厂商分组标题 | 宿主按模型 id 推断厂商，**插件不用写** | shadowbot 的 models.mjs 里没有 family/vendor/group 字段 |
| 额度进度条 | `auth.usage` 返回的 `windows[]`（`used` 必填） | 见本仓 `src/quota.mjs` 与 HOOKS 十一节 |
| 签到四行 | `auth.checkin` 钩子存在就会画 | HOOKS 二之二 |

## 三、Dia 这边该怎么补（按可行性排）

1. **官网链接**（确定能做，10 分钟）：`config` 钩子里补 `website`。
   `package.json` 已经有 `magpie.providers.dia.website`，只是没写进 `cfg.provider`。
2. **模型芯片的上下文**（确定能做）：`src/models.mjs` 已经给了 `limit.context`，
   但 `config` 钩子的静态表也要给 `limit`，否则芯片不显示 `200K/1M` 这类标记。
   > 2026-12-09 复核：`configModels()` 早就有 `limit`，宿主也真读到了
   > （`magpie plugin list --json` 里是 `context: 200000`）。**但 `limit` 不够**：
   > 宿主只给 ≥1M 的模型画上下文徽章，200K 要用模型自己的 `tag`，见「已补」。
3. **倍率 `1x`**：Dia 按 Tasks 计费、不是按倍率，**不该编**。宁可不显示，也不要谎标。
4. **额度进度条**：~~上游不下发 Tasks（9 个候选路径全 404）~~ —— **这条已作废**：
   额度走 `POST https://account.diabrowser.engineering/subscription/v2/usage`，回 `trialLimit`，
   试用期给的是百分比，卡片已经显示「试用额度 · 已用 1%」（见第五节）。
   剩下要做的只有「读不到时」的弱提示，**不要**为了让界面好看去编 `used: 0`——那会把号顶到路由队首。
5. **签到**：Dia 没有公开签到机制，**不实现**。声明一个永远 `inactive` 的 checkin 只会多一行空菜单。
6. **多账号 / 首选**：宿主自带，账号一多就会出现，不用改。

## 四、动手时的红线

- 470 / 403 **绝不重试**；`scripts/doctor.mjs --probe` 有 10 分钟冷却；真对话最多发一次。
- 不许为了 UI 编额度数字（`used` 是路由排序输入）。
- 改完必须跑：`node scripts/check.mjs`、`node --test "tests/**/*.test.mjs"`。
- 改了代码要重启 magpie 宿主才会生效（按你自己的启动方式重启，别只重启界面）。

## 五、已补（2026-12-09）

| 第三节的条目 | 做了什么 | 证据到哪一档 |
|---|---|---|
| 1. 官网链接 | `index.mjs` 读 `package.json` 的 `magpie.providers.dia.website`，写进 `cfg.provider.dia.website`；宿主已有值不覆盖 | **已部署**：重启后 `magpie plugin list --json` 的 dia 节点有 `website: "https://www.diabrowser.com/forwork"`，`plugin-providers.json` 同步 |
| 2. 芯片的上下文标记 | 宿主自己的上下文徽章**只画 ≥1M**（`app.js` 的 `contextTag`：`if (!(n >= 1e6)) return null`，注释原话「128K–400K 一律不标，几乎每个模型都有」），所以 200K 只能靠插件给的 `tag`：`src/models.mjs` 两个表都加 `tag: "200K"`（宿主规矩见 `host.js` 的 `tagOf`：一行纯文本、≤16 字、超了静默截断） | **已部署**：重启后 `magpie plugin list --json` 里 7 条都是 `tag: "200K"`、`context: 200000`；`rate: 0` ⇒ 不显示倍率（正是想要的） |
| 3. 额度区红字 | `src/usage.mjs` 报错文案 47 字 → 14 字（`在 Dia 设置 → Usage 里看`），宿主前缀「暂时无法获取额度：」加个逗号才两行，加短句就一行；仍不给数字。**这句只在真读不到时出现**：正常路径是 `POST /subscription/v2/usage` → `trialLimit` → 百分比进度条 | 文案：**静态 + 用例**（假 transport 全 404，断言 `code=dia_quota`、长度 ≤ 20、不含数字、含 `Usage`）；正常路径：**已部署**，真账号读到 `trialLimit`、卡片显示「试用额度 · 已用 1%」。卡片上的实际折行**未在界面上验证**（宿主 UI 需签到密钥，未取） |
| 3. 倍率 `1x` | 不做，`rate` 留 0 | 截图里 ShadowBot 的 `1x` 对应 `rate`，Dia 按 Tasks 计费，编不得 |
| 4. 签到 | 不做 | Dia 没有公开签到机制 |
| 6. 多账号 / 首选 | 宿主自带，登录两个账号后卡片上就会出现 | 宿主 JSON `accounts: 2` |

验收记录（2026-12-09 本轮复跑，**历史数字**）：`node scripts/check.mjs` → `检查通过：16 个源文件、7 个模型、0 个开关、3 种登录`（exit 0）；
`node --test "tests/**/*.test.mjs"` → **125 pass / 0 fail**；重启（`-Target both`）后 `/v1/models` 仍有 7 条 `dia/…`。

> 2026-12-17 注：上述 16 源文件 / 125 用例是 0.1.1 之前的历史数字；当前为 21 个源文件、160 个用例（20 个文件），见 `docs/VERIFICATION.md` 顶部复跑记录。
