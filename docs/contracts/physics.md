# Contrato: físicas y controlador del coche

Desde T16 el motor físico y el controlador del coche son código compartido: el servidor
(hoy todos los coches; con el protocolo v4, solo los bots) y la escena (su propio coche)
ejecutan exactamente lo mismo. Las reglas de carrera siguen siendo del servidor.

## Módulos

```
shared/physics/types.ts     Vehicle, PhysicsWorld, WheelState: la costura con el motor
shared/physics/cannon.ts    CannonWorld y el vehículo de cannon-es (única implementación)
shared/physics/index.ts     createWorld(track), engineName()
shared/car-controller.ts    CarController, CarHappening: teclas a fuerzas, estado físico, batería
shared/geometry.ts          pointInBox(): punto dentro de caja orientada (triggers, calzada)
server/src/car-sim.ts       CarSim: reglas de carrera de un coche, sobre un CarController
```

Nadie fuera de `shared/physics/` importa `cannon-es`. `server/src/physics/` ya no existe.

**Resolución de `cannon-es` desde `shared/`.** `shared/` no tiene `node_modules`, así que
los dos `tsconfig.json` (servidor y escena) mapean el paquete a su propia copia:
`"paths": { "cannon-es": ["./node_modules/cannon-es"] }`. Lo respetan `tsc`, `tsx` y el
esbuild de `sdk-commands`, que lo empaqueta en la escena. El esbuild del servidor ni lo
resuelve: con `--packages=external` lo deja como import externo, y en el contenedor lo
encuentra en el `node_modules` de la imagen. Las dos copias son `^0.20.0`; si
alguna vez divergen, la paridad entre cliente y servidor deja de estar garantizada.

## Interfaces del motor

```ts
interface Vehicle {
  setSteering(radians: number): void
  setEngineForce(newtons: number): void      // total, repartido entre las cuatro ruedas
  setBrake(newtons: number): void
  setRearGrip(frictionSlip: number): void
  applyForce(f: Vec3): void                  // dura exactamente un paso
  applyImpulse(i: Vec3): void
  applyTorque(t: Vec3): void
  setGravityScale(scale: number): void       // emulada con una fuerza en updateVehicle
  setDamping(linear: number, angular: number): void   // tasas por segundo
  position(): Vec3                           // centro de la caja, no el centro de masas
  rotation(): Quat
  linvel(): Vec3
  angvel(): Vec3
  forwardSpeed(): number                     // con signo, a lo largo del morro
  wheel(index: number): WheelState           // FL, FR, RL, RR
  setLinvel(v: Vec3): void
  setAngvel(v: Vec3): void
  setRotation(q: Quat): void
  reset(pos: Vec3, yaw: number): void        // teletransporte; borra velocidades y fuerzas
  updateVehicle(dt: number): void            // ruedas y suspensión; antes de world.step()
}

interface PhysicsWorld {
  readonly engineName: string
  createVehicle(pos: Vec3, yaw: number): Vehicle
  removeVehicle(v: Vehicle): void
  step(): void                               // un paso fijo de TICK_DT
  dispose(): void
}
```

Sin cambios respecto a la versión que vivía en `server/src/physics/`, salvo uno para el
modo fantasma (protocolo v4): **los coches no colisionan entre sí**. La máscara de colisión
del chasis deja fuera al grupo de los coches, en el servidor (bots) y en la escena (el
coche propio, que además es el único de su mundo). Pista, barreras, rampas y techos siguen
siendo sólidos. Los rayos de las ruedas ya solo veían la pista.

## API del controlador

```ts
class CarController {
  constructor(track: Track, vehicle: Vehicle)
  setTrack(track: Track, vehicle: Vehicle): void   // otro circuito es otro mundo
  setInput(bits: number): void                     // InputBit; se mantiene hasta el siguiente
  reset(pos: Vec3, yaw: number): void              // salida de carrera: coche y batería a cero
  step(dt: number, nowMs: number, racing: boolean): CarHappening[]
  hold(dt: number, respawnAt?: { pos: Vec3; yaw: number }): void
  flags(): number                                  // banderas físicas de CarState
  suspension(): [number, number, number, number]

  vehicle: Vehicle
  charge: number                                   // 0..1, escribible (tests, futuro `fix`)
  steer: number; spin: number
  grounded: boolean; inverted: boolean; boosting: boolean; thrusting: boolean
  readonly tricking: boolean
  readonly input: number
  pos: Vec3; up: Vec3; linvel: Vec3; speed: number // el chasis al empezar el último step
}
```

Un tick, en este orden: `setInput(bits)`, luego `step(...)` (o `hold(...)` si el coche
está retenido), luego `world.step()`. `step` lee el chasis, aplica todas las fuerzas del
tick y llama a `vehicle.updateVehicle(dt)` al final; `hold` deja motor a cero, freno de
mano y ruedas rectas, recoloca el coche si se le pasa `respawnAt` y también llama a
`updateVehicle`.

- `racing` falso (lobby, cuenta atrás) ignora las teclas para conducir, pero el coche se
  sigue simulando. La regeneración de batería sí mira los bits de freno y acelerador aunque
  no se esté corriendo; se conserva tal cual estaba.
- `nowMs` solo lo usa el enfriamiento de 2 s de las placas de carga. El servidor pasa su
  reloj de sala; un cliente puede pasar `tick * 1000 / 60`.
- `pos`, `up`, `linvel` y `speed` son lo que el controlador leyó al empezar el tick, antes
  de aplicar nada. Las reglas comprueban contra eso, igual que antes del traslado.
- `flags()` devuelve `Grounded`, `Airborne`, `Boosting`, `Thrusting`, `Inverted`,
  `Tricking` y `Handbraking`. `Respawning` y `Finished` los añade `CarSim`.

`step` devuelve lo que ha pasado en el tick y que las reglas pueden querer puntuar o
anunciar, en el orden en que pasó. La batería ya está pagada para todos:

```ts
type CarHappening =
  | { t: 'invert'; entered: boolean }        // entra o sale de la zona invertida
  | { t: 'ceilingRun' }                      // primera salida de la zona en esta carrera
  | { t: 'pad' }                             // placa de carga recogida
  | { t: 'trick'; name: string }             // terminó un giro guiado
  | { t: 'landing'; airborneMs; rolls; flips; pitch; cleared }  // aterrizaje tras >= minAirTimeMs
```

## Controlador frente a reglas

Criterio: **todo lo que aplica fuerzas o cambia el estado físico del coche es
controlador; todo lo que lee ese estado para producir eventos de carrera es regla del
servidor.**

En el controlador (`shared/car-controller.ts`):

- Teclas a fuerzas: motor, marcha atrás, freno, freno motor, freno de mano.
- Dirección con su velocidad de giro, y el control de guiñada que da el derrape.
- Agarre trasero (freno de mano y derrape), asistencia de agarre lateral.
- Grava: motor recortado, tope de velocidad y arrastre fuera del asfalto (incluida la
  búsqueda de la línea de carrera que lo decide).
- Propulsores con su gravedad a cero, su arrastre y su nivelado.
- Turbo con histéresis, tope de velocidad, empuje por el morro en el aire.
- Carga aerodinámica, amortiguación en suelo y en el aire.
- Control en el aire, auto enderezado y asistencia de aterrizaje.
- Zona invertida: el medio tonel, la gravedad a −1 y la recuperación al salir.
- Giros guiados (`Barrel Roll`, `Roadster Flip`, `Recovery`): el giro y su recompensa de carga.
- Batería: consumo de turbo y propulsores, regeneración (derrape, frenada, rueda libre),
  placas de carga con su enfriamiento, recompensas de techo, giros, rotaciones y obstáculos.
- Acumuladores de aire: tiempo en el aire, rotación de alabeo y cabeceo, obstáculos
  sobrevolados.
- Banderas físicas y el giro visual de las ruedas (`spin`).
- La retención durante la reaparición (`hold`) y la colocación del coche (`reset`).

En las reglas (`server/src/car-sim.ts`):

- Controles y vueltas, tiempos de vuelta y mejor vuelta, terminado.
- Reaparición: cuándo (petición, retardo) y dónde (parrilla o último control, con carril
  por id y altura de la calzada).
- Puntuación: `Ceiling Run` 500, `Barrel Roll` 300, el aterrizaje (aire, rotaciones,
  obstáculos) con su nombre (`Big Air`, `Huge Air`, `Backflip`...), y los `GameEvent`.
- Detectores: fuera del mundo (kill Y y `extent`), fuera de circuito, volcado o parado en
  el aire, atascado.
- `rank`, `progress()` y `toState()`, que compone la mitad física del controlador con la
  mitad de carrera.

Decisiones de frontera tomadas en T16:

- **Obstáculos sobrevolados** van en el controlador aunque el brief los listaba como regla:
  pagan carga al aterrizar, y la carga es del controlador (y del cliente en v4). Las reglas
  solo reciben la cuenta en `landing.cleared` y la puntúan.
- **Los puntos de los giros guiados** salen del controlador: este informa del nombre y
  `CarSim` decide cuánto vale (`TRICK_POINTS`). Hoy solo `Barrel Roll` puntúa.
- **El aterrizaje** se informa solo si el coche estuvo en el aire al menos
  `TRICK.minAirTimeMs`, que es el mismo umbral que decide si se paga carga.
- **`geometry.ts`** pasa a `shared/` porque lo usan las dos partes, y pierde su caché por
  caja (estado de módulo): reconstruye la rotación inversa en cada prueba, lo que no se nota.

## Determinismo de `shared/`

- Nada de `Math.random`, reloj (`Date`, `performance`), `process`, APIs ni tipos de Node.
- Sin estado de módulo mutable: todo el estado vive en instancias (`CarController`,
  `CannonWorld`). Dos mundos construidos con el mismo `Track` son iguales al bit.
- El tiempo entra por parámetro (`dt`, `nowMs`). Para la misma secuencia de entradas desde
  el mismo estado, el resultado es el mismo en cualquier motor JavaScript que siga IEEE 754
  (V8 y QuickJS lo siguen; `Math.sin` y compañía pueden diferir en el último bit entre
  motores, así que la paridad cliente-servidor es muy cercana, no garantizada al bit).
- Todo `shared/` compila bajo el `tsconfig` de la escena; `npm run typecheck` lo comprueba.

Paridad del traslado (T16, medida contra `dev` 158ad85): la salida completa de
`test:features` (City 17/17, Skyline 19/19) y del harness (City 63.95 / 59.13 / 59.18 s,
Skyline 63.82 / 58.00 / 57.77 s, 0 reapariciones) es idéntica línea a línea, salvo la del tiempo de reloj.

## Coste y cómo medirlo en QuickJS

`scene/src/spike-cannon.ts` monta el mundo compartido del circuito activo con todas sus
cajas estáticas y el coche real con el controlador compartido, lo conduce con teclas
sintéticas siguiendo la línea de carrera (con un salto con propulsores y dos segundos de
turbo cada diez) y lo avanza a 60 Hz. Cada 2 s escribe en el HUD, abajo a la derecha, y en
consola: ms por paso (media y peor), % de CPU, coste de construir el mundo, cajas y fps.

Para medir: poner `SPIKE_CANNON = true` en ese fichero, `npm run scene` (o desplegar a
dev) y leer la línea del HUD en el explorador, en los dos circuitos. Volver a `false`
antes de commitear.

**Medida en QuickJS (30/10/2026, explorador de Decentraland en el portátil de Pablo, con
el servidor local y la preview corriendo a la vez):**

| | ms por paso | peor paso | CPU | construir el mundo | cajas |
|---|---|---|---|---|---|
| City, en carrera | 1.02 a 1.06 | 2 ms | 6.2 % | 15 ms | 426 |
| City, en el lobby (cargando) | 1.40 | 22 ms | 8.0 % | 15 ms | 426 |

El explorador corre la escena a 30 fps, así que el spike da dos pasos por frame. Con un
milisegundo por paso el cliente simula su coche a 60 Hz con el mundo entero, sin recortar
cajas por sector; Skyline tiene menos cajas (343) y no hace falta medirlo. El peor paso de
22 ms fue uno, durante la carga de la escena; el bucle fijo del cliente acota los pasos
por frame (4 en el spike) para que un parón así no se acumule.

Referencia en Node (V8 con JIT, el mismo portátil, cargado): un coche a ritmo de carrera
cuesta unos 0,8 ms por paso en CITY y 0,6 en SKYLINE; construir el mundo, 12 y 15 ms. La
mayor parte no es el coche sino el mundo: `World.step` recorre todos los cuerpos, y cada
caja estática es uno (426 en CITY, 343 en SKYLINE). El controlador son unos 0,05 ms. En el
servidor ese coste fijo se reparte entre los coches de la sala; en el cliente lo paga
entero un solo coche. QuickJS no tiene JIT, así que el número de la escena será bastante
mayor que el de Node: es el que decide.
