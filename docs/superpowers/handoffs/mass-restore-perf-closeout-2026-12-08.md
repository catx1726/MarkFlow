---
handoff_id: mass-restore-perf-closeout-2026-12-08
author: OpenCode (opencode, GLM)
created: 2026-12-08
status: active
session_scope:
  - 性能问题修复全闭环：380+ 标记大页崩溃（PR #93，六轮 AI CR）→ v0.10.0 发布 → 同段落回归热修 → v0.10.1 发布 → 真机数据实测（89/91）
  - Firefox markdown 渲染扩展场景排查（未闭环，待 Driver 决策）
  - 架构债核算（整库驻留 3 个扩展页，已入 spec，决策：独立排期不搭车）
next_task:
  - Firefox 场景决策：实施「大范围替换感知 + 冷却豁免全量恢复」加固 / 先取证 / 记录为已知限制（见 §4）
  - 漂移容忍产品决策：唯一精确匹配是否跳过上下文相似度门槛 75（见 §5）
  - 真机验证：Firefox 上按 §4 方案验证 + v0.10.1 的 Chrome 真机清单（PR Test Plan）
dependencies:
  - docs/superpowers/specs/2026-12-07-mass-restore-perf-design.md（含 As-built 与内存上界/架构债/成本收益核算）
  - docs/superpowers/specs/2026-12-07-mass-restore-perf-mri.md
  - docs/superpowers/plans/2026-12-07-mass-restore-perf.md
  - docs/superpowers/handoffs/coach-tip-closeout-2026-09-11.md（环境陷阱部分仍有效）
---

# Mass-Restore-Perf 收口 & Firefox 场景交接

## ⚠️ 0. 安全事项（立即处理）

Driver 在对话中粘贴了 **GitHub PAT 明文**（`ghp_FU7O...3c32`，用于拉取 Gist 数据）。**请立即到 GitHub → Settings → Developer settings → Tokens 撤销该 token**。该 token 未被写入任何仓库文件（仅会话内存使用）。

## 1. 仓库状态（新 session 必读）

- **main HEAD = `2d8dcec`**，工作区干净（仅 1 个本地未入库工件，见 §6）
- 已发布：**v0.10.1**（tag + GitHub Release 含 chromium zip），manifest 0.10.1
- 版本线：v0.9.1 → v0.10.0（PR #93 + #92 + #90 三个 feature/fix）→ v0.10.1（回归热修 a02ee49）
- 验证基线：vitest **303 passed / 5 failed / 4 skipped**（failed = tagTree×4 + useUIState×1 存量）+ useSidepanelData 文件级收集错误（存量）；tsc 26 行全存量；eslint 触碰文件 0 error
- PR #93 已合并（六轮 AI CR 全处置，处置记录见 PR 评论）；AI CR 由 push 触发（`.github/workflows/ai_review.yml`：opened/synchronize/reopened），**主分支 docs 直推不触发**

## 2. 交付清单（本 session）

| 交付 | 位置 | 状态 |
|------|------|------|
| MRI 根因链（真数据量化） | `docs/superpowers/specs/2026-12-07-mass-restore-perf-mri.md` | 入库 |
| 设计 Spec + As-built（含内存上界/架构债/成本收益核算） | `docs/superpowers/specs/2026-12-07-mass-restore-perf-design.md` | 入库 |
| 实施 Plan | `docs/superpowers/plans/2026-12-07-mass-restore-perf.md` | 入库 |
| P0/P1 修复（PR #93，16 commits） | restorer/search/dom/pageTextIndex/markBatch/textOffset/background | 已合并 |
| v0.10.0 发布 | tag + gh release + index.html 链接 | 完成 |
| 同段落回归热修（a02ee49）+ v0.10.1 发布 | search.ts LCA live 文本校验 + repro-v100-failures.spec.ts | 完成 |
| TECHNICAL 决策回退说明 | Driver 指定解决方案入 **spec**（非 TECHNICAL.md），TECHNICAL 已还原 | 完成 |

## 3. v0.10.0 回归闭环（已解决）

**症状**：真机同段落第 2+ 个标记恢复失败。
**根因**（探针实证）：P1-D 移除「成功即失效」后，同段落后续标记复用旧上下文 → 候选 LCA 落到前序标记的高亮 span（total=29）而 matchIndex 基于旧枚举（=99）→ 容器错位 → `applyPreciseHighlight` 越界返回 null → `Apply highlight failed` → 冷却。
**修复**：`createCandidate` 增加 **LCA live 文本校验**（`lcaTextNodes` 零额外遍历，`substring(matchIndex, +matchLength) ≠ fullText 切片` 即判脏）→ 走既有重建自愈。
**测试**：`repro-v100-failures.spec.ts`（8 标记密集同段落 + 中英混排 + 嵌套内联，RED 4/8 失败 → GREEN 8/8）。
**真机验证**：真实 Chrome + Gist 真实 91 标记 + 真实页面 → **89/91 恢复**，2 个失败为内容漂移（.md 被编辑：文本已删 / 上下文超阈值）——设计内正确行为。

## 4. 当前主线（未闭环）：Firefox markdown 渲染扩展场景

**Driver 症状（Firefox）**：首次打开书页标记不恢复；滚动到底部才恢复。
**Driver 自述原因**：Firefox 上装了 markdown 渲染扩展（把 text/plain 的 pre 替换为富 HTML DOM）。
**机制推演（DOM 双世代）**：我们的恢复跑在旧世代 pre DOM 上 → 渲染扩展 wholesale 替换 DOM → 恢复成果被销毁 → 设计上 MutationObserver 增量恢复应在新 DOM 自愈，但存在两个缺口：① 初始失败标记的冷却退避（最长 30s）人为推迟恢复；② 无「DOM 整体替换」感知（冷却豁免）。
**已实测排除**（Firefox 128 headless/headful 探针）：渐进渲染否证（初始 textContent = 94,373 单节点，滚动不变）；RAF 节流否证（恒定 60Hz）。
**候选加固方案（待 Driver 决策）**：增量 pass 中检测「大量已恢复标记的 span 集体消失」（restoredMarkIds 的 span 存在率骤降）→ 触发**全量恢复 + 冷却豁免**（DOM 整体替换意味着旧失败上下文作废）。通用受益场景：markdown 渲染器/暗色模式/翻译类扩展、SPA 大改版。

**✅ Driver 已批准的加固设计（2026-12-08，两层，待新 session 实施）**：

- **层级 1（核心，Driver 提议）：恢复启动前的 DOM 稳定化门**——`initialize()` 时监听 body childList 变更，**静默 600ms 或等满 3s（上限，先到者）**才启动初始恢复。原理：markdown 渲染器/暗色模式/翻译类扩展在前 1-2s 内重构 DOM，等待静默意味着一次性恢复进**最终 DOM**——若标记创建时同样带着渲染器（序列化路径与渲染后 DOM 同世代），**Phase 1 直接成功，连搜索兜底都省了**。代价：静态页恢复延后 ~600ms（密集页管线本身 ~1.6s，可接受）。SPA 页：变更持续 → 3s 上限生效，行为与现状相近。
- **层级 2（兜底，保留）：大范围替换感知 + 冷却豁免全量恢复**——应对恢复完成后的迟发重构（动态内容、超过 3s 的慢渲染器）。检测「restoredMarkIds 中 span 集体消失」→ 全量恢复 + 冷却豁免。

**加固的安全性与护栏（回应 Driver「会不会回到内存溢出/崩溃」的核算，2026-12-08）**：
- 原始三大放大器不复活：全量恢复仍走 P0-A 批量管线（≤2 次整库写，A3 不复活）；索引 pass 级一次构建 + 候选级重建有上界（A1）；查询 O(局部)（A2）
- 新增风险 = 触发频率失控（两个扩展互相替换 DOM 的 ping-pong，主要针对层级 2）→ 必须随方案实施三项护栏：① 全量恢复最小间隔 10s（间隔内消失只记日志）；② 连续 3 次触发熔断（停止自动触发，仅日志等用户手动刷新）；③ 检测 O(M) 且仅 restoredMarkIds ≥ 20 时执行
- 内存：检测 O(M) 计数无新分配；触发的全量恢复 = 普通 pass 内存画像（缓冲数百 KB + 索引 ~7MB，瞬态 GC 回收），实测堆峰值 29MB 同画像，无新增累积
- 层级 1 的内存画像：等待期只有 MutationObserver 监听（零分配），恢复管线本体不变
**注意**：Playwright Firefox 不支持加载 WebExtension——Firefox 端验证需 Driver 手动进行或搭临时 profile 手工装载。

## 5. 其他待决策项

1. **漂移容忍策略**：真机 2 个内容漂移失败中，6a3skgq 文本仍在但上下文相似度 <75 被拒——「唯一精确匹配是否豁免上下文门槛」是产品取舍（防幽灵恢复 vs 漂移容忍），Driver 定。
2. **PR #93 follow-up 四项**：批量写跳过打点 / backfill 显式 mock / ui.ts 弹窗 apply 校验（预存风险）/ CHANGELOG 诊断措辞。
3. **CR Round 6 Nits**：offsetOf 快照边界注释、rangeStartOffsetInIndex JSDoc 同步、eslint 注释拆分、mkSeq 重置、Spec 状态头（已更新✓）等——全部 follow-up。
4. **架构债**（已核算入 spec）：整库驻留实际仅 3 个扩展页（content script 已零驻留），重构收益被 P0-A 前置兑现大半——独立排期，触发时机 = 下次 sidepanel 数据流开发时顺带手术。

## 6. 环境陷阱备忘（本 session 新增，勿重复踩）

1. **GitHub PAT 泄露**：见 §0，立即撤销。
2. **PS 5.1 控制台编码**：中文经控制台管道读写必 GBK 乱码——**中文文件内容一律用 Write 工具 + 字节级 append**（`[System.IO.File]::WriteAllText/ReadAllBytes`，验证 U+FFFD=0）；`Set-Content -Encoding utf8` 会给文件加 BOM，`git commit -F` 会把 BOM 带进提交信息（需 `WriteAllText` + `UTF8Encoding($false)`）。
3. **PS 双引号 here-string 会插值 `${...}`**——给 JS/TS 模板字符串打补丁时用单引号 here-string `@'...'@`，且小心 TS 模板字面量内多余的 `` ` ``（会截断字符串字面量）。
4. **Playwright + MV3 扩展（Chrome 128）**：`browser.serviceWorkers()` 与 CDP `Target.getTargets` **都看不到扩展 SW**（休眠/惰性）；种子数据走 **Options 扩展页**（`chrome-extension://<id>/dist/options/index.html` 的 main world 有 chrome.storage）——扩展 ID 固定 `djipijpdlpkgneimenjipmnfgkkcejcf`（unpacked 路径哈希）。`chrome://extensions` WebUI 读取状态用 `it.shadowRoot.querySelector('cr-toggle')`（非 `#enable-toggle`）。
5. **Firefox 测试**：playwright Firefox（128.0，已安装）不支持加载 WebExtension；text/plain 页面 = 单 `<pre>` + 单文本节点（无渐进渲染）；rAF 恒 60Hz 无节流。
6. **esm 脚本**：`.temp/*.mjs` 里不能用 `require`（须 `import`）；playwright 需从仓库目录解析（脚本放 `.temp/` 内）。
7. **pnpm shim**：PATH 无 pnpm 时用 `& "$env:LOCALAPPDATA\pnpm\.tools\pnpm\9.7.1\bin\pnpm.CMD"`；node_modules 的 .bin 曾损坏（手工修复过，见 Task 4 报告）——tsc/eslint 可用 `node node_modules\typescript\bin\tsc --noEmit` 直连形式。
8. **真实数据工件**（本机 %TEMP%，未入库）：`markflow-sync.json` / `book-marks.json` / `book-page.html`（Driver 的 Gist 数据与真实页面，**含版权译文，不入仓库**）；`src/tests/real-data-repro.spec.ts` 依赖上述文件（未入库，防 CI 失败）。

## 7. 验证证据存档

- PR #93 六轮 CR 处置评论：见 GitHub PR #93 评论串（R1-R6 逐项处置 + 论证）
- 真实 Chrome 实测：`.temp/probe-timeline.txt`（91 标记逐个 2-9.8ms、fetch 3.3ms、RAF 让出 91 次 567→1561ms）——**「恢复延迟 ~1.6s」的构成：实际工作 395ms + RAF 让出 ~1000ms（65%）**
- 真实数据 jsdom 复现：89/91（2 内容漂移失败：wvc0pom 文本已删、6a3skgq 上下文超阈值）
- Firefox 排除项证据：`.temp/` 下 ff-dom-probe / ff-raf 探针输出（渐进渲染否证、rAF 60Hz）
- 发布产物：gh release v0.10.0 / v0.10.1（chromium zip）；`extension-firefox.zip` 待 Driver 上传 AMO
- 已知性能边界：P1-C 索引加速限无差异源页面；恢复延迟优化方案（A 时间片预算 / B 视口优先 / A+B）已汇报待决策——**若 Driver 认为延迟体感需优化，方案 A 改动极小**
