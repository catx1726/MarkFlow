import { beforeAll, describe, expect, it, vi } from 'vitest'
import rangy from 'rangy/lib/rangy-core'
import { getHighlightContext } from '../logic/dom'
import { createPageTextIndex } from '../logic/pageTextIndex'

vi.mock('~/logic/i18n', () => ({ t: (k: string) => k }))

describe('getHighlightContext index 路径与 legacy 路径一致性', () => {
  beforeAll(() => {
    rangy.init()
  })

  it('干净 DOM 上两种路径产出相同 contextTitle/surroundingSnippet', () => {
    document.body.innerHTML = '<h2>Chapter One</h2><p>the quick brown fox jumps over the lazy dog</p>'
    const p = document.querySelector('p') as HTMLElement
    const text = p.firstChild as Text
    const range = rangy.createRange()
    range.setStart(text, 4)
    range.setEnd(text, 19)

    const legacy = getHighlightContext(range as any)
    const index = createPageTextIndex(document.body)
    const indexed = getHighlightContext(range as any, index)

    expect(indexed.contextTitle).toBe(legacy.contextTitle)
    expect(indexed.contextSelector).toBe(legacy.contextSelector)
    expect(indexed.contextLevel).toBe(legacy.contextLevel)
    expect(indexed.contextOrder).toBe(legacy.contextOrder)
    expect(indexed.surroundingSnippet).toBe(legacy.surroundingSnippet)
  })

  it('索引根不兼容时回退 legacy 路径不抛错', () => {
    document.body.innerHTML = '<p>fallback path text content here</p>'
    const p = document.querySelector('p') as HTMLElement
    const range = rangy.createRange()
    range.setStart(p.firstChild as Text, 0)
    range.setEnd(p.firstChild as Text, 7)
    const index = createPageTextIndex(p) // 根为 p，非 body —— 模拟不兼容
    const result = getHighlightContext(range as any, index)
    expect(result.surroundingSnippet).toBeTruthy()
    expect(result.contextLevel).toBe(7)
  })

  it('含 style/注释/shadow 文本的页面：hasDivergentContent=true，索引口径整体不被采用', () => {
    document.body.innerHTML = '<p>plain body text <style>.x{color:red}</style><!--c--></p>'
    const host = document.createElement('div')
    host.attachShadow({ mode: 'open' }).innerHTML = '<span>shadow text</span>'
    document.body.appendChild(host)
    const index = createPageTextIndex(document.body)
    expect(index.hasDivergentContent).toBe(true)
    // 干净页 → false
    document.body.innerHTML = '<p>clean page text only</p>'
    const cleanIndex = createPageTextIndex(document.body)
    expect(cleanIndex.hasDivergentContent).toBe(false)
  })
})
