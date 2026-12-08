import { describe, expect, it } from 'vitest'
import { type MarkBatchUpdate, applyMarkBatch } from '../logic/markBatch'

function store() {
  return {
    'https://a.com': [
      { id: 'x1', url: 'https://a.com', text: 't1', note: '', color: '#000', rangySerialized: 's1', createdAt: 1 },
      { id: 'x2', url: 'https://a.com', text: 't2', note: '', color: '#000', rangySerialized: 's2', createdAt: 2 },
    ],
    'https://b.com': [
      { id: 'y1', url: 'https://b.com', text: 't3', note: '', color: '#000', rangySerialized: 's3', createdAt: 3 },
    ],
  } as any
}

describe('applyMarkBatch', () => {
  it('应用多条更新并报告 changed', () => {
    const s = store()
    const updates: MarkBatchUpdate[] = [
      { id: 'x1', url: 'https://a.com', updates: { rangySerialized: 'new1', restoreFailedAt: null } },
      { id: 'y1', url: 'https://b.com', updates: { restoreFailedAt: 123 } },
    ]
    const { changed, applied } = applyMarkBatch(s, updates)
    expect(changed).toBe(true)
    expect(applied).toBe(2)
    expect(s['https://a.com'][0].rangySerialized).toBe('new1')
    expect(s['https://a.com'][0].restoreFailedAt).toBeNull()
    expect(s['https://b.com'][0].restoreFailedAt).toBe(123)
  })

  it('url 或 id 不存在时跳过且不影响其他条目', () => {
    const s = store()
    const { changed, applied } = applyMarkBatch(s, [
      { id: 'ghost', url: 'https://a.com', updates: { note: 'x' } },
      { id: 'x1', url: 'https://missing.com', updates: { note: 'y' } },
      { id: 'x2', url: 'https://a.com', updates: { note: 'z' } },
    ])
    expect(changed).toBe(true)
    expect(applied).toBe(1)
    expect(s['https://a.com'][1].note).toBe('z')
    expect(s['https://a.com'][0].note).toBe('')
  })

  it('空更新列表不触发 changed', () => {
    const s = store()
    const { changed, applied } = applyMarkBatch(s, [])
    expect(changed).toBe(false)
    expect(applied).toBe(0)
  })

  it('全为无效条目时 changed=false', () => {
    const s = store()
    const { changed, applied } = applyMarkBatch(s, [{ id: 'ghost', url: 'https://a.com', updates: { note: 'x' } }])
    expect(changed).toBe(false)
    expect(applied).toBe(0)
  })

  it('空 patch 不计入 applied 也不触发 changed', () => {
    const s = store()
    const { changed, applied } = applyMarkBatch(s, [{ id: 'x1', url: 'https://a.com', updates: {} }])
    expect(changed).toBe(false)
    expect(applied).toBe(0)
  })

  it('值全部未变的 patch 不计入 applied 也不触发 changed（CR R2-B2）', () => {
    const s = store()
    const { changed, applied } = applyMarkBatch(s, [
      { id: 'x1', url: 'https://a.com', updates: { rangySerialized: 's1', note: '' } },
    ])
    expect(changed).toBe(false)
    expect(applied).toBe(0)
    // 部分变化仍计数
    const r2 = applyMarkBatch(s, [{ id: 'x1', url: 'https://a.com', updates: { rangySerialized: 's1', note: 'changed' } }])
    expect(r2.changed).toBe(true)
    expect(r2.applied).toBe(1)
  })
})
