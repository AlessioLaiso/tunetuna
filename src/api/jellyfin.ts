import type {
  JellyfinAuthResponse,
  BaseItemDto,
  ItemsResult,
  SearchResult,
  GetItemsOptions,
  LightweightSong,
  SearchCatalog,
} from './types'
import { storage } from '../utils/storage'
import { generateUUID } from '../utils/uuid'
import { mergeLightweightSongs } from '../utils/syncMerge'
import { buildItemsQueryString } from './jellyfinTransforms'
import { useMusicStore } from '../stores/musicStore'
import { normalizeQuotes, extractGroupingFromTags, extractBpmFromTags } from '../utils/formatting'
import { logger } from '../utils/logger'
import {
  AUTH_TIMEOUT_MS,
  REQUEST_TIMEOUT_MS,
  MAX_RETRIES,
  RETRY_DELAY_MS,
  CACHE_COOLDOWN_MS,
  API_PAGE_LIMIT,
  ARTIST_FETCH_LIMIT,
  SAFETY_FETCH_LIMIT,
  VPN_IP_REGEX,
  APP_CLIENT_NAME,
  APP_VERSION,
} from '../utils/constants'
import { getDeviceName } from '../utils/deviceName'
import type { PlaybackReport, PlaybackStopReport, SessionInfo } from './sessionTypes'
import { clearPlaybackTrackingState } from '../stores/playerStore'

import type { LyricsLine, LyricsResult } from '../utils/lyrics'
export type { LyricsLine, LyricsResult } from '../utils/lyrics'

class JellyfinClient {
  private baseUrl: string = ''
  private accessToken: string = ''
  private userId: string = ''
  private genresCache: BaseItemDto[] | null = null
  private isPreloading: boolean = false
  // Request deduplication: cache in-flight requests to avoid duplicate API calls
  private pendingRequests = new Map<string, Promise<unknown>>()
  // Callback for 401 handling — set from app layer to avoid circular imports
  private onUnauthorized: (() => void) | null = null
  // Callback to trigger a LAN/remote re-probe on network failure — set from app layer
  private onNetworkError: (() => Promise<void>) | null = null
  // Debounce state for re-probe: at most one probe in flight; suppress for a window after one completes
  private reprobeInFlight: Promise<void> | null = null
  private lastReprobeAt = 0

  setOnUnauthorized(callback: () => void) {
    this.onUnauthorized = callback
  }

  setOnNetworkError(callback: () => Promise<void>) {
    this.onNetworkError = callback
  }

  private async triggerReprobe(): Promise<void> {
    if (!this.onNetworkError) return
    // Coalesce concurrent triggers
    if (this.reprobeInFlight) return this.reprobeInFlight
    // Suppress repeated probes within 10s of the last one finishing
    if (Date.now() - this.lastReprobeAt < 10_000) return

    this.reprobeInFlight = this.onNetworkError()
      .catch((err) => logger.warn('[jellyfinClient] re-probe failed', err))
      .finally(() => {
        this.lastReprobeAt = Date.now()
        this.reprobeInFlight = null
      })
    return this.reprobeInFlight
  }

  get serverBaseUrl(): string {
    return this.baseUrl
  }

  get currentUserId(): string {
    return this.userId
  }

  get deviceId(): string {
    return this.getDeviceId()
  }

  setCredentials(baseUrl: string, accessToken: string, userId: string) {
    this.baseUrl = baseUrl.replace(/\/$/, '')
    this.accessToken = accessToken
    this.userId = userId
    // Clear cache when credentials change (different user/server)
    this.genresCache = null
  }

  clearGenresCache(): void {
    this.genresCache = null
  }

  private getDeviceId(): string {
    let deviceId = storage.get<string>('deviceId')
    if (!deviceId) {
      deviceId = generateUUID()
      storage.set('deviceId', deviceId)
    }
    return deviceId
  }

  // Client info and token go in the standard Authorization header. Jellyfin 12
  // disables the legacy X-Emby-Authorization / X-Emby-Token headers by default;
  // 10.11 accepts both.
  private getAuthHeader(withToken = true): string {
    const header = `MediaBrowser Client="${APP_CLIENT_NAME}", Device="${getDeviceName()}", DeviceId="${this.getDeviceId()}", Version="${APP_VERSION}"`
    return withToken && this.accessToken ? `${header}, Token="${this.accessToken}"` : header
  }

  private getVpnWarning(serverUrl: string): string {
    const isVpnIp = VPN_IP_REGEX.test(serverUrl)
    if (!isVpnIp) return ''
    return '\n⚠️  VPN/Tailscale IP detected (100.x.x.x). Your phone may not be on the same VPN network.\n   Try using your local network IP instead (e.g., http://192.168.1.x:8096)\n'
  }

  private getHeaders(): HeadersInit {
    return {
      'Authorization': this.getAuthHeader(),
      'Content-Type': 'application/json',
    }
  }

  private async request<T>(endpoint: string, options: RequestInit = {}): Promise<T> {
    const method = options.method || 'GET'

    // Only deduplicate GET requests (mutations should always execute).
    // Key by endpoint (not full URL) so re-probe URL swaps don't break dedup.
    const shouldDedupe = method === 'GET'
    const cacheKey = shouldDedupe ? endpoint : ''

    // Return existing in-flight request if available
    if (shouldDedupe && this.pendingRequests.has(cacheKey)) {
      return this.pendingRequests.get(cacheKey) as Promise<T>
    }

    const requestPromise = this.executeRequest<T>(endpoint, options)

    if (shouldDedupe) {
      this.pendingRequests.set(cacheKey, requestPromise)
      // Clean up after request completes (success or failure)
      requestPromise.finally(() => {
        this.pendingRequests.delete(cacheKey)
      })
    }

    return requestPromise
  }

  private isNetworkError(err: Error): boolean {
    if (err.name === 'AbortError') return true
    const msg = err.message.toLowerCase()
    return (
      msg.includes('failed to fetch') ||
      msg.includes('networkerror') ||
      msg.includes('network request failed') ||
      msg.includes('load failed')
    )
  }

  private async executeRequest<T>(endpoint: string, options: RequestInit = {}, parseJson = true): Promise<T> {
    let lastError: Error | null = null

    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      // Rebuild URL each attempt — baseUrl may change via re-probe between retries
      const url = `${this.baseUrl}${endpoint}`
      const controller = new AbortController()
      const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)

      try {
        const response = await fetch(url, {
          ...options,
          signal: controller.signal,
          headers: {
            ...this.getHeaders(),
            ...options.headers,
          },
        })
        clearTimeout(timeoutId)

        if (!response.ok) {
          if (response.status === 401) {
            clearPlaybackTrackingState()
            this.onUnauthorized?.()
            throw new Error('Unauthorized - please login again')
          }
          throw new Error(`API request failed: ${response.statusText}`)
        }

        return parseJson ? response.json() : undefined as T
      } catch (error) {
        clearTimeout(timeoutId)
        lastError = error instanceof Error ? error : new Error(String(error))

        // Don't retry on auth errors
        if (lastError.message.includes('Unauthorized')) {
          break
        }

        // On network failure, trigger a re-probe so the next attempt may use a different server URL
        if (this.isNetworkError(lastError) && attempt < MAX_RETRIES) {
          await this.triggerReprobe()
        }

        // Wait before retry (exponential backoff)
        if (attempt < MAX_RETRIES) {
          await new Promise(resolve => setTimeout(resolve, RETRY_DELAY_MS * (attempt + 1)))
        }
      }
    }

    throw lastError || new Error('Request failed')
  }

  private async requestVoid(endpoint: string, options: RequestInit = {}): Promise<void> {
    await this.executeRequest<void>(endpoint, options, false)
  }

  async authenticate(serverUrl: string, username: string, password: string): Promise<JellyfinAuthResponse> {
    const url = serverUrl.replace(/\/$/, '') + '/Users/authenticatebyname'

    // Use AbortController for timeout
    const controller = new AbortController()
    const timeoutId = setTimeout(() => {
      logger.warn(`Authentication request timed out after ${AUTH_TIMEOUT_MS / 1000} seconds`)
      controller.abort()
    }, AUTH_TIMEOUT_MS)

    let response: Response
    try {
      response = await fetch(url, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          'Authorization': this.getAuthHeader(false),
        },
        body: JSON.stringify({
          Username: username,
          Pw: password,
        }),
      })
      clearTimeout(timeoutId)
    } catch (error) {
      clearTimeout(timeoutId)
      // Handle abort (timeout)
      if (error instanceof Error && error.name === 'AbortError') {
        if (import.meta.env.DEV) {
          logger.error('[JellyfinClient] Authentication timeout:', { url, serverUrl })
        }

        const vpnNote = this.getVpnWarning(serverUrl)

        throw new Error(`Request timeout - server did not respond within ${AUTH_TIMEOUT_MS / 1000} seconds.\n\nPossible issues:\n- Server URL may be incorrect: ${url}\n- Server may be down or unreachable${vpnNote}- CORS may be blocking the request (check browser console/Network tab)\n- Network connectivity issues\n\nIf this was working earlier, check:\n- Is the Jellyfin server still running?\n- Are there any CORS errors in the browser console?\n- Try accessing ${url} directly in your browser\n- If using VPN/Tailscale IP, ensure your phone is on the same network`)
      }
      // Handle network errors (CORS, connection refused, etc.)
      if (error instanceof TypeError) {
        const errorMsg = error.message.toLowerCase()
        if (errorMsg.includes('failed to fetch') || errorMsg.includes('networkerror')) {
          const vpnNote = this.getVpnWarning(serverUrl)

          throw new Error(`Network error - unable to reach server at ${url}\n\nPossible issues:\n- CORS is blocking the request (check Jellyfin server CORS settings)${vpnNote}- Server is not accessible from this network\n- Invalid server URL\n\nCheck browser console for detailed error information.`)
        }
        throw new Error(`Network error: ${error.message}`)
      }
      throw error
    }

    if (!response.ok) {
      const errorText = await response.text().catch(() => '')
      throw new Error(errorText || `Authentication failed (${response.status})`)
    }

    const data: JellyfinAuthResponse = await response.json()
    this.setCredentials(serverUrl, data.AccessToken, data.User.Id)
    return data
  }

  /**
   * Revokes this device's access token on the server; other devices have their own.
   * Resolves even on failure, so signing out works offline.
   */
  async revokeSession(): Promise<void> {
    if (!this.baseUrl || !this.accessToken) return
    // Requests still in flight will now get a 401, which isn't an expired session
    this.onUnauthorized = null
    try {
      await fetch(`${this.baseUrl}/Sessions/Logout`, {
        method: 'POST',
        headers: this.getHeaders(),
        keepalive: true,
      })
    } catch (error) {
      logger.warn('[JellyfinClient] Failed to revoke session', error)
    }
  }

  getImageUrl(
    itemId: string,
    imageType: 'Primary' | 'Logo' | 'Art' | 'Banner' | 'Backdrop' | 'Disc' = 'Primary',
    maxWidth?: number
  ): string {
    if (!this.baseUrl || !itemId) return ''

    // Use smaller, more efficient thumbnails when a max width is provided.
    // For small UI elements (e.g. 48px avatars), using ~2x size (e.g. 96px)
    // with slightly lower quality is a good trade-off between sharpness and payload.
    const size = maxWidth ?? 300
    const isSmall = size <= 128
    const quality = isSmall ? 75 : 90

    const params: string[] = [
      `quality=${quality}`,
      `fillHeight=${size}`,
      `fillWidth=${size}`,
    ]

    if (maxWidth) {
      params.push(`maxWidth=${maxWidth}`)
    }

    return `${this.baseUrl}/Items/${itemId}/Images/${imageType}?${params.join('&')}`
  }

  getArtistImageUrl(artistId: string, maxWidth?: number): string {
    return this.getImageUrl(artistId, 'Primary', maxWidth)
  }

  getArtistBackdropUrl(artistId: string, maxWidth?: number): string {
    return this.getImageUrl(artistId, 'Backdrop', maxWidth)
  }

  getAlbumArtUrl(albumId: string, maxWidth?: number): string {
    return this.getImageUrl(albumId, 'Primary', maxWidth)
  }

  private buildQueryString(options: GetItemsOptions, cacheBust = false): string {
    return buildItemsQueryString(options, this.userId, cacheBust)
  }

  async getArtistById(artistId: string): Promise<BaseItemDto | null> {
    if (!this.userId || !this.baseUrl) {
      throw new Error('Not authenticated')
    }
    const query = new URLSearchParams({
      UserId: this.userId,
      Fields: 'PrimaryImageAspectRatio,BasicSyncInfo,CanDelete,MediaSourceCount,Genres,Overview',
    })
    try {
      const result = await this.request<BaseItemDto>(`/Items/${artistId}?${query}`)
      return result
    } catch (error) {
      logger.error('Failed to get artist by ID:', error)
      return null
    }
  }

  async getArtists(options: GetItemsOptions = {}): Promise<ItemsResult> {
    if (!this.userId || !this.baseUrl) {
      throw new Error('Not authenticated')
    }
    const query = this.buildQueryString({
      ...options,
      includeItemTypes: ['MusicArtist'],
      recursive: true,
    })
    let result = await this.request<ItemsResult>(`/Artists?${query}`)
    
    // If /Artists returns no items, try /Items endpoint like albums do
    if ((result.Items?.length || 0) === 0 && (result.TotalRecordCount || 0) === 0) {
      result = await this.request<ItemsResult>(`/Items?${query}`)
    }
    
    return {
      Items: result.Items || [],
      TotalRecordCount: result.TotalRecordCount || 0,
      StartIndex: result.StartIndex || 0,
    }
  }

  async getAlbumById(albumId: string): Promise<BaseItemDto | null> {
    if (!this.userId || !this.baseUrl) {
      throw new Error('Not authenticated')
    }
    const query = new URLSearchParams({
      UserId: this.userId,
      Fields: 'PrimaryImageAspectRatio,BasicSyncInfo,CanDelete,MediaSourceCount,Genres,Overview',
    })
    try {
      const result = await this.request<BaseItemDto>(`/Items/${albumId}?${query}`)
      return result
    } catch (error) {
      logger.error('Failed to get album by ID:', error)
      return null
    }
  }

  async getSongById(songId: string): Promise<BaseItemDto | null> {
    if (!this.userId || !this.baseUrl) {
      throw new Error('Not authenticated')
    }
    const query = new URLSearchParams({
      UserId: this.userId,
      Fields: 'PrimaryImageAspectRatio,BasicSyncInfo,CanDelete,MediaSourceCount,Genres,Grouping,MediaSources',
    })
    try {
      const result = await this.request<BaseItemDto>(`/Items/${songId}?${query}`)
      return result
    } catch (error) {
      logger.error('Failed to get song by ID:', error)
      return null
    }
  }

  async getAlbums(options: GetItemsOptions = {}): Promise<ItemsResult> {
    const query = this.buildQueryString({
      ...options,
      includeItemTypes: ['MusicAlbum'],
      recursive: true,
    })
    return this.request<ItemsResult>(`/Items?${query}`)
  }

  async getSongs(options: GetItemsOptions = {}, cacheBust = false): Promise<ItemsResult> {
    const query = this.buildQueryString({
      ...options,
      includeItemTypes: ['Audio'],
      recursive: true,
    }, cacheBust)
    return this.request<ItemsResult>(`/Items?${query}`)
  }

  /**
   * Number of songs on the server matching `options`, without downloading them.
   * Uses Limit=1 because the query builder drops a zero limit, which would
   * return the whole library.
   */
  async getSongCount(options: Pick<GetItemsOptions, 'minDateLastSaved'> = {}): Promise<number> {
    const result = await this.getSongs({ ...options, limit: 1 }, true)
    return result.TotalRecordCount ?? 0
  }

  /**
   * Ids of every song on the server. Requests no extra fields, images or user
   * data so a large library comes back in a few small pages.
   */
  async fetchAllSongIds(): Promise<Set<string>> {
    if (!this.userId || !this.baseUrl) {
      throw new Error('Not authenticated')
    }
    const pageSize = 5000
    const ids = new Set<string>()
    for (let startIndex = 0; startIndex <= SAFETY_FETCH_LIMIT; startIndex += pageSize) {
      const params = new URLSearchParams({
        IncludeItemTypes: 'Audio',
        Recursive: 'true',
        Limit: pageSize.toString(),
        StartIndex: startIndex.toString(),
        UserId: this.userId,
        EnableImages: 'false',
        EnableUserData: 'false',
        _t: Date.now().toString(),
      })
      const result = await this.request<ItemsResult>(`/Items?${params}`)
      const items = result.Items || []
      items.forEach(item => ids.add(item.Id))
      if (items.length < pageSize) break
    }
    return ids
  }

  /** Query for a lean search catalog list: only the fields search results and their filters use, no user data */
  private searchCatalogParams(itemType: string): URLSearchParams {
    if (!this.userId || !this.baseUrl) {
      throw new Error('Not authenticated')
    }
    return new URLSearchParams({
      IncludeItemTypes: itemType,
      Recursive: 'true',
      SortBy: 'SortName',
      SortOrder: 'Ascending',
      UserId: this.userId,
      Fields: 'Genres,ProductionYear,ChildCount',
      EnableUserData: 'false',
      ImageTypeLimit: '1',
      EnableImageTypes: 'Primary',
    })
  }

  /**
   * Every artist, album and playlist, for searching locally. Fetched by each
   * library sync and saved with the songs. Lean on purpose, so even a large
   * library comes back in three modest requests.
   */
  async fetchSearchCatalog(): Promise<SearchCatalog> {
    const [artistsResult, albumsResult, playlists] = await Promise.all([
      this.request<ItemsResult>(`/Artists?${this.searchCatalogParams('MusicArtist')}`),
      this.request<ItemsResult>(`/Items?${this.searchCatalogParams('MusicAlbum')}`),
      this.fetchSearchPlaylists(),
    ])

    // Some servers return nothing from /Artists; getArtists falls back the same way
    let artists = artistsResult.Items || []
    if (artists.length === 0) {
      artists = (await this.request<ItemsResult>(`/Items?${this.searchCatalogParams('MusicArtist')}`)).Items || []
    }

    return {
      artists,
      albums: albumsResult.Items || [],
      playlists,
    }
  }

  /** Every playlist, for searching locally. Refreshed on its own, since no sync tracks playlist edits. */
  async fetchSearchPlaylists(): Promise<BaseItemDto[]> {
    const result = await this.request<ItemsResult>(`/Items?${this.searchCatalogParams('Playlist')}`)
    return result.Items || []
  }

  /**
   * Saves a fresh search catalog after a sync. Best effort: the songs are
   * already saved, so a failure here shouldn't fail the sync. The previous
   * catalog stays until the next sync.
   */
  private async syncSearchCatalog(): Promise<void> {
    try {
      useMusicStore.getState().setSearchCatalog(await this.fetchSearchCatalog())
    } catch (error) {
      logger.warn('[syncLibrary] Could not fetch the search catalog', error)
    }
  }

  async getGenres(forceRefresh = false): Promise<BaseItemDto[]> {
    // Return in-memory cache if available and not forcing refresh
    if (this.genresCache && !forceRefresh) {
      return this.genresCache
    }
    
    if (!this.userId || !this.baseUrl) {
      throw new Error('Not authenticated')
    }
    
    // Check persistent store first
    const store = useMusicStore.getState()
    
    if (!forceRefresh && store.genres.length > 0 && store.genresLastUpdated) {
      // Check if cooldown has expired
      const now = Date.now()
      const lastChecked = store.genresLastChecked || 0
      const cooldownExpired = (now - lastChecked) >= CACHE_COOLDOWN_MS
      
      if (!cooldownExpired) {
        // Cooldown active, return cached genres
        this.genresCache = store.genres
        return store.genres
      }
      
      // Cooldown expired, check for new or modified tracks
      try {
        // Check both recently added AND recently modified songs
        const recentlyAdded = await this.getRecentlyAdded(50)
        const recentlyModified = await this.getSongs({
          limit: 50,
          sortBy: ['DateLastSaved'],
          sortOrder: 'Descending'
        })

        const items = [...(recentlyAdded.Items || []), ...(recentlyModified.Items || [])]

        // Find newest item with DateCreated OR DateLastSaved
        let newestDate = 0
        for (const item of items) {
          // Check DateCreated for new items
          if (item.DateCreated) {
            const itemDate = new Date(item.DateCreated).getTime()
            if (itemDate > newestDate) {
              newestDate = itemDate
            }
          }
          // Check DateLastSaved for modified items
          if (item.DateLastSaved) {
            const itemDate = new Date(item.DateLastSaved).getTime()
            if (itemDate > newestDate) {
              newestDate = itemDate
            }
          }
        }

        // Update last checked timestamp even if no changes
        useMusicStore.setState({ genresLastChecked: now })

        // Only refresh if we found items newer than last update
        if (newestDate <= store.genresLastUpdated) {
          // No new or modified tracks, return cached genres
          this.genresCache = store.genres
          return store.genres
        }
      } catch (error) {
        // If check fails, gracefully fall back to cached genres
        logger.warn('[getGenres] Failed to check for new/modified tracks, using cached genres:', error)
        this.genresCache = store.genres
        return store.genres
      }
    }
    
    // Need to do full refresh - extract genres from music items
    // Extract genres ONLY from actual music items (songs) - this ensures we only get
    // genres that actually exist in the music library, not movie/TV genres
    try {
      // Extract genres directly from songs (albums inherit genres from songs anyway)
      const allSongs = await this.fetchAllSongsLightweight()
      const musicGenres = this.buildGenresFromSongs(allSongs)

      // Update store with new genres and timestamps
      const now = Date.now()
      useMusicStore.getState().setGenres(musicGenres)
      useMusicStore.setState({
        genresLastUpdated: now,
        genresLastChecked: now
      })

      // Cache the result
      this.genresCache = musicGenres
      return musicGenres
    } catch (error) {
      logger.error('[getGenres] Failed to build music genres:', error)
      // Return cached genres from store if available, otherwise empty array
      if (store.genres.length > 0) {
        this.genresCache = store.genres
        return store.genres
      }
      this.genresCache = []
      return []
    }
  }

  async getYears(forceRefresh = false): Promise<number[]> {
    if (!this.userId || !this.baseUrl) {
      throw new Error('Not authenticated')
    }
    
    const store = useMusicStore.getState()

    if (!forceRefresh && store.years.length > 0 && store.yearsLastUpdated) {
      const now = Date.now()
      const lastChecked = store.yearsLastChecked || 0
      const cooldownExpired = (now - lastChecked) >= CACHE_COOLDOWN_MS
      
      if (!cooldownExpired) {
        return store.years
      }
      
      // Cooldown expired, check for new tracks
      try {
        const recentlyAdded = await this.getRecentlyAdded(50)
        const items = recentlyAdded.Items || []
        
        let newestDate = 0
        for (const item of items) {
          if (item.DateCreated) {
            const itemDate = new Date(item.DateCreated).getTime()
            if (itemDate > newestDate) {
              newestDate = itemDate
            }
          }
        }
        
        useMusicStore.setState({ yearsLastChecked: now })
        
        if (newestDate <= store.yearsLastUpdated) {
          return store.years
        }
      } catch (error) {
        logger.warn('[getYears] Failed to check for new tracks, using cached years:', error)
        return store.years
      }
    }
    
    // Extract unique years from songs
    try {
      const allSongs = await this.paginateItems(
        (startIndex) => this.getSongs({ limit: API_PAGE_LIMIT, startIndex }),
        { safetyLimit: 10000 }
      )
      const uniqueYears = new Set<number>()
      allSongs.forEach(song => {
        if (song.ProductionYear && song.ProductionYear > 0) {
          uniqueYears.add(song.ProductionYear)
        }
      })
      
      const years = Array.from(uniqueYears).sort((a, b) => a - b)
      
      const now = Date.now()
      useMusicStore.getState().setYears(years)
      useMusicStore.setState({
        yearsLastUpdated: now,
        yearsLastChecked: now,
      })
      
      return years
    } catch (error) {
      logger.error('[getYears] Failed to extract years:', error)
      if (store.years.length > 0) {
        return store.years
      }
      return []
    }
  }


  async getGenreSongs(_genreId: string, genreName: string): Promise<LightweightSong[]> {
    // Fetch all songs and filter client-side by genre name
    // This ensures we get fresh metadata from the server
    const allSongs = await this.fetchAllSongsLightweight()

    // Filter by exact genre name match to ensure correctness
    return allSongs.filter(song =>
      song.Genres?.some(g => g.toLowerCase() === genreName.toLowerCase())
    )
  }

  /**
   * Fetches songs by grouping tag.
   * Fetches all songs and filters client-side since Jellyfin doesn't support Tags as a filter parameter.
   * @param groupingTag The grouping tag value (e.g., "mood_energetic", "language_por")
   */
  async getSongsByGroupingTag(groupingTag: string): Promise<LightweightSong[]> {
    // Fetch all songs and filter client-side (same approach as getGenreSongs)
    const allSongs = await this.fetchAllSongsLightweight()

    // Filter by exact grouping tag match
    const normalizedTag = groupingTag.toLowerCase()
    return allSongs.filter(song =>
      song.Grouping?.some(g => g.toLowerCase() === normalizedTag)
    )
  }

  /**
   * Paginates through a Jellyfin endpoint, accumulating all items.
   * Handles startIndex incrementing, hasMore detection, safety limits, and optional progress reporting.
   */
  private async paginateItems(
    fetchPage: (startIndex: number) => Promise<ItemsResult>,
    options?: { safetyLimit?: number; onProgress?: (progress: number) => void }
  ): Promise<BaseItemDto[]> {
    const safetyLimit = options?.safetyLimit ?? SAFETY_FETCH_LIMIT
    const onProgress = options?.onProgress
    const allItems: BaseItemDto[] = []
    let startIndex = 0
    let hasMore = true
    let totalCount: number | null = null

    while (hasMore) {
      const result = await fetchPage(startIndex)
      const items = result.Items || []
      allItems.push(...items)

      if (totalCount === null && result.TotalRecordCount) {
        totalCount = result.TotalRecordCount
      }
      if (onProgress && totalCount && totalCount > 0) {
        onProgress(Math.min(Math.round((allItems.length / totalCount) * 100), 99))
      }

      hasMore = items.length === API_PAGE_LIMIT
      startIndex += API_PAGE_LIMIT
      if (startIndex > safetyLimit) break
    }

    if (onProgress) onProgress(100)
    return allItems
  }

  /**
   * Fetches all songs from the library and converts to lightweight format.
   * Used by full sync and getGenreSongs to avoid redundant fetches.
   */
  private async fetchAllSongsLightweight(onProgress?: (progress: number) => void): Promise<LightweightSong[]> {
    const allSongs = await this.paginateItems(
      (startIndex) => this.getSongs({ limit: API_PAGE_LIMIT, startIndex }, true),
      { onProgress }
    )

    // Convert to lightweight objects for efficient storage
    return allSongs.map(song => ({
      Id: song.Id,
      Name: song.Name,
      AlbumArtist: song.AlbumArtist,
      ArtistItems: song.ArtistItems,
      Artists: song.Artists,
      Album: song.Album,
      AlbumId: song.AlbumId,
      IndexNumber: song.IndexNumber,
      ProductionYear: song.ProductionYear,
      PremiereDate: song.PremiereDate,
      DateCreated: song.DateCreated,
      RunTimeTicks: song.RunTimeTicks,
      Genres: song.Genres,
      Grouping: extractGroupingFromTags(song.Tags),
      Bpm: extractBpmFromTags(song.Tags)
    }))
  }

  /**
   * Fetches all songs from the library with their file paths.
   * Used for M3U import matching where we need to compare file paths.
   */
  async fetchAllSongsWithPaths(): Promise<BaseItemDto[]> {
    if (!this.userId || !this.baseUrl) {
      throw new Error('Not authenticated')
    }

    return this.paginateItems((startIndex) => {
      const params = new URLSearchParams({
        IncludeItemTypes: 'Audio',
        Recursive: 'true',
        Limit: API_PAGE_LIMIT.toString(),
        StartIndex: startIndex.toString(),
        UserId: this.userId!,
        Fields: 'Path,AlbumArtist,ArtistItems,Album,AlbumId',
      })
      return this.request<ItemsResult>(`/Items?${params}`)
    })
  }

  /**
   * Builds verified genre list from songs.
   * Only includes genres that actually exist in song metadata.
   */
  private buildGenresFromSongs(songs: LightweightSong[]): BaseItemDto[] {
    // Map: lowercase genre name -> canonical genre name (first occurrence)
    const uniqueGenreNames = new Map<string, string>()

    songs.forEach(song => {
      if (song.Genres) {
        song.Genres.forEach(genreName => {
          const lowerName = genreName.toLowerCase()
          if (!uniqueGenreNames.has(lowerName)) {
            uniqueGenreNames.set(lowerName, genreName)
          }
        })
      }
    })

    // Build genre objects with simple name-based IDs
    const genres: BaseItemDto[] = []
    for (const [lowerName, canonicalName] of uniqueGenreNames) {
      genres.push({
        Id: lowerName.replace(/\s+/g, '-'),
        Name: canonicalName,
        Type: 'Genre',
      })
    }

    return genres
  }

  /**
   * Distributes songs to genre caches based on their genre metadata.
   */
  private distributeSongsToGenres(
    songs: LightweightSong[],
    genres: BaseItemDto[],
    store: ReturnType<typeof useMusicStore.getState>
  ): void {
    for (const genre of genres) {
      if (!genre.Name || !genre.Id) continue

      const genreSongs = songs.filter(song =>
        song.Genres?.some(g => g.toLowerCase() === genre.Name!.toLowerCase())
      )

      store.setGenreSongs(genre.Id, genreSongs)
    }
  }

  async syncLibrary(options: { scope: 'full' | 'incremental' } = { scope: 'incremental' }, onProgress?: (progress: number) => void): Promise<void> {
    const store = useMusicStore.getState()

    if (options.scope === 'incremental') {
      // True incremental sync - only fetch songs changed since last sync
      const lastSync = store.lastSyncCompleted

      // Always refresh genres (they might have new ones)
      const genres = await this.getGenres(false)

      // Fetch only songs modified since last sync (or recent songs if no last sync)
      let changedSongs: BaseItemDto[] = []

      if (lastSync) {
        // Get songs modified since last sync
        changedSongs = await this.paginateItems(
          (startIndex) => this.getSongs({
            minDateLastSaved: new Date(lastSync),
            limit: API_PAGE_LIMIT,
            startIndex
          }, true),
          { safetyLimit: 10000 }
        )
      } else {
        // First sync - get recent songs to start the cache
        const result = await this.getSongs({
          limit: ARTIST_FETCH_LIMIT,
          sortBy: ['DateLastSaved'],
          sortOrder: 'Descending'
        })
        changedSongs = result.Items || []
      }

      // Convert to lightweight format
      const lightweightChangedSongs: LightweightSong[] = changedSongs.map(song => ({
        Id: song.Id,
        Name: song.Name,
        AlbumArtist: song.AlbumArtist,
        ArtistItems: song.ArtistItems,
        Artists: song.Artists,
        Album: song.Album,
        AlbumId: song.AlbumId,
        IndexNumber: song.IndexNumber,
        ProductionYear: song.ProductionYear,
        PremiereDate: song.PremiereDate,
        DateCreated: song.DateCreated,
        RunTimeTicks: song.RunTimeTicks,
        Genres: song.Genres,
        Grouping: extractGroupingFromTags(song.Tags),
        Bpm: extractBpmFromTags(song.Tags)
      }))

      // Merge with existing cache: update modified songs in place, append new ones
      const existingSongs = store.songs
      const mergedSongs = mergeLightweightSongs(existingSongs, lightweightChangedSongs)
      const existingIds = new Set(existingSongs.map(s => s.Id))
      const newSongs = lightweightChangedSongs.filter(s => !existingIds.has(s.Id))

      // Update the cache with error handling
      try {
        store.setSongs(mergedSongs)
      } catch (error) {
        if (error instanceof DOMException && error.name === 'QuotaExceededError') {
          throw new Error('Storage quota exceeded. Please clear some data or use a smaller sync scope.')
        }
        throw error
      }

      // Optimize: only update genres that contain changed songs (new or modified)
      const affectedGenres = new Set<string>()
      lightweightChangedSongs.forEach(song => {
        song.Genres?.forEach(genreName => {
          genres.forEach(genre => {
            if (genre.Name?.toLowerCase() === genreName.toLowerCase()) {
              affectedGenres.add(genre.Id!)
            }
          })
        })
      })

      // Update only affected genres: update modified songs in place, append new ones
      const changedSongsByGenre = new Map(lightweightChangedSongs.map(s => [s.Id, s]))
      const genreUpdatePromises = Array.from(affectedGenres).map(async (genreId) => {
        const genre = genres.find(g => g.Id === genreId)
        if (!genre?.Name) return

        const existingGenreSongs = store.genreSongs[genreId] || []

        // Update existing songs in place
        const updatedGenreSongs = existingGenreSongs.map(s => changedSongsByGenre.get(s.Id) ?? s)

        // Append truly new songs that belong to this genre
        const existingGenreIds = new Set(existingGenreSongs.map(s => s.Id))
        const additionalSongs = newSongs.filter(song =>
          !existingGenreIds.has(song.Id) &&
          song.Genres?.some(g => g.toLowerCase() === genre.Name!.toLowerCase())
        )
        updatedGenreSongs.push(...additionalSongs)

        store.setGenreSongs(genreId, updatedGenreSongs)
      })

      await Promise.all(genreUpdatePromises)

      // Deletions don't show up in a MinDateLastSaved query, so songs removed
      // while no socket was listening would stay cached forever. A cache
      // larger than the server's song count means something was deleted:
      // fetch the server's Ids and drop the rest. Skipped on an empty answer
      // so a server mid-rescan can't wipe the cache.
      // Best effort: the merge above already succeeded, so a failure here
      // shouldn't fail the sync. The next sync retries.
      try {
        const serverSongCount = await this.getSongCount()
        const cachedSongs = useMusicStore.getState().songs
        if (cachedSongs.length > serverSongCount) {
          const serverIds = await this.fetchAllSongIds()
          if (serverIds.size > 0) {
            const removedIds = cachedSongs.filter(s => !serverIds.has(s.Id)).map(s => s.Id)
            logger.log(`[syncLibrary] Removing ${removedIds.length} songs deleted on the server`)
            useMusicStore.getState().removeSongs(removedIds)
          }
        }
      } catch (error) {
        logger.warn('[syncLibrary] Could not check for deleted songs', error)
      }

      // Backfill: populate any empty genre caches from the full songs list.
      // If a genre cache was never populated (e.g. recommendations tried it
      // before the first full sync finished), incremental sync won't fill it
      // because no *changed* songs triggered an update for that genre.
      const allCachedSongs = store.songs
      if (allCachedSongs.length > 0) {
        for (const genre of genres) {
          if (!genre.Name || !genre.Id) continue
          if (store.genreSongs[genre.Id]?.length > 0) continue
          const songs = allCachedSongs.filter(song =>
            song.Genres?.some(g => g.toLowerCase() === genre.Name!.toLowerCase())
          )
          if (songs.length > 0) {
            store.setGenreSongs(genre.Id, songs)
          }
        }
      }

      await this.syncSearchCatalog()
      return
    }

    // Full sync - clear everything and rebuild
    // Optimized: fetch all songs ONCE and distribute to genres
    this.clearGenresCache()
    store.clearGenreSongs()

    logger.log('[syncLibrary] Full sync: fetching all songs...')
    const allSongs = await this.fetchAllSongsLightweight(onProgress)
    logger.log(`[syncLibrary] Fetched ${allSongs.length} songs`)

    // Build verified genre list from actual song metadata
    const genres = this.buildGenresFromSongs(allSongs)
    logger.log(`[syncLibrary] Found ${genres.length} genres in songs`)

    // Update genre cache and timestamps
    const now = Date.now()
    store.setGenres(genres)
    useMusicStore.setState({
      genresLastUpdated: now,
      genresLastChecked: now
    })
    this.genresCache = genres

    // Update main songs cache
    store.setSongs(allSongs)

    // Distribute songs to genre caches (no additional fetches!)
    this.distributeSongsToGenres(allSongs, genres, store)

    await this.syncSearchCatalog()
    logger.log('[syncLibrary] Full sync complete')
  }

  async search(query: string, limit: number = 20, filters?: { genres?: string[]; years?: number[] }): Promise<SearchResult> {
    // Normalize quotes in the query for flexible matching
    const normalizedQuery = query ? normalizeQuotes(query.trim()) : ''
    const hasQuery = normalizedQuery.length > 0

    // Jellyfin API typically requires 3+ characters for artist search
    // For short queries, we'll fetch all artists and filter client-side
    const queryLength = normalizedQuery.length
    const shouldFetchAllArtists = hasQuery && queryLength < 3

    // Build server-side filter options
    const serverFilters: GetItemsOptions = {}
    if (filters?.genres?.length) {
      serverFilters.genres = filters.genres
    }
    if (filters?.years?.length) {
      serverFilters.years = filters.years
    }

    const searchOptions: GetItemsOptions = {
      limit,
      includeItemTypes: ['MusicAlbum', 'Playlist', 'Audio'],
      recursive: true,
      ...serverFilters,
    }

    // Always add searchTerm if there's a query (for albums, playlists, songs)
    // For artists, we handle short queries separately by fetching all and filtering client-side
    if (hasQuery) {
      searchOptions.searchTerm = normalizedQuery
      // Only include MusicArtist in server search if query is 3+ chars (API requirement)
      // For shorter queries, we'll fetch all artists separately and filter client-side
      if (queryLength >= 3) {
        searchOptions.includeItemTypes = ['MusicArtist', 'MusicAlbum', 'Playlist', 'Audio']
      }
    }

    // Use /Items? with buildQueryString to get full item data with all fields needed for filtering
    const queryString = this.buildQueryString(searchOptions)

    const allResults = await this.request<ItemsResult>(`/Items?${queryString}`)
    
    // Separate results by type
    let artists: BaseItemDto[] = []
    const albums: BaseItemDto[] = []
    const playlists: BaseItemDto[] = []
    const songs: BaseItemDto[] = []
    const songIds = new Set<string>() // Track song IDs to deduplicate
    
    allResults.Items.forEach(item => {
      if (item.Type === 'MusicArtist') {
        artists.push(item)
      } else if (item.Type === 'MusicAlbum') {
        albums.push(item)
      } else if (item.Type === 'Playlist') {
        playlists.push(item)
      } else if (item.Type === 'Audio') {
        songs.push(item)
        songIds.add(item.Id)
      }
    })

    // If query is short (< 3 chars), fetch all artists and filter client-side
    if (shouldFetchAllArtists) {
      try {
        const allArtistsResult = await this.getArtists({ limit: ARTIST_FETCH_LIMIT })
        const queryLower = normalizedQuery.toLowerCase()
        
        // Filter artists client-side with normalized matching
        artists = (allArtistsResult.Items || []).filter(artist => {
          const artistName = normalizeQuotes(artist.Name || '')
          return artistName.toLowerCase().includes(queryLower)
        })
      } catch (error) {
        logger.error('Failed to fetch all artists for short query:', error)
        // Keep the empty artists array if fetch fails
      }
    }

    // If there's a search query, also fetch songs from matching artists (batched into single call)
    if (hasQuery && artists.length > 0) {
      const queryLower = normalizedQuery.toLowerCase()

      // Filter artists that match the query (case-insensitive, with normalized quotes)
      const matchingArtists = artists.filter(artist => {
        const artistName = normalizeQuotes(artist.Name || '')
        return artistName.toLowerCase().includes(queryLower)
      })

      // Batch fetch songs from all matching artists in a single API call
      if (matchingArtists.length > 0) {
        try {
          const artistIds = matchingArtists.map(a => a.Id)
          const query = this.buildQueryString({
            artistIds,
            includeItemTypes: ['Audio'],
            recursive: true,
          })
          const artistSongsResult = await this.request<ItemsResult>(`/Items?${query}`)

          // Add songs, deduplicating by ID
          artistSongsResult.Items.forEach(song => {
            if (!songIds.has(song.Id)) {
              songs.push(song)
              songIds.add(song.Id)
            }
          })
        } catch (err) {
          logger.error('Failed to fetch songs for matching artists:', err)
        }
      }
    }

    // Parse Tags to Grouping and BPM for songs (so client-side filters work)
    const songsWithGrouping = songs.map(song => ({
      ...song,
      Grouping: extractGroupingFromTags(song.Tags),
      Bpm: extractBpmFromTags(song.Tags)
    }))

    return {
      Artists: { Items: artists, TotalRecordCount: artists.length, StartIndex: 0 },
      Albums: { Items: albums, TotalRecordCount: albums.length, StartIndex: 0 },
      Playlists: { Items: playlists, TotalRecordCount: playlists.length, StartIndex: 0 },
      Songs: { Items: songsWithGrouping, TotalRecordCount: songsWithGrouping.length, StartIndex: 0 },
    }
  }

  async getRecentlyAdded(limit: number = 20): Promise<ItemsResult> {
    if (!this.userId || !this.baseUrl) {
      throw new Error('Not authenticated')
    }
    // Use /Items endpoint instead of /Items/Latest for better Limit parameter support
    const query = this.buildQueryString({
      limit,
      includeItemTypes: ['MusicAlbum'],
      recursive: true,
      sortBy: ['DateCreated'],
      sortOrder: 'Descending',
    })
    const result = await this.request<ItemsResult>(`/Items?${query}`)
    return result
  }

  async getAlbumTracks(albumId: string): Promise<BaseItemDto[]> {
    // Ensure we request Genres and Grouping fields so recommendations/filtering can work
    const query = new URLSearchParams({
      ParentId: albumId,
      IncludeItemTypes: 'Audio',
      SortBy: 'ParentIndexNumber,IndexNumber',
      SortOrder: 'Ascending',
      UserId: this.userId,
      Fields: 'PrimaryImageAspectRatio,Genres,Grouping',
    })
    const result = await this.request<ItemsResult>(`/Items?${query}`)
    return result.Items
  }

  async getArtistItems(artistId: string): Promise<{ albums: BaseItemDto[], songs: BaseItemDto[] }> {
    const query = new URLSearchParams({
      ArtistIds: artistId,
      IncludeItemTypes: 'MusicAlbum,Audio',
      Recursive: 'true',
      UserId: this.userId,
      Fields: 'PrimaryImageAspectRatio,Genres,Grouping,Tags,AlbumArtists',
    })
    const result = await this.request<ItemsResult>(`/Items?${query}`)
    
    const albums: BaseItemDto[] = []
    const songs: BaseItemDto[] = []
    
    result.Items.forEach(item => {
      if (item.Type === 'MusicAlbum') {
        albums.push(item)
      } else if (item.Type === 'Audio') {
        songs.push(item)
      }
    })

    return { albums, songs }
  }

  /**
   * Ids of the albums where the artist is credited as the album artist.
   * getArtistItems filters by ArtistIds, which also matches track artists, so
   * this is needed to tell "albums by" from "appears on".
   */
  async getArtistAlbumIdsAsAlbumArtist(artistId: string): Promise<Set<string>> {
    const query = new URLSearchParams({
      AlbumArtistIds: artistId,
      IncludeItemTypes: 'MusicAlbum',
      Recursive: 'true',
      UserId: this.userId,
      Fields: 'PrimaryImageAspectRatio',
    })
    const result = await this.request<ItemsResult>(`/Items?${query}`)
    return new Set(result.Items.map(album => album.Id))
  }

  async getPlaylists(options: GetItemsOptions = {}): Promise<ItemsResult> {
    const query = this.buildQueryString({
      ...options,
      includeItemTypes: ['Playlist'],
      recursive: true,
    })
    return this.request<ItemsResult>(`/Items?${query}`)
  }

  async markItemAsPlayed(itemId: string): Promise<void> {
    if (!this.userId || !this.baseUrl || !itemId) {
      throw new Error('Not authenticated or invalid item ID')
    }
    try {
      await this.request(`/Users/${this.userId}/PlayedItems/${itemId}`, {
        method: 'POST',
      })
    } catch (error) {
      // Log error but don't throw - playback should continue even if reporting fails
      logger.warn('Failed to mark item as played:', error)
    }
  }

  async createPlaylist(name: string, songIds: string[] = []): Promise<{ Id: string }> {
    if (!this.userId || !this.baseUrl) {
      throw new Error('Not authenticated')
    }
    return this.request<{ Id: string }>('/Playlists', {
      method: 'POST',
      body: JSON.stringify({
        Name: name,
        Ids: songIds,
        UserId: this.userId,
        MediaType: 'Audio',
      }),
    })
  }

  async deleteItem(itemId: string): Promise<void> {
    if (!this.userId || !this.baseUrl || !itemId) {
      throw new Error('Not authenticated or invalid item ID')
    }
    await this.requestVoid(`/Items/${itemId}`, {
      method: 'DELETE',
    })
  }

  async updatePlaylist(playlistId: string, name: string): Promise<void> {
    if (!this.userId || !this.baseUrl || !playlistId) {
      throw new Error('Not authenticated or invalid playlist ID')
    }
    await this.requestVoid(`/Playlists/${playlistId}`, {
      method: 'POST',
      body: JSON.stringify({
        Name: name,
        UserId: this.userId,
      }),
    })
  }

  async uploadItemImage(itemId: string, imageData: string, contentType: string): Promise<void> {
    if (!this.baseUrl || !itemId) {
      throw new Error('Not authenticated or invalid item ID')
    }
    await this.requestVoid(`/Items/${itemId}/Images/Primary`, {
      method: 'POST',
      headers: {
        'Content-Type': contentType,
      },
      body: imageData,
    })
  }

  async deleteItemImage(itemId: string): Promise<void> {
    if (!this.baseUrl || !itemId) {
      throw new Error('Not authenticated or invalid item ID')
    }
    await this.requestVoid(`/Items/${itemId}/Images/Primary`, {
      method: 'DELETE',
    })
  }

  async addItemsToPlaylist(playlistId: string, itemIds: string[]): Promise<void> {
    if (!this.userId || !this.baseUrl || !playlistId || itemIds.length === 0) {
      throw new Error('Not authenticated or invalid parameters')
    }
    // Jellyfin 12 allows duplicate entries, but gives every copy of a song the
    // same PlaylistItemId, so removing one removes them all. Skip songs already
    // in the playlist, which is what 10.11 does on its own.
    const existingIds = new Set((await this.getPlaylistItems(playlistId)).map(item => item.Id))
    const newIds = [...new Set(itemIds)].filter(id => !existingIds.has(id))
    // Batch in chunks of 100 to avoid URL length limits
    const BATCH_SIZE = 100
    for (let i = 0; i < newIds.length; i += BATCH_SIZE) {
      const batch = newIds.slice(i, i + BATCH_SIZE)
      const query = new URLSearchParams({
        ids: batch.join(','),
        userId: this.userId,
      })
      await this.requestVoid(`/Playlists/${playlistId}/Items?${query}`, {
        method: 'POST',
      })
    }
  }

  async movePlaylistItem(playlistId: string, itemId: string, newIndex: number): Promise<void> {
    if (!this.userId || !this.baseUrl || !playlistId || !itemId) {
      throw new Error('Not authenticated or invalid parameters')
    }
    await this.requestVoid(`/Playlists/${playlistId}/Items/${itemId}/Move/${newIndex}`, {
      method: 'POST',
    })
  }

  async removeItemsFromPlaylist(playlistId: string, entryIds: string[]): Promise<void> {
    if (!this.userId || !this.baseUrl || !playlistId || entryIds.length === 0) {
      throw new Error('Not authenticated or invalid parameters')
    }
    const query = new URLSearchParams({
      entryIds: entryIds.join(','),
    })
    await this.requestVoid(`/Playlists/${playlistId}/Items?${query}`, {
      method: 'DELETE',
    })
  }

  async getPlaylistItems(playlistId: string): Promise<BaseItemDto[]> {
    if (!this.userId || !this.baseUrl) {
      throw new Error('Not authenticated')
    }
    const query = new URLSearchParams({
      UserId: this.userId,
      Fields: 'PrimaryImageAspectRatio,Genres,Grouping',
    })
    const result = await this.request<ItemsResult>(
      `/Playlists/${playlistId}/Items?${query}`
    )
    return result.Items
  }

  // Lyrics cache (including "no lyrics" results) so track changes and modal opens
  // don't repeatedly hit the server — repeated 404s trip reverse-proxy WAFs like CrowdSec.
  private lyricsCache = new Map<string, LyricsResult | null>()
  private lyricsInFlight = new Map<string, Promise<LyricsResult | null>>()

  async getLyrics(itemId: string): Promise<LyricsResult | null> {
    if (!this.userId || !this.baseUrl || !itemId) {
      return null
    }
    if (this.lyricsCache.has(itemId)) {
      return this.lyricsCache.get(itemId) ?? null
    }
    const pending = this.lyricsInFlight.get(itemId)
    if (pending) return pending

    const promise = this.fetchLyrics(itemId).finally(() => {
      this.lyricsInFlight.delete(itemId)
    })
    this.lyricsInFlight.set(itemId, promise)
    return promise
  }

  private cacheLyrics(itemId: string, result: LyricsResult | null): LyricsResult | null {
    if (this.lyricsCache.size >= 500) {
      const oldest = this.lyricsCache.keys().next().value
      if (oldest !== undefined) this.lyricsCache.delete(oldest)
    }
    this.lyricsCache.set(itemId, result)
    return result
  }

  // Downloads a track's original audio file for client-side processing
  async fetchAudio(itemId: string, signal?: AbortSignal): Promise<ArrayBuffer> {
    const response = await fetch(`${this.baseUrl}/Audio/${itemId}/stream?static=true`, {
      headers: { 'Authorization': this.getAuthHeader() },
      // The <audio> element's copy is cached without CORS headers (Jellyfin only sends
      // them when the request has an Origin, and doesn't Vary on it), so bypass the cache
      cache: 'no-store',
      signal,
    })
    if (!response.ok) {
      throw new Error(`Audio download failed: ${response.status}`)
    }
    return response.arrayBuffer()
  }

  private async fetchLyrics(itemId: string): Promise<LyricsResult | null> {
    try {
      // Jellyfin 10.9+ lyrics endpoint; returns 404 when the track has no lyrics
      const response = await fetch(`${this.baseUrl}/Audio/${itemId}/Lyrics`, {
        headers: this.getHeaders(),
      })

      if (response.status === 404) {
        return this.cacheLyrics(itemId, null)
      }
      if (!response.ok) {
        // Transient/server error: don't cache, allow a later retry
        return null
      }

      const data = await response.json()
      let result: LyricsResult | null = null
      if (data.Lyrics && Array.isArray(data.Lyrics) && data.Lyrics.length > 0) {
        const lines: LyricsLine[] = data.Lyrics.map((line: { Text?: string; Start?: number }) => ({
          text: line.Text || '',
          // Jellyfin returns Start in ticks (10,000 ticks = 1ms)
          startSeconds: typeof line.Start === 'number' ? line.Start / 10_000_000 : undefined,
        }))
        result = { lines, isSynced: lines.some(l => l.startSeconds !== undefined) }
      } else if (typeof data === 'string') {
        result = { lines: data.split('\n').map((text: string) => ({ text })), isSynced: false }
      } else if (data.Text) {
        result = { lines: data.Text.split('\n').map((text: string) => ({ text })), isSynced: false }
      }
      return this.cacheLyrics(itemId, result)
    } catch (error) {
      logger.warn('[getLyrics] Failed to fetch lyrics:', error)
      return null
    }
  }

  // ==========================================================================
  // Sessions: playback reporting and remote control
  // ==========================================================================

  /** Tells the server this session plays audio and accepts remote control. */
  async postCapabilities(supportedCommands: string[]): Promise<void> {
    await this.requestVoid('/Sessions/Capabilities/Full', {
      method: 'POST',
      body: JSON.stringify({
        PlayableMediaTypes: ['Audio'],
        SupportedCommands: supportedCommands,
        SupportsMediaControl: true,
        SupportsPersistentIdentifier: true,
      }),
    })
  }

  async reportPlaybackStart(report: PlaybackReport): Promise<void> {
    await this.requestVoid('/Sessions/Playing', { method: 'POST', body: JSON.stringify(report) })
  }

  async reportPlaybackProgress(report: PlaybackReport): Promise<void> {
    await this.requestVoid('/Sessions/Playing/Progress', { method: 'POST', body: JSON.stringify(report) })
  }

  async reportPlaybackStopped(report: PlaybackStopReport): Promise<void> {
    await this.requestVoid('/Sessions/Playing/Stopped', { method: 'POST', body: JSON.stringify(report) })
  }

  /** Sessions this user can remote control (only ones with an open socket qualify). */
  async getControllableSessions(): Promise<SessionInfo[]> {
    if (!this.userId) return []
    const query = new URLSearchParams({ controllableByUserId: this.userId, activeWithinSeconds: '900' })
    return this.request<SessionInfo[]>(`/Sessions?${query}`)
  }

  /** Pause, Unpause, PlayPause, NextTrack, PreviousTrack, Seek, Stop */
  async sendPlaystateCommand(sessionId: string, command: string, seekPositionTicks?: number): Promise<void> {
    const query = seekPositionTicks !== undefined
      ? `?${new URLSearchParams({ seekPositionTicks: String(Math.round(seekPositionTicks)) })}`
      : ''
    await this.requestVoid(`/Sessions/${encodeURIComponent(sessionId)}/Playing/${command}${query}`, { method: 'POST' })
  }

  async sendGeneralCommand(sessionId: string, name: string, args: Record<string, string> = {}): Promise<void> {
    await this.requestVoid(`/Sessions/${encodeURIComponent(sessionId)}/Command`, {
      method: 'POST',
      body: JSON.stringify({ Name: name, Arguments: args }),
    })
  }

  /** Fetches songs by Id, in chunks so the URL stays short. Missing Ids are skipped. */
  async getItemsByIds(ids: string[]): Promise<BaseItemDto[]> {
    if (!this.userId || ids.length === 0) return []
    const CHUNK = 100
    const results: BaseItemDto[] = []
    for (let i = 0; i < ids.length; i += CHUNK) {
      const query = new URLSearchParams({
        UserId: this.userId,
        Ids: ids.slice(i, i + CHUNK).join(','),
        Fields: 'Genres',
      })
      const page = await this.request<ItemsResult>(`/Items?${query}`)
      results.push(...(page.Items || []))
    }
    return results
  }
}

export const jellyfinClient = new JellyfinClient()

