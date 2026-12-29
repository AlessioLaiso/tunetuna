import { create } from 'zustand'
import { devtools, persist } from 'zustand/middleware'
import { createLocalStorage } from '../utils/storage'
import { jellyfinClient } from '../api/jellyfin'
import { clearPlaybackTrackingState } from './playerStore'
import { clearArtistImageCache } from '../utils/artistImageCache'
import { resolveServerUrl } from '../utils/serverUrl'
import { useSettingsStore } from './settingsStore'
import { getLockedLocalServerUrl } from '../utils/config'
import { STORE_KEYS, INDEXEDDB_NAMES, USER_DATA_CACHES } from '../utils/constants'
import { logger } from '../utils/logger'

const LOGOUT_STEP_TIMEOUT_MS = 2000

/** Waits for a best-effort logout step, but not for long: logging out must work offline. */
async function settleWithin(step: Promise<unknown>): Promise<void> {
  await Promise.race([
    step.catch((err) => logger.warn('[authStore] Logout step failed', err)),
    new Promise(resolve => setTimeout(resolve, LOGOUT_STEP_TIMEOUT_MS)),
  ])
}

interface AuthState {
  serverUrl: string
  serverId: string
  username: string
  accessToken: string
  userId: string
  isAuthenticated: boolean
  login: (serverUrl: string, username: string, password: string) => Promise<void>
  /** Pass sessionExpired when the server already rejected the token. */
  logout: (options?: { sessionExpired?: boolean }) => Promise<void>
  setCredentials: (serverUrl: string, accessToken: string, userId: string) => void
}

export const useAuthStore = create<AuthState>()(
  devtools(persist(
    (set) => ({
      serverUrl: '',
      serverId: '',
      username: '',
      accessToken: '',
      userId: '',
      isAuthenticated: false,

      login: async (serverUrl: string, username: string, password: string) => {
        const response = await jellyfinClient.authenticate(serverUrl, username, password)
        set({
          serverUrl,
          serverId: response.ServerId ?? '',
          username,
          accessToken: response.AccessToken,
          userId: response.User.Id,
          isAuthenticated: true,
        })
        jellyfinClient.setCredentials(serverUrl, response.AccessToken, response.User.Id)
      },

      logout: async ({ sessionExpired = false } = {}) => {
        if (!sessionExpired) {
          // Send unsynced plays first: they're deleted below, and need the token
          // (lazy import: statsStore imports this store)
          await settleWithin(import('./statsStore').then(({ useStatsStore }) => useStatsStore.getState().syncToServer()))
          await settleWithin(jellyfinClient.revokeSession())
        }
        if (typeof caches !== 'undefined') {
          await settleWithin(Promise.all(USER_DATA_CACHES.map(name => caches.delete(name))))
        }

        // Clear playback tracking state to prevent memory leaks
        clearPlaybackTrackingState()

        // Clear in-memory caches
        clearArtistImageCache()

        // Clear all persisted stores to prevent data leaking between users
        localStorage.removeItem(STORE_KEYS.player)
        localStorage.removeItem(STORE_KEYS.settings)
        indexedDB.deleteDatabase(INDEXEDDB_NAMES.music)
        indexedDB.deleteDatabase(INDEXEDDB_NAMES.stats)
        indexedDB.deleteDatabase(INDEXEDDB_NAMES.recentlyPlayed)
        indexedDB.deleteDatabase(INDEXEDDB_NAMES.coverArt)

        // Clear in-memory API client credentials
        jellyfinClient.setCredentials('', '', '')

        // Reset auth state and remove auth storage last
        set({
          serverUrl: '',
          serverId: '',
          username: '',
          accessToken: '',
          userId: '',
          isAuthenticated: false,
        })
        localStorage.removeItem(STORE_KEYS.auth)

        // deleteDatabase is blocked while this page holds the DBs open, and the
        // in-memory stores still hold the previous user's data. Reload to drop both.
        window.location.replace('/')
      },

      setCredentials: (serverUrl: string, accessToken: string, userId: string) => {
        set({
          serverUrl,
          accessToken,
          userId,
          isAuthenticated: true,
        })
        jellyfinClient.setCredentials(serverUrl, accessToken, userId)
      },
    }),
    {
      name: STORE_KEYS.auth,
      storage: createLocalStorage<AuthState>(),
      onRehydrateStorage: () => (state) => {
        if (state?.isAuthenticated && state.serverUrl && state.accessToken && state.userId) {
          // Set credentials immediately with the remote URL so the app is usable right away
          jellyfinClient.setCredentials(state.serverUrl, state.accessToken, state.userId)

          // Then probe local URL in the background and switch if reachable
          const localUrl = getLockedLocalServerUrl() || useSettingsStore.getState().localServerUrl
          if (localUrl) {
            resolveServerUrl(state.serverUrl, localUrl)
              .then((resolved) => {
                if (resolved !== state.serverUrl) {
                  jellyfinClient.setCredentials(resolved, state.accessToken, state.userId)
                }
              })
              .catch((err) => {
                logger.warn('[authStore] resolveServerUrl failed during rehydrate', err)
              })
          }
        }
      },
    }
  ), { name: 'authStore' })
)

