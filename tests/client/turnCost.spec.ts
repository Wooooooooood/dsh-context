import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import type { ConversationNodeLike } from '../../src/client/seats'
import type { CostPriceFace, SessionCostRead } from '../../src/shared/types'
import { isBeijingPeak, requestCostUsd } from '../../src/shared/pricing'
import {
  rateKeyOfProjection,
  rateSnapshotOfKey,
  rateSnapshotOfProjection,
  turnCostOf,
  turnUsageOf,
} from '../../src/client/turnCost'

const FLASH = { hit: 0.003, miss: 0.15, write: 0.15, out: 0.6 }

const FACE: CostPriceFace = {
  provider: 'deepseek-account',
  model: 'deepseek-flash',
  rate: FLASH,
  via: 'direct',
  confidence: 'high',
}

const READ: SessionCostRead = { usd: 0.001, ready: true, faces: [FACE] }

function node(value: Partial<ConversationNodeLike> & Record<string, unknown>): ConversationNodeLike {
  return { kind: 'assistant', seq: 1, ...value }
}

function at(hour: number, day = 5): number {
  return Date.UTC(2026, 0, day, hour - 8, 0)
}

function timelineWith(costRead?: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ok: true,
    current: { system: 0, tools: 0, user: 0, inject: 0, skill: 0, assistant: 0, tool: 0, total: 0 },
    requests: [],
    events: [],
    nodes: [],
    archive: [],
    ...extra,
    ...(costRead === undefined ? {} : { costRead }),
  }
}

describe('shared pricing request helpers', () => {
  test('isBeijingPeak matches weekday windows and treats weekends as off-peak', () => {
    assert.equal(isBeijingPeak(at(9)), true)
    assert.equal(isBeijingPeak(at(11)), true)
    assert.equal(isBeijingPeak(at(12)), false)
    assert.equal(isBeijingPeak(at(14)), true)
    assert.equal(isBeijingPeak(at(17)), true)
    assert.equal(isBeijingPeak(at(18)), false)
    assert.equal(isBeijingPeak(at(9, 3)), false)
    assert.equal(isBeijingPeak(at(9, 4)), false)
  })

  test('requestCostUsd doubles DeepSeek peak calls and leaves other routes flat', () => {
    const usage = { uncached: 1_000_000, cacheRead: 1_000_000, cacheWrite: 1_000_000, output: 1_000_000 }
    const base = 0.003 + 0.15 + 0.15 + 0.6
    assert.ok(Math.abs(requestCostUsd(usage, FLASH, 'deepseek-account', at(10)) - base * 2) < 1e-9)
    assert.ok(Math.abs(requestCostUsd(usage, FLASH, 'deepseek-account', at(20)) - base) < 1e-9)
    assert.ok(Math.abs(requestCostUsd(usage, FLASH, 'workbuddy', at(10)) - base) < 1e-9)
  })
})

describe('turnUsageOf', () => {
  test('returns null without nodes or without a matching assistant message', () => {
    assert.equal(turnUsageOf(undefined, 'm1'), null)
    assert.equal(turnUsageOf([node({ messageId: 'm1', turn: undefined })], 'm1'), null)
    assert.equal(turnUsageOf([node({ messageId: 'm1', turn: 1 })], 'm2'), null)
  })

  test('sums a turn across assistant steps and flags only its last message', () => {
    const nodes = [
      node({
        seq: 1,
        messageId: 'm1',
        turn: 1,
        time: at(10),
        providerMetadata: { provider: 'deepseek-account', model: 'deepseek-flash' },
        usage: { inputTokens: 1_000, cacheReadTokens: 2_000, cacheWriteTokens: 3_000, outputTokens: 4_000 },
      }),
      node({ kind: 'tool', messageId: 'tool', turn: 1 }),
      node({
        seq: 2,
        messageId: 'm2',
        turn: 1,
        time: at(21),
        requestConfig: { provider: 'deepseek-account', model: 'deepseek-flash' },
        usage: { inputTokens: 5_000, outputTokens: 6_000 },
      }),
      node({ messageId: 'm3', turn: 2, usage: { inputTokens: 9_000 }, providerMetadata: { provider: 'deepseek-account', model: 'deepseek-flash' } }),
    ]
    const first = turnUsageOf(nodes, 'm1')
    assert.ok(first !== null)
    assert.equal(first.turn, 1)
    assert.equal(first.last, false)
    assert.equal(first.items.length, 2)
    assert.deepEqual(first.items[0], {
      provider: 'deepseek-account',
      model: 'deepseek-flash',
      time: at(10),
      uncached: 1_000,
      cacheRead: 2_000,
      cacheWrite: 3_000,
      output: 4_000,
    })
    assert.equal(first.items[1].cacheRead, 0)
    const last = turnUsageOf(nodes, 'm2')
    assert.ok(last !== null)
    assert.equal(last.last, true)
    const other = turnUsageOf(nodes, 'm3')
    assert.ok(other !== null)
    assert.equal(other.turn, 2)
    assert.equal(other.last, true)
  })

  test('uses the session provider fallback when a node omits its own identity', () => {
    const nodes = [
      node({
        messageId: 'm1',
        turn: 1,
        providerMetadata: { provider: '', model: 'deepseek-flash' },
        usage: { inputTokens: 10 },
      }),
    ]
    const turn = turnUsageOf(nodes, 'm1', { provider: 'deepseek-account', model: 'deepseek-flash' })
    assert.ok(turn !== null)
    assert.equal(turn.items[0].provider, 'deepseek-account')
    assert.equal(turn.items[0].time, 0)
  })

  test('skips unusable usage records and fails closed when the provider is unknown', () => {
    const nodes = [
      node({ messageId: 'm1', turn: 1 }),
      node({ messageId: 'm1', turn: 1, usage: null }),
      node({ messageId: 'm1', turn: 1, usage: { inputTokens: 0, outputTokens: -1 } }),
    ]
    assert.equal(turnUsageOf(nodes, 'm1'), null)
    const unpriced = [
      node({ messageId: 'm1', turn: 1, usage: { inputTokens: 10 } }),
    ]
    assert.equal(turnUsageOf(unpriced, 'm1'), null)
  })

  test('tolerates nodes whose getters throw', () => {
    const thrower = { get kind(): string { throw new Error('boom') } }
    const msgThrower = {
      kind: 'assistant',
      turn: 1,
      get messageId(): string { throw new Error('boom') },
    }
    const secondThrower = {
      kind: 'assistant',
      get turn(): number { throw new Error('boom') },
      messageId: 'm1',
    }
    const nodes = [thrower as unknown as ConversationNodeLike, msgThrower as unknown as ConversationNodeLike, secondThrower as unknown as ConversationNodeLike, node({ messageId: 'm1', turn: 1, usage: { inputTokens: 5 }, providerMetadata: { provider: 'p', model: 'm' } })]
    const turn = turnUsageOf(nodes, 'm1')
    assert.ok(turn !== null)
    assert.equal(turn.last, true)
    const badUsage = {
      kind: 'assistant',
      seq: 1,
      messageId: 'm2',
      turn: 2,
      get usage(): unknown { throw new Error('boom') },
    } as unknown as ConversationNodeLike
    assert.equal(turnUsageOf([badUsage], 'm2'), null)
    const badMeta = {
      kind: 'assistant',
      seq: 1,
      messageId: 'm3',
      turn: 3,
      usage: { inputTokens: 5 },
      get providerMetadata(): unknown { throw new Error('boom') },
    } as unknown as ConversationNodeLike
    assert.equal(turnUsageOf([badMeta], 'm3'), null)
    const noId = node({ messageId: '', turn: 4, usage: { inputTokens: 5 }, providerMetadata: { provider: 'p', model: 'm' } })
    const turn4 = turnUsageOf([noId], '')
    assert.ok(turn4 !== null)
    assert.equal(turn4.last, false)
  })
})

describe('turnCostOf', () => {
  const usage = (): ReturnType<typeof turnUsageOf> => turnUsageOf([
    node({
      messageId: 'm1',
      turn: 1,
      time: at(10),
      providerMetadata: { provider: 'deepseek-account', model: 'deepseek-flash' },
      usage: { inputTokens: 1_000_000, cacheReadTokens: 1_000_000, cacheWriteTokens: 1_000_000, outputTokens: 1_000_000 },
    }),
  ], 'm1')

  test('prices a fully priced turn and totals its token parts', () => {
    const turn = usage()
    assert.ok(turn !== null)
    const cost = turnCostOf(turn, READ)
    assert.ok(cost !== null)
    const base = (0.003 + 0.15 + 0.15 + 0.6) * 2
    assert.ok(Math.abs(cost.usd - base) < 1e-9)
    assert.equal(cost.miss, 1_000_000)
    assert.equal(cost.hit, 1_000_000)
    assert.equal(cost.out, 1_000_000)
  })

  test('returns null when pricing is not ready, has no faces, or misses a model', () => {
    const turn = usage()
    assert.ok(turn !== null)
    assert.equal(turnCostOf(turn, null), null)
    assert.equal(turnCostOf(turn, { usd: null, ready: false }), null)
    assert.equal(turnCostOf(turn, { usd: null, ready: true }), null)
    assert.equal(turnCostOf(turn, { usd: null, ready: true, faces: [] }), null)
    assert.equal(turnCostOf(turn, { usd: null, ready: true, faces: [{ ...FACE, model: 'other' }] }), null)
  })
})

describe('rate projection snapshots', () => {
  test('extracts provider, model and cost readiness from a timeline projection', () => {
    const snapshot = rateSnapshotOfProjection(timelineWith(READ, { provider: 'deepseek-account', model: 'deepseek-flash' }))
    assert.deepEqual(snapshot, { read: READ, fallback: { provider: 'deepseek-account', model: 'deepseek-flash' } })
    assert.deepEqual(rateSnapshotOfProjection(timelineWith()), { read: null, fallback: {} })
    assert.deepEqual(rateSnapshotOfProjection(timelineWith(undefined, { provider: '', model: '' })), { read: null, fallback: {} })
    assert.equal(rateSnapshotOfProjection(null), null)
    assert.equal(rateSnapshotOfProjection('not a projection'), null)
    assert.deepEqual(rateSnapshotOfProjection({ current: null }), { read: null, fallback: {} })
  })

  test('rate keys round-trip and reject malformed values', () => {
    const key = rateKeyOfProjection(timelineWith(READ, { provider: 'deepseek-account', model: 'deepseek-flash' }))
    assert.ok(key !== '')
    assert.deepEqual(rateSnapshotOfKey(key), {
      read: READ,
      fallback: { provider: 'deepseek-account', model: 'deepseek-flash' },
    })
    assert.equal(rateKeyOfProjection(null), '')
    assert.equal(rateSnapshotOfKey(undefined), null)
    assert.equal(rateSnapshotOfKey(''), null)
    assert.equal(rateSnapshotOfKey(42), null)
    assert.equal(rateSnapshotOfKey('not json'), null)
    assert.equal(rateSnapshotOfKey('null'), null)
    assert.equal(rateSnapshotOfKey(JSON.stringify({ read: null, fallback: null })), null)
    assert.equal(rateSnapshotOfKey(JSON.stringify({ read: null, fallback: 'x' })), null)
    const parsed = rateSnapshotOfKey(JSON.stringify({ read: null, fallback: {} }))
    assert.deepEqual(parsed, { read: null, fallback: {} })
  })
})
