import type { Mark } from './storage'

export interface MarkBatchUpdate {
  id: string
  url: string
  updates: Record<string, any>
}

/**
 * 将批量标记更新应用到 marksByUrl 数据（P0-A 写合并的纯函数核心）。
 * 原地修改传入 store；调用方以新对象引用赋值 marksByUrl.value 触发单次 storage 写。
 */
export function applyMarkBatch(
  store: Record<string, Mark[]>,
  updates: MarkBatchUpdate[],
): { changed: boolean, applied: number } {
  let applied = 0
  // 同一 (url, id) 在批内重复出现时后者覆盖前者（last-wins）；上游 pendingUpdates 为 Map，天然去重
  for (const { url, id, updates: patch } of updates) {
    const list = store[url]
    if (!list)
      continue
    // 空 patch 视为未应用：避免无变化的整库重写（PR 审查 Minor #1）
    if (Object.keys(patch).length === 0)
      continue
    const index = list.findIndex(m => m.id === id)
    if (index === -1)
      continue
    Object.assign(list[index], patch)
    applied++
  }
  return { changed: applied > 0, applied }
}
