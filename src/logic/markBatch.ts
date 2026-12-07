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
  for (const { url, id, updates: patch } of updates) {
    const list = store[url]
    if (!list)
      continue
    const index = list.findIndex(m => m.id === id)
    if (index === -1)
      continue
    Object.assign(list[index], patch)
    applied++
  }
  return { changed: applied > 0, applied }
}
