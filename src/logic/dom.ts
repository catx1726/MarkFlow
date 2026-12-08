/**
 * # DOM 工具类 (DOM Utility Classes)
 *
 * 本模块采用类封装模式组织 DOM 操作逻辑，提供 Shadow DOM 穿透、
 * 高亮物理操作及 URL 规范化等功能。
 * 核心设计原则是 **Shadow DOM 穿透能力**。
 */

import rangy from 'rangy/lib/rangy-core'
import { type TextOffsetSource, rangeStartOffsetInIndex } from './textOffset'
import { t } from '~/logic/i18n'

/**
 * 上下文快路径所需的完整索引契约（CR R3-B1）：TextOffsetSource 定位原语之上，
 * 补充差异源与根兼容性门槛字段。本地结构化声明避免 dom.ts 反向 import
 * pageTextIndex（循环依赖），PageTextIndex 天然满足本接口。
 */
interface ContextCapableIndex extends TextOffsetSource {
  readonly hasDivergentContent: boolean
  readonly root: Node
}

/**
 * [DOMScanner] 负责 DOM 树的递归遍历与查询
 */
export class DOMScanner {
  /**
   * 递归穿透 Shadow DOM，查找第一个匹配选择器的元素。
   */
  static querySelectorDeep(selector: string, root: Document | ShadowRoot = document): Element | null {
    const found = root.querySelector(selector)
    if (found)
      return found

    const allElements = root.querySelectorAll('*')
    for (const element of Array.from(allElements)) {
      if (element.shadowRoot) {
        const foundInShadow = DOMScanner.querySelectorDeep(selector, element.shadowRoot)
        if (foundInShadow)
          return foundInShadow
      }
    }
    return null
  }

  /**
   * 递归穿透 Shadow DOM，查找所有匹配选择器的元素。
   */
  static querySelectorAllDeep(selector: string, root: Document | ShadowRoot = document): Element[] {
    let results: Element[] = []
    root.querySelectorAll(selector).forEach(el => results.push(el))
    const allElements = root.querySelectorAll('*')
    for (const element of Array.from(allElements)) {
      if (element.shadowRoot)
        results = results.concat(DOMScanner.querySelectorAllDeep(selector, element.shadowRoot))
    }
    return results
  }

  /**
   * 获取指定节点下的所有文本节点（包含 Shadow DOM）
   */
  static getAllTextNodes(root: Node): Text[] {
    const nodes: Text[] = []
    const stack: Node[] = [root]

    while (stack.length > 0) {
      const node = stack.pop()!
      if (node.nodeType === Node.TEXT_NODE) {
        nodes.push(node as Text)
      }
      else if (node.nodeType === Node.ELEMENT_NODE) {
        const tagName = (node as Element).tagName
        if (['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE'].includes(tagName))
          continue

        if ((node as HTMLElement).shadowRoot) {
          const shadowNodes = (node as HTMLElement).shadowRoot!.childNodes
          for (let i = shadowNodes.length - 1; i >= 0; i--) {
            stack.push(shadowNodes[i])
          }
        }
        const childNodes = node.childNodes
        for (let i = childNodes.length - 1; i >= 0; i--) {
          stack.push(childNodes[i])
        }
      }
      else {
        const childNodes = node.childNodes
        for (let i = childNodes.length - 1; i >= 0; i--) {
          stack.push(childNodes[i])
        }
      }
    }
    return nodes
  }

  /**
   * 精准计算选区在容器文本中的偏移量
   */
  static calculatePreciseOffset(range: rangy.RangyRange, container: Node): number {
    try {
      const preRange = range.cloneRange()
      preRange.selectNodeContents(container)
      preRange.setEnd(range.startContainer, range.startOffset)
      return preRange.toString().length
    }
    catch (e) {
      console.warn('[DOMScanner] Failed to calculate precise offset, falling back to indexOf', e)
      return (container.textContent || '').indexOf(range.toString())
    }
  }
}

/**
 * [DOMSelector] 负责元素身份识别与定位
 */
export class DOMSelector {
  /**
   * 为给定元素生成可复现的 CSS 选择器。
   */
  static getElementSelector(el: Element): string {
    if (!el || !(el instanceof Element))
      return ''
    if (el.id) {
      const escapedId = (typeof CSS !== 'undefined' && CSS.escape) ? CSS.escape(el.id) : el.id
      return `#${escapedId}`
    }
    const path: string[] = []
    let current: Element | null = el
    while (current) {
      const selector = current.tagName.toLowerCase()
      if (selector === 'body') {
        path.unshift(selector)
        break
      }
      const parentNode: HTMLElement | null = current.parentElement
      if (!parentNode) {
        path.unshift(selector)
        break
      }
      const siblings = Array.from(parentNode.children).filter((child: any) => (child as Element).tagName === current!.tagName)
      if (siblings.length > 1) {
        const index = siblings.indexOf(current) + 1
        path.unshift(`${selector}:nth-of-type(${index})`)
      }
      else {
        path.unshift(selector)
      }
      current = parentNode
    }
    return path.join(' > ')
  }

  /**
   * 寻找一组节点的最小公共祖先 (LCA)
   */
  static findCommonAncestor(nodes: Node[]): HTMLElement {
    if (nodes.length === 0)
      return document.body
    if (nodes.length === 1)
      return (nodes[0].nodeType === Node.ELEMENT_NODE ? nodes[0] : nodes[0].parentElement) as HTMLElement

    const contain = (parent: Node, child: Node) => {
      let curr: Node | null = child
      while (curr) {
        if (curr === parent)
          return true
        curr = curr.parentNode
      }
      return false
    }

    let lca = (nodes[0].nodeType === Node.ELEMENT_NODE ? nodes[0] : nodes[0].parentElement) as HTMLElement
    for (let i = 1; i < nodes.length; i++) {
      while (lca && !contain(lca, nodes[i])) {
        lca = lca.parentElement as HTMLElement
      }
    }
    return lca || (document.body as HTMLElement)
  }

  /**
   * 从元素中提取标记 ID
   */
  static getMarkIdFromElement(element: HTMLElement): string | null {
    const highlightClass = Array.from(element.classList).find(c => c.startsWith('webext-highlight-'))
    return highlightClass ? highlightClass.replace('webext-highlight-', '') : null
  }
}

/**
 * [Highlighter] 负责高亮的物理操作
 */
export class Highlighter {
  /**
   * 在容器中精确应用高亮
   */
  static applyPreciseHighlight(
    container: HTMLElement,
    textToFind: string,
    applier: rangy.RangyClassApplier,
    preferredOffset: number,
  ): { range: rangy.RangyRange, actualText: string } | null {
    const textNodes = DOMScanner.getAllTextNodes(container)
    let currentLen = 0
    let startNode: Text | null = null
    let startOffset = 0
    let endNode: Text | null = null
    let endOffset = 0

    for (const node of textNodes) {
      const nodeLen = (node.textContent || '').length
      if (!startNode && preferredOffset < currentLen + nodeLen) {
        startNode = node
        startOffset = preferredOffset - currentLen
      }
      if (startNode && preferredOffset + textToFind.length <= currentLen + nodeLen) {
        endNode = node
        endOffset = (preferredOffset + textToFind.length) - currentLen
        break
      }
      currentLen += nodeLen
    }

    if (startNode && endNode) {
      const range = (rangy as any).createRange ? (rangy as any).createRange() : (startNode.ownerDocument as any).createRange()
      range.setStart(startNode, startOffset)
      range.setEnd(endNode, endOffset)
      applier.applyToRange(range)
      return { range, actualText: range.toString() }
    }
    return null
  }

  /**
   * 剔除 DOM 树中的高亮标签，保留内容
   */
  static stripHighlights(root: Node): void {
    const isElement = root.nodeType === Node.ELEMENT_NODE
    const isFragment = root.nodeType === Node.DOCUMENT_FRAGMENT_NODE
    const nodes = (isElement || isFragment) ? (root as any).querySelectorAll('span[class*="webext-highlight-"]') : []

    const process = (el: Element) => {
      if (Array.from(el.classList).some(c => c.startsWith('webext-highlight-'))) {
        const parent = el.parentNode
        if (parent) {
          while (el.firstChild) {
            parent.insertBefore(el.firstChild, el)
          }
          parent.removeChild(el)
        }
      }
    }

    if (nodes.length > 0) {
      for (let i = nodes.length - 1; i >= 0; i--) {
        process(nodes[i])
      }
    }
    if (isElement)
      process(root as Element)
  }

  /**
   * 获取高亮选区的上下文（最近的上级标题）。
   * @param range rangy 选区
   * @param index 可选 pass 级文本索引：提供且兼容时 surroundingSnippet 走索引快路径，
   *              避免每标记一次全页文本物化（spec 2026-12-07 P1-C）；-1/根不兼容自动回退 legacy。
   *              索引快路径带内容校验（失配回退 legacy），与 restorer 持久化校验同口径。
   */
  static getHighlightContext(range: rangy.RangyRange, index?: ContextCapableIndex): {
    contextTitle: string
    contextSelector: string
    contextLevel: number
    contextOrder: number
    surroundingSnippet: string
  } {
    const startNode = range.startContainer
    const startElement = (startNode.nodeType === Node.ELEMENT_NODE ? startNode : startNode.parentNode) as HTMLElement | null
    const allHeadings = Array.from(DOMScanner.querySelectorAllDeep('h1, h2, h3, h4, h5, h6'))
    let lastHeadingBeforeSelection: HTMLElement | null = null

    for (const heading of allHeadings) {
      const headingEl = heading as HTMLElement
      if (startElement && headingEl.compareDocumentPosition(startElement) & Node.DOCUMENT_POSITION_FOLLOWING)
        lastHeadingBeforeSelection = headingEl
      else
        break
    }

    const root = startNode.getRootNode()
    const container = (root instanceof ShadowRoot) ? root : document.body

    const contextLength = 20
    const rangeText = range.toString()
    let surroundingSnippet = ''

    // P1-C 索引快路径：light DOM + body/documentElement 根索引 → O(局部) 定位，
    // 消除每标记全页字符串物化（MRI 放大器 A2）；差异源页面（I1）坐标口径系统性
    // 偏差，必须整体回退 legacy，不得混用两种口径；-1 或根不兼容同样回退
    const indexCompatible = !!index
      && !index.hasDivergentContent
      && !(root instanceof ShadowRoot)
      && (index.root === document.body || index.root === document.documentElement)
    if (index && indexCompatible) {
      const anchor = rangeStartOffsetInIndex(range as any, index)
      // 内容校验（CR R4-B3）：anchor 相对快照可能漂移（pass 内第三方文本增长/收缩
      // 使 live 前缀偏移），快路径切片前先验证 range 文本与快照一致——
      // 与 restorer domIndex 路径的 verified 检查同口径，失配回退 legacy
      if (anchor !== -1 && index.fullText.substring(anchor, anchor + rangeText.length) === rangeText) {
        const start = Math.max(0, anchor - contextLength)
        const end = Math.min(index.fullText.length, anchor + rangeText.length + contextLength)
        surroundingSnippet = index.fullText.substring(start, end)
        if (lastHeadingBeforeSelection) {
          const heading = lastHeadingBeforeSelection
          const level = Number.parseInt(heading.tagName.toLowerCase().replace('h', ''), 10)
          return {
            contextTitle: heading.textContent?.trim() || t('common.untitledSection'),
            contextSelector: DOMSelector.getElementSelector(heading),
            contextLevel: level,
            contextOrder: allHeadings.indexOf(heading),
            surroundingSnippet,
          }
        }
        return {
          contextTitle: t('common.uncategorizedNotes'),
          contextSelector: 'body',
          contextLevel: 7,
          contextOrder: -1,
          surroundingSnippet,
        }
      }
    }

    // Legacy 回退：无索引 / 根不兼容（Shadow DOM）/ 索引定位失败
    const idx = DOMScanner.calculatePreciseOffset(range, container)
    const containerText = container.textContent || ''

    if (idx !== -1) {
      const start = Math.max(0, idx - contextLength)
      const end = Math.min(containerText.length, idx + rangeText.length + contextLength)
      surroundingSnippet = containerText.substring(start, end)
    }

    if (lastHeadingBeforeSelection) {
      const heading = lastHeadingBeforeSelection
      const level = Number.parseInt(heading.tagName.toLowerCase().replace('h', ''), 10)
      return {
        contextTitle: heading.textContent?.trim() || t('common.untitledSection'),
        contextSelector: DOMSelector.getElementSelector(heading),
        contextLevel: level,
        contextOrder: allHeadings.indexOf(heading),
        surroundingSnippet,
      }
    }

    return {
      contextTitle: t('common.uncategorizedNotes'),
      contextSelector: 'body',
      contextLevel: 7,
      contextOrder: -1,
      surroundingSnippet,
    }
  }

  /**
   * 获取页面最高 z-index
   */
  static getMaxZIndex(): number {
    let maxZIndex = 0
    const elements = document.querySelectorAll('body > *')
    elements.forEach((el) => {
      const style = window.getComputedStyle(el)
      if (style.zIndex !== 'auto' && style.position !== 'static') {
        const zIndex = Number.parseInt(style.zIndex, 10)
        if (!Number.isNaN(zIndex))
          maxZIndex = Math.max(maxZIndex, zIndex)
      }
    })
    return Math.max(maxZIndex, 1000)
  }
}

/**
 * [URLNormalizer] 负责 URL 规范化 (OCP 合规)
 */
export class URLNormalizer {
  private static readonly DEFAULT_TRACKING_PARAMS = [
    'vd_source',
    'spm_id_from',
    'from_source',
    'from',
    'utm_source',
    'utm_medium',
    'utm_campaign',
    'utm_term',
    'utm_content',
  ]

  /**
   * 获取当前页面的规范化 URL。
   * 支持通过 customParams 扩展排除列表。
   */
  static getCanonicalUrl(customParams: string[] = []): string {
    const url = new URL(window.location.href)
    url.hash = ''

    const paramsToRemove = [...URLNormalizer.DEFAULT_TRACKING_PARAMS, ...customParams]
    paramsToRemove.forEach(param => url.searchParams.delete(param))

    let canonical = url.origin + url.pathname
    if (canonical.length > 1 && canonical.endsWith('/'))
      canonical = canonical.slice(0, -1)

    return canonical + url.search
  }
}

/**
 * [TextAnalyzer] 负责文本算法 (Dice's Coefficient)
 */
export class TextAnalyzer {
  /**
   * 极度清洗文本，移除所有不可见字符、控制字符及零宽字符
   */
  static cleanText(str: string): string {
    return str
      .replace(/[\u200B-\u200D\uFEFF]/g, '') // 移除零宽字符
      // eslint-disable-next-line no-control-regex -- 有意匹配并移除控制字符
      .replace(/[\x00-\x1F\x7F-\x9F]/g, '') // 移除控制字符
      .replace(/\s+/g, '') // 移除所有空白
      .toLowerCase()
  }

  /**
   * 计算两个字符串的相似度 (0-100)
   */
  static calculateSimilarity(str1: string, str2: string): number {
    const s1 = TextAnalyzer.cleanText(str1)
    const s2 = TextAnalyzer.cleanText(str2)

    if (s1 === s2)
      return 100
    if (!s1 || !s2)
      return 0

    if (s1.length < 2 || s2.length < 2) {
      const longer = s1.length > s2.length ? s1 : s2
      const shorter = s1.length > s2.length ? s2 : s1
      let matches = 0
      for (const char of shorter) {
        if (longer.includes(char))
          matches++
      }
      return Math.round((matches / longer.length) * 100)
    }

    const bigrams1 = new Set<string>()
    for (let i = 0; i < s1.length - 1; i++)
      bigrams1.add(s1.substring(i, i + 2))

    const bigrams2 = new Set<string>()
    for (let i = 0; i < s2.length - 1; i++)
      bigrams2.add(s2.substring(i, i + 2))

    let intersection = 0
    for (const bigram of bigrams1) {
      if (bigrams2.has(bigram))
        intersection++
    }
    return Math.round((2 * intersection) / (bigrams1.size + bigrams2.size) * 100)
  }
}

// --- 向下兼容导出 ---
/** @deprecated Use TextAnalyzer.calculateSimilarity */
export const calculateSimilarity = TextAnalyzer.calculateSimilarity
/** @deprecated Use DOMScanner.querySelectorDeep */
export const querySelectorDeep = DOMScanner.querySelectorDeep
/** @deprecated Use DOMScanner.querySelectorAllDeep */
export const querySelectorAllDeep = DOMScanner.querySelectorAllDeep
/** @deprecated Use DOMScanner.getAllTextNodes */
export const getAllTextNodes = DOMScanner.getAllTextNodes
/** @deprecated Use DOMSelector.getElementSelector */
export const getElementSelector = DOMSelector.getElementSelector
/** @deprecated Use DOMSelector.findCommonAncestor */
export const findCommonAncestor = DOMSelector.findCommonAncestor
/** @deprecated Use DOMSelector.getMarkIdFromElement */
export const getMarkIdFromElement = DOMSelector.getMarkIdFromElement
/** @deprecated Use Highlighter.applyPreciseHighlight */
export const applyPreciseHighlight = Highlighter.applyPreciseHighlight
/** @deprecated Use Highlighter.stripHighlights */
export const stripHighlights = Highlighter.stripHighlights
/** @deprecated Use Highlighter.getHighlightContext */
export const getHighlightContext = Highlighter.getHighlightContext
/** @deprecated Use Highlighter.getMaxZIndex */
export const getMaxZIndex = Highlighter.getMaxZIndex
/** @deprecated Use URLNormalizer.getCanonicalUrl */
export const getCanonicalUrlForMark = URLNormalizer.getCanonicalUrl
