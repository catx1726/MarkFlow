# MRI：380+ 标记大页恢复导致浏览器崩溃

> 日期：2026-12-07 ｜ 状态：根因已定位（代码证据链），待复现量化
> 关联：issue #91 / PR #92（打字卡顿修复）的后续——本问题是同一条恢复管线的
> 「标记规模 × 页面规模」放大场景，PR #92 的节流不覆盖首次全量恢复路径。

## 1. 复现环境

- 扩展：MarkFlow（本仓库生产构建，Chromium）
- 页面：`http://localhost:5500/TheDesignOfEverydayThings_中英对照/chapter-1.md`
  （Live Server 托管的整章双语书页，正文 MB 级；`.md` 渲染后 DOM 元素多、文本量大）
- 数据：全库 380+ 标记，其中大量标记位于该页（长笔记阅读场景）
- 症状：页面加载后主线程长时间卡死 → 内存持续暴涨 → 渲染进程崩溃（Aw, Snap），
  严重时拖垮整个浏览器

## 2. 根因链（代码证据）

### 触发器 T1：Phase 2 搜索兜底被 mass 触发
`src/contentScripts/restorer.ts::applyMarksTwoPhases()`
页面 DOM 与标记创建时不一致（markdown 重渲染/渲染器差异/双语排版重排）→
Rangy 序列化路径批量失效 → 380 个标记全部进入逐个搜索兜底（205-229 行）。

### 放大器 A1：每标记重建全页 SearchContext（O(M × P)）
成功恢复后 `invalidateSearchContextCache()`（restorer.ts:369）→ 下一个标记
重建 context（search.ts:453-483）：全树 getAllTextNodes + fullText 拼接
（MB 级字符串）+ structureBoundaries 对每个 h1-6/div/p/li/section/article
做子树遍历（O(E×D)）。380 次成功 × 全页重建 = GB 级瞬时字符串分配。
（失效是 PR #92 修复的脏节点问题，属正确性约束，不能简单删除。）

### 放大器 A2：每标记一次全页文本物化
`getHighlightContext` → `calculatePreciseOffset(range, document.body)`
（dom.ts:281 → 90-101）对 body `selectNodeContents + toString()` ——
每标记一次全页字符串物化；Phase 1 的 `validateRange`（restorer.ts:241，
有 surroundingSnippet 的标记）同样触发。380 × 全页 = 数百 MB～GB 分配。
**该路径独立于 Phase 2 存在**：即使全部标记路径恢复成功，首次恢复仍有
380 次全页物化（次级卡顿源）。

### 放大器 A3：存储写放大（崩溃主因候选）
每标记成功写 1-2 次 `update-mark-details`（restorer.ts:219-223、348-367，
相似度 ≥90 时写全量详情 + 恒写 `restoreFailedAt: null`）→
background `marksByUrl.value = { ...marksByUrl.value }`（main.ts:225-237）→
深度 watch → **全量 JSON.stringify 整库** 写 storage.local（760 × MB 级）→
`storage.onChanged` → content script **全量 JSON.parse 整库**（renderer 进程
760 × MB 级）+ `enqueueWrite` 每写广播 `refresh-sidepanel-data`（main.ts:81）
→ 侧边栏打开时每次广播 `get-all-marks` 全量拉取 + 380 项 Vue 重渲染。

### 放大器 A4：MutationObserver 反馈
每个高亮 span 插入都是 childList 变更 → observer 收集 → 恢复 pass 排程
（monitor.ts）；Phase 2 完成后增量 pass 升级全量（restorer.ts:84-85）→
`get-marks-for-url`（1-2MB 消息往返）+ 380 × `querySelectorDeep` 过滤。
有界但加剧卡顿；5s 重验窗内每次 DOM 变更重复一次全量 pass。

### 合计效应
GB 级瞬时分配 + 分钟级主线程饱和 → 渲染进程 OOM 崩溃。

## 3. 带宽估算（380 标记 × 1MB 正文页 × 整库 3MB）

| 路径 | 次数 | 单次成本 | 合计 |
|------|------|----------|------|
| A2 全页物化 | 380+ | ~1MB 字符串 | ~400MB+ |
| A1 context 重建 | ≤380 | ~2-5MB（含 boundaries） | ~1GB 级 |
| A3 整库 stringify（bg） | ≤760 | ~3MB | ~2GB 级 |
| A3 整库 parse（content） | ≤760 | ~3MB | ~2GB 级 |
| A3 sidepanel 广播→全量拉取 | ≤760 | ~3MB + 380 项渲染 | 崩溃级 |

## 4. 量化复现方案（验证阶段用）

生产构建 + `chromium.launchPersistentContext(--load-extension)` +
种子 380 标记的合成大页（~1MB 正文，且刻意让 Rangy 路径失效触发 Phase 2）。
对比指标：主线程 long task 数/时长、renderer 峰值内存、storage.local 写次数
与字节数、是否崩溃。修复后同脚本复测。
