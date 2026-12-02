import { useCallback, useEffect, useState, useRef, type CSSProperties } from 'react'
import { usePlayerStore } from '../../stores/playerStore'
import { useShallow } from 'zustand/react/shallow'
import { useLocalCurrentTrack } from '../../hooks/useCurrentTrack'
import { usePlayer, usePlayerTime } from '../../hooks/usePlayer'
import { DevicesButton } from './DevicePicker'
import { useLastPlayedTrack } from '../../hooks/useLastPlayedTrack'
import { jellyfinClient } from '../../api/jellyfin'
import { getLrclibLyrics } from '../../api/lrclib'
import QueueView from './QueueView'
import QueueSidebarPanel from './QueueSidebarPanel'
import LyricsModal, { LYRICS_SOURCE_SLOT_ID } from './LyricsModal'
import { useBlurredArt } from '../../hooks/useBlurredArt'
import { usePageBackgroundArt } from '../../hooks/usePageBackgroundArt'
import VolumeControl from '../layout/VolumeControl'
import VocalVolumeControl from './VocalVolumeControl'
import { isVocalRemoverSupported } from '../../audio/vocalSeparation/vocalRemover'
import { ChevronDown, ListVideo, SquarePlay, Shuffle, SkipBack, Play, Pause, SkipForward, Repeat, Repeat1, User, Disc, MicVocal, ListPlus, Moon, Loader2 } from 'lucide-react'
import PlaylistPicker from '../playlists/PlaylistPicker'
import vinylImage from '../../assets/vinyl.png'
import SleepTimerPicker from './SleepTimerPicker'
import { useSleepTimerStore } from '../../stores/sleepTimerStore'
import { useNavigate } from 'react-router-dom'
import { isIOS, formatTime, isInstrumentalTrack } from '../../utils/formatting'
import { logger } from '../../utils/logger'
import { getTrackArtistName } from '../../utils/trackArtist'

interface PlayerModalProps {
  onClose: () => void
  onClosingStart?: () => void
  closeRef?: React.MutableRefObject<(() => void) | null>
}

// Pre-blurred art needs no CSS filter; fall back to one if blurring failed (e.g. CORS)
function backgroundBlurStyle(url: string): CSSProperties {
  return url.startsWith('data:')
    ? { transform: 'scale(1.2)' }
    : { filter: 'blur(100px)', transform: 'scale(1.2)' }
}

/** How long to keep showing the previous art while the next one loads before giving up on it */
const ART_LOAD_TIMEOUT_MS = 5000

interface PlayerArtworkProps {
  src: string
  alt: string
  /** Called when the art fails to load or takes too long */
  onError: () => void
}

/**
 * Album art that keeps the previous image on screen until the next one has loaded, then fades
 * straight to it instead of passing through the empty placeholder.
 */
function PlayerArtwork({ src, alt, onError }: PlayerArtworkProps) {
  const [art, setArt] = useState<{ current: string | null; prev: string | null }>({ current: null, prev: null })
  const onErrorRef = useRef(onError)
  onErrorRef.current = onError

  useEffect(() => {
    let settled = false
    const preload = new window.Image()
    const settle = (loaded: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      if (loaded) {
        setArt(a => (a.current === src ? a : { current: src, prev: a.current }))
      } else {
        onErrorRef.current()
      }
    }
    const timeout = setTimeout(() => settle(false), ART_LOAD_TIMEOUT_MS)
    preload.onload = () => settle(true)
    preload.onerror = () => settle(false)
    preload.src = src
    if (preload.complete && preload.naturalWidth > 0) settle(true)
    return () => {
      settled = true
      clearTimeout(timeout)
      preload.onload = null
      preload.onerror = null
    }
  }, [src])

  return (
    <div className="relative w-full h-full">
      {art.prev && <img src={art.prev} alt="" aria-hidden="true" className="absolute inset-0 w-full h-full object-cover" />}
      {art.current && (
        <img key={art.current} src={art.current} alt={alt} className="relative block w-full h-full object-cover player-art-fade-in" />
      )}
    </div>
  )
}

export default function PlayerModal({ onClose, onClosingStart, closeRef }: PlayerModalProps) {
  const navigate = useNavigate()
  // This device's player, for the lock screen controls
  const {
    togglePlayPause: localTogglePlayPause,
    next: localNext,
    previous: localPrevious,
    isPlaying: localIsPlaying,
    playTrack,
    isQueueSidebarOpen,
    toggleQueueSidebar,
  } = usePlayerStore(useShallow(s => ({ togglePlayPause: s.togglePlayPause, next: s.next, previous: s.previous, isPlaying: s.isPlaying, playTrack: s.playTrack, isQueueSidebarOpen: s.isQueueSidebarOpen, toggleQueueSidebar: s.toggleQueueSidebar })))

  // What the modal shows and controls: this device, or the one being controlled
  const {
    isRemote,
    songs,
    currentIndex,
    isPlaying,
    duration,
    shuffle,
    repeat,
    togglePlayPause,
    next,
    previous,
    seek,
    toggleShuffle,
    toggleRepeat,
    currentTrack: viewTrack,
  } = usePlayer()
  const currentTime = usePlayerTime()

  const localCurrentTrack = useLocalCurrentTrack()
  const lastPlayedTrack = useLastPlayedTrack()

  // Use lastPlayedTrack as fallback for display, matching PlayerBar behavior
  const localDisplayTrack = localCurrentTrack || lastPlayedTrack
  const currentTrack = isRemote ? viewTrack : localCurrentTrack
  const displayTrack = isRemote ? viewTrack : localDisplayTrack
  const [showQueue, setShowQueue] = useState(false)
  const [playlistPickerOpen, setPlaylistPickerOpen] = useState(false)
  const [sleepTimerPickerOpen, setSleepTimerPickerOpen] = useState(false)
  const sleepTimerMode = useSleepTimerStore(s => s.mode)

  // Ensure queue view is closed on mount to prevent flash
  useEffect(() => {
    setShowQueue(false)
  }, [])
  const [showLyricsModal, setShowLyricsModal] = useState(false)
  const [showVolumePopover, setShowVolumePopover] = useState(false)
  const [volumePopoverPosition, setVolumePopoverPosition] = useState<{ top: number; left: number } | null>(null)
  const [volumePopoverDirection, setVolumePopoverDirection] = useState<'up' | 'down'>('up')
  // Setter currently unwired (no onRef target); value stays null as the
  // fallback branch in the volume popover positioning below.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const [volumeButtonElement, setVolumeButtonElement] = useState<HTMLElement | null>(null)
  const [volumeHeaderButtonElement, setVolumeHeaderButtonElement] = useState<HTMLElement | null>(null)
  // null until the file check finishes, so the button doesn't flash disabled
  const [hasLyrics, setHasLyrics] = useState<boolean | null>(null)
  // Looking up a track without lyrics in its file on LRCLIB, started by tapping the disabled button
  const [webLyricsLookup, setWebLyricsLookup] = useState<'idle' | 'searching' | 'notFound' | 'hidden'>('idle')
  const [isClosing, setIsClosing] = useState(false)
  const [isAnimating, setIsAnimating] = useState(false)
  const [imageError, setImageError] = useState(false)
  const progressRef = useRef<HTMLDivElement>(null)
  const touchStartY = useRef<number | null>(null)
  const touchStartTime = useRef<number | null>(null)
  const modalRef = useRef<HTMLDivElement>(null)
  const isDragging = useRef(false)
  const dragStartX = useRef<number | null>(null)

  useEffect(() => {
    // Prevent body scrolling when modal is open - use overflow only to avoid layout shifts
    const bodyOriginalOverflowY = window.getComputedStyle(document.body).overflowY
    const htmlOriginalOverflowY = window.getComputedStyle(document.documentElement).overflowY
    const rootOriginalOverflowY = document.getElementById('root') ? window.getComputedStyle(document.getElementById('root')!).overflowY : 'N/A'

    // Use overflow: hidden only - no position changes to avoid TabBar jumps
    document.body.style.overflowY = 'hidden'
    document.documentElement.style.overflowY = 'hidden'

    const rootEl = document.getElementById('root')
    if (rootEl) {
      rootEl.style.overflowY = 'hidden'
    }

    return () => {
      // Restore overflow - no position changes means no TabBar jump
      document.body.style.overflowY = bodyOriginalOverflowY
      document.documentElement.style.overflowY = htmlOriginalOverflowY
      if (rootEl) {
        rootEl.style.overflowY = rootOriginalOverflowY !== 'N/A' ? rootOriginalOverflowY : ''
      }
    }
  }, [])

  useEffect(() => {
    // Trigger slide-down animation on mount
    requestAnimationFrame(() => {
      setIsAnimating(true)
    })
  }, [])

  const hasNext = songs.length > 0 && (
    currentIndex < 0 ||
    currentIndex < songs.length - 1 ||
    repeat !== 'off'
  )
  // Also active past 3s so restart-from-0 works even on the first track.
  const hasPrevious =
    currentIndex > 0 ||
    (repeat === 'all' && songs.length > 0) ||
    (songs.length > 0 && currentIndex >= 0 && currentTime > 3)



  // Check if current song has lyrics
  const displayTrackId = displayTrack?.Id
  useEffect(() => {
    let cancelled = false
    setHasLyrics(null)
    setWebLyricsLookup('idle')
    const checkLyrics = async () => {
      if (!displayTrackId) {
        setHasLyrics(false)
        return
      }

      try {
        const lyrics = await jellyfinClient.getLyrics(displayTrackId)
        if (!cancelled) setHasLyrics(lyrics !== null && lyrics.lines.length > 0)
      } catch (error) {
        logger.warn('[PlayerModal] Lyrics check failed:', error)
        if (!cancelled) setHasLyrics(false)
      }
    }

    checkLyrics()
    return () => {
      cancelled = true
    }
    // Keyed on the id: a refreshed copy of the same track must not reset a finished LRCLIB search
  }, [displayTrackId])

  // Lyrics button: enabled with lyrics in the file; otherwise disabled (tap to search LRCLIB),
  // unless the track is tagged instrumental or the search found nothing
  const lyricsButtonState: 'enabled' | 'disabled' | 'searching' | 'notFound' | 'hidden' =
    showLyricsModal || hasLyrics
      ? 'enabled'
      : hasLyrics === null || isInstrumentalTrack(displayTrack)
        ? 'hidden'
        : webLyricsLookup === 'idle'
          ? 'disabled'
          : webLyricsLookup

  const displayTrackIdRef = useRef(displayTrackId)
  displayTrackIdRef.current = displayTrackId

  const searchWebLyrics = useCallback(async () => {
    if (!displayTrack) return
    const trackId = displayTrack.Id
    setWebLyricsLookup('searching')
    const result = await getLrclibLyrics(displayTrack)
    // Ignore the answer if the track changed while searching
    if (displayTrackIdRef.current !== trackId) return
    if (result && result.lines.length > 0) {
      setHasLyrics(true)
      setShowQueue(false)
      setShowLyricsModal(true)
    } else {
      setWebLyricsLookup('notFound')
    }
  }, [displayTrack, setShowQueue])

  useEffect(() => {
    // Get display name: use Name if available, otherwise extract filename from Path
    const getDisplayNameForMetadata = (track: typeof localDisplayTrack) => {
      if (!track) return 'Unknown'
      if (track.Name && track.Name.trim()) {
        return track.Name
      }
      // Try to extract filename from Path if available
      const path = track.Path
      if (path && typeof path === 'string') {
        const filename = path.split('/').pop() || path.split('\\').pop()
        return filename || 'Unknown'
      }
      return 'Unknown'
    }

    // Get artist name if available
    const getArtistNameForMetadata = (track: typeof localDisplayTrack) => {
      if (!track) return ''
      return getTrackArtistName(track) || ''
    }

    // The lock screen always shows and controls this device's own playback
    if ('mediaSession' in navigator && localDisplayTrack) {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: getDisplayNameForMetadata(localDisplayTrack),
        artist: getArtistNameForMetadata(localDisplayTrack),
        album: localDisplayTrack.Album || '',
        artwork: [
          {
            src: jellyfinClient.getAlbumArtUrl(localDisplayTrack.AlbumId || localDisplayTrack.Id, 512),
            sizes: '512x512',
            type: 'image/jpeg',
          },
        ],
      })

      navigator.mediaSession.setActionHandler('play', localTogglePlayPause)
      navigator.mediaSession.setActionHandler('pause', localTogglePlayPause)
      navigator.mediaSession.setActionHandler('previoustrack', localPrevious)
      navigator.mediaSession.setActionHandler('nexttrack', localNext)
    }
  }, [localDisplayTrack, localIsPlaying, localTogglePlayPause, localNext, localPrevious])

  // Update Media Session position state to keep notification seek bar in sync (iOS PWA fix)
  // (PlayerBar keeps it in sync for this device while another one is controlled)
  useEffect(() => {
    if (isRemote) return
    if ('mediaSession' in navigator && 'setPositionState' in navigator.mediaSession && duration > 0) {
      try {
        navigator.mediaSession.setPositionState({
          duration: duration,
          playbackRate: 1,
          position: Math.min(currentTime, duration), // Clamp to prevent errors
        })
      } catch (e) {
        // setPositionState can throw if values are invalid
      }
    }
  }, [currentTime, duration, isRemote])

  // Reset image error when track changes
  useEffect(() => {
    setImageError(false)
  }, [displayTrack?.Id])

  // Pre-blur the background art and crossfade to prevent flash
  const backgroundArtItemId = displayTrack ? displayTrack.AlbumId || displayTrack.Id : null
  const { url: backgroundUrl, prevUrl: prevBackgroundUrl } = useBlurredArt(backgroundArtItemId)
  // While open, the playing track also drives the app's artwork accent
  usePageBackgroundArt(backgroundArtItemId)

  const progressPercent = duration > 0 ? (currentTime / duration) * 100 : 0


  // Get display name: use Name if available, otherwise extract filename from Path
  const getDisplayName = () => {
    if (displayTrack.Name && displayTrack.Name.trim()) {
      return displayTrack.Name
    }
    // Try to extract filename from Path if available
    const path = displayTrack.Path
    if (path && typeof path === 'string') {
      const filename = path.split('/').pop() || path.split('\\').pop()
      return filename || 'Unknown'
    }
    return 'Unknown'
  }

  // Get artist name if available
  const getArtistName = () => {
    return getTrackArtistName(displayTrack)
  }

  // Check if album exists
  const hasAlbum = displayTrack?.AlbumId && displayTrack?.Album && displayTrack.Album.trim()

  const handleProgressClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!progressRef.current || !duration || isDragging.current) return
    const rect = progressRef.current.getBoundingClientRect()
    const percent = (e.clientX - rect.left) / rect.width
    seek(Math.max(0, Math.min(1, percent)) * duration)
  }

  const handleProgressMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!progressRef.current || !duration) return
    isDragging.current = true
    dragStartX.current = e.clientX
    const rect = progressRef.current.getBoundingClientRect()
    const percent = (e.clientX - rect.left) / rect.width
    seek(Math.max(0, Math.min(1, percent)) * duration)
  }


  const handleProgressMouseUp = () => {
    isDragging.current = false
    dragStartX.current = null
  }

  const handleProgressTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    if (!progressRef.current || !duration) return
    e.stopPropagation() // Prevent modal swipe gesture
    isDragging.current = true
    const touch = e.touches[0]
    const rect = progressRef.current.getBoundingClientRect()
    const percent = (touch.clientX - rect.left) / rect.width
    seek(Math.max(0, Math.min(1, percent)) * duration)
  }

  const handleProgressTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
    if (!isDragging.current || !progressRef.current || !duration) return
    e.stopPropagation() // Prevent modal swipe gesture
    e.preventDefault() // Prevent scrolling
    const touch = e.touches[0]
    const rect = progressRef.current.getBoundingClientRect()
    const percent = (touch.clientX - rect.left) / rect.width
    seek(Math.max(0, Math.min(1, percent)) * duration)
  }

  const handleProgressTouchEnd = (e: React.TouchEvent<HTMLDivElement>) => {
    e.stopPropagation() // Prevent modal swipe gesture
    isDragging.current = false
    dragStartX.current = null
  }

  // Add global mouse event listeners for dragging (throttled with requestAnimationFrame)
  useEffect(() => {
    let rafId: number | null = null

    const handleMouseMove = (e: MouseEvent) => {
      if (!isDragging.current || !progressRef.current || !duration) return

      // Throttle with requestAnimationFrame to prevent excessive updates
      if (rafId !== null) return

      rafId = requestAnimationFrame(() => {
        rafId = null
        if (!isDragging.current || !progressRef.current) return
        const rect = progressRef.current.getBoundingClientRect()
        const percent = (e.clientX - rect.left) / rect.width
        seek(Math.max(0, Math.min(1, percent)) * duration)
      })
    }

    const handleMouseUp = () => {
      if (isDragging.current) {
        isDragging.current = false
        dragStartX.current = null
      }
      // Cancel any pending animation frame
      if (rafId !== null) {
        cancelAnimationFrame(rafId)
        rafId = null
      }
    }

    document.addEventListener('mousemove', handleMouseMove)
    document.addEventListener('mouseup', handleMouseUp)

    return () => {
      document.removeEventListener('mousemove', handleMouseMove)
      document.removeEventListener('mouseup', handleMouseUp)
      if (rafId !== null) {
        cancelAnimationFrame(rafId)
      }
    }
  }, [duration, seek])

  const handleClose = useCallback(() => {
    setIsClosing(true)
    onClosingStart?.() // Notify parent that closing has started
    setTimeout(() => {
      onClose()
    }, 300) // Match transition duration
  }, [onClose, onClosingStart])

  // Handle volume popover opening
  const handleOpenVolumePopover = (direction: 'up' | 'down' = 'up') => {
    const element = direction === 'down' ? volumeHeaderButtonElement : volumeButtonElement
    if (element) {
      const rect = element.getBoundingClientRect()
      setVolumePopoverPosition({
        top: direction === 'down' ? rect.bottom : rect.top,
        left: rect.left + rect.width / 2
      })
      setVolumePopoverDirection(direction)
      setShowVolumePopover(true)
    }
  }

  // Expose close function via ref so parent can trigger it with animation
  useEffect(() => {
    if (closeRef) {
      closeRef.current = handleClose
    }
    return () => {
      if (closeRef) {
        closeRef.current = null
      }
    }
  }, [closeRef, handleClose])

  // All hooks must run before this guard to keep hook order stable across renders.
  if (!displayTrack) {
    return null
  }

  // Swipe down gesture handlers
  const handleTouchStart = (e: React.TouchEvent) => {
    // Only handle swipe if not in queue view or lyrics modal (both have their own scrolling)
    if (showQueue || showLyricsModal) return

    touchStartY.current = e.touches[0].clientY
    touchStartTime.current = Date.now()
  }

  const handleTouchMove = (e: React.TouchEvent) => {
    // Only handle swipe if not in queue view or lyrics modal
    if (showQueue || showLyricsModal || touchStartY.current === null) return

    const currentY = e.touches[0].clientY
    const deltaY = currentY - touchStartY.current

    // Only allow downward swipes
    if (deltaY > 0 && modalRef.current) {
      // Apply transform to follow finger
      const maxDelta = Math.min(deltaY, window.innerHeight * 0.5)
      modalRef.current.style.transform = `translateY(${maxDelta}px)`
    }
  }

  const handleTouchEnd = (e: React.TouchEvent) => {
    if (showQueue || showLyricsModal || touchStartY.current === null || touchStartTime.current === null) {
      touchStartY.current = null
      touchStartTime.current = null
      if (modalRef.current) {
        modalRef.current.style.transform = ''
      }
      return
    }

    const currentY = e.changedTouches[0].clientY
    const deltaY = currentY - touchStartY.current
    const deltaTime = Date.now() - touchStartTime.current
    const swipeThreshold = 50 // Minimum pixels to trigger close
    const velocityThreshold = 0.3 // Minimum velocity (px/ms) to trigger close

    // Reset transform
    if (modalRef.current) {
      modalRef.current.style.transform = ''
    }

    // Check if swipe down is sufficient to close
    const velocity = deltaY / deltaTime
    if (deltaY > swipeThreshold || (deltaY > 30 && velocity > velocityThreshold)) {
      handleClose()
    }

    touchStartY.current = null
    touchStartTime.current = null
  }

  return (
    <>
      <style>{`
      @media (min-aspect-ratio: 4/3) and (min-width: 768px) {
        .landscape\\:flex-row { flex-direction: row; }
        .landscape\\:items-center { align-items: center; }
        .landscape\\:gap-8 { gap: 2rem; }
        .landscape\\:order-1 { order: 1; }
        .landscape\\:flex-shrink-0 { flex-shrink: 0; }
        .landscape\\:order-2 { order: 2; }
        .landscape\\:text-left { text-align: left; }
        .landscape\\:flex-1 { flex: 1; }
        .landscape\\:max-w-xs { max-width: 20rem; }
        .landscape\\:justify-start { justify-content: flex-start; }
        .landscape\\:mx-0 { margin-left: 0; margin-right: 0; }
      }

      @media (min-width: 1024px) {
        .lg\\:max-w-\\[864px\\] { max-width: 864px; }
      }

      /* Background crossfade animation - only on large screens */
      /* Album art crossfade when the track changes */
      @keyframes playerArtFadeIn {
        from { opacity: 0; }
        to { opacity: 1; }
      }
      .player-art-fade-in {
        animation: playerArtFadeIn 300ms ease-out;
      }
      @media (prefers-reduced-motion: reduce) {
        .player-art-fade-in {
          animation: none;
        }
      }

      @keyframes bgFadeIn {
        from { opacity: 0; }
        to { opacity: 1; }
      }
      .bg-fade-in {
        animation: none; /* Instant on phones */
      }
      @media (min-width: 768px) {
        .bg-fade-in {
          animation: bgFadeIn 1.5s ease-out forwards;
        }
      }

      /* Lyrics modal with sidebar - adjust right edge on xl screens */
      @media (min-width: 1280px) {
        .lyrics-with-sidebar { right: var(--sidebar-width) !important; }
      }
    `}</style>
      <div
        ref={modalRef}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        className={`fixed left-0 right-0 bg-zinc-900 z-[70] flex transition-transform duration-300 ease-out overflow-hidden ${isClosing
          ? 'translate-y-full'
          : isAnimating
            ? 'translate-y-0'
            : 'translate-y-full'
          }`}
        style={{
          top: `var(--header-offset, 0px)`,
          paddingTop: `env(safe-area-inset-top)`,
          bottom: `calc(-1 * env(safe-area-inset-bottom))`,
          height: `calc(100% - var(--header-offset, 0px) + env(safe-area-inset-bottom))`,
          transition: touchStartY.current === null ? 'transform 300ms ease-out' : 'none'
        }}
      >
        {/* Blurred album art background - covers entire modal including sidebar */}
        {/* Hidden when mobile queue is shown, but always visible on xl (queue is sidebar there) */}
        {!imageError && (backgroundUrl || prevBackgroundUrl) && (
          <div className={showQueue ? 'hidden xl:contents' : 'contents'}>
            {/* Previous background (stays visible underneath during transition) */}
            {prevBackgroundUrl && (
              <>
                <div
                  className="absolute inset-0 bg-cover bg-center"
                  style={{
                    backgroundImage: `url(${prevBackgroundUrl})`,
                    ...backgroundBlurStyle(prevBackgroundUrl),
                  }}
                />
                {/* Edge gradients for previous background */}
                <div className="absolute top-0 left-0 right-0 h-[150px] pointer-events-none" style={{ background: 'linear-gradient(to bottom, rgb(var(--c-bg) / 0.4) 0%, rgb(var(--c-bg) / 0.2) 30%, rgb(var(--c-bg) / 0.08) 60%, transparent 100%)' }} />
                <div className="absolute bottom-0 left-0 right-0 h-[200px] pointer-events-none" style={{ background: 'linear-gradient(to top, rgb(var(--c-surface) / 0.5) 0%, rgb(var(--c-surface) / 0.3) 25%, rgb(var(--c-surface) / 0.12) 50%, rgb(var(--c-surface) / 0.03) 75%, transparent 100%)' }} />
              </>
            )}
            {/* Current background (fades in on top) */}
            {backgroundUrl && (
              <div key={backgroundUrl} className="absolute inset-0 bg-fade-in">
                <div
                  className="absolute inset-0 bg-cover bg-center"
                  style={{
                    backgroundImage: `url(${backgroundUrl})`,
                    ...backgroundBlurStyle(backgroundUrl),
                  }}
                />
                {/* Edge gradients for current background */}
                <div className="absolute top-0 left-0 right-0 h-[150px] pointer-events-none" style={{ background: 'linear-gradient(to bottom, rgb(var(--c-bg) / 0.4) 0%, rgb(var(--c-bg) / 0.2) 30%, rgb(var(--c-bg) / 0.08) 60%, transparent 100%)' }} />
                <div className="absolute bottom-0 left-0 right-0 h-[200px] pointer-events-none" style={{ background: 'linear-gradient(to top, rgb(var(--c-surface) / 0.5) 0%, rgb(var(--c-surface) / 0.3) 25%, rgb(var(--c-surface) / 0.12) 50%, rgb(var(--c-surface) / 0.03) 75%, transparent 100%)' }} />
              </div>
            )}
          </div>
        )}

        {/* Overlay - always visible */}
        <div className={showQueue ? 'hidden xl:contents' : 'contents'}>
          <div className="absolute inset-0 bg-black/45 z-[1] pointer-events-none" />
        </div>

        {/* Main content area - z-[2] to be above overlays */}
        <div className="flex-1 flex flex-col min-w-0 relative z-[2]">
          <div className="flex items-center justify-between p-4 relative">
            <div className="flex items-center gap-2 z-10 flex-shrink-0">
              <button
                onClick={handleClose}
                aria-label="Close player"
                className="text-white hover:text-white/80 transition-colors z-10 flex-shrink-0"
              >
                <ChevronDown className="w-8 h-8" />
              </button>
            </div>
            {showLyricsModal && displayTrack && (
              <h2 className="hidden min-[480px]:block absolute left-0 right-0 text-center text-white text-sm sm:text-base font-medium px-20 truncate">
                {getDisplayName()}
              </h2>
            )}
            <div className="flex items-center gap-2 z-10 flex-shrink-0">
              {/* Lyrics source selector (file / LRCLIB), portaled in by LyricsModal when both exist; first in the group */}
              {showLyricsModal && <div id={LYRICS_SOURCE_SLOT_ID} className="flex empty:hidden" />}
              <DevicesButton className="hover:bg-white/10 rounded-full transition-colors p-2" iconClassName="w-6 h-6" />
              {/* Sleep timer and save queue buttons - only on mobile queue view (below xl) */}
              {showQueue && songs.length > 0 && (
                <>
                  {!isRemote && <button
                    onClick={() => setSleepTimerPickerOpen(true)}
                    aria-label="Pause playback timer"
                    className={`hover:bg-white/10 rounded-full transition-colors p-2 xl:hidden ${
                      sleepTimerMode !== 'off' ? 'text-[var(--accent-color)]' : 'text-white'
                    }`}
                  >
                    <Moon className="w-6 h-6" />
                  </button>}
                  <button
                    onClick={() => setPlaylistPickerOpen(true)}
                    aria-label="Save queue to playlist"
                    className="text-white hover:bg-white/10 rounded-full transition-colors p-2 xl:hidden"
                  >
                    <ListPlus className="w-6 h-6" />
                  </button>
                </>
              )}
              {/* Volume button - shown below 768 normally, below 1280 when in queue */}
              <div className={`${showQueue ? 'xl:hidden' : 'md:hidden'}`}>
                {!isIOS() && !isRemote && (
                  <VolumeControl
                    variant="compact"
                    onOpenPopover={() => handleOpenVolumePopover('down')}
                    onRef={setVolumeHeaderButtonElement}
                    className="text-white hover:text-white/80 hover:bg-white/10 rounded-full transition-colors p-2"
                  />
                )}
              </div>
              {/* Lyrics button - hidden when the track can't have lyrics, to prevent a gap */}
              <button
                onClick={() => {
                  if (lyricsButtonState === 'disabled') {
                    searchWebLyrics()
                    return
                  }
                  if (lyricsButtonState !== 'enabled') return
                  if (showQueue) {
                    setShowQueue(false)
                  }
                  setShowLyricsModal(!showLyricsModal)
                }}
                onAnimationEnd={() => {
                  if (webLyricsLookup === 'notFound') setWebLyricsLookup('hidden')
                }}
                aria-label={
                  showLyricsModal ? 'Show album art'
                    : lyricsButtonState === 'searching' ? 'Searching for lyrics'
                      : lyricsButtonState === 'disabled' ? 'Search for lyrics online'
                        : 'Show lyrics'
                }
                aria-busy={lyricsButtonState === 'searching'}
                className={`transition-colors p-2 rounded-full ${
                  lyricsButtonState === 'enabled'
                    ? 'hover:bg-white/10 text-white'
                    : lyricsButtonState === 'disabled'
                      ? 'hover:bg-white/10 text-white/30'
                      : lyricsButtonState === 'searching'
                        ? 'text-white/60 cursor-default'
                        : lyricsButtonState === 'notFound'
                          ? 'text-white/30 shake-no-fade-out cursor-default'
                          : 'hidden'
                }`}
              >
                {showLyricsModal ? (
                  <SquarePlay className="w-6 h-6" />
                ) : lyricsButtonState === 'searching' ? (
                  <Loader2 className="w-6 h-6 animate-spin" />
                ) : (
                  <MicVocal className="w-6 h-6" />
                )}
              </button>
              {/* Queue/Player toggle button - below xl */}
              <button
                onClick={() => {
                  if (!showQueue) {
                    // Opening queue - close lyrics modal
                    setShowLyricsModal(false)
                  }
                  setShowQueue(!showQueue)
                }}
                aria-label={showQueue ? 'Show player' : 'Show queue'}
                className="text-white hover:bg-white/10 rounded-full transition-colors p-2 xl:hidden"
              >
                {showQueue ? (
                  <SquarePlay className="w-6 h-6" />
                ) : (
                  <ListVideo className="w-6 h-6" />
                )}
              </button>
              {/* Queue button for xl screens - opens sidebar */}
              {!isQueueSidebarOpen && (
                <button
                  onClick={toggleQueueSidebar}
                  aria-label="Open queue sidebar"
                  className="text-white hover:bg-white/10 rounded-full transition-colors p-2 hidden xl:block"
                >
                  <ListVideo className="w-6 h-6" />
                </button>
              )}
            </div>
          </div>

          {/* Mobile queue view - only shown below xl */}
          {showQueue && (
            <div className="flex-1 bg-zinc-900 relative z-10 xl:hidden">
              <QueueView
                onClose={() => setShowQueue(false)}
                onNavigateFromContextMenu={() => {
                  // When navigating from the queue's context menu (e.g. to album/artist/genre),
                  // close the full-screen player modal so the destination page is visible.
                  handleClose()
                }}
              />
            </div>
          )}

          {/* Player content - always shown on xl, or when queue is not shown */}
          <div className={`flex-1 flex-col min-h-0 max-w-[768px] lg:max-w-[864px] mx-auto w-full relative ${showQueue ? 'hidden xl:flex' : 'flex'}`} style={{ paddingBottom: `env(safe-area-inset-bottom)` }}>
            {/* Album art and info - invisible when lyrics are shown (keeps space) */}
            <div className={`flex-1 overflow-hidden min-h-0 flex items-center justify-center ${showLyricsModal ? 'invisible' : ''}`}>
              <div className="w-full flex flex-col items-center px-4 sm:px-8 md:pr-0">
                <div className="w-full flex flex-col items-center landscape:flex-row landscape:items-center landscape:gap-8">
                  <div className="landscape:order-1 landscape:flex-shrink-0">
                    <div
                      className={`rounded overflow-hidden mb-4 lg:mb-8 ${!imageError ? 'bg-zinc-900 shadow-2xl' : ''}`}
                      style={{
                        width: 'clamp(224px, min(70vw, 50vh), 480px)',
                        height: 'clamp(224px, min(70vw, 50vh), 480px)',
                        maxWidth: '100%'
                      }}
                    >
                      {imageError ? (
                        <div className="w-full h-full rounded-full overflow-hidden flex items-center justify-center relative">
                          <img
                            src={vinylImage}
                            alt="Vinyl record"
                            className="w-full h-full object-cover"
                            onError={(e) => {
                              logger.error('Failed to load vinyl image')
                              e.currentTarget.style.display = 'none'
                            }}
                          />
                        </div>
                      ) : (
                        <PlayerArtwork
                          src={jellyfinClient.getAlbumArtUrl(displayTrack.AlbumId || displayTrack.Id)}
                          alt={displayTrack.Name}
                          onError={() => setImageError(true)}
                        />
                      )}
                    </div>
                  </div>
                  <div className="text-center landscape:text-left w-full landscape:order-2 landscape:flex-1 landscape:max-w-xs">
                    <h3 className="text-xl sm:text-2xl font-bold mb-2">{getDisplayName()}</h3>
                    {getArtistName() && (
                      <button
                        onClick={() => {
                          const artistId = displayTrack.ArtistItems?.[0]?.Id
                          if (artistId) {
                            onClose()
                            navigate(`/artist/${artistId}`)
                          }
                        }}
                        className="flex items-center justify-start landscape:justify-start gap-2 text-white/70 text-base sm:text-lg hover:text-[var(--accent-color)] transition-colors mx-auto landscape:mx-0 landscape:text-left max-w-full min-w-0"
                      >
                        <User className="w-4 h-4 text-white/50 flex-shrink-0" />
                        <span className="break-words min-w-0">{getArtistName()}</span>
                      </button>
                    )}
                    {hasAlbum && (
                      <button
                        onClick={() => {
                          onClose()
                          navigate(`/album/${displayTrack.AlbumId}`)
                        }}
                        className="flex items-center justify-start landscape:justify-start gap-2 text-white/70 text-base sm:text-lg hover:text-[var(--accent-color)] transition-colors mx-auto landscape:mx-0 landscape:text-left mt-1 max-w-full min-w-0"
                      >
                        <Disc className="w-4 h-4 text-white/50 flex-shrink-0" />
                        <span className="break-words min-w-0">{displayTrack.Album}</span>
                      </button>
                    )}
                  </div>
                </div>
              </div>
            </div>

            <div
              className="pt-2 space-y-6 flex-shrink-0 mt-4 sm:mt-0 max-w-[768px] lg:max-w-[864px] mx-auto w-full"
              style={{ paddingBottom: `1.5rem` }}
            >
              <div className="space-y-3 px-4 w-full">
                <div className="max-w-[768px] lg:max-w-[864px] mx-auto">
                  <div
                    ref={progressRef}
                    className="h-2 bg-white/10 rounded-full cursor-pointer w-full select-none overflow-hidden"
                    onClick={handleProgressClick}
                    onMouseDown={handleProgressMouseDown}
                    onMouseUp={handleProgressMouseUp}
                    onMouseLeave={handleProgressMouseUp}
                    onTouchStart={handleProgressTouchStart}
                    onTouchMove={handleProgressTouchMove}
                    onTouchEnd={handleProgressTouchEnd}
                  >
                    <div
                      className="h-full bg-[var(--accent-fill)] transition-all"
                      style={{
                        width: `${progressPercent}%`,
                        borderTopLeftRadius: '9999px',
                        borderBottomLeftRadius: '9999px',
                        borderTopRightRadius: progressPercent >= 100 ? '9999px' : '0',
                        borderBottomRightRadius: progressPercent >= 100 ? '9999px' : '0'
                      }}
                    />
                  </div>
                  <div className="flex justify-between text-xs text-white/70 mt-2 tabular-nums">
                    <span>{formatTime(currentTime)}</span>
                    <span>{formatTime(duration)}</span>
                  </div>
                </div>
              </div>

              <div className="flex items-center justify-center gap-8 px-6 relative">
                <button
                  onClick={toggleShuffle}
                  aria-label={shuffle ? 'Disable shuffle' : 'Enable shuffle'}
                  className={`w-10 h-10 flex items-center justify-center rounded-full transition-colors ${shuffle ? 'text-[var(--accent-color)]' : 'text-white/70 hover:text-white'
                    }`}
                >
                  <Shuffle className="w-6 h-6" />
                </button>

                <button
                  onClick={previous}
                  disabled={!hasPrevious}
                  aria-label="Previous track"
                  className={`w-12 h-12 flex-shrink-0 aspect-square flex items-center justify-center rounded-full transition-colors ${hasPrevious
                    ? 'text-white hover:bg-white/5 active:bg-white/5'
                    : 'text-white/30 cursor-not-allowed'
                    }`}
                >
                  <SkipBack className="w-8 h-8" />
                </button>

                <button
                  onClick={() => {
                    if (currentTrack) {
                      togglePlayPause()
                    } else if (displayTrack) {
                      // Resume last played track
                      playTrack(displayTrack)
                    }
                  }}
                  aria-label={isPlaying && currentTrack ? 'Pause' : 'Play'}
                  className="w-16 h-16 flex items-center justify-center rounded-full transition-colors aspect-square bg-[var(--accent-fill)] text-white hover:opacity-90"
                >
                  {isPlaying && currentTrack ? (
                    <Pause className="w-8 h-8" />
                  ) : (
                    <Play className="w-8 h-8" />
                  )}
                </button>

                {/* Next button hidden on <768px screens */}
                <button
                  onClick={next}
                  disabled={!hasNext}
                  aria-label="Next track"
                  className={`w-12 h-12 flex-shrink-0 aspect-square flex items-center justify-center rounded-full transition-colors ${hasNext
                    ? 'text-white hover:bg-white/5 active:bg-white/5'
                    : 'text-white/30 cursor-not-allowed'
                    }`}
                >
                  <SkipForward className="w-8 h-8" />
                </button>

                <button
                  onClick={toggleRepeat}
                  aria-label={repeat === 'off' ? 'Enable repeat' : repeat === 'all' ? 'Repeat one' : 'Disable repeat'}
                  className={`w-10 h-10 flex items-center justify-center rounded-full transition-colors ${repeat !== 'off' ? 'text-[var(--accent-color)]' : 'text-white/70 hover:text-white'
                    }`}
                >
                  {repeat === 'one' ? (
                    <Repeat1 className="w-6 h-6" />
                  ) : (
                    <Repeat className="w-6 h-6" />
                  )}
                </button>

                {/* Vocal level control while lyrics are shown, mirroring the volume control */}
                {/* Not while controlling another device: it processes this device's audio */}
                {showLyricsModal && isVocalRemoverSupported() && !isRemote && (
                  <div className="absolute left-0 top-1/2 -translate-y-1/2 hidden md:flex items-center">
                    <VocalVolumeControl />
                  </div>
                )}

                {/* Volume control on 768px+, horizontal variant on the right */}
                <div className="absolute right-0 top-1/2 -translate-y-1/2 hidden md:flex">
                  {!isIOS() && !isRemote && <VolumeControl variant="horizontal" />}
                </div>
              </div>
            </div>
          </div>

          {showLyricsModal && (
            <LyricsModal />
          )}
          {showVolumePopover && volumePopoverPosition && !isIOS() && !isRemote && (
            <VolumeControl
              variant="vertical"
              onClose={() => setShowVolumePopover(false)}
              popoverPosition={volumePopoverPosition}
              popoverDirection={volumePopoverDirection}
            />
          )}
        </div>

        {/* XL Queue Sidebar - full height, always rendered on xl for smooth animation */}
        <div
          className="hidden xl:flex flex-col flex-shrink-0 relative z-10 transition-[width] duration-300 ease-out overflow-hidden"
          style={{ width: isQueueSidebarOpen ? 'var(--sidebar-width)' : '0px' }}
        >
          <div
            className="flex flex-col h-full flex-shrink-0"
            style={{ width: 'var(--sidebar-width)' }}
          >
            <QueueSidebarPanel
              isOpen={isQueueSidebarOpen}
              onClose={toggleQueueSidebar}
              onNavigateFromContextMenu={handleClose}
              contentPaddingBottom="2rem"
            />
          </div>
        </div>
      </div>
      <PlaylistPicker
        isOpen={playlistPickerOpen}
        onClose={() => setPlaylistPickerOpen(false)}
        itemIds={songs.map(s => s.Id)}
      />
      <SleepTimerPicker
        isOpen={sleepTimerPickerOpen}
        onClose={() => setSleepTimerPickerOpen(false)}
      />
    </>
  )
}
