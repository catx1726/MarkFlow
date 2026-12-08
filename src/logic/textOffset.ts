/**
 * 文本偏移定位原语（spec 2026-12-07 P1-C）。
 * 独立无依赖叶子模块：dom.ts 与 pageTextIndex.ts 存在反向依赖（pageTextIndex 需要
 * getAllTextNodes），本模块抽离 RangeLike/rangeStartOffsetInIndex 使 dom.ts 只依赖
 * 叶子，彻底消除 dom ↔ pageTextIndex 循环（CR R3-B1）。
 */

/** 最小结构类型：兼容 DOM Range 与 rangy RangyRange */
export interface RangeLike {
  startContainer: Node
  startOffset: number
}

/** 结构化最小接口：任何提供 fullText + offsetOf 的索引（如 PageTextIndex）均可传入 */
export interface TextOffsetSource {
  readonly fullText: string
  offsetOf: (node: Node) => number
}

/**
 * Range 起点在索引下的全局偏移。startContainer 为元素时取第 startOffset 个子节点定位。
 * 无法定位返回 -1（含元素端界 startOffset === childNodes.length、构建后新建且无法锚定的子树等），
 * 调用方须回退 legacy 路径，不可将 -1 落库。已收录节点所在选区不受 detach 影响（快照偏移）。
 */
export function rangeStartOffsetInIndex(range: RangeLike, index: TextOffsetSource): number {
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
