# MarkFlow 技术实现

MarkFlow 当前采用 **Rangy 路径还原** 为主、**内容搜索共识** 为辅的恢复策略：高亮创建时记录 DOM 序列化路径与上下文指纹，恢复时优先按路径还原；路径失效后回退到局部/全局内容搜索，结合上下文相似度校验确定候选；若仍无法恢复，则在侧边栏保留失败上下文供用户手动确认。恢复管线以 **pass 级批量** 为核心（详见下文[恢复管线性能架构](#恢复管线性能架构pass-级批量)）：昂贵的全局操作（索引构建、存储写、刷新广播）按 pass 摊销，而非跟随单个标记。同时，通过 GitHub Gist 提供可选的多端同步能力，并采用 Local-first 设计确保离线可用。

## 核心流程

1. **路径记录**: 高亮创建时，使用 Rangy 记录序列化路径，并提取标题、章节、上下文片段等指纹信息。
2. **路径还原**: 页面再次打开时，优先按保存的序列化路径还原高亮，并校验内容/上下文相似度。
3. **搜索回退**: 路径失效时，在局部容器或全文档范围内搜索候选文本，结合上下文相似度判断唯一性。
4. **失败兜底**: 当自动恢复失败时，记录 `restoreFailedAt` 并在侧边栏展示原文上下文，由用户决定是否重新标记。

## 当前恢复层级

| 层级 | 名称 | 逻辑 | 自动恢复门槛 | 目的 |
| :--- | :--- | :--- | :--- | :--- |
| **Level 1** | **路径还原** | Rangy 序列化路径还原 + 上下文指纹校验 | 内容相似度 >= 95% 且上下文相似度 >= 80% | 极速无感恢复，性能最优 |
| **Level 2** | **内容对齐** | 局部/正则精确搜索 | 唯一项且共识得分 >= 85 | 元素位置漂移，但内容未变 |
| **Level 2.5** | **全局回退** | 全文档回退搜索 | 唯一项且共识得分 >= 85 | 解决虚拟列表导致的容器复用 |

**关于 Level 3/4**: 早期设计曾包含共识重构（Level 3）与歧义消除 UI（Level 4），用于处理内容增删后的模糊恢复。但在当前版本中，为降低复杂度和误恢复风险，这两级被有意跳过。当自动恢复失败时，系统会在标记上记录 `restoreFailedAt` 并在侧边栏展示上下文，由用户决定是否手动重新标记。详见 `SPEC-2026-06-26-001`。

> 当共识得分 >= 90 时，自动更新数据库中的序列化路径，防止临时文档漂移导致永久错位。

## 恢复管线性能架构（pass 级批量）

**pass** = 一次完整的恢复尝试（页面首次加载、SPA 路由切换、或防抖窗口内的增量 DOM 变更各触发一个 pass）。管线的设计原则：**昂贵的全局操作按 pass 摊销，而非跟随单个标记**——以 380 标记为例，修复前索引重建 380 次、整库写 760 次；修复后均为每 pass 1 次。

### 四层机制

| 层 | 机制 | 消除的放大 |
| :--- | :--- | :--- |
| **P0-A 批量写合并** | pass 内所有标记更新只攒在内存，pass 末单次 `update-marks-batch` 提交，background 经纯函数 `applyMarkBatch` 不可变应用后单次整库写 | 整库 storage 写 760 → ≤2 次 |
| **P0-B 广播去抖** | `refresh-sidepanel-data` 300ms debounce（sidepanel 为拉取式全量刷新，无写后立即读依赖） | 逐标记广播风暴 |
| **P1-C PageTextIndex** | pass 级全页文本索引（懒构建），上下文 snippet / domIndex 走索引 O(局部) 查询 | 每标记一次的全页文本物化 |
| **P1-D 缓存失效收敛** | 成功恢复不全局失效搜索缓存；脏候选（节点已脱离）就地抑制，真全脏才失效重建一次 | O(标记数 × 页面) 的索引重建 |

### 正确性护栏（fail-closed 优先于快）

性能收敛不能引入静默错误，三个收敛点各配护栏：

1. **差异源门控**（`hasDivergentContent`）：页面含 script/style/注释/shadow 文本时，索引口径与 legacy `textContent` 口径存在系统性偏差 → 整体回退 legacy 路径，两种坐标系统绝不混用。检测由「长度不变式 + 显式标签/shadow 遍历」联合保证完备（长度巧合相抵时 shadow 检查必触发）。
2. **持久化前内容校验**：索引是构建时刻的快照，pass 内第三方 DOM 变更可能使偏移漂移——domIndex 与上下文 snippet 在使用前都验证 `fullText.substring(offset, offset + len) === 实际文本`，失配回退 legacy 精确计算，绝不落错误位置。
3. **脏候选自愈**：搜索缓存中的节点被高亮应用拆分/移除后，涉及其上的候选就地抑制；真全脏（文本存在但候选全部失效）才失效缓存重建一次（每 pass 上界 1 次，有计数测试锚定），配合应用后 `actualText` 比对 fail-closed——位置漂移宁可降级冷却，不落错误高亮。

### 已知边界

- 索引口径加速仅对无差异源页面生效（真实页面普遍含 script/style，门控关闭后走 legacy 路径）；统一基准索引（索引镜像 legacy 口径）为后续优化方向。
- pass 级索引带来约 +7MB 堆占用（设计取舍，随 pass 结束回收）。
- 380 标记场景实测：恢复期间存储零写放大（写次数 760 → ≤2 由单测断言）、单标记搜索+应用 1–3ms。

设计全 record 见 [Mass Restore Perf Spec](./superpowers/specs/2026-12-07-mass-restore-perf-design.md)（含 MRI 与六轮 CR 处置记录）。

## 数据模型

从单一按网页平铺，演进为 **"标签/课题 → 网页 → 标记分组"** 的三级树状结构：

```
收集箱 / 前端优化 / 算法题解 / 设计模式 ...
  └── https://example.com/article
        └── 第一章：概述
              ├── > 关键概念 A
              └── > 关键概念 B
```

- `Mark.tags`: 支持多标签关联的字符串数组
- `Tag`: 包含颜色、创建时间的独立元数据对象
- `syncConfig` / `syncStatus`: 同步配置与状态（token、gistId、enabled、lastSyncStatus 等）
- `useWebExtensionStorage`: 全链路响应式同步，确保 Sidepanel、Background、Content Script 三方数据一致

## 同步机制（GitHub Gist）

同步是可选功能，默认完全本地。开启后：

- 数据以私有 Gist 中的 `markflow_sync.json` 文件为载体。
- 通过 `getGistById` 读取完整文件内容（GitHub `/gists` 列表接口不返回 content）。
- `performPullInternal` 负责拉取与合并，`performPush` 负责推送，二者通过 `enqueueSync` 串行化。
- 首次连接采用 **pull-then-enable** 顺序：先拉取并合并远程数据，再设置 `enabled = true`，防止本地空数据覆盖云端。
- 错误恢复：推送前若 `lastSyncStatus === 'error'`，先执行一次拉取合并，并引入 60 秒冷却期避免循环。
- MV3 兼容：`triggerPull` 使用 `webext-bridge` + `browser.runtime.sendMessage` 双通道 fallback，并显式传递 token/gistId 以避免跨 context storage 同步延迟。

详见 [同步机制深度解析](./architecture/sync-mechanism.md)。

## 极端环境适配

- **3s 恢复冷却**: 当全局搜索失败时，该标记进入 3 秒静默期，防止虚拟列表滚动时的循环重试。
- **正则模糊匹配**: 搜索算法自动忽略 `\n`、多空格及零宽不可见字符，穿透碎片化的文本节点。
- **迭代式 DOM 遍历**: 放弃递归改用"栈"遍历，轻松处理超大 DOM 结构。
- **Payload 大小监控**: 同步前检查数据包大小，超过 8MB 时记录警告，接近 GitHub 10MB 上限时提示用户清理。

## 工程标准

- [代码质量标准 (Clean Code)](./standards/code-standards/README.md)
- [测试驱动开发 (TDD)](./standards/test-driven-development.md)
- [API 设计规范](./standards/api-design-standards.md)
- [安全与日志标准](./standards/security-standards.md)
- [环境与配置标准](./standards/environment-standards.md)
