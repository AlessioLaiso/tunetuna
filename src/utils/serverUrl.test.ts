import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resolveServerUrl } from './serverUrl'

const auth = vi.hoisted(() => ({ state: { serverUrl: '', serverId: '' } }))
vi.mock('../stores/authStore', () => ({
  useAuthStore: {
    getState: () => auth.state,
    setState: (partial: Partial<typeof auth.state>) => Object.assign(auth.state, partial),
  },
}))

const REMOTE = 'https://music.example.com'
const LAN = 'http://192.168.1.10:8096'
const TAILSCALE = 'http://100.101.102.103:8096'

/** Servers by address; anything else is unreachable. */
function stubServers(servers: Record<string, unknown>) {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const base = url.replace('/System/Info/Public', '')
    if (!(base in servers)) throw new TypeError('Failed to fetch')
    return new Response(JSON.stringify(servers[base]))
  }))
}

describe('resolveServerUrl', () => {
  beforeEach(() => {
    auth.state = { serverUrl: REMOTE, serverId: 'mine' }
  })
  afterEach(() => vi.unstubAllGlobals())

  it.each([LAN, TAILSCALE])('uses %s when it is the same server', async (local) => {
    stubServers({ [local]: { Id: 'mine' } })
    expect(await resolveServerUrl(REMOTE, local)).toBe(local)
  })

  it('ignores a different Jellyfin server at the local address', async () => {
    stubServers({ [LAN]: { Id: 'someone-else' }, [REMOTE]: { Id: 'mine' } })
    expect(await resolveServerUrl(REMOTE, LAN)).toBe(REMOTE)
  })

  it('ignores a device that is not a Jellyfin server', async () => {
    stubServers({ [LAN]: { hello: 'router' } })
    expect(await resolveServerUrl(REMOTE, LAN)).toBe(REMOTE)
  })

  it('falls back when the local address is unreachable', async () => {
    stubServers({ [REMOTE]: { Id: 'mine' } })
    expect(await resolveServerUrl(REMOTE, LAN)).toBe(REMOTE)
  })

  it('learns and saves the ID for sessions that lack one', async () => {
    auth.state.serverId = ''
    stubServers({ [LAN]: { Id: 'mine' }, [REMOTE]: { Id: 'mine' } })
    expect(await resolveServerUrl(REMOTE, LAN)).toBe(LAN)
    expect(auth.state.serverId).toBe('mine')
  })

  it('does not trust the local address when the ID cannot be learned', async () => {
    auth.state.serverId = ''
    stubServers({ [LAN]: { Id: 'mine' } })
    expect(await resolveServerUrl(REMOTE, LAN)).toBe(REMOTE)
  })
})
