# NOTICE

本项目的代码以 MIT 许可发布（见 [`LICENSE`](LICENSE)）。它建立在他人的逆向工作之上，
这里把来源、许可与「到底用了什么」写清楚。

## 第三方来源

| 项目 | 许可 | 版权 | 我们用了什么 |
|---|---|---|---|
| [`DaBinBinah/dia-bridge`](https://github.com/DaBinBinah/dia-bridge) | MIT | Copyright (c) 2026 binbin ye | 协议常量与结构：Watchtower label、`anthropic-beta` 列表、客户端自称（`x-client-version`）、工具白名单、模型 id、端点；以及 470 的复现记录 |
| [`huajiqaq/dia2api`](https://github.com/huajiqaq/dia2api) | MIT | Copyright (c) 2026 Dia2API contributors | 请求/响应 AAD 的字节布局、请求体字段清单、工具白名单、**额度端点线索**（`POST /subscription/v2/usage` 及其 `trialLimit` 形状）；其文档里还记录了**该项目用户提供的**真机抓包解密结果 |
| [`MYCF711/magpie-plugin-scaffold`](https://github.com/MYCF711/magpie-plugin-scaffold) | MIT | Copyright (c) 2026 MYCF711（来源声明，版权归属未独立核实） | `src/quota.mjs` **原样复用**（额度窗口构造守卫），文件头保留了来源声明 |

两处说明：

- 表格里的版权行均按各上游仓库与文件头的来源声明抄录；`magpie-plugin-scaffold` 的版权归属**未独立核实**，仅作为来源声明保留。若上游有更准确的署名，按「如果你认为归属有问题」一节补正。
- **本项目从未做过真机抓包**，也没有安装官方 Dia 客户端。凡文档里写「真机」的字段，
  出处都是 `dia2api` 的文档及其用户提供的抓包。详见 [`docs/PROTOCOL.md`](docs/PROTOCOL.md) 开头的来源表。
- 除 `src/quota.mjs` 是原样引入的第三方代码外，其余代码是按上述实现与文档**核对后自行编写**的；
  `node scripts/diff-vendor.mjs` 会把我们的常量与两份实现逐项对账，任何差异都会被打印出来。

## 商标与关联

- Dia、The Browser Company、Atlassian 是各自所有者的商标。
- Anthropic、Claude 是 Anthropic 的商标。
- **本项目与 Dia、The Browser Company、Atlassian、Anthropic 均无任何关联，也未获其授权或背书。**
- 本项目按 Dia 客户端自己的私有协议工作，不是官方 API 的封装。

## 如果你认为归属有问题

请开一个 issue（或按 [`SECURITY.md`](SECURITY.md) 私下报），说明是哪个文件、哪一段、来源是哪一份实现。
确认后会补上出处，或者删掉那段代码。
