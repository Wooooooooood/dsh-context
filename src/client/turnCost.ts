import type { CostPriceFace, SessionCostRead } from '../shared/types'
import { requestCostUsd } from '../shared/pricing'
import { asRecord } from '../shared/decode'
import type { ConversationNodeLike } from './seats'
import { timelineOf } from './wire'

export interface TurnUsageItem {
  provider: string
  model: string
  time: number
  uncached: number
  cacheRead: number
  cacheWrite: number
  output: number
}

export interface TurnUsage {
  turn: number
  items: TurnUsageItem[]
  last: boolean
}

export interface TurnCost {
  usd: number
  miss: number
  hit: number
  out: number
}

export interface RateSnapshot {
  read: SessionCostRead | null
  fallback: { provider?: string; model?: string }
}

function countOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

function providerModelOf(
  node: ConversationNodeLike,
  fallback: { provider?: string; model?: string },
): { provider: string; model: string } | null {
  for (const source of [node.providerMetadata, node.requestConfig]) {
    const meta = asRecord(source)
    if (meta !== null && typeof meta.provider === 'string' && meta.provider !== ''
      && typeof meta.model === 'string' && meta.model !== '') {
      return { provider: meta.provider, model: meta.model }
    }
  }
  return fallback.provider !== undefined && fallback.provider !== ''
    && fallback.model !== undefined && fallback.model !== ''
    ? { provider: fallback.provider, model: fallback.model }
    : null
}

function assistantTurnOf(node: ConversationNodeLike): number | null {
  try {
    return node.kind === 'assistant' && typeof node.turn === 'number' && Number.isFinite(node.turn)
      ? node.turn
      : null
  } catch {
    return null
  }
}

export function turnUsageOf(
  nodes: readonly ConversationNodeLike[] | undefined,
  messageId: string,
  fallback: { provider?: string; model?: string } = {},
): TurnUsage | null {
  if (nodes === undefined) return null
  let ownTurn: number | null = null
  for (const node of nodes) {
    const turn = assistantTurnOf(node)
    if (turn === null) continue
    try {
      if (node.messageId === messageId) ownTurn = turn
    } catch {}
  }
  if (ownTurn === null) return null
  let lastId: string | null = null
  for (const node of nodes) {
    if (assistantTurnOf(node) !== ownTurn) continue
    try {
      if (typeof node.messageId === 'string' && node.messageId !== '') lastId = node.messageId
    } catch {}
  }
  const items: TurnUsageItem[] = []
  for (const node of nodes) {
    if (assistantTurnOf(node) !== ownTurn) continue
    try {
      const usage = asRecord(node.usage)
      if (usage === null) continue
      const tokens = {
        uncached: countOf(usage.inputTokens),
        cacheRead: countOf(usage.cacheReadTokens),
        cacheWrite: countOf(usage.cacheWriteTokens),
        output: countOf(usage.outputTokens),
      }
      if (tokens.uncached + tokens.cacheRead + tokens.cacheWrite + tokens.output === 0) continue
      const providerModel = providerModelOf(node, fallback)
      if (providerModel === null) return null
      const time = typeof node.time === 'number' && Number.isFinite(node.time) ? node.time : 0
      items.push({ ...providerModel, time, ...tokens })
    } catch {}
  }
  if (items.length === 0) return null
  return { turn: ownTurn, items, last: lastId === messageId }
}

function faceOf(
  faces: readonly CostPriceFace[],
  provider: string,
  model: string,
): CostPriceFace | null {
  return faces.find(face => face.provider === provider && face.model === model) ?? null
}

export function turnCostOf(turn: TurnUsage, read: SessionCostRead | null): TurnCost | null {
  if (read === null || !read.ready) return null
  const faces = read.faces ?? []
  if (faces.length === 0) return null
  let usd = 0
  let miss = 0
  let hit = 0
  let out = 0
  for (const item of turn.items) {
    const face = faceOf(faces, item.provider, item.model)
    if (face === null) return null
    usd += requestCostUsd(item, face.rate, item.provider, item.time)
    miss += item.uncached
    hit += item.cacheRead
    out += item.output
  }
  return { usd, miss, hit, out }
}

export function rateSnapshotOfProjection(value: unknown): RateSnapshot | null {
  const timeline = timelineOf(value ?? null)
  if (timeline === null) return null
  const fallback: { provider?: string; model?: string } = {}
  if (typeof timeline.provider === 'string' && timeline.provider !== '') fallback.provider = timeline.provider
  if (typeof timeline.model === 'string' && timeline.model !== '') fallback.model = timeline.model
  return { read: timeline.costRead ?? null, fallback }
}

export function rateKeyOfProjection(value: unknown): string {
  const snapshot = rateSnapshotOfProjection(value)
  return snapshot === null ? '' : JSON.stringify(snapshot)
}

export function rateSnapshotOfKey(key: unknown): RateSnapshot | null {
  if (typeof key !== 'string' || key === '') return null
  try {
    const parsed: unknown = JSON.parse(key)
    const record = asRecord(parsed)
    if (record === null || record.fallback === null || typeof record.fallback !== 'object') return null
    return { read: (record.read ?? null) as SessionCostRead | null, fallback: record.fallback }
  } catch {
    return null
  }
}
