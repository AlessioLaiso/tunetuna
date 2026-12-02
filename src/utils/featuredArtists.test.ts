import { describe, it, expect } from 'vitest'
import type { LightweightSong } from '../api/types'
import { buildFeaturedArtistMap, getFeaturedSongsForArtist } from './featuredArtists'

const song = (Id: string, Name: string, artist: [string, string]): LightweightSong => ({
  Id,
  Name,
  ArtistItems: [{ Id: artist[0], Name: artist[1] }] as LightweightSong['ArtistItems'],
})

const features = [
  song('2', 'Finesse (feat. Cardi B)', ['bm', 'Bruno Mars']),
  song('3', 'South of the Border (feat. Camila Cabello & Cardi B)', ['es', 'Ed Sheeran']),
  song('4', 'Taki Taki (feat. Selena Gomez, Ozuna, Cardi B)', ['dj', 'DJ Snake']),
]

describe('getFeaturedSongsForArtist', () => {
  it('finds features by ID when the artist has a credited track cached', () => {
    const data = buildFeaturedArtistMap([song('1', 'Don’t Chart', ['cardi', 'Cardi B']), ...features])
    expect(getFeaturedSongsForArtist(data, 'cardi', 'Cardi B').map(s => s.Id)).toEqual(['2', '3', '4'])
  })

  it('finds features by name when no cached song credits the artist', () => {
    const data = buildFeaturedArtistMap(features)
    expect(getFeaturedSongsForArtist(data, 'cardi', 'Cardi B').map(s => s.Id)).toEqual(['2', '3', '4'])
  })

  it('merges features found under a duplicate artist ID', () => {
    const data = buildFeaturedArtistMap([
      song('1', 'Solo', ['cardi', 'Cardi B']),
      song('5', 'Other', ['cardi-dup', 'Cardi B']),
      song('6', 'Hit (feat. Bruno Mars)', ['cardi-dup', 'Cardi B']),
      ...features,
    ])
    expect(getFeaturedSongsForArtist(data, 'bm', 'Bruno Mars').map(s => s.Id)).toEqual(['6'])
    expect(getFeaturedSongsForArtist(data, 'cardi', 'Cardi B').map(s => s.Id)).toEqual(['2', '3', '4'])
  })

  it('does not split a known "&" artist into its parts', () => {
    const data = buildFeaturedArtistMap([
      song('1', 'The Boxer', ['sg', 'Simon & Garfunkel']),
      song('2', 'Track (feat. Simon & Garfunkel)', ['x', 'X']),
    ])
    expect(getFeaturedSongsForArtist(data, 'sg', 'Simon & Garfunkel').map(s => s.Id)).toEqual(['2'])
  })
})
