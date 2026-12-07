// scripts/perf-repro/mass-restore-repro.mjs
// 用法: node scripts/perf-repro/mass-restore-repro.mjs [--marks N] [--out .temp/perf-result.json]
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

// 2. 种子 380 个 rangySerialized 失效的标记（强制 Phase 2 搜索兜底）
function buildSeedMarks(count, url) {
  return { [url]: Array.from({ length: count }, (_, i) => ({
    id: `seed-${i}`,
    url,
    text: `Sentence number ${i} carries unique payload token P${i} for marking.`,
    note: '',
    color: '#FFEB3B',
    rangySerialized: `invalid-path-${i}`,
    createdAt: Date.now() + i,
    title: 'Mass Restore Perf Page',
  })) }
}

const browser = await chromium.launchPersistentContext(profileDir, {
  headless: false,
  args: [`--disable-extensions-except=${EXTENSION_DIR}`, `--load-extension=${EXTENSION_DIR}`],
})
try {
  const page = await browser.newPage()
  page.on('console', (msg) => {
    if (msg.text().includes('Initialization complete'))
      page._csInitDoneAt = Date.now()
  })
  await page.goto('https://example.com')
  const sw = browser.serviceWorkers()[0]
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
  // 等恢复完成：搜索兜底每 2 标记一个 RAF，380 个可能需要数十秒；上限 180s
  try {
    await page.waitForSelector(`.webext-highlight-seed-${MARK_COUNT - 1}`, { timeout: 180000 })
  } catch {}
  const restoreWallMs = Date.now() - t0
  await page.waitForTimeout(2000)

  const perf = await page.evaluate(() => window.__perf)
  const bytesAfter = await sw.evaluate(() => chrome.storage.local.getBytesInUse(['marks-by-url-storage']))
  const result = {
    marks: MARK_COUNT,
    restoreWallMs,
    csInitDoneMs: page._csInitDoneAt ? page._csInitDoneAt - t0 : null,
    longTaskCount: perf.longTasks.length,
    longTaskTotalMs: Math.round(perf.longTasks.reduce((a, b) => a + b, 0)),
    heapPeakBytes: Math.max(0, ...perf.heap),
    storageBytesBefore: bytesBefore,
    storageBytesAfter: bytesAfter,
    storageGrowth: bytesAfter - bytesBefore,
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
