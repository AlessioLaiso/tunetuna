import type { BaseItemDto, LightweightSong } from '../api/types'

type TrackLike = Pick<BaseItemDto, 'ArtistItems' | 'Artists' | 'AlbumArtist'> | Pick<LightweightSong, 'ArtistItems' | 'Artists' | 'AlbumArtist'>

/**
 * The track's own (first) artist, falling back to the album artist only when
 * the track has none. Jellyfin leaves `ArtistItems` empty for artists that
 * have no artist entity in the library, while `Artists` still carries their
 * names, so check both before using the album artist (e.g. "Various Artists").
 */
export function getTrackArtistName(track: TrackLike): string | undefined {
  return track.ArtistItems?.[0]?.Name || track.Artists?.[0] || track.AlbumArtist || undefined
}
