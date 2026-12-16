// 发布前静态检查：不联网、不碰凭据，只断言这个包「装进 magpie 不会踩坑」。
import assert from "node:assert/strict"
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const read = (p) => fs.readFileSync(path.join(root, p), "utf8")
const problems = []
const note = (msg) => problems.push(msg)

const pkg = JSON.parse(read("package.json"))

// ── 包元数据 ────────────────────────────────────────────────────────────
if (pkg.name !== "magpie-dia") note(`包名不对：${pkg.name}`)
if (!/^\d+\.\d+\.\d+$/.test(pkg.version)) note(`版本号不是语义化：${pkg.version}`)
if (pkg.type !== "module") note('type 必须是 "module"')
if (pkg.main !== "./index.mjs") note("main 必须指向 ./index.mjs")
if (!pkg.license) note("缺 license")
for (const file of ["index.mjs", "README.md", "ERROR-CODES.md", "LICENSE", "assets/icon.svg"]) {
  if (!pkg.files.includes(file)) note(`files 里缺 ${file}`)
}

// ── 图标：两处都要有，且是 https 或 data:image ─────────────────────────
const icon = pkg.magpie?.icon || ""
if (!/^(https:\/\/|data:image\/)/.test(icon)) note("package.json 的 magpie.icon 不合规")
const iconBytes = icon.startsWith("data:image/") ? Buffer.from(icon.split(",")[1], "base64").length : 0
if (iconBytes > 1_572_864) note(`图标超过 1MB：${iconBytes}`)

// ── 入口：只允许导出插件工厂（导出 helper 会被宿主当插件调用） ─────────
const entry = await import(pathToFileURL(path.join(root, "index.mjs")).href)
const exported = Object.entries(entry).filter(([, value]) => typeof value === "function")
assert.ok(exported.length >= 1, "入口至少要导出一个插件工厂")
const factory = exported.find(([name]) => /Plugin$/.test(name))
if (!factory) note("找不到形如 XxxPlugin 的工厂导出")

// ── 钩子形状 ───────────────────────────────────────────────────────────
const hooks = await factory[1]({})
for (const key of ["config", "auth", "provider"]) if (!hooks[key]) note(`缺钩子 ${key}`)
const cfg = {}
hooks.config(cfg)
const provider = cfg.provider?.dia
if (!provider) note("config 没有注册 provider dia")
else {
  if (provider.npm !== "@ai-sdk/anthropic") note(`npm 应为 @ai-sdk/anthropic，实际 ${provider.npm}`)
  if (!/^https:\/\//.test(String(provider.website || ""))) {
    note("config 钩子没给 provider.website —— 卡片右上角不会出现官网链接")
  }
  const ids = Object.keys(provider.models || {})
  if (ids.length === 0) note("未登录时模型表为空 —— 界面会显示 0 models")
  for (const [id, model] of Object.entries(provider.models || {})) {
    if (model.tool_call !== true) note(`${id}: config 钩子里缺 tool_call`)
    if (!Array.isArray(model.modalities?.input)) note(`${id}: 缺 modalities.input`)
    if (!(model.limit?.context > 0)) note(`${id}: config 钩子里缺 limit.context —— 芯片上不会有上下文标记`)
    if (typeof model.tag !== "string" || model.tag === "") {
      note(`${id}: 缺 tag —— 宿主只给 ≥1M 的模型画上下文徽章，200K 要靠插件自己的灰标签`)
    } else if ([...model.tag].length > 16) {
      note(`${id}: tag 超过 16 字，宿主会静默截断：${model.tag}`)
    }
  }
}
for (const method of hooks.auth.methods || []) {
  // prompts 为空是合法的**只有**在「整个流程不向宿主提问」时（比如登录全在弹出窗口里完成）。
  // 否则 authorize 会永远拿到 undefined，用户根本没地方填。
  const asksInWindow = /浏览器|browser/i.test(String(method.label || ""))
  if (!Array.isArray(method.prompts)) note(`${method.label}: prompts 必须是数组`)
  else if (method.prompts.length === 0 && !asksInWindow) {
    note(`${method.label}: prompts 为空 ⇒ 手填入口不可达，host 会传 undefined`)
  }
}
for (const option of hooks.auth.options || []) {
  if (!/^[a-z0-9_-]{1,40}$/.test(option.key)) note(`选项 key 非法：${option.key}`)
  if (!option.label || option.label.length > 60) note(`选项 ${option.key} 的 label 不合规`)
  if (option.placement !== undefined && option.placement !== "top") note(`选项 ${option.key} 的 placement 只能是 "top"`)
  if (option.default !== undefined && typeof option.default !== "boolean") note(`选项 ${option.key} 的 default 只能是布尔`)
}

// 模型条目的模态必须是显式布尔，否则宿主会拿同名模型去 models.dev 投票
const catalog = await hooks.provider.models({}, {})
for (const [id, model] of Object.entries(catalog)) {
  for (const modality of ["text", "image", "audio", "video", "pdf"]) {
    if (typeof model.capabilities?.input?.[modality] !== "boolean") {
      note(`${id}: capabilities.input.${modality} 必须是布尔`)
    }
  }
}

// ── 安全与边界（写错不会报错、但会悄悄坏掉的那几条）────────────────────
if (hooks.auth.options !== undefined) {
  note("auth.options 不该存在：真浏览器通道 / 工具过滤 / 工具桥接是行为，不是用户偏好")
}
const entryText = read("index.mjs")
if (hooks.auth.keepAlive !== false) note("auth.keepAlive 应为 false：别让宿主后台自动续期拉起浏览器")
const risk = pkg.magpie?.providers?.dia?.risk
if (typeof risk !== "string" || risk.trim().length === 0) note("providers.dia.risk 缺失：封号风险徽章与首次登录提示需要它")
else if (risk.length > 300 || /[\u0000-\u001f\u007f]/.test(risk)) note("providers.dia.risk 必须是 ≤300 字符的单行纯文本")
for (const marker of ["createRejectionBrake", "browserLogin", "createBridgeRewriter", "chatBrakes"]) {
  if (!entryText.includes(marker)) note(`index.mjs 没用上 ${marker}`)
}
const brake = read("src/brake.mjs")
if (!/counterabuse/.test(brake) || !/blocked/.test(brake)) note("src/brake.mjs 缺冷却分类")

// ── 源码卫生 ───────────────────────────────────────────────────────────
const sources = ["index.mjs", ...fs.readdirSync(path.join(root, "src")).map((f) => path.join("src", f))]
const banned = [
  [/console\.log\(/g, "调试输出留在源码里（会写进宿主 stderr）"],
  [/console\.warn\(/g, "裸 console.warn 绕过 log 脱敏"],
  [/TODO|FIXME/g, "未完成的 TODO"],
  [/sk-[A-Za-z0-9]{16,}/g, "疑似硬编码 API key"],
  [/eyJ[A-Za-z0-9_-]{20,}/g, "疑似硬编码 JWT"],
  [/Bearer\s+[A-Za-z0-9._-]{24,}/g, "疑似硬编码 token"],
]
for (const file of sources) {
  const text = read(file)
  for (const [pattern, why] of banned) {
    if (pattern.test(text)) note(`${file}: ${why}`)
    pattern.lastIndex = 0
  }
}

// 加密实现必须两份都在：magpie 用 bun 跑插件，原生 AEAD 不一定有
const watchtower = read("src/watchtower.mjs")
for (const marker of ["pureSeal", "pureOpen", "chacha20-poly1305"]) {
  if (!watchtower.includes(marker)) note(`src/watchtower.mjs 缺 ${marker}`)
}

// 文档存在且不空
for (const doc of ["README.md", "ERROR-CODES.md"]) {
  if (read(doc).trim().length < 200) note(`${doc} 太短`)
}

if (problems.length > 0) {
  console.error("检查未通过：")
  for (const problem of problems) console.error(" - " + problem)
  process.exit(1)
}
console.log(`检查通过：${sources.length} 个源文件、${Object.keys(catalog).length} 个模型、${(hooks.auth.options || []).length} 个开关、${(hooks.auth.methods || []).length} 种登录。`)
