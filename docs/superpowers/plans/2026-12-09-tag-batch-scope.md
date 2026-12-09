# 标签管理批量操作修复（作用域模型 + 三态复选框 + 单次批量写）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 分组级「管理标签」只作用于该分组下的标记（三态复选框），批量提交合并为一次 `update-marks-batch`（修复侧边栏卡死）。

**Architecture:** 标签选择器的操作目标抽象为 `TagPickerScope { url, markIds, label }`；三态判定与批量更新构造抽为 `src/logic/tagPicker.ts` 纯函数；`useTagActions` 用作用域替换 `tagPickerUrl`/`tagPickerMarkId` 散参；组件事件链把分组对象透传到 Sidepanel 构造作用域。

**Tech Stack:** Vue 3 `<script setup>` + composables、webext-bridge（`update-marks-batch` 协议已定义于 `shim.d.ts:16`）、vitest（jsdom + `src/tests/setup.ts` 全局 mock polyfill）。

**Spec:** `docs/superpowers/specs/2026-12-09-tag-batch-scope-design.md`

---

## File Structure

| 文件 | 动作 | 职责 |
|---|---|---|
| `src/logic/tagPicker.ts` | 新建 | 纯函数：`getTagState`（三态判定）、`buildToggleUpdates`（批量更新构造）、`TagPickerScope` 类型、三个作用域构造器 |
| `src/tests/tagPicker.spec.ts` | 新建 | 纯函数单测 |
| `src/sidepanel/composables/useTagActions.ts` | 重写 | 作用域状态持有 + 单条 batch 消息发送 |
| `src/sidepanel/composables/__tests__/useTagActions.spec.ts` | 新建 | composable 行为单测 |
| `src/logic/i18n/locales/zh-CN.ts` / `en.ts` | 修改 | 新增 `tagPickerScopePage` / `tagPickerScopeGroup` 两个 key（两文件同构，i18n.spec.ts 强制） |
| `src/sidepanel/components/PageSection.vue` | 修改 | `open-group-tag-picker` 事件携带完整 group 对象 |
| `src/sidepanel/components/TagFolder.vue` | 修改 | 透传 group 对象 |
| `src/sidepanel/Sidepanel.vue` | 修改 | 三个入口构造作用域；弹窗标题显示 scope.label；复选框三态绑定 |

测试命令约定：单文件 `npx vitest run <path>`；全量 `npx vitest run`；类型 `npm run typecheck`；lint `npm run lint`。

---

### Task 1: i18n keys + 纯函数模块 `tagPicker.ts`（TDD）

**Files:**
- Modify: `src/logic/i18n/locales/zh-CN.ts:47`
- Modify: `src/logic/i18n/locales/en.ts:47`
- Create: `src/logic/tagPicker.ts`
- Test: `src/tests/tagPicker.spec.ts`

- [ ] **Step 1: 新增 i18n keys（zh-CN 源语言先行）**

`src/logic/i18n/locales/zh-CN.ts` 的 `sidepanel` 段，在 `tagPickerTitle` 之后插入：

```ts
    tagPickerTitle: '标签',
    tagPickerScopePage: '标签 — {title}',
    tagPickerScopeGroup: '标签 — {title}',
```

- [ ] **Step 2: 同步 en.ts（类型强制同构）**

`src/logic/i18n/locales/en.ts` 的 `sidepanel` 段，同样在 `tagPickerTitle` 之后插入：

```ts
    tagPickerTitle: 'Tags',
    tagPickerScopePage: 'Tags — {title}',
    tagPickerScopeGroup: 'Tags — {title}',
```

- [ ] **Step 3: 运行 i18n 同构校验**

Run: `npx vitest run src/tests/i18n.spec.ts`
Expected: PASS（en/zh 结构同步）

- [ ] **Step 4: 写失败测试 `src/tests/tagPicker.spec.ts`（整个文件）**

```ts
import { describe, expect, it } from 'vitest'
import { buildGroupScope, buildMarkScope, buildPageScope, buildToggleUpdates, getTagState } from '../logic/tagPicker'
import type { Mark } from '../logic/storage'
import type { MarkGroup } from '../logic/tagTree'

function mark(id: string, tags: string[] = [], extra: Partial<Mark> = {}): Mark {
  return {
    id,
    url: 'https://a.com',
    text: `t-${id}`,
    note: '',
    color: '#000',
    rangySerialized: 's',
    createdAt: 1,
    tags,
    ...extra,
  }
}

describe('getTagState', () => {
  it('全部标记都有该标签 → all', () => {
    const marks = [mark('m1', ['t1']), mark('m2', ['t1', 't2'])]
    expect(getTagState('t1', marks)).toBe('all')
  })

  it('部分标记有 → some', () => {
    const marks = [mark('m1', ['t1']), mark('m2', [])]
    expect(getTagState('t1', marks)).toBe('some')
  })

  it('全部都没有 → none', () => {
    const marks = [mark('m1', []), mark('m2', ['t2'])]
    expect(getTagState('t1', marks)).toBe('none')
  })

  it('空作用域 → none', () => {
    expect(getTagState('t1', [])).toBe('none')
  })

  it('tags 为 undefined 的标记视为无标签', () => {
    const marks = [mark('m1'), mark('m2')]
    delete (marks[0] as any).tags
    expect(getTagState('t1', marks)).toBe('none')
  })
})

describe('buildToggleUpdates', () => {
  it('none → 全部加上', () => {
    const marks = [mark('m1', []), mark('m2', [])]
    expect(buildToggleUpdates('t1', marks)).toEqual([
      { id: 'm1', url: 'https://a.com', updates: { tags: ['t1'] } },
      { id: 'm2', url: 'https://a.com', updates: { tags: ['t1'] } },
    ])
  })

  it('some → 只给缺少的标记加上，已有标记不产生条目（无 no-op）', () => {
    const marks = [mark('m1', ['t1']), mark('m2', [])]
    expect(buildToggleUpdates('t1', marks)).toEqual([
      { id: 'm2', url: 'https://a.com', updates: { tags: ['t1'] } },
    ])
  })

  it('some 补齐时保留标记已有标签（追加而非替换）', () => {
    const marks = [mark('m2', ['t2'])]
    expect(buildToggleUpdates('t1', marks)).toEqual([
      { id: 'm2', url: 'https://a.com', updates: { tags: ['t2', 't1'] } },
    ])
  })

  it('all → 全部移除', () => {
    const marks = [mark('m1', ['t1', 't9']), mark('m2', ['t1'])]
    expect(buildToggleUpdates('t1', marks)).toEqual([
      { id: 'm1', url: 'https://a.com', updates: { tags: ['t9'] } },
      { id: 'm2', url: 'https://a.com', updates: { tags: [] } },
    ])
  })

  it('空作用域 → 空更新列表', () => {
    expect(buildToggleUpdates('t1', [])).toEqual([])
  })
})

describe('作用域构造器', () => {
  it('buildGroupScope：分组标记 id + 含分组标题的 label', () => {
    const group: MarkGroup = {
      title: 'G1',
      level: 2,
      selector: 'h2',
      marks: [mark('m1'), mark('m2')],
      count: 2,
      order: 0,
    }
    const scope = buildGroupScope('https://a.com', group)
    expect(scope.url).toBe('https://a.com')
    expect(scope.markIds).toEqual(['m1', 'm2'])
    expect(scope.label).toContain('G1')
  })

  it('buildPageScope：过滤已删除标记，label 含页面标题（无 title 时回退主机名）', () => {
    const marks = [mark('m1', [], { title: 'Page A' }), mark('m2', [], { deletedAt: 9 })]
    const scope = buildPageScope('https://a.com', marks)
    expect(scope.markIds).toEqual(['m1'])
    expect(scope.label).toContain('Page A')
  })

  it('buildPageScope：marks 缺省（url 无存储条目）→ 空作用域，label 回退主机名', () => {
    const scope = buildPageScope('https://empty.com', undefined)
    expect(scope.markIds).toEqual([])
    expect(scope.label).toContain('empty.com')
  })

  it('buildMarkScope：单标记作用域，label 非空', () => {
    const scope = buildMarkScope('https://a.com', 'm1')
    expect(scope.markIds).toEqual(['m1'])
    expect(scope.label.length).toBeGreaterThan(0)
  })
})
```

- [ ] **Step 5: 运行测试确认失败**

Run: `npx vitest run src/tests/tagPicker.spec.ts`
Expected: FAIL — `Cannot find module '../logic/tagPicker'`

- [ ] **Step 6: 实现 `src/logic/tagPicker.ts`（整个文件）**

```ts
import type { Mark } from './storage'
import type { MarkBatchUpdate } from './markBatch'
import type { MarkGroup } from './tagTree'
import { t } from '~/logic/i18n'

export type TagState = 'all' | 'some' | 'none'

/**
 * 「管理标签」弹窗的作用目标。三种入口（网页级/分组级/单标记级）
 * 只是构造不同作用域，勾选/取消与提交通道完全统一。
 */
export interface TagPickerScope {
  url: string
  markIds: string[]
  label: string
}

/**
 * 三态判定：全部有 → 'all'；部分有 → 'some'；都没有（含空作用域）→ 'none'。
 * 单标记作用域天然只能产出 'all' | 'none'。
 */
export function getTagState(tagId: string, marks: Mark[]): TagState {
  if (marks.length === 0)
    return 'none'
  const has = marks.map(m => (m.tags ?? []).includes(tagId))
  if (has.every(Boolean))
    return 'all'
  if (has.some(Boolean))
    return 'some'
  return 'none'
}

/**
 * 依据当前状态取反，构造一次 update-marks-batch 的全部条目：
 * 'all' → 作用域内全部移除该 tagId；
 * 'some'/'none' → 给缺少该 tagId 的标记追加（已有的不动 → 不产生 no-op 条目）。
 */
export function buildToggleUpdates(tagId: string, marks: Mark[]): MarkBatchUpdate[] {
  const state = getTagState(tagId, marks)
  return marks
    .filter((m) => {
      const has = (m.tags ?? []).includes(tagId)
      return state === 'all' ? has : !has
    })
    .map(m => ({
      id: m.id,
      url: m.url,
      updates: {
        tags: state === 'all'
          ? (m.tags ?? []).filter(id => id !== tagId)
          : [...(m.tags ?? []), tagId],
      },
    }))
}

function scopePageLabel(url: string, marks: Mark[]): string {
  const title = marks.find(m => m.title)?.title
  let host = url
  try {
    host = new URL(url).hostname
  }
  catch {}
  return t('sidepanel.tagPickerScopePage', { title: title || host })
}

/** 网页级作用域：该 url 全部未删除标记 */
export function buildPageScope(url: string, marks: Mark[] | undefined): TagPickerScope {
  const live = (marks ?? []).filter(m => !m.deletedAt)
  return { url, markIds: live.map(m => m.id), label: scopePageLabel(url, live) }
}

/** 分组级作用域：仅该大标题下的标记（group.marks 来自 buildTagTree，已过滤删除项） */
export function buildGroupScope(url: string, group: MarkGroup): TagPickerScope {
  return {
    url,
    markIds: group.marks.map(m => m.id),
    label: t('sidepanel.tagPickerScopeGroup', { title: group.title }),
  }
}

/** 单标记级作用域 */
export function buildMarkScope(url: string, markId: string): TagPickerScope {
  return { url, markIds: [markId], label: t('sidepanel.tagPickerTitle') }
}
```

- [ ] **Step 7: 运行测试确认通过**

Run: `npx vitest run src/tests/tagPicker.spec.ts`
Expected: PASS（13 个用例全绿）

- [ ] **Step 8: Commit**

```bash
git add src/logic/tagPicker.ts src/tests/tagPicker.spec.ts src/logic/i18n/locales/zh-CN.ts src/logic/i18n/locales/en.ts
git commit -m "feat(logic): 标签选择器作用域纯函数——三态判定+批量更新构造+作用域构造器"
```

---

### Task 2: 重构 `useTagActions` 为作用域模型（TDD）

**Files:**
- Modify: `src/sidepanel/composables/useTagActions.ts`（整个文件重写）
- Test: `src/sidepanel/composables/__tests__/useTagActions.spec.ts`

- [ ] **Step 1: 写失败测试（整个文件）**

```ts
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { sendMessage } from 'webext-bridge/options'
import { useTagActions } from '../useTagActions'
import type { Mark } from '~/logic/storage'

// 仓库约定（同 useSidepanelData.spec.ts）：plain object 模拟 ref 形态，
// 规避 vi.mock 工厂引用顶层变量的 TDZ 问题
vi.mock('~/logic/storage', () => ({
  marksByUrl: { value: {} },
  tagsMetadata: { value: {} },
}))

vi.mock('webext-bridge/options', () => ({
  sendMessage: vi.fn(),
}))

const marksByUrl = (await import('~/logic/storage')).marksByUrl as { value: Record<string, Mark[]> }

function mark(id: string, tags: string[] = [], extra: Partial<Mark> = {}): Mark {
  return {
    id,
    url: 'https://a.com',
    text: `t-${id}`,
    note: '',
    color: '#000',
    rangySerialized: 's',
    createdAt: 1,
    tags,
    ...extra,
  }
}

describe('useTagActions 作用域模型', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    marksByUrl.value = {
      'https://a.com': [mark('m1', ['t1']), mark('m2', []), mark('m3', [], { deletedAt: 123 })],
    }
  })

  it('openTagPicker 存储作用域，closeTagPicker 清空', () => {
    const ta = useTagActions()
    ta.openTagPicker({ url: 'https://a.com', markIds: ['m1'], label: 'L' })
    expect(ta.tagPickerScope.value).toEqual({ url: 'https://a.com', markIds: ['m1'], label: 'L' })
    expect(ta.tagPickerVisible.value).toBe(true)
    ta.closeTagPicker()
    expect(ta.tagPickerScope.value).toBeNull()
    expect(ta.tagPickerVisible.value).toBe(false)
  })

  it('getScopeTagState 三态：some/all/none（单标记天然二态）', () => {
    const ta = useTagActions()
    ta.openTagPicker({ url: 'https://a.com', markIds: ['m1', 'm2'], label: 'x' })
    expect(ta.getScopeTagState('t1')).toBe('some')
    expect(ta.getScopeTagState('t9')).toBe('none')
    ta.openTagPicker({ url: 'https://a.com', markIds: ['m1'], label: 'x' })
    expect(ta.getScopeTagState('t1')).toBe('all')
  })

  it('getScopeTagState 读取实时 store（状态变化后勾选态随之变化）', () => {
    const ta = useTagActions()
    ta.openTagPicker({ url: 'https://a.com', markIds: ['m1', 'm2'], label: 'x' })
    marksByUrl.value['https://a.com'][1].tags = ['t1']
    expect(ta.getScopeTagState('t1')).toBe('all')
  })

  it('toggleScopeTag 只发一条 update-marks-batch，some 态只补缺少的标记', async () => {
    const ta = useTagActions()
    ta.openTagPicker({ url: 'https://a.com', markIds: ['m1', 'm2'], label: 'x' })
    await ta.toggleScopeTag('t1')
    expect(sendMessage).toHaveBeenCalledTimes(1)
    expect(sendMessage).toHaveBeenCalledWith(
      'update-marks-batch',
      { updates: [{ id: 'm2', url: 'https://a.com', updates: { tags: ['t1'] } }] },
      'background',
    )
  })

  it('toggleScopeTag all 态发全量移除条目', async () => {
    const ta = useTagActions()
    ta.openTagPicker({ url: 'https://a.com', markIds: ['m1'], label: 'x' })
    await ta.toggleScopeTag('t1')
    expect(sendMessage).toHaveBeenCalledWith(
      'update-marks-batch',
      { updates: [{ id: 'm1', url: 'https://a.com', updates: { tags: [] } }] },
      'background',
    )
  })

  it('toggleScopeTag 依据实时 store 构造更新（而非打开时快照）', async () => {
    const ta = useTagActions()
    ta.openTagPicker({ url: 'https://a.com', markIds: ['m2'], label: 'x' })
    marksByUrl.value['https://a.com'][1].tags = ['t1']
    await ta.toggleScopeTag('t1')
    expect(sendMessage).toHaveBeenCalledWith(
      'update-marks-batch',
      { updates: [{ id: 'm2', url: 'https://a.com', updates: { tags: [] } }] },
      'background',
    )
  })

  it('空作用域不发消息', async () => {
    const ta = useTagActions()
    ta.openTagPicker({ url: 'https://a.com', markIds: [], label: 'x' })
    await ta.toggleScopeTag('t1')
    expect(sendMessage).not.toHaveBeenCalled()
  })

  it('toggleScopeTag 跳过作用域内已删除（tombstone）标记', async () => {
    const ta = useTagActions()
    ta.openTagPicker({ url: 'https://a.com', markIds: ['m3'], label: 'x' })
    await ta.toggleScopeTag('t1')
    expect(sendMessage).not.toHaveBeenCalled()
  })

  it('未打开弹窗时 toggleScopeTag 不发消息', async () => {
    const ta = useTagActions()
    await ta.toggleScopeTag('t1')
    expect(sendMessage).not.toHaveBeenCalled()
  })
})
```

- [ ] **Step 2: 运行测试确认失败**

Run: `npx vitest run src/sidepanel/composables/__tests__/useTagActions.spec.ts`
Expected: FAIL — `tagPickerScope`/`getScopeTagState`/`toggleScopeTag` 不存在（undefined）

- [ ] **Step 3: 重写 `src/sidepanel/composables/useTagActions.ts`（整个文件）**

```ts
import { nextTick, ref } from 'vue'
import { sendMessage } from 'webext-bridge/options'
import { type TagPickerScope, buildToggleUpdates, getTagState } from '~/logic/tagPicker'
import type { Mark } from '~/logic/storage'
import { marksByUrl, tagsMetadata } from '~/logic/storage'

export function useTagActions() {
  const newTagName = ref('')
  const isCreatingTag = ref(false)
  const tagInputRef = ref<HTMLInputElement | null>(null)
  const tagPickerScope = ref<TagPickerScope | null>(null)
  const tagPickerVisible = ref(false)

  const editingTagId = ref<string | null>(null)
  const editingTagName = ref('')
  const renameDialogVisible = ref(false)

  async function createTag() {
    if (!newTagName.value.trim())
      return
    await sendMessage('create-tag', { name: newTagName.value.trim() }, 'background')
    newTagName.value = ''
    isCreatingTag.value = false
  }

  function startCreatingTag() {
    isCreatingTag.value = true
    nextTick(() => tagInputRef.value?.focus())
  }

  function cancelCreatingTag() {
    if (!newTagName.value.trim())
      isCreatingTag.value = false
  }

  function openRenameDialog(tagId: string) {
    editingTagId.value = tagId
    editingTagName.value = tagsMetadata.value[tagId]?.name || ''
    renameDialogVisible.value = true
  }

  async function confirmRename() {
    if (editingTagId.value && editingTagName.value.trim()) {
      await sendMessage('rename-tag', { tagId: editingTagId.value, name: editingTagName.value.trim() }, 'background')
    }
    cancelRename()
  }

  function cancelRename() {
    renameDialogVisible.value = false
    editingTagId.value = null
    editingTagName.value = ''
  }

  async function renameTag(tagId: string, newName: string) {
    if (!tagId || !newName.trim())
      return
    await sendMessage('rename-tag', { tagId, name: newName.trim() }, 'background')
  }

  async function deleteTag(tagId: string) {
    if (!tagId)
      return
    await sendMessage('delete-tag', { tagId }, 'background')
  }

  function openTagPicker(scope: TagPickerScope) {
    tagPickerScope.value = scope
    tagPickerVisible.value = true
  }

  function closeTagPicker() {
    tagPickerVisible.value = false
    tagPickerScope.value = null
  }

  /** 作用域 id → 实时 store 中的未删除标记（打开后被并发删除的标记被剔除） */
  function scopeMarks(): Mark[] {
    const scope = tagPickerScope.value
    if (!scope)
      return []
    const ids = new Set(scope.markIds)
    return (marksByUrl.value[scope.url] ?? []).filter(m => ids.has(m.id) && !m.deletedAt)
  }

  function getScopeTagState(tagId: string): 'all' | 'some' | 'none' {
    return getTagState(tagId, scopeMarks())
  }

  /** 三态取反提交：一条 update-marks-batch = 一次整库写 = 一次树重建 */
  async function toggleScopeTag(tagId: string) {
    const updates = buildToggleUpdates(tagId, scopeMarks())
    if (updates.length === 0)
      return
    await sendMessage('update-marks-batch', { updates }, 'background')
  }

  return {
    newTagName,
    isCreatingTag,
    tagInputRef,
    tagPickerScope,
    tagPickerVisible,
    editingTagId,
    editingTagName,
    renameDialogVisible,
    createTag,
    startCreatingTag,
    cancelCreatingTag,
    renameTag,
    deleteTag,
    toggleScopeTag,
    getScopeTagState,
    openTagPicker,
    closeTagPicker,
    openRenameDialog,
    confirmRename,
    cancelRename,
  }
}
```

变更要点：删除 `tagPickerUrl`/`tagPickerMarkId`/`togglePageTag`/`isPageTagChecked`/`toRaw` 依赖；`openTagPicker` 签名从 `(url, markId?)` 改为 `(scope)`。

- [ ] **Step 4: 运行测试确认通过**

Run: `npx vitest run src/sidepanel/composables/__tests__/useTagActions.spec.ts`
Expected: PASS（9 个用例全绿）

- [ ] **Step 5: Commit**

```bash
git add src/sidepanel/composables/useTagActions.ts src/sidepanel/composables/__tests__/useTagActions.spec.ts
git commit -m "feat(sidepanel): useTagActions 重构为作用域模型——三态判定+单条 update-marks-batch 修复批量卡死"
```

---

### Task 3: 组件事件链透传 + 弹窗三态改造

**Files:**
- Modify: `src/sidepanel/components/PageSection.vue:38-39,254`
- Modify: `src/sidepanel/components/TagFolder.vue:40,316`
- Modify: `src/sidepanel/Sidepanel.vue:50-68,289-306,342,345-367`

说明：本仓库无 SFC 挂载测试惯例，本任务以 typecheck + lint + 全量回归为验证手段；行为验收见 Task 4 后的人工检查清单。

- [ ] **Step 1: PageSection.vue — 分组事件携带完整 group 对象**

emit 类型（原第 38 行）：

```ts
  (e: 'open-group-tag-picker', url: string, groupTitle: string): void
```

改为：

```ts
  (e: 'open-group-tag-picker', url: string, group: MarkGroup): void
```

菜单调用处（原第 254 行）：

```html
@click="emit('open-group-tag-picker', url, group.title)"
```

改为：

```html
@click="emit('open-group-tag-picker', url, group)"
```

（`MarkGroup` 类型已在文件头部 `import type { MarkGroup } from '~/logic/tagTree'` 导入，无需新增。）

- [ ] **Step 2: TagFolder.vue — 同步透传 group 对象**

emit 类型（原第 40 行）：

```ts
  (e: 'open-group-tag-picker', url: string, groupTitle: string): void
```

改为：

```ts
  (e: 'open-group-tag-picker', url: string, group: MarkGroup): void
```

并在文件头部类型导入处补充（原第 8 行 `import type { TagTree } from '~/logic/tagTree'`）：

```ts
import type { MarkGroup, TagTree } from '~/logic/tagTree'
```

透传处（原第 316 行）：

```html
@open-group-tag-picker="(u, title) => emit('open-group-tag-picker', u, title)"
```

改为：

```html
@open-group-tag-picker="(u, group) => emit('open-group-tag-picker', u, group)"
```

- [ ] **Step 3: Sidepanel.vue — 脚本区改造**

3a. 新增导入（在现有 `import type { Mark } from '~/logic/storage'` 附近；不需要 MarkGroup——模板箭头函数的 `group` 形参类型由 TagFolder 的 typed emits 推断，且 tsc 不检查 .vue 文件）：

```ts
import { buildGroupScope, buildMarkScope, buildPageScope } from '~/logic/tagPicker'
```

3b. `useTagActions()` 解构（原第 50-68 行）替换为：

```ts
const {
  newTagName,
  isCreatingTag,
  tagPickerVisible,
  tagPickerScope,
  editingTagId: _editingTagId,
  editingTagName,
  renameDialogVisible,
  createTag,
  startCreatingTag,
  cancelCreatingTag,
  toggleScopeTag,
  getScopeTagState,
  openTagPicker,
  closeTagPicker,
  openRenameDialog,
  confirmRename,
  cancelRename,
  deleteTag,
} = useTagActions()
```

3c. 三个事件绑定（模板第 290、295、306 行）替换：

```html
@open-tag-picker="u => openTagPicker(buildPageScope(u, marksByUrl[u]))"
```

```html
@open-group-tag-picker="(u, group) => openTagPicker(buildGroupScope(u, group))"
```

```html
@open-mark-tag-picker="(u, id) => openTagPicker(buildMarkScope(u, id))"
```

- [ ] **Step 4: Sidepanel.vue — 弹窗模板改造**

4a. 弹窗标题（原第 342 行）：

```html
{{ t('sidepanel.tagPickerTitle') }}
```

改为：

```html
{{ tagPickerScope?.label || t('sidepanel.tagPickerTitle') }}
```

4b. inbox 复选框（原第 346-351 行）改为三态：

```html
<input
  type="checkbox"
  :checked="getScopeTagState('inbox') === 'all'"
  :indeterminate="getScopeTagState('inbox') === 'some'"
  class="h-4 w-4"
  @change="toggleScopeTag('inbox')"
>
```

4c. 标签列表复选框（原第 359-364 行）改为三态：

```html
<input
  type="checkbox"
  :checked="getScopeTagState(tag.id) === 'all'"
  :indeterminate="getScopeTagState(tag.id) === 'some'"
  class="h-4 w-4"
  @change="toggleScopeTag(tag.id)"
>
```

（`:indeterminate` 是 Vue 3 对 input 的 mustUseProp，直接绑定即可；半选横杠由浏览器原生渲染。）

- [ ] **Step 5: typecheck + lint**

Run: `npm run typecheck`
Expected: 0 errors

Run: `npm run lint`
Expected: 0 errors

- [ ] **Step 6: 全量回归**

Run: `npx vitest run`
Expected: 全部 PASS（重点：`tagTree.spec.ts` / `tags.spec.ts` / `markBatch.spec.ts` / `useSidepanelData.spec.ts` / `i18n.spec.ts` 均为既有回归面）

- [ ] **Step 7: Commit**

```bash
git add src/sidepanel/components/PageSection.vue src/sidepanel/components/TagFolder.vue src/sidepanel/Sidepanel.vue
git commit -m "feat(sidepanel): 分组级管理标签只作用于该分组+弹窗三态复选框与作用域标题"
```

---

### Task 4: 人工验收（Driver 执行）

- [ ] **Step 1: 构建/启动** — `npm run build:chromium`（或 `npm run dev`），浏览器加载 `extension/` 目录
- [ ] **Step 2: 分组级批量** — 找一个含多标记大标题的页面，分组菜单 → 管理标签：
  - 弹窗标题显示「标签 — <分组标题>」
  - 勾选一个新标签 → 仅该分组下的标记被加上（同页其他分组、其他页面不受影响）
  - 再次勾选 → 全部移除
- [ ] **Step 3: 三态** — 5 个标记中 2 个有标签 B：复选框显示横杠（半选）→ 点击 → 5 个全有；再点 → 全无
- [ ] **Step 4: 性能** — 50+ 标记的页面批量打标签：侧边栏无卡顿（DevTools Network/Console 仅 1 条 `update-marks-batch`）
- [ ] **Step 5: 单标记与网页级回归** — 单标记管理标签行为不变（二态）；网页级入口三态且仅影响该页
- [ ] **Step 6: inbox 回归** — 无标签标记加任一标签后从 inbox 消失；全部移除后回到 inbox（现有语义）

---

## Self-Review 记录

1. **Spec 覆盖**：spec §3.1 作用域模型 → Task 1 构造器 + Task 3 入口绑定；§3.2 三态语义 → Task 1 `getTagState`/`buildToggleUpdates` + Task 3 复选框绑定；§3.3 提交通道 → Task 2 `toggleScopeTag`；§4 改动点 1-6 → Task 1（#1/#6）、Task 2（#2）、Task 3（#3/#4/#5）；§5 边界 → Task 2 测试（并发删除/空作用域）+ Task 1 测试（空 marks）；§6 测试策略 → Task 1/2 测试 + Task 3 Step 6 回归。无缺口。
2. **占位符扫描**：所有代码步骤均给出完整代码，无 TBD/TODO。
3. **类型一致性**：`TagPickerScope`（Task 1 定义，Task 2/3 消费）；`getTagState`/`buildToggleUpdates`（Task 1 定义，Task 2 调用）；`toggleScopeTag`/`getScopeTagState`/`tagPickerScope`（Task 2 返回，Task 3 解构）名称一致；事件名 `open-group-tag-picker` 三处签名一致（携带 `MarkGroup`）。
