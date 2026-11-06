# ELON RACE — Decentraland

Carreras multijugador en **modo fantasma**: cada jugador simula su propio coche en la escena
con el mismo código que el servidor (cannon-es a paso fijo de 60 Hz), y el servidor lleva la
carrera, valida lo que cada cliente informa y lo corrige si hace falta. Los demás coches
llegan en instantáneas a 30 Hz por WebSocket y se interpolan en el cliente de Decentraland.
El escenario tiene rampas, obstáculos que hay que sobrevolar, barra de carga y una
**carrera por el techo boca abajo**, el truco que Tesla enseñó con el Roadster.

```
shared/    protocolo, constantes y trazado: la única fuente de verdad para ambos lados
server/    autoridad de la carrera (Node + cannon-es): valida los coches informados, simula los bots, banco de pruebas
scene/     cliente Decentraland SDK7: simula su coche y dibuja el resto
```

## Arrancar

```bash
npm run install:all      # instala server/ y scene/
npm run server           # físicas en ws://localhost:8787  (terminal 1, déjala abierta)
npm run scene            # preview en :8000 y abre el explorador de escritorio (terminal 2)
```

`npm run scene` compila, sirve la escena y lanza Decentraland.app solo. Si cierras el
explorador y quieres volver a entrar sin reiniciar la preview:

```bash
open 'decentraland://realm=http%3A%2F%2Flocalhost%3A8000&position=15,3'
```

`15,3` es la parcela de la parrilla. En Windows es `start` en lugar de `open`.

**Contra qué servidor juega la escena.** No hay que tocar nada: `scene/src/config.ts`
pregunta a `getRealm()` si está en preview y elige `LOCAL_SERVER_URL` o
`REMOTE_SERVER_URL`. En preview, el de localhost; publicada, el de CapRover. Solo hay que
editar ese fichero cuando el servidor *remoto* cambie de dominio. La consola del explorador
imprime cuál ha elegido, y el HUD lo muestra en la esquina inferior derecha.

Para **probar el servidor desplegado desde la preview** (la única forma de sentir la
latencia real sin publicar), pon `PREVIEW_AGAINST_REMOTE = true` en ese mismo fichero.

Controles:

| Tecla | Acción |
|---|---|
| **WASD** | conducir (W/S también son morro abajo/arriba en el aire) |
| **W W** | doble toque y mantener: turbo de velocidad, gasta carga |
| **Espacio** | propulsores de gas frío: eleva el coche en vertical, gasta carga rápido |
| **Shift** | freno de mano, para derrapar en curva |
| **E** | tonel asistido en el aire |
| **F** | reaparecer en el último control |

Sonido: el motor eléctrico sube de tono con la velocidad, las ruedas chirrían al frenar en
marcha, el turbo y los propulsores tienen su propio bucle (más agudo boca abajo, que ahí
tiran los chorros de actitud) y una pirueta se lleva una ovación. Los clips no son muestras
grabadas: los sintetiza `python3 tools/make-sounds.py` en `scene/sounds/`, 87 KB en total.

Herramientas de desarrollo, sin explorador de por medio:

```bash
npm run test:features    # 13 escenarios dirigidos: salto, propulsores, techo invertido
npm run harness          # una vuelta completa con piloto automático y telemetría
npm run bot -- 4 60      # 4 clientes headless contra el servidor, con métricas de red
START=1 npm run bot -- 2 100   # y además corren carreras de una vuelta (salen en /stats)
```

**Lag simulado.** Para sentir una conexión mala sin salir de esta máquina, el servidor
local admite `LAG_MS` (ida y vuelta que se añade a cada conexión, mitad en cada sentido) y
`JITTER_MS` (hasta cuánto más, al azar, por mensaje). La entrega mantiene el orden, como un
socket TCP real, así que un mensaje tardío retiene a los que vienen detrás, igual que un
parón. Vale tanto para la preview como para los bots, y `/health` lo informa:

```bash
LAG_MS=150 JITTER_MS=60 npm run server
```

## El modelo de tiempo

Esta es la parte que condiciona todo lo demás.

**Servidor.** Avanza la física con `dt` constante (1/60 s) y nunca con el tiempo real del
frame. El bucle corrige deriva: compara los ticks que *deberían* haber pasado contra un
reloj monótono y ejecuta esa diferencia, con un tope de 8 para que un parón no se convierta
en un pico de cien ticks. Cada 2 ticks serializa el mundo y lo difunde.

**Coche propio.** La escena simula su coche a 60 Hz con un acumulador y un tope de 4 pasos
por frame, sobre un mundo con el circuito y nada más (los coches no chocan entre sí). Su
tick arranca en el del `welcome` más media ida y vuelta medida, y se ajusta al reloj del
servidor estirando o encogiendo el paso un 1 % como mucho, nunca a saltos. Cada paso va en
`in` con su tick (con redundancia) y cada dos, el estado en `st`. El servidor no espera esas
entradas para nada: lleva la carrera, comprueba lo informado por envolventes (velocidad,
continuidad, posición, controles, carga, reloj y salida) y, cuando recoloca el coche
(parrilla, reaparición, infracción), manda un `fix` que la escena aplica sin discutir. El
código está en `scene/src/own-car.ts`, sin SDK; el contrato, en `docs/contracts/protocol.md`.

**Render.** El cliente dibuja los demás coches en el instante `relojDelServidor - 100 ms`,
deliberadamente en el pasado: a esa altura ya tiene dos instantáneas que lo rodean, así que
**interpola entre dos estados conocidos** en vez de adivinar. Si una instantánea se pierde,
extrapola con la última velocidad conocida, pero solo 250 ms; pasado eso el mundo se queda
quieto en lugar de irse a un sitio inventado. Los relojes se alinean con ping/pong: el
servidor devuelve la marca de tiempo del propio cliente, así que el RTT no depende de confiar
en el reloj ajeno. El coche propio se dibuja desde la simulación local, interpolado entre los
dos últimos pasos fijos.

## La miniatura

`display.navmapThumbnail` apunta a `images/key-art.png`, el cartel del juego, a 1920 x 1080
como pide Decentraland. Places recorta el cuadrado central de 1080, y ahí caben enteros el
título y el coche; lo que se pierde por los lados es el logo de la esquina y parte del
fondo.

`scene/tools/make-thumbnail.py` sigue en el repo y genera una alternativa isométrica a
partir del trazado real (`images/elon-race.png`), útil si alguna vez interesa que
la miniatura muestre el circuito que se conduce en lugar de un cartel.

## El coche

El modelo es **"Tesla Roadster"** de [Y M C](https://sketchfab.com/YMCCars), publicado en
[Sketchfab](https://sketchfab.com/3d-models/tesla-roadster-e918af22247d45859696187ce3756baf)
bajo [CC-BY-4.0](http://creativecommons.org/licenses/by/4.0/). La licencia exige el crédito
y permite el uso comercial.

Tal como viene no se puede conducir, así que `scene/tools/import-car.py` lo prepara:

- **Quita el decorado**: es una escena de Sketchfab y trae un plano de suelo de 12.8 m.
- **Separa las ruedas**: vienen modeladas por ejes, con los dos lados en las mismas mallas.
  Se cortan por el signo del centro de cada triángulo y cada mitad se recentra en su buje,
  que es lo que permite que giren y se orienten con su propio transform. El eje de giro en
  X sale del neumático y no de la caja englobante del conjunto, porque el disco de freno
  tira del centro hacia dentro y la dirección pivotaría torcida.
- **Escala y asienta**: el modelo mide 4.52 m y su suelo está en y = -0.64; el coche
  simulado mide 4.4 m con el centro del chasis a 0.65 m del punto de contacto.
- **Conserva `doubleSided`**: todos los materiales del original lo llevan, los paneles son
  superficies abiertas, y perder esa bandera es lo que abría agujeros en la carrocería.
- **Enciende las luces**: `Tail_Light` y `Front_Light_Glass` pasan a emisivos.

Ocho libreas (el material `Body` recoloreado) porque un glTF lleva sus materiales dentro y
la escena no puede sobreescribirlos.

## El circuito

512 × 512 m (32 × 32 parcelas), sentido antihorario, **14 curvas**, **12 controles obligatorios**
y 3 vueltas. Vuelta de **1.530 m**, trazado al estilo del Circuit Ricardo Tormo de Cheste:
una recta larga de meta, dos curvas rápidas de entrada y un sector final de curvas enlazadas
que se dobla sobre sí mismo.

**El trazado se genera, no se escribe a mano.** `shared/track.ts` guarda un polígono cerrado
de 14 vértices con el radio de cada uno, y redondea cada vértice con un arco tangente a las
dos rectas que lo alimentan, como se dibuja un circuito de verdad. De ahí salen dos cosas
gratis: la línea de carrera (la que siguen los bots y la que mide la vuelta) y las piezas de
asfalto, que son la misma curva troceada. `fillet()` falla ruidosamente si un radio no cabe
entre sus rectas, así que mover un vértice no puede dejar un circuito roto en silencio.

| | |
|---|---|
| Asfalto | 15 m en recta, 19 m en curva, 128 piezas |
| Radios | de 22 m (T10, la horquilla) a 46 m (T1 y T3, de las de no levantar) |
| Salto | rampa de 15° en la recta de meta, dos pilares que sobrevolar y aterrizaje llano |
| Techo invertido | rampa de 19°, losa de 32 m a 10 m de altura y rampa de bajada |
| Carga | 3 placas repartidas por las rectas largas |
| Edificios | 67, sembrados con ruido determinista fuera de la trazada |

Las **características se reparten solas**: se ordenan las rectas por longitud, la más larga
se queda la parrilla y el salto, y la primera que da para la maniobra del techo se queda el
techo. Cambiar el polígono cambia dónde están, sin tocar nada más.

**Los controles son obligatorios y en orden.** El servidor solo acepta el siguiente de la
secuencia, así que saltarse uno no cuenta la vuelta; el HUD muestra `CP n/12`.

**Edificios.** No son decorado: con 1,5 km de cuerda, dos tramos de la vuelta se acercan
hasta 57 m, y sin nada en medio un coche cruza de uno a otro y se salta medio circuito.
`scatterBuildings()` los siembra con un generador pseudoaleatorio de semilla fija (hace falta
determinismo: servidor y cliente construyen la geometría cada uno por su lado) y descarta
cualquiera que invada la trazada.

El truco del Roadster está en la recta larga del este y funciona así: al entrar en la zona de
inversión en el aire, el servidor ejecuta un giro guiado de 180° sobre el eje longitudinal y
pone la escala de gravedad del coche a **−1**. Las ruedas del vehículo de cannon-es trazan
rayos siguiendo el *eje «abajo» local del chasis*, así que boca abajo encuentran el techo
sin ningún caso especial: el coche conduce pegado a la cara inferior de la losa, acelerando,
y la sigue cuando esa losa desciende. Al salir de la zona la gravedad vuelve a +1 y un giro
de recuperación lo deja de pie para aterrizar.

Traza real de la maniobra (tick a tick, `up.y` es la vertical del coche):

```
 t=0.75  z=181.8 y=1.7  up.y= 0.92  wheels=4   ← sube la rampa
 t=1.25  z=198.5 y=7.6  up.y= 0.80  wheels=0   ← en el aire, empieza el tonel
 t=1.50  z=205.6 y=8.8  up.y=-0.97  wheels=2   ← ya está boca abajo, tocando losa
 t=2.00  z=221.8 y=9.2  up.y=-1.00  wheels=4   ← 4 ruedas en el techo, 40 m/s
 t=2.50  z=241.2 y=6.2  up.y=-0.97  wheels=2   ← la losa baja y el coche la sigue
 t=3.00  z=259.9 y=2.3  up.y= 0.97  wheels=0   ← fuera de la zona, giro de recuperación
 t=3.25  z=268.8 y=0.7  up.y= 1.00  wheels=4   ← aterriza sobre las ruedas
```

### Propulsores y auto-enderezada

Dos ayudas que cambian mucho el tacto:

- **Propulsores (espacio)**: empuje recto hacia arriba en el eje del mundo, 2,2 g netos,
  suficiente para levantar el coche desde parado. Sirven para alargar un salto, corregir
  una caída o salir de un sitio malo. Gastan carga más rápido que el turbo.
- **Auto-enderezada**: en el aire y sin tocar nada, el coche rota solo hacia la posición
  normal, así que un despegue mal dado no condena a caer de techo. Se desactiva mientras
  el jugador dirige en el aire (puede querer el tonel), durante los trucos guiados y en la
  carrera invertida, donde ir boca abajo es justo lo que toca.

### Por qué no hay loop de 360°

Lo intenté y es **geométricamente imposible** como superficie continua. En un loop plano las
ramas ascendente y descendente son tangentes en la base: un coche que llega por la carretera
se sube por la que debería bajar y da vueltas para siempre. Y cualquier rampa de acceso que
llegue a la entrada cruza la rama descendente exactamente una vez, porque ambas recorren el
mismo tramo en sentidos opuestos, independientemente de cómo inclines el loop. Los loops
reales de acrobacias son helicoidales; un sacacorchos sí funciona, pero necesita orientar
cada segmento con una base de Frenet (los ángulos de Euler no bastan) más 10 m de
desplazamiento lateral para no cruzarse consigo mismo, y entonces el acceso ya no encaja con
la recta. Está documentado en `shared/track.ts` por si quieres retomarlo; el momento «boca
abajo» lo da el techo invertido, que además es el truco que pediste.

## Salas

Hay **una sala multijugador**, compartida por todos: es la carrera que se puede mirar y lo
único que está sincronizado entre jugadores. Quien elige SOLO se lleva **una sala propia**,
con su mundo de físicas aparte, así que sus bots y sus reinicios no son asunto de nadie
más, y empezar una carrera en solitario nunca espera ni interrumpe a la sala compartida.

Cambiar de modo es **mudarse de sala**, no un ajuste: la conexión sale de una y entra en la
otra, y recibe un `welcome` nuevo con otro id. Antes el modo era una propiedad de la única
sala que había, de forma que un jugador se lo cambiaba a todos.

Por eso el número de tick lo reparte el bucle en vez de contarlo cada sala, y una sala
recién creada recibe el tick del bucle antes de mandar su primer `welcome`: el reloj del
coche propio arranca en ese tick más media ida y vuelta y sigue al del servidor, así que una
sala que empezara a contar en cero dejaría al cliente un millón de ticks atrás (pasó, y lo
arregló T18).

`GET /health` informa de `rooms` además de `players`.

## Motor de físicas

cannon-es con su `RaycastVehicle`, en `shared/physics/` para que servidor y escena ejecuten
el mismo código. La costura con el motor está en `shared/physics/types.ts`: una interfaz
pequeña (chasis, ruedas, fuerzas) que `shared/physics/cannon.ts` implementa. Encima,
`shared/car-controller.ts` convierte las teclas en fuerzas y lleva la batería, y
`server/src/car-sim.ts` pone las reglas de carrera; ninguno de los dos sabe qué motor hay
debajo. El reparto y la API están en `docs/contracts/physics.md`.

**Por qué cannon-es.** Es JavaScript puro, así que la misma simulación corre también en la
escena, donde el runtime es QuickJS sin WebAssembly. Es la base del modo fantasma: cada
cliente simula su propio coche (`scene/src/own-car.ts`; un paso cuesta 1 ms en QuickJS con
el mundo entero de City) y el servidor solo simula los bots y valida lo demás
(`server/src/reported-car.ts` sobre las envolventes de `server/src/envelopes.ts`).

Trampas que costaron depuración y están documentadas en `shared/physics/cannon.ts`:

1. **La amortiguación no es una tasa.** Cannon multiplica la velocidad por
   `(1 - damping)^dt` y espera una fracción menor que uno; los números del coche son tasas
   por segundo, y con 3,2 calcula `(-2,2)^(1/60)`, que es NaN y se lleva el mundo entero. Se
   convierten con `1 - e^-tasa`.
2. **El motor empuja al revés**: una fuerza positiva mueve la rueda hacia atrás a lo largo del
   eje delantero del chasis. Se niega.
3. **No hay desplazamiento del centro de masas.** El origen del cuerpo es el centro de masas
   y la caja cuelga 0,25 m por encima; las ruedas y la posición que se informa se refieren al
   centro de la caja, o el coche iría 0,25 m más alto sobre sus ruedas.
4. **Los rayos de las ruedas lo tocan todo y fallan desde dentro.** `world.rayTest` no
   filtra y se salta las caras traseras: una rueda encontraba el techo de otro coche o el
   canto de una barrera, y un rayo que empieza dentro de una caja (donde se solapan dos
   cuerdas del sacacorchos) no encontraba nada. Los rayos solo ven la pista, y desde dentro
   cuentan como contacto en el origen.
5. **La rigidez lateral del neumático está fija a 1** en cannon-es, y el coche está afinado
   a 0,3: es lo que lo hace derrapar. El vehículo es una subclase con el `updateFriction` de
   cannon-es aplicando esa rigidez donde la aplica Bullet.
6. **Sin CCD.** En el fondo del sacacorchos los muelles llegan al tope y la caja toca la
   cuerda siguiente; con fricción, eso frenaba el coche de 40 m/s a 2. Los 20 cm de abajo de
   la caja son una placa sin fricción; el resto conserva el agarre, así que un coche de techo
   sigue frenando.
7. **Los muelles son más blandos** con los mismos números: con una cuarta parte más de rigidez
   el coche va a la misma altura en parado, a fondo y con turbo.

Coste: con 4 coches, un tick cuesta unos 0,3 ms por coche en CITY y 0,23 en SKYLINE.

## Qué está verificado y qué no

Verificado automáticamente:

- **Física**: 18/18 escenarios dirigidos (`npm run test:features`) cubriendo los dos saltos,
  los propulsores, la auto-enderezada y la carrera invertida, con velocidades de entrada de
  14 a 30 m/s. La prueba del techo exige además **aterrizar sobre las ruedas**.
- **Vuelta completa**: el piloto automático del banco de pruebas da 3 vueltas enteras
  pasando por los 8 controles, incluido el techo invertido.
- **Rendimiento**: con 4 coches, 0,2 ms por tick y coche en CITY y 0,16 en SKYLINE (cannon-es
  es JavaScript; el tope razonable es 0,5). Un tick de 8 coches ocupa ~10 % de un núcleo.
- **Bucle del servidor**: 0 ticks perdidos en sesiones de minutos.
- **Red**: 1000 instantáneas en 50 s por cliente (20 Hz exactos), separación media 50,0 ms,
  espera de entrada mediana 0 ticks, 4 clientes simultáneos.
- **Escena**: compila y pasa el typecheck con el toolchain real; el explorador de escritorio
  de Decentraland la carga, se conecta por WebSocket, entra en la sala, envía entradas y
  recibe instantáneas, sin ningún error de JS en su log.
- **Validación**: `npm run test:validation`, 56 comprobaciones: vueltas honestas sin una
  infracción en los dos circuitos, los 36 escenarios de features informados como muestras sin
  romper ninguna envolvente, cada una de las seis trampas dispara la suya y tres infracciones
  traen el `fix`, un control adelantado no cuenta, y el `welcome.tick` de una sala nueva. En
  red con 200 ms de lag y 40 de jitter, cuatro clientes v4 honestos acaban su carrera con 0
  infracciones y `CHEAT=speed|teleport|clock|charge|cp|jumpstart npm run bot` produce `fix`.

No verificado, hace falta alguien delante del explorador:

- Que **pulsar WASD** produzca bits de entrada mientras `InputModifier` tiene desactivado el
  movimiento del avatar. Es el uso documentado de ese componente y es exactamente para esto.
  Si alguna tecla no respondiera, la alternativa es desactivar solo
  `disableWalk/disableJog/disableRun` en `scene/src/camera.ts` en vez de `disableAll`.
- El aspecto visual y el tacto de la cámara.

(El explorador web de Bevy, en `decentraland.zone/bevy-web`, carga pero no puede alcanzar un
realm de previsualización local: Chrome bloquea las peticiones de una página pública HTTPS
hacia la red privada, y el build WASM necesita aislamiento COOP/COEP, que exige cabeceras
que el servidor de previsualización no envía. Para pulsar teclas hay que usar el cliente de
escritorio, que sí carga la escena sin problemas.)

El piloto automático en red (`npm run bot`) es un cliente v4 de verdad: simula su coche con
el controlador compartido, manda `in` y `st`, aplica los `fix` y, con `CHEAT=<tipo>`, rompe
una envolvente a propósito. En el servidor, `LOG_INFRACTIONS=1` imprime cada muestra
rechazada con su motivo y sus cifras, y `LOG_INPUT=1` lo aceptado y lo rechazado por jugador.

## Decisiones que conviene conocer

- **Sin conversión de sistema de coordenadas.** Decentraland es zurdo y cannon-es diestro, pero
  sus matrices de rotación son numéricamente idénticas para el mismo cuaternión y el mismo
  orden de Euler, y el mundo se define una sola vez en un espacio numérico común. Posiciones
  y cuaterniones viajan sin convertir. `shared/math.ts` incluye un port exacto de
  `Quaternion.fromEulerDegrees` de Decentraland para que el collider que simula el servidor y
  la caja que dibuja el cliente coincidan siempre.
- **JSON, no binario.** El runtime de escenas solo expone `WebSocket.send(string)`. El estado
  de los coches viaja como array de números de formato fijo con los flotantes redondeados;
  el resto son objetos legibles.
- **Curvas planas y sin quitamiedos.** Un arco ancho peraltado no se puede aproximar con
  cajas: cada caja se peralta sobre su propio eje y dos segmentos vecinos discrepan más de
  10 cm en altura a 9 m del centro, con esquinas que enganchan el chasis. Las barreras de
  arco tienen el mismo problema en cada junta. Salirse se resuelve con curvas más anchas,
  reaparición, y edificios y muros rectos que sí son cajas sin juntas problemáticas.
- **El avatar no se mueve con el coche.** Teletransportarlo a 30 Hz se ve como un tartamudeo;
  la cámara virtual enganchada al coche es lo que vende la conducción.

## Panel de administración

`GET /stats` en el servidor devuelve una página con los visitantes únicos y el registro de
carreras con sus participantes. La página es pública y nunca escribe una dirección de wallet
completa, en ningún sitio del HTML: siempre `0x1234...abcd` (el libro guarda la completa).
Lo mismo con un nombre de piloto que sea una dirección. Es HTML servido desde el propio servidor,
sin framework y sin JavaScript más allá de un `meta refresh` de 30 s: es una página que se
lee, no una que se usa.

**No lleva autenticación a propósito.** La contraseña va delante, en CapRover (Basic Auth
sobre la ruta), que es donde vive ese tipo de cosa y no dentro del servidor de juego.

**Qué cuenta como visitante.** Una wallet. El cliente lee la identidad del explorador con
`getUserData()` y la manda en el `join`; quien entra como invitado no tiene dirección y se
cuenta aparte, en un contador de "guest joins", en lugar de inventarle una identidad. El
servidor valida el formato de la dirección antes de guardarla: es algo que afirma el
cliente, no una prueba de nada.

**Por defecto no sobrevive a un reinicio**, igual que las salas: todo vive en memoria. Para
que persista, en CapRover:

1. **App Configs → Persistent Directories**: añade un volumen montado en `/data`.
2. **Environmental Variables**: `STATS_FILE=/data/stats.json`.

Con eso el fichero se escribe tras cada carrera y se lee al arrancar. Sin volumen, un
`STATS_FILE` dentro del contenedor se pierde en el siguiente despliegue.

El registro guarda las últimas 300 carreras; las más viejas se caen por el final.

**Latencia.** Cada participante humano lleva su ping de la carrera: la mediana (lo típico) y
el percentil 95 (los malos momentos) de los RTT que su cliente midió con los ping/pong de
sincronización de reloj, uno cada 2 s desde la cuenta atrás. Lo mide el cliente, que ya lo
necesita para arrancar y mantener su reloj de ticks, y lo manda en cada `ping`; el servidor no lo verifica
porque falsearlo no da nada.

**Récords.** Encima del registro, una tabla por circuito e intervalo
(`/stats?track=skyline&range=week`; `range` es `today`, `week`, `month`, `year` o `all`): mejor
vuelta y mejor carrera por número de vueltas, top 10, un piloto por línea, sin bots. No salen
del registro de 300 carreras sino de un libro aparte en el mismo `STATS_FILE`: los diez mejores
de cada día UTC durante un año y los diez mejores de siempre, así que cualquier intervalo se
calcula exacto al servir la página. `npm run test:stats` lo comprueba con carreras sintéticas.
El circuito se elige con un desplegable (funciona sin JavaScript) que se rellena del propio
libro: solo circuitos con marcas en el intervalo, ordenados por carreras completadas, con su
id tal cual si el código no lo conoce. La página pinta solo los tableros del elegido, porque
habrá cientos de circuitos (con 300 sintéticos pesa 102 KB).

**Explorador y actividad.** Desde el protocolo v4.1 cada `join` lleva, a título informativo,
qué explorador usa el cliente (`platform`: desktop, web, mobile, vr) y en qué sistema corre
(`os`, leído de la cadena de agente). El servidor lo valida contra la lista del contrato y el
libro guarda, por wallet, el último explorador y un recuento de entradas por plataforma; los
invitados, que cuentan como un solo visitante, llevan el recuento mezclado. La página lo
muestra en la columna "Explorer" de la tabla de visitantes ("Desktop", "Web", "Mobile ·
iPhone", "Mobile · Android", "VR" o "Unknown") y en tarjetas con las wallets que han entrado
desde cada plataforma. Encima de los records, un gráfico de barras (SVG en línea, sin
librerías) muestra visitantes únicos y carreras completadas: por día en `today`, `week` y
`month`, por mes en `year` y `all`. No sale del registro de 300 carreras sino de un rollo por
día UTC guardado en el mismo `STATS_FILE`, así que "all time" es de verdad todo el tiempo. Un
`STATS_FILE` anterior se carga tal cual: los visitantes antiguos salen como "Unknown" hasta que
vuelven a entrar.

## Panel de administracion

`GET /stats` en el servidor devuelve una pagina con los visitantes unicos y el registro de
carreras con sus participantes y sus direcciones. Es HTML servido desde el propio servidor,
sin framework y sin JavaScript mas alla de un `meta refresh` de 30 s: es una pagina que se
lee, no una que se usa.

**No lleva autenticacion a proposito.** La contrasena va delante, en CapRover (Basic Auth
sobre la ruta), que es donde vive ese tipo de cosa y no dentro del servidor de juego.

**Que cuenta como visitante.** Una wallet. El cliente lee la identidad del explorador con
`getUserData` y la manda en el `join`; quien entra como invitado no tiene direccion y se
cuenta aparte, en un contador de "guest joins", en lugar de inventarle una identidad. El
servidor valida el formato de la direccion antes de guardarla: es algo que afirma el
cliente, no una prueba de nada.

**Por defecto no sobrevive a un reinicio**, igual que las salas: todo vive en memoria. Para
que persista, en CapRover:

1. **App Configs / Persistent Directories**: anade un volumen montado en `/data`.
2. **Environmental Variables**: `STATS_FILE=/data/stats.json`.

Con eso el fichero se escribe tras cada carrera y se lee al arrancar. Sin volumen, un
`STATS_FILE` dentro del contenedor se pierde en el siguiente despliegue.

El registro guarda las ultimas 300 carreras; las mas viejas se caen por el final.

## Despliegue

Son dos despliegues independientes: el servidor a un VPS y la escena a un World. La escena
desplegada necesita una URL `wss://` porque los navegadores rechazan `ws://` desde una página
HTTPS y el explorador no es excepción. El permiso `USE_WEBSOCKET` ya está en `scene.json`.

### 1. El servidor, en CapRover

`Dockerfile` y `captain-definition` están en la raíz del repo, no en `server/`, porque el
servidor importa `shared/` y el contexto de build tiene que incluir ambos. La imagen compila
en dos etapas: la primera comprueba tipos y empaqueta todo en un único ESM con esbuild, la
segunda instala solo `ws` y cannon-es. Al contenedor no llega ni el compilador ni el código
fuente; pesa unos 140 MB.

1. Crea la app en CapRover (por ejemplo `roadster-server`). No necesita volumen persistente:
   el estado de la carrera vive en memoria y se reconstruye en cada arranque.
2. En **App Configs → HTTP Settings**:
   - **Container HTTP Port: `8787`** (es el `EXPOSE`/`PORT` de la imagen).
   - **Enable HTTPS** y **Force HTTPS**, que es lo que convierte la URL en `wss://`.
   - **Websocket Support: ON**. Sin esto NGINX no reenvía las cabeceras `Upgrade` y la
     conexión muere con un 400 antes de llegar al servidor.
   - **Instance Count: 1**, y no lo subas. La simulación es autoritativa y está en memoria:
     dos instancias son dos carreras distintas detrás de la misma URL, y el balanceador
     repartiría a los jugadores entre ellas.
3. Despliega desde la raíz del repo, en un terminal interactivo (la CLI se cae sin TTY). La
   imagen la construye el servidor de CapRover, así que aquí no hace falta Docker:

   ```bash
   caprover login                 # una vez: URL de la máquina y contraseña
   npm run deploy:server:dev      # empaqueta y sube a elon-roadster-race-dev
   npm run deploy:server:prod     # lo mismo a elon-roadster-race, la que juega el público
   ```

   `caprover deploy -b <rama>` es la otra vía, pero necesita que esto sea un repositorio git
   con remoto; mientras no lo sea, el tarball es el camino.
4. Comprueba que vive: `curl https://elon-roadster-race-dev.zeroxwork.com/health` devuelve
   `{"ok":true,"engine":"cannon-es","players":0,"tick":…}`. El `HEALTHCHECK` de la imagen pega
   a ese mismo endpoint cada 30 s y Swarm reinicia el contenedor si deja de responder.
5. La escena ya sabe a qué servidor hablar: `scene/src/config.ts` asocia cada World a su
   servidor (`lowpol.dcl.eth` al de dev, `xrace.dcl.eth` al de producción). Si un servidor
   cambia de dominio, se cambia ahí y se vuelve a publicar la escena.

Lo que conviene saber antes de abrirlo al público: no hay autenticación, cualquiera con la
URL entra, y la sala admite `RACE.maxPlayers` (8) a la vez. El tráfico nunca está ocioso
—20 instantáneas por segundo por jugador— así que los timeouts de NGINX no cortan nada.
`caprover logs -a elon-roadster-race-dev` enseña las uniones, salidas y ticks perdidos.

### 2. La escena, en un World

Ocupa 1024 parcelas (32 x 32, 512 x 512 m), así que el destino es un **World**: en Genesis
City no hay un bloque libre de ese tamaño, y un World no limita el número de parcelas. Hay
dos: `lowpol.dcl.eth` es el banco de pruebas y `xrace.dcl.eth` el que juega el público.
`scene.json` lleva `worldConfiguration: { "name": "lowpol.dcl.eth" }` y el bloque
`0,0 → 31,31`, que contiene el `0,0` por el que entra el mundo; el script de despliegue
cambia el nombre solo durante la subida a producción y lo deja como estaba.

```bash
npm run deploy:scene:dev       # lowpol.dcl.eth
npm run deploy:scene:prod      # xrace.dcl.eth
```

**Hay 5 minutos para firmar.** El reloj arranca cuando el CLI crea la entidad, antes de
abrir la pestaña de firma, y el servidor rechaza la subida entera con
`Deployment was created N secs ago. Max allowed: 300 secs`. Como el empaquetado se come parte
de esa ventana, el script construye antes (con `--production`: el bundle de desarrollo lleva
7 MB de mapas de fuentes y la subida falla con `fetch failed`) y despliega con `--skip-build`.

**`--multi-scene` evita el borrado, pero hoy no sirve para tener dos escenas a la vez.** Sin
el flag, el CLI borra las demás escenas del World aunque las coordenadas no se solapen. Con
el flag no borra nada: `GET /world/<nombre>/scenes` sigue listando todas como `DEPLOYED`.
Pero el explorador no lee esa lista, lee `/about`, y en `worlds-content-server`
`getMetadataForWorld()` pide las escenas con `{ limit: 1, orderBy: CreatedAt, desc }` y
`extractWorldRuntimeMetadata()` devuelve `entityIds: [entity.id]`: **un World sirve solo la
última escena desplegada**. Las demás quedan guardadas y se pueden recuperar redesplegándolas,
pero no conviven.

**El spawn del World es un ajuste del servidor, no del `scene.json`.** Un World te deja en su
`spawnCoordinates`, que por defecto es `0,0`; si el bloque de parcelas no contiene esa
parcela, apareces en el vacío y no se carga ninguna escena. Por eso el bloque empieza en
`0,0` en vez de donde cuadre: una vez dentro de la escena, ya mandan los `spawnPoints` del
`scene.json` y apareces en la parrilla. La alternativa es cambiar el spawn del World con un
`PUT /world/<nombre>/settings` firmado desde sus ajustes.
