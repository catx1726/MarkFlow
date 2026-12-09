import { beforeEach, describe, expect, it, vi } from 'vitest'
import { sendMessage } from 'webext-bridge/options'
import { useTagActions } from '../useTagActions'
import { marksByUrl } from '~/logic/storage'
import type { Mark } from '~/logic/storage'

// 仓库约定（同 useSidepanelData.spec.ts）：plain object 模拟 ref 形态，
// 规避 vi.mock 工厂引用顶层变量的 TDZ 问题。
// 静态 import 经 vi.mock 提升后绑定的就是工厂返回的同一对象引用，
// 不用顶层 await（tsconfig module 选项不允许，会产生 TS1378 新错误）
vi.mock('~/logic/storage', () => ({
  marksByUrl: { value: {} },
  tagsMetadata: { value: {} },
}))

vi.mock('webext-bridge/options', () => ({
  sendMessage: vi.fn(),
}))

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

  // 行为契约（非实现细节）：勾选态/提交必须读取实时 store，禁止打开时快照。
  // 若未来 scopeMarks 改为 computed 缓存而缓存失效逻辑不覆盖 store 变化，
  // 本组用例会失败——这是有意的行为锁定。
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

  it('toggleScopeTag 依据实时 store 构造更新（而非打开时快照，同上为行为契约）', async () => {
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

  it('并发语义：打开时 some 态、提交时因并发补齐变为 all → 点击执行全部移除（实时态为准，spec §3.2）', async () => {
    const ta = useTagActions()
    ta.openTagPicker({ url: 'https://a.com', markIds: ['m1', 'm2'], label: 'x' })
    expect(ta.getScopeTagState('t1')).toBe('some')
    // 渲染→点击间隙的并发修改（如同步拉取）：m2 被补上 t1，实时态 some → all
    marksByUrl.value['https://a.com'][1].tags = ['t1']
    await ta.toggleScopeTag('t1')
    expect(sendMessage).toHaveBeenCalledTimes(1)
    expect(sendMessage).toHaveBeenCalledWith(
      'update-marks-batch',
      {
        updates: [
          { id: 'm1', url: 'https://a.com', updates: { tags: [] } },
          { id: 'm2', url: 'https://a.com', updates: { tags: [] } },
        ],
      },
      'background',
    )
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

// 以下用例恢复自旧版 spec（093edff）：createTag/renameTag/deleteTag 在作用域
// 重构中一字未改，行为必须保持不变
describe('标签 CRUD 行为保持不变', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('createTag 空白名不发消息并 trim', async () => {
    const ta = useTagActions()
    ta.newTagName.value = '  New Tag  '
    await ta.createTag()
    expect(sendMessage).toHaveBeenCalledWith('create-tag', { name: 'New Tag' }, 'background')
    expect(ta.newTagName.value).toBe('')
    expect(ta.isCreatingTag.value).toBe(false)
  })

  it('createTag 纯空白名守卫直接返回', async () => {
    const ta = useTagActions()
    ta.startCreatingTag()
    ta.newTagName.value = '   '
    await ta.createTag()
    expect(sendMessage).not.toHaveBeenCalled()
    expect(ta.isCreatingTag.value).toBe(true) // 纯空白守卫不关闭输入态（与旧行为一致）
  })

  it('renameTag 空 id 或空白名不发消息', async () => {
    const ta = useTagActions()
    await ta.renameTag('', 'x')
    await ta.renameTag('t1', '')
    await ta.renameTag('t1', '  ')
    expect(sendMessage).not.toHaveBeenCalled()
  })

  it('renameTag 成功路径 trim 后发送 rename-tag', async () => {
    const ta = useTagActions()
    await ta.renameTag('tag-1', '  Renamed Tag  ')
    expect(sendMessage).toHaveBeenCalledWith('rename-tag', { tagId: 'tag-1', name: 'Renamed Tag' }, 'background')
  })

  it('deleteTag 空 id 不发消息', async () => {
    const ta = useTagActions()
    await ta.deleteTag('')
    expect(sendMessage).not.toHaveBeenCalled()
  })

  it('deleteTag 成功路径发送 delete-tag', async () => {
    const ta = useTagActions()
    await ta.deleteTag('tag-1')
    expect(sendMessage).toHaveBeenCalledWith('delete-tag', { tagId: 'tag-1' }, 'background')
  })
})
