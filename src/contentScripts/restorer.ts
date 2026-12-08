import { sendMessage } from 'webext-bridge/content-script'
import rangy from 'rangy/lib/rangy-core'
import type { HighlightStateManager } from './state'
import { jumpHistory } from './jumpHistory'
import type { Mark } from '~/logic/storage'
import { FLASH_COLOR, highlightDefaultStyle } from '~/logic/config'
import { settings } from '~/logic/settings'
import {
  DOMScanner,
  applyPreciseHighlight,
  calculateSimilarity,
  getCanonicalUrlForMark,
  getElementSelector,
  getHighlightContext,
  querySelectorAllDeep,
  querySelectorDeep,
  stripHighlights,
} from '~/logic/dom'
import { type Candidate, findCandidateElements, findCandidateElementsInRoots, invalidateSearchContextCache } from '~/logic/search'
import type { MarkBatchUpdate } from '~/logic/markBatch'
import { type PageTextIndex, createPageTextIndex } from '~/logic/pageTextIndex'
import { rangeStartOffsetInIndex } from '~/logic/textOffset'

const L1_SIMILARITY_THRESHOLD = 95
const CONTEXT_SIMILARITY_THRESHOLD = 80
const L3_SIMILARITY_THRESHOLD = 75

/**
 * 采集并报告高亮恢复失败的元数据。
 */
function reportRestoreFailure(mark: Mark, reason: string, detail?: any) {
  sendMessage('report-error', {
    message: `[Highlight Failure] ${reason}`,
    stack: JSON.stringify({
      markId: mark.id,
      url: window.location.href,
      text: mark.text.substring(0, 50),
      detail,
    }, null, 2),
    type: 'content',
  }, 'background').catch(() => {})
}

export class HighlightRestorer {
  /**
   * 已完成恢复的 URL。当本页所有标记均已恢复时记录，配合 restorationCompletedAt
   * 实现 monitor 触发的 restoreHighlights 早退，避免无限滚动场景下每 300ms 重复
   * 消息往返与 Shadow DOM 查询。
   */
  private restorationCompleteUrl: string | null = null
  private restorationCompletedAt = 0

  /**
   * 已完成 title 回填的 URL(每会话每 URL 仅尝试一次)。
   * 旧数据自愈:历史标记可能缺 title(Revert 窗口期 / 可选字段),
   * 页面重访时用当前 document.title 补写,侧边栏网页标题随之恢复。
   */
  private titleBackfilledUrls = new Set<string>()

  /**
   * 恢复完成后的重验间隔。超过此间隔放行一次完整 pass，以捕获虚拟列表回收导致的
   * 已恢复标记丢失（与现有 3s 失败冷却同量级）。
   */
  private static readonly REVALIDATE_INTERVAL_MS = 5000

  constructor(
    private state: HighlightStateManager,
  ) {}

  /**
   * 恢复当前页面的高亮标记。
   * @param scopeRoots 增量恢复范围（仅搜索这些子树）。提供时绕过 5s 完成态早退；
   *                   但若全量重验窗已过期则自动升级为全量 pass，以兜底虚拟列表回收等场景。
   */
  async restoreHighlights(scopeRoots?: Element[]): Promise<Candidate[]> {
    if (this.state.isRestoring)
      return this.state.ambiguousMarksQueue.value

    const canonicalUrl = getCanonicalUrlForMark()
    const withinRevalidateWindow
      = this.restorationCompleteUrl === canonicalUrl
      && Date.now() - this.restorationCompletedAt < HighlightRestorer.REVALIDATE_INTERVAL_MS
    // 全量触发 + 窗内 → 早退（monitor 在无限滚动场景下的主要节流点）
    if (!scopeRoots && withinRevalidateWindow)
      return this.state.ambiguousMarksQueue.value
    // 增量触发 + 窗外/首次 → 升级全量；空数组归一化为全量（CR3 Nit 3）
    if (scopeRoots && !withinRevalidateWindow)
      scopeRoots = undefined
    if (scopeRoots && scopeRoots.length === 0)
      scopeRoots = undefined

    invalidateSearchContextCache()
    this.state.isRestoring = true
    try {
      const marks = await sendMessage('get-marks-for-url', { url: canonicalUrl }, 'background')
      if (!marks || marks.length === 0) {
        this.markRestorationComplete(canonicalUrl)
        return this.state.ambiguousMarksQueue.value
      }

      this.backfillMissingTitles(canonicalUrl, marks)

      const now = Date.now()
      const marksToRestore = marks.filter((mark) => {
        if (this.state.restoredMarkIds.has(mark.id)) {
          if (querySelectorDeep(`.webext-highlight-${mark.id}`))
            return false
          this.state.restoredMarkIds.delete(mark.id)
        }
        const cooldown = this.state.failedRestoreCooldowns.get(mark.id)
        if (cooldown && now < cooldown)
          return false
        return true
      })

      // 策略调整：使用升序排列（从文档开头向末尾恢复）
      // 配合两阶段恢复逻辑，可以确保顶部内容第一时间出现，且不会因为底部搜索耗时而阻塞
      marksToRestore.sort((a, b) => {
        if (a.domIndex !== undefined && b.domIndex !== undefined)
          return a.domIndex - b.domIndex
        return a.createdAt - b.createdAt
      })

      if (marksToRestore.length > 0) {
        await this.applyMarksTwoPhases(marksToRestore, scopeRoots)
      }
      else {
        // 所有标记均已恢复或冷却中 → 进入完成态，启用早退节流。
        // 失败标记在冷却期内，故失败页同样能进入完成态（issue #91 修复）。
        this.markRestorationComplete(canonicalUrl)
      }

      return this.state.ambiguousMarksQueue.value
    }
    finally {
      this.state.isRestoring = false
    }
  }

  /**
   * 标记当前 URL 的恢复已完成，启用 monitor 触发的早退节流。
   */
  private markRestorationComplete(url: string): void {
    this.restorationCompleteUrl = url
    this.restorationCompletedAt = Date.now()
  }

  /**
   * 缺 title 的未删除标记补写当前网页标题。幂等:不覆盖已有标题;
   * document.title 为空时跳过;fire-and-forget,失败不影响恢复主流程。
   */
  private backfillMissingTitles(url: string, marks: Mark[]): void {
    if (this.titleBackfilledUrls.has(url))
      return
    this.titleBackfilledUrls.add(url)
    const currentTitle = document.title
    if (!currentTitle)
      return
    for (const mark of marks) {
      if (!mark.title && !mark.deletedAt) {
        sendMessage('update-mark-details', { id: mark.id, url, title: currentTitle }, 'background').catch(() => {})
      }
    }
  }

  private async applyMarksTwoPhases(marks: Mark[], scopeRoots?: Element[]) {
    const failedMarks: Mark[] = []
    // P0-A 批量写合并：pass 内所有 storage 更新收集后一次性提交，消除每标记 1-2 次整库 JSON 写（MRI 放大器 A3，spec 2026-12-07 P0-A）
    const pendingUpdates = new Map<string, MarkBatchUpdate>()
    // P1-C：pass 级文本索引懒构建——首个消费者（validateRange 上下文计算/domIndex）触发，
    // contentSim<95 快速失败的 pass 零成本。根恒为 body；hasDivergentContent=false 时
    // 索引口径与 legacy textContent 口径严格等值（差异源已整体回退 legacy）。
    // 用对象包装而非裸闭包变量：thunk 需跨方法边界（validateRange/restoreBySearch）
    // 读取最新构建结果，对象引用使共享状态显式可见
    const indexRef: { current: PageTextIndex | null } = { current: null }
    const ensureIndex = (): PageTextIndex => {
      if (!indexRef.current)
        indexRef.current = createPageTextIndex(document.body)
      return indexRef.current
    }

    // 第一阶段：快速路径 (Path Only) - 极速尝试 Rangy 路径，不进行任何耗时的搜索
    for (const mark of marks) {
      const applier = rangy.createClassApplier(`webext-highlight-${mark.id}`, {
        elementTagName: 'span',
        elementAttributes: { style: highlightDefaultStyle(mark.color, settings.value.highlightHeight) },
      })
      const root = this.getDeserializationRoot(mark)
      if (!root) {
        failedMarks.push(mark)
        continue
      }

      try {
        const range = rangy.deserializeRange(mark.rangySerialized, root, document)
        if (range && this.validateRange(range, mark, ensureIndex)) {
          applier.applyToRange(range)
          this.state.markRestored(mark.id)
          this.state.removeFromAmbiguousQueue(mark.id)
          continue
        }
      }
      catch {
        // 路径失效，静默处理，留待第二阶段
      }
      failedMarks.push(mark)
    }

    // 防御性缓存失效（PR #92 CR3 Blocking #3）：当前时序下 Phase2 首次
    // 搜索才构建 context（晚于 Phase1 全部 DOM 修改），本就干净；此调用
    // 为零成本兜底，防止未来重构将 context 构建提前到 Phase1 之前。
    invalidateSearchContextCache()

    // 第二阶段：回退路径 (Search Fallback) - 处理失效的标记
    // 异步执行，且通过 requestAnimationFrame 避免长任务阻塞 UI
    // 增量模式下仅搜索 scopeRoots 子树（O(新增) 而非 O(全页)，issue #91）
    // 快照当前已恢复的 ID，避免循环过程中状态变化导致重复处理
    const restoredSnapshot = new Set(this.state.restoredMarkIds)
    const marksToSearch = failedMarks.filter(m => !restoredSnapshot.has(m.id))

    try {
      for (let i = 0; i < marksToSearch.length; i++) {
        const mark = marksToSearch[i]
        // 双重检查：循环过程中可能被其他路径恢复
        if (this.state.restoredMarkIds.has(mark.id))
          continue

        // 增量模式不穿透 Shadow DOM（MutationObserver 不观察 shadow root 内部变更）：
        // shadow 标记直接跳过整轮兜底——不搜索、不写冷却、不上报 restoreFailedAt
        // （未尝试 ≠ 失败），由全量重验兜底（PR #92 CR Blocking #2）
        if (scopeRoots && mark.shadowHostSelector)
          continue

        const success = await this.restoreBySearch(mark, scopeRoots, pendingUpdates, ensureIndex)
        if (!success) {
          pendingUpdates.set(mark.id, {
            id: mark.id,
            url: mark.url,
            updates: { restoreFailedAt: Date.now() },
          })
        }

        // 每处理两个标记让出一次主线程，确保页面交互流畅
        if (i % 2 === 0)
          await new Promise(resolve => requestAnimationFrame(resolve))
      }
    }
    finally {
      // 单次批量提交（原为每标记 1-2 次消息 + 整库写）。
      // finally：中途异常也冲正已累积更新，避免整批丢失（PR 审查 Important #1）。
      // 注意批量语义：页面卸载时未冲正的更新会丢失，属有意取舍（自愈：下个 pass 重搜重写）。
      if (pendingUpdates.size > 0) {
        try {
          await sendMessage('update-marks-batch', { updates: Array.from(pendingUpdates.values()) }, 'background')
        }
        catch (error) {
          console.error('[HighlightRestorer] Batch update failed:', error)
        }
      }
    }
  }

  private validateRange(range: rangy.RangyRange, mark: Mark, ensureIndex: () => PageTextIndex): boolean {
    const rangeText = range.toString().trim()
    const markText = mark.text.trim()
    const contentSim = calculateSimilarity(rangeText, markText)

    if (contentSim < L1_SIMILARITY_THRESHOLD)
      return false

    if (mark.surroundingSnippet) {
      const currentContext = getHighlightContext(range, ensureIndex())
      const contextSim = calculateSimilarity(currentContext.surroundingSnippet, mark.surroundingSnippet)
      if (contextSim < CONTEXT_SIMILARITY_THRESHOLD)
        return false
    }
    return true
  }

  private getDeserializationRoot(mark: Mark): Node | undefined {
    if (!mark.shadowHostSelector)
      return document.documentElement
    let host: Element | null = null
    if (mark.shadowHostSelector.includes('|>>>|')) {
      const chain = mark.shadowHostSelector.split('|>>>|')
      let currentRoot: Document | ShadowRoot = document
      for (const selector of chain) {
        host = currentRoot.querySelector(selector)
        if (host && host.shadowRoot)
          currentRoot = host.shadowRoot
        else return undefined
      }
    }
    else {
      host = querySelectorDeep(mark.shadowHostSelector)
    }
    return (host && host.shadowRoot) ? host.shadowRoot : undefined
  }

  /**
   * 搜索兜底恢复。所有失败路径统一写入冷却（含指数退避），确保任何失败
   * 都不会在下一个防抖周期被重复搜索（issue #91 三重节流失效修复）。
   * @param mark 待恢复的标记
   * @param scopeRoots 增量搜索范围；缺省为全页（含 shadow 标记的 shadow root）
   */
  private async restoreBySearch(
    mark: Mark,
    scopeRoots: Element[] | undefined,
    pendingUpdates: Map<string, MarkBatchUpdate>,
    ensureIndex: () => PageTextIndex,
  ): Promise<boolean> {
    const applier = rangy.createClassApplier(`webext-highlight-${mark.id}`, {
      elementTagName: 'span',
      elementAttributes: { style: highlightDefaultStyle(mark.color, settings.value.highlightHeight) },
    })
    const deserializationRoot = this.getDeserializationRoot(mark)

    if (mark.shadowHostSelector && !deserializationRoot) {
      console.warn(`[HighlightRestorer] Shadow host not found for ${mark.id}, skipping search fallback.`)
      reportRestoreFailure(mark, 'Shadow host missing', { selector: mark.shadowHostSelector })
      // 结构性未就绪（SPA 尚未挂载 shadow DOM）≠ 内容性失败：重试成本仅一次
      // querySelector，走固定 3s 冷且不累积退避（PR #92 CR2 Blocking #1）
      this.state.markTransientFailure(mark.id)
      return false
    }

    // 增量模式不穿透 Shadow DOM（MutationObserver 不观察 shadow root 内部变更），
    // shadow 标记交由全量重验兜底：不搜索也不写冷却
    if (scopeRoots && mark.shadowHostSelector)
      return false

    console.warn(`[HighlightRestorer] Path failed for ${mark.id}, falling back to search.`)
    let { ambiguityLevel, candidates }
      = scopeRoots
        ? findCandidateElementsInRoots(mark, scopeRoots, 10)
        : findCandidateElements(mark, deserializationRoot || document.documentElement, 10)

    if (candidates.length === 0 && !scopeRoots && deserializationRoot && deserializationRoot !== document.documentElement) {
      const globalResult = findCandidateElements(mark, document.documentElement, 10)
      ambiguityLevel = globalResult.ambiguityLevel
      candidates = globalResult.candidates
    }

    if (ambiguityLevel === 'unique' && candidates.length === 1) {
      const candidate = candidates[0]
      const similarity = mark.surroundingSnippet
        ? calculateSimilarity(candidate.surroundingSnippet, mark.surroundingSnippet)
        : 100

      if (similarity >= L3_SIMILARITY_THRESHOLD) {
        const rangeResult = applyPreciseHighlight(
          candidate.candidateElement,
          candidate.displayTextSnippet,
          applier,
          candidate.matchIndex,
        )
        if (rangeResult) {
          const { range, actualText } = rangeResult
          // P1-D 事后校验（审查 I2/R3-B3）：上下文缓存可能已陈旧（RAF 让出窗口内的第三方
          // DOM 变更），实际应用文本必须与候选片段一致，否则按应用失败处理——
          // 不持久化错误位置（ui.ts 弹窗流程存在同类预存风险面，不在本修复范围）。
          // displayTextSnippet 对两种在用策略均为 fullText 原始子串（Regex 归一化仅
          // 作用于匹配模式，match[0] 消费的仍是原文），与 actualText 同为同序 UTF-16
          // 文本遍历——位置正确时严格相等；不等即位置漂移，fail-closed 不落库。
          // 未来新增策略必须保持「displayTextSnippet = fullText 原始子串」契约，
          // 否则本守卫会误杀。
          // 口径确认（CR R4-B2）：actualText = range.toString() 无任何 trim/归一化
          // （&nbsp;/连续空白原样保留），与 snippet 原始子串切片同口径；含空白差异
          // 页面的真机验证由 PR Test Plan 第 5 项覆盖
          if (actualText !== candidate.displayTextSnippet) {
            reportRestoreFailure(mark, 'Apply position mismatch', { expected: candidate.displayTextSnippet.substring(0, 30), actual: actualText.substring(0, 30) })
            this.state.markFailed(mark.id)
            return false
          }
          const passIndex = ensureIndex()
          this.state.markRestored(mark.id)
          this.state.removeFromAmbiguousQueue(mark.id)

          const root = candidate.candidateElement.getRootNode()
          const newSerialized = rangy.serializeRange(range, true, root instanceof ShadowRoot ? root : undefined)
          const { contextTitle, contextSelector, contextLevel, contextOrder, surroundingSnippet } = getHighlightContext(range, passIndex)
          let shadowHostSelector: string | undefined
          if (root instanceof ShadowRoot) {
            const chain: string[] = []
            let currRoot: Node = root
            while (currRoot instanceof ShadowRoot) {
              chain.unshift(getElementSelector(currRoot.host))
              currRoot = currRoot.host.getRootNode()
            }
            shadowHostSelector = chain.join('|>>>|')
          }
          const content = range.cloneContents()
          stripHighlights(content)
          const tempDiv = document.createElement('div')
          tempDiv.appendChild(content)
          const actualHtml = content.constructor === DocumentFragment ? tempDiv.innerHTML : range.toString()

          // P0-A：位置未变且无需清除失败标记 → 跳过写库（无 DOM 位置变化不落盘）
          const positionChanged = newSerialized !== mark.rangySerialized
          const hadFailure = mark.restoreFailedAt != null
          if (positionChanged || hadFailure) {
            const updates: Record<string, any> = { restoreFailedAt: null }
            if (positionChanged && similarity >= 90) {
              // P1-C：domIndex 走 pass 级索引；差异源页面（I1）、-1（shadow/端界/
              // 未锚定）一律回退 legacy，绝不持久化 -1 或混用坐标系统
              let newDomIndex: number
              if (root instanceof ShadowRoot) {
                newDomIndex = DOMScanner.calculatePreciseOffset(range, root)
              }
              else {
                const viaIndex = !passIndex.hasDivergentContent
                  ? rangeStartOffsetInIndex(range as any, passIndex)
                  : -1
                // 契约要求：持久化前内容校验（RAF 让出窗口内第三方 DOM 变更可使快照漂移）
                const rangeText = range.toString()
                const verified = viaIndex !== -1
                  && passIndex.fullText.substring(viaIndex, viaIndex + rangeText.length) === rangeText
                newDomIndex = verified ? viaIndex : DOMScanner.calculatePreciseOffset(range, document.body)
              }
              updates.text = candidate.displayTextSnippet
              updates.html = actualHtml
              updates.rangySerialized = newSerialized
              updates.shadowHostSelector = shadowHostSelector || null
              updates.contextTitle = contextTitle
              updates.contextSelector = contextSelector
              updates.contextLevel = contextLevel
              updates.contextOrder = contextOrder
              updates.surroundingSnippet = surroundingSnippet
              updates.domIndex = newDomIndex
            }
            pendingUpdates.set(mark.id, { id: mark.id, url: mark.url, updates })
          }
          // P1-D：成功路径不再全局失效搜索缓存——脏候选由 search 层 isConnected
          // 容错抑制（全脏才重建一次），连续成功链复用同一份 context
          return true
        }
        // applyPreciseHighlight 失败
        reportRestoreFailure(mark, 'Apply highlight failed', { similarity })
        this.state.markFailed(mark.id)
        return false
      }
      // similarity 不足
      reportRestoreFailure(mark, 'Similarity too low', { similarity, threshold: L3_SIMILARITY_THRESHOLD })
      this.state.markFailed(mark.id)
      return false
    }
    else if (ambiguityLevel === 'multiple') {
      // 歧义标记同样进入冷却：否则会在每个防抖周期被重新搜索（issue #91 A1）
      this.state.markFailed(mark.id)
      return false
    }
    else {
      reportRestoreFailure(mark, 'No candidates found')
      this.state.markFailed(mark.id)
      return false
    }
  }

  /**
   * @deprecated Use applyMarksTwoPhases instead.
   */
  async applyMarks(marks: Mark[]) {
    // 此方法已废弃，保留用于向后兼容，内部重定向到两阶段逻辑
    await this.applyMarksTwoPhases(marks)
  }

  async refreshHighlights() {
    // 重置完成态：手动全量重扫，必须绕过早退节流
    this.restorationCompleteUrl = null
    this.restorationCompletedAt = 0
    const highlights = querySelectorAllDeep('span[class*="webext-highlight-"]')
    const parentsToNormalize = new Set<Node>()
    highlights.forEach((el) => {
      if (el.classList.contains('webext-highlight-preview'))
        return
      const parent = el.parentNode
      if (parent) {
        parentsToNormalize.add(parent)
        while (el.firstChild) parent.insertBefore(el.firstChild, el)
        parent.removeChild(el)
      }
    })
    parentsToNormalize.forEach(parent => parent.normalize())
    this.state.restoredMarkIds.clear()
    await this.restoreHighlights()
  }

  async scrollToMark(markId: string, options?: { recordHistory?: boolean }) {
    const className = `webext-highlight-${markId}`
    const element = querySelectorDeep(`.${className}`)
    if (element) {
      const mark = await sendMessage('get-mark-by-id', { id: markId, url: getCanonicalUrlForMark() }, 'background')
      if (!mark)
        return
      if (options?.recordHistory !== false)
        jumpHistory.capture(element)
      element.scrollIntoView({ behavior: 'auto', block: 'center' })
      querySelectorAllDeep(`.${className}`).forEach((el) => {
        if (!(el instanceof HTMLElement))
          return
        el.style.transition = 'box-shadow 0.5s ease-in-out'
        el.style.boxShadow = `inset 0 -${settings.value.highlightHeight}px 0 0 ${FLASH_COLOR}`
        el.style.paddingBottom = `${settings.value.highlightHeight}px`
        setTimeout(() => {
          el.style.boxShadow = `inset 0 -${settings.value.highlightHeight}px 0 0 ${mark.color}`
          el.style.paddingBottom = `${settings.value.highlightHeight}px`
        }, 1000)
      })
    }
  }
}
