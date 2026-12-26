import { useEffect, useRef, type HTMLAttributes } from 'react'
import { selectionKey, useSelectionStore, type SelectableType } from '../stores/selectionStore'
import type { BaseItemDto, LightweightSong } from '../api/types'

const LONG_PRESS_MS = 500
const NO_PROPS: HTMLAttributes<HTMLElement> = {}

export interface Selectable {
  /** Select mode is on */
  selecting: boolean
  selected: boolean
  /** False for items that can't be selected (artists, playlists, songs not in the library) */
  selectable: boolean
  /** For list rows: highlights selected ones, and dims ones that can't be selected */
  rowClass: string
  /** Spread onto the row after its own handlers */
  selectionProps: HTMLAttributes<HTMLElement>
}

/**
 * Makes a row or card part of select mode. While it is on, presses are caught in the capture phase,
 * so they toggle the item and never reach the row's own handlers or the links inside it. Pass a
 * null item for rows that can't be selected: they stop responding instead of navigating away,
 * which would drop the selection.
 */
export function useSelectable(type: SelectableType, item: BaseItemDto | LightweightSong | null): Selectable {
  const selecting = useSelectionStore(s => s.active)
  const selected = useSelectionStore(s => item !== null && selectionKey(type, item.Id) in s.entries)
  // One press can fire several events (long press, contextmenu, click); only the first one toggles
  const handledRef = useRef(false)
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(() => () => clearTimeout(timerRef.current), [])

  const press = () => {
    if (handledRef.current) return
    handledRef.current = true
    if (item) useSelectionStore.getState().toggle({ type, item })
  }

  const swallow = (e: React.SyntheticEvent) => e.stopPropagation()
  const cancelTimer = () => clearTimeout(timerRef.current)

  const selectionProps: HTMLAttributes<HTMLElement> = !selecting ? NO_PROPS : {
    'aria-pressed': item ? selected : undefined,
    'aria-disabled': item ? undefined : true,
    onPointerDownCapture: (e) => {
      handledRef.current = false
      cancelTimer()
      if (e.pointerType === 'touch') timerRef.current = setTimeout(press, LONG_PRESS_MS)
    },
    onPointerUpCapture: cancelTimer,
    // Fires when the touch turns into a scroll
    onPointerCancelCapture: cancelTimer,
    // Keep the row's own long press from starting
    onMouseDownCapture: swallow,
    onTouchStartCapture: swallow,
    onContextMenuCapture: (e) => {
      e.preventDefault()
      e.stopPropagation()
      press()
    },
    onClickCapture: (e) => {
      e.preventDefault()
      e.stopPropagation()
      // Keyboard clicks have no pointerdown to reset the guard
      if (e.detail === 0) handledRef.current = false
      press()
    },
  }

  return {
    selecting,
    selected,
    selectable: item !== null,
    // A lighter version of the pressed/menu-open highlight
    rowClass: !selecting ? '' : !item ? 'opacity-40' : selected ? 'bg-white/[0.07]' : '',
    selectionProps,
  }
}
