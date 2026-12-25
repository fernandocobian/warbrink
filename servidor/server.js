// Servidor de salas de Frentes. No simula nada: el anfitrión corre la partida y esto sólo reenvía.
// Texto (JSON) = control. Binario = datos del juego:
//   anfitrión -> servidor: [u32 destino, 0 = todos][datos]     servidor -> invitado: [datos]
//   invitado  -> servidor: [datos]                             servidor -> anfitrión: [u32 origen][datos]
const http = require('http');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;
const MAX_ROOMS = +process.env.MAX_ROOMS || 200;
const MAX_GUESTS = 11;
const MAX_FROM_HOST = 8 * 1024 * 1024;
const MAX_FROM_GUEST = 16 * 1024;          // un invitado sólo manda órdenes cortas
const MAX_QUEUE = 24 * 1024 * 1024;        // invitado demasiado lento: se lo desconecta
const ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const rooms = new Map();

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
  res.end(`Frentes room server. Open rooms: ${rooms.size}\n`);
});
const wss = new WebSocketServer({ server, maxPayload: MAX_FROM_HOST + 4 });

const say = (ws, m) => { if (ws.readyState === 1) ws.send(JSON.stringify(m)); };
const refuse = (ws, why) => { say(ws, { t: 'error', why }); ws.close(); };
const newCode = () => {
  for (;;) {
    const c = Array.from(crypto.randomBytes(6), b => ALPHABET[b & 31]).join('');
    if (!rooms.has(c)) return c;
  }
};
// Sólo se guardan campos conocidos y cortos: esto lo ven otros jugadores.
const clean = (i = {}) => ({
  name: String(i.name || 'Room').slice(0, 24), map: String(i.map || '').slice(0, 24), mode: String(i.mode || '').slice(0, 24),
  players: Math.min(99, Math.max(0, i.players | 0)), max: Math.min(99, Math.max(0, i.max | 0)), public: i.public === true, playing: i.playing === true,
});

wss.on('connection', ws => {
  ws.alive = true;
  ws.budget = 200;
  ws.on('pong', () => { ws.alive = true; });
  ws.on('error', () => {});
  const greet = setTimeout(() => { if (!ws.room) ws.terminate(); }, 10000);

  ws.on('message', (data, binary) => {
    const room = ws.room;
    if (binary) {
      if (!room) return ws.terminate();
      if (ws === room.host) {
        if (data.length < 5) return;
        const to = data.readUInt32LE(0), body = data.subarray(4);
        for (const [id, g] of room.guests) {
          if (to !== 0 && to !== id) continue;
          if (g.bufferedAmount > MAX_QUEUE) { g.terminate(); continue; }
          if (g.readyState === 1) g.send(body, { binary: true });
        }
      } else {
        if (data.length > MAX_FROM_GUEST || --ws.budget < 0) return ws.terminate();
        const head = Buffer.alloc(4);
        head.writeUInt32LE(ws.id);
        if (room.host.readyState === 1) room.host.send(Buffer.concat([head, data]), { binary: true });
      }
      return;
    }
    if (data.length > 4096) return ws.terminate();
    let m;
    try { m = JSON.parse(data.toString()); } catch { return ws.terminate(); }
    if (!m || typeof m !== 'object') return ws.terminate();
    if (!room) {
      if (m.t === 'list') {
        const list = [...rooms.values()].filter(r => r.info.public && !r.info.playing && r.v === m.v).slice(0, 50).map(r => ({ code: r.code, info: r.info }));
        say(ws, { t: 'rooms', rooms: list });
        return setTimeout(() => ws.close(), 2000);
      }
      if (m.t === 'create') {
        if (rooms.size >= MAX_ROOMS) return refuse(ws, 'The server is full');
        const r = { code: newCode(), v: m.v, host: ws, guests: new Map(), next: 2, info: clean(m.info) };
        rooms.set(r.code, r);
        ws.room = r;
        return say(ws, { t: 'created', code: r.code });
      }
      if (m.t === 'join') {
        const r = rooms.get(String(m.code || '').toUpperCase());
        if (!r) return refuse(ws, 'No room with that code');
        if (r.v !== m.v) return refuse(ws, 'You have different versions of the game');
        // Con la partida empezada también se deja pasar: el anfitrión sólo acepta a quien vuelve.
        if (r.guests.size >= MAX_GUESTS) return refuse(ws, 'The room is full');
        ws.room = r;
        ws.id = r.next++;
        r.guests.set(ws.id, ws);
        say(ws, { t: 'joined' });
        return say(r.host, { t: 'in', id: ws.id });
      }
      return ws.terminate();
    }
    if (ws !== room.host) return;
    if (m.t === 'info') room.info = clean(m.info);
    if (m.t === 'kick') room.guests.get(m.id)?.close();
  });

  ws.on('close', () => {
    clearTimeout(greet);
    const room = ws.room;
    if (!room) return;
    if (ws === room.host) {
      rooms.delete(room.code);
      for (const g of room.guests.values()) { say(g, { t: 'closed' }); g.close(); }
    } else if (room.guests.delete(ws.id)) say(room.host, { t: 'out', id: ws.id });
  });
});

setInterval(() => {
  for (const ws of wss.clients) ws.budget = 200;
}, 5000);
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.alive) { ws.terminate(); continue; }
    ws.alive = false;
    ws.ping();
  }
}, 25000);

server.listen(PORT, () => console.log(`Salas de Frentes en el puerto ${PORT}`));
