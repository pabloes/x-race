# Tareas

Estado: `pendiente` · `en curso` · `en revisión` · `hecho` · `bloqueado`. Actualiza tu fila
al empezar y al terminar; el coordinador integra.

| Id | Tarea | Sesión | Modelo | Depende de | Estado | Rama |
|---|---|---|---|---|---|---|
| T0 | Contratos y docs de coordinación | Coordinador | Fable 5.1 | — | hecho | main |
| T1 | `shared/tracks/`: generador + definición `city`, `TRACKS`, todos los consumidores reciben el `Track` por parámetro; fingerprints múltiples en `welcome` | Núcleo | Opus 5.5 | T0 | en revisión (5398783, verificado por el coordinador: 13/13, build) | claude/tracks-core-811152 |
| T2 | Votación: mensaje `vote`, recuento, sorteo, reconstrucción del mundo físico, fase `intro` en la sala, menú de propuesta y voto | Núcleo | Opus 5.5 | T1 | en revisión (8451b14) | claude/tracks-core-811152 |
| T3 | Reconstrucción del escenario en cliente al cambiar de circuito; minimapa y HUD por circuito | Núcleo | Opus 5.5 | T1 | en revisión (955c3cf) | claude/tracks-core-811152 |
| T4 | Features nuevas del generador: `gap`, `tunnel`, `corkscrew`, `bigramp`, perfil de altura | Mapa 2 | Opus 5.5 | T1 (separación generador/definición) | en revisión (617357f) | claude/sad-benz-980eca |
| T5 | Definición `skyline`, escenarios de físicas, vuelta completa del harness, bots con `hint` | Mapa 2 | Opus 5.5 | T4 | hecho salvo visual (b15f01d integra cool-colden + skyline: 17/17, 3 vueltas, test:decor ok). Rama de integración actual | claude/sad-benz-980eca |
| T6 | Kit `city`: scripts bpy, atlas, piezas de la tabla, manifest, renders | Kit Blender | Opus 5.5 | T0 | hecho (f36c5d9 piezas, 3247a2a texturas por pieza, 0,48 MB); pendiente verlo en el explorador | claude/kit-blender-f880a5 |
| T7 | Kit `neon` | Kit Blender | Opus 5.5 | T6 | hecho (5c06cbb: 21 piezas, 2.674 tris, 0,52 MB; palm y hologram) | claude/kit-blender-f880a5 |
| T8 | `decor.ts`: colocación determinista por circuito y streaming de visibilidad | Colocación | Sonnet 5.5 | T1, T6 (primeras piezas) | hecho salvo visual (cff7eff; verificado por el coordinador: build, 13/13, test:decor; 1.274 piezas, máx 339 entidades y 37 k tris visibles) | claude/cool-colden-660a83 |
| T9 | `shared/cinematic.ts`, `scene/src/cinematic.ts`, `defaultIntro`, planos de `city`, salto | Cinemáticas | Sonnet 5.5 | T0 (fase `intro` la añade Núcleo en T2) | en revisión; integrada y adaptada por Núcleo en claude/tracks-core-811152 (edd3e03): al mergear, usar esa rama, no la de cinematics | claude/cinematics-df5088 |
| T10 | Dosier de diseño del circuito Ready Player One | rpo-circuit | Opus 5.5 | — | en revisión (sin commit, en `.claude/worktrees/rpo-circuit-dossier-020bdd/docs/design/`) | claude/rpo-circuit-dossier-020bdd |
| T11 | Cámara: retraso solo del desplazamiento en el marco del coche (tirones) | Coordinador | Fable 5.1 | — | en revisión (Pablo en preview) | main |
| T12 | Integración, typecheck, tests, bots, tamaño del deploy, README | Coordinador + Verificación | Haiku 5.5 | todo | pendiente | |
| T13 | UI nueva según `docs/design/ui/mockup/`: logo PNG fiel a la referencia, paneles 9-slice, lobby lateral con carrusel de voto, HUD por fase, controles plegables (sin rótulo de intro) | UI | Opus 5.5 | T3, T9 | hecho salvo visual (79a2310 lobby y HUD, b3f472d assets; 5867515 integra sad-benz y cinematics; ajustes de Pablo: zonas seguras d3e7e81, HUD mínimo 95b7714, cuenta atrás 10 s 93d671e, paddock al norte 5c57692; textos en inglés en curso). Rama de integración actual | claude/ui-restyle-b5faed |
| T15 | Físicas: turbo en el aire (impulso longitudinal con gasto de carga) y barreras sólidas generadas en `shared/` con collider en servidor, con solape en juntas y escenarios de roce | Mapa 2 | Opus 5.5 | T13 | hecho salvo visual (6739c52 turbo en el aire: 16 kN, tope 44 m/s, +14 m de salto; ab6a616 barreras: una caja por recta y pocas por curva, fricción 0, sin solape, embudos de 5 m; city 211 y skyline 93 colisionadores, 0,08 ms por coche). Integrado en main | main |
| T14 | Flujo nuevo de cámara: vuelo en bucle por el circuito mientras el lobby está abierto, START transiciona 1 s al coche y arranca el countdown; se elimina la fase `intro` del servidor. Causa raíz del fallo: `scene/src/cinematic.ts` no se integró en edd3e03 | Cinemáticas | Sonnet 5.5 | T9, T5 | hecho salvo visual (7d9f040 servidor y shared, 6385490 cliente; verificado por el coordinador: build y 13/13). Rama de integración actual | claude/cinematics-df5088 |
| T19 | cannon-es único motor en el servidor: paridad (anclajes al centro de la caja, rayos de rueda solo contra pista, rigidez lateral 0,3, placa sin fricción bajo el chasis, muelles +25 %) y borrado del motor viejo con todas sus menciones | Mapa 2 | Opus 5.5 | T15 | hecho (af1b113; integrado en dev 158ad85: City 17/17, Skyline 19/19, vueltas dentro del 1 %). Pendiente conocido: con 4 bots, 1 a 2 reapariciones por carrera en choques múltiples | claude/cannon-only |
| T20 | Dos entornos dev y producción, ping por piloto en `/stats` (mediana y p95), lag simulado `LAG_MS`/`JITTER_MS`, `START=1` en bots, editor modular de Codex commiteado | Coordinador | Fable 5.1 | — | hecho (7d30ff8 en dev); falta crear la app dev en CapRover y publicar las dos escenas | dev |
| T16 | Vehículo compartido: motor en `shared/physics/`, controlador del coche en `shared/car-controller.ts`, reglas de carrera en `server/src/car-sim.ts`, paridad exacta, spike real en QuickJS, contrato `physics.md` | S1 shared-vehicle | Opus 5.5 | T19 | hecho (2b10e7e; integrado en dev e1da368; verificado por el coordinador: typecheck, City 17/17, Skyline 19/19, harness idéntico a dev, decor, stats, 4 bots). Medido en QuickJS: City 1.0 ms por paso, 6 % de CPU (ver `physics.md`) | claude/shared-vehicle-d06f66 |
| T17 | Cliente simula: bucle fijo a 60 Hz en la escena, coche propio simulado en local y dibujado al instante, entradas por tick local, `st` a 30 Hz, `fix` del servidor, los demás como fantasmas | S2 client-sim | Opus 5.5 | T16, medición en QuickJS (hecha: 1,0 ms por paso) | hecho salvo visual (662bcf0 y f60c7b1; integrado en dev e050d57. Primera prueba de Pablo: la escena iba a cámara lenta porque el reloj usaba el `dt` del explorador y descartaba pasos; arreglado en 42c2b44 y 73ff10f: reloj de pared, saltos hacia delante a la cota de las instantáneas, integrado en dev afe6d7d). Pendiente la segunda prueba en el explorador | claude/client-sim-fd364e |
| T18 | Servidor valida: coche reportado para humanos, seis envolventes, `fix` (grid, respawn, envelope), sellado de controles y tiempos por ticks del cliente, libro de carga, records solo sin infracciones, cliente de pruebas v4 con trampas y `test:validation` | S3 server-validate | Opus 5.5 | T16, contrato v4 (la parte de `shared/` está en dev c7d2f9c) | en revisión (39cf0e2, solo `server/` y `test:validation` en el package.json raíz; verificado por el coordinador: typecheck, City 17/17, Skyline 19/19, harness idéntico a dev, validation, stats, decor; por red con 200 ms y 40 de jitter: 4 clientes honestos acaban su carrera con 0 infracciones, `CHEAT=speed` 105 fix y `CHEAT=jumpstart` 6 fix). Integrado en dev 1de1bf3, con las mismas pruebas en verde allí. Regla 6 como ventana de ticks, controles en huecos y espera de teclas en 100 ms: d3950e4, integrado en dev b3bbf6e (validation 62/62) | claude/server-validate-fca469 |
| T21 | Stats v4.1: explorador por visitante, rollo por día y gráfico de visitantes y carreras; wallets acortadas (`0x1234...abcd`) en todo el HTML; selector de circuito que escala a cientos | S4 stats | Sonnet 5.5 | T20 | hecho (a3c4beb y 52c2bd0; verificado por el coordinador: typecheck, test:stats 73/73, features, página en vivo sin direcciones completas) | worktree-stats-platform |

## Decisiones tomadas (31/10/2026)

- El editor de circuitos en el mundo (Codex, 26/10) no tiene entrada en el juego hasta que
  se diseñe su UX: su botón estaba bajo el de saltar y un espectador lo pulsaba sin querer.
  El módulo sigue en `scene/src/editor/`, apagado por `TRACK_EDITOR` en `ui.tsx`.

## Decisiones tomadas (29 y 30/10/2026)

- Dos entornos: dev es `lowpol.dcl.eth` con la app `elon-roadster-race-dev` (rama `dev`);
  producción es `xrace.dcl.eth` con la app `elon-roadster-race` (rama `main`). Producción no se
  toca hasta que lo mismo se haya visto bien en dev.
- cannon-es es el único motor, también para el cliente: la escena es QuickJS sin WASM. Motor
  propio descartado por ahora; `shared/physics/` queda detrás de una interfaz estrecha por si
  algún día se sustituye.
- Modo carrera "tipo Trackmania": sin colisiones entre coches; cada cliente simula su coche; el
  servidor valida por envolventes (v1), sella controles, coloca reapariciones y simula solo los
  bots. La validación por replay con tolerancia (v2) se hará solo si los records lo piden.
- Modo bola, tipo Rocket League con el Roadster y un imán en el morro, después del modo
  fantasma; documento de diseño antes de código.
- Modelo de coche "caja pegajosa" (adherencia según la normal local de la superficie),
  aceptado para loops, tubos y techos; coincide con el catálogo v2 del editor modular.

## Decisiones tomadas (22/10/2026)

- Hora del día: la que toque; nada de `skyboxConfig.fixedTime`. Los dos kits deben verse bien
  de día y de noche (el neón apoya en emisivos).
- Mapa 2 "Skyline": azoteas con huecos, túnel invertido largo, rampas de tonel y un
  sacacorchos. Loop plano descartado (README).
- Kit low-poly; decoración por sectores que se enciende y apaga según distancia y mirada.
- Votación: un voto por jugador, cambiable, abstenciones no cuentan, empate al azar.
- Cinemática: 12 s, saltable por jugador, sincronizada por fase de sala.

## Notas de Núcleo (T1 a T3)

- `TrackId` es solo `'city'` hasta que exista `skyline.ts`: Mapa 2 lo amplía en `types.ts`,
  lo registra en `TRACKS` (`shared/tracks/index.ts`) y trae sus escenarios en
  `server/src/scenarios/` (el registro `SCENARIOS` exige uno por circuito).
- Las features nuevas (`gap`, `tunnel`, `corkscrew`, `bigramp`) y la altura de vértice lanzan
  "not built yet" en el generador; cada una necesita su entrada en `SPAN`.
- `shared/cinematic.ts` solo trae el tipo `Shot`; `Track.intro` es `[]` mientras falte
  `defaultIntro`. El enganche de `playIntro` está comentado en `renderSystem` (`scene/src/index.ts`).
- Minimapa por circuito: `MINIMAPS` en `ui.tsx`; sin placa, panel liso. `make-minimap.py`
  escribe siempre `images/minimap.png`, así que un segundo circuito necesita que el script
  acepte el nombre de salida.
- `protocolVersion` pasa a 2: servidor y escena se despliegan juntos.
