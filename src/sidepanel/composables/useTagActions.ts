import { nextTick, ref } from 'vue'
import { sendMessage } from 'webext-bridge/options'
import { type TagPickerScope, type TagState, buildToggleUpdates, getTagState } from '~/logic/tagPicker'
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

  function getScopeTagState(tagId: string): TagState {
    return getTagState(tagId, scopeMarks())
  }

  /**
   * 三态取反提交：一条 update-marks-batch = 一次整库写 = 一次树重建。
   * 并发语义（有意设计，spec §3.2）：状态在提交时从实时 store 重算，非渲染时快照——
   * 弹窗复选框随 store 响应式重渲染，点击时所见即实时态；渲染→点击间的并发修改以最新状态为准
   * （含半选态因并发补齐变为全选时，点击执行"全部移除"）。行为由 useTagActions.spec.ts 锁定。
   */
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
