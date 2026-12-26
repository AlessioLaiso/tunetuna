import { create } from 'zustand'
import type { BaseItemDto, LightweightSong } from '../api/types'

export type SelectableType = 'song' | 'album'

export interface SelectionEntry {
  type: SelectableType
  item: BaseItemDto | LightweightSong
}

/** Removes the given songs from the playlist on screen; resolves to whether it worked. */
export type RemoveFromPlaylistHandler = (songIds: string[]) => Promise<boolean>

interface SelectionState {
  /** Select mode is on. It stays on with nothing selected, until closed. */
  active: boolean
  /** Selected items by selectionKey, in the order they were picked */
  entries: Record<string, SelectionEntry>
  /** The search overlay is open, so the selection bar must sit above it */
  overlayOpen: boolean
  /** Set by the playlist page while it is on screen */
  removeFromPlaylist: RemoveFromPlaylistHandler | null

  start: (entry: SelectionEntry) => void
  toggle: (entry: SelectionEntry) => void
  clear: () => void
  setOverlayOpen: (open: boolean) => void
  setRemoveFromPlaylist: (handler: RemoveFromPlaylistHandler | null) => void
}

export const selectionKey = (type: SelectableType, id: string) => `${type}:${id}`

export const useSelectionStore = create<SelectionState>()((set) => ({
  active: false,
  entries: {},
  overlayOpen: false,
  removeFromPlaylist: null,

  start: (entry) => set({ active: true, entries: { [selectionKey(entry.type, entry.item.Id)]: entry } }),

  toggle: (entry) => set((state) => {
    if (!state.active) return state
    const key = selectionKey(entry.type, entry.item.Id)
    const entries = { ...state.entries }
    if (entries[key]) delete entries[key]
    else entries[key] = entry
    return { entries }
  }),

  clear: () => set((state) => (state.active ? { active: false, entries: {} } : state)),
  setOverlayOpen: (overlayOpen) => set({ overlayOpen }),
  setRemoveFromPlaylist: (removeFromPlaylist) => set({ removeFromPlaylist }),
}))
