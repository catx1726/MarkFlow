import type { ProtocolWithReturn } from 'webext-bridge'
import type { Mark } from '~/logic/storage'

declare module 'webext-bridge' {
  export interface ProtocolMap {
    // define message protocol types
    // see https://github.com/antfu/webext-bridge#type-safe-protocols
    'tab-prev': { title: string | undefined }
    'open-sidepanel': ProtocolWithReturn<{ tabId?: number }, { success: boolean, browser: string, error?: string }>
    'get-current-tab': ProtocolWithReturn<{ tabId: number }, { title?: string }>
    'get-marks-for-url': ProtocolWithReturn<{ url: string }, Mark[]>
    'get-mark-by-id': ProtocolWithReturn<{ id: string, url: string }, Mark>
    'remove-mark-by-id': ProtocolWithReturn<{ id: string, url: string }, { success: boolean, error?: string }>
    'update-mark-note': ProtocolWithReturn<{ id: string, url: string, note: string }, { success: boolean, error?: string }>
    'update-mark-details': ProtocolWithReturn<{ id: string, url: string, note?: string, color?: string, tags?: string[], [key: string]: any }, { success: boolean, error?: string }>
    'update-marks-batch': ProtocolWithReturn<{ updates: { id: string, url: string, updates: Record<string, any> }[] }, { success: boolean, applied?: number, error?: string }>
    'add-mark': ProtocolWithReturn<Mark, { success: boolean, error?: string }>
    'remove-mark': ProtocolWithReturn<Mark, { success: boolean, error?: string }>
    'remove-marks': ProtocolWithReturn<{ marks: any[] }, { success: boolean, error?: string }>
    'goto-mark': ProtocolWithReturn<{ markId: string }, { depth: number }>
    'jump-back': ProtocolWithReturn<void, { depth: number }>
    'get-jump-history-depth': ProtocolWithReturn<void, { depth: number }>
    'get-storage-usage': ProtocolWithReturn<void, { usage: number, quota: number }>
    'cleanup-old-marks': ProtocolWithReturn<{ days: number }, { success: boolean, error?: string }>
    'cleanup-useless-marks': ProtocolWithReturn<void, { success: boolean, error?: string }>
    'goto-chapter': ProtocolWithReturn<{ selector: string }>
    'open-options-page'
  }
}
