// dsh-vision-resident —— 常驻视觉会话存储（按 DSH 对话隔离）
//
// 每个 DSH 会话（sessionId）拥有自己独立的视觉子代理对话：各自的历史、上下文与
// 调用计数互不串扰。全局只有一个常驻识别执行器（同一时间只跑一次识别），
// 但记忆按会话隔离。对话历史跨重启持久化到磁盘（vision-session.json）。
//
// 上下文窗口：调用视觉模型时携带该会话最近 HISTORY_ROUNDS 轮（滑动窗口），
// 只带文字（指令 + 识别结果），不带历史图片 —— 实测多图请求在端点上会返回
// 空响应，单图才稳定；历史识别结果本身已是完整文字描述，足够支撑追问。

import { readFile, writeFile, mkdir } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const DIR = path.join(DSH_HOME, 'plugins', 'dsh-vision-resident')
const FILE = path.join(DIR, 'vision-session.json')

const MAX_MESSAGES = 500 // 单会话历史上限（FIFO 截断；id 序号全局不重置）
const CACHE_MAX = 200 // 转译缓存条数上限（FIFO）
const CACHE_FILE = path.join(DIR, 'vision-cache.json') // 转译缓存（跨重启持久，避免历史图重复转译）
const SESSIONS_MAX = 40 // 最多保留的视觉会话数（LRU：超限淘汰最久未活动）
const IDLE_DAYS = 30 // 闲置超过 N 天的会话记录自动清理（归档主会话不影响，只要还在用）
const HISTORY_ROUNDS = 10 // 作为模型上下文的最近轮数（每轮 = user + assistant 两条）
const PROMPT_MAX = 600
const REASONING_MAX = 1500
const OUTPUT_MAX = 2500
const SUMMARY_MAX = 80

// 全局视图（bootedAt / 最近一次识别元信息；按会话的状态见 sessionStatus/sessionModel）
export const visionState = {
  model: null,
  lastAt: null,
  lastDurationMs: null,
  lastError: null,
  bootedAt: new Date().toISOString(),
}

// sessions: Map<sessionKey, { callCount, messages }>
const sessions = new Map()
let nextId = 1
let writeQueue = Promise.resolve()

function ensureSession(key) {
  const k = key || 'default'
  let s = sessions.get(k)
  if (!s) {
    s = {
      callCount: 0,
      messages: [],
      lastAt: Date.now(),
      status: 'idle', // 'idle' | 'working'（按会话：只反映本对话自己的识别）
      model: null, // 本会话最近使用的模型
      lastAtIso: null,
      lastDurationMs: null,
      lastError: null,
    }
    sessions.set(k, s)
  }
  return s
}

export function totalCallCount() {
  let n = 0
  for (const s of sessions.values()) n += s.callCount
  return n
}

export function sessionCallCount(key) {
  const s = sessions.get(key || 'default')
  return s ? s.callCount : 0
}

function clip(text, max) {
  if (typeof text !== 'string') return text
  if (text.length <= max) return text
  return text.slice(0, max) + `…[截断 ${text.length - max} 字符]`
}

// 概况：跳过 markdown 标题行/短行，取第一条有信息量的句子压成一行
export function summarizeOutput(output) {
  if (!output) return null
  const rawLines = String(output).split('\n')
  let candidate = null
  for (const raw of rawLines) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    if (/^#{1,6}\s/.test(trimmed)) continue // 跳过标题行
    const cleaned = trimmed.replace(/[*_`>#]/g, '')
    if (cleaned.length < 15) continue // 跳过太短的
    candidate = cleaned
    break
  }
  if (!candidate) {
    const first = rawLines.map((s) => s.trim()).filter(Boolean)[0]
    candidate = first ? first.replace(/[*_`>#]/g, '') : null
  }
  if (candidate && candidate.length > SUMMARY_MAX) candidate = candidate.slice(0, SUMMARY_MAX) + '…'
  return candidate || null
}

// 启动时读回会话（兼容旧单会话格式，迁移到 'default' 会话）
export async function loadSession() {
  try {
    const raw = await readFile(FILE, 'utf8')
    const data = JSON.parse(raw)
    if (data.sessions && typeof data.sessions === 'object') {
      for (const [k, v] of Object.entries(data.sessions)) {
        if (v && Array.isArray(v.messages)) {
          sessions.set(k, {
            callCount: v.callCount || 0,
            lastAt: v.lastAt || 0,
            status: 'idle', // 恢复时补默认状态字段（旧格式可能缺失）
            model: null,
            lastAtIso: null,
            lastDurationMs: null,
            lastError: null,
            messages: v.messages,
          })
        }
      }
    } else if (Array.isArray(data.messages)) {
      sessions.set('default', {
        callCount: data.callCount || 0,
        lastAt: 0,
        status: 'idle',
        model: null,
        lastAtIso: null,
        lastDurationMs: null,
        lastError: null,
        messages: data.messages,
      })
    }
    if (typeof data.nextId === 'number' && data.nextId > 0) nextId = data.nextId
    let maxId = 0
    for (const s of sessions.values()) {
      if (s.messages.length > MAX_MESSAGES) s.messages = s.messages.slice(-MAX_MESSAGES)
      for (const m of s.messages) maxId = Math.max(maxId, m.id || 0)
    }
    if (nextId <= maxId) nextId = maxId + 1
    pruneSessions()
  } catch {
    // 首次运行或文件损坏：空会话
  }
}

// 生命周期清理：LRU 上限淘汰 + 闲置过期（default 迁移容器始终保留）
export function pruneSessions() {
  const now = Date.now()
  for (const [k, s] of [...sessions.entries()]) {
    if (k === 'default') continue
    const idle = now - (s.lastAt || 0)
    if (idle > IDLE_DAYS * 86400000) sessions.delete(k)
  }
  if (sessions.size <= SESSIONS_MAX) return
  const sorted = [...sessions.entries()].sort(
    (a, b) => (a[1].lastAt || 0) - (b[1].lastAt || 0),
  )
  let overflow = sessions.size - SESSIONS_MAX
  for (const [k] of sorted) {
    if (k === 'default') continue
    if (overflow <= 0) break
    sessions.delete(k)
    overflow--
  }
}

// 串行写队列，避免并发覆盖
function persist() {
  pruneSessions()
  const snapshot = JSON.stringify({
    nextId,
    sessions: Object.fromEntries(
      [...sessions.entries()].map(([k, s]) => [
        k,
        {
          callCount: s.callCount,
          lastAt: s.lastAt,
          messages: s.messages.slice(-MAX_MESSAGES),
        },
      ]),
    ),
  })
  writeQueue = writeQueue.then(async () => {
    try {
      await mkdir(DIR, { recursive: true })
      await writeFile(FILE, snapshot, 'utf8')
    } catch {
      // 持久化失败不阻断识别流程
    }
  })
  return writeQueue
}

export function beginVision(sessionKey, model) {
  const s = ensureSession(sessionKey)
  s.status = 'working'
  s.model = model
  visionState.model = model
  return Date.now()
}

export function sessionStatus(key) {
  const s = sessions.get(key || 'default')
  return s ? s.status : 'idle'
}

export function sessionModel(key) {
  const s = sessions.get(key || 'default')
  return s ? s.model : null
}

export function sessionLast(key) {
  const s = sessions.get(key || 'default')
  return s
    ? { lastAt: s.lastAtIso, lastDurationMs: s.lastDurationMs, lastError: s.lastError }
    : { lastAt: null, lastDurationMs: null, lastError: null }
}

export function endVision({ sessionKey, startedAt, source, model, prompt, reasoning, output, ok, error, attachment }) {
  const durationMs = Date.now() - startedAt
  const s = ensureSession(sessionKey)
  s.status = 'idle'
  s.lastAt = Date.now()
  s.lastAtIso = new Date(startedAt).toISOString()
  s.lastDurationMs = durationMs
  s.lastError = ok ? null : (error || null)
  visionState.lastAt = s.lastAtIso
  visionState.lastDurationMs = durationMs
  visionState.lastError = s.lastError
  s.callCount += 1
  s.messages.push({
    id: nextId++,
    at: visionState.lastAt,
    source: source || 'other',
    model,
    ok,
    durationMs,
    error: ok ? null : (error || null),
    prompt: clip(prompt || null, PROMPT_MAX),
    reasoning: clip(reasoning || null, REASONING_MAX),
    output: clip(output || null, OUTPUT_MAX),
    summary: summarizeOutput(output),
    attachment: attachment || null, // 完整 ImageAttachmentRef（缩略图用）
  })
  if (s.messages.length > MAX_MESSAGES) s.messages.splice(0, s.messages.length - MAX_MESSAGES)
  persist()
}

// 给视觉模型的对话上下文：指定会话最近 HISTORY_ROUNDS 轮 —— 只带文字。
// assistant 消息必须带 source（pi-ai 适配器要求 source.kind === 'model'，否则抛错被吞成空响应）。
export function contextMessages(sessionKey, rounds = HISTORY_ROUNDS) {
  const s = sessions.get(sessionKey || 'default')
  if (!s) return []
  const recent = s.messages.slice(-rounds * 2)
  const out = []
  for (const m of recent) {
    if (!m.ok) continue
    out.push({ role: 'user', content: [{ type: 'text', text: m.prompt || '(看图)' }] })
    out.push({
      role: 'assistant',
      content: [{ type: 'text', text: m.output || '(无输出)' }],
      source: { kind: 'model', provider: 'dsh-vision-resident', model: 'history' },
    })
  }
  return out
}

// 归档/删除联动：移除指定会话的视觉子代理记录（含持久化）
export function removeSession(sessionKey) {
  if (!sessionKey || sessionKey === 'default') return false
  const removed = sessions.delete(sessionKey)
  if (removed) persist()
  return removed
}

export function sessionKeys() {
  return [...sessions.keys()]
}

export function sessionMessages(sessionKey, limit = 80) {
  const s = sessions.get(sessionKey || 'default')
  return s ? s.messages.slice(-limit) : []
}

export function findAttachment(attachmentId) {
  if (!attachmentId) return null
  for (const s of sessions.values()) {
    for (let i = s.messages.length - 1; i >= 0; i--) {
      const a = s.messages[i].attachment
      if (a && a.attachmentId === attachmentId) return a
    }
  }
  return null
}


// ── 转译缓存（跨重启持久）：同一张图不重复调用视觉模型 ──────────────
const descriptionCache = new Map() // attachmentId -> description
let cacheWriteQueue = Promise.resolve()

export async function loadDescriptionCache() {
  try {
    const raw = await readFile(CACHE_FILE, 'utf8')
    const entries = JSON.parse(raw)
    if (Array.isArray(entries)) {
      for (const [k, v] of entries) descriptionCache.set(k, v)
    }
  } catch {
    // 首次运行或文件损坏：空缓存
  }
}

export function cachedDescription(attachmentId) {
  return descriptionCache.get(attachmentId)
}

export function cacheDescription(attachmentId, description) {
  descriptionCache.set(attachmentId, description)
  if (descriptionCache.size > CACHE_MAX) {
    const oldest = descriptionCache.keys().next().value
    if (oldest !== undefined) descriptionCache.delete(oldest)
  }
  const snapshot = JSON.stringify([...descriptionCache.entries()])
  cacheWriteQueue = cacheWriteQueue.then(async () => {
    try {
      await mkdir(DIR, { recursive: true })
      await writeFile(CACHE_FILE, snapshot, 'utf8')
    } catch {
      // 缓存持久化失败不阻断识别
    }
  })
  return cacheWriteQueue
}
