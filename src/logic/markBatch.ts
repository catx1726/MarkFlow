import type { Mark } from './storage'

export interface MarkBatchUpdate {
  id: string
  url: string
  updates: Record<string, any>
}

/**
 * 将批量标记更新应用到 marksByUrl 数据（P0-A 写合并的纯函数核心）。
 * 不可变更新（CR R3-B2）：仅复制受影响 url 的数组与目标 Mark 对象，
 * 原 store 内的对象引用零触碰——调用方以 `{ ...marksByUrl.value }` 浅拷贝传入后，
 * 即使 applyMarkBatch 中途异常或 changed=false，原库状态也保持完好；
 * changed=true 时以新对象引用赋值 marksByUrl.value 触发单次 storage 写。
 * 跳过语义（CR R1-B3）：url/id 不存在的条目视为「标记已被并发删除」——
 * 静默跳过即正确行为（删除胜过恢复），调用方无需处理；applied 仅计实际应用数。
 * undefined 契约（CR R5-B1）：patch 值不支持以 undefined 表达「清除不存在的字段」
 * （字段不存在时 undefined patch 视为 no-op 跳过）；对已存在字段传 undefined
 * 仍会正常应用并清除（JSON 序列化丢弃该键）。表达「置空」一律用 null。
 */
export function applyMarkBatch(
  store: Record<string, Mark[]>,
  updates: MarkBatchUpdate[],
): { changed: boolean, applied: number } {
  let applied = 0
  // 惰性拷贝：每个受影响 url 的数组只在确定要写入时复制一次；
  // 跳过条目（url/id 缺失、空 patch、值全部未变）不触发拷贝，
  // 保证 changed=false 时原 store 引用完全零触碰（CR R3-B2）
  const copiedLists = new Map<string, Mark[]>()
  for (const { url, id, updates: patch } of updates) {
    const original = store[url]
    if (!original)
      continue
    const index = original.findIndex(m => m.id === id)
    if (index === -1)
      continue
    const mark = original[index]
    const entries = Object.entries(patch)
    // 空 patch 或值全部未变 → 不计入 applied/changed：公开协议（shim.d.ts）下
    // 任何调用方传入 no-op patch 都不应触发整库写（CR R2-B2）
    if (entries.length === 0 || entries.every(([k, v]) => (mark as unknown as Record<string, unknown>)[k] === v))
      continue
    let list = copiedLists.get(url)
    if (!list) {
      list = [...original]
      copiedLists.set(url, list)
      store[url] = list
    }
    list[index] = { ...mark, ...patch }
    applied++
  }
  return { changed: applied > 0, applied }
}
