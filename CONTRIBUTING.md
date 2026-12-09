# 贡献指南

先读这三段，再动手：

1. 这是**非官方**插件，走 Dia 客户端自己的私有协议。上游随时可能改版或加风控，代码里很多常量是逆向出来的。
2. 上游有**反滥用**。任何「多发一次试试」「失败了重试」的改动都不会被接受。
3. **不要**把任何账号信息写进仓库：token、cookie、邮箱、设备 id、回调地址、带凭据的日志、没打码的截图。

## 本地跑

需要 Node 22 或 24（`node --version`）。宿主 magpie 自己用 Bun 跑插件，但开发与测试都走 Node。

```bash
# 1) 静态自检：不联网、不碰凭据
node scripts/check.mjs

# 2) 全部用例：不联网、不需要账号、不需要浏览器
node --test "tests/**/*.test.mjs"

# 3) 环境体检：只读，不花额度（宿主在跑才有意义）
node scripts/doctor.mjs
```

三条都通过再提 PR。`check.mjs` 会断言包的形状、钩子形状、模型条目、源码卫生（没有 `console.log`、
没有 TODO、没有硬编码 token），所以它挂了通常说明改动碰到了不该碰的地方。

### 需要网络的脚本（可选）

```bash
node scripts/smoke-transport.mjs   # 起 headless Edge 验证最后一跳；会打上游，别在风控期反复跑
node scripts/smoke-login.mjs       # 登录机制冒烟，用模拟页，不需要账号
node scripts/diff-vendor.mjs       # 协议常量与第三方实现对账，需要先有参考副本
```

`diff-vendor.mjs` 读 `DIA_REF_DIR`，默认是仓库旁边的 `./.ref`。参考副本不在本仓库里
（原因见 `NOTICE.md`），没有它时每一项都会显示「找不到」并以 exit 2 结束 —— 这是正常的，不是 bug。

## 提交前必须全绿

```bash
node scripts/check.mjs && node --test "tests/**/*.test.mjs"
```

CI 在 push 与 PR 上跑同样两条（Node 22 与 24），见 `.github/workflows/ci.yml`。

## 改行为就要带用例

- 用例放 `tests/*.test.mjs`，用 `node:test` + `node:assert/strict`，不要引入测试框架依赖。
- 协议、加解密、SSE 分帧、额度语义、风控闸、错误分类，这几块**必须**有覆盖。
- 修 bug 的 PR 请先写一条能复现 bug 的用例（会先红），再修到绿。
- 允许改已有用例的**预期**，但要在 PR 里说清「原来的预期错在哪」—— 这类改动比加用例更需要解释。

## 不许做的事

| 不许 | 为什么 |
|---|---|
| 加「失败自动重试」「换通道再发一遍」 | 上游按行为判人。同一单重发就是往封号上撞，这是本项目最硬的一条规则 |
| 为了让界面好看而编额度数字 | `used` 是 magpie 智能路由的排序输入，编一个 0 等于谎报「满额」，会把用完的号顶到队首 |
| 把真浏览器通道 / 工具过滤 / 工具桥接做成开关 | 这三件事是「不这么做就坏」，做成选项只会让人关掉再怪插件 |
| 在测试里打真上游 | 测试一律走离线假服务端；真请求要人工、一次、并且知道自己在花额度 |
| 提交账号信息 | 见下 |
| 把 `node_modules`、日志、状态文件提交上来 | `.gitignore` 已覆盖，别用 `git add -f` 绕过 |

## 账号与凭据

- 设备种子（`device.json`）、token、`cdp-endpoint.json`、`private-events.jsonl` 都在状态目录
  （默认 `~/.config/magpie/dia`），**不在仓库里**，也不该被复制进来。
- 贴日志时删掉：`authorization` / `Bearer …`、`cookie`、`x-dia-device-id`、邮箱、
  `auth.diabrowser.com/sso?code=…&state=…` 整条地址、refreshToken。
- 截图请先把账号名、邮箱、头像打码。`docs/ui-refs/` 里现有的截图都打过码。

## 代码风格

- ESM，无运行时依赖（`package.json` 没有 `dependencies`，请保持）。
- 同一份代码要能在 **Bun（宿主真实运行时）** 和 **Node 22/24** 下跑。原生 AEAD 不一定有，
  所以 `src/watchtower.mjs` 同时保留原生与纯 JS 两份实现，改动时两边都要过用例。
- 中文注释是常态；注释写「为什么」，不写「这行在做什么」。
- 错误必须带稳定 `code`（`dia_*`）+ 一句人话；新增错误码要同步 `ERROR-CODES.md`。

## PR 流程

1. 开 issue 说清问题（bug 用模板，功能请求先说场景）。
2. 分支 → 改动 → 跑全绿 → 提 PR，用 PR 模板填「跑过的命令」和真实输出。
3. 一次 PR 只做一件事。顺手重构请单独提。
4. 改了协议常量或端点，附上出处（第三方实现的名字与文件），并在 PR 里跑一次 `diff-vendor.mjs`。

## 文档

文档里的每个「已验证」都要能指向证据（测试、命令输出、宿主数据）；没验证的写「未验证」。
写不了证据的句子不如删掉。`docs/VERIFICATION.md` 是这类记录的集中地。
