/**
 * 模型目录。上游没有公开的「列模型」端点，所以这里是静态表 ——
 * 但字段一个都不能省：漏 capabilities.input.image 会让宿主拿同名模型去
 * models.dev 投票，把「收不了图」判成「能收图」。
 */
import { API_ORIGIN, MODELS } from "./constants.mjs"
import { PROVIDER } from "./constants.mjs"

const SDK = "@ai-sdk/anthropic"

/** 芯片上的上下文标记。宿主自己的 `.badge.ctx` 只给 ≥1M 的模型画（app.js 的 contextTag：
 *  「128K–400K 一律不标，几乎每个模型都有」），所以 200K 要靠插件自己给的 `tag` 标出来。
 *  宿主对 tag 的规矩（host.js 的 tagOf）：纯文本一行、最多 16 字、超了静默截断。 */
export const TAG_CHARS = 16
function contextTag(context) {
  const k = Math.round(context / 1000)
  return [...`${k}K`].slice(0, TAG_CHARS).join("")
}

export function defaultEntry(m) {
  return {
    id: m.id,
    name: m.name,
    api: { id: m.id, url: API_ORIGIN, npm: SDK },
    status: "active",
    tag: contextTag(m.context),
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: m.context, output: m.output },
    capabilities: {
      temperature: true,
      reasoning: !!m.reasoning,
      toolcall: true,
      attachment: true,
      input: { text: true, image: true, audio: false, video: false, pdf: false },
      output: { text: true },
    },
  }
}

/** `provider.models` 返回的字典：id → 条目。 */
export function staticCatalog() {
  const out = {}
  for (const model of MODELS) out[model.id] = defaultEntry(model)
  return out
}

/** `config` 钩子里要的扁平形状（注意这里是 tool_call，带下划线）。 */
export function configModels() {
  const out = {}
  for (const model of MODELS) {
    out[model.id] = {
      name: model.name,
      tag: contextTag(model.context),
      attachment: true,
      reasoning: !!model.reasoning,
      tool_call: true,
      limit: { context: model.context, output: model.output },
      modalities: { input: ["text", "image"], output: ["text"] },
    }
  }
  return out
}

export const PROVIDER_ID = PROVIDER
