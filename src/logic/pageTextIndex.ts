import { getAllTextNodes } from './dom'

export interface PageTextIndex {
  readonly root: Node
  /** 构建时刻的全页过滤文本快照；后续 DOM 变更不回写本索引 */
  readonly fullText: string
  readonly textNodes: Text[]
  /** 累计偏移，含尾哨兵条目（length = textNodes.length + 1，供区间拉链），勿与 textNodes 朴素 zip */
  readonly cumulativeOffsets: number[]
  // true = 页面含 script/style/noscript/template 元素、注释节点或 shadow 文本——本索引口径与 legacy textContent 口径存在系统性偏差，调用方必须整体放弃索引口径（不得混用）
  // 注意：本字段为构建时快照；任何读取都会先触发索引构建（懒构建场景下读取即接受 O(page) 成本）
  readonly hasDivergentContent: boolean
  /** 节点的全局文本偏移；无法定位（构建后新建且无法锚定 / 不在 root 子树 / shadow 内部新建）返回 -1；已收录节点 detach 后仍返回快照偏移 */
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

  // 构建口径的元素子树过滤文本总长：先给全部后代元素播种 0（querySelectorAll
  // 不穿 shadow，与 offsetOf 的 -1 边界一致），再沿已收录文本的祖先链累计。
  // 这样构建时存在的 style/script 等被过滤元素计 0，不会污染回退前缀；
  // 构建后新增元素无条目，回退时按实时文本计（其文本映射快照偏移）。
  const elementTextLen = new Map<Element, number>()
  // I1 差异源检测（单趟、廉价）：legacy textContent 含 script/style 等过滤标签
  // 文本与注释、不含 shadow 文本，本索引恰好相反。检测不变式：textContent 长度
  // ≠ fullText 长度 → 存在系统性偏差；shadow 文本与其它差异源长度巧合相抵时
  // 长度不变式失效，由种子循环内的显式 el.shadowRoot 检查兜底。
  // 检测口径的精确性：零长的 script/style/注释对两种口径坐标均零贡献，不构成偏差。
  // template 内容两侧口径均零贡献（walker 不入 .content、textContent 不含 content），不构成差异源。
  // 注释文本在浏览器中计入 textContent（WHATWG：Comment 的 child text content 为其
  // data）、本索引不计——真实页面构成差异源；jsdom 的 textContent 不含注释系其
  // 规范偏离（测试盲区，已另行记录），勿据 jsdom 行为反推本注释有误。
  // Document.textContent 恒为 null（WHATWG），Document 根须取 documentElement 口径；
  // 当前调用方仅传 Element/DocumentFragment（ShadowRoot），此守卫为类型严谨性兜底（CR R2-N4）
  const rootElement = root.nodeType === Node.DOCUMENT_NODE ? (root as Document).documentElement : root
  const containerTextLen = rootElement.textContent?.length ?? 0
  let hasDivergentContent = containerTextLen !== fullText.length
  const allElements = Array.from((root as ParentNode).querySelectorAll('*'))
  for (const el of allElements) {
    elementTextLen.set(el, 0)
    if (el.shadowRoot)
      hasDivergentContent = true
  }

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
    // 回退：沿祖先链找锚点（root 锚点起点为 0）。前缀求和口径：
    // 文本兄弟一律按实时长度（快照锚点 + 实时局部前缀）——splitText 截短后的
    // 已收录原节点用快照长度会多算已移走的部分，live 在不变/截短/增长三情形
    // 均正确或最优；已收录元素 → 子树过滤文本和（含 0 播种）；
    // 构建后新增元素 → 按过滤遍历实时计（其内嵌 script/style 子树零贡献，口径与构建一致）；
    // 注释等非文本节点不计。
    let prefix = 0
    let cur: Node | null = node
    let parent = cur ? cur.parentNode : null
    while (cur && parent) {
      for (let sib = cur.previousSibling; sib; sib = sib.previousSibling) {
        if (sib.nodeType === Node.TEXT_NODE) {
          prefix += (sib.textContent || '').length
        }
        else if (sib.nodeType === Node.ELEMENT_NODE) {
          const tagName = (sib as Element).tagName
          // 构建口径排除的标签（构建后注入同理）：对全文零贡献
          if (['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE'].includes(tagName))
            continue
          prefix += elementTextLen.get(sib as Element) ?? getAllTextNodes(sib).length
        }
      }
      const anchor = parent === root ? 0 : elementStart.get(parent as Element)
      if (anchor !== undefined)
        return anchor + prefix
      cur = parent
      parent = cur.parentNode
    }
    return -1
  }

  return { root, fullText, textNodes, cumulativeOffsets, hasDivergentContent, offsetOf }
}

/**
 * Range 起点在索引下的全局偏移。startContainer 为元素时取第 startOffset 个子节点定位。
 * 无法定位返回 -1（含元素端界 startOffset === childNodes.length、构建后新建且无法锚定的子树等），
 * 调用方须回退 legacy 路径，不可将 -1 落库。已收录节点所在选区不受 detach 影响（快照偏移）。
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
