import { beforeEach, describe, expect, it, vi } from 'vitest'
import { jellyfinClient } from '../api/jellyfin'
import type { BaseItemDto, LightweightSong } from '../api/types'
import { useMusicStore } from '../stores/musicStore'
import { useSelectionStore, type SelectionEntry } from '../stores/selectionStore'
import { resolveSelectionSongs } from './selectionActions'

const song = (id: string, extra: Partial<BaseItemDto> = {}): BaseItemDto => ({ Id: id, Name: id, RunTimeTicks: 1, ...extra })
const pick = (type: 'song' | 'album', item: BaseItemDto): SelectionEntry => ({ type, item })

describe('resolveSelectionSongs', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    useMusicStore.setState({ songs: [] })
  })

  it('expands albums in the order picked and keeps each song once', async () => {
    vi.spyOn(jellyfinClient, 'getAlbumTracks').mockResolvedValue([song('a1'), song('a2')])
    const songs = await resolveSelectionSongs([pick('song', song('s1')), pick('album', song('A')), pick('song', song('a2')), pick('song', song('s2'))])
    expect(songs.map(s => s.Id)).toEqual(['s1', 'a1', 'a2', 's2'])
  })

  it('replaces partial songs with the library copy, then the server copy', async () => {
    useMusicStore.setState({ songs: [{ Id: 'lib', Name: 'Library copy', RunTimeTicks: 5 } as LightweightSong] })
    const fetch = vi.spyOn(jellyfinClient, 'getSongById').mockResolvedValue(song('srv', { Name: 'Server copy' }))
    const partial = { RunTimeTicks: 0 }
    const songs = await resolveSelectionSongs([pick('song', song('lib', partial)), pick('song', song('srv', partial))])
    expect(songs.map(s => s.Name)).toEqual(['Library copy', 'Server copy'])
    expect(fetch).toHaveBeenCalledTimes(1)
  })
})

describe('selectionStore', () => {
  beforeEach(() => useSelectionStore.getState().clear())

  it('only toggles in select mode, and stays in it when emptied', () => {
    const { start, toggle, clear } = useSelectionStore.getState()
    toggle(pick('song', song('x')))
    expect(useSelectionStore.getState().entries).toEqual({})

    start(pick('song', song('x')))
    toggle(pick('album', song('x')))
    expect(Object.keys(useSelectionStore.getState().entries)).toEqual(['song:x', 'album:x'])

    toggle(pick('song', song('x')))
    toggle(pick('album', song('x')))
    expect(useSelectionStore.getState()).toMatchObject({ active: true, entries: {} })

    clear()
    expect(useSelectionStore.getState().active).toBe(false)
  })
})
