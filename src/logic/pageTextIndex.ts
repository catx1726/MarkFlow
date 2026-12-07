import { getAllTextNodes } from './dom'

export interface PageTextIndex {
  readonly root: Node
  /** 构建时刻的全页过滤文本快照；后续 DOM 变更不回写本索引 */
  readonly fullText: string
  readonly textNodes: Text[]
  /** 累计偏移，含尾哨兵条目（length = textNodes.length + 1，供区间拉链），勿与 textNodes 朴素 zip */
  readonly cumulativeOffsets: number[]
  /** 节点的全局文本偏移；无法定位（detached / 不在 root 子树 / shadow 内新节点）返回 -1 */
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
 * 快照语义契约：offsetOf 返回的是「构建时刻」的全局偏移——构建后被拆分/detach
 * 的节点仍保有构建时偏移，构建后新增节点按「快照锚点 + 实时局部前缀」定位。
 * 因此索引偏移不可单独作为持久化依据：调用方（Task 5）对每个落库的偏移必须
 * 做内容校验（如 validateRange 的相似度比对）。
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

  // 已收录文本节点的快照长度：回退前缀求和必须与构建过滤口径一致
  const indexedTextLen = new Map<Node, number>()
  textNodes.forEach(n => indexedTextLen.set(n, (n.textContent || '').length))

  // 构建口径的元素子树过滤文本总长：先给全部后代元素播种 0（querySelectorAll
  // 不穿 shadow，与 offsetOf 的 -1 边界一致），再沿已收录文本的祖先链累计。
  // 这样构建时存在的 style/script 等被过滤元素计 0，不会污染回退前缀；
  // 构建后新增元素无条目，回退时按实时文本计（其文本映射快照偏移）。
  const elementTextLen = new Map<Element, number>()
  const allElements = Array.from((root as ParentNode).querySelectorAll('*'))
  for (const el of allElements)
    elementTextLen.set(el, 0)

  // 元素起始偏移：按文档序首次遇到该元素的祖先链时记录（= 其子树内首个文本的全局偏移）
  const elementStart = new Map<Element, number>()
  for (let i = 0; i < textNodes.length; i++) {
    const start = cumulativeOffsets[i]
    const len = (textNodes[i].textContent || '').length
    let el: Node | null = textNodes[i].parentNode
    while (el && el !== root) {
      if (el.nodeType === Node.ELEMENT_NODE) {
        const elEl = el as Element
        if (!elementStart.has(elEl))
          elementStart.set(elEl, start)
        elementTextLen.set(elEl, (elementTextLen.get(elEl) || 0) + len)
      }
      el = el.parentNode
    }
  }

  function offsetOf(node: Node): number {
    if (node.nodeType === Node.TEXT_NODE) {
      const direct = textNodeIndex.get(node as Text)
      if (direct !== undefined)
        return cumulativeOffsets[direct]
    }
    if (node.nodeType === Node.ELEMENT_NODE) {
      const own = elementStart.get(node as Element)
      if (own !== undefined)
        return own
    }
    // 回退：沿祖先链找锚点（root 锚点起点为 0）。前缀求和三口径：
    // 已收录文本 → 快照长度；已收录元素 → 子树过滤文本和（含 0 播种）；
    // 构建后新增文本/元素 → 实时 textContent；注释等非文本节点不计。
    let prefix = 0
    let cur: Node | null = node
    let parent = cur ? cur.parentNode : null
    while (cur && parent) {
      for (let sib = cur.previousSibling; sib; sib = sib.previousSibling) {
        if (sib.nodeType === Node.TEXT_NODE)
          prefix += indexedTextLen.get(sib as Text) ?? (sib.textContent || '').length
        else if (sib.nodeType === Node.ELEMENT_NODE)
          prefix += elementTextLen.get(sib as Element) ?? (sib.textContent || '').length
      }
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
 * 无法定位返回 -1（含元素端界 startOffset === childNodes.length、detached 子树等），
 * 调用方须回退 legacy 路径，不可将 -1 落库。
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
  // 元素端界等子节点缺失场景：返回 -1 交由调用方回退 legacy 路径，
  // 绝不返回容器起始偏移这类静默错误的值
  return -1
}
