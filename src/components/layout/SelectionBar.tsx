import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useLocation } from 'react-router-dom'
import { BarChart3, ListEnd, ListMinus, ListPlus, ListStart, MoreHorizontal, RefreshCw, X } from 'lucide-react'
import MoreActionsPicker, { type MoreAction } from '../shared/MoreActionsPicker'
import PlaylistPicker from '../playlists/PlaylistPicker'
import { SurfaceBackdrop } from './AppBackground'
import { BOTTOM_BAR_TINT } from '../../hooks/useAppBackground'
import { usePlayerStore } from '../../stores/playerStore'
import { useSelectionStore } from '../../stores/selectionStore'
import { useSettingsStore } from '../../stores/settingsStore'
import { useStatsStore } from '../../stores/statsStore'
import { useToastStore } from '../../stores/toastStore'
import { resolveSelectionSongs, syncSelection } from '../../utils/selectionActions'
import { logger } from '../../utils/logger'

/** Above the tab bar and player bar, below the player */
const Z_INDEX = 45
/** Above the search overlay */
const OVERLAY_Z_INDEX = 10000
const PICKER_Z_INDEX = 99999

type SelectionAction = 'playNext' | 'addToQueue' | 'addToPlaylist' | 'logStream' | 'sync' | 'removeFromPlaylist'

const MAIN_ACTIONS: MoreAction[] = [
  { id: 'playNext', label: 'Play next', icon: ListStart },
  { id: 'addToQueue', label: 'Add to queue', icon: ListEnd },
  { id: 'addToPlaylist', label: 'Add to playlist', icon: ListPlus },
]

/** Icon button whose tooltip shows right away on hover, unlike the browser's own */
function BarButton({ label, onClick, disabled, children }: { label: string; onClick: () => void; disabled?: boolean; children: ReactNode }) {
  return (
    <span className="relative group flex-shrink-0">
      <button
        type="button"
        onClick={onClick}
        disabled={disabled}
        aria-label={label}
        className="peer w-11 h-11 flex items-center justify-center rounded-full text-white hover:bg-white/10 transition-colors disabled:opacity-40"
      >
        {children}
      </button>
      <span
        aria-hidden="true"
        className="absolute bottom-full left-1/2 -translate-x-1/2 mb-3 px-2 py-1 bg-zinc-800 border border-white/15 text-white text-xs rounded whitespace-nowrap pointer-events-none invisible group-hover:visible peer-focus-visible:visible"
      >
        {label}
      </span>
    </span>
  )
}

/** Batch actions for select mode, floating above the player bar. */
export default function SelectionBar() {
  const { pathname } = useLocation()
  const active = useSelectionStore(s => s.active)
  const count = useSelectionStore(s => Object.keys(s.entries).length)
  const overlayOpen = useSelectionStore(s => s.overlayOpen)
  const removeFromPlaylist = useSelectionStore(s => s.removeFromPlaylist)
  const clear = useSelectionStore(s => s.clear)
  const statsTrackingEnabled = useSettingsStore(s => s.statsTrackingEnabled)
  const isQueueSidebarOpen = usePlayerStore(s => s.isQueueSidebarOpen)

  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [playlistSongIds, setPlaylistSongIds] = useState<string[]>([])
  const [playlistPickerOpen, setPlaylistPickerOpen] = useState(false)
  const [moreOpen, setMoreOpen] = useState(false)
  const [moreMode, setMoreMode] = useState<'mobile' | 'desktop'>('mobile')
  const [morePosition, setMorePosition] = useState<{ x: number; y: number } | undefined>(undefined)
  const moreButtonRef = useRef<HTMLDivElement>(null)

  // The selection belongs to the page it was made on
  useEffect(() => clear, [pathname, clear])

  useEffect(() => {
    // The search overlay handles Escape itself
    if (!active || overlayOpen || moreOpen || playlistPickerOpen) return
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') clear()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [active, overlayOpen, moreOpen, playlistPickerOpen, clear])

  const runAction = useCallback(async (action: SelectionAction) => {
    const selected = useSelectionStore.getState().entries
    const entries = Object.values(selected)
    if (entries.length === 0) return
    // Skip if the selection was closed or changed while the action was loading
    const finish = () => {
      if (useSelectionStore.getState().entries === selected) clear()
    }
    const { addToast } = useToastStore.getState()

    if (action === 'sync') {
      // Progress shows in the sync status bar
      clear()
      await syncSelection(entries)
      return
    }

    setBusyAction(action)
    try {
      const songs = await resolveSelectionSongs(entries)
      if (songs.length === 0) {
        addToast('No songs found', 'error', 3000)
        return
      }
      switch (action) {
        case 'playNext':
          usePlayerStore.getState().playNext(songs)
          finish()
          break
        case 'addToQueue':
          usePlayerStore.getState().addToQueueWithToast(songs)
          finish()
          break
        case 'logStream':
          useStatsStore.getState().logStream(songs)
          addToast(songs.length === 1 ? 'Stream logged' : `${songs.length} streams logged`, 'success', 2000)
          finish()
          break
        case 'addToPlaylist':
          // Closed or changed while loading: don't pop up a picker for it
          if (useSelectionStore.getState().entries !== selected) break
          setPlaylistSongIds(songs.map(s => s.Id))
          setPlaylistPickerOpen(true)
          break
        case 'removeFromPlaylist':
          if (await useSelectionStore.getState().removeFromPlaylist?.(songs.map(s => s.Id))) finish()
          break
      }
    } catch (error) {
      logger.error('Selection action failed:', error)
      addToast('Something went wrong', 'error', 3000)
    } finally {
      setBusyAction(null)
    }
  }, [clear])

  const moreActions: MoreAction[] = [
    ...(removeFromPlaylist ? [{ id: 'removeFromPlaylist', label: 'Remove from playlist', icon: ListMinus }] : []),
    ...(statsTrackingEnabled ? [{ id: 'logStream', label: 'Log stream to stats', icon: BarChart3 }] : []),
    { id: 'sync', label: 'Sync', icon: RefreshCw },
  ]

  const openMore = () => {
    const isDesktop = window.matchMedia('(hover: hover) and (pointer: fine)').matches
    const rect = moreButtonRef.current?.getBoundingClientRect()
    setMoreMode(isDesktop ? 'desktop' : 'mobile')
    setMorePosition(rect ? { x: rect.left, y: rect.top - moreActions.length * 44 - 16 } : undefined)
    setMoreOpen(true)
  }

  const disabled = count === 0 || busyAction !== null

  const spinner = <span className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />

  const renderAction = ({ id, label, icon: Icon }: MoreAction) => (
    <BarButton key={id} label={label} onClick={() => runAction(id as SelectionAction)} disabled={disabled}>
      {busyAction === id ? spinner : <Icon className="w-5 h-5" />}
    </BarButton>
  )

  return (
    <>
      {active && createPortal(
        <div
          className={`selection-bar ${overlayOpen ? 'selection-bar-overlay' : ''} fixed left-0 right-0 px-3 lg:left-16 flex justify-center pointer-events-none ${isQueueSidebarOpen ? 'sidebar-open-right-offset' : ''}`}
          style={{ zIndex: overlayOpen ? OVERLAY_Z_INDEX : Z_INDEX }}
        >
          <div
            role="toolbar"
            aria-label="Selection actions"
            className="relative isolate pointer-events-auto w-full max-w-[400px] lg:w-auto lg:max-w-none h-14 px-2 flex items-center bg-zinc-900 border border-white/25 rounded-full shadow-2xl"
          >
            {/* Clipped separately so the tooltips can stick out of the bar */}
            <div className="absolute inset-0 -z-10 rounded-full overflow-hidden">
              <SurfaceBackdrop tint={BOTTOM_BAR_TINT} />
            </div>
            <BarButton label="Exit select mode" onClick={clear}>
              <X className="w-5 h-5" />
            </BarButton>
            <span className="flex-1 min-w-0 truncate pl-1 lg:pr-6 text-sm font-medium text-white tabular-nums" aria-live="polite">
              {count} selected
            </span>
            {MAIN_ACTIONS.map(renderAction)}
            {/* Everything fits on desktop; smaller screens get the rest in a menu */}
            <div className="hidden lg:flex">{moreActions.map(renderAction)}</div>
            <div ref={moreButtonRef} className="lg:hidden">
              <BarButton label="More actions" onClick={openMore} disabled={disabled}>
                {moreActions.some(a => a.id === busyAction) ? spinner : <MoreHorizontal className="w-5 h-5" />}
              </BarButton>
            </div>
          </div>
        </div>,
        document.body
      )}
      {moreOpen && createPortal(
        <MoreActionsPicker
          isOpen
          onClose={() => setMoreOpen(false)}
          actions={moreActions}
          onAction={(id) => {
            setMoreOpen(false)
            runAction(id as SelectionAction)
          }}
          mode={moreMode}
          position={morePosition}
          zIndex={PICKER_Z_INDEX}
        />,
        document.body
      )}
      <PlaylistPicker
        isOpen={playlistPickerOpen}
        onClose={() => setPlaylistPickerOpen(false)}
        onAdded={clear}
        itemIds={playlistSongIds}
        zIndex={PICKER_Z_INDEX}
      />
    </>
  )
}
