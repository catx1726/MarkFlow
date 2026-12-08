import { beforeAll, describe, expect, it } from 'vitest'
import rangy from 'rangy/lib/rangy-core'
import { DOMScanner } from '../logic/dom'
import { createPageTextIndex } from '../logic/pageTextIndex'
import { rangeStartOffsetInIndex } from '../logic/textOffset'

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

  it('注释与 style 兄弟不污染回退偏移（C1 回归）', () => {
    document.body.innerHTML = ''
    const main = document.createElement('main')
    const comment = document.createComment('hydration-marker')
    const style = document.createElement('style')
    style.textContent = '.a{color:red}'
    const p = document.createElement('p')
    p.append('target text here')
    const span = document.createElement('span')
    span.append('after text')
    main.append(comment, style, p, span)
    document.body.appendChild(main)
    const index = createPageTextIndex(document.body)
    // fullText 仅含过滤后文本：'target text here' + 'after text'
    expect(index.fullText).toBe('target text hereafter text')
    // 包裹 p 的文本后（模拟 rangy），新 span 内节点经回退定位 → 0
    const wrap = document.createElement('span')
    wrap.append('target text here')
    p.textContent = ''
    p.appendChild(wrap)
    const inner = wrap.firstChild as Text
    expect(index.offsetOf(inner)).toBe(0)
    // span（'after text'）直收录偏移 = 16（'target text here' 为 16 字符）
    const spanText = span.firstChild as Text
    expect(index.offsetOf(spanText)).toBe(16)
    // 构建后追加到 main 的新元素：回退求和需跨过 comment/style 兄弟——
    // 同口径应为 comment(0)+style(0)+p(16)+span(10) = 26，而非 raw textContent 和 55
    const appended = document.createElement('b')
    appended.append('fresh')
    main.appendChild(appended)
    expect(index.offsetOf(appended.firstChild as Text)).toBe(26)
  })

  it('多级新建元素锚点链、shadow 内节点 -1、元素端界 -1（C2/I4 回归）', () => {
    document.body.innerHTML = ''
    const section = document.createElement('section')
    const article = document.createElement('article')
    const p = document.createElement('p')
    const strong = document.createElement('strong')
    strong.append('deep text payload')
    p.appendChild(strong)
    article.appendChild(p)
    section.appendChild(article)
    document.body.appendChild(section)
    const index = createPageTextIndex(document.body)
    // I4：已收录元素 O(1) 直查
    expect(index.offsetOf(strong)).toBe(0)
    expect(index.offsetOf(article)).toBe(0)
    // 多级包裹：strong 文本包进两层新建 span，内层节点仍定位到正确全局偏移
    const outer = document.createElement('span')
    const inner = document.createElement('span')
    inner.append('deep text payload')
    strong.textContent = ''
    strong.appendChild(outer)
    outer.appendChild(inner)
    const innerText = inner.firstChild as Text
    expect(index.offsetOf(innerText)).toBe(0)
    // shadow 内新建节点 → -1（ShadowRoot.parentNode 为 null，回退链终止）
    const host = document.createElement('div')
    document.body.appendChild(host)
    const shadow = host.attachShadow({ mode: 'open' })
    const shadowText = document.createTextNode('shadow text')
    shadow.appendChild(shadowText)
    expect(index.offsetOf(shadowText)).toBe(-1)
    // 元素端界 → -1（fail-safe，不返回错误偏移）
    const rangeLike = { startContainer: p, startOffset: p.childNodes.length }
    expect(rangeStartOffsetInIndex(rangeLike as any, index)).toBe(-1)
  })

  it('splitText 部分包裹：截短后的原节点按实时长度计（N1 回归）', () => {
    document.body.innerHTML = ''
    const main = document.createElement('main')
    const p = document.createElement('p')
    const original = document.createTextNode('abcdefghij') // 快照 0-10
    p.appendChild(original)
    main.appendChild(p)
    document.body.appendChild(main)
    const index = createPageTextIndex(document.body)
    // 模拟 rangy 部分包裹：splitText(5) → 原节点剩 'abcde'（live 5），新节点 'fghij' 进 span
    const moved = original.splitText(5)
    const span = document.createElement('span')
    span.appendChild(moved)
    p.appendChild(span)
    const movedText = span.firstChild as Text
    // 'fghij' 的快照位置 = 5（live 前缀 'abcde' 长度 5 + 锚点 p=0）
    expect(index.offsetOf(movedText)).toBe(5)
    expect(index.fullText.slice(5, 10)).toBe('fghij')
  })

  it('构建后注入的 style 兄弟对偏移零贡献（N2 回归）', () => {
    document.body.innerHTML = ''
    const main = document.createElement('main')
    const p = document.createElement('p')
    p.append('content text')
    main.appendChild(p)
    document.body.appendChild(main)
    const index = createPageTextIndex(document.body)
    // 构建后注入 style（SPA 常态）：不污染回退求和
    const lateStyle = document.createElement('style')
    lateStyle.textContent = '.late{color:red}'
    main.insertBefore(lateStyle, p)
    const newText = document.createTextNode('appended')
    const span = document.createElement('span')
    span.appendChild(newText)
    main.appendChild(span)
    // 'appended' 真实快照口径偏移 = 12（'content text' 长度；style 文本不计）
    const walkText = span.firstChild as Text
    expect(index.offsetOf(walkText)).toBe(12)
    // 快照只含构建时文本，'appended' 位于快照末尾之外（内容校验改为末端空切片）
    expect(index.fullText).toBe('content text')
    expect(index.fullText.slice(12, 20)).toBe('')
  })

  it('hasDivergentContent：零长差异源（空 style/空注释）判 false，空 shadow root 由显式检查兜底判 true（I1）', () => {
    document.body.innerHTML = ''
    const main = document.createElement('main')
    const emptyStyle = document.createElement('style') // 零文本：两种口径坐标仍严格等值
    const emptyComment = document.createComment('')
    const p = document.createElement('p')
    p.append('clean coordinates')
    main.append(emptyStyle, emptyComment, p)
    document.body.appendChild(main)
    const index = createPageTextIndex(document.body)
    expect(index.hasDivergentContent).toBe(false)

    // shadow 文本与其它差异源长度巧合相抵时长度不变式失效——
    // 显式 el.shadowRoot 检查兜底（此处空 shadow root：长度等值但存在 shadow）
    const host = document.createElement('div')
    host.attachShadow({ mode: 'open' })
    document.body.appendChild(host)
    const shadowIndex = createPageTextIndex(document.body)
    expect(shadowIndex.hasDivergentContent).toBe(true)
  })

  it('script+shadow 长度巧合相抵时显式检测仍判 divergent（CR R3-Nit）', () => {
    document.body.innerHTML = ''
    const host = document.createElement('div')
    const shadow = host.attachShadow({ mode: 'open' })
    shadow.append('shadowy') // 7 字符
    const script = document.createElement('script')
    script.textContent = 'var ab;' // 7 字符（合法 JS，防 jsdom 求值报错），与 shadow 文本等长
    document.body.appendChild(host)
    document.body.appendChild(script)
    const p = document.createElement('p')
    p.append('text')
    document.body.appendChild(p)
    const index = createPageTextIndex(document.body)
    // 长度不变式：script 文本（textContent 计入）与 shadow 文本（textContent 不计）
    // 恰好相抵 → 主判据失效；显式 el.shadowRoot + 过滤标签检测必须兜底
    expect(index.hasDivergentContent).toBe(true)
  })

  it('template 内容两侧口径均零贡献，不构成差异源（CR R1-B1 确认）', () => {
    document.body.innerHTML = ''
    const main = document.createElement('main')
    const tpl = document.createElement('template')
    tpl.innerHTML = '<p>template inner content that should count nowhere</p>'
    const p = document.createElement('p')
    p.append('visible body text')
    main.append(tpl, p)
    document.body.appendChild(main)
    const index = createPageTextIndex(document.body)
    expect(index.hasDivergentContent).toBe(false)
    // 全文只含可见文本；template 内容两种口径（索引过滤遍历 / textContent）均不计
    expect(index.fullText).toBe('visible body text')
    expect((document.body as HTMLElement).textContent).toContain('visible body text')
    const pText = p.firstChild as Text
    expect(index.offsetOf(pText)).toBe(0)
  })

  it('构建后新增容器内嵌 script 时回退长度仍与构建口径一致（CR R1-N1）', () => {
    document.body.innerHTML = ''
    const main = document.createElement('main')
    const p = document.createElement('p')
    p.append('anchor text')
    main.appendChild(p)
    document.body.appendChild(main)
    const index = createPageTextIndex(document.body)
    // 构建后新增容器，内嵌 script/style 与可见文本
    const late = document.createElement('div')
    const lateStyle = document.createElement('style')
    lateStyle.textContent = '.late{color:blue}'
    const lateScript = document.createElement('script')
    lateScript.textContent = 'var x=1'
    const lateP = document.createElement('p')
    lateP.append('late visible')
    late.append(lateStyle, lateScript, lateP)
    main.appendChild(late)
    const lateText = lateP.firstChild as Text
    // 'late visible' 的快照口径偏移 = 11（'anchor text'），内嵌脚本/样式零贡献
    expect(index.offsetOf(lateText)).toBe(11)
    expect(index.fullText).toBe('anchor text')
  })

  it('构建后先增 A 再增 B：B 内文本偏移按 A 的过滤文本长度累计（CR R5-B2 回归）', () => {
    document.body.innerHTML = ''
    const main = document.createElement('main')
    const p = document.createElement('p')
    p.append('anchor text')
    main.appendChild(p)
    document.body.appendChild(main)
    const index = createPageTextIndex(document.body)
    // 构建后先追加 A（4 字符），再追加 B；B 的文本偏移必须按 A 的【字符数】而非节点数累计
    const a = document.createElement('div')
    a.append('aaaa')
    const b = document.createElement('div')
    b.append('bbbb')
    main.append(a, b)
    const bText = b.firstChild as Text
    // 正确：0(anchor main) + 11(p 过滤文本) + 4(A 字符数) = 15；buggy 实现（节点数）给 12
    expect(index.offsetOf(bText)).toBe(15)
    const aText = a.firstChild as Text
    expect(index.offsetOf(aText)).toBe(11)
  })
})
