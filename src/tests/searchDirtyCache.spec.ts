import { beforeEach, describe, expect, it } from 'vitest'
import { findCandidateElements, invalidateSearchContextCache } from '../logic/search'

function makeMark(text: string) {
  return {
    id: `mk-${Math.random().toString(36).slice(2, 8)}`,
    url: 'https://example.com',
    text,
    note: '',
    color: '#000',
    rangySerialized: 'invalid',
    createdAt: Date.now(),
  } as any
}

describe('脏缓存容错（P1-D）', () => {
  beforeEach(() => {
    // SearchContext 是 pass 级缓存（root 引用 + 版本号），每个用例即新 pass，
    // 直接调用方需自行失效（与 search.spec.ts 约定一致）
    invalidateSearchContextCache()
    document.body.innerHTML = '<div><p id="a">unique alpha sentence here</p></div><div><p id="b">another beta sentence there</p></div>'
  })

  it('缓存建立后标记文本被 span 包裹（原节点脱离）→ 重搜应失效重建并返回活候选', () => {
    const mark = makeMark('unique alpha sentence here')
    // 第一次搜索：建立缓存
    const first = findCandidateElements(mark, document.documentElement, 10)
    expect(first.candidates.length).toBeGreaterThan(0)

    // 模拟高亮应用：p#a 的文本包进 span（原 Text 节点脱离 DOM，缓存变脏）
    const pa = document.querySelector('#a') as HTMLElement
    const span = document.createElement('span')
    span.textContent = pa.textContent
    pa.textContent = ''
    pa.appendChild(span)

    // 第二次搜索：脏缓存不得产出死候选；全脏时必须重建并重新找到
    const second = findCandidateElements(mark, document.documentElement, 10)
    expect(second.candidates.length).toBeGreaterThan(0)
    for (const c of second.candidates)
      expect(c.candidateElement.isConnected).toBe(true)
    // 重建后的候选应命中新 span 所在区域（候选元素包含包裹 span）
    expect(second.candidates[0].candidateElement.contains(span)).toBe(true)
  })

  it('部分候选脏时仍返回活候选（I1 起脏候选即重建，重建后与跳过等价）', () => {
    // 重复文本两处，其中一处被包裹变脏
    document.body.innerHTML = '<div><p id="a">dup target text</p></div><div><p id="b">dup target text</p></div>'
    const pb = document.querySelector('#b') as HTMLElement
    const span = document.createElement('span')
    span.textContent = pb.textContent
    pb.textContent = ''
    pb.appendChild(span)

    const mark = makeMark('dup target text')
    // 先建立干净缓存
    findCandidateElements(mark, document.documentElement, 10)
    // 再让 p#a 的原节点脱离（p#b 区域在缓存中仍活）
    const pa = document.querySelector('#a') as HTMLElement
    const spanA = document.createElement('span')
    spanA.textContent = pa.textContent
    pa.textContent = ''
    pa.appendChild(spanA)

    const result = findCandidateElements(mark, document.documentElement, 10)
    expect(result.candidates.length).toBeGreaterThan(0)
    for (const c of result.candidates)
      expect(c.candidateElement.isConnected).toBe(true)
  })

  it('部分脏也触发重建：脏重复候选不得把 multiple 裁决翻转为 unique（I1 回归）', () => {
    // 两处相同文本（中间隔一段无关文本使 surroundingSnippet 去重键不同），
    // 缓存建立后一处被包裹（脏）；重建后两处活候选都应出现 → multiple
    document.body.innerHTML = '<div><p id="a">dup target text</p></div><div><p id="sep">separator filler content</p></div><div><p id="b">dup target text</p></div>'
    const mark = makeMark('dup target text')
    findCandidateElements(mark, document.documentElement, 10)
    const pa = document.querySelector('#a') as HTMLElement
    const spanA = document.createElement('span')
    spanA.textContent = pa.textContent
    pa.textContent = ''
    pa.appendChild(spanA)
    const result = findCandidateElements(mark, document.documentElement, 10)
    // 重建后两处活候选均在 → ambiguityLevel 'multiple'（无 clear winner 时不误自动恢复）
    expect(result.candidates.length).toBe(2)
    expect(result.ambiguityLevel).toBe('multiple')
  })

  it('缓存外新文本节点使 LCA 首节点 -1：计脏并重建不静默丢候选（I3 回归）', () => {
    document.body.innerHTML = '<div><p id="a">target sentence here</p></div>'
    const mark = makeMark('target sentence here')
    findCandidateElements(mark, document.documentElement, 10)
    // 缓存建立后，在 p#a 内最前面插入一个缓存中不存在的新文本节点：
    // 原标记文本节点仍连接（isConnected 检测不触发），但 LCA 的首文本节点
    // 变为缓存外新节点 → indexOf -1。修复前该路径静默丢弃且不重建
    const pa = document.querySelector('#a') as HTMLElement
    pa.insertBefore(document.createTextNode('NEW '), pa.firstChild)
    const result = findCandidateElements(mark, document.documentElement, 10)
    expect(result.candidates.length).toBeGreaterThan(0)
    expect(result.candidates[0].candidateElement.isConnected).toBe(true)
  })

  it('dirtySuppressed 跨根/跨策略不重复计数（M1）——通过全脏重建行为间接锚定', () => {
    // 该用例锚定：产生脏候选时重建后行为正确（重建次数由 retry-once 实现保证，
    // 计数器未导出，此处不直接断言次数；上界测试见 searchRebuildBound.spec.ts）
    document.body.innerHTML = '<div><p id="a">alpha one text</p></div><div><p id="b">beta two text</p></div>'
    const mark = makeMark('alpha one text')
    findCandidateElements(mark, document.documentElement, 10)
    const pa = document.querySelector('#a') as HTMLElement
    const spanA = document.createElement('span')
    spanA.textContent = pa.textContent
    pa.textContent = ''
    pa.appendChild(spanA)
    const result = findCandidateElements(mark, document.documentElement, 10)
    expect(result.candidates.length).toBeGreaterThan(0)
    expect(result.candidates[0].candidateElement.contains(spanA)).toBe(true)
  })
})
