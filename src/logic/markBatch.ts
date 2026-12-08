import type { Mark } from './storage'

export interface MarkBatchUpdate {
  id: string
  url: string
  updates: Record<string, any>
}

/**
 * 将批量标记更新应用到 marksByUrl 数据（P0-A 写合并的纯函数核心）。
 * 原地修改传入 store；调用方以新对象引用赋值 marksByUrl.value 触发单次 storage 写。
 * 跳过语义（CR R1-B3）：url/id 不存在的条目视为「标记已被并发删除」——
 * 静默跳过即正确行为（删除胜过恢复），调用方无需处理；返回值 applied 仅计实际应用数。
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
    const mark = list[index]
    const entries = Object.entries(patch)
    // 值未变的 patch 不计入 applied/changed：公开协议（shim.d.ts）下任何调用方
    // 传入 no-op patch 都不应触发整库写——「无变化不落盘」不变量内置化（CR R2-B2）。
    // 空 patch（entries.length === 0）时 every() 恒真 → 同样 continue，与上方空 patch
    // 守卫语义重叠但保留以显式表达意图
    if (entries.every(([k, v]) => (mark as unknown as Record<string, unknown>)[k] === v))
      continue
    Object.assign(mark, patch)
    applied++
  }
  return { changed: applied > 0, applied }
}
