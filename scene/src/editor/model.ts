import { quatRotate, vadd, type Vec3 } from '../../../shared/math'
import {
  MAX_EDITOR_ITEMS, exitConnector, itemRotation, parseModularMap, partGeometry, pieceLayers, rotationDegrees,
  type CityPropId, type ModularItem, type ModularMap, type TrackPartId
} from '../../../shared/tracks/modular'
import cityManifest from '../../models/kit/city/manifest.json'

const EXTENT = 512
const HEIGHT = 200

export function validatePlacement(item: ModularItem): void {
  const rotation = itemRotation(item)
  const points = item.kind === 'track'
    ? pieceLayers(item).flatMap((layer) => {
      const positions = partGeometry(item.asset as TrackPartId, layer).mesh.positions
      const vertices: Vec3[] = []
      for (let i = 0; i < positions.length; i += 3) vertices.push(vadd(item.position, quatRotate(rotation, { x: positions[i], y: positions[i + 1], z: positions[i + 2] })))
      return vertices
    })
    : (() => {
      const size = (cityManifest as Record<string, { size: Vec3 }>)[item.asset].size
      const corners: Vec3[] = []
      for (const x of [-size.x / 2, size.x / 2]) {
        for (const y of [0, size.y]) {
          for (const z of [-size.z / 2, size.z / 2]) corners.push(vadd(item.position, quatRotate(rotation, { x, y, z })))
        }
      }
      return corners
    })()
  if (points.some((p) => p.x < 0 || p.x > EXTENT || p.z < 0 || p.z > EXTENT || p.y < -0.001 || p.y > HEIGHT)) {
    throw new Error('Fuera del área 512 × 512 m o de altura 0-200 m. Eleva el tramo antes de inclinarlo.')
  }
}

/** Local draft only. Reopening the editor preserves it; clipboard JSON preserves it across sessions. */
export class EditorModel {
  map: ModularMap = { version: 1, name: 'Mi circuito', items: [] }
  selected: number | null = null
  private past: string[] = []
  private future: string[] = []

  get item(): ModularItem | undefined { return this.map.items.find((item) => item.id === this.selected) }

  private remember(): void {
    this.past.push(JSON.stringify(this.map))
    if (this.past.length > 40) this.past.shift()
    this.future = []
  }

  add(kind: 'track' | 'prop', asset: TrackPartId | CityPropId, position: Vec3, snap: boolean): void {
    if (this.map.items.length >= MAX_EDITOR_ITEMS) throw new Error(`Máximo ${MAX_EDITOR_ITEMS} piezas`)
    const connector = snap && kind === 'track' && this.item?.kind === 'track' ? exitConnector(this.item) : null
    const item: ModularItem = {
      id: Math.max(0, ...this.map.items.map((item) => item.id)) + 1, kind, asset,
      position: connector?.position ?? { ...position }, rotation: connector ? rotationDegrees(connector.rotation) : { x: 0, y: 0, z: 0 },
      left: true, right: true, tunnel: false
    }
    validatePlacement(item)
    this.remember()
    this.map.items.push(item)
    this.selected = item.id
  }

  change(update: Partial<Pick<ModularItem, 'position' | 'rotation' | 'left' | 'right' | 'tunnel'>>): void {
    const item = this.item
    if (!item) throw new Error('Selecciona una pieza')
    const next = { ...item, ...update }
    validatePlacement(next)
    this.remember()
    Object.assign(item, next)
  }

  duplicate(): void {
    if (!this.item) throw new Error('Selecciona una pieza')
    if (this.map.items.length >= MAX_EDITOR_ITEMS) throw new Error(`Máximo ${MAX_EDITOR_ITEMS} piezas`)
    const item: ModularItem = JSON.parse(JSON.stringify(this.item))
    item.id = Math.max(...this.map.items.map((item) => item.id)) + 1
    item.position.x += 20
    validatePlacement(item)
    this.remember()
    this.map.items.push(item)
    this.selected = item.id
  }

  remove(): void {
    if (!this.item) return
    this.remember()
    this.map.items = this.map.items.filter((item) => item.id !== this.selected)
    this.selected = this.map.items[this.map.items.length - 1]?.id ?? null
  }

  rename(name: string): void {
    const trimmed = name.trim().slice(0, 80)
    if (!trimmed || trimmed === this.map.name) return
    this.remember()
    this.map.name = trimmed
  }

  import(json: string): void {
    const map = parseModularMap(json)
    map.items.forEach(validatePlacement)
    this.remember()
    this.map = map
    this.selected = map.items[0]?.id ?? null
  }

  undo(): void { this.restore(this.past, this.future) }
  redo(): void { this.restore(this.future, this.past) }

  private restore(from: string[], to: string[]): void {
    const json = from.pop()
    if (!json) return
    to.push(JSON.stringify(this.map))
    this.map = parseModularMap(json)
    if (!this.item) this.selected = this.map.items[this.map.items.length - 1]?.id ?? null
  }
}
