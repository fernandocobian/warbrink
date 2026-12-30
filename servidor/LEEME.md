# Servidor de salas

Un programa chico que da códigos de sala y pasa los datos entre jugadores. No simula la partida ni guarda nada. Sirve cuando la conexión directa no funciona.

## Crearlo gratis en Render

1. Sube el contenido de esta carpeta a un repositorio de GitHub (`server.js` y `package.json` en la raíz).
2. En render.com crea un **Web Service** y elige ese repositorio.
3. Build command: `npm install`. Start command: `npm start`. Plan: Free.
4. Copia la dirección que te da, por ejemplo `mis-salas.onrender.com`.
5. En el juego: Crear sala, **Servidor de salas**, pega la dirección y pulsa Conectar. Tus amigos ponen la misma dirección en Unirse.

En el plan gratuito el servidor se duerme tras 15 minutos sin uso y tarda cerca de un minuto en despertar: si falla la primera vez, espera y reintenta.

## En tu propia computadora o VPS

```
npm install
npm start
```

Usa el puerto 8080 (cámbialo con la variable `PORT`). En el juego escribe `ws://tu-ip:8080`. Con un dominio y certificado, `wss://`.

Prueba rápida: abre la dirección en el navegador; debe decir cuántas salas hay abiertas.

## Reportes de jugadores

El juego los manda a `/report`. Se ven de dos formas:

- **Logs de Render:** busca `REPORT`. Render los borra después de unos días.
- **Discord:** crea un webhook en un canal privado (Editar canal, Integraciones, Webhooks) y pega su dirección en Render, en **Environment**, como `REPORT_WEBHOOK`. No la publiques: quien la tenga puede escribir en ese canal.

El número entre corchetes identifica a un jugador aunque cambie de nombre. Los reportes no están verificados: cualquiera puede escribir uno, así que úsalos como aviso. Hay un tope de 5 por hora por persona y 60 en total.

## Saber cuánta gente juega

Con la variable `PLAYERS_WEBHOOK` (otro webhook de Discord, de otro canal) llegan tres avisos: jugador nuevo, jugador que volvió hoy y partida online que empieza. Los dos primeros sólo si el jugador aceptó, y sin su nombre. Sin la variable quedan en Logs con la palabra `PLAYER`.

## Si se corta el anfitrión

En plena partida la sala se guarda 2 minutos (`HOLD_MS` lo cambia, en milisegundos). El juego del anfitrión vuelve solo con una clave que le dio el servidor. Si se va a propósito, la sala se cierra enseguida.

## Tablas de líderes y cuentas

Render gratis borra la memoria cuando el servidor se duerme. Para que las tablas duren:

1. Crea una cuenta en https://console.upstash.com y una base **Redis** gratis.
2. En la base, copia los dos valores de **REST API**.
3. En Render, **Environment**: `UPSTASH_REDIS_REST_URL` y `UPSTASH_REDIS_REST_TOKEN`. Son secretos: no los publiques.

Sin eso las tablas funcionan, pero se vacían, y las **cuentas no están disponibles**: el juego lo dice y el progreso sigue sólo en la computadora del jugador.

De cada cuenta se guarda el progreso, el nombre, el clan y la bandera (menos de 8 KB). También el usuario. La contraseña y el código no se guardan de forma que se puedan leer, así que no puedes devolvérselos a quien los pierda. No borres la base: se irían todas las cuentas.

 Para sacar a un tramposo, busca su línea `SCORE` en Logs y agrega su número a la variable `BANNED_IDS` (varios, separados por coma).

Los números los manda la computadora de cada jugador. El servidor frena subidas imposibles, pero no puede comprobar que las partidas existieron.
