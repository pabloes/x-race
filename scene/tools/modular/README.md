# Primer editor inworld

En el lobby, pulsa **EDITOR DE CIRCUITOS** (abajo a la derecha). Funciona también sin
servidor de carreras. Al entrar con conexión, el jugador pasa a espectador. Al salir
durante el lobby se recuperan su estado anterior y el circuito original.

## Uso

- Elige recta, curva de 45/90 grados o subida/bajada de 6 m y pulsa **Añadir tramo**.
- Con **Encajar: SÍ**, la entrada nueva coincide con la salida del tramo seleccionado,
  incluida su orientación completa. Con **Encajar: NO**, aparece delante del avatar.
- Selecciona por clic sobre la pieza o con **Anterior / Siguiente**. El marcador cian
  señala la entrada y el verde la salida.
- Mueve y gira con los botones de X/Y/Z, o escribe un número y pulsa Enter. Para
  inclinar una pieza, elévala primero: no se permite que la geometría quede bajo suelo.
- Activa por separado las vallas izquierda/derecha y el túnel. Cada valla es un tramo
  completo, curvado con la carretera. El túnel funciona también en curvas y pendientes.
- Añade edificios, árboles, farolas y gradas del kit **city**, usado en el primer mapa.
- Usa cámara orbital, vista superior o **Recorrer a pie** para inspeccionar el mapa.
- **Guardar: copiar mapa JSON** copia el borrador. Pégalo en un archivo para conservarlo
  entre sesiones; se recupera pegándolo en el campo y pulsando **Importar JSON**.
- Cerrar/reabrir el editor conserva el borrador en memoria. Recargar la escena lo pierde
  si no se guardó el JSON. Importar sustituye el borrador, pero se puede deshacer.

## Alcance

Editor local, hasta 160 piezas y 40 cambios de historial. Respeta el área actual de
512 × 512 m y altura 0-200 m. Rotación libre en los tres ejes; solo se limita la posición
para que la pieza completa quepa en la escena. El catálogo y los colliders de avatar
ya son GLB publicados con la escena cuando se decida hacer deploy.

No hay publicación, colaboración, checkpoints, pruebas de conducción ni carga de estos
mapas en el servidor todavía. Los circuitos existentes no se han sustituido.
**Copiar colisiones de los tramos** exporta mallas transformadas al espacio del mapa,
con fricción y clasificación para contacto de ruedas. No incluye aún la decoración,
ni equivale a un circuito listo para competir. La integración de estas mallas con
cannon-es y las pruebas de choque son el siguiente paso antes de sustituir las vallas actuales.

## Geometría y assets

`shared/tracks/modular.ts` define perfiles, muestreo y conectores. Entrada en el origen,
avance +Z, derecha +X, arriba +Y, en metros. Todos los tramos tienen 16 m de calzada.
Los túneles tienen paredes a 8,4 m de cada lado y techo abovedado hasta 6 m interiores.
Los puntos de salida de pendientes vuelven a estar nivelados respecto a la entrada.

Hay 8 tramos × 4 capas: calzada, valla izquierda, valla derecha y túnel. Cada capa lleva
su proxy `_collider`; las marcas de pintura no generan colisión. Las vallas comparten
vértices longitudinales, sin la cadena de cajas pequeñas solapadas. Rectas sin subdivisión
longitudinal innecesaria; curvas y pendientes se muestrean aproximadamente cada metro.

Desde la raíz del repositorio:

```sh
node --import ./server/node_modules/tsx/dist/loader.mjs scene/tools/modular/catalog.ts /tmp/roadster-modular-catalog.json
/Applications/Blender.app/Contents/MacOS/Blender -b -P scene/tools/modular/build.py -- /tmp/roadster-modular-catalog.json --render
npm --prefix server run test:editor
scene/node_modules/.bin/tsc -p scene/tsconfig.json --noEmit
```

Los GLB se escriben en `scene/models/modular/city/`. `manifest.json` informa de peso y
triángulos. `renders/catalog.png` muestra una recta y un túnel curvo, reimportados desde
los archivos exportados. La prueba comprueba catálogo, geometría, conectores con giros
3D (incluido gimbal lock), límites, historial, importación y exportación de colisiones.
Estas comprobaciones no sustituyen la prueba de interacción y conducción en Explorer.
