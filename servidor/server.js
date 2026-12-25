// Servidor de salas de WarBrink. No simula nada: el anfitrión corre la partida y esto sólo reenvía.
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

// --- Reportes de jugadores ---
// Llegan por POST /report, quedan en Logs y, si existe REPORT_WEBHOOK (un webhook de Discord), también van a ese canal.
// No están verificados: cualquiera puede escribir uno, así que sirven de aviso, no de prueba.
const MAX_REPORT = 32 * 1024;
const PER_IP = 5, PER_HOUR = 60;          // por hora: de una misma dirección y en total
const recent = new Map();
let total = 0, reports = 0;
setInterval(() => { recent.clear(); total = 0; }, 3600000);
const line = (t, n) => String(t ?? '').replace(/[\p{C}\p{Zl}\p{Zp}]/gu, ' ').trim().slice(0, n);
const REASONS = ['cheating', 'language', 'harassment', 'name', 'other'];

function report(req, res) {
  const end = (code, text) => { res.writeHead(code, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' }); res.end(text); };
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',')[0].trim();
  if ((recent.get(ip) || 0) >= PER_IP || total >= PER_HOUR) { req.resume(); return end(429, 'Too many reports'); }
  const parts = [];
  let size = 0;
  req.on('error', () => {});
  req.on('data', d => {
    size += d.length;
    if (size > MAX_REPORT) { end(413, 'Too long'); req.destroy(); } else parts.push(d);
  });
  req.on('end', () => {
    if (size > MAX_REPORT) return;
    let m;
    try { m = JSON.parse(Buffer.concat(parts).toString()); } catch { return end(400, 'Bad report'); }
    if (!m || typeof m !== 'object' || !REASONS.includes(m.reason) || !m.against?.name || !m.by?.name) return end(400, 'Bad report');
    recent.set(ip, (recent.get(ip) || 0) + 1);
    total++;
    const g = m.match || {}, n = ++reports;
    const who = p => `${line(p.name, 24)} [${line(p.id, 8)}]`;
    const out = [`${m.reason.toUpperCase()}: ${who(m.against)}, reported by ${who(m.by)}`,
      `Match: ${line(g.map, 24)}, ${line(g.mode, 24)}, host ${line(g.host, 24)}, ${g.players | 0} players, version ${m.version | 0}`];
    if (m.details) out.push(`Details: ${line(m.details, 300)}`);
    if (Array.isArray(m.chat)) for (const t of m.chat.slice(-30)) out.push(`  ${line(t, 260)}`);
    for (const t of out) console.log(`[REPORT ${n}] ${t}`);
    end(200, 'ok');
    const hook = process.env.REPORT_WEBHOOK;
    if (hook) fetch(hook, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: ('```\n' + out.join('\n').replace(/`/g, "'")).slice(0, 1900) + '\n```', allowed_mentions: { parse: [] } }) })
      .then(r => { if (!r.ok) console.log(`[REPORT ${n}] The webhook answered ${r.status}`); }, () => console.log(`[REPORT ${n}] The webhook could not be reached`));
  });
}

const server = http.createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/report') return report(req, res);
  res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
  res.end(`WarBrink room server. Open rooms: ${rooms.size}\n`);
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

// Registro que se ve en Logs de Render. Nunca escribe el código de la sala: con él se podría entrar.
const tidy = t => String(t).replace(/[^\p{L}\p{N} ._'-]/gu, '').trim() || '?';
let count = 0;
const log = (r, what) => console.log(`[Room ${r.n}] ${what}. Open rooms: ${rooms.size}`);
const note = (r, before) => {
  const i = r.info;
  if (i.playing && !before.playing) { r.started = Date.now(); log(r, `Match started: ${tidy(i.map)}, ${i.players} players`); }
  if (!i.playing && before.playing) log(r, `Match ended after ${Math.round((Date.now() - r.started) / 60000)} min`);
};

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
        const r = { code: newCode(), v: m.v, host: ws, guests: new Map(), next: 2, info: clean(m.info), n: ++count, born: Date.now(), started: 0 };
        rooms.set(r.code, r);
        ws.room = r;
        log(r, `Opened by ${tidy(r.info.name)}, ${tidy(r.info.map)}, ${r.info.public ? 'public' : 'private'}, game version ${tidy(r.v)}`);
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
        log(r, `Player joined, ${r.guests.size + 1} of ${MAX_GUESTS + 1}`);
        say(ws, { t: 'joined' });
        return say(r.host, { t: 'in', id: ws.id });
      }
      return ws.terminate();
    }
    if (ws !== room.host) return;
    if (m.t === 'info') { const before = room.info; room.info = clean(m.info); note(room, before); }
    if (m.t === 'kick') room.guests.get(m.id)?.close();
  });

  ws.on('close', () => {
    clearTimeout(greet);
    const room = ws.room;
    if (!room) return;
    if (ws === room.host) {
      rooms.delete(room.code);
      log(room, `Closed after ${Math.round((Date.now() - room.born) / 60000)} min`);
      for (const g of room.guests.values()) { say(g, { t: 'closed' }); g.close(); }
    } else if (room.guests.delete(ws.id)) {
      if (rooms.has(room.code)) log(room, `Player left, ${room.guests.size + 1} of ${MAX_GUESTS + 1}`);
      say(room.host, { t: 'out', id: ws.id });
    }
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

server.listen(PORT, () => console.log(`Salas de WarBrink en el puerto ${PORT}`));
