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

function makeMark(id: string, text: string) {
  return {
    id,
    url: 'https://example.com/book',
    text,
    note: '',
    color: '#FFFF00',
    rangySerialized: `invalid-${id}`,
    createdAt: Date.now(),
  }
}

// 模拟中英对照书页形态：CJK+EN 混排、嵌套内联标签、同一 <p> 内多个标记
const BOOK_PAGE = [
  '<h2>Chapter 1　设计心理学</h2>',
  '<p>Paranoid delusions are <strong>not</strong> the same as ordinary worries. 偏执性妄想与普通的担忧并不相同。They are specific beliefs about how the world works—beliefs that most of us would consider absurd if we examined them rationally. 当我们理性地审视它们时，大多数人都认为这些想法是荒谬的。</p>',
  '<p>The psychology of everyday things 是一门关于<strong>日常物品</strong>与<a href="#">人类行为</a>的学问。Doors with handles that say push, faucets that scald, stoves with mysterious controls: these are the results of designers who do not think about the people who use their products. 设计者没有考虑使用者的需求。</p>',
  '<p>Norman doors 因 Norman 而得名：<em>push</em> 标记却要拉、<code>flat</code> 面板却无处下手。If an error is possible, someone will make it. 只要错误可能发生，就一定会有人犯错。The designer must assume that all errors will be made.</p>',
].join('')

describe('v0.10.0 真机回归复现：密集同段落标记恢复', () => {
  let state: HighlightStateManager
  let restorer: HighlightRestorer

  beforeAll(() => {
    rangy.init()
  })

  beforeEach(() => {
    document.body.innerHTML = `<main>${BOOK_PAGE}</main>`
    state = new HighlightStateManager()
    restorer = new HighlightRestorer(state)
  })

  it('同一 <p> 内 4 个标记 + 跨段落共 8 个标记应全部搜索恢复成功', async () => {
    const { sendMessage } = await import('webext-bridge/content-script')
    const marks = [
      makeMark('m1', 'Paranoid delusions are not the same as ordinary worries'),
      makeMark('m2', 'beliefs that most of us would consider absurd'),
      makeMark('m3', '是一门关于日常物品与人类行为的学问'),
      makeMark('m4', 'designers who do not think about the people who use their products'),
      makeMark('m5', '只要错误可能发生，就一定会有人犯错'),
      makeMark('m6', 'If an error is possible, someone will make it'),
      makeMark('m7', 'Doors with handles that say push, faucets that scald'),
      makeMark('m8', '当我们理性地审视它们时'),
    ]
    vi.mocked(sendMessage).mockReset()
    vi.mocked(sendMessage).mockImplementation(async (type: string) => {
      if (type === 'get-marks-for-url')
        return marks
      return { success: true }
    })

    await restorer.restoreHighlights()

    const failures: string[] = []
    const reasons: string[] = []
    for (const m of marks) {
      const spans = document.querySelectorAll(`.webext-highlight-${m.id}`)
      if (spans.length === 0) {
        failures.push(m.id)
        const failCalls = vi.mocked(sendMessage).mock.calls.filter(([t, payload]: any[]) => t === 'update-marks-batch' && JSON.stringify(payload).includes(`"${m.id}"`))
        reasons.push(`${m.id}: batch=${JSON.stringify(failCalls.map((c: any[]) => c[1])).substring(0, 200)}`)
      }
    }
    if (failures.length > 0)
      console.warn('[REPRO] failed:', failures.join(','), '\n', reasons.join('\n'))
    expect(failures, `failed: ${failures.join(',')}`).toEqual([])
  })
})
