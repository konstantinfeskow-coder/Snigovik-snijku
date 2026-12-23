// Сніжковий бій: сервер рахує все сам, браузери лише надсилають натискання
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const W = 1600, H = 1000, R = 22, SPEED = 260, BALL_SPEED = 620, BALL_LIFE = 1.1;
const COOLDOWN = 450, MAX_HP = 3, MAX_PLAYERS = 30;
const FORTS = [[350,250,70],[1250,250,70],[800,500,95],[350,750,70],[1250,750,70]];
const COLORS = ['#e4572e','#2e86de','#27ae60','#8e44ad','#f39c12','#d6336c','#0f9d9a','#6c5ce7'];

const page = path.join(__dirname, 'public', 'index.html');
const server = http.createServer((req, res) => {
  if (req.url.split('?')[0] !== '/') { res.writeHead(404); return res.end('404'); }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  fs.createReadStream(page).pipe(res);
});

const players = new Map();
let balls = [], nextId = 1;

// Руни: тривалість ефекту в секундах (лікування діє миттєво)
const RUNES = { speed: 8, rapid: 8, triple: 8, shield: 6, heal: 0 };
const MAX_RUNES = 4, RUNE_EVERY = 4000;
let runes = [], nextRune = 0;

function freeSpot(margin) {
  let x, y;
  do {
    x = margin + Math.random() * (W - 2 * margin);
    y = margin + Math.random() * (H - 2 * margin);
  } while (FORTS.some(([fx, fy, r]) => Math.hypot(x - fx, y - fy) < r + margin + 10));
  return { x, y };
}

function updateRunes(now) {
  if (runes.length < MAX_RUNES && now >= nextRune) {
    const types = Object.keys(RUNES);
    runes.push({ ...freeSpot(60), type: types[Math.floor(Math.random() * types.length)] });
    nextRune = now + RUNE_EVERY;
  }
  for (const p of players.values()) {
    if (p.fx && now >= p.fxUntil) p.fx = '';
    if (p.downUntil) continue;
    runes = runes.filter(rune => {
      if (Math.hypot(p.x - rune.x, p.y - rune.y) > R + 18) return true;
      if (rune.type === 'heal') p.hp = MAX_HP;
      else { p.fx = rune.type; p.fxUntil = now + RUNES[rune.type] * 1000; }
      return false;
    });
  }
}

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const num = v => Number.isFinite(v) ? v : 0;

function spawn(p) {
  do {
    p.x = R + Math.random() * (W - 2 * R);
    p.y = R + Math.random() * (H - 2 * R);
  } while (FORTS.some(([x, y, r]) => Math.hypot(p.x - x, p.y - y) < r + R + 10));
  p.hp = MAX_HP;
  p.fx = ''; p.fxUntil = 0;
  p.safeUntil = Date.now() + 1500;
}

function addPlayer(name, bot = false) {
  const id = nextId++;
  const p = { id, name, bot, color: COLORS[id % COLORS.length], score: 0, dx: 0, dy: 0, last: 0, downUntil: 0 };
  spawn(p);
  players.set(id, p);
  return p;
}

function throwBall(p, tx, ty) {
  const now = Date.now();
  if (now < p.downUntil || now - p.last < (p.fx === 'rapid' ? 180 : COOLDOWN)) return;
  const a = Math.atan2(ty - p.y, tx - p.x);
  p.last = now;
  p.safeUntil = 0; // хто кидає, той уже не під захистом
  for (const off of p.fx === 'triple' ? [-0.18, 0, 0.18] : [0]) {
    balls.push({ owner: p.id, x: p.x, y: p.y, vx: Math.cos(a + off) * BALL_SPEED, vy: Math.sin(a + off) * BALL_SPEED, t: BALL_LIFE });
  }
}

// Боти потрібні, щоб гравцеві наодинці було в кого кидати
function manageBots() {
  const all = [...players.values()];
  const humans = all.filter(p => !p.bot).length;
  const bots = all.filter(p => p.bot);
  const want = humans === 1 ? 2 : 0;
  for (let i = bots.length; i < want; i++) addPlayer('Бот ' + (i + 1), true);
  bots.slice(want).forEach(b => players.delete(b.id));
}

function botThink(b) {
  if (Math.random() < 0.03) { b.dx = Math.random() * 2 - 1; b.dy = Math.random() * 2 - 1; }
  const target = [...players.values()].find(p => !p.bot && Date.now() >= p.downUntil);
  if (target && Math.random() < 0.025 && Math.hypot(target.x - b.x, target.y - b.y) < 600) {
    throwBall(b, target.x + (Math.random() - 0.5) * 120, target.y + (Math.random() - 0.5) * 120);
  }
}

function step(dt) {
  const now = Date.now();
  for (const p of players.values()) {
    if (p.downUntil) {
      if (now < p.downUntil) continue;
      p.downUntil = 0;
      spawn(p);
    }
    if (p.bot) botThink(p);
    const len = Math.max(1, Math.hypot(p.dx, p.dy));
    const speed = p.fx === 'speed' ? SPEED * 1.5 : SPEED;
    p.x = clamp(p.x + p.dx / len * speed * dt, R, W - R);
    p.y = clamp(p.y + p.dy / len * speed * dt, R, H - R);
    for (const [x, y, r] of FORTS) {
      const d = Math.hypot(p.x - x, p.y - y);
      if (d < r + R && d > 0) { p.x = x + (p.x - x) / d * (r + R); p.y = y + (p.y - y) / d * (r + R); }
    }
  }
  updateRunes(now);
  balls = balls.filter(b => {
    b.x += b.vx * dt; b.y += b.vy * dt; b.t -= dt;
    if (b.t <= 0 || b.x < 0 || b.y < 0 || b.x > W || b.y > H) return false;
    if (FORTS.some(([x, y, r]) => Math.hypot(b.x - x, b.y - y) < r)) return false;
    for (const p of players.values()) {
      if (p.id === b.owner || p.downUntil || now < p.safeUntil) continue;
      if (Math.hypot(b.x - p.x, b.y - p.y) < R + 8) {
        if (p.fx === 'shield') return false;
        if (--p.hp <= 0) {
          p.downUntil = now + 3000;
          const owner = players.get(b.owner);
          if (owner) owner.score++;
        }
        return false;
      }
    }
    return true;
  });
}

const wss = new WebSocketServer({ server, maxPayload: 512 });

wss.on('connection', ws => {
  let me = null;
  ws.alive = true;
  ws.on('pong', () => { ws.alive = true; });
  ws.on('error', () => {});
  ws.on('message', raw => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== 'object') return;
    if (m.type === 'join' && !me) {
      if ([...players.values()].filter(p => !p.bot).length >= MAX_PLAYERS) return ws.close(1013, 'full');
      const name = String(m.name || '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 14) || 'Гравець';
      me = addPlayer(name);
      manageBots();
      ws.send(JSON.stringify({ type: 'welcome', id: me.id, W, H, R, forts: FORTS }));
    } else if (me && m.type === 'move') {
      me.dx = clamp(num(m.dx), -1, 1); me.dy = clamp(num(m.dy), -1, 1);
    } else if (me && m.type === 'throw') {
      throwBall(me, num(m.x), num(m.y));
    }
  });
  ws.on('close', () => { if (me) { players.delete(me.id); manageBots(); } });
});

let prev = Date.now();
setInterval(() => {
  const now = Date.now();
  step(Math.min(0.1, (now - prev) / 1000));
  prev = now;
  if (!wss.clients.size) return;
  const state = JSON.stringify({
    type: 'state',
    players: [...players.values()].map(p => ({
      id: p.id, name: p.name, color: p.color, x: Math.round(p.x), y: Math.round(p.y),
      hp: p.hp, score: p.score, down: !!p.downUntil, safe: now < p.safeUntil,
      fx: p.fx, left: p.fx ? Math.ceil((p.fxUntil - now) / 1000) : 0 })),
    runes: runes.map(r => [Math.round(r.x), Math.round(r.y), r.type]),
    balls: balls.map(b => [Math.round(b.x), Math.round(b.y)])
  });
  for (const ws of wss.clients) if (ws.readyState === 1 && ws.bufferedAmount < 65536) ws.send(state);
}, 1000 / 30);

setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.alive) { ws.terminate(); continue; }
    ws.alive = false; ws.ping();
  }
}, 20000);

server.listen(PORT, () => console.log('Сніжковий бій: http://localhost:' + PORT));
