import { logger } from './logger'
import { getLockedLocalServerUrl } from './config'

const PROBE_TIMEOUT_MS = 2000

/**
 * Whether `url` would be blocked as Mixed Content from the current page.
 * Browsers refuse http:// subresources from an https:// origin, and won't
 * upgrade http://<ip-address> URLs. If the page is http (dev, local) anything
 * is allowed.
 */
function isMixedContentBlocked(url: string): boolean {
  if (typeof window === 'undefined') return false
  if (window.location.protocol !== 'https:') return false
  try {
    return new URL(url).protocol === 'http:'
  } catch {
    return false
  }
}

/**
 * The ID of the Jellyfin server at the given URL, or null if there's none reachable.
 * The ID is the same through every address of a server (LAN, VPN, public domain).
 */
async function fetchServerId(url: string): Promise<string | null> {
  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS)

  try {
    const response = await fetch(`${url.replace(/\/$/, '')}/System/Info/Public`, {
      signal: controller.signal,
      cache: 'no-store',
      // Another device could redirect to the real server and pass the ID check
      redirect: 'error',
    })
    if (!response.ok) return null
    const info: { Id?: unknown } | null = await response.json()
    return typeof info?.Id === 'string' && info.Id ? info.Id : null
  } catch {
    return null
  } finally {
    clearTimeout(timeoutId)
  }
}

/**
 * The ID of the server the user signed in to. Sessions from before the ID was
 * saved at login get it from the remote URL, once.
 */
async function getSignedInServerId(remoteUrl: string): Promise<string | null> {
  // Lazy import to avoid a circular dependency
  const { useAuthStore } = await import('../stores/authStore')
  const savedId = useAuthStore.getState().serverId
  if (savedId) return savedId

  const id = await fetchServerId(remoteUrl)
  if (id && useAuthStore.getState().serverUrl === remoteUrl) {
    useAuthStore.setState({ serverId: id })
  }
  return id
}

/**
 * Resolve the effective server URL.
 * If a local URL is configured, probe it first. Use it if it's reachable and is the
 * server the user signed in to, otherwise fall back to the remote URL. Without that
 * check, the access token would go to whatever device has the same address on
 * another network.
 */
export async function resolveServerUrl(remoteUrl: string, localUrl?: string): Promise<string> {
  if (!localUrl) return remoteUrl

  if (isMixedContentBlocked(localUrl)) {
    logger.log(`[serverUrl] Local URL ${localUrl} would be blocked as Mixed Content from HTTPS origin, skipping`)
    return remoteUrl
  }

  const [localId, signedInId] = await Promise.all([fetchServerId(localUrl), getSignedInServerId(remoteUrl)])
  if (localId && localId === signedInId) {
    logger.log(`[serverUrl] Local URL reachable, using: ${localUrl}`)
    return localUrl
  }

  const reason = !localId ? 'unreachable' : signedInId ? 'is a different server' : 'could not be verified'
  logger.log(`[serverUrl] Local URL ${reason}, falling back to: ${remoteUrl}`)
  return remoteUrl
}

/**
 * Re-probe the LAN URL and update jellyfinClient credentials if the resolved
 * server changed. Call this before operations (like sync) that should use
 * the best available server.
 */
export async function probeAndUpdateServerUrl(): Promise<void> {
  // Lazy imports to avoid circular dependencies
  const { useAuthStore } = await import('../stores/authStore')
  const { useSettingsStore } = await import('../stores/settingsStore')
  const { jellyfinClient } = await import('../api/jellyfin')

  const { serverUrl, accessToken, userId } = useAuthStore.getState()
  if (!serverUrl || !accessToken || !userId) return

  const localUrl = getLockedLocalServerUrl() || useSettingsStore.getState().localServerUrl
  if (!localUrl) return

  const resolved = await resolveServerUrl(serverUrl, localUrl)
  if (resolved.replace(/\/$/, '') !== jellyfinClient.serverBaseUrl) {
    jellyfinClient.setCredentials(resolved, accessToken, userId)
  }
}
