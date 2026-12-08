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
