import { beforeEach, describe, expect, it } from 'vitest'
import { findCandidateElements, invalidateSearchContextCache } from '../logic/search'
import { getAllTextNodes } from '../logic/dom'
import type { Mark } from '../logic/storage'

describe('search logic - recursive traversal', () => {
  beforeEach(() => {
    // SearchContext 为 pass 级缓存（root 引用 + 版本号），直接调用方需自行失效
    invalidateSearchContextCache()
  })

  it('should find text in simple DOM', () => {
    document.body.innerHTML = '<div>Hello World</div>'
    const mark = { text: 'Hello' } as Mark
    const result = findCandidateElements(mark, document.body, 10)

    expect(result.candidates.length).toBeGreaterThan(0)
    expect(result.candidates[0].displayTextSnippet).toBe('Hello')
  })

  it('should find text inside Shadow DOM', () => {
    document.body.innerHTML = '<div id="host"></div>'
    const host = document.getElementById('host')!
    const shadow = host.attachShadow({ mode: 'open' })
    shadow.innerHTML = '<span>Shadow Text</span>'

    const mark = { text: 'Shadow' } as Mark
    const result = findCandidateElements(mark, document.body, 10)

    expect(result.candidates.length).toBe(1)
    expect(result.candidates[0].displayTextSnippet).toBe('Shadow')
  })

  it('should find text spanning multiple text nodes', () => {
    document.body.innerHTML = '<div><span>Hello </span>World</div>'
    const mark = { text: 'Hello World' } as Mark
    const result = findCandidateElements(mark, document.body, 10)

    expect(result.candidates.length).toBe(1)
    expect(result.candidates[0].displayTextSnippet).toBe('Hello World')
  })

  // Level 3 consensus (fuzzy matching) is temporarily disabled.
  it.skip('should find unique candidate even if text has minor changes (fuzzy)', () => {
    // 构造一个受控的上下文
    // 前缀(20字): "12345678901234567890"
    // 文本: "amazing world" -> "amazzing world"
    // 后缀(20字): "09876543210987654321"
    const prefix = '12345678901234567890'
    const suffix = '09876543210987654321'

    document.body.innerHTML = `<div>${prefix}amazzing world${suffix}</div>`

    const mark = {
      id: 'test-id',
      text: 'amazing world',
      surroundingSnippet: `${prefix}amazing world${suffix}`,
    } as Mark

    const result = findCandidateElements(mark, document.body, 10)

    expect(result.ambiguityLevel).toBe('unique')
    expect(result.candidates.length).toBe(1)
    expect(result.candidates[0].similarityScore).toBeGreaterThan(85)
    // 夹逼算法应该精准提取出目标区域的内容
    expect(result.candidates[0].displayTextSnippet).toContain('mazzing world')
  })

  it('should extract text across multiple block elements', () => {
    document.body.innerHTML = '<div id="test"><p>Hello </p><p>World</p></div>'
    const nodes = getAllTextNodes(document.getElementById('test')!)
    const fullText = nodes.map((n: Text) => n.textContent).join('')
    expect(fullText).toBe('Hello World')
  })

  describe('searchContext 脏缓存容错（PR #92 CR2 Blocking #2 语义，spec 2026-12-07 P1-D 重设计）', () => {
    it('高亮替换文本节点后：脏缓存自愈不丢候选，显式失效重建同样正常', () => {
      // 场景：成功应用高亮后，p 内文本全部被 span 包裹——旧 Text 节点
      // 脱离 DOM，span 内是新节点（Rangy applier 的真实 DOM 形态）。
      // P1-D 起"成功即全局失效"被移除：脏候选由 isConnected 检测就地抑制，
      // 全脏时 search 层自动失效重建一次——CR2 Blocking #2 兜底语义
      // （不丢候选）保留，且不再依赖调用方手动失效
      document.body.innerHTML = '<div id="c"><p>target text</p><p>other content</p></div>'
      const mark = { id: 'm1', text: 'target' } as Mark

      // 首次搜索：建立缓存
      expect(findCandidateElements(mark, document.body).candidates.length).toBe(1)

      // 模拟高亮成功应用：旧文本节点被移除出 DOM
      const p = document.querySelector('p')!
      p.innerHTML = '<span class="webext-highlight-m2">target text</span>'
      const spanEl = document.querySelector('.webext-highlight-m2') as HTMLElement

      // 脏缓存自愈：不得抛异常、不得丢失候选，且必须命中重建后的活节点
      const healed = findCandidateElements(mark, document.body)
      expect(healed.candidates.length).toBe(1)
      for (const c of healed.candidates)
        expect(c.candidateElement.isConnected).toBe(true)
      expect(healed.candidates[0].candidateElement.contains(spanEl)).toBe(true)

      // 显式失效重建：恢复正常（调用方手动失效路径保留）
      invalidateSearchContextCache()
      expect(findCandidateElements(mark, document.body).candidates.length).toBe(1)
    })
  })
})
