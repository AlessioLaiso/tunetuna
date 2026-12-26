import { useEffect, useState, useMemo, useCallback } from 'react'
import { useParams, useNavigate } from 'react-router-dom'
import { usePageBackgroundArt } from '../../hooks/usePageBackgroundArt'
import { ArrowLeft, Play, Pause, MoreHorizontal, Shuffle, ListStart, ListEnd, ListPlus, BarChart3, ExternalLink } from 'lucide-react'
import { useCollectionStore } from '../../stores/collectionStore'
import { useShownIsPlaying, shownPlayback } from '../../hooks/useShownPlayback'
import { usePlayerStore } from '../../stores/playerStore'
import { useShallow } from 'zustand/react/shallow'
import { useCurrentTrack } from '../../hooks/useCurrentTrack'
import { useIsQueueList, useIsCurrentTrackInList } from '../../hooks/useIsQueueList'
import { useSettingsStore } from '../../stores/settingsStore'
import { useStatsStore } from '../../stores/statsStore'
import { useToastStore } from '../../stores/toastStore'
import { useLibraryLookup } from '../../hooks/useLibraryLookup'
import { useContextMenu } from '../../hooks/useContextMenu'
import { useSelectable } from '../../hooks/useSelectable'
import SelectionCheckbox from '../shared/SelectionCheckbox'
import { useVinylAnimation } from '../../hooks/useVinylAnimation'
import { cleanDiscogsArtistName } from '../../api/discogs'
import { jellyfinClient } from '../../api/jellyfin'
import type { DiscogsReleaseDetail, DiscogsTrack } from '../../api/discogs'
import type { LightweightSong, BaseItemDto } from '../../api/types'
import ContextMenu from '../shared/ContextMenu'
import ResponsiveModal from '../shared/ResponsiveModal'
import PlaylistPicker from '../playlists/PlaylistPicker'
import { SkeletonDetailPage } from '../shared/Skeleton'
import VinylArtwork from '../shared/VinylArtwork'
import { useAppBackgroundActive } from '../../hooks/useAppBackground'

interface MatchedTrack {
  discogsTrack: DiscogsTrack
  libraryMatch: LightweightSong | null
}

function getTrackNumber(track: MatchedTrack, index: number): string {
  const rawPos = track.discogsTrack.position || ''
  const discPrefixMatch = rawPos.match(/^\d+-(\d+)$/)
  return discPrefixMatch ? String(parseInt(discPrefixMatch[1], 10)) : rawPos || String(index + 1)
}

function CollectionTrackItem({
  track,
  index,
  artistName,
  libraryMatches,
  onContextMenu,
  contextMenuItemId,
  trackNumberWidth,
}: {
  track: MatchedTrack
  index: number
  artistName: string
  libraryMatches: LightweightSong[]
  onContextMenu: (item: LightweightSong, mode: 'mobile' | 'desktop', position?: { x: number; y: number }) => void
  contextMenuItemId: string | null
  trackNumberWidth: string
}) {
  const { playTrack } = usePlayerStore(useShallow(s => ({ playTrack: s.playTrack })))
  const currentTrack = useCurrentTrack()
  const isMatched = !!track.libraryMatch
  const isQueueThisRelease = useIsQueueList(libraryMatches)
  const isPlaying = isQueueThisRelease && currentTrack?.Id === track.libraryMatch?.Id

  const { handleContextMenu, longPressHandlers, shouldSuppressClick } = useContextMenu({
    item: track.libraryMatch as LightweightSong,
    onContextMenu: isMatched ? onContextMenu : undefined,
  })
  const selection = useSelectable('song', track.libraryMatch)

  const handleClick = () => {
    if (shouldSuppressClick()) return
    if (isMatched && track.libraryMatch) {
      playTrack(track.libraryMatch, libraryMatches)
    }
  }

  const trackNumber = getTrackNumber(track, index)

  return (
    <button
      onClick={handleClick}
      onContextMenu={isMatched ? handleContextMenu : undefined}
      {...(isMatched ? longPressHandlers : {})}
      {...selection.selectionProps}
      disabled={!isMatched}
      className={`w-full flex items-baseline py-3 pl-4 transition-colors ${
        isMatched
          ? `hover:bg-white/10 group ${contextMenuItemId === track.libraryMatch?.Id ? 'bg-white/10' : ''}`
          : 'opacity-60 cursor-default'
      } ${selection.rowClass}`}
    >
      <span className={`relative text-sm text-left flex-shrink-0 mr-4 ${
        isPlaying ? 'text-[var(--accent-color)]' : isMatched ? 'text-white/45' : 'text-white/20'
      }`} style={{ width: trackNumberWidth }}>
        <span className={selection.selecting && isMatched ? 'invisible' : ''}>{trackNumber}</span>
        <SelectionCheckbox selection={selection} plain />
      </span>
      <div className="flex-1 min-w-0 text-left">
        <div className={`text-sm font-medium truncate transition-colors ${
          isPlaying
            ? 'text-[var(--accent-color)]'
            : isMatched
              ? 'text-white group-hover:text-[var(--accent-color)]'
              : 'text-white/30'
        }`}>
          {track.discogsTrack.title}
        </div>
        {/* Show the Jellyfin artist if it differs from album artist (more than just capitalization) */}
        {isMatched && track.libraryMatch?.ArtistItems?.[0]?.Name &&
          track.libraryMatch.ArtistItems[0].Name.toLowerCase() !== artistName.toLowerCase() && (
          <div className="text-xs text-white/60 truncate">
            {track.libraryMatch.ArtistItems[0].Name}
          </div>
        )}
      </div>
      {track.discogsTrack.duration && (
        <div className={`text-xs flex-shrink-0 text-right mr-4 ${
          isMatched ? 'text-white/45' : 'text-white/20'
        }`}>
          {track.discogsTrack.duration}
        </div>
      )}
    </button>
  )
}

const HEADER_FADE = 'linear-gradient(to bottom, rgb(var(--c-bg)), transparent)'

export default function CollectionDetailPage() {
  const hasAppBackground = useAppBackgroundActive()
  const { releaseId } = useParams<{ releaseId: string }>()
  const navigate = useNavigate()
  const { releases, fetchReleaseDetail } = useCollectionStore()
  const { playTrack, playAlbum, addToQueueWithToast, playNext } = usePlayerStore(useShallow(s => ({ playTrack: s.playTrack, playAlbum: s.playAlbum, addToQueueWithToast: s.addToQueueWithToast, playNext: s.playNext })))
  // Follows the controlled device while another one is being controlled
  const isPlaying = useShownIsPlaying()
  const { play, pause } = shownPlayback
  const { logStream } = useStatsStore()
  const statsTrackingEnabled = useSettingsStore(s => s.statsTrackingEnabled)
  const { addToast } = useToastStore()
  const { findSongWithAlbumHint, findLibraryArtistName } = useLibraryLookup()
  const isQueueSidebarOpen = usePlayerStore(state => state.isQueueSidebarOpen)

  const [detail, setDetail] = useState<DiscogsReleaseDetail | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState(false)
  const [discImageUrl, setDiscImageUrl] = useState<string | null>(null)
  const [artistLogoUrl, setArtistLogoUrl] = useState<string | null>(null)
  const [hasArtistLogo, setHasArtistLogo] = useState(false)
  const [hasImage, setHasImage] = useState(true)

  // Context menu state (track-level)
  const [contextMenuOpen, setContextMenuOpen] = useState(false)
  const [contextMenuMode, setContextMenuMode] = useState<'mobile' | 'desktop'>('mobile')
  const [contextMenuPosition, setContextMenuPosition] = useState<{ x: number; y: number } | null>(null)
  const [contextMenuItem, setContextMenuItem] = useState<LightweightSong | null>(null)

  // Collection-level overflow menu state
  const [collectionMenuOpen, setCollectionMenuOpen] = useState(false)
  const [collectionMenuMode, setCollectionMenuMode] = useState<'mobile' | 'desktop'>('mobile')
  const [collectionMenuPosition, setCollectionMenuPosition] = useState<{ x: number; y: number } | null>(null)
  const [collectionMenuLoading, setCollectionMenuLoading] = useState<string | null>(null)

  // Playlist picker state
  const [playlistPickerOpen, setPlaylistPickerOpen] = useState(false)
  const [playlistPickerItemIds, setPlaylistPickerItemIds] = useState<string[]>([])

  const numericReleaseId = releaseId ? parseInt(releaseId, 10) : null

  const release = useMemo(
    () => releases.find((r) => r.basic_information.id === numericReleaseId),
    [releases, numericReleaseId]
  )

  // Fetch release detail
  useEffect(() => {
    if (!numericReleaseId) return
    setLoading(true)
    setLoadError(false)
    fetchReleaseDetail(numericReleaseId).then((d) => {
      if (d) {
        setDetail(d)
      } else {
        setLoadError(true)
      }
      setLoading(false)
    })
  }, [numericReleaseId, fetchReleaseDetail])

  // Match tracks against Jellyfin library
  const artistName = useMemo(() => {
    if (detail) return cleanDiscogsArtistName(detail.artists[0]?.name || '')
    if (release) return cleanDiscogsArtistName(release.basic_information.artists[0]?.name || '')
    return ''
  }, [detail, release])

  // Use the Jellyfin library artist name when available (handles capitalization and
  // minor spelling differences like "&" vs "and"). Fall back to Discogs name.
  const libraryArtistName = useMemo(() => findLibraryArtistName(artistName), [artistName, findLibraryArtistName])
  const displayArtistName = libraryArtistName || artistName

  const matchedTracks: MatchedTrack[] = useMemo(() => {
    if (!detail) return []
    const tracks = detail.tracklist.filter((t) => t.type_ === 'track')
    const results: MatchedTrack[] = tracks.map((t) => ({ discogsTrack: t, libraryMatch: null }))
    const usedIds = new Set<string>()

    // Pass 1: exact title matches only (prevents fuzzy matches from stealing exact ones)
    for (let i = 0; i < tracks.length; i++) {
      const match = findSongWithAlbumHint(tracks[i].title, artistName, detail.title, usedIds, true)
      if (match) {
        usedIds.add(match.Id)
        results[i].libraryMatch = match
      }
    }

    // Pass 2: fuzzy matches for remaining unmatched tracks
    for (let i = 0; i < tracks.length; i++) {
      if (results[i].libraryMatch) continue
      const match = findSongWithAlbumHint(tracks[i].title, artistName, detail.title, usedIds)
      if (match) {
        usedIds.add(match.Id)
        results[i].libraryMatch = match
      }
    }

    return results
  }, [detail, findSongWithAlbumHint, artistName])

  // Parse disc number from position (e.g. "1-03" → disc 1, "2-09" → disc 2)
  // Also detect explicit heading entries and vinyl side labels (A1, B2)
  const tracksByDisc = useMemo(() => {
    if (matchedTracks.length === 0) return new Map<string, MatchedTrack[]>()

    const discs = new Map<string, MatchedTrack[]>()

    // First check if positions contain disc prefixes like "1-03", "2-01"
    const hasDiscPrefix = matchedTracks.some((t) => /^\d+-\d+$/.test(t.discogsTrack.position))
    // Check for vinyl side labels (A1, B1, C1, etc.)
    const hasSideLabels = matchedTracks.some((t) => /^[A-Z]\d+$/i.test(t.discogsTrack.position))

    if (hasDiscPrefix) {
      for (const track of matchedTracks) {
        const match = track.discogsTrack.position.match(/^(\d+)-/)
        const disc = match ? `Disc ${match[1]}` : 'Disc 1'
        if (!discs.has(disc)) discs.set(disc, [])
        discs.get(disc)!.push(track)
      }
    } else if (hasSideLabels) {
      for (const track of matchedTracks) {
        const sideMatch = track.discogsTrack.position.match(/^([A-Z])/i)
        const side = sideMatch ? `Side ${sideMatch[1].toUpperCase()}` : ''
        if (!discs.has(side)) discs.set(side, [])
        discs.get(side)!.push(track)
      }
    } else {
      // Check for explicit heading entries in the original tracklist
      if (detail) {
        let currentHeading = ''
        let trackIdx = 0
        for (const t of detail.tracklist) {
          if (t.type_ === 'heading') {
            currentHeading = t.title
          } else if (t.type_ === 'track') {
            if (trackIdx < matchedTracks.length) {
              const label = currentHeading || ''
              if (!discs.has(label)) discs.set(label, [])
              discs.get(label)!.push(matchedTracks[trackIdx])
            }
            trackIdx++
          }
        }
      }
      // If no grouping was detected, put all in one group
      if (discs.size === 0) {
        discs.set('', matchedTracks)
      }
    }

    return discs
  }, [matchedTracks, detail])

  const hasMultipleDiscs = tracksByDisc.size > 1 || (tracksByDisc.size === 1 && !tracksByDisc.has(''))

  // Build format string from Discogs data (e.g. "CD, Album, Stereo, Édition Française, O-card")
  const formatString = useMemo(() => {
    const formats = detail?.formats || release?.basic_information.formats
    if (!formats || formats.length === 0) return ''
    const parts: string[] = []
    for (const fmt of formats) {
      parts.push(fmt.name)
      if (fmt.descriptions) {
        parts.push(...fmt.descriptions)
      }
      if (fmt.text) {
        parts.push(...fmt.text.split(',').map(s => s.trim()).filter(Boolean))
      }
    }
    return parts.join(', ')
  }, [detail, release])

  // Detect cassette format — skip vinyl/medium animation for cassettes
  const isCassette = useMemo(() => {
    const formats = detail?.formats || release?.basic_information.formats
    if (!formats) return false
    return formats.some(fmt => /cassette/i.test(fmt.name))
  }, [detail, release])

  // Detect CD format — use CD disc image instead of vinyl
  const isCD = useMemo(() => {
    const formats = detail?.formats || release?.basic_information.formats
    if (!formats) return false
    const cdFormats = new Set(['CD', 'CDr', 'SACD', 'DVD', 'Blu-ray', 'Laserdisc'])
    return formats.some(fmt => cdFormats.has(fmt.name))
  }, [detail, release])

  const libraryMatches = useMemo(
    () => matchedTracks.filter((t) => t.libraryMatch).map((t) => t.libraryMatch!),
    [matchedTracks]
  )
  usePageBackgroundArt(libraryMatches[0]?.AlbumId)

  // Load disc image and artist logo from Jellyfin when we have matched tracks
  useEffect(() => {
    let isMounted = true
    const albumId = libraryMatches[0]?.AlbumId

    // Check if album has a Disc image tag before setting URL
    if (albumId) {
      jellyfinClient.getAlbumById(albumId).then(album => {
        if (!isMounted) return
        if (album?.ImageTags?.Disc) {
          setDiscImageUrl(jellyfinClient.getImageUrl(albumId, 'Disc', 600))
        } else {
          setDiscImageUrl(null)
        }
      }).catch(() => {
        if (!isMounted) return
        setDiscImageUrl(null)
      })
    } else {
      setDiscImageUrl(null)
    }

    // Load artist logo (skip for Various Artists)
    const artistId = libraryMatches[0]?.ArtistItems?.[0]?.Id
    const isVariousArtists = (libraryMatches[0]?.AlbumArtist || '').toLowerCase() === 'various artists'
    if (artistId && !isVariousArtists) {
      jellyfinClient.getArtistById(artistId).then(artist => {
        if (!isMounted) return
        if (artist?.ImageTags?.Logo) {
          setArtistLogoUrl(jellyfinClient.getImageUrl(artistId, 'Logo'))
          setHasArtistLogo(true)
        } else {
          setHasArtistLogo(false)
          setArtistLogoUrl(null)
        }
      }).catch(() => {
        if (!isMounted) return
        setHasArtistLogo(false)
        setArtistLogoUrl(null)
      })
    } else {
      setHasArtistLogo(false)
      setArtistLogoUrl(null)
    }

    return () => { isMounted = false }
  }, [libraryMatches])

  // "Playing" only when the queue is this release, not when one of its songs
  // merely turns up during shuffle-all or another queue.
  const isQueueThisRelease = useIsQueueList(libraryMatches)
  const isPlayingFromCollection = isQueueThisRelease && isPlaying
  // The disc or cassette spins whenever any of the release's songs is playing.
  const isDiscSpinning = useIsCurrentTrackInList(libraryMatches) && isPlaying

  const { showVinyl, hideAlbumArt, shouldSplitRef } = useVinylAnimation({
    isPlaying: isDiscSpinning,
    hasImage,
    enabled: !isCassette,
  })

  const handlePlayAll = () => {
    if (libraryMatches.length === 0) return
    playAlbum(libraryMatches)
  }

  const handleCollectionMenuAction = useCallback(async (action: string) => {
    if (libraryMatches.length === 0) return
    setCollectionMenuLoading(action)
    try {
      if (action === 'play') {
        // playAlbum turns shuffle off itself
        playAlbum(libraryMatches)
      } else if (action === 'shuffle') {
        // First track, then the rest shuffled (same as playAlbum + shuffle on)
        if (libraryMatches.length) playTrack(libraryMatches[0], libraryMatches, { shuffle: true })
      } else if (action === 'playNext') {
        playNext(libraryMatches)
      } else if (action === 'addToQueue') {
        addToQueueWithToast(libraryMatches)
      } else if (action === 'addToPlaylist') {
        setPlaylistPickerItemIds(libraryMatches.map(m => m.Id))
        setCollectionMenuOpen(false)
        setPlaylistPickerOpen(true)
        return
      } else if (action === 'openInDiscogs') {
        window.open(`https://www.discogs.com/release/${numericReleaseId}`, '_blank', 'noopener,noreferrer')
        setCollectionMenuOpen(false)
        return
      } else if (action === 'logStream') {
        logStream(libraryMatches as unknown as BaseItemDto[])
        addToast(`Logged ${libraryMatches.length} track${libraryMatches.length !== 1 ? 's' : ''}`, 'success', 2000)
      } else if (action.startsWith('logStreamDisc:')) {
        const discLabel = action.substring('logStreamDisc:'.length)
        const discTracks = tracksByDisc.get(discLabel)
        if (discTracks) {
          const discMatches = discTracks.filter(t => t.libraryMatch).map(t => t.libraryMatch!)
          if (discMatches.length > 0) {
            logStream(discMatches as unknown as BaseItemDto[])
            addToast(`Logged ${discMatches.length} track${discMatches.length !== 1 ? 's' : ''}`, 'success', 2000)
          }
        }
      }
      setCollectionMenuOpen(false)
    } finally {
      setCollectionMenuLoading(null)
    }
  }, [libraryMatches, tracksByDisc, numericReleaseId, playTrack, playAlbum, playNext, addToQueueWithToast, logStream, addToast])

  const collectionMenuActions = useMemo(() => {
    const actions = [
      { id: 'play', label: 'Play', icon: Play },
      { id: 'shuffle', label: 'Shuffle', icon: Shuffle },
      { id: 'playNext', label: 'Play next', icon: ListStart },
      { id: 'addToQueue', label: 'Add to queue', icon: ListEnd },
      { id: 'addToPlaylist', label: 'Add to playlist', icon: ListPlus },
      // Nothing gets logged while stats tracking is off
      ...(statsTrackingEnabled ? [{ id: 'logStream', label: 'Log songs in library to stats', icon: BarChart3 }] : []),
    ] as { id: string; label: string; icon: typeof Play }[]
    if (statsTrackingEnabled && hasMultipleDiscs) {
      for (const [discLabel] of tracksByDisc) {
        if (discLabel) {
          actions.push({ id: `logStreamDisc:${discLabel}`, label: `Log ${discLabel} to stats`, icon: BarChart3 })
        }
      }
    }
    actions.push({ id: 'openInDiscogs', label: 'Open in Discogs', icon: ExternalLink })
    return actions
  }, [statsTrackingEnabled, hasMultipleDiscs, tracksByDisc])

  const handleTrackContextMenu = useCallback(
    (item: LightweightSong, mode: 'mobile' | 'desktop', position?: { x: number; y: number }) => {
      setContextMenuItem(item)
      setContextMenuMode(mode)
      setContextMenuPosition(position || null)
      setContextMenuOpen(true)
    },
    []
  )

  const coverImage = detail?.images?.find((img) => img.type === 'primary')?.uri
    || release?.basic_information.cover_image
    || ''

  if (loading) {
    return <SkeletonDetailPage variant="art" />
  }

  if (!detail || loadError) {
    return (
      <div className="pb-20">
        <div className="flex flex-col items-center justify-center h-screen text-white/60 px-6 text-center">
          <p className="text-red-400 mb-4">{loadError ? 'Failed to load release details' : 'Release not found'}</p>
          <button
            onClick={() => navigate('/collection')}
            className="px-4 py-2 bg-white/15 text-white rounded-lg hover:bg-white/25 transition-colors"
          >
            Back to collection
          </button>
        </div>
      </div>
    )
  }

  return (
    <div className="pb-20" style={{ overflowX: 'hidden', maxWidth: '100vw', width: '100%' }}>
      {/* Status bar transparent overlay */}
      <div
        className="fixed top-0 left-0 right-0 z-[55] pointer-events-none"
        style={{ height: 'env(safe-area-inset-top)', top: 'var(--header-offset, 0px)', background: 'transparent' }}
      />
      {/* Gradient overlay */}
      <div
        className="fixed top-0 left-0 right-0 z-10 pointer-events-none"
        style={{
          height: 'calc(var(--header-offset, 0px) + env(safe-area-inset-top) + 4rem)',
          top: 'var(--header-offset, 0px)',
          background: hasAppBackground ? undefined : HEADER_FADE
        }}
      />
      {/* Header with back button */}
      <div
        className={`fixed top-0 left-0 right-0 z-20 lg:left-16 transition-[left,right] duration-300 ${isQueueSidebarOpen ? 'sidebar-open-right-offset' : 'xl:right-0'}`}
        style={{ top: 'calc(var(--header-offset, 0px) + env(safe-area-inset-top))' }}
      >
        <div className="max-w-page mx-auto relative">
          <div className="flex items-center justify-between gap-4 py-4 pl-3 pr-4 relative z-10">
            <button
              onClick={() => navigate('/collection')}
              className="text-white hover:text-white/80 transition-colors"
            >
              <ArrowLeft className="w-6 h-6" />
            </button>
            {libraryMatches.length > 0 && (
              <button
                onClick={(e) => {
                  if (window.innerWidth < 768) {
                    setCollectionMenuMode('mobile')
                    setCollectionMenuPosition(null)
                  } else {
                    const rect = e.currentTarget.getBoundingClientRect()
                    setCollectionMenuMode('desktop')
                    setCollectionMenuPosition({
                      x: rect.left + rect.width / 2,
                      y: rect.bottom + 5
                    })
                  }
                  setCollectionMenuOpen(true)
                }}
                className="text-white hover:text-white/80 transition-colors"
              >
                <MoreHorizontal className="w-6 h-6" />
              </button>
            )}
          </div>
        </div>
      </div>

      <div className="pt-11 content-reveal">
        {/* Album art + disc animation */}
        <div className="mb-6 px-4 pt-4" style={{ overflow: 'visible' }}>
          {hasImage && (
            <VinylArtwork
              coverImageSrc={coverImage}
              coverImageAlt={detail.title}
              discImageUrl={discImageUrl}
              artistLogoUrl={artistLogoUrl}
              hasArtistLogo={hasArtistLogo}
              showVinyl={showVinyl}
              hideAlbumArt={hideAlbumArt}
              shouldSplitRef={shouldSplitRef}
              isPlaying={isDiscSpinning}
              isCassette={isCassette}
              isCD={isCD}
              onCoverError={() => setHasImage(false)}
              onDiscImageError={() => setDiscImageUrl(null)}
              onArtistLogoError={() => { setHasArtistLogo(false); setArtistLogoUrl(null) }}
            />
          )}

          {/* Album info */}
          <div className="w-full">
            <h2 className="text-4xl md:text-5xl font-bold mb-0.5 text-left break-words">{detail.title}</h2>
            <div className="flex items-center justify-between gap-4 mt-2">
              <div className="text-white/60 min-w-0 flex-1 break-words text-left">
                {(() => {
                  const artistId = libraryMatches[0]?.ArtistItems?.[0]?.Id
                  return artistId ? (
                    <button
                      onClick={() => navigate(`/artist/${artistId}`)}
                      className="inline text-left hover:text-[var(--accent-color)] transition-colors cursor-pointer"
                    >
                      {displayArtistName}
                    </button>
                  ) : (
                    <span>{displayArtistName}</span>
                  )
                })()}
                {detail.year > 0 && (
                  <>
                    {' • '}
                    {detail.year}
                  </>
                )}
                {formatString && <>
                  {' • '}
                  {formatString}
                </>}
                {libraryMatches.length < matchedTracks.length && (
                  <>
                    {' • '}
                    {libraryMatches.length} of {matchedTracks.length} in library
                  </>
                )}
              </div>
              <button
                onClick={() => {
                  if (isPlayingFromCollection) {
                    pause()
                  } else if (isQueueThisRelease && !isPlaying) {
                    play()
                  } else {
                    handlePlayAll()
                  }
                }}
                disabled={libraryMatches.length === 0}
                className="bg-white/10 hover:bg-white/20 text-white font-semibold py-1.5 px-3 rounded-full transition-all hover:scale-105 flex items-center gap-1.5 backdrop-blur-sm border border-white/20 disabled:opacity-40 disabled:hover:scale-100 flex-shrink-0 min-w-[4.5rem] justify-center"
              >
                {isPlayingFromCollection ? (
                  <>
                    <Pause className="w-3.5 h-3.5" />
                    Pause
                  </>
                ) : (
                  <>
                    <Play className="w-3.5 h-3.5" />
                    Play
                  </>
                )}
              </button>
            </div>
          </div>
        </div>

        {/* Tracklist */}
        <div className="space-y-0">
          {Array.from(tracksByDisc.entries()).map(([discLabel, discTracks], discIndex) => {
            const maxLen = Math.max(...discTracks.map((t, i) => getTrackNumber(t, i).length))
            const trackNumberWidth = `${maxLen}ch`
            return (
              <div key={discLabel || 'all'}>
                {hasMultipleDiscs && discLabel && (
                  <div className={`px-4 py-2 text-xs font-medium text-white/60 uppercase tracking-wider ${discIndex > 0 ? 'pt-4' : ''}`}>
                    {discLabel}
                  </div>
                )}
                {discTracks.map((track, index) => (
                  <CollectionTrackItem
                    key={`${track.discogsTrack.position}-${index}`}
                    track={track}
                    index={index}
                    artistName={displayArtistName}
                    libraryMatches={libraryMatches}
                    onContextMenu={handleTrackContextMenu}
                    contextMenuItemId={contextMenuItem?.Id || null}
                    trackNumberWidth={trackNumberWidth}
                  />
                ))}
              </div>
            )
          })}
        </div>
      </div>

      <ContextMenu
        item={contextMenuItem}
        itemType="song"
        isOpen={contextMenuOpen}
        onClose={() => {
          setContextMenuOpen(false)
          setContextMenuItem(null)
        }}
        mode={contextMenuMode}
        position={contextMenuPosition || undefined}
      />

      {/* Collection-level overflow menu */}
      {collectionMenuMode === 'desktop' && collectionMenuOpen ? (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setCollectionMenuOpen(false)} />
          <div
            className="fixed z-50 bg-zinc-900 border border-white/25 rounded-lg shadow-2xl py-1 min-w-[200px]"
            style={{
              left: Math.min(collectionMenuPosition?.x || 100, window.innerWidth - 250),
              top: Math.min(collectionMenuPosition?.y || 100, window.innerHeight - (collectionMenuActions.length * 44 + 8) - 10),
            }}
            onClick={(e) => e.stopPropagation()}
          >
            {collectionMenuActions.map((action) => {
              const Icon = action.icon
              const isLoading = collectionMenuLoading === action.id
              return (
                <button
                  key={action.id}
                  onClick={() => handleCollectionMenuAction(action.id)}
                  disabled={!!collectionMenuLoading}
                  className="w-full flex items-center gap-3 px-4 py-2 hover:bg-white/15 transition-colors disabled:opacity-50 disabled:cursor-not-allowed text-left"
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
        <ResponsiveModal isOpen={collectionMenuOpen} onClose={() => setCollectionMenuOpen(false)}>
          <div className="pb-6">
            <div className="mb-4 ml-4">
              <div className="text-lg font-semibold text-white break-words">{detail.title}</div>
            </div>
            <div className="space-y-1">
              {collectionMenuActions.map((action) => {
                const Icon = action.icon
                const isLoading = collectionMenuLoading === action.id
                return (
                  <button
                    key={action.id}
                    onClick={() => handleCollectionMenuAction(action.id)}
                    disabled={!!collectionMenuLoading}
                    className="w-full flex items-center gap-4 pl-4 pr-4 py-3 rounded-lg hover:bg-white/10 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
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
