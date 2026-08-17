// dsh-vision-resident —— 常驻视觉桥
//
// 核心思路：一个真正的常驻视觉子代理 —— 它有一条持续的对话上下文
// （记得自己看过的图与识别结果），每次识别是它对话中的一轮；对话历史
// 跨重启持久化（见 session.js）。
//
// 视觉模型（08-17 用户指定：只用 opencode 供应商，主 mimo-v2.5 + 回退 minimax-m3）：
//   VISION_PROVIDER         视觉模型 provider，默认 opencode-go
//   VISION_MODEL            视觉模型 id，默认 mimo-v2.5
//   VISION_FALLBACK_MODELS  逗号分隔的 'provider/model' 回退链，默认 opencode-go/minimax-m3

import {
  visionState,
  beginVision,
  endVision,
  contextMessages,
  cachedDescription,
  cacheDescription,
} from './session.js'

const DEFAULT_PROMPT =
  'Describe this image in detail, including all visible text, objects, people, and layout.'

const VISION_PROVIDER = process.env.VISION_PROVIDER || 'opencode-go'
const VISION_MODEL = process.env.VISION_MODEL || 'mimo-v2.5'

const VISION_FALLBACK = (process.env.VISION_FALLBACK_MODELS || 'opencode-go/minimax-m3')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)

function parseTarget(spec) {
  const idx = spec.indexOf('/')
  if (idx <= 0 || idx >= spec.length - 1) return null
  return { provider: spec.slice(0, idx), model: spec.slice(idx + 1) }
}

export function visionTargets() {
  const chain = [{ provider: VISION_PROVIDER, model: VISION_MODEL }]
  for (const spec of VISION_FALLBACK) {
    const parsed = parseTarget(spec)
    if (
      parsed &&
      !chain.some((t) => t.provider === parsed.provider && t.model === parsed.model)
    ) {
      chain.push(parsed)
    }
  }
  return chain
}

export function activeVisionModel() {
  return { provider: VISION_PROVIDER, model: VISION_MODEL }
}

async function streamText(ctx, target, messages, signal) {
  let text = ''
  let reasoning = ''
  const stream = ctx.llm.stream({
    provider: target.provider,
    model: target.model,
    messages,
    signal,
  })
  for await (const chunk of stream) {
    if (chunk.type === 'text-delta') text += chunk.text
    else if (chunk.type === 'reasoning-delta') reasoning += chunk.text
  }
  return { text: text.trim(), reasoning: reasoning.trim() }
}

/**
 * 常驻视觉识别：视觉子代理对话中的一轮。
 * @param ctx       宿主 Context
 * @param opts.refs  durable ImageAttachmentRef 数组（宿主附件服务持有其字节）
 * @param opts.prompt 给视觉模型的指令，默认详细描述
 * @param opts.signal  取消信号
 * @param opts.source  调用来源：'auto'（粘贴自动转译）| 'tool'（工具调用）| 其他
 * @param opts.sessionKey DSH 会话 id（按对话隔离历史）；缺省归入 'default'
 * @param opts.useContext 是否携带视觉子代理的对话上下文（默认 true；
 *                        auto 转译传 false，保持独立描述）
 * @returns 视觉模型返回的文本
 */
export async function seeImage(ctx, { refs, prompt, signal, source, useContext = true, sessionKey }) {
  const userPrompt = prompt || DEFAULT_PROMPT
  const messages = []
  if (useContext) messages.push(...contextMessages(sessionKey))
  messages.push({
    role: 'user',
    content: [
      { type: 'text', text: userPrompt },
      ...(refs || []).map((attachment) => ({ type: 'image', attachment })),
    ],
  })

  const targets = visionTargets()
  const errors = []
  const startedAt = beginVision(sessionKey, `${targets[0].provider}/${targets[0].model}`)
  let recorded = false
  const attachment = refs[0] || null
  try {
    for (const target of targets) {
      if (signal && signal.aborted) throw new Error('vision call aborted')
      try {
        const { text, reasoning } = await streamText(ctx, target, messages, signal)
        endVision({
          sessionKey,
          startedAt,
          source,
          model: `${target.provider}/${target.model}`,
          prompt: userPrompt,
          reasoning,
          output: text,
          ok: true,
          attachment,
        })
        recorded = true
        return text
      } catch (err) {
        errors.push(`${target.provider}/${target.model}: ${(err && err.message) || err}`)
      }
    }
    const error = new Error(
      `All vision models failed [${targets
        .map((t) => `${t.provider}/${t.model}`)
        .join(', ')}]. ${errors.slice(-2).join(' | ')}`,
    )
    endVision({
      sessionKey,
      startedAt,
      source,
      model: visionState.model,
      prompt: userPrompt,
      reasoning: null,
      output: null,
      ok: false,
      error: error.message,
      attachment,
    })
    recorded = true
    throw error
  } catch (err) {
    // 非模型失败（如取消）也要收尾，避免状态卡在 working；已记录过的不重复记
    if (!recorded) {
      endVision({
        startedAt,
        source,
        model: visionState.model,
        prompt: userPrompt,
        reasoning: null,
        output: null,
        ok: false,
        error: (err && err.message) || String(err),
        attachment,
      })
    }
    throw err
  }
}
