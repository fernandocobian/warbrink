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
