import { useEffect, useMemo, useState, useCallback, useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import { ArrowUpDown, ChevronDown, Settings, Play, Shuffle, ListStart, ListEnd, ListPlus, BarChart3, ExternalLink, Grid3X3, GalleryVerticalEnd } from 'lucide-react'
import { useCollectionStore, type CollectionSortMode } from '../../stores/collectionStore'
import { useSettingsStore } from '../../stores/settingsStore'
import { usePlayerStore } from '../../stores/playerStore'
import { useShallow } from 'zustand/react/shallow'
import { useStatsStore } from '../../stores/statsStore'
import { useToastStore } from '../../stores/toastStore'
import { useLibraryLookup } from '../../hooks/useLibraryLookup'
import { cleanDiscogsArtistName } from '../../api/discogs'
import type { DiscogsRelease } from '../../api/discogs'
import type { BaseItemDto } from '../../api/types'
import ResponsiveModal from '../shared/ResponsiveModal'
import PlaylistPicker from '../playlists/PlaylistPicker'
import Image from '../shared/Image'
import Pagination from '../shared/Pagination'
import CoverflowView, { CoverflowSkeleton } from './CoverflowView'
import { useAppBackgroundActive } from '../../hooks/useAppBackground'
import { SkeletonCardGrid } from '../shared/Skeleton'

const ITEMS_PER_PAGE = 84

const HEADER_FADE = 'linear-gradient(rgb(var(--c-bg)) 0%, rgb(var(--c-bg) / 0.65) 50%, rgb(var(--c-bg) / 0) 100%)'

export default function CollectionPage() {
  const hasAppBackground = useAppBackgroundActive()
  const navigate = useNavigate()
  const { releases, isLoading, error, loadingProgress, formats, fetchCollection, sortMode, setSortMode, viewMode, setViewMode } = useCollectionStore()
  const { discogsToken, statsTrackingEnabled } = useSettingsStore()
  const isQueueSidebarOpen = usePlayerStore(state => state.isQueueSidebarOpen)
  const [formatFilter, setFormatFilter] = useState<string | null>(null)
  const [coverflowIndex, setCoverflowIndex] = useState(0)
  const [gridPage, setGridPage] = useState(0)

  // Context menu state for collection items
  const [menuOpen, setMenuOpen] = useState(false)
  const [menuMode, setMenuMode] = useState<'mobile' | 'desktop'>('mobile')
  const [menuPosition, setMenuPosition] = useState<{ x: number; y: number } | null>(null)
  const [menuRelease, setMenuRelease] = useState<DiscogsRelease | null>(null)
  const [menuLoading, setMenuLoading] = useState<string | null>(null)
  const [playlistPickerOpen, setPlaylistPickerOpen] = useState(false)
  const [playlistPickerItemIds, setPlaylistPickerItemIds] = useState<string[]>([])
  const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const longPressFiredRef = useRef(false)
  const suppressClickRef = useRef(false)

  const { fetchReleaseDetail, releaseDetailCache } = useCollectionStore()
  const { playTrack, playAlbum, addToQueueWithToast, playNext } = usePlayerStore(useShallow(s => ({ playTrack: s.playTrack, playAlbum: s.playAlbum, addToQueueWithToast: s.addToQueueWithToast, playNext: s.playNext })))
  const { logStream } = useStatsStore()
  const { addToast } = useToastStore()
  const { findSongWithAlbumHint } = useLibraryLookup()

  // Only once per visit: an empty collection would otherwise refetch forever
  const [hasRequested, setHasRequested] = useState(false)
  useEffect(() => {
    if (discogsToken && releases.length === 0 && !isLoading && !error && !hasRequested) {
      setHasRequested(true)
      fetchCollection()
    }
  }, [discogsToken, releases.length, isLoading, error, hasRequested, fetchCollection])

  // Reset grid page when sort/filter changes
  useEffect(() => { setGridPage(0) }, [sortMode, formatFilter])

  // Lock parent layout scroll when coverflow is active
  useEffect(() => {
    if (viewMode !== 'coverflow') return
    const scrollable = document.querySelector('.main-scrollable') as HTMLElement | null
    if (!scrollable) return
    scrollable.style.overflowY = 'hidden'
    return () => { scrollable.style.overflowY = 'auto' }
  }, [viewMode])

  const filteredAndSorted = useMemo(() => {
    let items = [...releases]

    if (formatFilter) {
      items = items.filter((r) =>
        r.basic_information.formats.some((f) => f.name === formatFilter)
      )
    }

    // Pre-compute cleaned artist names for sort comparisons
    const artistNameCache = sortMode === 'artist'
      ? new Map(items.map(r => [r.id, cleanDiscogsArtistName(r.basic_information.artists[0]?.name || '')]))
      : null

    switch (sortMode) {
      case 'artist':
        items.sort((a, b) => {
          const cmp = artistNameCache!.get(a.id)!.localeCompare(artistNameCache!.get(b.id)!)
          if (cmp !== 0) return cmp
          return (a.basic_information.year || 0) - (b.basic_information.year || 0)
        })
        break
      case 'album':
        items.sort((a, b) =>
          a.basic_information.title.localeCompare(b.basic_information.title)
        )
        break
      case 'year':
        items.sort((a, b) => (b.basic_information.year || 0) - (a.basic_information.year || 0))
        break
      case 'format':
        items.sort((a, b) => {
          const fmtA = a.basic_information.formats[0]?.name || ''
          const fmtB = b.basic_information.formats[0]?.name || ''
          const cmp = fmtA.localeCompare(fmtB)
          if (cmp !== 0) return cmp
          return a.basic_information.title.localeCompare(b.basic_information.title)
        })
        break
    }

    return items
  }, [releases, sortMode, formatFilter])

  // Helper: resolve library matches for a release (fetches detail if needed)
  const getLibraryMatches = useCallback(async (rel: DiscogsRelease) => {
    const info = rel.basic_information
    let detail = releaseDetailCache[info.id]
    if (!detail) {
      detail = await fetchReleaseDetail(info.id) as NonNullable<typeof detail>
      if (!detail) return []
    }
    const artist = cleanDiscogsArtistName(detail.artists[0]?.name || '')
    const tracks = detail.tracklist.filter(t => t.type_ === 'track')
    const usedIds = new Set<string>()
    const results: (NonNullable<ReturnType<typeof findSongWithAlbumHint>> | null)[] = new Array(tracks.length).fill(null)

    // Pass 1: exact matches only
    for (let i = 0; i < tracks.length; i++) {
      const match = findSongWithAlbumHint(tracks[i].title, artist, detail.title, usedIds, true)
      if (match) { usedIds.add(match.Id); results[i] = match }
    }
    // Pass 2: fuzzy matches for remaining
    for (let i = 0; i < tracks.length; i++) {
      if (results[i]) continue
      const match = findSongWithAlbumHint(tracks[i].title, artist, detail.title, usedIds)
      if (match) { usedIds.add(match.Id); results[i] = match }
    }
    const matches = results.filter(Boolean)
    return matches
  }, [releaseDetailCache, fetchReleaseDetail, findSongWithAlbumHint])

  const handleItemContextMenu = useCallback((rel: DiscogsRelease, mode: 'mobile' | 'desktop', position?: { x: number; y: number }) => {
    setMenuRelease(rel)
    setMenuMode(mode)
    setMenuPosition(position || null)
    setMenuOpen(true)
  }, [])

  const handleMenuAction = useCallback(async (action: string) => {
    if (!menuRelease) return
    setMenuLoading(action)
    try {
      if (action === 'openInDiscogs') {
        window.open(`https://www.discogs.com/release/${menuRelease.basic_information.id}`, '_blank', 'noopener,noreferrer')
        setMenuOpen(false)
        return
      }
      const matches = await getLibraryMatches(menuRelease)
      if (matches.length === 0) {
        addToast('No library matches found', 'error', 2000)
        setMenuOpen(false)
        return
      }
      if (action === 'play') {
        // playAlbum turns shuffle off itself
        playAlbum(matches)
      } else if (action === 'shuffle') {
        // First track, then the rest shuffled (same as playAlbum + shuffle on)
        if (matches.length) playTrack(matches[0], matches, { shuffle: true })
      } else if (action === 'playNext') {
        playNext(matches)
      } else if (action === 'addToQueue') {
        addToQueueWithToast(matches)
      } else if (action === 'addToPlaylist') {
        setPlaylistPickerItemIds(matches.map(m => m.Id))
        setMenuOpen(false)
        setPlaylistPickerOpen(true)
        return
      } else if (action === 'logStream') {
        logStream(matches as unknown as BaseItemDto[])
        addToast(`Logged ${matches.length} track${matches.length !== 1 ? 's' : ''}`, 'success', 2000)
      }
      setMenuOpen(false)
    } finally {
      setMenuLoading(null)
    }
  }, [menuRelease, getLibraryMatches, playTrack, playAlbum, playNext, addToQueueWithToast, logStream, addToast])

  const collectionMenuActions = [
    { id: 'play', label: 'Play', icon: Play },
    { id: 'shuffle', label: 'Shuffle', icon: Shuffle },
    { id: 'playNext', label: 'Play next', icon: ListStart },
    { id: 'addToQueue', label: 'Add to queue', icon: ListEnd },
    { id: 'addToPlaylist', label: 'Add to playlist', icon: ListPlus },
    // Nothing gets logged while stats tracking is off
    ...(statsTrackingEnabled ? [{ id: 'logStream', label: 'Log songs in library to stats', icon: BarChart3 }] : []),
    { id: 'openInDiscogs', label: 'Open in Discogs', icon: ExternalLink },
  ]

  // No token configured
  if (!discogsToken) {
    return (
      <div className="flex flex-col items-center justify-center min-h-[60vh] px-6 text-center">
        <p className="text-white/60 mb-4">Configure your Discogs token to view your physical collection</p>
        <button
          onClick={() => navigate('/settings')}
          className="flex items-center gap-2 px-4 py-2 bg-white/15 text-white rounded-lg hover:bg-white/25 transition-colors"
        >
          <Settings className="w-4 h-4" />
          Go to settings
        </button>
      </div>
    )
  }

  // Includes the first paint, before the effect above has started the fetch
  const showLoading = isLoading || (releases.length === 0 && !error && !hasRequested)

  if (error) {
    const isTokenError = error.includes('401') || error.includes('identity')
    return (
      <div className="flex flex-col items-center justify-center min-h-[60vh] px-6 text-center">
        <p className="text-red-400 mb-4">{isTokenError ? 'Invalid Discogs token' : error}</p>
        {isTokenError ? (
          <button
            onClick={() => navigate('/settings')}
            className="flex items-center gap-2 px-4 py-2 bg-white/15 text-white rounded-lg hover:bg-white/25 transition-colors"
          >
            <Settings className="w-4 h-4" />
            Go to settings
          </button>
        ) : (
          <button
            onClick={fetchCollection}
            className="px-4 py-2 bg-white/15 text-white rounded-lg hover:bg-white/25 transition-colors"
          >
            Retry
          </button>
        )}
      </div>
    )
  }

  if (releases.length === 0 && !showLoading) {
    return (
      <div className="flex flex-col items-center justify-center min-h-[60vh] px-6 text-center">
        <p className="text-white/60">Your Discogs collection is empty</p>
      </div>
    )
  }

  const sortOptions: { value: CollectionSortMode; label: string }[] = [
    { value: 'artist', label: 'Artist' },
    { value: 'album', label: 'Title' },
    { value: 'year', label: 'Year' },
    ...(formats.length > 1 ? [{ value: 'format' as CollectionSortMode, label: 'Format' }] : []),
  ]

  // Reset to 'artist' if persisted sortMode is no longer available (e.g. 'format' with single format)
  const effectiveSortMode = sortOptions.some(o => o.value === sortMode) ? sortMode : 'artist'
  const sortLabel = sortOptions.find((o) => o.value === effectiveSortMode)?.label || 'Artist'

  return (
    <div className={viewMode === 'grid' ? 'pb-20' : 'h-screen overflow-hidden'}>
      {/* Fixed header with gradient background */}
      <div
        className={`fixed top-0 left-0 right-0 z-20 lg:left-16 transition-[left,right] duration-300 ${isQueueSidebarOpen ? 'sidebar-open-right-offset' : 'xl:right-0'}`}
        style={{ top: 'calc(var(--header-offset, 0px) + env(safe-area-inset-top))' }}
      >
        <div
          className="absolute inset-0 pointer-events-none"
          style={{
            background: hasAppBackground ? undefined : HEADER_FADE,
          }}
        />
        <div className="max-w-page mx-auto relative">
          <div className="p-4 min-[780px]:px-[0.66rem]">
            <div className="flex items-center justify-between mb-3">
              <h1 className="text-2xl font-bold text-white">Collection</h1>
              <button
                onClick={() => setViewMode(viewMode === 'grid' ? 'coverflow' : 'grid')}
                className="p-1.5 rounded-lg text-white hover:text-[var(--accent-color)] transition-colors"
                title={viewMode === 'grid' ? 'Coverflow view' : 'Grid view'}
              >
                {viewMode === 'grid' ? <GalleryVerticalEnd className="w-5 h-5" /> : <Grid3X3 className="w-5 h-5" />}
              </button>
            </div>
            {/* Sort control + format filter */}
            <div className="flex items-center gap-7">
              <button
                onClick={() => {
                  const nextIndex = (sortOptions.findIndex(o => o.value === effectiveSortMode) + 1) % sortOptions.length
                  setSortMode(sortOptions[nextIndex].value)
                }}
                className="text-sm text-white/60 hover:text-[var(--accent-color)] transition-colors flex items-center gap-1"
              >
                {sortLabel}
                <ArrowUpDown className="w-4 h-4" />
              </button>
              {formats.length > 1 && (
                <div className="relative">
                  <select
                    value={formatFilter || ''}
                    onChange={(e) => setFormatFilter(e.target.value || null)}
                    className="bg-transparent text-sm text-white/60 hover:text-[var(--accent-color)] transition-colors appearance-none pr-5 cursor-pointer focus:outline-none"
                  >
                    <option value="">All formats</option>
                    {formats.map((f) => (
                      <option key={f} value={f}>{f}</option>
                    ))}
                  </select>
                  <ChevronDown className="w-3.5 h-3.5 absolute right-0 top-1/2 -translate-y-1/2 pointer-events-none text-white/60" />
                </div>
              )}
              {/* A big collection takes a while to page through, so show how far along it is */}
              {showLoading && loadingProgress && (
                <span className="ml-auto text-sm text-white/60 tabular-nums whitespace-nowrap content-reveal">
                  Loading page {loadingProgress.page} of {loadingProgress.totalPages}...
                </span>
              )}
              {!showLoading && viewMode === 'coverflow' && filteredAndSorted.length > 0 && (() => {
                const current = filteredAndSorted[coverflowIndex]
                let contextLabel = ''
                if (current) {
                  if (effectiveSortMode === 'year') {
                    contextLabel = current.basic_information.year ? String(current.basic_information.year) : ''
                  } else if (effectiveSortMode === 'artist') {
                    contextLabel = cleanDiscogsArtistName(current.basic_information.artists[0]?.name || '').charAt(0).toUpperCase()
                  } else if (effectiveSortMode === 'album') {
                    contextLabel = (current.basic_information.title || '').charAt(0).toUpperCase()
                  } else if (effectiveSortMode === 'format') {
                    contextLabel = current.basic_information.formats[0]?.name || ''
                  }
                }
                return (
                  <span className="ml-auto text-sm text-white/60 tabular-nums">
                    {contextLabel && <><span className="text-white">{contextLabel}</span><span className="mx-1.5">•</span></>}
                    {coverflowIndex + 1} / {filteredAndSorted.length}
                  </span>
                )
              })()}
            </div>
          </div>
        </div>
      </div>

      {showLoading ? (
        viewMode === 'coverflow' ? (
          <CoverflowSkeleton />
        ) : (
          <div className="p-4" style={{ paddingTop: 'calc(env(safe-area-inset-top) + 7rem)' }}>
            <SkeletonCardGrid />
          </div>
        )
      ) : viewMode === 'coverflow' ? (
        <CoverflowView
          releases={filteredAndSorted}
          onSnappedIndexChange={setCoverflowIndex}
          onContextMenu={handleItemContextMenu}
          onTouchStart={(rel) => {
            longPressFiredRef.current = false
            longPressTimerRef.current = setTimeout(() => {
              longPressFiredRef.current = true
              suppressClickRef.current = true
              handleItemContextMenu(rel, 'mobile')
            }, 500)
          }}
          onTouchEnd={() => {
            if (longPressTimerRef.current) {
              clearTimeout(longPressTimerRef.current)
              longPressTimerRef.current = null
            }
            if (longPressFiredRef.current) {
              setTimeout(() => { suppressClickRef.current = false }, 300)
            }
          }}
          onTouchMove={() => {
            if (longPressTimerRef.current) {
              clearTimeout(longPressTimerRef.current)
              longPressTimerRef.current = null
            }
          }}
        />
      ) : (
        <>
          {/* Grid content */}
          <div className="content-reveal" style={{ paddingTop: 'calc(env(safe-area-inset-top) + 7rem)' }}>
            <div className="p-4">
              <div className="grid grid-cols-3 md:grid-cols-4 gap-3">
                {filteredAndSorted.slice(gridPage * ITEMS_PER_PAGE, (gridPage + 1) * ITEMS_PER_PAGE).map((release) => {
                  const info = release.basic_information
                  const artistName = cleanDiscogsArtistName(info.artists[0]?.name || 'Unknown artist')
                  const formatName = info.formats[0]?.name || ''
                  const isCassette = info.formats.some(f => /cassette/i.test(f.name))

                  return (
                    <button
                      key={`${release.id}-${info.id}`}
                      onClick={() => {
                        if (suppressClickRef.current) {
                          suppressClickRef.current = false
                          return
                        }
                        navigate(`/collection/${info.id}`)
                      }}
                      onContextMenu={(e) => {
                        e.preventDefault()
                        handleItemContextMenu(release, 'desktop', { x: e.clientX, y: e.clientY })
                      }}
                      onTouchStart={() => {
                        longPressFiredRef.current = false
                        longPressTimerRef.current = setTimeout(() => {
                          longPressFiredRef.current = true
                          suppressClickRef.current = true
                          handleItemContextMenu(release, 'mobile')
                        }, 500)
                      }}
                      onTouchEnd={() => {
                        if (longPressTimerRef.current) {
                          clearTimeout(longPressTimerRef.current)
                          longPressTimerRef.current = null
                        }
                        if (longPressFiredRef.current) {
                          setTimeout(() => { suppressClickRef.current = false }, 300)
                        }
                      }}
                      onTouchMove={() => {
                        if (longPressTimerRef.current) {
                          clearTimeout(longPressTimerRef.current)
                          longPressTimerRef.current = null
                        }
                      }}
                      className="text-left group hover-row hover-card"
                    >
                      <div className={`aspect-square rounded overflow-hidden ${isCassette ? '' : 'bg-white/10'} relative flex items-center justify-center mb-1`}>
                        {info.cover_image ? (
                          <Image
                            src={info.cover_image}
                            alt={info.title}
                            className={`w-full h-full ${isCassette ? 'object-contain' : 'object-cover'}`}
                            showOutline={true}
                            rounded="rounded"
                            loading="lazy"
                          />
                        ) : (
                          <div className="w-full h-full bg-white/10" />
                        )}
                      </div>
                      <div className="text-sm font-medium text-white truncate group-hover:text-[var(--accent-color)] transition-colors">
                        {info.title}
                      </div>
                      <div className="text-xs text-white/60 truncate">{artistName}</div>
                      {(info.year > 0 || (formats.length > 1 && formatName)) && (
                        <div className="text-xs text-white/60 truncate flex items-center gap-1">
                          {info.year > 0 && <span>{info.year}</span>}
                          {info.year > 0 && formats.length > 1 && formatName && <span>•</span>}
                          {formats.length > 1 && formatName && <span>{formatName}</span>}
                        </div>
                      )}
                    </button>
                  )
                })}
              </div>
              <Pagination
                currentPage={gridPage}
                totalPages={Math.ceil(filteredAndSorted.length / ITEMS_PER_PAGE)}
                onPageChange={setGridPage}
                itemsPerPage={ITEMS_PER_PAGE}
                totalItems={filteredAndSorted.length}
              />
            </div>
          </div>
        </>
      )}

      {/* Collection item context menu */}
      {menuMode === 'desktop' && menuOpen ? (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setMenuOpen(false)} />
          <div
            className="fixed z-50 bg-zinc-900 border border-white/25 rounded-lg shadow-2xl py-1 min-w-[200px]"
            style={{
              left: Math.min(menuPosition?.x || 100, window.innerWidth - 250),
              top: Math.min(menuPosition?.y || 100, window.innerHeight - (collectionMenuActions.length * 44 + 8) - 10),
            }}
            onClick={(e) => e.stopPropagation()}
          >
            {collectionMenuActions.map((action) => {
              const Icon = action.icon
              const isLoading = menuLoading === action.id
              return (
                <button
                  key={action.id}
                  onClick={() => handleMenuAction(action.id)}
                  disabled={!!menuLoading}
                  className="w-full flex items-center gap-3 px-4 py-2 hover-row hover-menu-item transition-colors disabled:opacity-50 disabled:cursor-not-allowed text-left"
                >
                  <Icon className="w-4 h-4 text-white flex-shrink-0" />
                  <span className="flex-1 text-sm text-white">{action.label}</span>
                  {isLoading && (
                    <div className="w-3 h-3 border border-white border-t-transparent rounded-full animate-spin flex-shrink-0" />
                  )}
                </button>
              )
            })}
          </div>
        </>
      ) : (
        <ResponsiveModal isOpen={menuOpen} onClose={() => setMenuOpen(false)}>
          <div className="pb-6">
            {menuRelease && (
              <div className="mb-4 ml-4">
                <div className="text-lg font-semibold text-white break-words">{menuRelease.basic_information.title}</div>
                <div className="text-sm text-white/60">{cleanDiscogsArtistName(menuRelease.basic_information.artists[0]?.name || '')}</div>
              </div>
            )}
            <div className="space-y-1">
              {collectionMenuActions.map((action) => {
                const Icon = action.icon
                const isLoading = menuLoading === action.id
                return (
                  <button
                    key={action.id}
                    onClick={() => handleMenuAction(action.id)}
                    disabled={!!menuLoading}
                    className="w-full flex items-center gap-4 pl-4 pr-4 py-3 hover-row transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    <Icon className="w-5 h-5 text-white" />
                    <span className="flex-1 text-left text-white font-medium">{action.label}</span>
                    {isLoading && (
                      <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
                    )}
                  </button>
                )
              })}
            </div>
          </div>
        </ResponsiveModal>
      )}

      <PlaylistPicker
        isOpen={playlistPickerOpen}
        onClose={() => setPlaylistPickerOpen(false)}
        itemIds={playlistPickerItemIds}
      />
    </div>
  )
}
