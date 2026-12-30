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
const HOLD = +process.env.HOLD_MS || 120000;   // cuánto se guarda una partida si se corta el anfitrión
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

// --- Quién juega ---
// El juego avisa por POST /hello, como mucho una vez al día y sólo si el jugador aceptó. No trae nombre.
// Si existe PLAYERS_WEBHOOK, estos avisos y las partidas que empiezan van a ese canal de Discord.
const REPO = 'fernandocobian/warbrink';
const greeted = new Map();               // dirección -> avisos en esta hora
setInterval(() => greeted.clear(), 3600000);
const outbox = [];
const tell = text => { if (process.env.PLAYERS_WEBHOOK && outbox.length < 200) outbox.push(text); };
// Discord limita la cantidad de mensajes: salen de a uno, y si se juntan muchos van en el mismo.
setInterval(() => {
  if (!outbox.length) return;
  const content = outbox.splice(0, 15).join('\n').slice(0, 1900);
  fetch(process.env.PLAYERS_WEBHOOK, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content, allowed_mentions: { parse: [] } }) })
    .then(r => { if (!r.ok) console.log(`The players webhook answered ${r.status}`); }, () => console.log('The players webhook could not be reached'));
}, 2500);

let downloads = { at: 0, n: 0 };
async function countDownloads() {
  if (Date.now() - downloads.at < 600000) return downloads.n;
  downloads.at = Date.now();
  try {
    const r = await fetch(`https://api.github.com/repos/${REPO}/releases?per_page=100`, { headers: { 'user-agent': 'WarBrink' }, signal: AbortSignal.timeout(5000) });
    if (r.ok) downloads.n = (await r.json()).reduce((a, q) => a + q.assets.reduce((b, f) => b + f.download_count, 0), 0);
  } catch {}
  return downloads.n;
}

function hello(req, res) {
  const end = code => { res.writeHead(code, { connection: 'close' }); res.end(); };
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',')[0].trim();
  if ((greeted.get(ip) || 0) >= 10) { req.resume(); return end(429); }
  let body = '';
  req.on('error', () => {});
  req.on('data', d => { body += d; if (body.length > 500) req.destroy(); });
  req.on('end', async () => {
    let m;
    try { m = JSON.parse(body); } catch { return end(400); }
    if (!m || !/^[0-9a-f]{8}$/.test(m.id) || !Number.isInteger(m.v)) return end(400);
    greeted.set(ip, (greeted.get(ip) || 0) + 1);
    end(200);
    console.log(`[PLAYER ${m.id}] ${m.new === true ? 'New player' : 'Playing today'}, version ${m.v}`);
    const n = await countDownloads();
    tell(`${m.new === true ? '🆕 **New player**' : '🎮 Playing today'} \`${m.id}\`, version ${m.v}${n ? `. Total downloads: ${n}` : ''}`);
  });
}

// --- Tablas de líderes ---
// Sólo entra quien lo pide en el juego. Los números los manda cada computadora, así que no son una prueba:
// aquí sólo se frena lo imposible. Quien se anota empieza casi de cero y su tope sube con las horas desde ese día, así que
// nadie sale primero con un solo envío, ni mandando muchos. BANNED_IDS=abc,def saca a alguien.
// Render borra la memoria al dormirse: para que duren hace falta una base gratis de Upstash
// (variables UPSTASH_REDIS_REST_URL y UPSTASH_REDIS_REST_TOKEN).
const DB = process.env.UPSTASH_REDIS_REST_URL, DB_KEY = process.env.UPSTASH_REDIS_REST_TOKEN;
const TABLE = 'warbrink:table', MAX_PLAYERS = 3000;
const table = new Map();                 // id -> {name, clan, flag, x, p, r, w, s, t}
const FRESH = { x: 2500, p: 860, r: 3, w: 3, s: 250 };      // lo más que puede traer alguien nuevo
const RATE = { x: 1200, p: 30, r: 3, w: 2, s: 150 };        // y lo que ese tope sube por hora
const banned = new Set((process.env.BANNED_IDS || '').split(',').map(x => x.trim()).filter(Boolean));
const sent = new Map();
setInterval(() => sent.clear(), 3600000);
let loaded = !DB, dirty = false, saving = null;

const redis = async cmd => {
  const r = await fetch(DB, { method: 'POST', headers: { authorization: `Bearer ${DB_KEY}`, 'content-type': 'application/json' }, body: JSON.stringify(cmd), signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error(`the database answered ${r.status}`);
  return (await r.json()).result;
};
// Mientras no se haya podido leer lo guardado no se escribe nada: si no, se perdería todo.
async function loadTable() {
  if (loaded) return true;
  try {
    const old = await redis(['GET', TABLE]);
    if (old) for (const [id, e] of JSON.parse(old)) if (!table.has(id)) table.set(id, e);
    loaded = true;
    console.log(`Leaderboards ready: ${table.size} players`);
  } catch (e) { console.log(`The leaderboards could not be read: ${e.message}`); }
  return loaded;
}
async function saveTable() {
  if (!DB || !loaded || !dirty) return;
  dirty = false;
  try { await redis(['SET', TABLE, JSON.stringify([...table])]); }
  catch (e) { dirty = true; console.log(`The leaderboards could not be saved: ${e.message}`); }
}
if (DB) {
  loadTable();
  setInterval(async () => { if (await loadTable()) saving = saveTable(); }, 20000);
  // Render avisa antes de apagar el servidor.
  process.on('SIGTERM', async () => { try { await saving; await saveTable(); } finally { process.exit(0); } });
}

// --- Cuentas con código de recuperación ---
// El juego manda un resumen del código (nunca el código) y su progreso. Aquí se guarda bajo otro resumen, así que
// quien lea la base no puede entrar a una cuenta. Sin base de datos no hay cuentas: decir "guardado" sería mentira.
const MAX_SAVE = 8 * 1024;
const SAVES_IP = 60, NEW_IP = 5, NEW_HOUR = 200;      // por hora
const asked = new Map(), born = new Map();
let newborn = 0, newnames = 0;
setInterval(() => { asked.clear(); born.clear(); newborn = 0; newnames = 0; }, 3600000);
const misses = new Map();                // usuario -> contraseñas malas en esta hora
setInterval(() => misses.clear(), 3600000);
const turns = new Map();                 // cuenta -> pedido en curso, para que dos computadoras no se pisen

// --- Usuario y contraseña ---
// Son otra forma de llegar al código. La contraseña no sale del juego: de ella salen dos claves, una que sirve de prueba
// (`a`) y otra con la que el juego cifra el código (`w`). Aquí sólo se guarda un resumen de la primera y el código ya cifrado.
const sha = t => crypto.createHash('sha256').update(t).digest('hex');
const HEX = n => new RegExp(`^[0-9a-f]{${n}}$`);
const inTurn = (id, work) => {
  const mine = (turns.get(id) || Promise.resolve()).then(work);
  const done = mine.catch(() => {}).then(() => { if (turns.get(id) === done) turns.delete(id); });
  turns.set(id, done);
  return mine;
};
async function door(m, ip, join, end) {
  if (typeof m.u !== 'string' || !/^[a-z0-9_]{3,16}$/.test(m.u) || !HEX(64).test(m.a)) return end(400);
  const key = 'warbrink:user:' + m.u, h = sha('door' + m.u + m.a);
  if (!join) {
    if ((misses.get(m.u) || 0) >= 20) return end(429);
    misses.set(m.u, (misses.get(m.u) || 0) + 1);      // se cuenta antes de mirar, por si llegan muchas a la vez
    const raw = await redis(['GET', key]), old = raw ? JSON.parse(raw) : null;
    if (!old || !crypto.timingSafeEqual(Buffer.from(old.h), Buffer.from(h))) return end(401);
    misses.delete(m.u);
    return end(200, { w: old.w });
  }
  if (!HEX(64).test(m.k) || !HEX(32).test(m.w)) return end(400);
  const id = sha('save' + m.k).slice(0, 40), mine = 'warbrink:userof:' + id;
  // De a uno, para que dos personas no se queden con el mismo nombre.
  return inTurn('users', async () => {
    const raw = await redis(['GET', key]), old = raw ? JSON.parse(raw) : null;
    if (old && old.id !== id) return end(409);
    if (!old) {
      if ((born.get('u' + ip) || 0) >= NEW_IP || newnames >= NEW_HOUR) return end(429);
      born.set('u' + ip, (born.get('u' + ip) || 0) + 1);
      newnames++;
    }
    const was = await redis(['GET', mine]);
    await redis(['SET', key, JSON.stringify({ id, h, w: m.w })]);
    await redis(['SET', mine, m.u]);
    if (was && was !== m.u) await redis(['DEL', 'warbrink:user:' + was]);
    end(200, { ok: true });
  });
}

function account(req, res) {
  const end = (code, m) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', connection: 'close' }); res.end(m ? JSON.stringify(m) : ''); };
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',')[0].trim();
  if (!DB || !DB_KEY) { req.resume(); return end(503); }
  if ((asked.get(ip) || 0) >= SAVES_IP) { req.resume(); return end(429); }
  asked.set(ip, (asked.get(ip) || 0) + 1);
  const parts = [];
  let size = 0;
  req.on('error', () => {});
  req.on('data', d => { size += d.length; if (size > MAX_SAVE) { end(413); req.destroy(); } else parts.push(d); });
  req.on('end', async () => {
    if (size > MAX_SAVE) return;
    let m;
    try { m = JSON.parse(Buffer.concat(parts).toString()); } catch { return end(400); }
    if (m && (req.url === '/join' || req.url === '/enter')) {
      try { await door(m, ip, req.url === '/join', end); }
      catch (e) { console.log(`A username could not be read or saved: ${e.message}`); if (!res.headersSent) end(502); }
      return;
    }
    if (!m || !/^[0-9a-f]{64}$/.test(m.k)) return end(400);
    const id = crypto.createHash('sha256').update('save' + m.k).digest('hex').slice(0, 40), key = 'warbrink:save:' + id;
    const before = turns.get(id) || Promise.resolve();
    const mine = before.then(async () => {
      const raw = await redis(['GET', key]), old = raw ? JSON.parse(raw) : null;
      if (req.url === '/load') return old ? end(200, old) : end(404);
      if (m.erase === true) {
        const user = await redis(['GET', 'warbrink:userof:' + id]);
        if (user) { await redis(['DEL', 'warbrink:user:' + user]); await redis(['DEL', 'warbrink:userof:' + id]); }
        await redis(['DEL', key]); return end(200, { erased: true }); }
      if (!m.data || typeof m.data !== 'object' || Array.isArray(m.data) || !Number.isInteger(m.rev) || m.rev < 0 || !/^[0-9a-f]{16}$/.test(m.n)) return end(400);
      if (old && old.rev !== m.rev) return end(409, old);
      if (!old && m.rev > 0) return end(404);          // se borró desde otra computadora: no se recrea sola
      if (!old) {
        if ((born.get(ip) || 0) >= NEW_IP || newborn >= NEW_HOUR) return end(429);
        born.set(ip, (born.get(ip) || 0) + 1);
        newborn++;
      }
      const rev = m.rev + 1;
      await redis(['SET', key, JSON.stringify({ rev, n: m.n, t: Date.now(), data: m.data })]);
      if (!old) console.log('[ACCOUNT] New account');
      end(200, { rev });
    }).catch(e => { console.log(`An account could not be read or saved: ${e.message}`); end(502); });
    turns.set(id, mine);
    mine.then(() => { if (turns.get(id) === mine) turns.delete(id); });
  });
}

const idOf = k => crypto.createHash('sha256').update(k).digest('hex').slice(0, 10);
const num = (v, top) => Number.isFinite(v) ? Math.floor(Math.min(top, Math.max(0, v))) : 0;
const RANKS = { points: e => e.r > 0 ? e.p : -1, level: e => e.x, wins: e => e.w || -1, sunk: e => e.s || -1 };

function score(req, res) {
  const end = code => { res.writeHead(code, { connection: 'close' }); res.end(); };
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',')[0].trim();
  if ((sent.get(ip) || 0) >= 40) { req.resume(); return end(429); }
  let body = '';
  req.on('error', () => {});
  req.on('data', d => { body += d; if (body.length > 1000) req.destroy(); });
  req.on('end', async () => {
    let m;
    try { m = JSON.parse(body); } catch { return end(400); }
    if (!m || !/^[0-9a-f]{64}$/.test(m.k)) return end(400);
    sent.set(ip, (sent.get(ip) || 0) + 1);
    if (!await loadTable()) return end(503);
    const id = idOf(m.k), old = table.get(id), now = Date.now();
    if (banned.has(id)) return end(403);
    if (m.leave === true) { dirty = table.delete(id) || dirty; return end(200); }
    if (!old && table.size >= MAX_PLAYERS) return end(507);
    // `b`: cuándo se anotó. `o`: con qué tope empezó; quien ya estaba antes de esta regla conserva lo que tenía.
    const b = old?.b || now, h = (now - b) / 3600000;
    const o = old?.o || (old ? Object.fromEntries(Object.keys(FRESH).map(q => [q, Math.max(old[q] || 0, FRESH[q])])) : FRESH);
    const cap = Object.fromEntries(Object.keys(FRESH).map(q => [q, Math.floor(o[q] + h * RATE[q])]));
    const name = line(m.name, 18) || 'Player';
    table.set(id, { name, clan: /^[A-ZÑ0-9]{2,4}$/.test(m.clan) ? m.clan : '', flag: /^[a-z]{2}(-[a-z]{2,3})?$/.test(m.flag) ? m.flag : '',
      x: num(m.x, cap.x), p: num(m.p, cap.p), r: num(m.r, cap.r), w: num(m.w, cap.w), s: num(m.s, cap.s), t: now, b, o });
    dirty = true;
    console.log(`[SCORE ${id}] ${name}`);
    end(200);
  });
}

async function top(req, res) {
  const u = new URL(req.url, 'http://x'), by = u.searchParams.get('by'), rank = RANKS[by], me = u.searchParams.get('k');
  if (!rank) { res.writeHead(400); return res.end(); }
  if (!await loadTable()) { res.writeHead(503); return res.end(); }
  const list = [...table].filter(([id, e]) => !banned.has(id) && rank(e) >= 0).sort((a, b) => rank(b[1]) - rank(a[1]) || a[1].t - b[1].t);
  // El identificador de los demás no se publica.
  const show = ([id, e], i) => ({ place: i + 1, name: e.name, clan: e.clan, flag: e.flag, x: e.x, p: e.p, w: e.w, s: e.s, ...(id === me ? { me: true } : {}) });
  const i = me ? list.findIndex(q => q[0] === me) : -1;
  res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ rows: list.slice(0, 50).map(show), me: i >= 0 ? show(list[i], i) : null, total: list.length }));
}

const server = http.createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/score') return score(req, res);
  if (req.method === 'POST' && ['/save', '/load', '/join', '/enter'].includes(req.url)) return account(req, res);
  if (req.method === 'GET' && req.url.startsWith('/top?')) return top(req, res);
  if (req.method === 'POST' && req.url === '/report') return report(req, res);
  if (req.method === 'POST' && req.url === '/hello') return hello(req, res);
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
  if (i.playing && !before.playing) { r.started = Date.now(); log(r, `Match started: ${tidy(i.map)}, ${i.players} players`); tell(`⚔️ Online match started: ${tidy(i.map)}, ${i.players} player${i.players === 1 ? '' : 's'}`); }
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
        if (room.host?.readyState === 1) room.host.send(Buffer.concat([head, data]), { binary: true });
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
        const r = { code: newCode(), v: m.v, host: ws, guests: new Map(), next: 2, info: clean(m.info), n: ++count, born: Date.now(), started: 0, keep: m.keep === true, key: crypto.randomBytes(16).toString('hex'), wait: null };
        rooms.set(r.code, r);
        ws.room = r;
        log(r, `Opened by ${tidy(r.info.name)}, ${tidy(r.info.map)}, ${r.info.public ? 'public' : 'private'}, game version ${tidy(r.v)}`);
        return say(ws, { t: 'created', code: r.code, key: r.key });
      }
      // El anfitrión vuelve después de un corte. La clave sólo la tiene su juego.
      if (m.t === 'resume') {
        const r = rooms.get(String(m.code || ''));
        if (!r || typeof m.key !== 'string' || m.key.length !== r.key.length || !crypto.timingSafeEqual(Buffer.from(m.key), Buffer.from(r.key))) return refuse(ws, 'That match is no longer open');
        clearTimeout(r.wait);
        const before = r.host;
        r.host = ws; ws.room = r;
        before?.terminate();      // la conexión vieja puede seguir colgada
        log(r, 'The host is back');
        say(ws, { t: 'resumed', ids: [...r.guests.keys()] });
        for (const g of r.guests.values()) say(g, { t: 'back' });
        return;
      }
      if (m.t === 'join') {
        const r = rooms.get(String(m.code || '').toUpperCase());
        if (!r) return refuse(ws, 'No room with that code');
        if (r.v !== m.v) return refuse(ws, 'You have different versions of the game');
        // Con la partida empezada también se deja pasar: el anfitrión sólo acepta a quien vuelve.
        if (!r.host) return ws.close();      // sin anfitrión por ahora: su juego vuelve a intentar solo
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
    if (m.t === 'end') room.keep = false;      // se va a propósito
    if (m.t === 'info') { const before = room.info; room.info = clean(m.info); note(room, before); }
    if (m.t === 'kick') room.guests.get(m.id)?.close();
  });

  ws.on('close', () => {
    clearTimeout(greet);
    const room = ws.room;
    if (!room) return;
    if (ws === room.host) {
      const shut = () => {
        rooms.delete(room.code);
        log(room, `Closed after ${Math.round((Date.now() - room.born) / 60000)} min`);
        for (const g of room.guests.values()) { say(g, { t: 'closed' }); g.close(); }
      };
      if (!room.keep || !room.info.playing || !room.guests.size) return shut();
      room.host = null;
      room.wait = setTimeout(shut, HOLD);
      log(room, 'The host lost the connection. Waiting for them');
      for (const g of room.guests.values()) say(g, { t: 'held' });
    } else if (room.guests.delete(ws.id)) {
      if (rooms.has(room.code)) log(room, `Player left, ${room.guests.size + 1} of ${MAX_GUESTS + 1}`);
      if (room.host) say(room.host, { t: 'out', id: ws.id });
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
