import {
  ColliderLayer, engine, Entity, GltfContainer, InputAction, MainCamera, Material, MeshCollider,
  MeshRenderer, pointerEventsSystem, TextureWrapMode, Transform, VirtualCamera
} from '@dcl/sdk/ecs'
import { Color4, Quaternion } from '@dcl/sdk/math'
import { quatRotate, vadd } from '../../../shared/math'
import { exitConnector, itemRotation, partFrame, pieceLayers, type ModularItem, type TrackPartId } from '../../../shared/tracks/modular'
import { EditorModel } from './model'

export const editor = {
  open: false,
  model: new EditorModel(),
  message: 'Añade un tramo. Copia el JSON para guardar fuera de esta sesión.',
  openEditor: () => {},
  closeEditor: () => {},
  walking: false,
  orbit: 25,
  distance: 65,
  top: false
}

let built: Entity[] = []
let camera: Entity | null = null
let entryMarker: Entity | null = null
let exitMarker: Entity | null = null
const spawned = new Map<number, { root: Entity; entities: Entity[]; signature: string }>()

function signature(item: ModularItem): string {
  return `${item.kind}/${item.asset}/${item.left}/${item.right}/${item.tunnel}`
}

function entity(): Entity {
  const e = engine.addEntity()
  built.push(e)
  return e
}

function spawn(item: ModularItem): void {
  const begin = built.length
  const root = entity()
  Transform.create(root, { position: item.position, rotation: itemRotation(item) })
  const files = item.kind === 'track'
    ? pieceLayers(item).map((layer) => `models/modular/city/${item.asset}-${layer}.glb`)
    : [`models/kit/city/${item.asset}.glb`]
  for (const file of files) {
    const e = entity()
    Transform.create(e, { parent: root })
    GltfContainer.create(e, {
      src: file,
      visibleMeshesCollisionMask: ColliderLayer.CL_POINTER,
      invisibleMeshesCollisionMask: ColliderLayer.CL_PHYSICS
    })
    pointerEventsSystem.onPointerDown({ entity: e, opts: { button: InputAction.IA_POINTER, hoverText: `Seleccionar #${item.id}`, maxDistance: 150 } }, () => {
      editor.model.selected = item.id
      focusEditor()
    })
  }
  // The existing city models contain no collision meshes. Buildings receive a simple proxy.
  if (item.kind === 'prop' && item.asset.startsWith('building-')) {
    const e = entity()
    const height = item.asset === 'building-20x20x24' ? 24 : 12
    Transform.create(e, { parent: root, position: { x: 0, y: height / 2, z: 0 }, scale: { x: 20, y: height, z: 20 } })
    MeshCollider.setBox(e, ColliderLayer.CL_PHYSICS)
  }
  spawned.set(item.id, { root, entities: built.slice(begin), signature: signature(item) })
}

function marker(color: Color4): Entity {
  const e = entity()
  Transform.create(e, { position: { x: 0, y: -10, z: 0 }, scale: { x: 0.65, y: 0.65, z: 0.65 } })
  MeshRenderer.setSphere(e)
  Material.setBasicMaterial(e, { diffuseColor: color })
  return e
}

export function clearEditorWorld(): void {
  for (const e of built) {
    pointerEventsSystem.removeOnPointerDown(e)
    engine.removeEntity(e)
  }
  built = []
  spawned.clear()
  entryMarker = exitMarker = null
  if (camera !== null) engine.removeEntity(camera)
  camera = null
  MainCamera.createOrReplace(engine.CameraEntity, { virtualCameraEntity: undefined })
}

export function drawEditorWorld(): void {
  clearEditorWorld()
  const floor = entity()
  Transform.create(floor, { position: { x: 256, y: 0.005, z: 256 }, scale: { x: 512, y: 512, z: 1 }, rotation: Quaternion.fromEulerDegrees(90, 0, 0) })
  MeshRenderer.setPlane(floor)
  Material.setPbrMaterial(floor, { texture: Material.Texture.Common({ src: 'images/gravel.png', tiling: { x: 128, y: 128 }, wrapMode: TextureWrapMode.TWM_REPEAT }), roughness: 1 })
  for (const item of editor.model.map.items) spawn(item)
  entryMarker = marker(Color4.create(0, 0.85, 1, 1))
  exitMarker = marker(Color4.create(0.4, 1, 0.3, 1))
  focusEditor()
}

/** Keep unaffected GLB entities alive when moving a piece or editing another sector. */
function refreshEditorWorld(): void {
  for (const [id, previous] of spawned) {
    const item = editor.model.map.items.find((item) => item.id === id)
    if (item && previous.signature === signature(item)) continue
    const removed = new Set(previous.entities)
    for (const e of removed) {
      pointerEventsSystem.removeOnPointerDown(e)
      engine.removeEntity(e)
    }
    built = built.filter((e) => !removed.has(e))
    spawned.delete(id)
  }
  for (const item of editor.model.map.items) {
    const previous = spawned.get(item.id)
    if (!previous) spawn(item)
    else {
      const transform = Transform.getMutable(previous.root)
      transform.position = item.position
      transform.rotation = itemRotation(item)
    }
  }
  focusEditor()
}

export function focusEditor(): void {
  const item = editor.model.item
  const player = Transform.getOrNull(engine.PlayerEntity)?.position
  let target = item?.position ?? { x: player?.x ?? 248, y: 1, z: (player?.z ?? 74) + 25 }
  if (item?.kind === 'track') target = vadd(item.position, quatRotate(itemRotation(item), partFrame(item.asset as TrackPartId, 0.5).position))
  if (entryMarker !== null) Transform.getMutable(entryMarker).position = item ? vadd(item.position, { x: 0, y: 0.5, z: 0 }) : { x: 0, y: -10, z: 0 }
  if (exitMarker !== null) Transform.getMutable(exitMarker).position = item?.kind === 'track' ? vadd(exitConnector(item).position, { x: 0, y: 0.5, z: 0 }) : { x: 0, y: -10, z: 0 }
  if (editor.walking) {
    MainCamera.createOrReplace(engine.CameraEntity, { virtualCameraEntity: undefined })
    return
  }
  if (camera === null) {
    camera = engine.addEntity()
    Transform.create(camera)
    VirtualCamera.create(camera, { fov: 55 })
  }
  const angle = editor.orbit * Math.PI / 180
  const d = editor.distance
  const position = editor.top
    ? vadd(target, { x: 0, y: d, z: -0.1 })
    : vadd(target, { x: Math.sin(angle) * d, y: d * 0.65, z: -Math.cos(angle) * d })
  const t = Transform.getMutable(camera)
  t.position = position
  t.rotation = Quaternion.fromLookAt(position, target)
  MainCamera.createOrReplace(engine.CameraEntity, { virtualCameraEntity: camera })
}

export function editorAction(action: () => void): void {
  try {
    action()
    editor.message = `${editor.model.map.items.length} piezas. Entrada cian, salida verde. Borrador local, copia JSON para guardar.`
    refreshEditorWorld()
  } catch (error) {
    editor.message = error instanceof Error ? error.message : 'No se pudo aplicar el cambio'
  }
}
