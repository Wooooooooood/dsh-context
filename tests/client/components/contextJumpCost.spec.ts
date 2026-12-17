import { createElement as h } from 'react'
import { describe, test } from 'vitest'
import { makeContextJumpButton, type ContextJumpProps } from '../../../src/client/components/contextJump'
import { createContextSettings } from '../../../src/client/settings'
import type { ConversationNodeLike, UseChatLike, UseProjectionLike } from '../../../src/client/services'
import type { SessionCostRead } from '../../../src/shared/types'
import { assertElementCount, assertElementExists, assertElementText, makeKit, mount } from '../helpers/kit'
import { asClientCtx, TestClientCtx } from '../helpers/harness'

const FACE = {
  provider: 'deepseek-account',
  model: 'deepseek-flash',
  rate: { hit: 0.003, miss: 0.15, write: 0.15, out: 0.6 },
  via: 'direct',
  confidence: 'high',
} as const

function timelineWith(costRead: SessionCostRead | undefined): Record<string, unknown> {
  return {
    ok: true,
    provider: 'deepseek-account',
    model: 'deepseek-flash',
    current: { system: 0, tools: 0, user: 0, inject: 0, skill: 0, assistant: 0, tool: 0, total: 0 },
    requests: [],
    events: [],
    nodes: [],
    archive: [],
    ...(costRead === undefined ? {} : { costRead }),
  }
}

function projectionWith(costRead: SessionCostRead | undefined): UseProjectionLike {
  return (key, selector) => {
    if (key !== 'contextTimeline') return null
    const value = timelineWith(costRead)
    return selector === undefined ? value : selector(value)
  }
}

function chatWith(nodes: readonly ConversationNodeLike[]): UseChatLike {
  return ((selector: (snapshot: unknown) => unknown) => selector({ legacy: { nodes } })) as UseChatLike
}

const offPeak = Date.UTC(2026, 0, 7, 12, 0)

const replyNode: ConversationNodeLike = {
  kind: 'assistant',
  seq: 4,
  messageId: 'msg-4',
  turn: 1,
  time: offPeak,
  providerMetadata: { provider: 'deepseek-account', model: 'deepseek-flash' },
  usage: { inputTokens: 1_000_000, outputTokens: 1_000_000 },
}

function render(props: Partial<ContextJumpProps>): ReturnType<typeof mount> {
  const kit = makeKit()
  const Jump = makeContextJumpButton(asClientCtx(new TestClientCtx()), kit, createContextSettings())
  return mount(h(Jump, { messageId: 'msg-4', sessionId: 'sv-cost', ...props }))
}

describe('ContextJump — per-turn cost chip', () => {
  test('shows the estimated turn cost beside the jump button for the final reply of a turn', async () => {
    const m = await render({
      useChat: chatWith([replyNode]),
      useProjection: projectionWith({ usd: 0.75, ready: true, faces: [FACE] }),
    })
    try {
      assertElementExists(m.container, 'button.lc-jump')
      assertElementExists(m.container, '.lc-turn-cost')
      assertElementText(m.container, '.lc-turn-cost', 'This turn ≈$0.75')
    } finally {
      await m.unmount()
    }
  })

  test('does not repeat the turn cost on intermediate assistant steps', async () => {
    const second: ConversationNodeLike = {
      ...replyNode,
      seq: 5,
      messageId: 'msg-5',
      usage: { inputTokens: 1_000_000 },
    }
    const m = await render({
      useChat: chatWith([replyNode, second]),
      useProjection: projectionWith({ usd: 0.75, ready: true, faces: [FACE] }),
    })
    try {
      assertElementExists(m.container, 'button.lc-jump')
      assertElementCount(m.container, '.lc-turn-cost', 0)
    } finally {
      await m.unmount()
    }
  })

  test('keeps the cost readout when the Context jump is hidden by placement', async () => {
    const settings = createContextSettings()
    settings.set('defaultPlacement', 'hide')
    const kit = makeKit()
    const Jump = makeContextJumpButton(asClientCtx(new TestClientCtx()), kit, settings)
    const m = await mount(h(Jump, {
      messageId: 'msg-4',
      sessionId: 'sv-cost',
      useChat: chatWith([replyNode]),
      useProjection: projectionWith({ usd: 0.75, ready: true, faces: [FACE] }),
    }))
    try {
      assertElementCount(m.container, 'button.lc-jump', 0)
      assertElementText(m.container, '.lc-turn-cost', 'This turn ≈$0.75')
    } finally {
      await m.unmount()
    }
  })

  test('omits the cost chip when pricing is missing or still pending', async () => {
    for (const read of [undefined, { usd: null, ready: false } as SessionCostRead]) {
      const m = await render({
        useChat: chatWith([replyNode]),
        useProjection: projectionWith(read),
      })
      try {
        assertElementExists(m.container, 'button.lc-jump')
        assertElementCount(m.container, '.lc-turn-cost', 0)
      } finally {
        await m.unmount()
      }
    }
  })

  test('renders without a projection seat and with a non-timeline projection', async () => {
    const m = await render({ useChat: chatWith([replyNode]) })
    try {
      assertElementCount(m.container, '.lc-turn-cost', 0)
    } finally {
      await m.unmount()
    }
    const m2 = await render({
      useChat: chatWith([replyNode]),
      useProjection: () => 'not a timeline',
    })
    try {
      assertElementCount(m2.container, '.lc-turn-cost', 0)
    } finally {
      await m2.unmount()
    }
    const m3 = await render({
      useChat: chatWith([replyNode]),
      useProjection: (key) => key === 'contextTimeline' ? timelineWith({ usd: 1.5, ready: true, faces: [FACE] }) : undefined,
    })
    try {
      assertElementCount(m3.container, '.lc-turn-cost', 0)
    } finally {
      await m3.unmount()
    }
  })

  test('localizes the chip and currency for Chinese locale', async () => {
    const kit = makeKit('zh')
    const Jump = makeContextJumpButton(asClientCtx(new TestClientCtx({ locale: 'zh' })), kit, createContextSettings())
    const m = await mount(h(Jump, {
      messageId: 'msg-4',
      sessionId: 'sv-cost',
      useChat: chatWith([replyNode]),
      useProjection: projectionWith({ usd: 0.75, ready: true, faces: [FACE] }),
    }))
    try {
      assertElementText(m.container, '.lc-turn-cost', '本轮 ≈¥5.00')
    } finally {
      await m.unmount()
    }
  })
})
