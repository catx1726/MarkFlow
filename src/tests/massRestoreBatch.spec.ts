import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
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
    rangySerialized: 'invalid-path',
    createdAt: Date.now(),
    ...overrides,
  }
}

describe('mass restore batch writes (P0-A)', () => {
  let state: HighlightStateManager
  let restorer: HighlightRestorer

  beforeAll(() => {
    rangy.init()
  })
  beforeEach(() => {
    setupDom()
    state = new HighlightStateManager()
    restorer = new HighlightRestorer(state)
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
    const updates = batchCalls[0][1].updates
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
    const updates = batchCalls[0][1].updates
    expect(updates).toHaveLength(3)
    for (const u of updates)
      expect(u.updates.restoreFailedAt).toEqual(expect.any(Number))
  })
})
