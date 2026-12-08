import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import rangy from 'rangy/lib/rangy-core'
import 'rangy/lib/rangy-classapplier'
import 'rangy/lib/rangy-serializer'
import { HighlightRestorer } from '../contentScripts/restorer'
import { HighlightStateManager } from '../contentScripts/state'

vi.mock('webextension-polyfill', () => ({
  default: { runtime: { getURL: vi.fn(() => 'mock-style.css') } },
}))
vi.mock('webext-bridge/content-script', () => ({
  sendMessage: vi.fn(),
  onMessage: vi.fn(),
}))
vi.mock('~/logic/settings', () => ({
  settings: ref({
    defaultHighlightColor: '#FFFF00',
    highlightColors: ['#FFFF00'],
    blacklist: [],
    highlightHeight: 5,
  }),
  settingsReady: Promise.resolve(),
  isPageBlacklisted: vi.fn(() => false),
}))

// 计数 createPageTextIndex 调用（重建次数的可观测代理）：
// search.ts 经 './pageTextIndex' 相对导入、restorer.ts 经 '~/logic/pageTextIndex' 别名导入，
// vitest 按解析后的模块 ID 匹配 mock，两条路径都会被计数。
vi.mock('~/logic/pageTextIndex', async (importOriginal) => {
  const actual = await importOriginal<typeof import('~/logic/pageTextIndex')>()
  const calls = { count: 0 }
  return {
    ...actual,
    __indexBuildCalls: calls,
    createPageTextIndex: (root: Node) => {
      calls.count++
      return actual.createPageTextIndex(root)
    },
  }
})

function makeMark(id: string, text: string) {
  return {
    id,
    url: 'https://example.com/page',
    text,
    note: '',
    color: '#FFFF00',
    rangySerialized: `invalid-path-${id}`,
    createdAt: Date.now(),
  }
}

describe('p1-D 非重叠成功链重建次数上界（CR R1-B2 数据支撑）', () => {
  beforeAll(() => {
    rangy.init()
  })

  beforeEach(() => {
    // 8 个独立段落各 1 标记（密集标记场景：标记互不共享文本节点）
    const paragraphs = Array.from({ length: 8 }, (_, i) =>
      `<p>paragraph ${i} carries its own unique marker text M${i} for testing.</p>`)
    document.body.innerHTML = paragraphs.join('')
  })

  it('8 个非重叠标记全部搜索恢复：索引构建次数应有界（非每标记一次）', async () => {
    const { sendMessage } = await import('webext-bridge/content-script')
    const mod = await import('~/logic/pageTextIndex')
    const calls = (mod as any).__indexBuildCalls as { count: number }
    calls.count = 0
    const marks = Array.from({ length: 8 }, (_, i) =>
      makeMark(`rb-${i}`, `marker text M${i}`))
    vi.mocked(sendMessage).mockReset()
    vi.mocked(sendMessage).mockImplementation(async (type: string) => {
      if (type === 'get-marks-for-url')
        return marks
      return { success: true }
    })
    const state = new HighlightStateManager()
    const restorer = new HighlightRestorer(state)
    await restorer.restoreHighlights()
    // 全部恢复成功
    for (let i = 0; i < 8; i++)
      expect(document.querySelectorAll(`.webext-highlight-rb-${i}`).length).toBeGreaterThan(0)
    // 批量写单次
    const batchCalls = vi.mocked(sendMessage).mock.calls.filter(([t]) => t === 'update-marks-batch')
    expect(batchCalls.length).toBe(1)
    // 重建次数上界：1（restorer passIndex）+ 1（首个搜索的 SearchContext）= 2；
    // 容忍 +1（潜在的一次全脏重建），绝不允许每标记一次（≥8 即回归）
    expect(calls.count).toBeLessThanOrEqual(3)
    expect(calls.count).toBeGreaterThanOrEqual(2)
  })
})
