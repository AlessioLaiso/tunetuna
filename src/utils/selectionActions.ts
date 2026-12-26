import { jellyfinClient } from '../api/jellyfin'
import type { BaseItemDto, LightweightSong } from '../api/types'
import { useMusicStore } from '../stores/musicStore'
import type { SelectionEntry } from '../stores/selectionStore'
import { useStatsStore } from '../stores/statsStore'
import { useSyncStore } from '../stores/syncStore'
import { chunkArray } from './array'
import { logger } from './logger'

type Song = BaseItemDto | LightweightSong

const MAX_PARALLEL_REQUESTS = 8

async function mapInBatches<T, R>(items: T[], fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = []
  for (const batch of chunkArray(items, MAX_PARALLEL_REQUESTS)) {
    results.push(...await Promise.all(batch.map(fn)))
  }
  return results
}

/** Rows on stats, mood and smart playlist pages hold partial songs, so prefer the library's copy. */
async function resolveSong(song: Song, library: Map<string, LightweightSong>): Promise<Song> {
  const librarySong = library.get(song.Id)
  if (librarySong) return librarySong
  if (song.RunTimeTicks) return song
  return await jellyfinClient.getSongById(song.Id) ?? song
}

/** The songs of a selection in the order it was picked, albums expanded, each song once. */
export async function resolveSelectionSongs(entries: SelectionEntry[]): Promise<Song[]> {
  const library = new Map(useMusicStore.getState().songs.map(s => [s.Id, s]))
  const lists = await mapInBatches(entries, async ({ type, item }): Promise<Song[]> =>
    type === 'album' ? jellyfinClient.getAlbumTracks(item.Id) : [await resolveSong(item, library)]
  )
  const byId = new Map<string, Song>()
  for (const song of lists.flat()) {
    if (!byId.has(song.Id)) byId.set(song.Id, song)
  }
  return [...byId.values()]
}

/** Batch version of the context menu's Sync: refreshes stats metadata and the songs' genre caches. */
export async function syncSelection(entries: SelectionEntry[]): Promise<void> {
  const { startSync, completeSync } = useSyncStore.getState()
  const label = entries.length === 1 ? entries[0].item.Name : `${entries.length} items`
  startSync('context-menu', `Syncing ${label}...`)
  try {
    const genreNames = new Set<string>()
    let failed = 0
    const lists = await mapInBatches(entries, async ({ type, item }): Promise<BaseItemDto[]> => {
      try {
        if (type === 'album') return await jellyfinClient.getAlbumTracks(item.Id)
        const song = await jellyfinClient.getSongById(item.Id)
        if (!song) throw new Error('Song not found')
        song.Genres?.forEach(name => genreNames.add(name.toLowerCase()))
        return [song]
      } catch (error) {
        logger.error('Failed to sync selected item:', error)
        failed++
        return []
      }
    })

    if (genreNames.size > 0) {
      for (const genre of await jellyfinClient.getGenres()) {
        if (genre.Id && genre.Name && genreNames.has(genre.Name.toLowerCase())) {
          useMusicStore.getState().clearGenreSongsForGenre(genre.Id)
        }
      }
    }

    const { updateEventMetadata } = useStatsStore.getState()
    for (const track of lists.flat()) {
      updateEventMetadata('song', track.Id, {
        songName: track.Name || 'Unknown',
        artistNames: track.ArtistItems?.length ? track.ArtistItems.map(a => a.Name || 'Unknown') : [track.AlbumArtist || 'Unknown'],
        albumName: track.Album || 'Unknown',
        genres: track.Genres || [],
        year: track.ProductionYear || null,
      })
    }

    completeSync(failed === 0, failed === 0 ? `${label} synced` : `Failed to sync ${failed} of ${entries.length} items`)
  } catch (error) {
    logger.error('Failed to sync selection:', error)
    completeSync(false, `Failed to sync ${label}`)
  }
}
