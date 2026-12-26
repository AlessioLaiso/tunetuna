import { useRef, useEffect, useState, useCallback, type ReactNode } from 'react'
import { useContextMenu } from '../../hooks/useContextMenu'
import { useSelectable } from '../../hooks/useSelectable'
import { useSelectionStore } from '../../stores/selectionStore'
import SelectionCheckbox from './SelectionCheckbox'
import { createPortal } from 'react-dom'
import { Guitar, Calendar, ListEnd, Globe, Smile, Piano, Tag, Metronome, Music, ListMusic, X } from 'lucide-react'
import SearchInput from './SearchInput'
import SearchArtistItem from './SearchArtistItem'
import AlbumCard from '../albums/AlbumCard'
import ContextMenu from './ContextMenu'
import Image from './Image'
import { formatDuration } from '../../utils/formatting'
import { jellyfinClient } from '../../api/jellyfin'
import type { BaseItemDto, GroupingCategory } from '../../api/types'
import type { LucideIcon } from 'lucide-react'
import { SurfaceBackdrop } from '../layout/AppBackground'
import { useAppBackgroundActive } from '../../hooks/useAppBackground'
import { SkeletonRows } from './Skeleton'

// Section configuration for customizing which sections appear and in what order
export type SearchSectionType = 'artists' | 'albums' | 'songs' | 'playlists'

export interface SearchSectionConfig {
  type: SearchSectionType
  limit?: number // undefined means no limit
}

export interface SearchResults {
  artists: BaseItemDto[]
  albums: BaseItemDto[]
  songs: BaseItemDto[]
  playlists?: BaseItemDto[]
}

export interface FilterConfig {
  showGenreFilter: boolean
  showYearFilter: boolean
  showGroupingFilters: boolean
  showBpmFilter?: boolean
}

export interface FilterState {
  selectedGenres: string[]
  yearRange: { min: number | null; max: number | null }
  bpmRange?: { min: number | null; max: number | null }
  selectedGroupings: Record<string, string[]>
}

interface SearchOverlayProps {
  isOpen: boolean
  onClose: () => void
  title?: string
  searchQuery: string
  onSearchChange: (query: string) => void
  onClearSearch: () => void
  isLoading: boolean
  results: SearchResults | null
  sections: SearchSectionConfig[]
  filterConfig: FilterConfig
  filterState: FilterState
  onOpenFilterSheet: (type: 'genre' | 'year' | 'bpm') => void
  // Grouping filter props
  groupingCategories?: GroupingCategory[]
  onOpenGroupingFilterSheet?: (category: GroupingCategory) => void
  onArtistClick: (id: string) => void
  onAlbumClick: (id: string) => void
  /** `songList` is the full list of song results, so a row can queue them all. */
  onSongClick: (song: BaseItemDto, songList: BaseItemDto[]) => void
  onPlaylistClick: (id: string) => void
  onAddSongsToQueue: () => void
  isQueueSidebarOpen?: boolean
  // Desktop search input ref for auto-focus
  desktopSearchInputRef?: React.RefObject<HTMLInputElement | null>
  // Mobile search input ref for auto-focus
  mobileSearchInputRef?: React.RefObject<HTMLInputElement | null>
}

/** Rows rendered at first, and added each time the end comes near */
const RESULTS_PAGE_SIZE = 60

/**
 * Renders a long result list a page at a time. A broad query can match
 * thousands of songs, and the overlay renders its desktop and mobile layouts
 * side by side, so rendering everything would stall typing. More rows are
 * added as the end of the list nears the bottom of the scroll area; the
 * hidden layout never scrolls, so it stays at one page.
 */
function ProgressiveList<T>({ items, children }: { items: T[]; children: (visible: T[]) => ReactNode }) {
  const [count, setCount] = useState(RESULTS_PAGE_SIZE)
  const [shownItems, setShownItems] = useState(items)
  const sentinelRef = useRef<HTMLDivElement>(null)

  // New results start from the first page again. Reset during render (not in
  // an effect) so a new list never renders at the previous, longer length.
  if (shownItems !== items) {
    setShownItems(items)
    setCount(RESULTS_PAGE_SIZE)
  }

  const hasMore = count < items.length
  useEffect(() => {
    const sentinel = sentinelRef.current
    if (!sentinel || !hasMore) return
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some(e => e.isIntersecting)) setCount(c => c + RESULTS_PAGE_SIZE)
      },
      // Observe within the overlay's own scroll area, a screen ahead of time
      { root: sentinel.closest('.overflow-y-auto'), rootMargin: '0px 0px 800px 0px' }
    )
    observer.observe(sentinel)
    return () => observer.disconnect()
  }, [hasMore, count])

  return (
    <>
      {children(hasMore ? items.slice(0, count) : items)}
      {hasMore && <div ref={sentinelRef} aria-hidden="true" className="h-px" />}
    </>
  )
}

// Memoized album item component
// SearchAlbumItem removed - using shared AlbumCard component instead

// Memoized song item component
interface SearchSongItemProps {
  song: BaseItemDto
  onClick: (song: BaseItemDto) => void
  onArtistClick: (id: string) => void
  onContextMenu: (item: BaseItemDto, type: 'song', mode: 'mobile' | 'desktop', position?: { x: number; y: number }) => void
  contextMenuItemId: string | null
  showImage?: boolean
}

function SearchSongItem({ song, onClick, onArtistClick, onContextMenu, contextMenuItemId, showImage = true }: SearchSongItemProps) {
  const isThisItemMenuOpen = contextMenuItemId === song.Id

  const externalHandler = useCallback((item: BaseItemDto, mode: 'mobile' | 'desktop', position?: { x: number; y: number }) => {
    onContextMenu(item, 'song', mode, position)
  }, [onContextMenu])

  const { handleContextMenu, longPressHandlers, shouldSuppressClick } = useContextMenu({
    item: song,
    onContextMenu: externalHandler,
  })
  const selection = useSelectable('song', song)

  return (
    <button
      onClick={(e) => {
        if (isThisItemMenuOpen || shouldSuppressClick()) {
          e.preventDefault()
          e.stopPropagation()
          return
        }
        onClick(song)
      }}
      onContextMenu={handleContextMenu}
      className={`w-full flex items-center gap-3 hover:bg-white/10 transition-colors group px-4 py-3 ${isThisItemMenuOpen ? 'bg-white/10' : ''} ${selection.rowClass}`}
      {...longPressHandlers}
      {...selection.selectionProps}
    >
      {showImage && (
        <div className="relative w-12 h-12 rounded-sm overflow-hidden flex-shrink-0 bg-white/10 self-center">
          <Image
            src={jellyfinClient.getAlbumArtUrl(song.AlbumId || song.Id, 96)}
            alt={song.Name}
            className="w-full h-full object-cover"
            showOutline={true}
            rounded="rounded-sm"
            fallbackIcon={Music}
          />
          <SelectionCheckbox selection={selection} />
        </div>
      )}
      <div className="flex-1 min-w-0 text-left">
        <div className="text-sm font-medium text-white truncate group-hover:text-[var(--accent-color)] transition-colors">
          {song.Name}
        </div>
        <div className="text-xs text-white/60 truncate">
          {song.ArtistItems?.[0]?.Id ? (
            <span
              className="clickable-text"
              onMouseDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation()
                onArtistClick(song.ArtistItems![0].Id)
              }}
            >
              {song.ArtistItems[0].Name || song.AlbumArtist || 'Unknown artist'}
            </span>
          ) : (
            song.AlbumArtist || 'Unknown artist'
          )}
        </div>
      </div>
      {song.RunTimeTicks && (
        <div className="text-xs text-white/45 flex-shrink-0">
          {formatDuration(song.RunTimeTicks)}
        </div>
      )}
    </button>
  )
}

// Playlist item component
interface PlaylistItemProps {
  playlist: BaseItemDto
  onClick: (id: string) => void
  onContextMenu: (item: BaseItemDto, type: 'playlist', mode: 'mobile' | 'desktop', position?: { x: number; y: number }) => void
}

function SearchPlaylistItem({ playlist, onClick, onContextMenu }: PlaylistItemProps) {
  const externalHandler = useCallback((item: BaseItemDto, mode: 'mobile' | 'desktop', position?: { x: number; y: number }) => {
    onContextMenu(item, 'playlist', mode, position)
  }, [onContextMenu])

  const { handleContextMenu, longPressHandlers, shouldSuppressClick } = useContextMenu({
    item: playlist,
    onContextMenu: externalHandler,
  })
  const selection = useSelectable('song', null)

  return (
    <button
      onClick={() => {
        if (shouldSuppressClick()) return
        onClick(playlist.Id)
      }}
      onContextMenu={handleContextMenu}
      className={`w-full flex items-center gap-3 hover:bg-white/10 transition-colors group px-4 py-3 ${selection.rowClass}`}
      {...longPressHandlers}
      {...selection.selectionProps}
    >
      <div className="w-12 h-12 rounded-sm overflow-hidden flex-shrink-0 bg-white/10 self-center">
        <Image
          src={jellyfinClient.getAlbumArtUrl(playlist.Id, 96)}
          alt={playlist.Name}
          className="w-full h-full object-cover"
          showOutline={true}
          rounded="rounded-sm"
          fallbackIcon={ListMusic}
        />
      </div>
      <div className="flex-1 min-w-0 text-left">
        <div className="text-sm font-medium text-white truncate group-hover:text-[var(--accent-color)] transition-colors">
          {playlist.Name}
        </div>
        <div className="text-xs text-white/60 truncate">
          {playlist.ChildCount ? `${playlist.ChildCount} tracks` : 'Playlist'}
        </div>
      </div>
    </button>
  )
}

// Icon mapping for grouping categories
const getGroupingIcon = (categoryKey: string): LucideIcon => {
  switch (categoryKey.toLowerCase()) {
    case 'language': return Globe
    case 'mood': return Smile
    case 'instrumental': return Piano
    default: return Tag
  }
}

export default function SearchOverlay({
  isOpen,
  onClose,
  title = 'Search',
  searchQuery,
  onSearchChange,
  onClearSearch,
  isLoading,
  results,
  sections,
  filterConfig,
  filterState,
  onOpenFilterSheet,
  groupingCategories = [],
  onOpenGroupingFilterSheet,
  onArtistClick,
  onAlbumClick,
  onSongClick,
  onPlaylistClick,
  onAddSongsToQueue,
  isQueueSidebarOpen = false,
  desktopSearchInputRef,
  mobileSearchInputRef,
}: SearchOverlayProps) {
  const internalDesktopRef = useRef<HTMLInputElement>(null)
  const internalMobileRef = useRef<HTMLInputElement>(null)
  const desktopInputRef = desktopSearchInputRef || internalDesktopRef
  const mobileInputRef = mobileSearchInputRef || internalMobileRef

  // Animation state for backdrop fade
  const [isVisible, setIsVisible] = useState(false)
  const hasAppBackground = useAppBackgroundActive()
  // The fullscreen overlay paints the app background itself, so its inner surfaces stay clear
  const mobileSurfaceBg = hasAppBackground ? '' : 'bg-black'
  const [shouldRender, setShouldRender] = useState(false)

  // Handle open/close with animation
  useEffect(() => {
    if (isOpen) {
      setShouldRender(true)
      // Small delay to ensure DOM is ready before starting animation
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          setIsVisible(true)
        })
      })
    } else {
      setIsVisible(false)
      // Wait for animation to complete before unmounting
      const timer = setTimeout(() => {
        setShouldRender(false)
      }, 200) // Match transition duration
      return () => clearTimeout(timer)
    }
  }, [isOpen])

  // Search results are a separate view from the page, so a selection doesn't carry over
  useEffect(() => {
    if (!isOpen) return
    const { clear, setOverlayOpen } = useSelectionStore.getState()
    clear()
    setOverlayOpen(true)
    return () => {
      clear()
      setOverlayOpen(false)
    }
  }, [isOpen])

  // Context menu state
  const [contextMenuOpen, setContextMenuOpen] = useState(false)
  const [contextMenuMode, setContextMenuMode] = useState<'mobile' | 'desktop'>('mobile')
  const [contextMenuPosition, setContextMenuPosition] = useState<{ x: number; y: number } | null>(null)
  const [contextMenuItem, setContextMenuItem] = useState<BaseItemDto | null>(null)
  const [contextMenuItemType, setContextMenuItemType] = useState<'artist' | 'album' | 'song' | 'playlist' | null>(null)

  const openContextMenu = (
    item: BaseItemDto,
    type: 'artist' | 'album' | 'song' | 'playlist',
    mode: 'mobile' | 'desktop',
    position?: { x: number; y: number }
  ) => {
    setContextMenuItem(item)
    setContextMenuItemType(type)
    setContextMenuMode(mode)
    setContextMenuPosition(position || null)
    setContextMenuOpen(true)
  }

  // Focus search input when overlay opens
  useEffect(() => {
    if (isOpen) {
      const isDesktop = window.matchMedia('(hover: hover) and (pointer: fine) and (min-width: 1024px)').matches
      if (isDesktop) {
        desktopInputRef.current?.focus()
      } else {
        mobileInputRef.current?.focus()
      }
    }
  }, [isOpen, desktopInputRef, mobileInputRef])

  // Handle Escape key
  useEffect(() => {
    if (!isOpen) return

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        // Leaves select mode first
        const selection = useSelectionStore.getState()
        if (selection.active) {
          selection.clear()
          return
        }
        onClose()
      }
    }

    window.addEventListener('keydown', handleKeyDown, true)
    return () => window.removeEventListener('keydown', handleKeyDown, true)
  }, [isOpen, onClose])

  const hasFilters = filterConfig.showGenreFilter || filterConfig.showYearFilter || filterConfig.showBpmFilter || (filterConfig.showGroupingFilters && groupingCategories.length > 0)
  const hasResults = results && (
    results.artists.length > 0 ||
    results.albums.length > 0 ||
    results.songs.length > 0 ||
    (results.playlists && results.playlists.length > 0)
  )

  // Render a section based on config
  const renderSection = (config: SearchSectionConfig, isMobile: boolean) => {
    if (!results) return null

    const { type, limit } = config
    const marginClass = isMobile ? '' : '-mx-4'
    const paddingClass = isMobile ? 'pl-2 pr-4' : ''

    switch (type) {
      case 'artists': {
        const items = limit ? results.artists.slice(0, limit) : results.artists
        if (items.length === 0) return null
        return (
          <div key="artists">
            <h2 className={`text-xl font-bold text-white mb-4 ${paddingClass}`}>Artists</h2>
            <div className={`space-y-0 ${marginClass}`}>
              <ProgressiveList items={items}>
                {(visible) => visible.map((artist) => (
                  <SearchArtistItem
                    key={artist.Id}
                    artist={artist}
                    onClick={onArtistClick}
                    onContextMenu={openContextMenu}
                    contextMenuItemId={contextMenuItem?.Id || null}
                  />
                ))}
              </ProgressiveList>
            </div>
          </div>
        )
      }

      case 'albums': {
        const items = limit ? results.albums.slice(0, limit) : results.albums
        if (items.length === 0) return null
        return (
          <div key="albums" className={isMobile ? paddingClass : ''}>
            <h2 className="text-xl font-bold text-white mb-4">Albums</h2>
            <div className="grid grid-cols-3 md:grid-cols-4 gap-4">
              <ProgressiveList items={items}>
                {(visible) => visible.map((album) => (
                  <AlbumCard
                    key={album.Id}
                    album={album}
                    onNavigate={onAlbumClick}
                    onArtistClick={onArtistClick}
                    onContextMenu={openContextMenu}
                    contextMenuItemId={contextMenuItem?.Id || null}
                  />
                ))}
              </ProgressiveList>
            </div>
          </div>
        )
      }

      case 'songs': {
        if (results.songs.length === 0) return null
        return (
          <div key="songs">
            <div className={`flex items-center justify-between mb-4 ${paddingClass}`}>
              <h2 className="text-xl font-bold text-white">Songs</h2>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={onAddSongsToQueue}
                  className="w-10 h-10 flex items-center justify-center text-white hover:bg-white/10 rounded-lg transition-colors"
                  aria-label="Add all songs to queue"
                >
                  <ListEnd className="w-5 h-5" />
                </button>
              </div>
            </div>
            <div className={`space-y-0 ${marginClass}`}>
              <ProgressiveList items={results.songs}>
                {(visible) => visible.map((song) => (
                  <SearchSongItem
                    key={song.Id}
                    song={song}
                    // The queue is every result, not just the rendered ones
                    onClick={(clicked) => onSongClick(clicked, results.songs)}
                    onArtistClick={onArtistClick}
                    onContextMenu={openContextMenu}
                    contextMenuItemId={contextMenuItem?.Id || null}
                    showImage
                  />
                ))}
              </ProgressiveList>
            </div>
          </div>
        )
      }

      case 'playlists': {
        const items = results.playlists
        if (!items || items.length === 0) return null
        return (
          <div key="playlists">
            <h2 className={`text-xl font-bold text-white mb-4 ${paddingClass}`}>Playlists</h2>
            <div className={`space-y-0 ${marginClass}`}>
              <ProgressiveList items={items}>
                {(visible) => visible.map((playlist) => (
                  <SearchPlaylistItem
                    key={playlist.Id}
                    playlist={playlist}
                    onClick={onPlaylistClick}
                    onContextMenu={openContextMenu}
                  />
                ))}
              </ProgressiveList>
            </div>
          </div>
        )
      }

      default:
        return null
    }
  }

  // Render filter buttons
  const renderFilters = () => {
    if (!hasFilters) return null

    return (
      <>
        {filterConfig.showGenreFilter && (
          <button
            onClick={() => { (document.activeElement as HTMLElement)?.blur(); onOpenFilterSheet('genre'); }}
            className={`flex items-center gap-2 px-3 py-2 rounded-lg transition-colors ${
              filterState.selectedGenres.length > 0
                ? 'bg-[var(--accent-fill)] text-white'
                : 'bg-white/10 text-white hover:bg-white/20'
            }`}
            aria-label="Filter by genre"
          >
            <Guitar className="w-4 h-4" />
            <span className="text-sm font-medium">Genre</span>
          </button>
        )}
        {filterConfig.showYearFilter && (
          <button
            onClick={() => { (document.activeElement as HTMLElement)?.blur(); onOpenFilterSheet('year') }}
            className={`flex items-center gap-2 px-3 py-2 rounded-lg transition-colors ${
              filterState.yearRange.min !== null || filterState.yearRange.max !== null
                ? 'bg-[var(--accent-fill)] text-white'
                : 'bg-white/10 text-white hover:bg-white/20'
            }`}
            aria-label="Filter by year"
          >
            <Calendar className="w-4 h-4" />
            <span className="text-sm font-medium">Year</span>
          </button>
        )}
        {filterConfig.showBpmFilter && (
          <button
            onClick={() => { (document.activeElement as HTMLElement)?.blur(); onOpenFilterSheet('bpm') }}
            className={`flex items-center gap-2 px-3 py-2 rounded-lg transition-colors ${
              filterState.bpmRange?.min !== null || filterState.bpmRange?.max !== null
                ? 'bg-[var(--accent-fill)] text-white'
                : 'bg-white/10 text-white hover:bg-white/20'
            }`}
            aria-label="Filter by BPM"
          >
            <Metronome className="w-4 h-4" />
            <span className="text-sm font-medium">BPM</span>
          </button>
        )}
        {filterConfig.showGroupingFilters && groupingCategories.map(category => {
          const Icon = getGroupingIcon(category.key)
          const hasSelection = (filterState.selectedGroupings[category.key]?.length || 0) > 0
          return (
            <button
              key={category.key}
              onClick={() => { (document.activeElement as HTMLElement)?.blur(); onOpenGroupingFilterSheet?.(category) }}
              className={`flex items-center gap-2 px-3 py-2 rounded-lg transition-colors ${
                hasSelection
                  ? 'bg-[var(--accent-fill)] text-white'
                  : 'bg-white/10 text-white hover:bg-white/20'
              }`}
              aria-label={`Filter by ${category.name}`}
            >
              <Icon className="w-4 h-4" />
              <span className="text-sm font-medium">{category.name}</span>
            </button>
          )
        })}
      </>
    )
  }

  // Render loading state
  const renderLoading = () => <SkeletonRows count={6} />

  // Render no results
  const renderNoResults = () => (
    <div className="flex flex-col items-center justify-center py-16 text-white/60">
      <div className="text-lg mb-2">No results found</div>
      <div className="text-sm">Try a different search term</div>
    </div>
  )

  // Render results content
  const renderContent = (isMobile: boolean) => {
    if (isLoading) return renderLoading()
    if (!results) return <div className="flex flex-col items-center justify-center py-16 text-white/60" />
    if (!hasResults) return renderNoResults()

    return (
      <div className="space-y-8">
        {sections.map((config) => renderSection(config, isMobile))}
      </div>
    )
  }

  if (!shouldRender) return null

  return createPortal(
    <>
      {/* Backdrop for desktop dropdown mode - click to close */}
      <div
        className={`hidden [@media((hover:hover)_and_(pointer:fine)_and_(min-width:1024px))]:block fixed inset-0 z-[9998] bg-black/50 transition-opacity duration-200 ${isVisible ? 'opacity-100' : 'opacity-0'}`}
        onClick={onClose}
      />

      {/* Desktop: positioning wrapper */}
      <div
        className={`hidden [@media((hover:hover)_and_(pointer:fine)_and_(min-width:1024px))]:flex fixed top-0 left-0 right-0 lg:left-16 z-[9999] justify-center pointer-events-none ${isQueueSidebarOpen ? 'sidebar-open-right-offset' : ''}`}
        // Sit below the status bars instead of being covered by them
        style={{ top: 'var(--header-offset, 0px)' }}
      >
        <div className="w-full max-w-page max-h-[80vh] bg-zinc-900 rounded-b-xl shadow-2xl pointer-events-auto border-l border-r border-b border-white/15 flex flex-col overflow-hidden">
          {/* Desktop header - sticky */}
          <div className="sticky top-0 bg-zinc-900 z-10 px-4 pt-4 pb-4 border-b border-white/15 flex-shrink-0">
            <div className="flex items-center justify-between mb-3">
              <div className="text-lg font-semibold text-white">{title}</div>
              <button
                onClick={onClose}
                className="p-1.5 text-white hover:bg-white/15 rounded-lg transition-colors"
                aria-label="Close search"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <SearchInput
              ref={desktopInputRef}
              value={searchQuery}
              onChange={onSearchChange}
              placeholder="Search for artists, albums, songs..."
              showClearButton={searchQuery.trim().length > 0}
              onClear={onClearSearch}
              autoFocus
            />
          </div>

          {/* Desktop filters and results - scrollable */}
          <div className="overflow-y-auto flex-1 px-4 pb-8">
            {/* Filters */}
            {hasFilters && (
              <div className="flex flex-wrap items-center gap-3 pt-3 pb-4 mb-4">
                {renderFilters()}
              </div>
            )}

            {/* Desktop search results */}
            {renderContent(false)}
          </div>
        </div>
      </div>

      {/* Mobile: fullscreen */}
      {/* Padded (not offset) by the status bars, so the header, filters and results all move together */}
      <div
        className="fixed inset-0 bg-black z-[9999] flex flex-col m-0 [@media((hover:hover)_and_(pointer:fine)_and_(min-width:1024px))]:hidden"
        style={{ paddingTop: 'calc(var(--header-offset, 0px) + env(safe-area-inset-top))' }}
      >
        <SurfaceBackdrop />
        {/* Fixed overlay to hide content behind status bar */}
        <div
          className={`fixed top-0 left-0 right-0 ${mobileSurfaceBg} z-50 pointer-events-none`}
          style={{ height: `env(safe-area-inset-top)`, top: `var(--header-offset, 0px)` }}
        />

        {/* Sticky search header with close button */}
        <div className={`relative flex-shrink-0 ${mobileSurfaceBg} z-10 w-full m-0`}>
          <div className="max-w-page mx-auto w-full">
            <div className="flex items-center gap-3 pl-2 pr-4 pt-4 pb-4">
              <div className="flex-1">
                <SearchInput
                  ref={mobileInputRef}
                  value={searchQuery}
                  onChange={onSearchChange}
                  showClearButton={searchQuery.trim().length > 0}
                  onClear={onClearSearch}
                  autoFocus
                />
              </div>
              <button
                onClick={onClose}
                className="p-2 text-white hover:text-white/80 transition-colors flex-shrink-0"
                aria-label="Close search"
              >
                <X className="w-6 h-6" />
              </button>
            </div>
          </div>
        </div>

        {/* Scrollable content area */}
        <div className="overflow-y-auto flex-1">
          <div className="max-w-page mx-auto w-full">
            {/* Filter icons - scrolls below header */}
            {hasFilters && (
              <div className={`${mobileSurfaceBg} pt-3 pb-4`}>
                <div className="flex flex-wrap items-center gap-3 max-[380px]:gap-2 pl-2 pr-4">
                  {renderFilters()}
                </div>
              </div>
            )}

            {/* Search results */}
            <div className="pb-32 pt-4">
              {renderContent(true)}
            </div>
          </div>
        </div>
      </div>

      <ContextMenu
        item={contextMenuItem}
        itemType={contextMenuItemType}
        isOpen={contextMenuOpen}
        onClose={() => {
          setContextMenuOpen(false)
          setContextMenuItem(null)
          setContextMenuItemType(null)
        }}
        zIndex={999999}
        mode={contextMenuMode}
        position={contextMenuPosition || undefined}
      />
    </>,
    document.body
  )
}
