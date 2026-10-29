import { quatFromEulerDegrees, quatMultiply, quatRotate, vadd, type Quat, type Vec3 } from '../math'

export const MODULAR_VERSION = 1
export const MAX_EDITOR_ITEMS = 160
export const TRACK_PARTS = [
  { id: 'straight-16', name: 'Recta 16 m', length: 16 },
  { id: 'straight-32', name: 'Recta 32 m', length: 32 },
  { id: 'left-45', name: 'Curva izquierda 45°', length: 24 * Math.PI / 4, turn: -45 },
  { id: 'right-45', name: 'Curva derecha 45°', length: 24 * Math.PI / 4, turn: 45 },
  { id: 'left-90', name: 'Curva izquierda 90°', length: 24 * Math.PI / 2, turn: -90 },
  { id: 'right-90', name: 'Curva derecha 90°', length: 24 * Math.PI / 2, turn: 90 },
  { id: 'rise-6', name: 'Subida 6 m', length: 32, rise: 6 },
  { id: 'fall-6', name: 'Bajada 6 m', length: 32, rise: -6 }
] as const

export const CITY_PROPS = [
  { id: 'building-20x20x12', name: 'Edificio bajo' },
  { id: 'building-20x20x24', name: 'Edificio alto' },
  { id: 'tree-a', name: 'Árbol' },
  { id: 'lamp', name: 'Farola' },
  { id: 'stand', name: 'Grada' }
] as const

export type TrackPartId = typeof TRACK_PARTS[number]['id']
export type CityPropId = typeof CITY_PROPS[number]['id']
export type PieceLayer = 'road' | 'left' | 'right' | 'tunnel'
export type ModularItem = {
  id: number
  kind: 'track' | 'prop'
  asset: TrackPartId | CityPropId
  position: Vec3
  rotation: Vec3
  left: boolean
  right: boolean
  tunnel: boolean
}
export type ModularMap = { version: 1; name: string; items: ModularItem[] }
export type PartMesh = { positions: number[]; indices: number[] }
export type PartGeometry = { mesh: PartMesh; markings: PartMesh }

export function partDefinition(id: string) {
  const def = TRACK_PARTS.find((part) => part.id === id)
  if (!def) throw new Error(`Tramo desconocido: ${id}`)
  return def
}

/** Entry is at the origin, +Z forward. Every exit is level relative to its entry. */
export function partFrame(id: TrackPartId, t: number): { position: Vec3; rotation: Quat } {
  const def = partDefinition(id)
  const turn = 'turn' in def ? def.turn * Math.PI / 180 : 0
  const rise = 'rise' in def ? def.rise : 0
  const a = turn * t
  const radius = turn ? def.length / Math.abs(turn) : 0
  return {
    position: {
      x: turn ? Math.sign(turn) * radius * (1 - Math.cos(a)) : 0,
      y: rise * t * t * (3 - 2 * t),
      z: turn ? radius * Math.sin(Math.abs(a)) : def.length * t
    },
    rotation: quatFromEulerDegrees(-Math.atan2(rise * 6 * t * (1 - t), def.length) * 180 / Math.PI, a * 180 / Math.PI, 0)
  }
}

export function itemRotation(item: ModularItem): Quat {
  return quatFromEulerDegrees(item.rotation.x, item.rotation.y, item.rotation.z)
}

export function exitConnector(item: ModularItem): { position: Vec3; rotation: Quat } {
  if (item.kind !== 'track') throw new Error('Selecciona un tramo para encajar')
  const end = partFrame(item.asset as TrackPartId, 1)
  const rotation = itemRotation(item)
  return { position: vadd(item.position, quatRotate(rotation, end.position)), rotation: quatMultiply(rotation, end.rotation) }
}

/** Unity/DCL Y-X-Z Euler order, including a stable representation at gimbal lock. */
export function rotationDegrees(q: Quat): Vec3 {
  const right = quatRotate(q, { x: 1, y: 0, z: 0 })
  const up = quatRotate(q, { x: 0, y: 1, z: 0 })
  const forward = quatRotate(q, { x: 0, y: 0, z: 1 })
  const pitch = Math.asin(Math.max(-1, Math.min(1, -forward.y)))
  const locked = Math.abs(Math.cos(pitch)) < 1e-6
  return {
    x: pitch * 180 / Math.PI,
    y: Math.atan2(locked ? -right.z : forward.x, locked ? right.x : forward.z) * 180 / Math.PI,
    z: locked ? 0 : Math.atan2(right.y, up.y) * 180 / Math.PI
  }
}

export function pieceLayers(item: ModularItem): PieceLayer[] {
  const layers: PieceLayer[] = ['road']
  if (item.left) layers.push('left')
  if (item.right) layers.push('right')
  if (item.tunnel) layers.push('tunnel')
  return layers
}

function emptyMesh(): PartMesh { return { positions: [], indices: [] } }

/** Sweep a convex cross-section. Adjacent samples share vertices, including curved rails. */
function sweep(id: TrackPartId, profile: number[][], start = 0, end = 1): PartMesh {
  const mesh = emptyMesh()
  const def = partDefinition(id)
  const steps = 'turn' in def || 'rise' in def ? Math.max(1, Math.ceil(def.length * (end - start))) : 1
  const n = profile.length
  for (let k = 0; k <= steps; k++) {
    const frame = partFrame(id, start + (end - start) * k / steps)
    for (const [x, y] of profile) {
      const p = vadd(frame.position, quatRotate(frame.rotation, { x, y, z: 0 }))
      mesh.positions.push(p.x, p.y, p.z)
    }
    if (k === 0) continue
    for (let i = 0; i < n; i++) {
      const a = (k - 1) * n + i, b = (k - 1) * n + (i + 1) % n
      const d = k * n + i, e = k * n + (i + 1) % n
      mesh.indices.push(a, b, e, a, e, d)
    }
  }
  for (let i = 1; i < n - 1; i++) {
    mesh.indices.push(0, i + 1, i, steps * n, steps * n + i, steps * n + i + 1)
  }
  return mesh
}

function appendMesh(target: PartMesh, source: PartMesh): void {
  const base = target.positions.length / 3
  target.positions.push(...source.positions)
  target.indices.push(...source.indices.map((i) => i + base))
}

function rectangle(left: number, bottom: number, right: number, top: number): number[][] {
  return [[left, bottom], [right, bottom], [right, top], [left, top]]
}

/** Both the asset builder and collision export consume exactly this geometry. */
export function partGeometry(id: TrackPartId, layer: PieceLayer): PartGeometry {
  const markings = emptyMesh()
  let mesh: PartMesh
  if (layer === 'road') {
    mesh = sweep(id, rectangle(-8, -0.4, 8, 0))
    for (const side of [-1, 1]) appendMesh(markings, sweep(id, rectangle(side * 7.5 - 0.09, 0.006, side * 7.5 + 0.09, 0.012)))
    const length = partDefinition(id).length
    for (let s = 1; s < length; s += 6) appendMesh(markings, sweep(id, rectangle(-0.07, 0.006, 0.07, 0.012), s / length, Math.min(s + 3, length) / length))
  } else if (layer === 'tunnel') {
    mesh = emptyMesh()
    appendMesh(mesh, sweep(id, rectangle(-8.8, -0.4, -8.4, 3)))
    appendMesh(mesh, sweep(id, rectangle(8.4, -0.4, 8.8, 3)))
    // One curved shell in the asset, with a clear 16.8 m opening. Each roof strip is convex.
    for (let i = 0; i < 12; i++) {
      const a = i * Math.PI / 12, b = (i + 1) * Math.PI / 12
      appendMesh(mesh, sweep(id, [
        [8.8 * Math.cos(a), 3 + 3.4 * Math.sin(a)],
        [8.8 * Math.cos(b), 3 + 3.4 * Math.sin(b)],
        [8.4 * Math.cos(b), 3 + 3 * Math.sin(b)],
        [8.4 * Math.cos(a), 3 + 3 * Math.sin(a)]
      ]))
    }
  } else {
    const sign = layer === 'left' ? -1 : 1
    const mid = sign * 8.2
    mesh = sweep(id, [[mid - 0.2, 0], [mid + 0.2, 0], [mid + 0.16, 1.2], [mid - 0.16, 1.2]])
    appendMesh(markings, sweep(id, rectangle(mid - 0.13, 1.201, mid + 0.13, 1.207)))
  }
  return { mesh, markings }
}

export function parseModularMap(json: string): ModularMap {
  if (json.length > 250_000) throw new Error('El JSON supera 250 KB')
  const map = JSON.parse(json)
  if (!map || map.version !== MODULAR_VERSION || typeof map.name !== 'string' || map.name.length > 80 || !Array.isArray(map.items) || map.items.length > MAX_EDITOR_ITEMS) {
    throw new Error('Mapa no válido: versión, nombre o número de piezas')
  }
  const ids = new Set<number>()
  for (const item of map.items) {
    if (!item || !Number.isSafeInteger(item.id) || item.id < 1 || ids.has(item.id)) throw new Error('IDs de piezas no válidos')
    ids.add(item.id)
    const catalog = item.kind === 'track' ? TRACK_PARTS : item.kind === 'prop' ? CITY_PROPS : []
    if (!catalog.some((part) => part.id === item.asset)) throw new Error('Asset fuera del catálogo')
    for (const key of ['position', 'rotation']) {
      if (!item[key] || !['x', 'y', 'z'].every((axis) => typeof item[key][axis] === 'number' && Number.isFinite(item[key][axis]) && Math.abs(item[key][axis]) <= 10_000)) throw new Error('Transform no válido')
    }
    if (![item.left, item.right, item.tunnel].every((value) => typeof value === 'boolean')) throw new Error('Opciones de tramo no válidas')
  }
  // Strip unknown fields so importing a map cannot smuggle additional runtime data.
  return { version: 1, name: map.name, items: map.items.map((item: ModularItem) => ({
    id: item.id, kind: item.kind, asset: item.asset,
    position: { x: item.position.x, y: item.position.y, z: item.position.z },
    rotation: { x: item.rotation.x, y: item.rotation.y, z: item.rotation.z },
    left: item.left, right: item.right, tunnel: item.tunnel
  })) }
}

export function exportRaceGeometry(map: ModularMap) {
  return {
    version: MODULAR_VERSION,
    name: map.name,
    colliders: map.items.filter((item) => item.kind === 'track').flatMap((item) => pieceLayers(item).map((layer) => {
      const mesh = partGeometry(item.asset as TrackPartId, layer).mesh
      const rotation = itemRotation(item)
      const vertices: number[] = []
      for (let i = 0; i < mesh.positions.length; i += 3) {
        const p = vadd(item.position, quatRotate(rotation, { x: mesh.positions[i], y: mesh.positions[i + 1], z: mesh.positions[i + 2] }))
        vertices.push(p.x, p.y, p.z)
      }
      return { item: item.id, layer, friction: layer === 'left' || layer === 'right' ? 0 : 0.8, wheelContact: layer === 'road', vertices, indices: mesh.indices }
    }))
  }
}
