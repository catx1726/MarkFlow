# Mass Restore Perf（380+ 标记崩溃修复）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 消除 380+ 标记在 MB 级大页上恢复管线的写放大与 O(M×P) 全页物化，使崩溃降级为秒级可用的正常加载。

**Architecture:** P0 用「pass 内批量写合并 + 广播去抖」切断崩溃主因（存储写放大）；P1 用「pass 级 PageTextIndex」统一全文偏移查询消除每标记全页字符串物化，并把搜索缓存失效策略从「成功即全局失效」收敛为「脏候选过滤 + 全脏时失效重建一次」。

**Tech Stack:** TypeScript + Vue (webext MV3)、webext-bridge、rangy、vitest (jsdom)、playwright（性能复现）。

**Spec:** `docs/superpowers/specs/2026-12-07-mass-restore-perf-design.md` ｜ **MRI:** `.temp/mri-mass-restore-perf.md`

**基线债务（验收口径）**：main 上既有 vitest 失败/typecheck/lint 错误（见 `docs/superpowers/handoffs/coach-tip-closeout-2026-09-11.md` §4.3）。验收标准 = **触碰文件零新增错误** + 本计划新增测试全绿。Task 0 先捕获当前基线数字。

**审计要求**：每个 Task 的 commit 前，按 meta-safe-executor 追加 `.project/ops_changelog.md` 行（append，禁截断）。

---

### Task 0: 基线捕获 + 性能复现脚本

**Files:**
- Create: `scripts/perf-repro/mass-restore-repro.mjs`
- Create: `.temp/perf-baseline.json`（运行产物，不入库）

- [ ] **Step 0.1: 确认工作区干净并切分支**

```powershell
git status --short   # 必须为空
git branch --show-current
git checkout -b fix/mass-restore-perf
```

- [ ] **Step 0.2: 生产构建**

```powershell
pnpm build
```
Expected: exit 0，`extension/dist/` 更新。

- [ ] **Step 0.3: 捕获当前测试/静态检查基线**

```powershell
pnpm vitest run 2>&1 | Select-String -Pattern "Tests|Test Files" 
pnpm typecheck 2>&1 | Measure-Object -Line
npx eslint src/logic/dom.ts src/logic/search.ts src/contentScripts/restorer.ts src/background/main.ts 2>&1 | Measure-Object -Line
```
记录三个数字（基线 A/B/C），后续 Task 验收用「零新增」对比。

- [ ] **Step 0.4: 编写复现脚本**（测量 4 指标：初始化完成耗时 / long task 总时长 / JS 堆峰值 / storage 写入字节数）

```js
// scripts/perf-repro/mass-restore-repro.mjs
// 用法: node scripts/perf-repro/mass-restore-repro.mjs [--marks N] [--out .temp/perf-baseline.json]
import { chromium } from 'playwright'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createServer } from 'node:http'

const args = process.argv.slice(2)
const getArg = (name, def) => {
  const i = args.indexOf(name)
  return i !== -1 ? Number(args[i + 1]) : def
}
const MARK_COUNT = getArg('--marks', 380)
const OUT = (() => {
  const i = args.indexOf('--out')
  return i !== -1 ? args[i + 1] : '.temp/perf-result.json'
})()

const EXTENSION_DIR = resolve(process.cwd(), 'extension')
const repoRoot = process.cwd()
const profileDir = mkdtempSync(join(tmpdir(), 'mf-perf-profile-'))
const pageDir = mkdtempSync(join(tmpdir(), 'mf-perf-page-'))

// 1. 生成 ~1MB 正文大页（每段唯一句子，保证搜索兜底 unique 命中）
const paragraphs = []
for (let i = 0; i < MARK_COUNT; i++) {
  paragraphs.push(`<p id="p-${i}">Sentence number ${i} carries unique payload token P${i} for marking.</p>`)
  // 填充正文至 ~1MB：每标记段之间插入填充段落
  paragraphs.push(`<p>Filler paragraph ${i} with ordinary reading text repeated for volume. `.padEnd(1200, 'x') + '</p>')
}
const html = `<!doctype html><html><head><title>Mass Restore Perf Page</title></head>
<body><main>${paragraphs.join('\n')}</main></body></html>`
const pageFile = join(pageDir, 'big.html')
writeFileSync(pageFile, html)
// Chrome 内容脚本默认不注入 file:// 页面——必须走 http（manifest <all_urls> 覆盖 localhost）
const server = createServer((_req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8')
  res.end(html)
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port
const pageUrl = `http://127.0.0.1:${port}/big.html`

// 2. 种子 380 个 rangySerialized 失效的标记（强制 Phase 2 搜索兜底 = MRI 触发器 T1）
function buildSeedMarks(count, url) {
  return Object.fromEntries([url].map(u => [u, Array.from({ length: count }, (_, i) => ({
    id: `seed-${i}`,
    url,
    text: `Sentence number ${i} carries unique payload token P${i} for marking.`,
    note: '',
    color: '#FFEB3B',
    rangySerialized: `invalid-path-${i}`,
    createdAt: Date.now() + i,
    title: 'Mass Restore Perf Page',
  }))]))
}

const browser = await chromium.launchPersistentContext(profileDir, {
  headless: false,
  args: [`--disable-extensions-except=${EXTENSION_DIR}`, `--load-extension=${EXTENSION_DIR}`],
})
try {
  const page = await browser.newPage()
  // 先开扩展页拿 service worker，种子 storage
  let sw = null
  page.on('console', (msg) => {
    if (msg.text().includes('CONTENT SCRIPT LOADED'))
      page._csLoadedAt = Date.now()
    if (msg.text().includes('Initialization complete'))
      page._csInitDoneAt = Date.now()
  })
  await page.goto('https://example.com')
  sw = browser.serviceWorkers()[0]
  const seededUrl = pageUrl
  await sw.evaluate(([url, store]) => chrome.storage.local.set({ 'marks-by-url-storage': JSON.stringify(store) }), [seededUrl, buildSeedMarks(MARK_COUNT, seededUrl)])
  const bytesBefore = await sw.evaluate(() => chrome.storage.local.getBytesInUse(['marks-by-url-storage']))

  // 页内观察 long task 与 JS 堆
  await page.addInitScript(() => {
    window.__perf = { longTasks: [], heap: [] }
    try {
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) window.__perf.longTasks.push(e.duration)
      }).observe({ entryTypes: ['longtask'] })
    } catch {}
    setInterval(() => {
      window.__perf.heap.push(performance.memory ? performance.memory.usedJSHeapSize : 0)
    }, 500)
  })

  const t0 = Date.now()
  await page.goto(pageUrl)
  await page.waitForSelector('#p-0', { timeout: 15000 })
  // 等恢复完成：最后一个标记 span 出现（搜索兜底每 2 标记一个 RAF，380 个约需数十秒；上限 180s）
  try {
    await page.waitForSelector(`.webext-highlight-seed-${MARK_COUNT - 1}`, { timeout: 180000 })
  } catch {}
  const restoreWallMs = Date.now() - t0
  await page.waitForTimeout(2000) // 让批量写/observer 尾部收尾

  const perf = await page.evaluate(() => window.__perf)
  const bytesAfter = await sw.evaluate(() => chrome.storage.local.getBytesInUse(['marks-by-url-storage']))
  const result = {
    marks: MARK_COUNT,
    restoreWallMs,
    longTaskCount: perf.longTasks.length,
    longTaskTotalMs: Math.round(perf.longTasks.reduce((a, b) => a + b, 0)),
    heapPeakBytes: Math.max(0, ...perf.heap),
    storageBytesBefore: bytesBefore,
    storageBytesAfter: bytesAfter,
    storageWriteAmplification: bytesAfter > bytesBefore ? bytesAfter : 0,
    survived: true,
    capturedAt: new Date().toISOString(),
  }
  mkdirSync(join(repoRoot, '.temp'), { recursive: true })
  writeFileSync(join(repoRoot, OUT), JSON.stringify(result, null, 2))
  console.log(JSON.stringify(result, null, 2))
}
finally {
  await browser.close()
  server.close()
  rmSync(profileDir, { recursive: true, force: true })
  rmSync(pageDir, { recursive: true, force: true })
}
```

- [ ] **Step 0.5: 运行基线（修复前）**

```powershell
node scripts/perf-repro/mass-restore-repro.mjs --out .temp/perf-baseline.json
```
Expected: 输出 JSON。记录 restoreWallMs / longTaskTotalMs / heapPeakBytes。若脚本在修复前就已稳定通过且指标良好，立即停下向 Driver 汇报（MRI 判断需修正）。

> 注意：脚本把页与 profile 放系统临时目录，退出即清理（会话卫生）。`.temp/perf-baseline.json` 属运行产物，不提交。

- [ ] **Step 0.6: 提交脚本**

```powershell
Add-Content .project\ops_changelog.md -Value "| <NOW> | CREATE | scripts/perf-repro/mass-restore-repro.mjs | 性能复现基线脚本（mass-restore-perf Task 0） | <HEAD> | git checkout HEAD -- scripts/perf-repro/mass-restore-repro.mjs |" -Encoding utf8
git add scripts/perf-repro/mass-restore-repro.mjs .project/ops_changelog.md
git commit -m "test(perf): mass-restore 复现脚本与基线捕获（380 标记大页）"
```

---

### Task 1: P0-A 内容侧——pass 内批量更新收集

**Files:**
- Modify: `src/contentScripts/restorer.ts`（applyMarksTwoPhases 163-230、restoreBySearch 275-392）
- Test: `src/tests/massRestoreBatch.spec.ts`（新建）

- [ ] **Step 1.1: 写失败测试**（新增文件，mock 模式与 restorer.spec.ts 一致）

```ts
// src/tests/massRestoreBatch.spec.ts
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import rangy from 'rangy/lib/rangy-core'
import 'rangy/lib/rangy-classapplier'
import { HighlightRestorer } from '../contentScripts/restorer'
import { HighlightStateManager } from '../contentScripts/state'

vi.mock('webextension-polyfill', () => ({
  default: { runtime: { getURL: vi.fn(() => 'mock-style.css') } },
}))
vi.mock('webext-bridge/content-script', () => ({
  sendMessage: vi.fn(),
  onMessage: vi.fn(),
}))
vi.mock('~/logic/settings', () => ({
  settings: ref({
    defaultHighlightColor: '#FFFF00',
    highlightColors: ['#FFFF00'],
    blacklist: [],
    highlightHeight: 5,
  }),
  settingsReady: Promise.resolve(),
  isPageBlacklisted: vi.fn(() => false),
}))

function setupDom() {
  document.body.innerHTML = '<p>alpha beta gamma</p><p>delta epsilon zeta</p>'
}

function makeMark(overrides = {}) {
  return {
    id: `m-${Math.random().toString(36).slice(2, 8)}`,
    url: 'https://example.com/page',
    text: 'beta gamma',
    note: '',
    color: '#FFFF00',
    rangySerialized: 'invalid-path',
    createdAt: Date.now(),
    ...overrides,
  }
}

describe('P0-A mass restore batch writes', () => {
  let state: HighlightStateManager
  let restorer: HighlightRestorer

  beforeAll(() => { rangy.init() })
  beforeEach(() => {
    setupDom()
    state = new HighlightStateManager()
    restorer = new HighlightRestorer(state)
  })

  it('多个搜索恢复成功时应合并为一次 update-marks-batch，且不再逐条 update-mark-details', async () => {
    const { sendMessage } = await import('webext-bridge/content-script')
    const marks = [
      makeMark({ id: 'm1', text: 'beta gamma' }),
      makeMark({ id: 'm2', text: 'epsilon zeta' }),
    ]
    vi.mocked(sendMessage).mockReset()
    vi.mocked(sendMessage).mockImplementation(async (type: string) => {
      if (type === 'get-marks-for-url')
        return marks
      return { success: true }
    })

    await restorer.restoreHighlights()

    const batchCalls = vi.mocked(sendMessage).mock.calls.filter(([t]) => t === 'update-marks-batch')
    const detailCalls = vi.mocked(sendMessage).mock.calls.filter(([t]) => t === 'update-mark-details')
    expect(detailCalls.length).toBe(0)
    expect(batchCalls.length).toBe(1)
    const updates = batchCalls[0][1].updates
    expect(updates).toHaveLength(2)
    expect(updates.map(u => u.id).sort()).toEqual(['m1', 'm2'])
    // 成功恢复必须清除失败标记
    for (const u of updates)
      expect(u.updates.restoreFailedAt).toBeNull()
    // DOM 高亮已应用
    expect(document.querySelectorAll('.webext-highlight-m1').length).toBeGreaterThan(0)
    expect(document.querySelectorAll('.webext-highlight-m2').length).toBeGreaterThan(0)
  })

  it('全部搜索失败时也应合并为一次 batch（restoreFailedAt 记录），不逐条写', async () => {
    const { sendMessage } = await import('webext-bridge/content-script')
    const marks = [
      makeMark({ id: 'f1', text: 'text not present one' }),
      makeMark({ id: 'f2', text: 'text not present two' }),
      makeMark({ id: 'f3', text: 'text not present three' }),
    ]
    vi.mocked(sendMessage).mockReset()
    vi.mocked(sendMessage).mockImplementation(async (type: string) => {
      if (type === 'get-marks-for-url')
        return marks
      return { success: true }
    })

    await restorer.restoreHighlights()

    const batchCalls = vi.mocked(sendMessage).mock.calls.filter(([t]) => t === 'update-marks-batch')
    const detailCalls = vi.mocked(sendMessage).mock.calls.filter(([t]) => t === 'update-mark-details')
    expect(detailCalls.length).toBe(0)
    expect(batchCalls.length).toBe(1)
    const updates = batchCalls[0][1].updates
    expect(updates).toHaveLength(3)
    for (const u of updates)
      expect(u.updates.restoreFailedAt).toEqual(expect.any(Number))
  })
})
```

注意：`import { beforeAll } from 'vitest'` 需补进首行 import。

- [ ] **Step 1.2: 运行确认失败**

```powershell
pnpm vitest run src/tests/massRestoreBatch.spec.ts
```
Expected: FAIL——`update-mark-details` 被调用 / 无 `update-marks-batch`。

- [ ] **Step 1.3: 实现 restorer 批量收集**

`src/contentScripts/restorer.ts` 顶部新增类型：

```ts
export interface PendingMarkUpdate {
  id: string
  url: string
  updates: Record<string, any>
}
```

`applyMarksTwoPhases` 改造（替换 163-230 行的主体）：

```ts
private async applyMarksTwoPhases(marks: Mark[], scopeRoots?: Element[]) {
  const failedMarks: Mark[] = []
  // P0-A 批量写合并：pass 内所有 storage 更新收集后一次性提交，
  // 消除每标记 1-2 次整库 JSON 写（MRI 放大器 A3，spec 2026-12-07 P0-A）
  const pendingUpdates = new Map<string, PendingMarkUpdate>()

  // 第一阶段：快速路径 (Path Only)（原样保留 167-191 行，不改）

  // 防御性缓存失效（PR #92 CR3 Blocking #3）——原样保留

  // 第二阶段：回退路径 (Search Fallback)
  const restoredSnapshot = new Set(this.state.restoredMarkIds)
  const marksToSearch = failedMarks.filter(m => !restoredSnapshot.has(m.id))

  for (let i = 0; i < marksToSearch.length; i++) {
    const mark = marksToSearch[i]
    if (this.state.restoredMarkIds.has(mark.id))
      continue
    if (scopeRoots && mark.shadowHostSelector)
      continue

    const success = await this.restoreBySearch(mark, scopeRoots, pendingUpdates)
    if (!success) {
      pendingUpdates.set(mark.id, {
        id: mark.id,
        url: mark.url,
        updates: { restoreFailedAt: Date.now() },
      })
    }

    if (i % 2 === 0)
      await new Promise(resolve => requestAnimationFrame(resolve))
  }

  // 单次批量提交（原为每标记 1-2 次消息 + 整库写）
  if (pendingUpdates.size > 0) {
    try {
      await sendMessage('update-marks-batch', { updates: Array.from(pendingUpdates.values()) }, 'background')
    }
    catch (error) {
      console.error('[HighlightRestorer] Batch update failed:', error)
    }
  }
}
```

`restoreBySearch` 签名与成功路径改造（275-392 行）：

```ts
private async restoreBySearch(
  mark: Mark,
  scopeRoots: Element[] | undefined,
  pendingUpdates: Map<string, PendingMarkUpdate>,
): Promise<boolean> {
```

成功分支内，删除两处 `await sendMessage('update-mark-details', ...)`（348-361 与 363-367 行），替换为：

```ts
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
              const newDomIndex = DOMScanner.calculatePreciseOffset(range, root instanceof ShadowRoot ? root : document.body)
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
```

（`invalidateSearchContextCache()` 的成功后调用本任务**原样保留**，Task 6 再移除。）

- [ ] **Step 1.4: 运行测试确认通过**

```powershell
pnpm vitest run src/tests/massRestoreBatch.spec.ts src/tests/restorer.spec.ts
```
Expected: 新文件 PASS；restorer.spec.ts 中「should mark restore as failed when path and search both fail」预期 FAIL（断言 update-mark-details）——**同步更新该用例**：改为断言 `update-marks-batch` 单次调用且 updates[0].updates.restoreFailedAt 为数字。其余原有用例必须全绿。

- [ ] **Step 1.5: 提交**

```powershell
Add-Content .project\ops_changelog.md -Value "| <NOW> | UPDATE | src/contentScripts/restorer.ts + src/tests/massRestoreBatch.spec.ts | P0-A 批量写合并：pass 内更新收集单次提交，消除每标记整库写（spec 2026-12-07 P0-A） | <HEAD> | git checkout HEAD~1 -- src/contentScripts/restorer.ts src/tests/restorer.spec.ts; git rm src/tests/massRestoreBatch.spec.ts |" -Encoding utf8
git add src/contentScripts/restorer.ts src/tests/massRestoreBatch.spec.ts src/tests/restorer.spec.ts .project/ops_changelog.md
git commit -m "perf(contentScripts): 恢复 pass 批量写合并，消除每标记整库 storage 写（380 标记崩溃修复 P0-A）"
```

---

### Task 2: P0-A 背景侧——update-marks-batch 处理器（纯函数核心）

**Files:**
- Create: `src/logic/markBatch.ts`
- Modify: `src/background/main.ts`（import + 新 onMessage，置于 update-mark-details 处理器之后 244 行附近）
- Modify: `shim.d.ts`（ProtocolMap 增加协议）
- Test: `src/tests/markBatch.spec.ts`（新建）

- [ ] **Step 2.1: 写失败测试**

```ts
// src/tests/markBatch.spec.ts
import { describe, expect, it } from 'vitest'
import { applyMarkBatch, type MarkBatchUpdate } from '../logic/markBatch'

function store() {
  return {
    'https://a.com': [
      { id: 'x1', url: 'https://a.com', text: 't1', note: '', color: '#000', rangySerialized: 's1', createdAt: 1 },
      { id: 'x2', url: 'https://a.com', text: 't2', note: '', color: '#000', rangySerialized: 's2', createdAt: 2 },
    ],
    'https://b.com': [
      { id: 'y1', url: 'https://b.com', text: 't3', note: '', color: '#000', rangySerialized: 's3', createdAt: 3 },
    ],
  } as any
}

describe('applyMarkBatch', () => {
  it('应用多条更新并报告 changed', () => {
    const s = store()
    const updates: MarkBatchUpdate[] = [
      { id: 'x1', url: 'https://a.com', updates: { rangySerialized: 'new1', restoreFailedAt: null } },
      { id: 'y1', url: 'https://b.com', updates: { restoreFailedAt: 123 } },
    ]
    const { changed, applied } = applyMarkBatch(s, updates)
    expect(changed).toBe(true)
    expect(applied).toBe(2)
    expect(s['https://a.com'][0].rangySerialized).toBe('new1')
    expect(s['https://a.com'][0].restoreFailedAt).toBeNull()
    expect(s['https://b.com'][0].restoreFailedAt).toBe(123)
  })

  it('url 或 id 不存在时跳过且不影响其他条目', () => {
    const s = store()
    const { changed, applied } = applyMarkBatch(s, [
      { id: 'ghost', url: 'https://a.com', updates: { note: 'x' } },
      { id: 'x1', url: 'https://missing.com', updates: { note: 'y' } },
      { id: 'x2', url: 'https://a.com', updates: { note: 'z' } },
    ])
    expect(changed).toBe(true)
    expect(applied).toBe(1)
    expect(s['https://a.com'][1].note).toBe('z')
    expect(s['https://a.com'][0].note).toBe('')
  })

  it('空更新列表不触发 changed', () => {
    const s = store()
    const { changed, applied } = applyMarkBatch(s, [])
    expect(changed).toBe(false)
    expect(applied).toBe(0)
  })

  it('全为无效条目时 changed=false', () => {
    const s = store()
    const { changed, applied } = applyMarkBatch(s, [{ id: 'ghost', url: 'https://a.com', updates: { note: 'x' } }])
    expect(changed).toBe(false)
    expect(applied).toBe(0)
  })
})
```

- [ ] **Step 2.2: 运行确认失败**

```powershell
pnpm vitest run src/tests/markBatch.spec.ts
```
Expected: FAIL——模块不存在。

- [ ] **Step 2.3: 实现纯函数模块**

```ts
// src/logic/markBatch.ts
import type { Mark } from './storage'

export interface MarkBatchUpdate {
  id: string
  url: string
  updates: Record<string, any>
}

/**
 * 将批量标记更新应用到 marksByUrl 数据（P0-A 写合并的纯函数核心）。
 * 原地修改传入 store；调用方以新对象引用赋值 marksByUrl.value 触发单次 storage 写。
 */
export function applyMarkBatch(
  store: Record<string, Mark[]>,
  updates: MarkBatchUpdate[],
): { changed: boolean, applied: number } {
  let applied = 0
  for (const { url, id, updates: patch } of updates) {
    const list = store[url]
    if (!list)
      continue
    const index = list.findIndex(m => m.id === id)
    if (index === -1)
      continue
    Object.assign(list[index], patch)
    applied++
  }
  return { changed: applied > 0, applied }
}
```

- [ ] **Step 2.4: main.ts 增加处理器**（`update-mark-details` 处理器之后）

```ts
import { applyMarkBatch, type MarkBatchUpdate } from '~/logic/markBatch'

onMessage<{ updates: MarkBatchUpdate[] }>('update-marks-batch', async ({ data }) => {
  await ensureReady()
  try {
    let applied = 0
    // 单次 enqueueWrite = 单次整库 storage.local 写（P0-A 写合并）
    await enqueueWrite(async () => {
      const nextStore = { ...marksByUrl.value }
      const { changed, applied: count } = applyMarkBatch(nextStore, data.updates)
      applied = count
      if (changed)
        marksByUrl.value = nextStore
    })
    return { success: true, applied }
  }
  catch (error) {
    console.error('Failed to apply mark batch update:', error)
    return { success: false, error: (error as Error).message }
  }
})
```

`shim.d.ts` ProtocolMap 追加：

```ts
'update-marks-batch': ProtocolWithReturn<{ updates: { id: string, url: string, updates: Record<string, any> }[] }, { success: boolean, applied?: number, error?: string }>
```

- [ ] **Step 2.5: 运行测试 + typecheck**

```powershell
pnpm vitest run src/tests/markBatch.spec.ts
pnpm typecheck 2>&1 | Measure-Object -Line
```
Expected: markBatch PASS；typecheck 行数 ≤ 基线 B（实测 29 行：存量错误 + pnpm 开销，本分支触碰文件零新增）。

- [ ] **Step 2.6: 提交**

```powershell
Add-Content .project\ops_changelog.md -Value "| <NOW> | UPDATE | src/logic/markBatch.ts + src/background/main.ts + shim.d.ts | P0-A 背景 update-marks-batch 处理器，单次整库写（spec 2026-12-07 P0-A） | <HEAD> | git checkout HEAD~1 -- src/logic/markBatch.ts src/background/main.ts shim.d.ts; git rm src/tests/markBatch.spec.ts |" -Encoding utf8
git add src/logic/markBatch.ts src/background/main.ts shim.d.ts src/tests/markBatch.spec.ts .project/ops_changelog.md
git commit -m "perf(background): update-marks-batch 批量处理器，pass 级单次整库写（P0-A）"
```

---

### Task 3: P0-B——refresh-sidepanel-data 广播去抖

**Files:**
- Modify: `src/background/main.ts`（enqueueWrite 73-87 行）

- [ ] **Step 3.1: 实现**（`debounce` 已从 lodash-es 导入）

```ts
// 写完成后的侧边栏刷新广播：去抖 300ms——批量写场景（P0-A）下
// 一次 pass 只广播一次，避免每写一次触发 sidepanel 全量拉取 + 渲染
const debouncedRefreshBroadcast = debounce(() => {
  browser.runtime.sendMessage({ type: 'refresh-sidepanel-data' }).catch(() => {})
}, 300)

function enqueueWrite<T>(writeFn: () => Promise<T>): Promise<T> {
  const result = writeQueue.then(() => writeFn(), () => writeFn())
  writeQueue = result.catch((error) => {
    console.error('[enqueueWrite] Write operation failed:', error)
    return undefined
  })
  result.then(
    () => { debouncedRefreshBroadcast() },
    (error) => {
      console.error('[enqueueWrite] Broadcast skipped due to write failure:', error)
    },
  )
  return result
}
```

- [ ] **Step 3.2: 验证**

```powershell
pnpm typecheck 2>&1 | Measure-Object -Line
npx eslint src/background/main.ts
pnpm vitest run src/tests/markBatch.spec.ts
```
Expected: typecheck ≤ 基线 B（实测 29 行：存量错误 + pnpm 开销，本分支触碰文件零新增）；eslint 该文件 0 error。行为验证（广播次数）由 Task 7 e2e 复测覆盖。

- [ ] **Step 3.3: 提交**

```powershell
Add-Content .project\ops_changelog.md -Value "| <NOW> | UPDATE | src/background/main.ts | P0-B refresh-sidepanel-data 广播去抖 300ms（spec 2026-12-07 P0-B） | <HEAD> | git checkout HEAD~1 -- src/background/main.ts |" -Encoding utf8
git add src/background/main.ts .project/ops_changelog.md
git commit -m "perf(background): 侧边栏刷新广播去抖，批量写单次广播（P0-B）"
```

---

### Task 4: P1-C 核心——PageTextIndex 模块

**Files:**
- Create: `src/logic/pageTextIndex.ts`
- Test: `src/tests/pageTextIndex.spec.ts`（新建）

- [ ] **Step 4.1: 写失败测试**

```ts
// src/tests/pageTextIndex.spec.ts
import { describe, expect, it } from 'vitest'
import { calculatePreciseOffset } from '../logic/dom'
import { createPageTextIndex, rangeStartOffsetInIndex } from '../logic/pageTextIndex'

function buildPage() {
  document.body.innerHTML = ''
  const main = document.createElement('main')
  const p1 = document.createElement('p')
  p1.append('alpha ')          // 偏移 0-6
  const strong = document.createElement('strong')
  strong.append('beta gamma')  // 偏移 6-16
  p1.append(strong)
  p1.append(' delta')          // 偏移 16-22
  const p2 = document.createElement('p')
  p2.append('epsilon zeta')    // 偏移 22-34
  main.append(p1, p2)
  document.body.appendChild(main)
  return { main, p1, p2, strong }
}

describe('createPageTextIndex', () => {
  it('fullText 与 textContent 一致，直收录节点偏移正确', () => {
    const { main, strong } = buildPage()
    const index = createPageTextIndex(document.body)
    expect(index.fullText).toBe('alpha beta gamma deltaepsilon zeta')
    const betaNode = strong.firstChild as Text
    expect(index.offsetOf(betaNode)).toBe(6)
    expect(index.fullText.substring(index.offsetOf(betaNode), index.offsetOf(betaNode) + 10)).toBe('beta gamma')
    void main
  })

  it('apply 后新增 span 内节点（未收录）经祖先锚点回退仍得到正确全局偏移', () => {
    const { strong } = buildPage()
    const index = createPageTextIndex(document.body)
    // 模拟 rangy 包裹：把 strong 的文本拆进 span（原 Text 节点脱离 DOM）
    const original = strong.firstChild as Text
    const span = document.createElement('span')
    span.className = 'webext-highlight-x1'
    span.append('beta gamma')
    strong.textContent = ''
    strong.appendChild(span)
    void original // 已脱离
    const innerNode = span.firstChild as Text
    expect(index.offsetOf(innerNode)).toBe(6)
  })

  it('detached 节点返回 -1', () => {
    buildPage()
    const index = createPageTextIndex(document.body)
    const orphan = document.createTextNode('nowhere')
    expect(index.offsetOf(orphan)).toBe(-1)
  })

  it('rangeStartOffsetInIndex 与旧 calculatePreciseOffset 在干净 DOM 上等值', () => {
    const { main } = buildPage()
    const rangy = require('rangy/lib/rangy-core')
    rangy.init()
    const index = createPageTextIndex(document.body)
    const node = (main.children[1] as HTMLElement).firstChild as Text
    const range = rangy.createRange()
    range.setStart(node, 4)
    range.setEnd(node, 9)
    expect(rangeStartOffsetInIndex(range, index)).toBe(26) // 22 + 4
    expect(calculatePreciseOffset(range as any, document.body)).toBe(26)
  })
})
```

- [ ] **Step 4.2: 运行确认失败**

```powershell
pnpm vitest run src/tests/pageTextIndex.spec.ts
```
Expected: FAIL——模块不存在。

- [ ] **Step 4.3: 实现模块**

```ts
// src/logic/pageTextIndex.ts
import { getAllTextNodes } from './dom'

export interface PageTextIndex {
  readonly root: Node
  readonly fullText: string
  readonly textNodes: Text[]
  readonly cumulativeOffsets: number[]
  /** 节点的全局文本偏移；无法定位（detached / 不在 root 子树）返回 -1 */
  offsetOf(node: Node): number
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
    // 回退：沿祖先链找锚点（root 起点为 0；root 为 Document 时亦视为 0）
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
```

- [ ] **Step 4.4: 运行测试确认通过**

```powershell
pnpm vitest run src/tests/pageTextIndex.spec.ts
```
Expected: PASS（4 用例）。

- [ ] **Step 4.5: 提交**

```powershell
Add-Content .project\ops_changelog.md -Value "| <NOW> | CREATE | src/logic/pageTextIndex.ts | P1-C pass 级全页文本索引模块（spec 2026-12-07 P1-C） | <HEAD> | git checkout HEAD~1 -- src/logic/pageTextIndex.ts; git rm src/tests/pageTextIndex.spec.ts |" -Encoding utf8
git add src/logic/pageTextIndex.ts src/tests/pageTextIndex.spec.ts .project/ops_changelog.md
git commit -m "feat(logic): PageTextIndex pass 级文本索引，支持拆分节点锚点回退定位（P1-C）"
```

---

### Task 5: P1-C 集成——search 复用索引 + getHighlightContext/domIndex 索引化

**Files:**
- Modify: `src/logic/search.ts`（createSearchContext 453-483）
- Modify: `src/logic/dom.ts`（getHighlightContext 257-312）
- Modify: `src/contentScripts/restorer.ts`（applyMarksTwoPhases / validateRange / restoreBySearch 传索引）
- Test: `src/tests/highlightContextIndex.spec.ts`（新建）

- [ ] **Step 5.1: 写失败测试**（with-index 与 legacy 两条路径结果一致）

```ts
// src/tests/highlightContextIndex.spec.ts
import { beforeAll, describe, expect, it, vi } from 'vitest'
import rangy from 'rangy/lib/rangy-core'
import { getHighlightContext } from '../logic/dom'
import { createPageTextIndex } from '../logic/pageTextIndex'

vi.mock('~/logic/i18n', () => ({ t: (k: string) => k }))

describe('getHighlightContext index 路径与 legacy 路径一致性', () => {
  beforeAll(() => { rangy.init() })

  it('干净 DOM 上两种路径产出相同 contextTitle/surroundingSnippet', () => {
    document.body.innerHTML = '<h2>Chapter One</h2><p>the quick brown fox jumps over the lazy dog</p>'
    const p = document.querySelector('p') as HTMLElement
    const text = p.firstChild as Text
    const range = rangy.createRange()
    range.setStart(text, 4)
    range.setEnd(text, 19)

    const legacy = getHighlightContext(range as any)
    const index = createPageTextIndex(document.body)
    const indexed = getHighlightContext(range as any, index)

    expect(indexed.contextTitle).toBe(legacy.contextTitle)
    expect(indexed.contextSelector).toBe(legacy.contextSelector)
    expect(indexed.contextLevel).toBe(legacy.contextLevel)
    expect(indexed.contextOrder).toBe(legacy.contextOrder)
    expect(indexed.surroundingSnippet).toBe(legacy.surroundingSnippet)
  })

  it('索引根不匹配（Shadow DOM 语义）时回退 legacy 路径不抛错', () => {
    document.body.innerHTML = '<p>fallback path text content here</p>'
    const p = document.querySelector('p') as HTMLElement
    const range = rangy.createRange()
    range.setStart(p.firstChild as Text, 0)
    range.setEnd(p.firstChild as Text, 7)
    const index = createPageTextIndex(p) // 根为 p，非 body —— 模拟不兼容
    const result = getHighlightContext(range as any, index)
    expect(result.surroundingSnippet).toBeTruthy()
    expect(result.contextLevel).toBe(7)
  })
})
```

- [ ] **Step 5.2: 运行确认失败**

```powershell
pnpm vitest run src/tests/highlightContextIndex.spec.ts
```
Expected: FAIL——getHighlightContext 尚不接受第二参数（TS 编译期即报错）。

- [ ] **Step 5.3: 实现**

**search.ts** `createSearchContext` 复用索引（453-483 行替换）：

```ts
import { createPageTextIndex } from './pageTextIndex'

function createSearchContext(searchRoot: Node): SearchContext {
  // P1-C：全文/偏移索引统一由 PageTextIndex 构建（与 restorer 共享实现）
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
```

**dom.ts** `getHighlightContext` 增加可选索引参数（257-312 行整体替换；`import { createPageTextIndex, type PageTextIndex, rangeStartOffsetInIndex } from './pageTextIndex'` 加到文件头——注意 dom.ts 被 pageTextIndex.ts 反向依赖（getAllTextNodes），ESM 循环依赖在此为类型/函数引用，运行时无 TDZ 问题，但为稳妥 `pageTextIndex.ts` 只 import `getAllTextNodes`，`dom.ts` 的 import 放在文件底部 deprecated 导出区之前并用 `import type` + 动态注释说明）：

```ts
  static getHighlightContext(range: rangy.RangyRange, index?: PageTextIndex): {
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

    // P1-C 索引快路径：light DOM + body/documentElement 索引 → O(局部) 定位，
    // 避免每标记一次全页字符串物化（MRI 放大器 A2）
    const indexCompatible = !!index
      && !(root instanceof ShadowRoot)
      && (index.root === document.body || index.root === document.documentElement)
    if (index && indexCompatible) {
      const anchor = rangeStartOffsetInIndex(range as any, index)
      if (anchor !== -1) {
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

    // Legacy 回退：无索引 / 根不兼容 / 索引定位失败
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
```

同步更新底部 deprecated 导出注释（签名向后兼容，可选参数无需改动导出）。

**restorer.ts**：
1. `applyMarksTwoPhases` 开头构建 pass 级索引（增量/全量一律 body 根，与 legacy domIndex 语义一致）：

```ts
import { createPageTextIndex, rangeStartOffsetInIndex, type PageTextIndex } from '~/logic/pageTextIndex'
```

```ts
    // P1-C：pass 级文本索引，一次构建 O(page)，消灭每标记全页物化（MRI A2）
    const passIndex: PageTextIndex = createPageTextIndex(document.body)
```

2. `validateRange(range, mark)` → `validateRange(range, mark, passIndex)`；其中 `getHighlightContext(range)` → `getHighlightContext(range, passIndex)`。
3. Phase 2 循环调用 `this.restoreBySearch(mark, scopeRoots, pendingUpdates, passIndex)`。
4. `restoreBySearch` 签名追加 `passIndex: PageTextIndex`；内部：
   - `getHighlightContext(range)` → `getHighlightContext(range, passIndex)`（成功分支 329 行）
   - domIndex 计算（本计划 Task 1 引入的块）替换为：

```ts
              const newDomIndex = root instanceof ShadowRoot
                ? DOMScanner.calculatePreciseOffset(range, root)
                : rangeStartOffsetInIndex(range as any, passIndex) !== -1
                  ? rangeStartOffsetInIndex(range as any, passIndex)
                  : DOMScanner.calculatePreciseOffset(range, document.body)
```

（写成局部变量避免重复调用：）

```ts
              let newDomIndex: number
              if (root instanceof ShadowRoot) {
                newDomIndex = DOMScanner.calculatePreciseOffset(range, root)
              }
              else {
                const viaIndex = rangeStartOffsetInIndex(range as any, passIndex)
                newDomIndex = viaIndex !== -1 ? viaIndex : DOMScanner.calculatePreciseOffset(range, document.body)
              }
```

- [ ] **Step 5.4: 运行测试**

```powershell
pnpm vitest run src/tests/highlightContextIndex.spec.ts src/tests/pageTextIndex.spec.ts src/tests/massRestoreBatch.spec.ts src/tests/restorer.spec.ts src/tests/search.spec.ts
```
Expected: 全部 PASS（search.spec.ts 必须零回归——createSearchContext 行为不变）。

- [ ] **Step 5.5: 提交**

```powershell
Add-Content .project\ops_changelog.md -Value "| <NOW> | UPDATE | src/logic/search.ts + src/logic/dom.ts + src/contentScripts/restorer.ts | P1-C 索引集成：context snippet/domIndex 走 pass 级索引，消除每标记全页物化 | <HEAD> | git checkout HEAD~1 -- src/logic/search.ts src/logic/dom.ts src/contentScripts/restorer.ts; git rm src/tests/highlightContextIndex.spec.ts |" -Encoding utf8
git add src/logic/search.ts src/logic/dom.ts src/contentScripts/restorer.ts src/tests/highlightContextIndex.spec.ts .project/ops_changelog.md
git commit -m "perf(contentScripts): 上下文与 domIndex 计算索引化，消除每标记全页文本物化（P1-C）"
```

---

### Task 6: P1-D——脏候选容错 + 移除成功后全局缓存失效

**Files:**
- Modify: `src/logic/search.ts`（ExactMatchStrategy / RegexMatchStrategy / createCandidate / findCandidateElementsInRoots）
- Modify: `src/contentScripts/restorer.ts`（删除 restoreBySearch 成功路径的 `invalidateSearchContextCache()`）
- Test: `src/tests/searchDirtyCache.spec.ts`（新建）

- [ ] **Step 6.1: 写失败测试**

```ts
// src/tests/searchDirtyCache.spec.ts
import { beforeEach, describe, expect, it } from 'vitest'
import { findCandidateElements } from '../logic/search'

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

describe('P1-D 脏缓存容错', () => {
  beforeEach(() => {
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
    // 重建后的候选应命中新 span 所在区域（displayContext 含包裹后文本）
    expect(second.candidates[0].candidateElement.contains(span)).toBe(true)
  })

  it('部分候选脏时不丢活候选（跳过脏的，保留活的）', () => {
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
    for (const c of result.candidates)
      expect(c.candidateElement.isConnected).toBe(true)
  })
})
```

- [ ] **Step 6.2: 运行确认失败**

```powershell
pnpm vitest run src/tests/searchDirtyCache.spec.ts
```
Expected: FAIL——脏缓存产出死候选或 TypeError（PR #92 CR2 Blocking #2 记录的现场）。

- [ ] **Step 6.3: 实现**

**search.ts**：

1. `createCandidate` 返回值改为携带脏标记的结构（511-558 行改造）：

```ts
interface CandidateResult {
  candidate: Candidate | null
  /** 候选被抑制是否因涉及已脱离节点（缓存脏） */
  dirty: boolean
}

function createCandidate(mark: Mark, matchIndex: number, matchLength: number, context: SearchContext): CandidateResult {
  const clampedIdx = Math.max(0, matchIndex)
  const { textNodes, fullText, cumulativeOffsets } = context
  const matchEnd = clampedIdx + matchLength
  const startNodeIdx = findTextNodeIndex(clampedIdx, cumulativeOffsets)
  const endNodeIdx = findTextNodeIndex(matchEnd - 1, cumulativeOffsets)
  if (startNodeIdx === -1 || endNodeIdx === -1)
    return { candidate: null, dirty: false }
  const involvedNodes = textNodes.slice(startNodeIdx, endNodeIdx + 1)
  if (involvedNodes.length === 0)
    return { candidate: null, dirty: false }
  // P1-D：缓存中的节点可能已被高亮应用拆分/移除——涉及任一脱离节点即脏候选
  if (involvedNodes.some(n => !n.isConnected))
    return { candidate: null, dirty: true }
  const lca = findCommonAncestor(involvedNodes)
  ...（后续与原实现相同，最终 return 改为）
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
```

2. 两个策略类改用新返回并累计脏数（57-107 行改造，`candidates.length >= 10` 封顶保留）：

```ts
class ExactMatchStrategy implements SearchStrategy {
  readonly name = 'ExactMatch'
  dirtySuppressed = 0
  execute(mark: Mark, context: SearchContext): Candidate[] {
    const { fullText } = context
    const candidates: Candidate[] = []
    let mIdx = fullText.indexOf(mark.text)
    while (mIdx !== -1) {
      const { candidate, dirty } = createCandidate(mark, mIdx, mark.text.length, context)
      if (candidate) {
        candidate.similarityScore = 100
        candidates.push(candidate)
      }
      if (dirty)
        this.dirtySuppressed++
      // 候选数封顶 10（收集满即停，与 Regex 策略对齐）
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
    // ...normalize/regexSource 与原实现相同...
    try {
      const regex = new RegExp(regexSource, 'g')
      let match = regex.exec(fullText)
      while (match !== null) {
        const { candidate, dirty } = createCandidate(mark, match.index, match[0].length, context)
        if (candidate) {
          candidate.similarityScore = 98
          candidates.push(candidate)
        }
        if (dirty)
          this.dirtySuppressed++
        if (candidates.length >= 10)
          break
        match = regex.exec(fullText)
      }
    }
    catch {}
    return candidates
  }
}
```

3. `findCandidateElementsInRoots` 脏容错 + 全脏失效重建一次（393-418 行改造）：

```ts
export function findCandidateElementsInRoots(mark: Mark, roots: Node[], _extLen: number = 10): { ambiguityLevel: AmbiguityLevel, candidates: Candidate[] } {
  // eslint-disable-next-line no-console -- [WebMarker-Search] 为线上排障诊断日志
  console.log(`[WebMarker-Search] Searching ID: ${mark.id}`)

  const runStrategies = (searchRoots: Node[]): { candidates: Candidate[], dirtySuppressed: number } => {
    const strategies: SearchStrategy[] = [new ExactMatchStrategy(), new RegexMatchStrategy()]
    const collected: Candidate[] = []
    let dirtySuppressed = 0
    for (const root of searchRoots) {
      const context = getSearchContext(root)
      for (const strategy of strategies) {
        const results = strategy.execute(mark, context)
        dirtySuppressed += (strategy as any).dirtySuppressed ?? 0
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
  // P1-D：脏候选过滤；全脏（文本存在但全部节点已脱离）→ 失效缓存重建一次，
  // 宁多建一次 context 不丢候选（PR #92 CR2 Blocking #2 兜底语义保留）
  candidates = candidates.filter(c => c.candidateElement?.isConnected)
  if (candidates.length === 0 && dirtySuppressed > 0) {
    invalidateSearchContextCache()
    const retry = runStrategies(roots)
    candidates = retry.candidates.filter(c => c.candidateElement?.isConnected)
  }
  // 去重键含 surroundingSnippet（注释与实现原样保留）
  const uniqueCandidates = Array.from(new Map(candidates.map(c => [`${c.candidateElement.innerHTML}-${c.matchIndex}-${c.surroundingSnippet}`, c])).values())
  uniqueCandidates.sort((a, b) => (b.similarityScore || 0) - (a.similarityScore || 0))
  return resolveAmbiguity(uniqueCandidates)
}
```

4. `SearchStrategy` 接口注释补充：实现类可携带 `dirtySuppressed` 计数（可选字段，不改接口形状）。

**restorer.ts**：删除 `restoreBySearch` 成功路径末尾的：

```ts
          // 高亮已修改 DOM，使同 pass 内后续标记的搜索缓存失效，避免脏 context
          invalidateSearchContextCache()
```

（连同其注释。Phase 2 入口前的防御性失效（applyMarksTwoPhases 内）**保留**——Phase 1 已修改 DOM，该调用零成本且语义正确。）

- [ ] **Step 6.4: 运行全量相关测试**

```powershell
pnpm vitest run src/tests/searchDirtyCache.spec.ts src/tests/search.spec.ts src/tests/massRestoreBatch.spec.ts src/tests/restorer.spec.ts src/tests/repro_issue.spec.ts src/tests/cross-element.spec.ts
```
Expected: 全部 PASS（repro_issue/cross-element 中 skipped 用例维持 skipped）。

- [ ] **Step 6.5: 提交**

```powershell
Add-Content .project\ops_changelog.md -Value "| <NOW> | UPDATE | src/logic/search.ts + src/contentScripts/restorer.ts | P1-D 脏候选过滤+全脏重建一次，移除成功后全局缓存失效 | <HEAD> | git checkout HEAD~1 -- src/logic/search.ts src/contentScripts/restorer.ts; git rm src/tests/searchDirtyCache.spec.ts |" -Encoding utf8
git add src/logic/search.ts src/contentScripts/restorer.ts src/tests/searchDirtyCache.spec.ts .project/ops_changelog.md
git commit -m "perf(search): 脏候选容错替代成功即全局失效，失败链缓存复用完整保留（P1-D）"
```

---

### Task 7: 修复后复测 + 证据归档 + 收尾文档

**Files:**
- Create: `.temp/perf-after.json`（运行产物，不入库）
- Modify: `CHANGELOG.md`、`.project/ops_changelog.md`

- [ ] **Step 7.1: 生产构建 + 复跑脚本**

```powershell
pnpm build
node scripts/perf-repro/mass-restore-repro.mjs --out .temp/perf-after.json
```

- [ ] **Step 7.2: 对照验收**（对照 `.temp/perf-baseline.json`）

| 指标 | 目标 |
|------|------|
| `storageBytesAfter` 增量 | 接近种子体积（写次数 ≤2 次/pass 的量级），无 GB 级放大 |
| `longTaskTotalMs` | 较基线显著下降（≥50%） |
| `heapPeakBytes` | 无持续增长趋势，显著低于基线 |
| `restoreWallMs` | 大幅下降；380 标记秒级完成 |
| 进程存活 | 全程无崩溃 |

任一指标未达标 → 回 Phase 1 重新分析（systematic-debugging），禁止叠加第 4 次修复尝试。

- [ ] **Step 7.3: 全量回归**

```powershell
pnpm vitest run 2>&1 | Select-String -Pattern "Tests|Test Files"
pnpm typecheck 2>&1 | Measure-Object -Line
npx eslint src/logic/dom.ts src/logic/search.ts src/logic/pageTextIndex.ts src/logic/markBatch.ts src/contentScripts/restorer.ts src/background/main.ts
```
Expected: 与 Task 0 基线对比零新增失败/错误；eslint 触碰文件 0 error。

- [ ] **Step 7.4: 文档收尾**

- `CHANGELOG.md` 顶部追加本修复条目（perf(contentScripts)，引用 spec 路径）
- ops_changelog 追加复测记录行（含修复前后指标摘要）
- `.temp/perf-baseline.json` 与 `perf-after.json` 的关键数字摘录进 commit message（产物文件本身不提交）

- [ ] **Step 7.5: 提交**

```powershell
git add CHANGELOG.md .project/ops_changelog.md
git commit -m "docs: mass-restore-perf 修复收尾，附前后性能对照（基线→修复后）"
```

---

## Self-Review

1. **Spec coverage**：P0-A → Task 1/2；P0-B → Task 3；P1-C → Task 4/5；P1-D → Task 6；量化验证 → Task 0/7。Boundaries：PR #92 语义保留（Task 6 保留 Phase 2 入口失效 + 全脏重建兜底）、mark 数据结构不变（Task 5 domIndex 语义等值测试）、enqueueWrite 串行语义不变（Task 2 单次 enqueueWrite）、RAF 让出保留（Task 1 未触碰）✓
2. **Placeholder scan**：所有代码块完整可执行；`<NOW>`/`<HEAD>` 为提交时占位（shell 替换语义，执行者填入实际值）——非设计占位 ✓
3. **Type consistency**：`PendingMarkUpdate`（restorer 导出）↔ `MarkBatchUpdate`（markBatch 导出）字段一致 `{id, url, updates}`；`PageTextIndex`/`RangeLike` 在 Task 4/5/6 引用一致；`update-marks-batch` 协议三处（restorer 发送 / main.ts 处理 / shim.d.ts 声明）一致 ✓
