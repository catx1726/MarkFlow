/**
 * 标记搜索 algorithm (Mark Search Algorithm)
 *
 * 本模块实现了网页标记的模糊搜索与恢复机制。
 */

import type { Mark } from './storage'
import { calculateSimilarity, findCommonAncestor, getAllTextNodes } from './dom'
import { createPageTextIndex } from './pageTextIndex'

/**
 * 搜索算法阈值配置
 */
const SEARCH_CONFIG = {
  MIN_SIMILARITY_AUTO_RESTORE: 85, // 提高自动恢复门槛
  AUTO_RESTORE_MIN_SCORE: 95,
  AUTO_RESTORE_SCORE_MARGIN: 20,
  MIN_DISAMBIGUATION_SCORE: 45, // 相似度低于此值的候选者将被忽略，防止“幽灵弹窗”
  DEFAULT_LOOK_RANGE: 150,
  MIN_REGEX_LENGTH: 5,
  ANCHOR_SIZE: 8,
  ANCHOR_COUNT: 24, // 增加锚点数量覆盖长选区
  CONSENSUS_CLUSTER_SIZE: 50,
}

export interface Candidate {
  id: string
  originalMarkId: string
  originalMarkText: string
  candidateElement: HTMLElement
  displayTitle?: string
  /** 必须为 fullText 原始子串（restorer 的位置漂移守卫依赖严格相等，CR R4-B3/R5-N5） */
  displayTextSnippet: string
  displayContext: string
  surroundingSnippet: string
  similarityScore?: number
  contextScore?: number // 新增：上下文匹配得分，用于区分重复文字
  matchIndex: number
  matchLength: number
}

export type AmbiguityLevel = 'none' | 'unique' | 'multiple'

export interface SearchContext {
  root: Node
  textNodes: Text[]
  fullText: string
  structureBoundaries: { index: number, end: number, text: string, type: string }[]
  cumulativeOffsets: number[]
}

export interface SearchStrategy {
  readonly name: string
  execute: (mark: Mark, context: SearchContext) => Candidate[]
  /** 本轮 execute 中因涉及已脱离节点而被抑制的候选数（P1-D 脏缓存容错，供重搜决策读取） */
  dirtySuppressed?: number
}

// --- Strategies ---

class ExactMatchStrategy implements SearchStrategy {
  readonly name = 'ExactMatch'
  dirtySuppressed = 0
  execute(mark: Mark, context: SearchContext): Candidate[] {
    const { fullText } = context
    const candidates: Candidate[] = []
    let mIdx = fullText.indexOf(mark.text)
    while (mIdx !== -1) {
      const { candidate, dirty } = createCandidate(mark, mIdx, mark.text.length, context)
      if (dirty)
        this.dirtySuppressed++
      if (candidate) {
        candidate.similarityScore = 100
        candidates.push(candidate)
      }
      // 候选数封顶 10（收集满即停，与 Regex 策略对齐）：
      // 防重复文本页面候选爆炸（issue #91 B2，PR #92 CR3 Nit 2）
      if (candidates.length >= 10)
        break
      mIdx = fullText.indexOf(mark.text, mIdx + 1)
    }
    return candidates
  }
}

class RegexMatchStrategy implements SearchStrategy {
  readonly name = 'RegexMatch'
  dirtySuppressed = 0
  execute(mark: Mark, context: SearchContext): Candidate[] {
    const { fullText } = context
    const normalize = (s: string) => s.replace(/[\s\u200B]+/g, ' ').trim()
    const nMark = normalize(mark.text)
    if (nMark.length <= SEARCH_CONFIG.MIN_REGEX_LENGTH)
      return []
    const candidates: Candidate[] = []
    // 空白量词限界 {0,10}：防长文本非匹配时的回溯爆炸（issue #91 B3）
    const regexSource = nMark.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '[\\s\\u200b]{0,10}')
    try {
      const regex = new RegExp(regexSource, 'g')
      let match = regex.exec(fullText)
      while (match !== null) {
        const { candidate, dirty } = createCandidate(mark, match.index, match[0].length, context)
        if (dirty)
          this.dirtySuppressed++
        if (candidate) {
          candidate.similarityScore = 98
          candidates.push(candidate)
        }
        if (candidates.length >= 10)
          break
        match = regex.exec(fullText)
      }
    }
    catch {}
    return candidates
  }
}

export class ConsensusMatchStrategy implements SearchStrategy {
  readonly name = 'ConsensusMatch'
  execute(mark: Mark, context: SearchContext): Candidate[] {
    if (!mark.surroundingSnippet)
      return []
    const anchorManager = new ConsensusAnchorManager(mark.surroundingSnippet, mark.text)
    const suggestedRange = anchorManager.suggestRange(context.fullText)
    if (!suggestedRange)
      return []

    const aligner = new LocalAligner(mark.text, context)
    const alignedRange = aligner.refineBoundary(suggestedRange.start, suggestedRange.end)

    // 核心优化：如果模糊匹配分数过低，直接放弃该候选者，避免干扰歧义判断
    const actualText = context.fullText.substring(alignedRange.start, alignedRange.end)
    if (alignedRange.score < SEARCH_CONFIG.MIN_DISAMBIGUATION_SCORE) {
      // eslint-disable-next-line no-console -- [WebMarker-Search] 为线上排障诊断日志
      console.log(`[WebMarker-Search] L3 Match rejected: score too low (${alignedRange.score.toFixed(1)}%)`)
      return []
    }

    const { candidate } = createCandidate(mark, alignedRange.start, alignedRange.end - alignedRange.start, context)
    if (candidate) {
      candidate.similarityScore = alignedRange.score
      candidate.displayTextSnippet = actualText
      // eslint-disable-next-line no-console -- [WebMarker-Search] 为线上排障诊断日志
      console.log(`[WebMarker-Search] L3 Match: "${actualText.substring(0, 30)}..." (Sim: ${alignedRange.score.toFixed(1)}%)`)
      return [candidate]
    }
    return []
  }
}

// --- Components ---

export class ConsensusAnchorManager {
  private markStartInSnippet: number
  constructor(private snippet: string, private markText: string) {
    this.markStartInSnippet = this.calculateMarkStartInSnippet()
  }

  suggestRange(fullText: string): { start: number, end: number } | null {
    const anchors = this.extractAnchors()
    const startVotes: { val: number, weight: number }[] = []
    const endVotes: { val: number, weight: number }[] = []
    void (this.markStartInSnippet + this.markText.length)

    for (const anchor of anchors) {
      const matches = this.findBestMatches(anchor.text, fullText)
      for (const mIdx of matches) {
        startVotes.push({ val: mIdx - anchor.relStart, weight: anchor.weight })
        endVotes.push({ val: mIdx - anchor.relEnd, weight: anchor.weight })
      }
    }

    const bestStart = this.findBestCluster(startVotes)
    const bestEnd = this.findBestCluster(endVotes)

    if (bestStart !== null && bestEnd !== null && bestEnd > bestStart) {
      return { start: bestStart, end: bestEnd }
    }
    return bestStart !== null ? { start: bestStart, end: bestStart + this.markText.length } : null
  }

  private findBestCluster(votes: { val: number, weight: number }[]): number | null {
    if (votes.length === 0)
      return null
    votes.sort((a, b) => a.val - b.val)
    let maxWeight = 0
    let bestVal = votes[0].val
    for (let i = 0; i < votes.length; i++) {
      let weight = 0
      let j = i
      while (j < votes.length && votes[j].val - votes[i].val <= SEARCH_CONFIG.CONSENSUS_CLUSTER_SIZE) {
        weight += votes[j].weight
        j++
      }
      if (weight > maxWeight) {
        maxWeight = weight
        const cluster = votes.slice(i, j)
        bestVal = cluster.sort((a, b) => b.weight - a.weight)[0].val
      }
    }
    return maxWeight >= 2 ? bestVal : null
  }

  private calculateMarkStartInSnippet(): number {
    const idx = this.snippet.indexOf(this.markText)
    if (idx !== -1)
      return idx
    const norm = (s: string) => s.replace(/\s+/g, ' ').trim()
    const nIdx = norm(this.snippet).indexOf(norm(this.markText))
    return nIdx !== -1 ? Math.floor((nIdx / norm(this.snippet).length) * this.snippet.length) : Math.floor((this.snippet.length - this.markText.length) / 2)
  }

  private extractAnchors() {
    const { ANCHOR_SIZE, ANCHOR_COUNT } = SEARCH_CONFIG
    const anchors = []
    const markEndInSnippet = this.markStartInSnippet + this.markText.length
    for (let i = 0; i < ANCHOR_COUNT; i++) {
      const pos = Math.floor((this.snippet.length - ANCHOR_SIZE) * (i / (ANCHOR_COUNT - 1)))
      const txt = this.snippet.substring(pos, pos + ANCHOR_SIZE)
      if (txt.trim().length >= 3) {
        const isInternal = pos >= this.markStartInSnippet && (pos + ANCHOR_SIZE) <= markEndInSnippet
        anchors.push({
          text: txt,
          relStart: pos - this.markStartInSnippet,
          relEnd: pos - markEndInSnippet,
          weight: isInternal ? 20 : 1,
        })
      }
    }
    return anchors
  }

  private findBestMatches(target: string, fullText: string): number[] {
    const matches: number[] = []
    const source = target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s*')
    try {
      const regex = new RegExp(source, 'g')
      let m = regex.exec(fullText)
      while (m !== null && matches.length < 5) {
        matches.push(m.index)
        m = regex.exec(fullText)
      }
    }
    catch {}
    return matches
  }
}

export class LocalAligner {
  constructor(private markText: string, private context: SearchContext) {}
  refineBoundary(suggestedStart: number, suggestedEnd: number): { start: number, end: number, score: number } {
    const { fullText } = this.context
    let bestSim = 0
    let finalStart = Math.max(0, suggestedStart)
    let finalEnd = Math.max(0, suggestedEnd)

    const startMin = Math.max(0, suggestedStart - 40)
    const startMax = Math.min(fullText.length, suggestedStart + 40)
    const endMin = Math.max(finalStart + 1, suggestedEnd - 40)
    const endMax = Math.min(fullText.length, suggestedEnd + 40)

    // 预处理（issue #91 B4）：仅保留标记未包含的结构边界并按起点排序，
    // 将热循环内的 O(B) some() 扫描降为二分 + 单调前进指针
    const excluded = this.context.structureBoundaries
      .filter(b => !this.markText.includes(b.text))
      .sort((a, b) => a.index - b.index)
    // prefixMaxEnd[k] = 前 k+1 个未包含边界的最大 end（fill(-1) 显式初始值）
    const prefixMaxEnd: number[] = Array.from({ length: excluded.length }, () => -1)
    let runningMax = -1
    for (let k = 0; k < excluded.length; k++) {
      if (excluded[k].end > runningMax)
        runningMax = excluded[k].end
      prefixMaxEnd[k] = runningMax
    }
    // 二分：最后一个 index < i 的未包含边界位置
    const lastBefore = (i: number): number => {
      let lo = 0
      let hi = excluded.length - 1
      let ans = -1
      while (lo <= hi) {
        const mid = (lo + hi) >> 1
        if (excluded[mid].index < i) {
          ans = mid
          lo = mid + 1
        }
        else {
          hi = mid - 1
        }
      }
      return ans
    }
    // 二分：第一个 index > i 的未包含边界位置
    const firstAfter = (i: number): number => {
      let lo = 0
      let hi = excluded.length - 1
      let ans = excluded.length
      while (lo <= hi) {
        const mid = (lo + hi) >> 1
        if (excluded[mid].index > i) {
          ans = mid
          hi = mid - 1
        }
        else {
          lo = mid + 1
        }
      }
      return ans
    }
    // 起点检查：i 严格位于某未包含边界的 (index, end) 内 → 跨结构起始，跳过
    const isBadStart = (i: number): boolean => {
      const k = lastBefore(i)
      return k !== -1 && prefixMaxEnd[k] > i
    }

    for (let i = startMin; i < startMax; i++) {
      if (isBadStart(i))
        continue

      // 跨界检查滑窗：p 单调前进，[startP, p) 即落入 (i, j) 的未包含边界
      const startP = firstAfter(i)
      let p = startP
      for (let j = endMin; j < endMax; j++) {
        while (p < excluded.length && excluded[p].index < j)
          p++
        // 核心约束：如果原本标记中不包含特定的块级标签内容，则不应跨越新出现的块级边界
        if (p > startP)
          continue

        const sub = fullText.substring(i, j)
        const sim = calculateSimilarity(sub, this.markText)
        const lengthRatio = Math.min(sub.length, this.markText.length) / Math.max(sub.length, this.markText.length)
        const weightedSim = sim * (0.8 + 0.2 * lengthRatio)

        if (weightedSim > bestSim) {
          bestSim = weightedSim
          finalStart = i
          finalEnd = j
        }
        if (sim === 100 && lengthRatio > 0.98)
          break
      }
      if (bestSim > 99)
        break
    }
    // Trim
    while (finalStart < finalEnd && /\s/.test(fullText[finalStart]) && !/\s/.test(this.markText[0] || '')) finalStart++
    while (finalEnd > finalStart && /\s/.test(fullText[finalEnd - 1]) && !/\s/.test(this.markText[this.markText.length - 1] || '')) finalEnd--
    return { start: finalStart, end: finalEnd, score: bestSim }
  }
}

// --- Dispatcher & Utils ---

/**
 * SearchContext pass 级缓存：同一恢复批次内多个标记、多根重搜复用同一份
 * 全文/结构边界，避免每标记重复 O(N) 全页遍历（issue #91 B1/B5）。
 * 失效时机由调用方控制（restoreHighlights 入口 + applyMarksTwoPhases Phase 2 前）。
 *
 * 内存行为（PR #92 CR Blocking #3 设计决策）：version 不匹配时同 root 条目
 * 覆盖写（旧 fullText 立即可回收）；已从 DOM 移除的 root 条目依赖 WeakMap
 * 语义随节点引用 GC 回收；document.documentElement 等常驻 root 始终只保留
 * 最新一份，不会累积。
 *
 * 缓存脏化与容错（PR #92 CR2 Blocking #2，经对照实验证实；spec 2026-12-07
 * P1-D 重设计）：context.textNodes 持有的是 Text 节点引用。Rangy 高亮会
 * split/移除原文本节点并在 span 内创建新节点——textContent 拼接（fullText）
 * 虽不变，但旧节点已脱离 DOM：findCommonAncestor 对脱离节点返回 null，直接
 * 导致 createCandidate 抛 TypeError（而非仅丢失候选）。因此不再"成功即全局
 * 失效"：脏候选由 createCandidate 的 isConnected 检测就地抑制；仅当某次
 * 搜索的全部候选均因脏被抑制时，findCandidateElementsInRoots 才失效缓存
 * 重建一次（宁多建一次 context 不丢候选）。连续成功链与失败链（不修改
 * DOM）的缓存复用收益均完整保留。
 */
let searchCacheVersion = 0
const searchContextCache = new WeakMap<Node, { version: number, context: SearchContext }>()

/** 使所有已缓存的 SearchContext 失效（新 pass 或 DOM 已被高亮修改时调用） */
export function invalidateSearchContextCache(): void {
  searchCacheVersion++
}

function getSearchContext(root: Node): SearchContext {
  const cached = searchContextCache.get(root)
  if (cached && cached.version === searchCacheVersion)
    return cached.context
  const context = createSearchContext(root)
  searchContextCache.set(root, { version: searchCacheVersion, context })
  return context
}

export function findCandidateElements(mark: Mark, searchRoot: Node, _extLen: number = 10): { ambiguityLevel: AmbiguityLevel, candidates: Candidate[] } {
  return findCandidateElementsInRoots(mark, [searchRoot], _extLen)
}

/**
 * 在多个搜索根（如增量恢复的新增子树）中查找标记候选。
 * 各根独立执行策略（context 按根缓存去重），候选聚合后统一去重与歧义裁决。
 *
 * ExactMatch 的提前终止是「该根内」语义（PR #92 CR3 Blocking #2 设计说明）：
 * 跨根候选有意累积而非替换——不同根的 Exact(100)/Regex(98) 候选统一进入
 * resolveAmbiguity 按分数与上下文优选，丢弃先序根的模糊候选反而可能丢失
 * 真实位置（后序根的精确命中可能是巧合重复文本）。单根场景与原
 * findCandidateElements 行为完全一致（ExactMatch 为首个策略，无先序累积）。
 */
export function findCandidateElementsInRoots(mark: Mark, roots: Node[], _extLen: number = 10): { ambiguityLevel: AmbiguityLevel, candidates: Candidate[] } {
  // eslint-disable-next-line no-console -- [WebMarker-Search] 为线上排障诊断日志（issue #91 的标志性观测点）
  console.log(`[WebMarker-Search] Searching ID: ${mark.id}`)

  const runStrategies = (searchRoots: Node[]): { candidates: Candidate[], dirtySuppressed: number } => {
    const strategies: SearchStrategy[] = [new ExactMatchStrategy(), new RegexMatchStrategy()]
    const collected: Candidate[] = []
    let dirtySuppressed = 0
    for (const root of searchRoots) {
      const context = getSearchContext(root)
      for (const strategy of strategies) {
        // per-execute 增量（审查 M1）：dirtySuppressed 是实例累计值，跨根循环
        // 直接累加会重复计数
        const before = strategy.dirtySuppressed ?? 0
        const results = strategy.execute(mark, context)
        dirtySuppressed += (strategy.dirtySuppressed ?? 0) - before
        if (results.length > 0) {
          collected.push(...results)
          if (strategy.name === 'ExactMatch')
            break
        }
      }
    }
    return { candidates: collected, dirtySuppressed }
  }

  let { candidates, dirtySuppressed } = runStrategies(roots)
  // P1-D：脏候选过滤。dirtySuppressed > 0 即失效重建（无论是否有幸存候选）：
  // 部分脏时仅用幸存候选裁决会让 resolveAmbiguity 看到残缺集合——重复文本场景
  // 可能把 multiple 翻转成 unique 造成误自动恢复（审查 I1）。
  // 成本：非重叠成功链 dirtySuppressed===0 不触发重建（P1-D 收益保留），
  // 仅重叠/重复标记的 pass 多付一次重建（宁多建一次 context 不丢/不误判候选）。
  candidates = candidates.filter(c => c.candidateElement?.isConnected)
  if (dirtySuppressed > 0) {
    invalidateSearchContextCache()
    const retry = runStrategies(roots)
    candidates = retry.candidates.filter(c => c.candidateElement?.isConnected)
    // retry-once 上界（CR R5-B3）：重建后仍全脏（病态 DOM：RAF 窗口内第三方持续变更）
    // 不二次重建——防重建风暴，下个 pass 入口失效自愈；此处打点保证病态场景可观测
    if (retry.candidates.length === 0 && (retry.dirtySuppressed ?? 0) > 0) {
      console.warn(`[WebMarker-Search] Rebuild still all-dirty for ${mark.id}, degraded to legacy pass (rebuild bound = 1/pass)`)
    }
  }
  // 去重键含 surroundingSnippet（绝对位置周边文本）：不同容器中相同文本+相同相对位置
  // 的候选是合法的歧义双候选，不应被 innerHTML-matchIndex 误合并（issue #91 A1 场景）
  const uniqueCandidates = Array.from(new Map(candidates.map(c => [`${c.candidateElement.innerHTML}-${c.matchIndex}-${c.surroundingSnippet}`, c])).values())
  uniqueCandidates.sort((a, b) => (b.similarityScore || 0) - (a.similarityScore || 0))
  return resolveAmbiguity(uniqueCandidates)
}

function resolveAmbiguity(candidates: Candidate[]): { ambiguityLevel: AmbiguityLevel, candidates: Candidate[] } {
  // 核心修复：过滤掉相似度过低的“垃圾匹配”，避免在内容未加载时弹出确认框
  const validCandidates = candidates.filter(c => (c.similarityScore || 0) >= SEARCH_CONFIG.MIN_DISAMBIGUATION_SCORE)

  if (validCandidates.length === 0)
    return { ambiguityLevel: 'none', candidates: [] }

  // [上下文优选逻辑] 即使有多个文本相同的项，通过上下文匹配度来打破僵局
  if (validCandidates.length > 1) {
    const sortedByContext = [...validCandidates].sort((a, b) => (b.contextScore || 0) - (a.contextScore || 0))
    const best = sortedByContext[0]
    const second = sortedByContext[1]

    // 如果第一名的上下文匹配度极高（>85%），且显著高于第二名（领先20分以上），则自动胜出
    if ((best.contextScore || 0) > 85 && ((best.contextScore || 0) - (second.contextScore || 0) > 20)) {
      // eslint-disable-next-line no-console -- [WebMarker-Search] 为线上排障诊断日志
      console.log(`[WebMarker-Search] Context-based tie-break success. Winner Score: ${best.contextScore}%`)
      return { ambiguityLevel: 'unique', candidates: [best] }
    }
  }

  if (validCandidates.length === 1) {
    const isHighConf = (validCandidates[0].similarityScore || 0) >= SEARCH_CONFIG.MIN_SIMILARITY_AUTO_RESTORE
    return { ambiguityLevel: isHighConf ? 'unique' : 'multiple', candidates: validCandidates }
  }

  const [best, second] = validCandidates
  const bestScore = best.similarityScore || 0
  const secondScore = second.similarityScore || 0
  const hasClearWinner = bestScore >= SEARCH_CONFIG.AUTO_RESTORE_MIN_SCORE && (bestScore - secondScore) > SEARCH_CONFIG.AUTO_RESTORE_SCORE_MARGIN
  return { ambiguityLevel: hasClearWinner ? 'unique' : 'multiple', candidates: validCandidates }
}

function createSearchContext(searchRoot: Node): SearchContext {
  // P1-C：全文/偏移索引统一由 PageTextIndex 构建（与 restorer 共享实现，spec 2026-12-07）
  const index = createPageTextIndex(searchRoot)
  const { textNodes, fullText, cumulativeOffsets } = index
  // Map 索引替代 Array.indexOf：O(E×N) → O(N)（issue #91 B1）
  const nodeIndex = new Map<Text, number>()
  textNodes.forEach((n, i) => nodeIndex.set(n, i))
  const structureBoundaries: { index: number, end: number, text: string, type: string }[] = []
  if (searchRoot instanceof HTMLElement || searchRoot instanceof ShadowRoot) {
    const elements = (searchRoot as HTMLElement).querySelectorAll('h1, h2, h3, h4, h5, h6, div, p, li, section, article')
    elements.forEach((el) => {
      const txt = el.textContent?.trim()
      if (txt && txt.length > 2) {
        const elNodes = getAllTextNodes(el)
        if (elNodes.length > 0) {
          const first = nodeIndex.get(elNodes[0])
          const last = nodeIndex.get(elNodes[elNodes.length - 1])
          if (first !== undefined && last !== undefined)
            structureBoundaries.push({ index: cumulativeOffsets[first], end: cumulativeOffsets[last + 1], text: txt.substring(0, 20), type: el.tagName })
        }
      }
    })
  }
  return { root: searchRoot, textNodes, fullText, structureBoundaries, cumulativeOffsets }
}

function findNearestBlockContainer(node: Node): HTMLElement | null {
  let current = node.nodeType === Node.ELEMENT_NODE ? (node as HTMLElement) : node.parentElement
  while (current) {
    const style = window.getComputedStyle(current)
    if (['block', 'list-item', 'flex', 'grid'].includes(style.display) || style.display.startsWith('table'))
      return current
    current = current.parentElement
  }
  return null
}

function findTextNodeIndex(charIndex: number, cumulativeOffsets: number[]): number {
  let low = 0
  let high = cumulativeOffsets.length - 2
  while (low <= high) {
    const mid = Math.floor((low + high) / 2)
    if (charIndex >= cumulativeOffsets[mid] && charIndex < cumulativeOffsets[mid + 1])
      return mid
    if (charIndex < cumulativeOffsets[mid])
      high = mid - 1
    else
      low = mid + 1
  }
  return -1
}

interface CandidateResult {
  candidate: Candidate | null
  /** 候选被抑制是否因涉及已脱离节点（缓存脏，spec 2026-12-07 P1-D） */
  dirty: boolean
}

function createCandidate(mark: Mark, matchIndex: number, matchLength: number, context: SearchContext): CandidateResult {
  const clampedIdx = Math.max(0, matchIndex)
  const { textNodes, fullText, cumulativeOffsets } = context
  const matchEnd = clampedIdx + matchLength
  const startNodeIdx = findTextNodeIndex(clampedIdx, cumulativeOffsets)
  const endNodeIdx = findTextNodeIndex(matchEnd - 1, cumulativeOffsets)
  // findTextNodeIndex 未命中非陈旧信号（审查 I3 审计结论）：匹配索引源自缓存
  // fullText 自身（indexOf/regex），按构造必落在 cumulativeOffsets 表内；
  // -1 仅在空 root（本无可选）时可达，保持 dirty:false 不触发重建
  if (startNodeIdx === -1 || endNodeIdx === -1)
    return { candidate: null, dirty: false }
  const involvedNodes = textNodes.slice(startNodeIdx, endNodeIdx + 1)
  if (involvedNodes.length === 0)
    return { candidate: null, dirty: false }
  // P1-D：缓存中的节点可能已被高亮应用拆分/移除——涉及任一脱离节点即脏候选，
  // 抑制而不产出错误候选（findCommonAncestor 对脱离节点会退化为 body 级垃圾候选）
  if (involvedNodes.some(n => !n.isConnected))
    return { candidate: null, dirty: true }
  const lca = findCommonAncestor(involvedNodes)
  const lcaTextNodes = getAllTextNodes(lca)
  const firstTextNodeOfLca = lcaTextNodes[0]
  const firstTextNodeIdxInGlobal = textNodes.indexOf(firstTextNodeOfLca)
  if (firstTextNodeIdxInGlobal === -1)
    return { candidate: null, dirty: true } // LCA 首文本节点不在缓存=缓存陈旧信号（审查 I3），计入重建门
  const lcaStartPos = cumulativeOffsets[firstTextNodeIdxInGlobal]
  const lcaRelIdx = clampedIdx - lcaStartPos
  // 陈旧内容校验（v0.10.0 真机回归修复）：isConnected 抓不到「connected-but-stale」——
  // 同段落前序标记的高亮 span 会让 LCA 落到 span 上，而 matchIndex（= clampedIdx −
  // lcaStartPos）仍基于旧枚举偏移，容器与偏移错位导致 applyPreciseHighlight 越界
  // 返回 null（每段落第 2+ 个标记全部失败，见 repro-v100-failures.spec.ts）。
  // 以 LCA 的 live 文本（lcaTextNodes 本轮已算出，零额外遍历）在 [lcaRelIdx, +matchLength)
  // 区间与 fullText 切片比对：失配即候选与 live DOM 错位 → dirty → 走既有重建自愈。
  // fresh 上下文下两者同源恒相等，无误判。
  const lcaLiveText = lcaTextNodes.map(n => n.textContent || '').join('')
  if (lcaLiveText.substring(lcaRelIdx, lcaRelIdx + matchLength) !== fullText.substring(clampedIdx, matchEnd))
    return { candidate: null, dirty: true }

  // 精准提取当前候选位置的物理上下文
  const contextLength = 25
  const start = Math.max(0, clampedIdx - contextLength)
  const end = Math.min(fullText.length, matchEnd + contextLength)
  const surroundingSnippet = fullText.substring(start, end)

  // [核心修复] 计算此候选位置的上下文匹配得分
  const contextScore = mark.surroundingSnippet
    ? calculateSimilarity(surroundingSnippet, mark.surroundingSnippet)
    : 0

  const blockContainer = findNearestBlockContainer(involvedNodes[0])
  let richContext = blockContainer ? (blockContainer.textContent?.trim() || '') : surroundingSnippet
  if (richContext.length < matchLength)
    richContext = surroundingSnippet
  return {
    candidate: {
      id: `${mark.id}-${clampedIdx}-${Math.random().toString(36).substring(2, 7)}`,
      originalMarkId: mark.id,
      originalMarkText: mark.text,
      candidateElement: lca,
      displayTitle: mark.contextTitle,
      displayTextSnippet: fullText.substring(clampedIdx, matchEnd),
      displayContext: richContext,
      surroundingSnippet,
      matchIndex: clampedIdx - lcaStartPos,
      matchLength,
      contextScore,
    },
    dirty: false,
  }
}
