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

  it('buildGroupScope：构造时过滤 tombstone（与 buildPageScope 契约一致）', () => {
    const group: MarkGroup = {
      title: 'G1',
      level: 2,
      selector: 'h2',
      marks: [mark('m1'), mark('m2', [], { deletedAt: 9 })],
      count: 1,
      order: 0,
    }
    const scope = buildGroupScope('https://a.com', group)
    expect(scope.markIds).toEqual(['m1'])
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
