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
  catch {
    // 防御性回退：保留原始 url 字符串作为展示文本（信息量最大）。
    // 实践中不可达——buildTagTree 构树时已对同一 url 无保护地 new URL()，
    // url 非法时树无法建成，选择器拿不到该 url；warn 仅为兜底可观测性。
    console.warn(`[tagPicker] scopePageLabel: URL 解析失败，回退原始字符串: ${url}`)
  }
  return t('sidepanel.tagPickerScopePage', { title: title || host })
}

/** 网页级作用域：该 url 全部未删除标记 */
export function buildPageScope(url: string, marks: Mark[] | undefined): TagPickerScope {
  const live = (marks ?? []).filter(m => !m.deletedAt)
  return { url, markIds: live.map(m => m.id), label: scopePageLabel(url, live) }
}

/** 分组级作用域：仅该大标题下的标记（构造时过滤 tombstone，与 buildPageScope 契约一致；scopeMarks() 读取时再兜底） */
export function buildGroupScope(url: string, group: MarkGroup): TagPickerScope {
  return {
    url,
    markIds: group.marks.filter(m => !m.deletedAt).map(m => m.id),
    label: t('sidepanel.tagPickerScopeGroup', { title: group.title }),
  }
}

/** 单标记级作用域 */
export function buildMarkScope(url: string, markId: string): TagPickerScope {
  return { url, markIds: [markId], label: t('sidepanel.tagPickerTitle') }
}
