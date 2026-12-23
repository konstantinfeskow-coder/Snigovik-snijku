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
const TEAM_COLORS = ['#2e86de', '#e4572e'];
const TEAM_NAMES = ['Сині', 'Червоні'];
const BASES = [{ x: 110, y: 500 }, { x: 1490, y: 500 }];
const RUNES = { speed: 8, rapid: 8, triple: 8, shield: 6, heal: 0 }; // тривалість, с
const MAX_RUNES = 4, RUNE_EVERY = 4000;
const TEAM_GOAL = 15, FLAG_GOAL = 3, ROUND_MS = 180000, BREAK_MS = 8000;
const MAX_AMMO = 6, FORT_HP = 10, FORT_BACK_MS = 12000;

const MODES = {
  classic: { bots: 2 },
  teams: { bots: 3, teams: true },
  flag: { bots: 3, teams: true, flag: true },
  rounds: { bots: 2, rounds: true },
  ammo: { bots: 2, ammo: true },
  forts: { bots: 2, melt: true }
};

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const num = v => Number.isFinite(v) ? v : 0;
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
let nextId = 1;

class Room {
  constructor(mode) {
    this.mode = mode;
    this.cfg = MODES[mode];
    this.players = new Map();
    this.sockets = new Set();
    this.reset();
  }

  // Новий матч: обнуляємо рахунок і все на полі
  reset() {
    this.balls = []; this.runes = []; this.nextRune = 0;
    this.score = [0, 0];
    this.forts = FORTS.map(([x, y, r]) => ({ x, y, base: r, r, hp: FORT_HP, back: 0 }));
    this.flags = BASES.map(b => ({ x: b.x, y: b.y, carrier: 0, home: true, back: 0 }));
    this.endsAt = Date.now() + ROUND_MS;
    this.breakUntil = 0; this.msg = ''; this.msgUntil = 0;
    for (const p of this.players.values()) { p.score = 0; p.downUntil = 0; this.spawn(p); }
  }

  humans() { return [...this.players.values()].filter(p => !p.bot); }

  announce(text, ms = 4000) { this.msg = text; this.msgUntil = Date.now() + ms; }

  freeSpot(margin, minX = 0, maxX = W) {
    let x, y;
    do {
      x = minX + margin + Math.random() * (maxX - minX - 2 * margin);
      y = margin + Math.random() * (H - 2 * margin);
    } while (this.forts.some(f => f.r && Math.hypot(x - f.x, y - f.y) < f.r + margin + 10));
    return { x, y };
  }

  spawn(p) {
    const half = this.cfg.teams ? [p.team * W / 2, (p.team + 1) * W / 2] : [0, W];
    Object.assign(p, this.freeSpot(R, ...half));
    p.hp = MAX_HP; p.fx = ''; p.fxUntil = 0; p.ammo = MAX_AMMO; p.still = 0;
    p.safeUntil = Date.now() + 1500;
  }

  add(name, bot = false) {
    const id = nextId++;
    const p = { id, name, bot, score: 0, dx: 0, dy: 0, last: 0, downUntil: 0, team: -1, color: COLORS[id % COLORS.length] };
    if (this.cfg.teams) {
      // до команди, де менше людей, а за рівності - де менше гравців
      const count = t => [...this.players.values()].filter(o => o.team === t).reduce((s, o) => s + (o.bot ? 1 : 100), 0);
      p.team = count(0) <= count(1) ? 0 : 1;
      p.color = TEAM_COLORS[p.team];
    }
    this.spawn(p);
    this.players.set(id, p);
    return p;
  }

  remove(p) {
    this.dropFlag(p);
    this.players.delete(p.id);
  }

  // Боти потрібні, щоб гравцеві наодинці було з ким грати
  manageBots() {
    const bots = [...this.players.values()].filter(p => p.bot);
    const want = this.humans().length === 1 ? this.cfg.bots : 0;
    bots.slice(want).forEach(b => this.remove(b));
    for (let i = bots.length; i < want; i++) this.add('Бот ' + (i + 1), true);
  }

  speedOf(p) {
    const carrying = this.cfg.flag && this.flags.some(f => f.carrier === p.id);
    return SPEED * (p.fx === 'speed' ? 1.5 : 1) * (carrying ? 0.85 : 1);
  }

  throwBall(p, tx, ty) {
    const now = Date.now();
    if (this.breakUntil || now < p.downUntil || now - p.last < (p.fx === 'rapid' ? 180 : COOLDOWN)) return;
    if (this.cfg.ammo && !p.bot) {
      if (p.ammo < 1) return;
      p.ammo--; p.still = 0;
    }
    const a = Math.atan2(ty - p.y, tx - p.x);
    p.last = now;
    p.safeUntil = 0;
    for (const off of p.fx === 'triple' ? [-0.18, 0, 0.18] : [0]) {
      this.balls.push({ owner: p.id, team: p.team, x: p.x, y: p.y, vx: Math.cos(a + off) * BALL_SPEED, vy: Math.sin(a + off) * BALL_SPEED, t: BALL_LIFE });
    }
  }

  botThink(b) {
    const now = Date.now();
    let goal = null;
    if (this.cfg.flag) {
      const enemy = this.flags[1 - b.team], own = this.flags[b.team];
      if (enemy.carrier === b.id) goal = BASES[b.team];
      else if (!own.home && !own.carrier) goal = own;
      else if (b.id % 2 === 0 && !enemy.carrier) goal = enemy;
    }
    if (goal) {
      const d = dist(goal, b) || 1;
      b.dx = (goal.x - b.x) / d + (Math.random() - 0.5) * 0.8;
      b.dy = (goal.y - b.y) / d + (Math.random() - 0.5) * 0.8;
    } else if (Math.random() < 0.03) {
      b.dx = Math.random() * 2 - 1; b.dy = Math.random() * 2 - 1;
    }
    if (Math.random() < 0.025) {
      const target = [...this.players.values()]
        .filter(p => p !== b && now >= p.downUntil && (this.cfg.teams ? p.team !== b.team : !p.bot))
        .sort((p, q) => dist(p, b) - dist(q, b))[0];
      if (target && dist(target, b) < 600) {
        this.throwBall(b, target.x + (Math.random() - 0.5) * 120, target.y + (Math.random() - 0.5) * 120);
      }
    }
  }

  dropFlag(p) {
    for (const f of this.flags) {
      if (f.carrier === p.id) { f.carrier = 0; f.x = p.x; f.y = p.y; f.back = Date.now() + 10000; }
    }
  }

  returnFlag(team) {
    Object.assign(this.flags[team], { x: BASES[team].x, y: BASES[team].y, carrier: 0, home: true, back: 0 });
  }

  updateFlags(now) {
    this.flags.forEach((f, team) => {
      const carrier = this.players.get(f.carrier);
      if (carrier) {
        f.x = carrier.x; f.y = carrier.y;
        const own = this.flags[carrier.team];
        if (own.home && dist(carrier, BASES[carrier.team]) < 60) {
          this.returnFlag(team);
          carrier.score++;
          if (++this.score[carrier.team] >= FLAG_GOAL) this.finish(TEAM_NAMES[carrier.team] + ' перемогли!');
          else this.announce(carrier.name + ' приніс прапор!');
        }
        return;
      }
      if (!f.home && now >= f.back) return this.returnFlag(team);
      for (const p of this.players.values()) {
        if (p.downUntil || dist(p, f) > R + 22) continue;
        if (p.team !== team) { f.carrier = p.id; f.home = false; return; }
        if (!f.home) return this.returnFlag(team);
      }
    });
  }

  updateRunes(now) {
    if (this.runes.length < MAX_RUNES && now >= this.nextRune) {
      const types = Object.keys(RUNES);
      this.runes.push({ ...this.freeSpot(60), type: types[Math.floor(Math.random() * types.length)] });
      this.nextRune = now + RUNE_EVERY;
    }
    for (const p of this.players.values()) {
      if (p.fx && now >= p.fxUntil) p.fx = '';
      if (p.downUntil) continue;
      this.runes = this.runes.filter(rune => {
        if (dist(p, rune) > R + 18) return true;
        if (rune.type === 'heal') p.hp = MAX_HP;
        else { p.fx = rune.type; p.fxUntil = now + RUNES[rune.type] * 1000; }
        return false;
      });
    }
  }

  // Показуємо переможця, а за кілька секунд починаємо заново
  finish(text) {
    this.breakUntil = Date.now() + BREAK_MS;
    this.balls = [];
    this.announce(text, BREAK_MS);
  }

  step(dt) {
    const now = Date.now();
    if (this.breakUntil) {
      if (now >= this.breakUntil) this.reset();
      return;
    }
    if (this.cfg.rounds && now >= this.endsAt) {
      const best = [...this.players.values()].sort((a, b) => b.score - a.score);
      const tie = best.length > 1 && best[0].score === best[1].score;
      return this.finish(!best.length || tie ? 'Нічия!' : 'Переміг ' + best[0].name + '!');
    }
    for (const f of this.forts) {
      if (f.back && now >= f.back) { f.back = 0; f.hp = FORT_HP; f.r = f.base; }
    }
    for (const p of this.players.values()) {
      if (p.downUntil) {
        if (now < p.downUntil) continue;
        p.downUntil = 0;
        this.spawn(p);
      }
      if (p.bot) this.botThink(p);
      const len = Math.max(1, Math.hypot(p.dx, p.dy)), speed = this.speedOf(p);
      p.x = clamp(p.x + p.dx / len * speed * dt, R, W - R);
      p.y = clamp(p.y + p.dy / len * speed * dt, R, H - R);
      for (const f of this.forts) {
        const d = Math.hypot(p.x - f.x, p.y - f.y), min = f.r + R;
        if (f.r && d < min && d > 0) { p.x = f.x + (p.x - f.x) / d * min; p.y = f.y + (p.y - f.y) / d * min; }
      }
      // сніжки ліпляться, лише коли стоїш на місці
      if (this.cfg.ammo) {
        p.still = p.dx || p.dy ? 0 : p.still + dt;
        if (p.still >= 0.6 && p.ammo < MAX_AMMO) { p.ammo++; p.still -= 0.4; }
      }
    }
    this.updateRunes(now);
    if (this.cfg.flag) this.updateFlags(now);
    if (this.breakUntil) return;
    this.balls = this.balls.filter(b => this.moveBall(b, dt, now));
  }

  moveBall(b, dt, now) {
    b.x += b.vx * dt; b.y += b.vy * dt; b.t -= dt;
    if (b.t <= 0 || b.x < 0 || b.y < 0 || b.x > W || b.y > H) return false;
    const fort = this.forts.find(f => f.r && Math.hypot(b.x - f.x, b.y - f.y) < f.r);
    if (fort) {
      if (this.cfg.melt) {
        if (--fort.hp <= 0) { fort.r = 0; fort.back = now + FORT_BACK_MS; }
        else fort.r = fort.base * (0.4 + 0.6 * fort.hp / FORT_HP);
      }
      return false;
    }
    for (const p of this.players.values()) {
      if (p.id === b.owner || p.downUntil || now < p.safeUntil) continue;
      if (this.cfg.teams && p.team === b.team) continue;
      if (Math.hypot(b.x - p.x, b.y - p.y) >= R + 8) continue;
      if (p.fx !== 'shield' && --p.hp <= 0) {
        p.downUntil = now + 3000;
        this.dropFlag(p);
        const owner = this.players.get(b.owner);
        if (owner) owner.score++;
        if (this.mode === 'teams' && ++this.score[b.team] >= TEAM_GOAL) this.finish(TEAM_NAMES[b.team] + ' перемогли!');
      }
      return false;
    }
    return true;
  }

  snapshot() {
    const now = Date.now();
    return JSON.stringify({
      type: 'state',
      players: [...this.players.values()].map(p => ({
        id: p.id, name: p.name, color: p.color, team: p.team, x: Math.round(p.x), y: Math.round(p.y),
        hp: p.hp, score: p.score, down: !!p.downUntil, safe: now < p.safeUntil, speed: this.speedOf(p),
        ammo: this.cfg.ammo ? p.ammo : undefined,
        fx: p.fx, left: p.fx ? Math.ceil((p.fxUntil - now) / 1000) : 0 })),
      balls: this.balls.map(b => [Math.round(b.x), Math.round(b.y)]),
      runes: this.runes.map(r => [Math.round(r.x), Math.round(r.y), r.type]),
      forts: this.forts.filter(f => f.r).map(f => [f.x, f.y, Math.round(f.r)]),
      score: this.cfg.teams ? this.score : undefined,
      flags: this.cfg.flag ? this.flags.map(f => [Math.round(f.x), Math.round(f.y)]) : undefined,
      time: this.cfg.rounds ? Math.max(0, Math.ceil((this.endsAt - now) / 1000)) : undefined,
      msg: now < this.msgUntil ? this.msg : ''
    });
  }
}

const rooms = Object.fromEntries(Object.keys(MODES).map(m => [m, new Room(m)]));

const page = path.join(__dirname, 'public', 'index.html');
const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (url === '/counts') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify(Object.fromEntries(Object.entries(rooms).map(([m, r]) => [m, r.humans().length]))));
  }
  if (url !== '/') { res.writeHead(404); return res.end('404'); }
  fs.readFile(page, (err, html) => {
    if (err) { res.writeHead(500); return res.end('Немає файлу public/index.html'); }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(html);
  });
});

const wss = new WebSocketServer({ server, maxPayload: 512 });

wss.on('connection', ws => {
  let room = null, me = null;
  ws.alive = true;
  ws.on('pong', () => { ws.alive = true; });
  ws.on('error', () => {});
  ws.on('message', raw => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== 'object') return;
    if (m.type === 'join' && !me) {
      const target = Object.hasOwn(rooms, m.mode) ? rooms[m.mode] : rooms.classic;
      if (target.humans().length >= MAX_PLAYERS) return ws.close(1013, 'full');
      room = target;
      if (!room.humans().length) room.reset();
      const name = String(m.name || '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 14) || 'Гравець';
      me = room.add(name);
      room.sockets.add(ws);
      room.manageBots();
      ws.send(JSON.stringify({ type: 'welcome', id: me.id, mode: room.mode, W, H, R, forts: FORTS, bases: BASES }));
    } else if (me && m.type === 'move') {
      me.dx = clamp(num(m.dx), -1, 1); me.dy = clamp(num(m.dy), -1, 1);
    } else if (me && m.type === 'throw') {
      room.throwBall(me, num(m.x), num(m.y));
    }
  });
  ws.on('close', () => {
    if (!me) return;
    room.sockets.delete(ws);
    room.remove(me);
    room.manageBots();
  });
});

let prev = Date.now();
setInterval(() => {
  const now = Date.now(), dt = Math.min(0.1, (now - prev) / 1000);
  prev = now;
  for (const room of Object.values(rooms)) {
    if (!room.sockets.size) continue;
    room.step(dt);
    const state = room.snapshot();
    for (const ws of room.sockets) if (ws.readyState === 1 && ws.bufferedAmount < 65536) ws.send(state);
  }
}, 1000 / 30);

setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.alive) { ws.terminate(); continue; }
    ws.alive = false; ws.ping();
  }
}, 20000);

server.listen(PORT, () => console.log('Сніжковий бій: http://localhost:' + PORT));
