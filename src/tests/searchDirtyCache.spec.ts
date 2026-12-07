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

  it('部分候选脏时跳过脏的、保留活的，不触发重建', () => {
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
})
