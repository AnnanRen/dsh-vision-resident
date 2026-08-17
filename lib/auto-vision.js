// dsh-vision-resident —— 粘贴图片自动转译
//
// hook `llm/stream`：当请求里带 image 块而目标模型不支持图片时，
// 先把图片交给常驻视觉模型转成文字描述，再注入请求；描述不进会话、不显示。
// 目标模型本身支持图片（如 glm-4.6v）则原样透传。
//
// force-convert 名单：opencode-go 的 deepseek-v4-flash/pro 在 settings 里声明了
// image 输入（为了让 Web 输入框接受粘贴），但它们真实端点是纯文本的，
// 必须永远强制转译，绝不把原图直送上游。可用 AUTO_VISION_FORCE_MODELS 追加。
//
// 检测范围覆盖顶层 image 块与 tool-result 内嵌 image 块：read_image 等工具会把
// 图片放进 tool-result.content 里，只扫顶层会漏检，原图直送纯文本上游报 400
// （unknown variant `image_url`, expected `text`）。

import { seeImage } from './vision.js'
import { cachedDescription, cacheDescription } from './session.js'

const DEFAULT_FORCE_MODELS = ['deepseek-v4-flash', 'deepseek-v4-pro']

const TRANSCRIBE_PROMPT =
  'Transcribe this image faithfully for a text-only model. Report all visible content: ' +
  'text verbatim where legible, layout, objects, UI elements, colors, and any detail that ' +
  'could matter for the user\'s question. Be thorough and precise.'

// 重入守卫：转译的视觉调用会再次进入 llm/stream，靠此标记直接放行到适配器
let converting = false

// 找出一条消息里所有图片块：顶层 image 块，以及 tool-result 内嵌的 image 块
// （read_image 等工具把图片放在 tool-result.content 里，只查顶层会漏）
function iterImageBlocks(message) {
  const found = []
  for (const block of message.content) {
    if (block.type === 'image') found.push(block)
    else if (block.type === 'tool-result' && Array.isArray(block.content)) {
      found.push(...block.content.filter((b) => b.type === 'image'))
    }
  }
  return found
}

// 转译一张图：命中缓存直接复用，未命中交给常驻视觉模型描述
async function transcribeImage(ctx, attachment, signal, sessionId) {
  const attachmentId = attachment.attachmentId
  let description = cachedDescription(attachmentId)
  if (description === undefined) {
    description = await seeImage(ctx, {
      refs: [attachment],
      prompt: TRANSCRIBE_PROMPT,
      signal,
      source: 'auto',
      useContext: false, // 转译独立描述，不携带对话上下文
      sessionKey: sessionId || 'default',
    })
    cacheDescription(attachmentId, description)
  }
  return description
}

export function installAutoVision(ctx) {
  ctx.on('llm/stream', (options, next) => {
    if (converting) return next()

    const hasImage = options.messages.some(
      (message) => iterImageBlocks(message).length > 0,
    )
    if (!hasImage) return next()

    // 把异步工作推迟到生成器里，监听器同步返回 AsyncIterable（agent loop 会 for await）
    return (async function* () {
      const { provider, model } = options
      const envForce = (process.env.AUTO_VISION_FORCE_MODELS || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
      const forceModels = [...new Set([...envForce, ...DEFAULT_FORCE_MODELS])]
      const forceConvert =
        forceModels.includes(model) || forceModels.includes(`${provider}/${model}`)

      let supportsImage = false
      if (!forceConvert && provider && model) {
        try {
          const info = await ctx.llm.resolveModelInfo(provider, model, options.signal)
          supportsImage = !!info && !!info.inputModalities && info.inputModalities.includes('image')
        } catch {
          supportsImage = false
        }
      }

      // 模型本身能看图 —— 原样透传
      if (supportsImage) {
        for await (const chunk of next()) yield chunk
        return
      }

      const messages = []
      const lastMessage = options.messages[options.messages.length - 1]
      const currentPromptHasImage =
        !!lastMessage && iterImageBlocks(lastMessage).length > 0

      converting = true
      try {
        for (const message of options.messages) {
          let changed = false
          const content = []
          for (const block of message.content) {
            if (block.type === 'image') {
              changed = true
              const description = await transcribeImage(
                ctx,
                block.attachment,
                options.signal,
                options.sessionId,
              )
              content.push({
                type: 'text',
                text:
                  `[The user attached an image. Its content has been transcribed below. ` +
                  `Answer the user's question based on this transcription — do not search for or read image files:]\n` +
                  description,
              })
            } else if (
              block.type === 'tool-result' &&
              Array.isArray(block.content) &&
              block.content.some((b) => b.type === 'image')
            ) {
              // read_image 等工具把图片嵌在 tool-result.content 里，整块重建，
              // 把内嵌 image 换成转译文字，避免原图直送纯文本上游
              changed = true
              const inner = []
              for (const b of block.content) {
                if (b.type === 'image') {
                  const description = await transcribeImage(
                    ctx,
                    b.attachment,
                    options.signal,
                    options.sessionId,
                  )
                  inner.push({
                    type: 'text',
                    text:
                      `[The tool result contained an image. Its content has been transcribed below — ` +
                      `do not search for or read image files:]\n` +
                      description,
                  })
                } else {
                  inner.push(b)
                }
              }
              content.push({ ...block, content: inner })
            } else {
              content.push(block)
            }
          }
          messages.push(changed ? { ...message, content } : message)
        }

        // 重新进入流水线（converting 守卫让这次重入直达适配器）。
        // 当前提示词带图时同时剥掉 tools：转译已经在消息里，
        // 弱模型带着工具会反射性地去磁盘找图片文件（它并不在那里）。
        for await (const chunk of ctx.llm.stream({
          ...options,
          messages,
          tools: currentPromptHasImage ? undefined : options.tools,
        })) {
          yield chunk
        }
      } finally {
        converting = false
      }
    })()
  })
}
