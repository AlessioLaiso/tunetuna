import Fastify from 'fastify'
import cors from '@fastify/cors'
import Database from 'better-sqlite3'
import { mkdirSync } from 'fs'
import { createHash } from 'crypto'
import { dirname } from 'path'

const DATA_DIR = process.env.DATA_DIR || './data'
const DB_PATH = `${DATA_DIR}/stats.db`
const PORT = process.env.PORT || 3001

// Ensure data directory exists
try {
  mkdirSync(DATA_DIR, { recursive: true })
} catch (e) {
  // Directory may already exist
}

// Initialize SQLite database
const db = new Database(DB_PATH)

// Create tables if not exists
db.exec(`
  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_key TEXT NOT NULL,
    ts INTEGER NOT NULL,
    song_id TEXT NOT NULL,
    song_name TEXT NOT NULL,
    artist_ids TEXT NOT NULL,
    artist_names TEXT NOT NULL,
    album_id TEXT NOT NULL,
    album_name TEXT NOT NULL,
    genres TEXT NOT NULL,
    year INTEGER,
    duration_ms INTEGER NOT NULL,
    full_duration_ms INTEGER NOT NULL,
    created_at INTEGER DEFAULT (strftime('%s', 'now') * 1000)
  );

  CREATE INDEX IF NOT EXISTS idx_events_user_ts ON events(user_key, ts);

  CREATE TABLE IF NOT EXISTS library_snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_key TEXT NOT NULL,
    ts INTEGER NOT NULL,
    total_songs INTEGER NOT NULL,
    total_albums INTEGER NOT NULL,
    total_artists INTEGER NOT NULL,
    total_genres INTEGER NOT NULL,
    genres TEXT NOT NULL,
    decades TEXT NOT NULL,
    top_artists TEXT NOT NULL,
    is_baseline INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER DEFAULT (strftime('%s', 'now') * 1000)
  );

  CREATE INDEX IF NOT EXISTS idx_snapshots_user_ts ON library_snapshots(user_key, ts);
`)

// Prepared statements
const insertEvent = db.prepare(`
  INSERT INTO events (user_key, ts, song_id, song_name, artist_ids, artist_names, album_id, album_name, genres, year, duration_ms, full_duration_ms)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`)

const selectEvents = db.prepare(`
  SELECT ts, song_id, song_name, artist_ids, artist_names, album_id, album_name, genres, year, full_duration_ms
  FROM events
  WHERE user_key = ? AND ts >= ? AND ts <= ?
  ORDER BY ts ASC
`)

// Prepared statements for metadata updates - use COALESCE to only update non-null values
const updateSongMetadata = db.prepare(`
  UPDATE events
  SET
    song_name = COALESCE(?, song_name),
    artist_names = COALESCE(?, artist_names),
    album_name = COALESCE(?, album_name),
    genres = COALESCE(?, genres),
    year = COALESCE(?, year)
  WHERE user_key = ? AND song_id = ?
`)

const updateAlbumMetadata = db.prepare(`
  UPDATE events
  SET album_name = COALESCE(?, album_name)
  WHERE user_key = ? AND album_id = ?
`)

const insertMany = db.transaction((userKey, events) => {
  for (const e of events) {
    insertEvent.run(
      userKey,
      e.ts,
      e.songId,
      e.songName,
      JSON.stringify(e.artistIds),
      JSON.stringify(e.artistNames),
      e.albumId,
      e.albumName,
      JSON.stringify(e.genres),
      e.year,
      e.durationMs ?? e.fullDurationMs,
      e.fullDurationMs
    )
  }
})

// Remap events: update metadata for events matching old song IDs
const remapBySongId = db.prepare(`
  UPDATE events
  SET song_id = ?, song_name = ?, artist_ids = ?, artist_names = ?,
      album_id = ?, album_name = ?, genres = ?, year = ?
  WHERE user_key = ? AND song_id = ?
`)

const remapMany = db.transaction((userKey, mappings) => {
  let updated = 0
  for (const m of mappings) {
    const result = remapBySongId.run(
      m.newSongId, m.songName,
      JSON.stringify(m.artistIds), JSON.stringify(m.artistNames),
      m.albumId, m.albumName,
      JSON.stringify(m.genres), m.year ?? null,
      userKey, m.oldSongId
    )
    updated += result.changes
  }
  return updated
})

// Delete events by specific song IDs (batched to stay within SQLite variable limits)
const deleteBySongIds = db.transaction((userKey, songIds) => {
  let deleted = 0
  const BATCH_SIZE = 500
  for (let i = 0; i < songIds.length; i += BATCH_SIZE) {
    const batch = songIds.slice(i, i + BATCH_SIZE)
    const placeholders = batch.map(() => '?').join(',')
    const stmt = db.prepare(
      `DELETE FROM events WHERE user_key = ? AND song_id IN (${placeholders})`
    )
    deleted += stmt.run(userKey, ...batch).changes
  }
  return deleted
})

// Create Fastify server
const fastify = Fastify({
  logger: {
    serializers: {
      // Leave out the query string: Muspy feed URLs contain a private ID
      req: (request) => ({
        method: request.method,
        url: request.url.split('?')[0],
        host: request.host,
        remoteAddress: request.ip,
      }),
    },
  },
  disableRequestLogging: true,
  // Large enough to import many years of listening history (~300 bytes per play)
  bodyLimit: 25 * 1024 * 1024,
})

// Log requests, but skip health checks
fastify.addHook('onResponse', (request, reply, done) => {
  if (request.url !== '/api/stats/health') {
    request.log.info({ req: request, res: reply, responseTime: reply.elapsedTime }, 'request completed')
  }
  done()
})

// Register CORS - allow same-origin and configured origins
await fastify.register(cors, {
  origin: (origin, cb) => {
    // Allow requests with no origin (same-origin, mobile apps, curl)
    if (!origin) {
      cb(null, true)
      return
    }
    // Allow localhost for development
    if (origin.startsWith('http://localhost:') || origin.startsWith('http://127.0.0.1:')) {
      cb(null, true)
      return
    }
    // Allow configured origins via environment variable
    const allowedOrigins = process.env.CORS_ORIGINS?.split(',') || []
    if (allowedOrigins.includes(origin)) {
      cb(null, true)
      return
    }
    // Reject unknown origins
    cb(new Error('Not allowed by CORS'), false)
  },
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
  allowedHeaders: ['Content-Type', 'X-Stats-Token'],
})

// Successful verifications are cached so we don't hit Jellyfin on every request
const AUTH_CACHE_TTL_MS = 10 * 60 * 1000
const AUTH_CACHE_MAX_ENTRIES = 1000
const authCache = new Map()

/** Canonical form for comparing server URLs: ignores host case, default ports and trailing slashes. */
function normalizeServerUrl(serverUrl) {
  const url = new URL(serverUrl)
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Bad protocol')
  if (url.username || url.password || url.search || url.hash) throw new Error('Unexpected URL parts')
  return url.origin + url.pathname.replace(/\/+$/, '')
}

/**
 * Jellyfin servers whose users may store stats here: JELLYFIN_SERVER_URL, plus any
 * comma-separated STATS_ALLOWED_SERVER_URLS (other addresses devices signed in with).
 * When neither is set, any server is accepted, so anyone who can reach this API can make
 * it send requests to a URL of their choice and store data under their own server.
 */
const allowedServers = new Set(
  [process.env.JELLYFIN_SERVER_URL, ...(process.env.STATS_ALLOWED_SERVER_URLS || '').split(',')]
    .map(url => url?.trim())
    .filter(Boolean)
    .map(normalizeServerUrl)
)
if (allowedServers.size === 0) {
  fastify.log.warn('JELLYFIN_SERVER_URL is not set: accepting stats from users of any Jellyfin server')
}

// One message for every failure, so responses don't reveal what the target URL answered
const AUTH_ERROR = 'Could not verify stats access'

/**
 * Validates the auth token for a request.
 * The token is `<encodeURIComponent(serverUrl)>:<jellyfinAccessToken>`. We ask that Jellyfin
 * server who the token belongs to, then require the key to equal SHA-256(serverUrl::userId).
 * Any device logged in as the same Jellyfin user produces the same key, so stats stay shared
 * across devices, while nobody can read or write another user's stats without their token.
 */
async function validateAuth(key, token, request) {
  if (!token) {
    return { valid: false, error: 'Missing X-Stats-Token header' }
  }

  const cacheKey = `${key}\n${token}`
  const cachedUntil = authCache.get(cacheKey)
  if (cachedUntil && cachedUntil > Date.now()) {
    return { valid: true }
  }

  const fail = (reason, err) => {
    request.log.warn({ err }, `Stats auth failed: ${reason}`)
    return { valid: false, error: AUTH_ERROR }
  }

  const sep = token.indexOf(':')
  if (sep === -1) return fail('malformed token')
  let serverUrl
  let normalizedUrl
  try {
    serverUrl = decodeURIComponent(token.slice(0, sep))
    normalizedUrl = normalizeServerUrl(serverUrl)
  } catch {
    return fail('invalid server URL')
  }
  if (allowedServers.size > 0 && !allowedServers.has(normalizedUrl)) {
    return fail(`${normalizedUrl} is not JELLYFIN_SERVER_URL or in STATS_ALLOWED_SERVER_URLS`)
  }
  const accessToken = token.slice(sep + 1)

  let userId
  try {
    const response = await fetch(`${normalizedUrl}/Users/Me`, {
      headers: {
        Authorization: `MediaBrowser Token="${accessToken}"`,
        'X-Emby-Token': accessToken,
      },
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    })
    if (!response.ok) return fail(`Jellyfin answered ${response.status}`)
    userId = (await response.json())?.Id
  } catch (error) {
    return fail('could not reach Jellyfin', error)
  }

  // Hash the URL exactly as the client sent it: existing stats are stored under that key
  const expectedKey = createHash('sha256').update(`${serverUrl}::${userId}`).digest('hex')
  if (!userId || expectedKey !== key) {
    return fail('token does not match stats key')
  }

  if (authCache.size >= AUTH_CACHE_MAX_ENTRIES) authCache.clear()
  authCache.set(cacheKey, Date.now() + AUTH_CACHE_TTL_MS)
  return { valid: true }
}

/**
 * Escapes special characters in a string for use in SQL LIKE patterns.
 * Prevents SQL injection via LIKE wildcards.
 */
function escapeLikePattern(str) {
  return str
    .replace(/\\/g, '\\\\')  // Escape backslashes first
    .replace(/%/g, '\\%')    // Escape percent
    .replace(/_/g, '\\_')    // Escape underscore
    .replace(/"/g, '\\"')    // Escape quotes
}

// Validate a single event object
function validateEvent(event) {
  if (!event || typeof event !== 'object') return false
  if (typeof event.ts !== 'number' || event.ts <= 0) return false
  if (typeof event.songId !== 'string' || !event.songId) return false
  if (typeof event.songName !== 'string') return false
  if (!Array.isArray(event.artistIds)) return false
  if (!Array.isArray(event.artistNames)) return false
  if (typeof event.albumId !== 'string') return false
  if (typeof event.albumName !== 'string') return false
  if (!Array.isArray(event.genres)) return false
  if (typeof event.fullDurationMs !== 'number' || event.fullDurationMs < 0) return false
  // year can be null or a number
  if (event.year !== null && typeof event.year !== 'number') return false
  return true
}

// POST /api/stats/:key/events - Store events
fastify.post('/api/stats/:key/events', async (request, reply) => {
  const { key } = request.params
  // Accept token from header or body (body for sendBeacon which doesn't support headers)
  const body = request.body || {}
  const token = request.headers['x-stats-token'] || body._token
  const events = body._token ? body.events : body

  // Validate auth
  const auth = await validateAuth(key, token, request)
  if (!auth.valid) {
    return reply.status(401).send({ error: auth.error })
  }

  if (!Array.isArray(events) || events.length === 0) {
    return reply.status(400).send({ error: 'Events array required' })
  }

  // Validate all events before storing
  const validEvents = events.filter(validateEvent)
  if (validEvents.length === 0) {
    return reply.status(400).send({ error: 'No valid events in request' })
  }

  try {
    insertMany(key, validEvents)
    return { success: true, count: validEvents.length, skipped: events.length - validEvents.length }
  } catch (error) {
    fastify.log.error(error)
    return reply.status(500).send({ error: 'Failed to store events' })
  }
})

// Safely parse JSON with fallback
function safeJsonParse(str, fallback = []) {
  try {
    return JSON.parse(str)
  } catch {
    return fallback
  }
}

// GET /api/stats/:key/events - Fetch events
fastify.get('/api/stats/:key/events', async (request, reply) => {
  const { key } = request.params
  const token = request.headers['x-stats-token']
  const { from, to } = request.query

  // Validate auth
  const auth = await validateAuth(key, token, request)
  if (!auth.valid) {
    return reply.status(401).send({ error: auth.error })
  }

  if (!from || !to) {
    return reply.status(400).send({ error: 'from and to query params required' })
  }

  try {
    const rows = selectEvents.all(key, Number(from), Number(to))

    const events = rows.map(row => ({
      ts: row.ts,
      songId: row.song_id,
      songName: row.song_name,
      artistIds: safeJsonParse(row.artist_ids, []),
      artistNames: safeJsonParse(row.artist_names, []),
      albumId: row.album_id,
      albumName: row.album_name,
      genres: safeJsonParse(row.genres, []),
      year: row.year,
      fullDurationMs: row.full_duration_ms,
    }))

    return { events }
  } catch (error) {
    fastify.log.error(error)
    return reply.status(500).send({ error: 'Failed to fetch events' })
  }
})

// PUT /api/stats/:key/events/remap - Remap events from old song IDs to new metadata
fastify.put('/api/stats/:key/events/remap', async (request, reply) => {
  const { key } = request.params
  const token = request.headers['x-stats-token']
  const { mappings } = request.body || {}

  const auth = await validateAuth(key, token, request)
  if (!auth.valid) {
    return reply.status(401).send({ error: auth.error })
  }

  if (!Array.isArray(mappings) || mappings.length === 0) {
    return reply.status(400).send({ error: 'Mappings array required' })
  }

  // Validate each mapping
  for (const m of mappings) {
    if (!m.oldSongId || !m.newSongId || !m.songName || !Array.isArray(m.artistIds) || !Array.isArray(m.artistNames)) {
      return reply.status(400).send({ error: 'Invalid mapping: requires oldSongId, newSongId, songName, artistIds, artistNames' })
    }
  }

  try {
    const updated = remapMany(key, mappings)
    return { success: true, updated }
  } catch (error) {
    fastify.log.error(error)
    return reply.status(500).send({ error: 'Failed to remap events' })
  }
})

// DELETE /api/stats/:key/events/by-song-ids - Delete events matching specific song IDs
fastify.delete('/api/stats/:key/events/by-song-ids', async (request, reply) => {
  const { key } = request.params
  const token = request.headers['x-stats-token']
  const { songIds } = request.body || {}

  const auth = await validateAuth(key, token, request)
  if (!auth.valid) {
    return reply.status(401).send({ error: auth.error })
  }

  if (!Array.isArray(songIds) || songIds.length === 0) {
    return reply.status(400).send({ error: 'songIds array required' })
  }

  try {
    const deleted = deleteBySongIds(key, songIds)
    return { success: true, deleted }
  } catch (error) {
    fastify.log.error(error)
    return reply.status(500).send({ error: 'Failed to delete events' })
  }
})

// DELETE /api/stats/:key/events - Delete all events for a user
fastify.delete('/api/stats/:key/events', async (request, reply) => {
  const { key } = request.params
  const token = request.headers['x-stats-token']

  // Validate auth
  const auth = await validateAuth(key, token, request)
  if (!auth.valid) {
    return reply.status(401).send({ error: auth.error })
  }

  try {
    const deleteEvents = db.prepare('DELETE FROM events WHERE user_key = ?')
    const result = deleteEvents.run(key)
    return { success: true, deleted: result.changes }
  } catch (error) {
    fastify.log.error(error)
    return reply.status(500).send({ error: 'Failed to delete events' })
  }
})

// PATCH /api/stats/:key/events/metadata - Update metadata for existing events
// Body: { itemType: 'song' | 'album' | 'artist', itemId: string, metadata: { songName?, artistNames?, albumName?, genres?, year? } }
fastify.patch('/api/stats/:key/events/metadata', async (request, reply) => {
  const { key } = request.params
  const token = request.headers['x-stats-token']
  const { itemType, itemId, metadata } = request.body || {}

  // Validate auth
  const auth = await validateAuth(key, token, request)
  if (!auth.valid) {
    return reply.status(401).send({ error: auth.error })
  }

  if (!itemType || !itemId || !metadata) {
    return reply.status(400).send({ error: 'itemType, itemId, and metadata required' })
  }

  if (!['song', 'album', 'artist'].includes(itemType)) {
    return reply.status(400).send({ error: 'itemType must be song, album, or artist' })
  }

  try {
    let result

    if (itemType === 'song') {
      // Update all fields for a specific song
      result = updateSongMetadata.run(
        metadata.songName ?? null,
        metadata.artistNames ? JSON.stringify(metadata.artistNames) : null,
        metadata.albumName ?? null,
        metadata.genres ? JSON.stringify(metadata.genres) : null,
        metadata.year ?? null,
        key,
        itemId
      )
    } else if (itemType === 'album') {
      // Update album name for all events with this album
      result = updateAlbumMetadata.run(
        metadata.albumName ?? null,
        key,
        itemId
      )
    } else if (itemType === 'artist') {
      // For artist updates, we need to update events that contain this artist
      // This is more complex because artistIds is stored as JSON array
      // We'll use a custom update that checks if the artist ID is in the array

      // Escape special characters to prevent SQL injection via LIKE pattern
      const escapedItemId = escapeLikePattern(itemId)
      const selectByArtist = db.prepare(`
        SELECT id, artist_ids, artist_names FROM events
        WHERE user_key = ? AND artist_ids LIKE ? ESCAPE '\\'
      `)
      const updateById = db.prepare(`
        UPDATE events SET artist_names = ? WHERE id = ?
      `)

      const rows = selectByArtist.all(key, `%"${escapedItemId}"%`)
      let updated = 0

      for (const row of rows) {
        const artistIds = safeJsonParse(row.artist_ids, [])
        const artistNames = safeJsonParse(row.artist_names, [])
        const idx = artistIds.indexOf(itemId)

        if (idx !== -1 && metadata.artistNames && metadata.artistNames[0]) {
          // Update the artist name at this index
          artistNames[idx] = metadata.artistNames[0]
          updateById.run(JSON.stringify(artistNames), row.id)
          updated++
        }
      }

      result = { changes: updated }
    }

    return { success: true, updated: result?.changes || 0 }
  } catch (error) {
    fastify.log.error(error)
    return reply.status(500).send({ error: 'Failed to update metadata' })
  }
})

// ============================================================================
// Library Snapshots
// ============================================================================

const insertSnapshot = db.prepare(`
  INSERT INTO library_snapshots (user_key, ts, total_songs, total_albums, total_artists, total_genres, genres, decades, top_artists, is_baseline)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`)

const selectSnapshots = db.prepare(`
  SELECT ts, total_songs, total_albums, total_artists, total_genres, genres, decades, top_artists, is_baseline
  FROM library_snapshots
  WHERE user_key = ?
  ORDER BY ts ASC
`)

const deleteAllSnapshots = db.prepare(`
  DELETE FROM library_snapshots WHERE user_key = ?
`)

const deleteSnapshotsInRange = db.prepare(`
  DELETE FROM library_snapshots
  WHERE user_key = ? AND ts >= ? AND ts < ? AND is_baseline = 0
`)

function validateSnapshot(s) {
  if (!s || typeof s !== 'object') return false
  if (typeof s.ts !== 'number' || s.ts <= 0) return false
  if (typeof s.totalSongs !== 'number') return false
  if (typeof s.totalAlbums !== 'number') return false
  if (typeof s.totalArtists !== 'number') return false
  if (typeof s.totalGenres !== 'number') return false
  if (!s.genres || typeof s.genres !== 'object') return false
  if (!s.decades || typeof s.decades !== 'object') return false
  if (!Array.isArray(s.topArtists)) return false
  return true
}

// POST /api/stats/:key/library-snapshots - Store one or more snapshots
fastify.post('/api/stats/:key/library-snapshots', async (request, reply) => {
  const { key } = request.params
  const token = request.headers['x-stats-token']
  const { snapshots } = request.body || {}

  const auth = await validateAuth(key, token, request)
  if (!auth.valid) {
    return reply.status(401).send({ error: auth.error })
  }

  if (!Array.isArray(snapshots) || snapshots.length === 0) {
    return reply.status(400).send({ error: 'snapshots array required' })
  }

  const valid = snapshots.filter(validateSnapshot)
  if (valid.length === 0) {
    return reply.status(400).send({ error: 'No valid snapshots in request' })
  }

  try {
    const insertAll = db.transaction((items) => {
      for (const s of items) {
        insertSnapshot.run(
          key,
          s.ts,
          s.totalSongs,
          s.totalAlbums,
          s.totalArtists,
          s.totalGenres,
          JSON.stringify(s.genres),
          JSON.stringify(s.decades),
          JSON.stringify(s.topArtists),
          s.isBaseline ? 1 : 0
        )
      }
    })
    insertAll(valid)
    return { success: true, count: valid.length }
  } catch (error) {
    fastify.log.error(error)
    return reply.status(500).send({ error: 'Failed to store snapshots' })
  }
})

// GET /api/stats/:key/library-snapshots - Fetch all snapshots
fastify.get('/api/stats/:key/library-snapshots', async (request, reply) => {
  const { key } = request.params
  const token = request.headers['x-stats-token']

  const auth = await validateAuth(key, token, request)
  if (!auth.valid) {
    return reply.status(401).send({ error: auth.error })
  }

  try {
    const rows = selectSnapshots.all(key)
    const snapshots = rows.map(r => ({
      ts: r.ts,
      totalSongs: r.total_songs,
      totalAlbums: r.total_albums,
      totalArtists: r.total_artists,
      totalGenres: r.total_genres,
      genres: safeJsonParse(r.genres, {}),
      decades: safeJsonParse(r.decades, {}),
      topArtists: safeJsonParse(r.top_artists, []),
      isBaseline: r.is_baseline === 1,
    }))
    return { snapshots }
  } catch (error) {
    fastify.log.error(error)
    return reply.status(500).send({ error: 'Failed to fetch snapshots' })
  }
})

// DELETE /api/stats/:key/library-snapshots/month?fromTs=&toTs= - Delete non-baseline snapshots in [fromTs, toTs)
fastify.delete('/api/stats/:key/library-snapshots/month', async (request, reply) => {
  const { key } = request.params
  const token = request.headers['x-stats-token']
  const fromTs = Number(request.query?.fromTs)
  const toTs = Number(request.query?.toTs)

  const auth = await validateAuth(key, token, request)
  if (!auth.valid) {
    return reply.status(401).send({ error: auth.error })
  }

  if (!Number.isFinite(fromTs) || !Number.isFinite(toTs) || fromTs <= 0 || toTs <= fromTs) {
    return reply.status(400).send({ error: 'fromTs and toTs (with toTs > fromTs) required' })
  }

  try {
    const result = deleteSnapshotsInRange.run(key, fromTs, toTs)
    return { success: true, deleted: result.changes }
  } catch (error) {
    fastify.log.error(error)
    return reply.status(500).send({ error: 'Failed to delete snapshots' })
  }
})

// DELETE /api/stats/:key/library-snapshots - Delete all snapshots for user
fastify.delete('/api/stats/:key/library-snapshots', async (request, reply) => {
  const { key } = request.params
  const token = request.headers['x-stats-token']

  const auth = await validateAuth(key, token, request)
  if (!auth.valid) {
    return reply.status(401).send({ error: auth.error })
  }

  try {
    const result = deleteAllSnapshots.run(key)
    return { success: true, deleted: result.changes }
  } catch (error) {
    fastify.log.error(error)
    return reply.status(500).send({ error: 'Failed to delete snapshots' })
  }
})

// Health check (no auth required)
fastify.get('/api/stats/health', async () => {
  return { status: 'ok' }
})

// Proxy for Apple Music RSS (no auth required, public data)
fastify.get('/api/stats/proxy/apple-music/:country/:limit', async (request, reply) => {
  const { country, limit } = request.params

  // Validate params to prevent path traversal
  if (!/^[a-z]{2}$/i.test(country)) {
    return reply.status(400).send({ error: 'Invalid country code' })
  }
  const numLimit = parseInt(limit, 10)
  if (isNaN(numLimit) || numLimit < 1 || numLimit > 200) {
    return reply.status(400).send({ error: 'Invalid limit' })
  }

  const url = `https://rss.marketingtools.apple.com/api/v2/${country}/music/most-played/${numLimit}/songs.json`

  try {
    const response = await fetch(url)
    if (!response.ok) {
      return reply.status(response.status).send({ error: 'Apple Music RSS failed' })
    }
    const data = await response.json()
    return data
  } catch (error) {
    fastify.log.error(error)
    return reply.status(500).send({ error: 'Failed to fetch Apple Music RSS' })
  }
})

// Proxy for Muspy RSS feed (no auth required, public data)
fastify.get('/api/stats/proxy/muspy-rss', async (request, reply) => {
  const { url } = request.query
  try {
    const parsed = new URL(url || '')
    if (parsed.hostname !== 'muspy.com' || parsed.protocol !== 'https:') {
      return reply.status(400).send({ error: 'Valid Muspy URL required' })
    }
  } catch {
    return reply.status(400).send({ error: 'Valid Muspy URL required' })
  }

  try {
    const response = await fetch(url)
    if (!response.ok) {
      return reply.status(response.status).send({ error: 'Muspy RSS failed' })
    }
    const text = await response.text()
    reply.header('Content-Type', 'application/atom+xml; charset=utf-8')
    return reply.send(text)
  } catch (error) {
    fastify.log.error(error)
    return reply.status(500).send({ error: 'Failed to fetch Muspy RSS' })
  }
})

// Proxy for Discogs API (forwards Authorization header from client)
fastify.get('/api/stats/proxy/discogs/*', async (request, reply) => {
  const path = request.params['*']
  const authorization = request.headers['authorization']

  if (!authorization || !authorization.startsWith('Discogs ')) {
    return reply.status(401).send({ error: 'Discogs authorization required' })
  }

  // Build target URL preserving path and query string
  const targetUrl = new URL(`https://api.discogs.com/${path}`)
  const query = request.query
  for (const [key, value] of Object.entries(query)) {
    targetUrl.searchParams.set(key, value)
  }

  try {
    const response = await fetch(targetUrl.toString(), {
      headers: {
        Authorization: authorization,
        'User-Agent': 'TuneTuna/1.0',
      },
    })

    // Forward status and content type
    reply.status(response.status)
    const contentType = response.headers.get('content-type')
    if (contentType) {
      reply.header('Content-Type', contentType)
    }

    const data = await response.text()
    return reply.send(data)
  } catch (error) {
    fastify.log.error(error)
    return reply.status(502).send({ error: 'Failed to proxy Discogs request' })
  }
})

// Start server
try {
  await fastify.listen({ port: PORT, host: '0.0.0.0' })
} catch (err) {
  fastify.log.error(err)
  process.exit(1)
}
