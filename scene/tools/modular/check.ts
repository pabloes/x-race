/** Geometry/editor checks, without starting a server or Explorer. */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { quatFromEulerDegrees, quatRotate } from '../../../shared/math'
import {
  exitConnector, exportRaceGeometry, parseModularMap, partFrame, partGeometry, rotationDegrees,
  TRACK_PARTS, type ModularItem
} from '../../../shared/tracks/modular'
import { EditorModel } from '../../src/editor/model'

function close(actual: number, expected: number): void { assert.ok(Math.abs(actual - expected) < 1e-6, `${actual} != ${expected}`) }
function vector(actual: { x: number; y: number; z: number }, expected: { x: number; y: number; z: number }): void {
  close(actual.x, expected.x); close(actual.y, expected.y); close(actual.z, expected.z)
}

for (const euler of [{ x: 23, y: 117, z: -31 }, { x: 90, y: 46, z: 23 }, { x: -90, y: -75, z: 28 }, { x: 180, y: 45, z: 0 }]) {
  const rotation = quatFromEulerDegrees(euler.x, euler.y, euler.z)
  const recovered = rotationDegrees(rotation)
  const q = quatFromEulerDegrees(recovered.x, recovered.y, recovered.z)
  for (const axis of [{ x: 1, y: 0, z: 0 }, { x: 0, y: 1, z: 0 }, { x: 0, y: 0, z: 1 }]) vector(quatRotate(rotation, axis), quatRotate(q, axis))
}

for (const def of TRACK_PARTS) {
  const start = partFrame(def.id, 0)
  vector(start.position, { x: 0, y: 0, z: 0 })
  vector(quatRotate(start.rotation, { x: 0, y: 0, z: 1 }), { x: 0, y: 0, z: 1 })
  for (const layer of ['road', 'left', 'right', 'tunnel'] as const) {
    const mesh = partGeometry(def.id, layer).mesh
    assert.ok(mesh.positions.every(Number.isFinite))
    assert.equal(mesh.positions.length % 3, 0)
    assert.equal(mesh.indices.length % 3, 0)
    assert.ok(mesh.indices.every((i) => Number.isSafeInteger(i) && i >= 0 && i < mesh.positions.length / 3))
    for (let i = 0; i < mesh.indices.length; i += 3) {
      const [a, b, c] = mesh.indices.slice(i, i + 3).map((index) => mesh.positions.slice(index * 3, index * 3 + 3))
      const ab = b.map((v, j) => v - a[j]), ac = c.map((v, j) => v - a[j])
      const area2 = Math.hypot(ab[1] * ac[2] - ab[2] * ac[1], ab[2] * ac[0] - ab[0] * ac[2], ab[0] * ac[1] - ab[1] * ac[0])
      assert.ok(area2 > 1e-10, `${def.id}/${layer}: degenerate face`)
    }
    // Read back every delivered GLB, including the exact collider-node suffix and baked axes.
    const path = new URL(`../../models/modular/city/${def.id}-${layer}.glb`, import.meta.url)
    const bytes = readFileSync(path)
    assert.equal(bytes.toString('ascii', 0, 4), 'glTF')
    assert.equal(bytes.readUInt32LE(8), bytes.length)
    const gltf = JSON.parse(bytes.toString('utf8', 20, 20 + bytes.readUInt32LE(12)))
    assert.ok(gltf.nodes.some((node: { name: string }) => node.name.endsWith('_collider')))
    assert.ok(gltf.nodes.every((node: object) => !('rotation' in node) && !('scale' in node) && !('translation' in node)))
  }
}

const model = new EditorModel()
model.add('track', 'right-45', { x: 150, y: 80, z: 150 }, false)
model.change({ rotation: { x: 25, y: 127, z: 35 }, tunnel: true })
const connector = exitConnector(model.item!)
model.add('track', 'rise-6', { x: 0, y: 0, z: 0 }, true)
vector(model.item!.position, connector.position)
const q = quatFromEulerDegrees(model.item!.rotation.x, model.item!.rotation.y, model.item!.rotation.z)
vector(quatRotate(q, { x: 0, y: 0, z: 1 }), quatRotate(connector.rotation, { x: 0, y: 0, z: 1 }))
// Compare the actual joint vertices, not just the connector's origin and direction.
for (const layer of ['road', 'left', 'right'] as const) {
  const previous = model.map.items[0]
  const next = model.item!
  const end = partGeometry('right-45', layer).mesh.positions.slice(-12)
  const start = partGeometry('rise-6', layer).mesh.positions.slice(0, 12)
  const previousRotation = quatFromEulerDegrees(previous.rotation.x, previous.rotation.y, previous.rotation.z)
  for (let i = 0; i < 12; i += 3) {
    const a = quatRotate(previousRotation, { x: end[i], y: end[i + 1], z: end[i + 2] })
    const b = quatRotate(q, { x: start[i], y: start[i + 1], z: start[i + 2] })
    vector({ x: previous.position.x + a.x, y: previous.position.y + a.y, z: previous.position.z + a.z }, { x: next.position.x + b.x, y: next.position.y + b.y, z: next.position.z + b.z })
  }
}
const saved = JSON.stringify(model.map)
assert.deepEqual(parseModularMap(saved), model.map)
model.remove(); model.undo(); assert.equal(JSON.stringify(model.map), saved)
model.redo(); assert.equal(model.map.items.length, 1)
model.undo()
assert.throws(() => model.change({ position: { x: -1, y: 1, z: 1 } }), /Fuera/)
assert.equal(JSON.stringify(model.map), saved)
assert.throws(() => model.import('{"version":9}'))
assert.equal(JSON.stringify(model.map), saved)
const invalid = JSON.parse(saved)
invalid.items.push(invalid.items[0])
assert.throws(() => parseModularMap(JSON.stringify(invalid)), /IDs/)
invalid.items = [invalid.items[0]]; invalid.items[0].asset = '../../not-in-catalog'
assert.throws(() => parseModularMap(JSON.stringify(invalid)), /catálogo/)
const exported = exportRaceGeometry(model.map)
assert.deepEqual(exported, exportRaceGeometry(parseModularMap(saved)))
assert.equal(exported.colliders.length, 7)
assert.ok(exported.colliders.filter((c) => c.layer === 'left' || c.layer === 'right').every((c) => c.friction === 0 && !c.wheelContact))
const source = partGeometry('right-45', 'road').mesh.positions
const original: ModularItem = model.map.items[0]
const rotated = quatRotate(quatFromEulerDegrees(original.rotation.x, original.rotation.y, original.rotation.z), { x: source[0], y: source[1], z: source[2] })
vector({ x: exported.colliders[0].vertices[0], y: exported.colliders[0].vertices[1], z: exported.colliders[0].vertices[2] }, { x: original.position.x + rotated.x, y: original.position.y + rotated.y, z: original.position.z + rotated.z })
console.log('[editor] OK: 32 GLBs, geometry, 3D snapping, gimbal lock, bounds, undo/redo, import and collision export')
