/**
 * The physics engine the server and the scene run: cannon-es, the one that is plain
 * JavaScript and so also runs in the Decentraland scene (QuickJS, no WebAssembly).
 * Everything above this folder talks to `PhysicsWorld` and `Vehicle` (see `types.ts`) and
 * never to the engine.
 */

import { CannonWorld } from './cannon'
import type { Track } from '../tracks'
import type { PhysicsWorld } from './types'

/** A world holding `track`'s colliders. A different circuit is a different world. */
export function createWorld(track: Track): PhysicsWorld {
  return new CannonWorld(track)
}

/** The engine's name without building a world for it: every room builds its own. */
export function engineName(): string {
  return 'cannon-es'
}
