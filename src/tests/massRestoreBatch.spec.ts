import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import rangy from 'rangy/lib/rangy-core'
import 'rangy/lib/rangy-classapplier'
// 成功路径 restoreBySearch 依赖 rangy.serializeRange（应用侧由 contentScripts/index.ts 注册）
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

function setupDom() {
  document.body.innerHTML = '<p>alpha beta gamma</p><p>delta epsilon zeta</p>'
}

function makeMark(overrides = {}) {
  return {
    id: `m-${Math.random().toString(36).slice(2, 8)}`,
    url: 'https://example.com/page',
    text: 'beta gamma',
    note: '',
    color: '#FFFF00',
    title: '', // 空 title 防 backfill 干扰 detailCalls===0 断言（依赖 jsdom document.title 为空，见文件顶部说明）
    rangySerialized: 'invalid-path',
    createdAt: Date.now(),
    ...overrides,
  }
}

// 测试隐式依赖：jsdom 的 document.title 为空 ⇒ backfillMissingTitles 静默（restorer.spec 有专测）。
// 若未来用例设置了 document.title，须给 makeMark 传 truthy title 防止 backfill 发出 update-mark-details。
describe('mass restore batch writes (P0-A)', () => {
  let state: HighlightStateManager
  let restorer: HighlightRestorer

  beforeAll(() => {
    rangy.init()
  })
  beforeEach(() => {
    // 显式守卫隐式依赖（CR R3-Nit）：backfill 静默以空 document.title 为前提
    document.title = ''
    setupDom()
    state = new HighlightStateManager()
    restorer = new HighlightRestorer(state)
  })
  afterEach(() => {
    document.title = ''
  })

  it('多个搜索恢复成功时应合并为一次 update-marks-batch，且不再逐条 update-mark-details', async () => {
    const { sendMessage } = await import('webext-bridge/content-script')
    const marks = [
      makeMark({ id: 'm1', text: 'beta gamma' }),
      makeMark({ id: 'm2', text: 'epsilon zeta' }),
    ]
    vi.mocked(sendMessage).mockReset()
    vi.mocked(sendMessage).mockImplementation(async (type: string) => {
      if (type === 'get-marks-for-url')
        return marks
      return { success: true }
    })

    await restorer.restoreHighlights()

    const batchCalls = vi.mocked(sendMessage).mock.calls.filter(([t]) => t === 'update-marks-batch')
    const detailCalls = vi.mocked(sendMessage).mock.calls.filter(([t]) => t === 'update-mark-details')
    expect(detailCalls.length).toBe(0)
    expect(batchCalls.length).toBe(1)
    // vi.mocked(sendMessage) 的 mock.calls 元素按 webext-bridge 泛型签名为 JsonValue | null，
    // 断言边界处收窄为 update-marks-batch 协议载荷类型
    const updates = ((batchCalls[0] as any)[1] as { updates: Array<{ id: string, updates: Record<string, any> }> }).updates
    expect(updates).toHaveLength(2)
    expect(updates.map(u => u.id).sort()).toEqual(['m1', 'm2'])
    for (const u of updates)
      expect(u.updates.restoreFailedAt).toBeNull()
    expect(document.querySelectorAll('.webext-highlight-m1').length).toBeGreaterThan(0)
    expect(document.querySelectorAll('.webext-highlight-m2').length).toBeGreaterThan(0)
  })

  it('全部搜索失败时也应合并为一次 batch（restoreFailedAt 记录），不逐条写', async () => {
    const { sendMessage } = await import('webext-bridge/content-script')
    const marks = [
      makeMark({ id: 'f1', text: 'text not present one' }),
      makeMark({ id: 'f2', text: 'text not present two' }),
      makeMark({ id: 'f3', text: 'text not present three' }),
    ]
    vi.mocked(sendMessage).mockReset()
    vi.mocked(sendMessage).mockImplementation(async (type: string) => {
      if (type === 'get-marks-for-url')
        return marks
      return { success: true }
    })

    await restorer.restoreHighlights()

    const batchCalls = vi.mocked(sendMessage).mock.calls.filter(([t]) => t === 'update-marks-batch')
    const detailCalls = vi.mocked(sendMessage).mock.calls.filter(([t]) => t === 'update-mark-details')
    expect(detailCalls.length).toBe(0)
    expect(batchCalls.length).toBe(1)
    const updates = ((batchCalls[0] as any)[1] as { updates: Array<{ updates: Record<string, any> }> }).updates
    expect(updates).toHaveLength(3)
    for (const u of updates)
      expect(u.updates.restoreFailedAt).toEqual(expect.any(Number))
  })

  it('序列化未变化且无失败标记的成功恢复应跳过写库（no-op skip）', async () => {
    const { sendMessage } = await import('webext-bridge/content-script')
    const { invalidateSearchContextCache } = await import('~/logic/search')
    vi.mocked(sendMessage).mockReset()
    vi.mocked(sendMessage).mockImplementation(async () => ({ success: true }))
    // 直接调用 restoreBySearch 前失效 pass 级搜索缓存：缓存为模块级单例，
    // 前序测试遗留的 context 持有已被 setupDom 替换而脱离 DOM 的文本节点，
    // 会让序列化 root 包含性校验失败（生产路径由 restoreHighlights 入口失效）
    invalidateSearchContextCache()
    // 构造：真实序列化 + 无 restoreFailedAt；直接调用 restoreBySearch，
    // 搜索成功且 newSerialized === mark.rangySerialized → 不产生 pendingUpdates 条目
    const p = document.querySelector('p') as HTMLElement
    const range = rangy.createRange()
    const textNode = p.firstChild as Text
    const start = (p.textContent || '').indexOf('beta gamma')
    range.setStart(textNode, start)
    range.setEnd(textNode, start + 'beta gamma'.length)
    const applier = rangy.createClassApplier('webext-highlight-skip1', {
      elementTagName: 'span',
      elementAttributes: { style: 'background-color: yellow' },
    })
    applier.applyToRange(range) // 先应用，模拟已恢复的 DOM 状态
    // 持久化序列化发生在高亮应用之后（restoreBySearch 成功路径同为 post-wrap
    // 序列化），故 realSer 必须在 wrap 后采集才能表达「位置未变化」
    const realSer = rangy.serializeRange(range, true, undefined)
    const mark = makeMark({ id: 'skip1', rangySerialized: realSer })
    const pending = new Map()
    const { createPageTextIndex } = await import('../logic/pageTextIndex')
    // M1 懒构建：ensureIndex 以 thunk 透传（真实调用路径由 applyMarksTwoPhases 提供）
    const success = await (restorer as any).restoreBySearch(mark, undefined, pending, () => createPageTextIndex(document.body))
    expect(success).toBe(true)
    expect(pending.size).toBe(0)
    const batchCalls = vi.mocked(sendMessage).mock.calls.filter(([t]) => t === 'update-marks-batch')
    expect(batchCalls.length).toBe(0)
  })

  it('索引口径与 legacy 严格等值：搜索恢复成功路径持久化 domIndex 等于 legacy 重算值（p1-C）', async () => {
    const { sendMessage } = await import('webext-bridge/content-script')
    const { DOMScanner } = await import('../logic/dom')
    document.body.innerHTML = '<h2>Sec</h2><p>indexable content paragraph with marker phrase</p>'
    const marks = [makeMark({ id: 'ix1', text: 'marker phrase' })]
    vi.mocked(sendMessage).mockReset()
    vi.mocked(sendMessage).mockImplementation(async (type: string) => {
      if (type === 'get-marks-for-url')
        return marks
      return { success: true }
    })
    await restorer.restoreHighlights()
    const batchCalls = vi.mocked(sendMessage).mock.calls.filter(([t]) => t === 'update-marks-batch')
    expect(batchCalls.length).toBe(1)
    // 断言边界处收窄为 update-marks-batch 协议载荷类型（与上方 P0-A 测试同口径）
    const updates = ((batchCalls[0] as any)[1] as { updates: Array<{ updates: Record<string, any> }> }).updates
    // 位置变化（invalid 原序列化）且相似度 100 ≥90 → 携带完整 payload 含 domIndex
    // P1-C 契约：无差异源页面上索引口径与 legacy 严格等值——持久化 domIndex 必须等于 legacy 重算值
    const spanEl = document.querySelector('.webext-highlight-ix1') as HTMLElement
    expect(spanEl).toBeTruthy()
    const verifyRange = rangy.createRange()
    verifyRange.selectNodeContents(spanEl)
    expect(updates[0].updates.domIndex).toBe(DOMScanner.calculatePreciseOffset(verifyRange as any, document.body))
  })
})
