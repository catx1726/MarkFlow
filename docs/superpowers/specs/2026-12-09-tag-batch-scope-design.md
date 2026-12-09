# Spec: 标签管理批量操作修复 — 作用域模型 + 三态复选框 + 单次批量写

**日期**: 2026-12-09
**状态**: Draft（待 Driver 审查）
**来源需求**: Driver 反馈「管理标签很难用」——① 批量操作时侧边栏卡死；② 分组级批量操作因作用范围错乱而"失效"，只能逐个标记调整
**生命周期**: 标准生命周期（纯行为修复，无数据模型变更）

---

## 1. 背景与问题

侧边栏「管理标签」入口有三处：网页级（网页 header 菜单）、分组级（大标题菜单）、单标记级（标记菜单）。当前实现存在两个缺陷：

### 缺陷 ①：批量操作卡死

`src/sidepanel/composables/useTagActions.ts:96-108` 的 `togglePageTag` 对作用范围内**每个标记单独发一条** `update-mark-details` 消息（`Promise.all` N 条）。后端每条消息各自 `enqueueWrite` 整库写（`src/background/main.ts:235`），侧边栏 deep watch（`useSidepanelData.ts:48`）每次写都触发整棵树重建。N 个标记 = N 次整库 storage 写 + N 次树重建，页内标记多时侧边栏卡死。

讽刺的是：单次写合并通道 `update-marks-batch` 已存在（`src/background/main.ts:260`，P0-A 架构，单次 `enqueueWrite` + `applyMarkBatch` 纯函数），但标签批量操作没有接入。

### 缺陷 ②：分组级批量"失效"

- `src/sidepanel/Sidepanel.vue:295`：分组级入口 `(u, _t) => openTagPicker(u)` **丢弃了分组参数**，实际打开网页级选择器——勾选作用于整页所有标记，而非该大标题下的标记。
- `useTagActions.ts:112-121` 的 `isPageTagChecked` 用 `marks.some(...)` 判断勾选态：混合状态（部分标记有标签 B）下显示"已勾选"，此时点击反而**全部移除**——与用户"加上"的意图相反，即"自动失效"。

### 数据模型决策（Driver 已确认）

保留现状：**一标记多标签**（`Mark.tags: string[]`，多对多）。不改为严格一对多。

## 2. 目标 / 非目标

**目标**

1. 分组级「管理标签」只作用于该大标题下的标记
2. 勾选态采用三态语义：全部有 → 勾选；部分有 → 半选（indeterminate 横杠）；没有 → 空白
3. 批量提交合并为**一次** `update-marks-batch` 消息（一次整库写、一次树重建）
4. 弹窗标题显示当前作用域（分组标题 / 网页标题 / 单标记），让用户明确操作对象

**非目标（YAGNI）**

- 不新增侧边栏多选批量模式（方案 B 已否决）
- 不改数据模型（不引入 tag→markIds 反向索引；树仍由 `buildTagTree` 每次派生）
- 不动其他批量操作（`delete-tag` / `remove-marks` / `remove-marks-by-url` 均已是单次写，已核实）
- 不改单标记级选择器行为（天然二态）

## 3. 行为规则

### 3.1 作用域模型

「管理标签」弹窗的作用目标统一抽象为作用域：

```ts
interface TagPickerScope {
  url: string        // 三种入口都在单一 url 内
  markIds: string[]  // 作用目标标记 id 列表（构造时已过滤 deletedAt）
  label: string      // 弹窗标题的作用域描述
}
```

| 入口 | markIds 构造 | label |
|---|---|---|
| 网页级 | 该 url 全部未删除标记 | `t('sidepanel.tagPickerScopePage', { title: pageTitle })` |
| 分组级 | 该 group 的全部标记 id | `t('sidepanel.tagPickerScopeGroup', { title: groupTitle })` |
| 单标记级 | `[markId]` | `t('sidepanel.tagPickerTitle')`（沿用现有键） |

### 3.2 三态语义（纯函数）

```ts
type TagState = 'all' | 'some' | 'none'

function getTagState(tagId: string, marks: Mark[]): TagState
// every 有 → 'all'；some 有 → 'some'；none 有 → 'none'
// 单标记作用域天然只能产出 'all' | 'none'

function buildToggleUpdates(tagId: string, marks: Mark[]): MarkBatchUpdate[]
// 依据当前状态取反：
// 'all'  → 作用域内全部标记移除该 tagId
// 'some' → 仅给缺少该 tagId 的标记加上（已有的不动 → 不产生 no-op 条目）
// 'none' → 全部标记加上该 tagId
```

点击映射（复选框 change 事件统一走 `toggleScopeTag(tagId)`）：

| 当前态 | 点击后 |
|---|---|
| `all` | 全部移除 → `none` |
| `some` | 缺的补上 → `all` |
| `none` | 全部加上 → `all` |

**并发语义（有意设计，测试锁定）**：表中"当前态"指**提交时从实时 store 重算的状态**，而非弹窗渲染时的快照。理由：弹窗复选框本身随 store 响应式重渲染，用户点击时所见即实时态（两者仅在同 tick 竞态下可能分叉，窗口为毫秒级）；快照语义反而会造成"显示与点击行为不一致"（显示已更新、提交却按旧快照）。因此渲染→点击间若发生并发修改（如同步拉取、另一入口修改），以最新状态为准——包括半选态因并发补齐而变为全选时，点击执行"全部移除"。该取舍由 `useTagActions.spec.ts` 的实时 store 用例锁定。

**"inbox 语义不变"说明**：给无标签标记加上任一标签后，它按现有 `buildTagTree` 规则从 inbox 消失（`tags.length > 0 ? tags : ['inbox']`）；全部移除后回到 inbox。这是现有行为，本 spec 不改变。

### 3.3 提交通道

- `toggleScopeTag` 发送**一条** `sendMessage('update-marks-batch', { updates }, 'background')`
- 后端现有语义：作用域内标记已被并发删除 → `applyMarkBatch` 静默跳过（删除胜过标签修改），调用方无需补偿
- 侧边栏树重建：deep watch 现有 50ms 防抖保留，单次写 → 单次重建

## 4. 实现改动点

| # | 位置 | 当前 | 目标 |
|---|---|---|---|
| 1 | `src/logic/tagPicker.ts`（新建） | — | `getTagState` / `buildToggleUpdates` 纯函数 + `TagPickerScope` 类型 |
| 2 | `src/sidepanel/composables/useTagActions.ts` | `tagPickerUrl`/`tagPickerMarkId` 两散参 + `togglePageTag` N 条消息 + `isPageTagChecked` 二态 some | `tagPickerScope: Ref<TagPickerScope \| null>` + `toggleScopeTag` 单条 batch 消息 + `getScopeTagState` 三态 |
| 3 | `src/sidepanel/components/PageSection.vue:38/254` | `open-group-tag-picker` 只带 `(url, groupTitle)` | 改为携带 `(url, group)`（group 含 marks/title） |
| 4 | `src/sidepanel/components/TagFolder.vue:40/316` | 透传 `(url, groupTitle)` | 同步透传 group |
| 5 | `src/sidepanel/Sidepanel.vue:290/295` + 选择器弹窗 | `(u, _t) => openTagPicker(u)` 丢分组参数；标题固定 `tagPickerTitle` | 三个入口各自构造 `TagPickerScope`；标题渲染 `scope.label` |
| 6 | `src/logic/i18n/locales/en.ts` / `zh-CN.ts` | 仅 `tagPickerTitle` | 新增 `tagPickerScopePage: 'Tags — {title}'` / `'标签 — {title}'`；`tagPickerScopeGroup` 同式（两 key 当前同值系有意分离：网页级/分组级语义独立，分化触发条件 = 分组标题需要"分组："类前缀以区分作用域时） |

**保持不变**：`MarkItem.vue` 单标记入口签名 `(url, markId)` 不变（Sidepanel 内部转构造 scope）；`update-marks-batch` 后端处理器不变；`buildTagTree` 不变。

## 5. 错误处理与边界

| 场景 | 行为 |
|---|---|
| 作用域构造时 url 下无未删除标记（空页/空分组） | 网页/分组菜单照常可点，弹窗内勾选全部为空白态；`toggleScopeTag` 对空 markIds 产生空 updates，直接跳过发送 |
| 弹窗打开期间标记被并发删除 | `applyMarkBatch` 静默跳过缺失条目（现有语义） |
| 弹窗打开期间标记 tags 被并发修改（同步拉取/另一入口） | 勾选态随 store 实时重渲染；点击按**提交时实时态**取反（见 §3.2 并发语义，非渲染时快照） |
| `update-marks-batch` 返回 `success: false` | 现状 `togglePageTag` 也未做失败 UI（静默），本 spec 维持一致；错误已由后端 `collectError` 记录 |
| 半选态样式 | 复选框 `:indeterminate` 绑定（Vue 3 mustUseProp），浏览器原生横杠渲染，不引入自定义 CSS |

## 6. 测试策略（TDD）

| 层 | 文件 | 覆盖 |
|---|---|---|
| 纯函数 | `src/tests/tagPicker.spec.ts`（新建） | `getTagState`：all/some/none/空数组边界；`buildToggleUpdates`：all→全移除、some→只补缺（无 no-op 条目）、none→全加上、载荷契约 `{ url, id, updates: { tags } }` |
| Composable | 扩展现有 composable 测试（`useTagActions` 相关） | `toggleScopeTag` 只发**一条** `update-marks-batch` 且载荷正确；scope 构造过滤 `deletedAt` |
| 回归 | 现有 `tagTree.spec.ts` / `tags.spec.ts` | 不修改即应全绿（数据模型与树构建未动） |

## 7. 验收标准

1. 大标题下 5 个标记（2 个有标签 B）→ 分组「管理标签」中标签 B 显示半选；点击 → 5 个标记全部有 B（**只**影响该分组，同页其他分组不变）
2. 再点击 → 5 个标记全部移除 B
3. 50 标记页面批量打标签：仅 1 条 `update-marks-batch` 消息、1 次整库写，侧边栏无卡死
4. 网页级入口行为 = 分组级语义放大到整页（三态 + 单次写）
5. 单标记级入口行为与现状一致（二态、单标记更新走 batch 通道亦为单条消息）
