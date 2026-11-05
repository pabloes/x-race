/**
 * What this scene is running on.
 *
 * The scene cannot feel a finger: there is no touch event, and the input system reports
 * the same actions whatever is pressing them. What it can do is ask the runtime what it
 * is running on, once, at startup. The answer decides whether the on-screen driving
 * controls are drawn at all — on a desktop they would be clutter over a keyboard that
 * already works — and whether the jump button means throttle.
 *
 * `getExplorerInformation` names the platform outright ("desktop", "mobile", "vr", "web");
 * the older `getPlatform` is the fallback for an explorer that does not answer it, matched
 * loosely. Either way the default is desktop: drawing nothing extra is the safe way to be
 * wrong.
 *
 * The same answer goes to the server with every `join` (protocol v4.1), so the stats page
 * can say which explorer each visitor uses. Until the explorer has answered it reads
 * `unknown`; the join does not wait for it, as a visitor counted late is better than a
 * connection opened late.
 */

import { getPlatform } from '~system/EnvironmentApi'
import { getExplorerInformation } from '~system/Runtime'
import type { ClientInfo } from '../../shared/protocol'

/** The server keeps no more than this of the agent string, so there is no point sending more. */
const AGENT_MAX = 120

let mobile = false
let client: ClientInfo = { platform: 'unknown' }

export function isMobile(): boolean {
  return mobile
}

/** What the explorer said it is, for the server's stats page. */
export function clientInfo(): ClientInfo {
  return client
}

function platformOf(raw: string): ClientInfo['platform'] {
  const name = raw.toLowerCase()
  return name === 'desktop' || name === 'web' || name === 'mobile' || name === 'vr' ? name : 'unknown'
}

/**
 * The operating system, read off the agent string. Order matters: an Android agent says
 * "Linux" too, and an iPhone's says "like Mac OS X", so the specific names go first.
 */
function osOf(agent: string): NonNullable<ClientInfo['os']> {
  if (/iphone|ipad/i.test(agent)) return 'ios'
  if (/android/i.test(agent)) return 'android'
  if (/windows/i.test(agent)) return 'windows'
  if (/mac|darwin/i.test(agent)) return 'mac'
  if (/linux/i.test(agent)) return 'linux'
  return 'unknown'
}

export async function detectPlatform(): Promise<void> {
  try {
    const info = await getExplorerInformation({})
    const agent = String(info.agent ?? '').slice(0, AGENT_MAX)
    client = { platform: platformOf(String(info.platform ?? '')), os: osOf(agent), agent }
    mobile = client.platform === 'mobile'
    console.log(`[roadster] explorer "${info.platform}" (${info.agent}) -> ${mobile ? 'touch controls' : 'keyboard'}`)
    return
  } catch {
    // Older explorer: ask the deprecated API instead.
  }
  try {
    const result = await getPlatform({})
    const raw = result.platform ?? ''
    mobile = /mobile|android|ios|phone|tablet/i.test(raw)
    // No agent string here, so the system is whatever the platform name itself gives away.
    client = { platform: mobile ? 'mobile' : platformOf(raw), os: osOf(raw) }
    console.log(`[roadster] platform "${result.platform}" -> ${mobile ? 'touch controls' : 'keyboard'}`)
  } catch {
    mobile = false
  }
}
