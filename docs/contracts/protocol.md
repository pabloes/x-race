# Contrato: protocolo (cambios sobre `shared/protocol.ts`)

Se incrementa la versión de protocolo (`v` del `join`). El servidor rechaza clientes con
otra versión, como hoy.

## Revisión v4 (30/10/2026): modo fantasma, el cliente simula su coche

> Contrato del coordinador para S2 (cliente) y S3 (servidor). Lo que no está aquí no cambia.
> Las dos sesiones trabajan contra este texto; si una necesita apartarse, se corrige aquí
> primero. Depende de T16 (vehículo y controlador en `shared/`, ver `physics.md`).
>
> **Estado (02/11/2026).** Integrado en `dev`: `shared/` (c7d2f9c: `OwnState`,
> `WireOwnState`, `WIRE_OWN_STATE_LENGTH`, `OWN_FLAGS`, `encodeOwnState`, `decodeOwnState`,
> `FixReason`, los mensajes `st` y `fix`, `NET.protocolVersion` 4, sin colisión entre
> coches), el servidor (T18, 39cf0e2, merge 1de1bf3) y la escena (T17, 662bcf0 y f60c7b1,
> merge e050d57). Pendiente la comprobación visual en el explorador y el despliegue a dev.
> `parseClientMessage` no valida la forma de los mensajes: el servidor comprueba que cada
> muestra de `st` sea un array de 19 números finitos antes de usarla.

### Reparto de autoridad

- **El cliente es la autoridad de la física de su coche**: posición, orientación,
  velocidades, suspensión, banderas físicas y carga. Lo simula a 60 Hz con el mismo
  controlador y el mismo motor que el servidor, lo dibuja al instante y lo informa a 30 Hz.
- **El servidor es la autoridad de la carrera**: reloj, fases, controles y vueltas, orden
  de llegada, puntuación, dónde y cuándo se reaparece, records. Simula solo los bots. Valida
  lo que el cliente informa por envolventes (abajo) y, si algo no cuadra, **corrige** con un
  `fix` que el cliente aplica sin discutir.
- **No hay colisión entre coches**, ni humanos ni bots: el mundo físico del cliente solo
  tiene la pista y su coche; en el del servidor, los bots no se tocan entre sí. Barreras,
  rampas, techos y obstáculos siguen siendo sólidos en los dos lados.

### Mensajes del cliente

```ts
| { t: 'in'; i: WireInput[] }          // como hoy: entradas por tick, con redundancia
| { t: 'st'; s: WireOwnState[] }       // nuevo: estado del coche propio, 30 Hz, 2 muestras
| { t: 'respawn' }                     // como hoy; el servidor contesta con un fix
```

```ts
/**
 * Fixed layout, the car-owned half of WireCar:
 * 0 tick | 1-3 pos | 4-7 rot | 8-10 vel | 11 steer | 12 spin | 13-16 susp | 17 flags | 18 charge
 */
export type WireOwnState = number[]
export const WIRE_OWN_STATE_LENGTH = 19
```

- `tick` es el tick de la simulación local, que arranca en `welcome.tick` más media ida y
  vuelta y avanza uno por paso fijo. El tiempo del acumulador se mide con reloj de pared
  (`Date.now()`), no con el `dt` del explorador, que tras un parón llega recortado. El
  cliente corrige la deriva frente al reloj del servidor estirando o encogiendo el paso un
  1 % como mucho, y además salta, solo hacia delante: los pasos que un frame debe por encima
  del tope por frame se saltan sin simularlos (el tick avanza, el coche se queda donde
  estaba, que es lo que pasó durante el parón, y de esos ticks no se informa nada), y si el
  reloj de ping muestra el tick local más de 30 ticks por detrás del servidor, el tick salta
  del mismo modo. Nunca hacia atrás. El destino del salto es una **cota inferior** del tick
  del servidor, nunca la estimación del reloj de ping: el tick de la instantánea más
  reciente más el tiempo transcurrido desde que llegó, y solo si esa cota supera el tick
  local. La estimación de ping se pasa con la máquina cargada, y como no se retrocede
  dejaría al cliente más de 60 ticks por delante en infracción perpetua (visto por S3 con
  carga 60: miles de infracciones en clientes honestos). Por la misma razón el +1 % tampoco
  lleva el tick por encima de esa cota, ni corre antes de la primera instantánea: el cliente
  queda entre la cota y el servidor, es decir, por detrás del servidor lo que tarda en
  llegar una instantánea (unos 6 ticks con 200 ms de ida y vuelta, 1 o 2 con 50) y nunca por
  delante. El coste es salir de parrilla ese tiempo después del GO del servidor. Un salto
  hacia delante no favorece a nadie: la vuelta se mide en ticks del cliente y el salto solo
  le añade tiempo. (Visto el
  02/11/2026 con el `dt` del explorador y los pasos descartados en vez de saltados: la
  escena quedó 308 ticks por detrás con la corrección clavada en +1 % y el coche iba a
  cámara lenta.)
  `welcome.tick` es el tick del bucle del servidor, el mismo para todas las salas; una sala
  recién creada no tiene tick propio y no puede mandar 0 (fallo visto el 31/10/2026: el
  cliente arrancaba un millón de ticks atrás hasta el primer `fix`).
- Cada `st` lleva las dos últimas muestras (la actual y la anterior), igual que `in`, para
  que una pérdida no deje un hueco. El servidor ignora ticks repetidos o anteriores al
  último aceptado.
- `flags` lleva solo las banderas físicas (`Grounded`, `Boosting`, `Inverted`, `Tricking`,
  `Handbraking`, `Airborne`, `Thrusting`). `Respawning` y `Finished` las pone el servidor.
- `in` se sigue mandando: el servidor lo necesita para el libro de carga y, en el futuro,
  para la validación por replay. Los bits deben ser coherentes con el estado (un `Boosting`
  sin bit `Boost` en los ticks anteriores es una infracción).

### Mensajes del servidor

```ts
| { t: 's'; tick; now; cars: WireCar[]; race: RaceState; ack: number }   // como hoy
| { t: 'fix'; tick: number; pos: Vec3; rot: Quat; vel: Vec3; charge: number;
    reason: 'grid' | 'respawn' | 'envelope' }                           // nuevo
```

- En `s`, el coche propio aparece como los demás, con la física que el cliente informó (la
  última muestra aceptada) y la mitad del servidor rellenada: `lap`, `cp`, `rank`, `score`,
  `flags` con `Respawning` y `Finished`. El cliente **no** usa la física de su propia entrada
  de `s`; sí lee esa mitad del servidor. `ack` pasa a ser el tick de la última muestra `st`
  aceptada.
- `fix` recoloca el coche propio: el cliente aplica `reset` al vehículo en esa posición y
  orientación, pone esa velocidad y esa carga, descarta sus muestras pendientes y vuelve a
  informar desde ahí. `grid` llega al entrar en `countdown` (parrilla), `respawn` tras una
  petición propia o una reaparición forzada (fuera del mundo, parado, fuera de circuito), y
  `envelope` tras una infracción (abajo). Tras un `fix` de motivo `respawn` el cliente
  ignora la bandera `Respawning` de `s` hasta verla limpia una vez. `fix.tick` es el tick
  actual del servidor al enviarlo, también cuando el estado repuesto es una muestra vieja
  (`envelope`): el cliente pone su reloj a partir de él, y así el salto lo deja pegado al
  reloj del servidor en vez de atrasarlo lo que tuviera de antigüedad esa muestra. Al entrar
  en una sala el servidor manda `welcome` y a continuación un `fix` de parrilla (al hueco, o
  al aparcamiento si hay carrera en marcha); igual al volver de espectador. Las muestras que
  aún venían por la red cuando salió el `fix` (tick menor o igual que `fix.tick`, o
  posteriores que no siguen al estado del `fix`) se descartan sin infracción hasta la primera
  que sí lo sigue; durante 2 s se acepta además un salto atrás a ese estado.
- **Salida.** El cliente no espera al evento `go`, que llega media ida y vuelta tarde y
  regalaría ese tiempo a los bots: en cada instantánea de `countdown` calcula
  `goTick = s.tick + ceil(race.phaseMs / TICK_MS)` y aplica las teclas desde ese tick local.
  Antes, el controlador recibe entradas a cero y `in` lleva bits 0 (también en `lobby`).
  Tras `Finished` sigue mandando las teclas reales y simulando con `racing` falso, como
  hacía el servidor. El tick de GO del servidor es aquel en que la sala pasa a `racing`;
  los dos pueden diferir en un tick de redondeo, y la regla 7 lo tolera. El cliente no
  aplica teclas antes de su `goTick` aunque una instantánea ya diga `racing`: si su reloj se
  quedó atrás por un parón, sale tarde en tiempo real y recupera por la regla de deriva, en
  vez de informar movimiento en ticks anteriores al GO (infracción de la regla 7, `fix` a la
  parrilla y carrera fuera de records). Solo si no vio ninguna instantánea de `countdown`
  arranca al ver `racing`.
- Los demás coches, bots incluidos, llegan en `s` y se dibujan interpolados 100 ms atrás,
  como hoy. El propio ya no se interpola: se dibuja desde la simulación local, interpolando
  entre los dos últimos pasos fijos para que el render no vaya a 60 Hz a saltos.

### Validación por envolventes (v1)

El servidor acepta cada muestra salvo que viole alguna de estas; una muestra rechazada suma
una sola infracción aunque rompa varias envolventes. Tres infracciones en 5 s producen un
`fix` de tipo `envelope` al último estado aceptado. Una sola infracción ya marca la carrera
del jugador como **no válida para records** (sí cuenta para la clasificación de la sala): el
libro solo admite carreras en las que el servidor aceptó todas las muestras. Como las
muestras llegan antes que sus teclas, el servidor espera hasta 100 ms de reloj de sala al
`in` del tick de una muestra antes de juzgarla (tiempo, no ticks: al recuperar ticks tras
un parón el servidor corre varios seguidos y una espera en ticks caducaba con el `in` ya en
cola, dando falsos "boosting without the key"). El orden de llegada a meta se decide por el tiempo de carrera
de cada coche en sus propios ticks, no por cuándo llega el informe al servidor.

1. **Velocidad**: módulo de `vel` menor o igual que el tope del turbo en el aire
   (`CAR.airBoostTopSpeed`, 44 m/s) más un 10 %, es decir 48,4 m/s; componente vertical
   acotada por propulsores y gravedad. El tope en pista (`CAR.maxSpeedBoost`, 40 m/s) no
   sirve de referencia: el turbo en el aire empuja hasta 44 y la caída añade velocidad
   vertical, y el harness mide 44,7 m/s honestos en el salto de City con turbo en el aire
   y 44,2 en el sacacorchos.
2. **Continuidad**: distancia entre dos muestras consecutivas menor o igual que la mayor de
   las dos velocidades (módulo) por el tiempo transcurrido entre sus ticks, más 0,1 m. El
   margen cubre el redondeo del cable (1 cm) y la aceleración dentro del intervalo; con
   0,5 m por muestra un cliente que informase velocidad cero podía "andar" a 15 m/s. Tras
   un `fix`, la primera muestra se mide desde el estado del `fix` en `fix.tick`.
3. **Posición**: dentro de `track.extent`, por encima de `RACE.killY`; sobre calzada (la
   misma prueba de fuera de circuito que hoy, con `offCircuitMargin`) o en el aire menos de
   6 s seguidos. Fuera de eso no es infracción sino reaparición forzada, como hoy.
4. **Controles**: los detecta el servidor con el segmento entre muestras consecutivas contra
   sus triggers, en orden, como hoy. Entre dos controles consecutivos tiene que pasar al menos
   la distancia por la línea de carrera entre ellos, multiplicada por un factor de trazada
   de 0,8 (cortar las curvas por dentro acorta el camino), dividida por los 48,4 m/s de la
   regla 1; un control antes de tiempo no cuenta. Medida del factor (T18): la recta entre dos
   controles consecutivos es como mucho un 21 % más corta que la línea (0,79 en Skyline 6→7,
   0,80 en City 7→8); como ningún coche honesto pasa de 44 m/s, ningún tiempo honesto baja de
   0,79 × 48,4 / 44 = 0,87 del de la línea a 48,4 m/s, y los bots en sus siete niveles no
   bajan de 1,60. El 0,8 deja un 8 % bajo ese 0,87; con la continuidad a 0,1 m solo salta a
   quien pasa de unos 50 m/s efectivos.
5. **Carga**: el servidor lleva su propio libro a partir de los bits `Boost` y `Thrust`
   recibidos, la regeneración y las placas que el segmento cruza; la carga informada no puede
   superar el libro en más de 0,05. El libro se reinicia con la carga informada en cada
   muestra aceptada, para que el margen no se acumule, y arrastra las placas de los últimos
   20 ticks (con 0,5 m de margen en la placa), porque el servidor ve la placa un poco antes
   que el coche. Debilidad conocida: quien no gasta puede inflar la carga hasta el ritmo de
   regeneración del derrape (0,25 por segundo), porque el libro regenera siempre al máximo.
6. **Reloj**: al juzgarse, el tick de la muestra queda entre el tick del servidor menos 120
   y el tick del servidor más 60. "El tick del servidor" es el del bucle por reloj de pared
   (`floor(now / TICK_MS)`), no el contador de la sala, que tras un parón del proceso va
   hasta 8 ticks por detrás mientras recupera. Si la sala estuvo parada, el límite inferior
   se amplía en lo que duró el parón para las muestras que llegan justo después: lo que el
   cliente mandó durante el parón llega todo junto y no es culpa suya (visto el 03/11/2026
   con la máquina cargada: 46 `fix` de reloj a un bot honesto). No hay límite de ritmo: un salto hacia
   delante tras un parón es legítimo (arriba) y solo añade tiempo a la vuelta. El límite
   inferior es el que impide conducir a cámara lenta: quien simule despacio tiene que saltar
   hacia delante cada 2 s como mucho, y cada salto devuelve a la vuelta el tiempo que la
   cámara lenta le ahorró. Fuera de la ventana, infracción, y el `fix` de envolvente que
   sigue (último estado aceptado sellado con el tick actual) resitúa el reloj del cliente.
   Un control cruzado dentro de un hueco de ticks (un salto) se coloca al final del hueco:
   se supone que el coche recorrió el tramo entonces, a la mayor de las dos velocidades. Con
   la interpolación lineal, un parón justo antes de la meta recortaba la vuelta.
7. **Salida**: desde el `fix` de parrilla hasta el tick de GO del servidor, cada muestra
   queda a 0,2 m o menos en horizontal de la posición de ese `fix` (el coche se asienta en
   la suspensión, por eso no es cero). Las muestras con tick mayor o igual que el GO del
   servidor menos 2 quedan exentas, porque el cliente calcula el GO por su cuenta (arriba)
   y puede adelantarse un tick de redondeo. Sin esta regla la 2 permitía salir reptando
   durante la cuenta atrás.

Lo que estas reglas no cazan (constantes de agarre retocadas, un motor un 5 % más fuerte) se
deja para una validación por replay con tolerancia (v2): el servidor vuelve a simular las
entradas desde el último estado aceptado y compara. Es posible porque el código es compartido
y se decidirá solo si los records lo piden.

### Tiempos y records

- El cruce de un control se sitúa en el tiempo por interpolación lineal dentro del segmento
  entre las dos muestras que lo encierran, en **ticks del cliente** (regla 6 garantiza que no
  corren más deprisa que el servidor). Tiempos de vuelta y de carrera salen de esos ticks;
  el reloj de sala (`timeMs`) y los eventos siguen siendo del servidor.
- Un participante con infracciones no entra en el libro de records de `/stats`; la página lo
  marca. El resto, como hoy.

### Lo que no cambia

Fases, votación, `welcome`, eventos, `standings`, `players`, `ping`/`pong`, el formato de
`WireCar` y el renderizado de los demás coches. La versión de protocolo sube a 4 porque
aparecen `st` y `fix` y cambia el significado de `ack`.

## Fases

> **Revisión del 23/10/2026 (T14):** la fase `intro` se elimina; `lobby` pasa a `countdown`
> al resolver la votación. Ver `cinematic.md`.

```ts
export type RacePhase = 'lobby' | 'countdown' | 'racing' | 'finished'
```

No hay fase de cinemática: el vuelo por el circuito es cosa del cliente y se ve en `lobby`
(ver `cinematic.md`). Transición: `lobby` → (recuento de votos, cambio de circuito si procede,
coches en parrilla) → `countdown` → `racing`, sin pausa entre START y la cuenta atrás.
La versión de protocolo sube a 3 porque desaparece un valor de `RacePhase`.

## Estado de sala

```ts
export type RaceState = {
  // ...lo de hoy...
  track: TrackId                               // circuito actual de la sala
  votes: Partial<Record<TrackId, number>>      // recuento; vacío fuera del lobby
}
```

## Mensajes del cliente

```ts
| { t: 'vote'; track: TrackId }
| { t: 'ping'; id: number; clientTime: number; rtt?: number }
```

- Un voto por jugador (incluidos espectadores), sustituye al anterior, solo en `lobby`.
- Un id desconocido se ignora. En SOLO el único voto decide directamente.
- El servidor no manda confirmación: el cliente ve su efecto en `votes` de la siguiente instantánea.
- `rtt` (ping): ida y vuelta en ms medida por el cliente hasta ese momento; falta hasta el
  primer `pong`. El servidor la guarda por jugador desde que empieza la cuenta atrás y la
  resume (mediana y percentil 95) en cada participante del registro de carreras de `/stats`.
  Es un dato del cliente y no se verifica: falsearlo no da ventaja.

## Mensajes del servidor

`welcome` añade:

```ts
tracks: { id: TrackId; fingerprint: string }[]   // todos los circuitos que conoce el servidor
```

El cliente compara con sus `TRACKS`; si alguno no coincide, `trackMismatch` como hoy. `trackId`
sigue siendo el circuito actual.

Evento nuevo:

```ts
| { t: 'track'; track: TrackId; votes: Partial<Record<TrackId, number>>; tie: boolean }
```

Se emite al resolver la votación, antes de `countdown`, para el aviso en pantalla ("SKYLINE, por
sorteo"). El sorteo usa `Math.random` **solo en el servidor** (`room.ts`), nunca en `shared/`.

## Reglas de recuento

1. Se cuentan los votos presentes al abrir la puerta (`start`).
2. Sin votos: se repite el circuito actual.
3. Más votado gana; empate entre los más votados: sorteo uniforme entre ellos.
4. Si el ganador es distinto del actual, la sala reconstruye su mundo físico y recoloca a
   todos los corredores en la parrilla nueva antes de entrar en `countdown`.
5. Al volver a `lobby` los votos se vacían.

## Revisión v4.1 (03/11/2026): plataforma del visitante y gráfico en `/stats`

> Contrato del coordinador para la sesión de stats. Solo informativo: no cambia la carrera
> ni la versión de protocolo; un `join` sin `client` sigue valiendo.

```ts
export type ClientInfo = {
  platform: 'desktop' | 'web' | 'mobile' | 'vr' | 'unknown'
  os?: 'ios' | 'android' | 'windows' | 'mac' | 'linux' | 'unknown'
  agent?: string   // la cadena de agente del explorador, recortada a 120 caracteres
}
| { t: 'join'; v: number; name: string; address?: string; client?: ClientInfo }
```

- La escena rellena `platform` con lo que contesta `getExplorerInformation` (y con
  `getPlatform` como hoy en `scene/src/platform.ts` si el explorador no la tiene), y `os`
  leyendo la cadena de agente (iPhone/iPad → `ios`, Android → `android`, Windows, Mac,
  Linux); lo que no reconoce es `unknown`. Lo manda en cada `join` (también al cambiar de
  sala).
- El servidor valida la forma (cadenas, valores de la lista, `agent` recortado) y la guarda
  en el libro de visitantes: la última plataforma y sistema de cada visitante y un recuento
  de entradas por plataforma. Los invitados sin wallet, que cuentan como un solo visitante,
  llevan el recuento mezclado.
- El libro añade un **rollo por día** (fecha UTC): visitantes únicos (wallets distintas, los
  invitados como una), entradas y carreras completadas, persistido con lo demás, para que
  el gráfico no dependa de las 300 carreras que se guardan.
- La página `/stats` muestra la plataforma por visitante ("Desktop", "Web", "Mobile ·
  iPhone", "Mobile · Android", "VR"), tarjetas con el recuento de visitantes por plataforma,
  y un gráfico de visitantes únicos y carreras completadas por día (SVG en línea, sin
  librerías externas; por día en hoy/semana/mes, por mes en año/todo, siguiendo los enlaces
  de rango que ya existen). Los records no cambian.
