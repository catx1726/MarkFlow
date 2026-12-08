# Mass Restore Perf：380+ 标记大页恢复崩溃修复设计

> MRI：`docs/superpowers/specs/2026-12-07-mass-restore-perf-mri.md` ｜ 日期：2026-12-07 ｜ 状态：已实施并随 v0.10.0 发布（2026-12-08，PR #93，六轮 CR 处置完毕）

## Goal

消除 380+ 标记在 MB 级大页上的恢复管线放大效应：renderer 崩溃（OOM）降级为
可感知但可用的正常加载；首次全量恢复即使路径全部失效也能在秒级完成且不崩。

## Approach

**P0（崩溃消除，先做）**

- **A 批量写合并**：`applyMarksTwoPhases` Phase 2 收集本 pass 所有成功的
  mark 更新（含 restoreFailedAt 失败标记），pass 结束一次性提交
  `update-marks-batch`；background 逐条 apply 后**单次**赋值 `marksByUrl.value`
  （storage.local 全量写 760 → ≤2 次）。序列化结果与存量一致（路径恢复成功、
  搜索结果未变）的标记跳过更新——无 DOM 位置变化就不写库。
- **B 侧边栏广播去抖**：`enqueueWrite` 的 `refresh-sidepanel-data` 广播
  debounce（300ms），批量写后单次广播；sidepanel `get-all-marks` 拉取频次
  从「每写一次」降到「每批一次」。

**P1（卡顿消除，A/B 落地后做）**

- **C pass 级 PageTextIndex**：将 SearchContext 的文本索引
  （textNodes/cumulativeOffsets/fullText）抽为独立 pass 级共享设施；
  `getHighlightContext` 的 surroundingSnippet 与 `calculatePreciseOffset`
  的 domIndex 全部改走索引查询（每 pass 建一次，O(深度) 每查询），
  杜绝每标记全页字符串物化（Phase 1 validateRange 同步受益）。
  索引对被 Rangy 拆分的节点容错：查询时节点 `isConnected` 校验，
  失配节点回退 `indexOf`（零分配扫描）或局部重建。
- **D 搜索缓存失效策略收敛**：成功恢复后不再全局 `invalidateSearchContextCache()`，
  改为 createCandidate/findCommonAncestor 对 detached 节点容错
  （跳过失效候选，候选数不足以裁决时才升级失效重建一次）。
  失败链（无 DOM 变更）保持完整缓存复用——此为 issue #91 缓存收益的主场景。

## References

- Phase 2 循环：`src/contentScripts/restorer.ts::applyMarksTwoPhases()`（205-229）
- 缓存失效点：`src/contentScripts/restorer.ts:369` + `src/logic/search.ts:362-377`
- 全页物化：`src/logic/dom.ts::calculatePreciseOffset()`（90-101）、`getHighlightContext()`（281）
- 写放大：`src/background/main.ts::enqueueWrite()`（73-87）、`update-mark-details`（221-244）
- 广播消费：`src/sidepanel/composables/useSidepanelData.ts:44`
- 完整根因链：`docs/superpowers/specs/2026-12-07-mass-restore-perf-mri.md`（入库副本，原始 `.temp/mri-mass-restore-perf.md`）

## Boundaries

- **不回退 PR #92 已修问题**：失败冷却/指数退避/typing 过滤/增量恢复语义全部保留；
  P1-D 的容错必须覆盖 CR2 Blocking #2 记录的脏节点 TypeError 场景
  （detached 候选跳过后若候选耗尽，走一次性失效重建，宁多建一次不丢候选）
- 不改变 Mark 数据结构（domIndex 语义保持「全页文本偏移」，
  PageTextIndex 只是计算路径替换，存量数据兼容）
- 不动 monitor 增量恢复/5s 完成态早退（#91 产物），A4 反馈有界不在本期范围
- 批量写保持 writeQueue 串行语义与 enqueueWrite 失败不中断后续写的约定；
  `refresh-sidepanel-data` 消息格式不变（仅频率降低）
- Phase 2 每两标记 RAF 让出（restorer.ts:227-228）保留，不改并发模型

## As-built（实施记录，随 v0.10.0 发布）

### 成本模型：每标记 → 每 pass

**pass** = 一次完整的恢复尝试（页面加载、SPA 路由切换、防抖窗口内的增量 DOM 变更各触发一个 pass）。设计原则：**昂贵的全局操作按 pass 摊销，而非跟随单个标记**。

```
修复前（每标记 × 全局操作，O(标记数 × 页面)，380 标记实测）：
  标记1: 重建全页索引 → 搜索 → 整库写库 → 广播
  标记2: 重建全页索引 → 搜索 → 整库写库 → 广播
  ……（索引重建 380 次、整库写 760 次、广播 760 次）

修复后（每 pass × 一次，O(页面 + 标记数)）：
  [pass 开始] 懒构建文本索引 ×1
  标记1..380: 复用同一份索引搜索（更新只攒内存，零写盘、零广播）
  [pass 结束] 批量写 ×1 → 广播 ×1
```

### 四层机制与消除的放大

| 层 | 机制 | 消除的放大 |
| :--- | :--- | :--- |
| **P0-A 批量写合并** | pass 内更新攒内存 Map，pass 末 `update-marks-batch` 单次提交；`applyMarkBatch` 不可变应用（惰性按 url 拷贝），`try/finally` 保证中途异常落盘；序列化未变且无失败标记跳过 | 整库写 760 → ≤2 次 |
| **P0-B 广播去抖** | `refresh-sidepanel-data` 300ms debounce（sidepanel 拉取式全量刷新，无写后立即读依赖） | 逐标记广播 |
| **P1-C PageTextIndex** | pass 级文本索引懒构建，snippet/domIndex 走索引 O(局部) 查询 | 每标记全页字符串物化 |
| **P1-D 缓存失效收敛** | 成功恢复不全局失效缓存；脏候选（involvedNodes 含 detached）就地抑制，`dirtySuppressed > 0` 才失效重建一次（每 pass 上界 1 次，计数测试锚定） | O(M×P) 索引重建 |

### 正确性护栏（fail-closed 优先于快）

1. **差异源门控**（`hasDivergentContent`）：页面含 script/style/注释/shadow 文本时索引口径与 legacy 口径系统性偏差 → 整体回退 legacy，坐标不混用。检测 = 长度不变式 + 显式标签/shadow 遍历（相抵时 shadow 检查必触发，联合穷尽）。
2. **持久化前内容校验**：索引为构建时刻快照，pass 内第三方 DOM 变更可使偏移漂移——domIndex 与 snippet 均先验证 `fullText.substring(offset, offset+len) === 实际文本`，失配回退 legacy。
3. **脏候选自愈 + 应用后比对**：搜索缓存节点被高亮拆分后候选就地抑制；`actualText !== displayTextSnippet` 即位置漂移，markFailed 冷却（两种在用策略的 snippet 均为 fullText 原始子串，严格相等无归一化误杀——契约已写入 `Candidate.displayTextSnippet` JSDoc）。
4. **失败链退避保留**：全部失败路径统一进冷却（3s 起指数退避 30s 封顶），防止病态页循环重试（#92 语义）。

### 六轮 CR 演进的关键修正（初版设计 → as-built 差异）

- 循环依赖：`rangeStartOffsetInIndex` 抽为无依赖叶子模块 `textOffset.ts`（B1）
- 批量写改不可变更新（原 Object.assign 原地修改会在 changed=false 时污染共享引用）（B2）
- 搜索缓存失效从「成功即全局失效」→「脏候选就地抑制 + 全脏才重建」，防误裁决需 `dirtySuppressed > 0` 即重建（R3-I1）
- snippet/domIndex 快路径均补内容校验，防 pass 内第三方文本增长导致快照偏移静默漂移（R4-B3）
- offsetOf 过滤文本长度按字符和计（节点数当字符数为 R5 抓出的真实 bug）
- **v0.10.0 真机热修（发布后回归）**：P1-D 移除「成功即失效」后，同段落第 2+ 个标记的候选 LCA 落到前序标记的高亮 span 上、matchIndex 仍基于旧枚举偏移——容器与偏移错位使 applyPreciseHighlight 越界返回 null（'Apply highlight failed'）→ 冷却 →「恢复容易失败」。isConnected 脏检测抓不到此类（旧节点仍连接）。修复：createCandidate 增加 **LCA live 文本校验**（`lcaTextNodes` 零额外遍历），`substring(matchIndex, +matchLength) ≠ fullText 切片` 即判脏 → 走既有重建自愈；回归测试 repro-v100-failures.spec.ts（8 标记密集同段落 + 中英混排 + 嵌套内联，全恢复）

### 验证与边界

- 302 用例全绿（新增 6 spec ≈44 用例）；六轮 AI CR 全处置（修复 15 / 论证不成立 4 / 确认安全 2 / follow-up 4）
- 实测：恢复期间存储零写放大（+150KB → 0）、单标记搜索+应用 1–3ms、主线程空闲 99%；wall time 复测受 harness 1Hz 帧节流截断，真机验证由 PR Test Plan 承接
- 边界：索引口径加速仅对无差异源页面生效（统一基准索引为后续优化）；pass 级索引 +7MB 堆；follow-up 四项（批量写跳过打点/backfill 显式 mock/ui.ts 弹窗校验/CHANGELOG 诊断措辞）+ **架构债一项**：整库各 context 常驻 → background 单一所有者 + 消息订阅（见 As-built 架构债声明）

### 批量缓冲的内存上界（「攒在内存」的边界分析）

「pass 内攒更新」不会导致内存爆炸，理由四条：

1. **攒的是更新元数据，非页面内容**——每条 `PendingMarkUpdate` 为序列化串（~400B）+ 标记文本片段 + html 快照，380 标记实测约数百 KB，与页面本身（MB 级）差两个数量级。
2. **上界与数据规模线性、不与页面相乘**——缓冲按 `mark.id` Map 去重，上界 = 该页全部标记的更新数据；pass 串行（`isRestoring` 守卫）缓冲不叠加；flush 后 Map 出界即回收。
3. **对照旧管线：分配量没变，变的是持有时长**——旧代码每标记同样分配这些字符串（serializeRange/cloneContents），只是随写随弃；批量化的真实代价是持有时长 = pass 时长，换来消灭 760 次整库写（那才是 GB 级内存压力来源）。
4. **绝对量级自证**——数百 KB 的缓冲（实测堆峰值 29MB vs 基线 21.9MB，增量主要来自 pass 级索引 +7MB）不依赖任何外部参照即有界，缓冲区本身在噪声内。

> ⚠️ **架构债声明（范围经核实修正，2026-12-08）**：整库常驻内存的实际范围**仅限 3 个单实例扩展页**（popup/sidepanel/options）——content script 对 storage 的导入全部为 `import type`（编译期擦除，构建产物 `dist/contentScripts/index.global.js` 中 `marks-by-url-storage` 出现 0 次，恢复走 `get-marks-for-url` 按 URL 供给），**每标签页乘数并不存在**。background 持有整库是所有者/写者的正当职责。
> 债务的实质：① 3 个扩展页各驻留一份整库（heavy user ~0.5-1MB × 3）+ 每次写各触发一次整库 JSON.parse（P0-A 后已从 760 次/pass 降到 ≤2 次/pass）；② sidepanel 把共享 storage ref 当 view-model 用（useSidepanelData 灌值 + watch 重建树 + 动作快照读取）——双源状态是 2026-05-27 storage race condition 事故的根源类。
> **核算结论（2026-12-08）**：重构成本为 sidepanel 数据流解耦（~8-10 文件，含 UI 最复杂区与测试基建重写，1-2 session 量级）；收益在性能维度已被 P0-A 大幅前置兑现（写放大已斩断、parse 频次已从崩溃级降到噪声级），剩余为架构清晰度与消灭双源状态。**决策：独立排期、不搭车**，触发时机为下次 sidepanel 数据流相关开发时顺带手术。
