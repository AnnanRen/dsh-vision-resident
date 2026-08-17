// dsh-vision-resident —— 插件入口
// 1. describe_image / subagent_vision 工具（常驻视觉子代理）
// 2. llm/stream 钩子：粘贴图片自动转译给纯文本主模型
// 3. HTTP 路由：
//    - /plugins/dsh-vision-resident/state   状态 + 对话消息（小胶囊/详情页）
//    - /plugins/dsh-vision-resident/image   按 attachmentId 返回原图（折叠条目缩略图）

import { registerTools } from './tools.js'
import { installAutoVision } from './auto-vision.js'
import {
  visionState,
  sessionMessages,
  sessionCallCount,
  totalCallCount,
  sessionStatus,
  sessionModel,
  sessionLast,
  findAttachment,
  loadSession,
  loadDescriptionCache,
  removeSession,
  sessionKeys,
} from './session.js'
import { activeVisionModel } from './vision.js'

const name = 'dsh-vision-resident'
const inject = ['llm', 'attachments', 'tools']

const WEB_SERVER_KEYS = ['webServer', 'httpServer']
const STATE_PATH = '/plugins/dsh-vision-resident/state'
const IMAGE_PATH = '/plugins/dsh-vision-resident/image'

function resolveTitle(snapshot) {
  if (!snapshot) return null
  return snapshot.title || null
}

function registerWebSurface(ctx) {
  let webRegistered = false
  const register = () => {
    if (webRegistered) return
    const webServer = ctx.get(WEB_SERVER_KEYS[0]) ?? ctx.get(WEB_SERVER_KEYS[1])
    if (webServer === undefined) return
    webRegistered = true

    ctx.effect(
      () =>
        webServer.register({
          kind: 'exact',
          path: STATE_PATH,
          handler: async (req, res) => {
            let mainTitle = null
            let sessionId
            try {
              const url = new URL(req.url ?? '/', 'http://x')
              sessionId = url.searchParams.get('session') || undefined
              if (sessionId) {
                const sessionQuery = ctx.get('sessionQuery')
                if (sessionQuery) {
                  const snap = await sessionQuery.readTitle(sessionId)
                  mainTitle = resolveTitle(snap)
                }
              }
            } catch {
              // 标题拿不到就返回 null，客户端显示通用文案
            }
            res.writeHead(200, {
              'content-type': 'application/json; charset=utf-8',
              'cache-control': 'no-store',
            })
            res.end(
              JSON.stringify({
                bootedAt: visionState.bootedAt,
                status: sessionStatus(sessionId),
                model: sessionModel(sessionId),
                configured: activeVisionModel(),
                callCount: sessionCallCount(sessionId),
                totalCallCount: totalCallCount(),
                ...sessionLast(sessionId),
                mainTitle,
                messages: sessionMessages(sessionId, 80),
              }),
            )
          },
        }),
      'dsh-vision-resident: state route',
    )

    ctx.effect(
      () =>
        webServer.register({
          kind: 'exact',
          path: IMAGE_PATH,
          handler: async (req, res) => {
            let attachmentId
            try {
              attachmentId = new URL(req.url ?? '/', 'http://x').searchParams.get('id')
            } catch {
              attachmentId = null
            }
            const ref = findAttachment(attachmentId)
            if (!ref) {
              res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
              res.end('not found')
              return
            }
            try {
              const stored = await ctx.attachments.readImage(ref)
              res.writeHead(200, {
                'content-type': ref.mediaType || 'image/png',
                'cache-control': 'public, max-age=86400',
              })
              res.end(Buffer.from(stored.data))
            } catch {
              res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
              res.end('read failed')
            }
          },
        }),
      'dsh-vision-resident: image route',
    )

    ctx.logger?.info?.('dsh-vision-resident: routes mounted')
  }
  register()
  ctx.on('internal/service', (serviceName) => {
    if (WEB_SERVER_KEYS.includes(serviceName)) register()
  })
}

// 主会话归档联动：定期比对 workspaceRegistry.archivedSessionIds，
// 已归档会话的视觉子代理记录立即清除（视觉记忆跟随主会话生命周期）。
function watchArchivedSessions(ctx) {
  const run = () => {
    const ws = ctx.get('workspaceRegistry')
    if (ws === undefined) return
    let archived
    try {
      archived = ws.archivedSessionIds || []
    } catch {
      return
    }
    let removed = 0
    for (const key of sessionKeys()) {
      if (key === 'default') continue
      if (archived.includes(key)) {
        if (removeSession(key)) removed++
      }
    }
    if (removed > 0) {
      ctx.logger?.info?.('dsh-vision-resident: 已随主会话归档清理 ' + removed + ' 个视觉会话')
    }
  }
  run()
  const timer = setInterval(run, 30000)
  ctx.effect(() => () => clearInterval(timer), 'dsh-vision-resident: archive watch')
}

async function apply(ctx) {
  await loadSession()
  await loadDescriptionCache()
  registerTools(ctx)
  installAutoVision(ctx)
  registerWebSurface(ctx)
  watchArchivedSessions(ctx)
  ctx.logger.info(
    '[dsh-vision-resident] 常驻视觉子代理已就绪（' +
      activeVisionModel().provider +
      '/' +
      activeVisionModel().model +
      '，历史 ' +
      visionState.callCount +
      ' 次调用）',
  )
}

export { name, inject, apply }
export default { name, inject, apply }
