import { getAllTextNodes } from './dom'

export interface PageTextIndex {
  readonly root: Node
  readonly fullText: string
  readonly textNodes: Text[]
  readonly cumulativeOffsets: number[]
  /** 节点的全局文本偏移；无法定位（detached / 不在 root 子树）返回 -1 */
  offsetOf: (node: Node) => number
}

/** 最小结构类型：兼容 DOM Range 与 rangy RangyRange */
export interface RangeLike {
  startContainer: Node
  startOffset: number
}

/**
 * pass 级全页文本索引（spec 2026-12-07 P1-C）。
 * 一次构建，validateRange/上下文 snippet/domIndex 全部走索引查询，
 * 消除每标记一次的全页字符串物化（MRI 放大器 A2）。
 *
 * 高亮应用会拆分/包裹文本节点：未收录节点经「最近已收录祖先元素锚点 +
 * 局部前驱文本和」回退定位——祖先元素起始偏移在子树内插入 span 时保持稳定，
 * 局部前驱仅涉及标记 span 内的短文本，成本 O(标记局部)。
 */
export function createPageTextIndex(root: Node): PageTextIndex {
  const textNodes = getAllTextNodes(root)
  const fullText = textNodes.map(n => n.textContent || '').join('')
  const cumulativeOffsets: number[] = []
  let currentOffset = 0
  for (const node of textNodes) {
    cumulativeOffsets.push(currentOffset)
    currentOffset += (node.textContent || '').length
  }
  cumulativeOffsets.push(currentOffset)

  const textNodeIndex = new Map<Text, number>()
  textNodes.forEach((n, i) => textNodeIndex.set(n, i))

  // 元素起始偏移：按文档序首次遇到该元素的祖先链时记录（= 其子树内首个文本的全局偏移）
  const elementStart = new Map<Element, number>()
  for (let i = 0; i < textNodes.length; i++) {
    const start = cumulativeOffsets[i]
    let el: Node | null = textNodes[i].parentNode
    while (el && el !== root) {
      if (el.nodeType === Node.ELEMENT_NODE && !elementStart.has(el as Element))
        elementStart.set(el as Element, start)
      el = el.parentNode
    }
  }

  function offsetOf(node: Node): number {
    if (node.nodeType === Node.TEXT_NODE) {
      const direct = textNodeIndex.get(node as Text)
      if (direct !== undefined)
        return cumulativeOffsets[direct]
    }
    // 回退：沿祖先链找锚点（root 锚点起点为 0）
    let prefix = 0
    let cur: Node | null = node
    let parent = cur ? cur.parentNode : null
    while (cur && parent) {
      for (let sib = cur.previousSibling; sib; sib = sib.previousSibling)
        prefix += (sib.textContent || '').length
      const anchor = parent === root ? 0 : elementStart.get(parent as Element)
      if (anchor !== undefined)
        return anchor + prefix
      cur = parent
      parent = cur.parentNode
    }
    return -1
  }

  return { root, fullText, textNodes, cumulativeOffsets, offsetOf }
}

/**
 * Range 起点在索引下的全局偏移。startContainer 为元素时取第 startOffset 个子节点定位。
 * 无法定位返回 -1（调用方回退旧路径）。
 */
export function rangeStartOffsetInIndex(range: RangeLike, index: PageTextIndex): number {
  const { startContainer, startOffset } = range
  if (startContainer.nodeType === Node.TEXT_NODE) {
    const base = index.offsetOf(startContainer)
    return base === -1 ? -1 : base + startOffset
  }
  const child = startContainer.childNodes[startOffset]
  if (child)
    return index.offsetOf(child)
  return index.offsetOf(startContainer)
}
