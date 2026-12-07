import { beforeAll, describe, expect, it } from 'vitest'
import rangy from 'rangy/lib/rangy-core'
import { DOMScanner } from '../logic/dom'
import { createPageTextIndex, rangeStartOffsetInIndex } from '../logic/pageTextIndex'

function buildPage() {
  document.body.innerHTML = ''
  const main = document.createElement('main')
  const p1 = document.createElement('p')
  p1.append('alpha ') // 偏移 0-6
  const strong = document.createElement('strong')
  strong.append('beta gamma') // 偏移 6-16
  p1.append(strong)
  p1.append(' delta') // 偏移 16-22
  const p2 = document.createElement('p')
  p2.append('epsilon zeta') // 偏移 22-34
  main.append(p1, p2)
  document.body.appendChild(main)
  return { main, p1, p2, strong }
}

describe('createPageTextIndex', () => {
  beforeAll(() => {
    rangy.init()
  })

  it('fullText 与 textContent 一致，直收录节点偏移正确', () => {
    const { strong } = buildPage()
    const index = createPageTextIndex(document.body)
    expect(index.fullText).toBe('alpha beta gamma deltaepsilon zeta')
    const betaNode = strong.firstChild as Text
    expect(index.offsetOf(betaNode)).toBe(6)
    expect(index.fullText.substring(index.offsetOf(betaNode), index.offsetOf(betaNode) + 10)).toBe('beta gamma')
  })

  it('apply 后新增 span 内节点（未收录）经祖先锚点回退仍得到正确全局偏移', () => {
    const { strong } = buildPage()
    const index = createPageTextIndex(document.body)
    // 模拟 rangy 包裹：把 strong 的文本拆进 span（原 Text 节点脱离 DOM）
    const original = strong.firstChild as Text
    const span = document.createElement('span')
    span.className = 'webext-highlight-x1'
    span.append('beta gamma')
    strong.textContent = ''
    strong.appendChild(span)
    void original // 已脱离
    const innerNode = span.firstChild as Text
    expect(index.offsetOf(innerNode)).toBe(6)
  })

  it('detached 节点返回 -1', () => {
    buildPage()
    const index = createPageTextIndex(document.body)
    const orphan = document.createTextNode('nowhere')
    expect(index.offsetOf(orphan)).toBe(-1)
  })

  it('rangeStartOffsetInIndex 与旧 calculatePreciseOffset 在干净 DOM 上等值', () => {
    const { main } = buildPage()
    const index = createPageTextIndex(document.body)
    const node = (main.children[1] as HTMLElement).firstChild as Text
    const range = rangy.createRange()
    range.setStart(node, 4)
    range.setEnd(node, 9)
    expect(rangeStartOffsetInIndex(range, index)).toBe(26) // 22 + 4
    expect(DOMScanner.calculatePreciseOffset(range as any, document.body)).toBe(26)
  })
})
