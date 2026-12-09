## 改了什么

<!-- 一两句话。指向具体文件更好。 -->

## 为什么

<!-- 解决的问题，或者为什么原来的写法不对。附 issue 编号（如果有）。 -->

## 跑过的命令

<!-- 把真实输出贴上来，不要写「测试通过」四个字。 -->

```
node scripts/check.mjs
node --test "tests/**/*.test.mjs"
```

## 检查清单

- [ ] 改了行为 → `tests/` 里有对应用例（没改行为可以不填）
- [ ] `node scripts/check.mjs` 通过、`node --test "tests/**/*.test.mjs"` 全绿
- [ ] 没有提交任何账号信息：token、cookie、邮箱、设备 id、回调地址、日志里的凭据
- [ ] 没有提交本机绝对路径、pid、内部记录链接
- [ ] 没有新增对上游的请求（测试一律走离线假服务端）
- [ ] 如果动了错误码或静默期，`ERROR-CODES.md` 同步改了
- [ ] 如果改了协议常量，说明来源（见 `NOTICE.md`），并跑过 `node scripts/diff-vendor.mjs`

## 备注

<!-- 任何 reviewer 需要知道的风险、取舍、未验证项。 -->
