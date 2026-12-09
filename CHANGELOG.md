# Unreleased

# Released

## [v0.10.2] - 2026-12-09

### [2026-12-09] fix(sidepanel): 标签管理批量操作修复——分组作用域 + 三态复选框 + 单次批量写 (#95)

- 分组级「管理标签」只作用于该大标题下的标记（原实现丢弃分组参数，勾选作用于整页）
- 批量提交合并为单条 `update-marks-batch`（单次整库写），修复多标记页面批量打标签时侧边栏卡死
- 勾选态三态化：全部有 → 勾选、部分有 → 半选横杠、没有 → 空白；半选/空白点击 → 只补缺少的标记，已勾选点击 → 全部移除
- 标签选择弹窗标题显示当前作用域（分组标题 / 网页标题）
- Reference: docs/superpowers/specs/2026-12-09-tag-batch-scope-design.md

## [v0.10.1] - 2026-12-08

### [2026-12-08] fix(search): 修复同段落多标记恢复失败——候选 LCA live 文本校验
fix(search): 修复同段落多标记恢复失败——候选 LCA live 文本校验

- v0.10.0 回归：P1-D 缓存收敛后，同段落第 2+ 个标记的候选 LCA 落到前序标记高亮 span 上，matchIndex 基于旧枚举偏移导致 applyPreciseHighlight 越界（'Apply highlight failed'）→ 冷却 → 恢复容易失败
- 修复：createCandidate 增加 LCA live 文本校验（substring(matchIndex, +matchLength) ≠ fullText 切片即判脏），走既有失效重建自愈；回归测试 repro-v100-failures.spec.ts（8 标记密集同段落 + 中英混排 + 嵌套内联，全恢复）

## [v0.10.0] - 2026-12-08

### [2026-12-08] perf(contentScripts): 恢复管线写合并与索引化，修复 380+ 标记大页崩溃 (#93)
perf(contentScripts): 恢复管线写合并与索引化，修复 380+ 标记大页崩溃

- P0-A pass 级批量写合并：新增 `update-marks-batch` 协议与 `markBatch.ts` 合并去重，恢复 pass 内每标记 1–2 次整库写（380 标记 ≈760 次写放大）收敛为 pass 末 ≤1 次批量冲正（`try/finally` 保证中途异常也落盘；无位置变化且无失败标记的标记不落盘）
- P0-B 侧边栏刷新广播去抖 300ms：批量写单次广播，消除逐标记广播风暴
- P1-C 新增 `PageTextIndex` pass 级全页文本索引：SearchContext/context snippet/domIndex 统一走一次构建的索引，消除每标记全页文本物化；差异源门控（hasDivergentContent 回退 legacy 口径）+ 持久化前内容校验（RAF 让出窗口内 DOM 漂移防护）
- P1-D 搜索缓存脏候选容错：成功应用不再全局失效搜索缓存，脏候选由 isConnected 就地抑制（全脏才重建一次），连续成功/失败链缓存复用收益完整保留
- 修复前后指标（perf harness：380 失效标记、~478KB 文本大页）：修复前 restoreWallMs 180313ms（180s 封顶截断，storageGrowth +150291、长任务 1/144ms、heap 峰值 ~21.9MB）；修复后 180305ms（同封顶截断，storageGrowth 0——批量写仅在 pass 末单次冲正的直接佐证、长任务 1/131ms、heap 峰值 29.0MB）。微观点位（诊断探针实测）：修复后单标记搜索+应用 1–3ms、pass 期间主线程空闲率 99%、RAF 让出为唯一等待点。两次 wall time 均被 harness 环境的 1Hz 合成 BeginFrame 帧服务节流支配（窗口级渲染节流，与产品代码成本无关，诊断证据 .temp/diag-samples.json），基线「0.49s/标记=存储写往返」归因在该环境中无法复现证实；写次数收敛（760→≤2）由单测 massRestoreBatch.spec/restorer.spec 断言保证。复测与诊断详见 spec 收尾记录。
- Reference: docs/superpowers/specs/2026-12-07-mass-restore-perf-design.md

### [2026-10-15] fix(contentScripts): 消除打字触发的 300ms 循环全文搜索卡顿 (#91) (#92)
fix(contentScripts): 消除打字触发的 300ms 循环全文搜索卡顿 (#91)



### [2026-09-22] feat(sidepanel): 跳转历史回退——标记跳转后可返回跳转前位置（多级栈） (#90)
feat(sidepanel): 跳转历史回退——标记跳转后可返回跳转前位置（多级栈）

## [v0.9.1] - 2026-09-13

### [2026-09-13] fix(assets): 清理旧品牌图标残留——popup 内联像素图标移除 + 删除孤儿 src/assets/logo.svg
fix(assets): 清理旧品牌图标残留——popup 内联像素图标移除 + 删除孤儿 src/assets/logo.svg（蓝色时代资产，零引用）

## [v0.9.0] - 2026-09-13

### [2026-09-11] feat: 本地 JSON 备份/导入——Options 备份与恢复区（roadmap §3 P0） (#88)
feat: 本地 JSON 备份/导入——Options 备份与恢复区（roadmap §3 P0）


### [2026-09-11] feat(onboarding): add Coach Tip first-use overlay + Tooltip shortcut hint (#87)
feat(onboarding): add Coach Tip first-use overlay + Tooltip shortcut hint


### [2026-09-08] feat(docs): 体验页与落地页补标记备注 (#85) (#86)
feat(docs): 体验页与落地页补标记备注 (#85)


### [2026-09-08] feat: 免安装体验页组 docs/try/ + Options Welcome 快捷键说明 (#83) (#84)
feat: 免安装体验页组 docs/try/ + Options Welcome 快捷键说明 (#83)


### [2026-09-07] refactor+fix: 自有 UI 质感对齐宣传页（neutral/去阴影）+ 侧边栏标题交互修复 (#82)
refactor+fix: 自有 UI 质感对齐宣传页（neutral/去阴影）+ 侧边栏标题交互修复


## [v0.8.0] - 2026-08-21

### [2026-08-21] feat(sidepanel): 章节大纲级吸顶（四级堆叠完整） (#78)
feat(sidepanel): 章节大纲级吸顶（四级堆叠完整）


### [2026-08-21] fix(sidepanel): 吸顶两级优化——header 零跳变 + 网页级吸顶 (#77)
fix(sidepanel): 吸顶两级优化——header 零跳变 + 网页级吸顶


### [2026-08-21] style(sidepanel): 统一卡片层级——常驻层零阴影，阴影只表达浮层 (#76)
style(sidepanel): 统一卡片层级——常驻层零阴影，阴影只表达浮层


### [2026-08-21] fix(sidepanel): 长标题不再挤出数量统计 (#75)
fix(sidepanel): 长标题不再挤出数量统计


### [2026-08-21] fix(sidepanel): 菜单翻向未生效 — UnoCSS 不扫描 .ts 字符串字面量 (#73)
fix(sidepanel): 菜单翻向未生效 — UnoCSS 不扫描 .ts 字符串字面量


### [2026-08-21] feat(sidepanel): 网页级标题补标记计数 (#74)
feat(sidepanel): 网页级标题补标记计数


### [2026-08-20] fix: 底部菜单翻向 + 补登 vitest setupFiles（修 main 测试崩溃） (#72)
fix: 底部菜单翻向 + 补登 vitest setupFiles（修 main 测试崩溃）


### [2026-08-20] feat(theme): 主题手动切换（跟随系统/浅色/深色） (#71)
feat(theme): 主题手动切换（跟随系统/浅色/深色）


### [2026-08-20] docs(landing): 宣传页英文版（i18n PR-2） (#70)
docs(landing): 宣传页英文版（i18n PR-2）


### [2026-08-20] feat(i18n): 英文国际化 — 扩展 UI 双语（PR-1） (#69)
feat(i18n): 英文国际化 — 扩展 UI 双语（PR-1）


### [2026-08-20] fix(content): 已有标记 Tooltip 改用点击点锚点 (#67)
fix(content): 已有标记 Tooltip 改用点击点锚点


### [2026-08-20] style(ui): 视觉精修 Sprint — 可读性 / 层级减负 / 微交互 (#66)
style(ui): 视觉精修 Sprint — 可读性 / 层级减负 / 微交互


### [2026-08-20] docs(landing): OG/Twitter Card 分享卡片支持 (#64)
docs(landing): OG/Twitter Card 分享卡片支持


### [2026-08-20] 宣传前 UI 优化：品牌色统一 amber + Tooltip 定位与拖拽 (#63)
宣传前 UI 优化：品牌色统一 amber + Tooltip 定位与拖拽


## [v0.7.2] - 2026-07-28

### [2026-07-28] fix(tooltip): 阻止创建标签按钮的 mouseup 冒泡关闭 tooltip (#56)
fix(tooltip): 阻止创建标签按钮的 mouseup 冒泡关闭 tooltip

### [2026-07-28] feat(content): 记忆上次使用的标签，新建标记默认预选 (#54) (#55)
feat(content): 记忆上次使用的标签，新建标记默认预选 (#54)

### [2026-07-04] feat(sidepanel): add search with context preservation and compact mode (#52) (#53)
feat(sidepanel): add search with context preservation and compact mode (#52)

## [v0.7.1] - 2026-07-03

### 🛡️ 稳定性

- **Fix**: 修复首次连接 GitHub Gist 时覆盖远程数据的问题 (#51)。现在会先拉取并合并远程数据，再启用自动同步。
- **Fix**: 使用 `getGistById` 获取完整 Gist 内容，避免 `/gists` 列表接口缺失文件内容。
- **Fix**: 重构同步队列，拆出 `performPullInternal`，消除错误恢复路径中的嵌套队列死锁风险。
- **Fix**: 增加错误恢复冷却期与 `canPush` 守卫，防止失败后重复推送覆盖远程。
- **Fix**: MV3 Service Worker 兼容：`triggerPull` 增加 `webext-bridge` 超时回退到原生消息。
- **Fix**: Popup 直接调用 `chrome.sidePanel.open`，保留用户手势，避免侧边栏打不开。
- **Fix**: CSP 合规：内联主题脚本抽离为外部模块。
- **Fix**: Background 中防护 `window` 和 `chrome` 访问，提升 MV3 稳定性。

### ✨ 功能

- **Feat**: 新增"高亮行高"设置项，修改后实时广播刷新所有页面高亮。
- **Feat**: Sidepanel 展示恢复失败的原文上下文提示。
- **Feat**: Options 页面新增粘性侧边栏导航、Scroll Spy 和保存反馈。

### 🏗️ 架构

- **Refactor**: 简化恢复策略，跳过 Level 3/4 路径与歧义弹窗，标记失败时写入 `restoreFailedAt`。

### 📝 文档

- **Docs**: 更新 README、Landing Page、TECHNICAL.md，明确当前自动恢复层级为 Level 1/2/2.5，Level 3/4 已跳过。
- **Docs**: 修正同步架构文档中"加密存储"为"私有存储"，补全 `enqueueSync` 返回值，精确描述 LWW 合并策略。

## [v0.7.0] - 2026-06-05

### 🛡️ 稳定性

- **Fix**: 修复存储竞态条件，防止极端场景下的数据覆盖与丢失 (#45)。
- **Fix**: 为 `ensureReady` 守卫增加超时拒绝机制，避免死锁。
- **Fix**: 优化 `mergeDefaults` 策略，确保关键数据结构的 schema 一致性。

### 🏗️ 架构重构

- **Refactor**: Sidepanel 模块化重构 (#47)。将 800+ 行的单文件拆分为 5 个 Composables (`useSidepanelData`, `useMarkActions`, `useTagActions`, `useUIState` 等) 和 5 个组件，大幅提升可维护性与测试覆盖率。
- **Feat**: 集成 `refreshAllMarks` 到 `useSidepanelData`，生命周期更安全。

### ☁️ GitHub Gist 同步

- **Feat**: 实现 GitHub Gist 双向同步 (#41)。支持拉取、推送、增量合并。
- **Feat**: 引入墓碑机制 (tombstoning) 与统一写入队列，彻底消除同步死锁风险。
- **Feat**: 增加 Token 过期处理与重试逻辑。

### ✨ UI / UX

- **Feat**: StorageManager 全新交互 —— 支持展开/折叠，带动画过渡，实时显示存储配额百分比。
- **Feat**: Popup 视觉升级 —— 主操作按钮使用品牌蓝色，增加 SVG Logo，提升品牌辨识度。
- **Fix**: DisambiguationModal 完整适配暗黑模式。
- **Fix**: 彻底解决滚动条导致的布局抖动问题（WebKit + Firefox 双兼容）。
- **Fix**: 自定义细滚动条（6px）全局统一，颜色抽取为 CSS 变量。
- **Fix**: 空状态居中策略优化，不再强制撑满高度。
- **Fix**: 设置按钮从绝对定位改为行内弹性布局，避免长列表时无法访问。
- **Chore**: 清理未使用的 `Prompt.vue` 组件，减少维护负担。

### 📊 可观测性

- **Feat**: 高亮恢复失败统计 —— 采集失败 URL 与原因，辅助优化搜索算法。
- **Feat**: 本地存储配额监控 —— 实时追踪占用率，预防极端崩溃。
- **Feat**: 同步 Payload 大小预警 —— 实时监控 Gist 同步数据体积。

### 📝 文档

- **Docs**: 重写 README，定位更聚焦："一款能够精准跳转的网页文本标记工具"。
- **Docs**: Landing Page (`docs/index.html`) 文案与视觉同步更新。
- **Docs**: 新增 `NIT_ROADMAP.md`，汇总后续迭代建议。

---

## [v0.6.0] - 2026-05-22

- **Feat**: 内容关联与侧边栏三级架构 (标签 -> 网页 -> 标记) (#33, #37).
- **Feat**: 侧边栏手风琴式折叠、互斥展开与数量徽标 (#38, #39, #40).
- **Feat**: 优化 Markdown 导出 (平铺标题层级，更好的嵌入体验).
- **Feat**: 页面按最近活跃排序，标记按文档位置排序 (#35).
- **Fix**: 错误收集范围过滤 (仅限扩展错误) (#34, #36).
- **Fix**: 修复知乎等页面的恢复问题 (两阶段恢复与防抖弹窗).
- **Fix**: 侧边栏圆角恢复、模板嵌套错误修复及术语统一.


### [2026-04-16] Error Collection & Export

- **Feat**: Implement unified error collection (`ErrorCollector`) to intercept and store runtime errors and unhandled rejections from background and content scripts.
- **Feat**: Add "Export Error Logs" functionality in Options page for manual feedback reporting.

### [2026-04-15] Robustness & Performance Update

- **Fix**: Resolved restoration performance issues on dynamic SPA pages (e.g., Bilibili) by implementing 300ms debounce and global search fallback.
- **Fix**: Added pre-check filtering using `innerText` to prevent expensive DOM traversals for missing elements.
- **Fix**: Corrected data persistence logic to ensure restored mark details (`text`, `html`, `shadowHostSelector`) are properly updated in background storage.
- **Fix**: Improved markup sanitization to strip nested highlight tags (#4) and enhanced Markdown export format (#16).
- **Fix**: Optimized mutation observation to target specific comment containers instead of document.body, significantly reducing CPU overhead.

### [2026-04-10] Cross-Element Restoration & Self-healing

- **Feat**: Support restoring highlights spanning multiple block elements.
- **Feat**: Introduced "Mark Evolution" (Self-healing) mechanism that updates mark metadata after successful non-perfect recovery.
- **Feat**: Refactored search algorithm using Least Common Ancestor (LCA) and multi-anchor consensus.
- **Fix**: Improved search boundary alignment to prevent preview truncation in large content deletion scenarios.

### [2026-04-10] feat: automate CHANGELOG.md update and update GEMINI.md diagram (#19)

- **Feat**: automate CHANGELOG.md update and update GEMINI.md diagram

### [2026-04-08] - Highlight Disambiguation

- Implement tiered matching algorithm (Exact -> Contextual -> Fuzzy) for highlight restoration.
- New `DisambiguationModal` UI for manual resolution of multiple candidates.
- Context fingerprinting: Capture 20-char snippets before and after selection.
- Automatic storage repair: Update Rangy paths after successful manual resolution.

- Refactored `src/contentScripts/index.ts` to integrate tiered restoration flow.
- Enhanced `findCandidateElements` with fuzzy similarity scoring (Dice's Coefficient).

## [2025-12-22]

- Add '结构性回顾' to package.json keywords (194a907)

## [2025-12-30]

- Merge pull request #5 from catx1726/task/3-fix-shadow-dom (096d935)

## [2025-12-30]

- Merge pull request #8 from catx1726/task/7-options-desc (9d9c57a)

## [2025-12-30]

- Merge pull request #9 from catx1726/task/6-options-blacklist (0b1b4cb)

## [2025-12-31]

- Merge pull request #11 from catx1726/task/10-side-save (9db9003)
