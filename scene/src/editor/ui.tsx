import ReactEcs, { Dropdown, Input, Label, UiEntity } from '@dcl/sdk/react-ecs'
import { engine, Transform } from '@dcl/sdk/ecs'
import { Color4 } from '@dcl/sdk/math'
import { copyToClipboard } from '~system/RestrictedActions'
import { CITY_PROPS, exportRaceGeometry, TRACK_PARTS } from '../../../shared/tracks/modular'
import { type Vec3 } from '../../../shared/math'
import { editor, editorAction, focusEditor } from './world'

const PANEL = Color4.create(0.035, 0.07, 0.09, 0.97)
const BUTTON = Color4.create(0.08, 0.25, 0.29, 1)
const TEXT = Color4.create(0.9, 0.95, 0.94, 1)
let choice = 0
let prop = 0
let snap = true
let moveStep = 1
let rotateStep = 15
let importText = ''
let copying = false

function Button({ text, onClick, width = 100 }: { text: string; onClick: () => void; width?: number }) {
  return <UiEntity uiTransform={{ width, height: 30, margin: 3, alignItems: 'center', justifyContent: 'center' }} uiBackground={{ color: BUTTON }} onMouseDown={onClick}>
    <Label value={text} fontSize={13} color={TEXT} />
  </UiEntity>
}

function caption(text: string) {
  return <Label value={text} fontSize={13} color={TEXT} textAlign="middle-left" uiTransform={{ height: 24, width: '100%' }} />
}

function spawnPosition(): Vec3 {
  const p = Transform.getOrNull(engine.PlayerEntity)?.position
  return { x: p?.x ?? 248, y: Math.max(0.5, (p?.y ?? 1.38) - 0.88), z: (p?.z ?? 74) + 20 }
}

function move(axis: keyof Vec3, amount: number, rotation: boolean): void {
  editorAction(() => {
    const item = editor.model.item
    if (!item) throw new Error('Selecciona una pieza')
    const key = rotation ? 'rotation' : 'position'
    const value = { ...item[key] }
    value[axis] += amount
    editor.model.change({ [key]: value })
  })
}

function Axis({ axis, rotation }: { axis: keyof Vec3; rotation: boolean }) {
  const item = editor.model.item
  const key = rotation ? 'rotation' : 'position'
  const value = item?.[key][axis] ?? 0
  const step = rotation ? rotateStep : moveStep
  return <UiEntity uiTransform={{ flexDirection: 'row', height: 36 }}>
    <Label value={axis.toUpperCase()} fontSize={14} color={TEXT} uiTransform={{ width: 26, height: 30 }} />
    <Button text="-" width={38} onClick={() => move(axis, -step, rotation)} />
    <Input key={`${key}-${axis}-${item?.id}-${value}`} value={value.toFixed(2)} fontSize={14}
      uiTransform={{ width: 135, height: 30, margin: 3 }} color={TEXT} uiBackground={{ color: BUTTON }}
      onSubmit={(text) => editorAction(() => {
        if (!item) throw new Error('Selecciona una pieza')
        const number = Number(text.trim())
        if (!text.trim() || !Number.isFinite(number) || Math.abs(number) > 10_000) throw new Error('Introduce un número válido')
        editor.model.change({ [key]: { ...item[key], [axis]: number } })
      })} />
    <Button text="+" width={38} onClick={() => move(axis, step, rotation)} />
  </UiEntity>
}

async function copy(collisions: boolean): Promise<void> {
  if (copying) return
  copying = true
  try {
    const data = collisions ? exportRaceGeometry(editor.model.map) : editor.model.map
    await copyToClipboard({ text: JSON.stringify(data) })
    editor.message = collisions
      ? 'Colisiones de tramos copiadas. El servidor de carrera aún no carga este formato.'
      : 'Mapa copiado. Pégalo en un archivo .json para conservarlo entre sesiones.'
  } catch {
    editor.message = 'No se pudo copiar al portapapeles. Reintenta desde Explorer.'
  } finally {
    copying = false
  }
}

export function EditorEntry() {
  return <UiEntity uiTransform={{ positionType: 'absolute', position: { bottom: 72, right: 24 }, width: 190 }}>
    <Button text="EDITOR DE CIRCUITOS" width={184} onClick={() => editor.openEditor()} />
  </UiEntity>
}

export function EditorUi() {
  const item = editor.model.item
  return <UiEntity uiTransform={{ positionType: 'absolute', width: '100%', height: '100%', pointerFilter: 'none' }}>
    <UiEntity uiTransform={{ positionType: 'absolute', position: { top: 18, left: 18 }, width: 345, padding: 12, flexDirection: 'column' }} uiBackground={{ color: PANEL }}>
      {caption('EDITOR / CATÁLOGO CITY')}
      <Input key={`name-${editor.model.map.name}`} value={editor.model.map.name} fontSize={15} color={TEXT}
        uiTransform={{ width: '100%', height: 32 }} uiBackground={{ color: BUTTON }}
        onSubmit={(name) => editorAction(() => editor.model.rename(name))} />
      {caption('Tramos de 16 m de ancho')}
      <Dropdown options={TRACK_PARTS.map((part) => part.name)} selectedIndex={choice} onChange={(index) => { choice = index }}
        uiTransform={{ width: '100%', height: 32 }} color={TEXT} fontSize={14} uiBackground={{ color: BUTTON }} />
      <UiEntity uiTransform={{ flexDirection: 'row' }}>
        <Button text="Añadir tramo" width={145} onClick={() => editorAction(() => editor.model.add('track', TRACK_PARTS[choice].id, spawnPosition(), snap))} />
        <Button text={snap ? 'Encajar: SÍ' : 'Encajar: NO'} width={145} onClick={() => { snap = !snap }} />
      </UiEntity>
      {caption('Decoración del primer circuito')}
      <Dropdown options={CITY_PROPS.map((part) => part.name)} selectedIndex={prop} onChange={(index) => { prop = index }}
        uiTransform={{ width: '100%', height: 32 }} color={TEXT} fontSize={14} uiBackground={{ color: BUTTON }} />
      <Button text="Añadir decoración" width={300} onClick={() => editorAction(() => editor.model.add('prop', CITY_PROPS[prop].id, spawnPosition(), false))} />
      {caption(`Selección: ${item ? `#${item.id} ${item.asset}` : 'ninguna'}`)}
      <UiEntity uiTransform={{ flexDirection: 'row' }}>
        <Button text="Anterior" width={95} onClick={() => select(-1)} />
        <Button text="Siguiente" width={95} onClick={() => select(1)} />
        <Button text="Duplicar" width={95} onClick={() => editorAction(() => editor.model.duplicate())} />
      </UiEntity>
      {caption('Posición (m). Introduce el valor y pulsa Enter.')}
      <Axis axis="x" rotation={false} /><Axis axis="y" rotation={false} /><Axis axis="z" rotation={false} />
      <Button text={`Paso: ${moveStep} m`} width={300} onClick={() => { moveStep = moveStep === 1 ? 0.25 : moveStep === 0.25 ? 4 : 1 }} />
      {caption('Rotación libre X / Y / Z (grados)')}
      <Axis axis="x" rotation /><Axis axis="y" rotation /><Axis axis="z" rotation />
      <Button text={`Paso de giro: ${rotateStep}°`} width={300} onClick={() => { rotateStep = rotateStep === 15 ? 5 : rotateStep === 5 ? 45 : 15 }} />
      {item?.kind === 'track' && <UiEntity uiTransform={{ flexDirection: 'row' }}>
        <Button text={`Izq: ${item.left ? 'SÍ' : 'NO'}`} width={95} onClick={() => editorAction(() => editor.model.change({ left: !item.left }))} />
        <Button text={`Der: ${item.right ? 'SÍ' : 'NO'}`} width={95} onClick={() => editorAction(() => editor.model.change({ right: !item.right }))} />
        <Button text={`Túnel: ${item.tunnel ? 'SÍ' : 'NO'}`} width={95} onClick={() => editorAction(() => editor.model.change({ tunnel: !item.tunnel }))} />
      </UiEntity>}
      <UiEntity uiTransform={{ flexDirection: 'row' }}>
        <Button text="Deshacer" width={95} onClick={() => editorAction(() => editor.model.undo())} />
        <Button text="Rehacer" width={95} onClick={() => editorAction(() => editor.model.redo())} />
        <Button text="Borrar pieza" width={95} onClick={() => editorAction(() => editor.model.remove())} />
      </UiEntity>
    </UiEntity>
    <UiEntity uiTransform={{ positionType: 'absolute', position: { top: 18, right: 18 }, width: 365, padding: 12, flexDirection: 'column' }} uiBackground={{ color: PANEL }}>
      {caption('VISTA Y GUARDADO')}
      <UiEntity uiTransform={{ flexDirection: 'row' }}>
        <Button text={editor.walking ? 'Volver a cámara' : 'Recorrer a pie'} width={156} onClick={() => { editor.walking = !editor.walking; focusEditor() }} />
        <Button text={editor.top ? 'Perspectiva' : 'Vista superior'} width={156} onClick={() => { editor.top = !editor.top; focusEditor() }} />
      </UiEntity>
      <UiEntity uiTransform={{ flexDirection: 'row' }}>
        <Button text="Orbitar -" width={75} onClick={() => { editor.orbit -= 30; focusEditor() }} />
        <Button text="Orbitar +" width={75} onClick={() => { editor.orbit += 30; focusEditor() }} />
        <Button text="Zoom +" width={75} onClick={() => { editor.distance = Math.max(15, editor.distance - 15); focusEditor() }} />
        <Button text="Zoom -" width={75} onClick={() => { editor.distance = Math.min(250, editor.distance + 15); focusEditor() }} />
      </UiEntity>
      <Button text="Guardar: copiar mapa JSON" width={324} onClick={() => { void copy(false) }} />
      <Input placeholder="Pega aquí un mapa JSON" value={importText} fontSize={13} color={TEXT}
        uiTransform={{ width: '100%', height: 36, margin: { top: 6, bottom: 6 } }} uiBackground={{ color: BUTTON }}
        onChange={(text) => { importText = text }} />
      <Button text="Importar JSON (sustituye el borrador)" width={324} onClick={() => editorAction(() => { editor.model.import(importText); importText = '' })} />
      <Button text="Copiar colisiones de los tramos" width={324} onClick={() => { void copy(true) }} />
      <Label value="Borrador local. No se comparte ni publica.\nAún no se puede competir en este mapa." fontSize={13} color={TEXT} uiTransform={{ width: '100%', height: 50 }} />
      <Button text="Salir al circuito" width={324} onClick={() => editor.closeEditor()} />
    </UiEntity>
    <UiEntity uiTransform={{ positionType: 'absolute', position: { bottom: 24, right: 18 }, width: 480, padding: 12 }} uiBackground={{ color: PANEL }}>
      <Label value={editor.message} fontSize={14} color={TEXT} uiTransform={{ width: '100%', height: 66 }} />
    </UiEntity>
  </UiEntity>
}

function select(direction: number): void {
  const items = editor.model.map.items
  if (!items.length) return
  const index = items.findIndex((item) => item.id === editor.model.selected)
  editor.model.selected = items[(index + direction + items.length) % items.length].id
  focusEditor()
}
