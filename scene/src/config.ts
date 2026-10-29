/**
 * Where the physics server lives.
 *
 * The scene runtime has no environment variables, so every URL is compiled in and the right
 * one is picked at startup from `getRealm()`: a published scene reads the name of the World
 * it runs in, and a preview reads the target that `npm run scene` or `npm run scene:dev`
 * baked into `preview-target.ts`. Choosing by hand is how the scene ended up published
 * against `ws://localhost` once and tested against the wrong server twice in one afternoon.
 *
 * Two Worlds, two servers: `lowpol.dcl.eth` is the test bed and talks to the dev server,
 * `xrace.dcl.eth` is what the public plays and talks to production. One build serves both,
 * so a test build cannot be published against the production server by mistake, and the
 * production World cannot be pointed at a server that is being experimented on.
 *
 * A published scene needs a `wss://` URL: browsers refuse plain `ws://` from an HTTPS page
 * and the explorer is no exception. The scene only needs the `USE_WEBSOCKET` permission,
 * already set in scene.json.
 */

import { getRealm } from '~system/Runtime'
import { getUserData } from '~system/UserIdentity'
import { PREVIEW_TARGET } from './preview-target'

/** Where `npm run server` listens. */
export const LOCAL_SERVER_URL = 'ws://localhost:8787'

/** The CapRover apps. Change a line here when a server moves, and republish the scene. */
export const SERVER_URLS = {
  dev: 'wss://elon-roadster-race-dev.zeroxwork.com',
  prod: 'wss://elon-roadster-race.zeroxwork.com'
} as const

/**
 * Which World talks to which server. `npm run deploy:scene:dev` and `deploy:scene:prod`
 * publish to these two names; a World missing here gets production, like any realm that
 * cannot be read: a published scene pointing anywhere else reaches nobody.
 */
export const WORLD_SERVERS: Record<string, keyof typeof SERVER_URLS> = {
  'lowpol.dcl.eth': 'dev',
  'xrace.dcl.eth': 'prod'
}

/**
 * The server this run should talk to. In preview, whatever the start script baked in
 * (the local server unless `npm run scene:dev` asked for the deployed dev one); when
 * published, the server of the World the scene is running in.
 */
export async function serverUrl(): Promise<string> {
  try {
    const { realmInfo } = await getRealm({})
    if (realmInfo?.isPreview) {
      return PREVIEW_TARGET === 'local' ? LOCAL_SERVER_URL : SERVER_URLS[PREVIEW_TARGET]
    }
    const world = (realmInfo?.realmName ?? '').toLowerCase()
    return SERVER_URLS[WORLD_SERVERS[world] ?? 'prod']
  } catch {
    return SERVER_URLS.prod
  }
}

/**
 * Who is driving, read from the explorer rather than made up.
 *
 * A guest has a display name and no wallet, and that is reported as it is: the server
 * counts visitors by address when there is one, and the alternative — inventing an id —
 * would quietly turn one guest into many or many into one.
 */
export async function playerIdentity(): Promise<{ name: string; address?: string }> {
  try {
    const { data } = await getUserData({})
    const name = (data?.displayName ?? '').trim() || 'driver'
    const address = data?.hasConnectedWeb3 ? data?.userId : undefined
    return { name, address }
  } catch {
    return { name: 'driver' }
  }
}
