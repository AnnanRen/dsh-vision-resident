// dsh-vision-resident —— 工具注册
// describe_image / subagent_vision：读磁盘图片 → 常驻视觉子代理（对话上下文）→ 文字结果；
// 也可省略 image_path 做纯文字追问——视觉子代理基于自己看过的图直接回答（像继续一段对话）。

import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { seeImage } from './vision.js'

const MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
}

function buildDefinition(ctx, name, description) {
  return {
    name,
    description,
    parameters: {
      type: 'object',
      properties: {
        image_path: {
          type: 'string',
          description:
            'Optional absolute path to the image file (PNG, JPEG, WebP, or GIF). ' +
            'Omit it for a pure-text follow-up: the resident vision agent answers using ' +
            'its own conversation context (images it has seen before) — like continuing a dialogue.',
        },
        prompt: {
          type: 'string',
          description:
            'Instruction/question for the vision model. Defaults to a detailed description. ' +
            'Use this for visual acceptance: ask it to verify layout, alignment, overlap, or ' +
            'specific UI details against a requirement, or to read text verbatim. ' +
            'When image_path is omitted, this is the follow-up question based on its memory.',
        },
        memory: {
          type: 'string',
          enum: ['auto', 'off'],
          description:
            "auto (default): the resident vision agent carries its conversation context (it remembers images it has seen before); off: stateless single call.",
        },
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args, exec) {
      let refs = []
      if (args.image_path) {
        const ext = path.extname(args.image_path).toLowerCase()
        const mime = MIME_BY_EXT[ext]
        if (!mime) {
          throw new Error(
            `Unsupported image extension: ${ext || '(none)'}. Supported: .png, .jpg, .jpeg, .webp, .gif`,
          )
        }
        const data = await readFile(args.image_path, { signal: exec.signal })
        const ref = await ctx.attachments.saveImage({
          data,
          mediaType: mime,
          name: path.basename(args.image_path),
        })
        refs = [ref]
      }
      const answer = await seeImage(ctx, {
        refs,
        prompt:
          args.prompt ||
          (refs.length ? undefined : '基于你之前看过的图片，回答用户的问题。'),
        signal: exec.signal,
        source: 'tool',
        useContext: args.memory !== 'off',
        sessionKey: (exec && exec.agent && exec.agent.id) || 'default',
      })
      return answer
    },
  }
}

export function registerTools(ctx) {
  ctx.tools.register(
    buildDefinition(
      ctx,
      'describe_image',
      'Read an image file from disk and use the resident vision model to understand it. ' +
        'Use this when you need to see an image: screenshots, UI/visual acceptance, OCR, ' +
        'diagrams, or answering questions about image content. The resident vision agent ' +
        'keeps its own conversation context, so follow-ups can reference earlier images. ' +
        'Omit image_path to ask it a pure-text follow-up question based on what it has seen. ' +
        'This runs in-process with no subagent overhead. Do NOT use it for images already ' +
        'described in the conversation — answer from the existing description instead.',
    ),
  )
  ctx.tools.register(
    buildDefinition(
      ctx,
      'subagent_vision',
      'Examine an image file with the resident vision model and return what it shows, ' +
        'or (without image_path) answer a follow-up question using its persistent conversation ' +
        'context. This replaces the old one-shot subagent-based vision tool: the call runs ' +
        'directly against the configured vision model in-process (no subagent spawn, no extra ' +
        'context tokens). The resident vision agent keeps a persistent, restart-surviving ' +
        'conversation. Use for image understanding, visual acceptance of screenshots, and OCR.',
    ),
  )
}
