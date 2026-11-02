# Arquitectura

El detalle del modelo de tiempo, la física y el circuito actual está en `README.md`. Este
documento resume la estructura y describe la que se está construyendo (octubre 2026).

## Hoy

```
shared/     protocolo (protocol.ts), constantes (constants.ts), circuitos (tracks/), math.ts,
            motor físico cannon-es (physics/cannon.ts tras physics/types.ts, createWorld en
            physics/index.ts), controlador del coche (car-controller.ts), triggers (geometry.ts)
server/     bucle a 60 Hz, salas (rooms.ts, room.ts), reglas de carrera (RaceCar en car-sim.ts)
            sobre el coche informado de cada humano (reported-car.ts, envolventes en
            envelopes.ts) o el bot simulado (CarSim), cliente v4 de pruebas (sim-client.ts,
            test-client.ts con CHEAT), tests (validation-tests.ts, feature-tests.ts) y stats
scene/      cliente SDK7: su coche simulado (own-car.ts), red (net/), coche (car.ts), cámara
            (camera.ts), circuito (track-render.ts), HUD y menú (ui.tsx), audio, derrapes, entrada
```

- Protocolo v4 (modo fantasma, desde el 02/11/2026 en `dev`): la escena simula su coche y lo
  informa (`st`); el servidor lleva la carrera, simula solo los bots, valida lo informado por
  envolventes y corrige con `fix`. Sin colisión entre coches. Contrato:
  `docs/contracts/protocol.md`, revisión v4. Diagnóstico en el servidor: `LOG_INFRACTIONS=1`
  imprime cada muestra rechazada; `LOG_INPUT=1`, lo aceptado y lo rechazado por jugador.

- Una sala multijugador compartida y una sala propia por jugador en SOLO. Fases de sala:
  `lobby` → `countdown` → `racing` → `finished`.
- `TRACK` es hoy un singleton construido desde un polígono (`SHAPE`) con radio por vértice;
  las features (meta, salto, techo invertido) se reparten por longitud de recta.
- El circuito visible son cajas con textura; el coche y sus chorros son GLB generados en Blender.

## Lo que viene

### Varios circuitos (contrato: `docs/contracts/tracks.md`)

`shared/tracks/` sustituye a `shared/track.ts`: un generador (`generator.ts`) y una
definición por circuito (`city.ts`, `skyline.ts`, más adelante el de Ready Player One).
`TRACKS` los indexa por id. La sala guarda su circuito, el mundo físico se construye por
circuito y el cliente destruye y reconstruye el escenario cuando el circuito de la sala cambia.

### Votación y fase de presentación (contrato: `docs/contracts/protocol.md`)

En el lobby cada jugador vota un circuito (`vote`). Al arrancar, el servidor cuenta, resuelve
el empate al azar, cambia de circuito si hace falta y pasa por una fase nueva `intro`
(cinemática sincronizada) antes de `countdown`.

### Mapa 2, "Skyline"

Azoteas con huecos que exigen velocidad y propulsores, túnel invertido largo, rampas de
tonel, un sacacorchos (el loop plano es imposible, ver README) y placas de carga antes de
cada hueco. Nuevas piezas del generador con su longitud de recta declarada, para que la
asignación por longitud siga valiendo.

### Kit de estilo (contrato: `docs/contracts/kit.md`)

Piezas GLB low-poly generadas con Blender headless en `scene/tools/kit/`, dos temas (`city`,
`neon`). La escena las coloca a partir de los datos del circuito; las cajas físicas no
cambian. Los edificios se cuantizan a un catálogo para que física y visual coincidan. La
decoración se muestra y oculta por sectores según la distancia y la mirada del coche.

### Cinemáticas (contrato: `docs/contracts/cinematic.md`)

Cada circuito lleva una lista de planos; `scene/src/cinematic.ts` mueve la cámara virtual por
splines durante la fase `intro`. Saltable por jugador.

## Propiedad de ficheros durante el trabajo en paralelo

| Área | Sesión |
|---|---|
| `shared/tracks/*` (generador, city, index), `server/src/*`, `scene/src/net/*`, `scene/src/track-render.ts`, menú de voto en `ui.tsx` | Núcleo de circuitos |
| `shared/tracks/skyline.ts`, piezas nuevas del generador, `server/src/feature-tests.ts`, `bot-driver.ts` (huecos) | Mapa 2 |
| `scene/tools/kit/*`, `scene/models/kit/*` | Kit Blender |
| `scene/src/decor.ts` (colocación y streaming) | Colocación del kit |
| `shared/cinematic.ts`, `scene/src/cinematic.ts`, planos `intro` de cada circuito | Cinemáticas (la fase `intro` en `room.ts` la añade Núcleo) |
| `docs/design/*` | Dosier RPO |
| `scene/src/camera.ts`, integración, docs | Coordinador |

## Despliegue

Dos entornos, cada uno con su World y su app de CapRover. La escena elige servidor por el
nombre del World en que corre (`scene/src/config.ts`), así que un mismo build sirve para los
dos y una build de pruebas no puede acabar hablando con el servidor de producción.

| | Dev | Producción |
|---|---|---|
| World | `lowpol.dcl.eth` | `xrace.dcl.eth` |
| Servidor | `elon-roadster-race-dev.zeroxwork.com` | `elon-roadster-race.zeroxwork.com` |
| App CapRover | `elon-roadster-race-dev` | `elon-roadster-race` |
| Rama | `dev` | `main`, con etiqueta `prod-AAAA-MM-DD` en cada despliegue |

Servidor: `npm run deploy:server:dev` o `npm run deploy:server:prod` desde la raíz, en un
terminal interactivo (la CLI de CapRover se cae sin TTY). Escena: `npm run deploy:scene:dev`
o `npm run deploy:scene:prod`; el script construye con `--production`, cambia el nombre del
World en `scene.json` solo durante la subida a producción, y Pablo firma con la wallet en
5 minutos. Preview local contra el servidor dev: `npm run scene:dev` (contra el servidor de
esta máquina, `npm run scene`, como siempre).

Promoción: las ramas de trabajo se fusionan en `dev` y se prueban en el World dev; pasar a
producción es fusionar `dev` en `main`, etiquetar y desplegar servidor y escena. Todo
despliegue, en cualquiera de los dos entornos, solo cuando Pablo lo pide; a producción solo
cuando lo dice expresamente.
