// Rift Duel — 1v1 arena, host-authoritative over a WebRTC data channel.
// Host simulates the whole game and streams snapshots; guest sends inputs.

const W = 1200, H = 760, PR = 18;
const MAX_HP = 150, SPEED = 260, WIN_SCORE = 3;
const ATK = { range: 230, cd: 0.8, dmg: 7, speed: 620 };
const COLORS = ['#4cc9f0', '#ff7b54'];
const SPAWN = [{ x: 110, y: H / 2 }, { x: W - 110, y: H / 2 }];

const SKILLS = [
  { key: 'Q', name: 'Fire Bolt', cd: 2, color: '#ffb347', dmg: 18, speed: 760, life: 0.95 },
  { key: 'W', name: 'Blink', cd: 7, color: '#b28dff', range: 290 },
  { key: 'E', name: 'Frost Ring', cd: 9, color: '#7fdfff', dmg: 12, range: 460, r: 95, delay: 0.55, slow: 2.5 },
  { key: 'R', name: 'Meteor', cd: 24, color: '#ff5d5d', dmg: 45, range: 620, r: 135, delay: 1.3 },
];

// Point-symmetric layout so neither side has an advantage.
const OBS = [
  { x: 540, y: 320, w: 120, h: 120 },
  { x: 270, y: 150, w: 60, h: 150 }, { x: 870, y: 460, w: 60, h: 150 },
  { x: 250, y: 520, w: 160, h: 50 }, { x: 790, y: 190, w: 160, h: 50 },
  { x: 575, y: 90, w: 50, h: 90 }, { x: 575, y: 580, w: 50, h: 90 },
];

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const $ = id => document.getElementById(id);

// ───────────────────────── Networking ─────────────────────────

const APP_ID = 'rift-duel-p2p-arena-v1';

async function connect(code, local) {
  const joinCbs = [], leaveCbs = [], handlers = {};
  const api = {
    on: (n, cb) => { handlers[n] = cb; },
    onJoin: cb => joinCbs.push(cb),
    onLeave: cb => leaveCbs.push(cb),
    send: null,
  };

  if (local) {
    // Same-browser transport for testing in two tabs (?local in the URL).
    const id = Math.random().toString(36).slice(2);
    const ch = new BroadcastChannel('rift-duel-' + code);
    const seen = new Set();
    const lag = +new URLSearchParams(location.search).get('lag') || 0;
    let lastDue = 0;
    ch.onmessage = ev => {
      if (!lag) return recv(ev);
      // Simulated latency + jitter, kept in order like a reliable channel.
      const due = Math.max(lastDue, performance.now() + lag * (0.7 + Math.random() * 0.9));
      lastDue = due;
      setTimeout(() => recv(ev), due - performance.now());
    };
    const recv = ({ data: m }) => {
      if (m.to && m.to !== id) return;
      if (m.n === '_hi' || m.n === '_hi2') {
        if (m.n === '_hi') ch.postMessage({ from: id, to: m.from, n: '_hi2' });
        if (!seen.has(m.from)) { seen.add(m.from); joinCbs.forEach(cb => cb(m.from)); }
      } else if (m.n === '_bye') {
        if (seen.delete(m.from)) leaveCbs.forEach(cb => cb(m.from));
      } else handlers[m.n]?.(m.d, m.from);
    };
    api.send = (n, d, to) => ch.postMessage({ from: id, to, n, d });
    addEventListener('pagehide', () => ch.postMessage({ from: id, n: '_bye' }));
    ch.postMessage({ from: id, n: '_hi' });
    return api;
  }

  const { joinRoom } = await import('https://esm.run/trystero@0.27.0');
  // identity 'none': fresh id per tab, so two tabs on one machine can play.
  const room = joinRoom({ appId: APP_ID, identity: 'none' }, code);
  const actions = {};
  for (const n of ['in', 'st']) {
    actions[n] = room.makeAction(n);
    actions[n].onMessage((d, ctx) => handlers[n]?.(d, ctx.userId));
  }
  room.onUserJoin(({ userId }) => joinCbs.forEach(cb => cb(userId)));
  room.onUserLeave(({ userId }) => leaveCbs.forEach(cb => cb(userId)));
  api.send = (n, d, to) => {
    try { Promise.resolve(actions[n].send(d, to ? { target: to } : undefined)).catch(() => {}); } catch {}
  };
  return api;
}

// ───────────────────────── Simulation (host only) ─────────────────────────

let S = null;       // authoritative state (host)
let nextId = 1;

function newPlayer(i) {
  return {
    x: SPAWN[i].x, y: SPAWN[i].y, hp: MAX_HP, tx: 0, ty: 0, mv: false, atk: false,
    face: i ? Math.PI : 0, cd: [0, 0, 0, 0], acd: 0, slow: 0,
  };
}

function resetRound() {
  S.p = [newPlayer(0), newPlayer(1)];
  S.pr = []; S.z = [];
  S.ph = 'count'; S.pt = 3; S.w = -1;
}

function resetMatch() {
  S = { ph: 'count', pt: 3, w: -1, sc: [0, 0], p: [], pr: [], z: [], ev: [], t: S?.t ?? 0 };
  resetRound();
}

function emit(k, x, y, extra) {
  S.ev.push({ id: nextId++, k, x: Math.round(x), y: Math.round(y), t: S.t, ...extra });
}

// Push a circle out of obstacles and arena bounds. Returns the rect hit, if any.
function collide(o, r = PR) {
  let hit = null;
  for (const b of OBS) {
    const cx = clamp(o.x, b.x, b.x + b.w), cy = clamp(o.y, b.y, b.y + b.h);
    const dx = o.x - cx, dy = o.y - cy, d2 = dx * dx + dy * dy;
    if (d2 >= r * r) continue;
    hit = b;
    if (d2 > 1e-6) {
      const d = Math.sqrt(d2);
      o.x = cx + dx / d * r; o.y = cy + dy / d * r;
    } else {
      const l = o.x - b.x, rr = b.x + b.w - o.x, t = o.y - b.y, bt = b.y + b.h - o.y;
      const m = Math.min(l, rr, t, bt);
      if (m === l) o.x = b.x - r; else if (m === rr) o.x = b.x + b.w + r;
      else if (m === t) o.y = b.y - r; else o.y = b.y + b.h + r;
    }
  }
  o.x = clamp(o.x, r, W - r); o.y = clamp(o.y, r, H - r);
  return hit;
}

const inObstacle = (x, y, r) =>
  x < r || y < r || x > W - r || y > H - r ||
  OBS.some(b => {
    const dx = x - clamp(x, b.x, b.x + b.w), dy = y - clamp(y, b.y, b.y + b.h);
    return dx * dx + dy * dy < r * r;
  });

function moveToward(p, x, y, step) {
  const dx = x - p.x, dy = y - p.y, d = Math.hypot(dx, dy);
  if (d <= step) { p.x = x; p.y = y; collide(p); return true; }
  const ox = p.x, oy = p.y;
  p.face = Math.atan2(dy, dx);
  p.x += dx / d * step; p.y += dy / d * step;
  const b = collide(p);
  // Walking straight into a wall: slide toward the nearer corner to get around it.
  if (b && Math.hypot(p.x - ox, p.y - oy) < step * 0.35) {
    const nx = p.x - clamp(p.x, b.x, b.x + b.w), ny = p.y - clamp(p.y, b.y, b.y + b.h);
    if (Math.abs(nx) > Math.abs(ny)) p.y += (p.y - b.y < b.y + b.h - p.y ? -1 : 1) * step;
    else p.x += (p.x - b.x < b.x + b.w - p.x ? -1 : 1) * step;
    collide(p);
  }
  return false;
}

function damage(i, amt, x, y) {
  const p = S.p[i];
  if (S.ph !== 'fight') return;
  p.hp = Math.max(0, p.hp - amt);
  emit('hit', x, y, { c: i, a: amt });
  if (p.hp <= 0) {
    S.w = 1 - i; S.sc[S.w]++;
    emit('death', p.x, p.y, { c: i });
    S.ph = S.sc[S.w] >= WIN_SCORE ? 'match' : 'end';
    S.pt = 2.6;
  }
}

function applyInput(i, m) {
  if (!S || !m) return;
  if (m.t === 'ping') { pingEcho = m.c; if (m.rtt != null) net_.rtt = m.rtt; return; }
  if (m.t === 'rematch') { if (S.ph === 'match') resetMatch(); return; }
  if (S.ph !== 'fight') return;
  const p = S.p[i], e = S.p[1 - i];
  if (m.t === 'move') {
    const tgt = { x: clamp(+m.x || 0, PR, W - PR), y: clamp(+m.y || 0, PR, H - PR) };
    collide(tgt);
    p.tx = tgt.x; p.ty = tgt.y; p.mv = true; p.atk = false;
  } else if (m.t === 'attack') {
    p.atk = true; p.mv = false;
  } else if (m.t === 'stop') {
    p.mv = p.atk = false;
  } else if (m.t === 'cast') {
    const k = m.i | 0, sk = SKILLS[k];
    if (!sk || p.cd[k] > 0) return;
    let dx = (+m.x || 0) - p.x, dy = (+m.y || 0) - p.y, d = Math.hypot(dx, dy);
    if (d < 1) { dx = Math.cos(p.face); dy = Math.sin(p.face); d = 1; }
    const ux = dx / d, uy = dy / d;
    p.cd[k] = sk.cd;
    p.face = Math.atan2(uy, ux);
    if (k === 0) {
      S.pr.push({ id: nextId++, k: 'bolt', o: i, x: p.x + ux * 24, y: p.y + uy * 24, vx: ux * sk.speed, vy: uy * sk.speed, life: sk.life });
    } else if (k === 1) {
      let r = Math.min(d, sk.range);
      while (r > 0 && inObstacle(p.x + ux * r, p.y + uy * r, PR)) r -= 8;
      r = Math.max(0, r);
      const fx = p.x, fy = p.y;
      p.x += ux * r; p.y += uy * r;
      p.mv = false;
      emit('blink', fx, fy, { x2: Math.round(p.x), y2: Math.round(p.y), c: i });
    } else {
      const r = Math.min(d, sk.range);
      S.z.push({ id: nextId++, k: k === 2 ? 'frost' : 'meteor', o: i, x: p.x + ux * r, y: p.y + uy * r, r: sk.r, d: sk.delay, tot: sk.delay });
    }
    void e;
  }
}

function step(dt) {
  S.t += dt;
  S.ev = S.ev.filter(e => S.t - e.t < 1);
  if (S.ph === 'count') { S.pt -= dt; if (S.pt <= 0) S.ph = 'fight'; return; }
  if (S.ph === 'end') { S.pt -= dt; if (S.pt <= 0) resetRound(); return; }
  if (S.ph !== 'fight') return;

  S.p.forEach((p, i) => {
    const e = S.p[1 - i];
    for (let k = 0; k < 4; k++) p.cd[k] = Math.max(0, p.cd[k] - dt);
    p.acd = Math.max(0, p.acd - dt);
    p.slow = Math.max(0, p.slow - dt);
    const stepLen = SPEED * (p.slow > 0 ? 0.5 : 1) * dt;
    if (p.atk) {
      const d = Math.hypot(e.x - p.x, e.y - p.y);
      if (d > ATK.range) moveToward(p, e.x, e.y, stepLen);
      else {
        p.face = Math.atan2(e.y - p.y, e.x - p.x);
        if (p.acd <= 0) {
          p.acd = ATK.cd;
          S.pr.push({ id: nextId++, k: 'atk', o: i, x: p.x + Math.cos(p.face) * 22, y: p.y + Math.sin(p.face) * 22, vx: 0, vy: 0, life: 1.5 });
        }
      }
    } else if (p.mv) {
      if (moveToward(p, p.tx, p.ty, stepLen)) p.mv = false;
    }
  });

  S.pr = S.pr.filter(b => {
    const e = S.p[1 - b.o];
    if (b.k === 'atk') {
      const dx = e.x - b.x, dy = e.y - b.y, d = Math.hypot(dx, dy) || 1;
      b.vx = dx / d * ATK.speed; b.vy = dy / d * ATK.speed;
    }
    b.x += b.vx * dt; b.y += b.vy * dt; b.life -= dt;
    const rad = b.k === 'bolt' ? 9 : 5;
    if (Math.hypot(e.x - b.x, e.y - b.y) < PR + rad) {
      damage(1 - b.o, b.k === 'bolt' ? SKILLS[0].dmg : ATK.dmg, b.x, b.y);
      return false;
    }
    if (b.life <= 0 || inObstacle(b.x, b.y, rad * 0.6)) { emit('puff', b.x, b.y, { c: b.o, s: b.k }); return false; }
    return S.ph === 'fight';
  });

  S.z = S.z.filter(z => {
    z.d -= dt;
    if (z.d > 0) return true;
    const e = S.p[1 - z.o];
    emit(z.k, z.x, z.y, { r: z.r });
    if (S.ph === 'fight' && Math.hypot(e.x - z.x, e.y - z.y) < z.r + PR * 0.5) {
      if (z.k === 'frost') e.slow = SKILLS[2].slow;
      damage(1 - z.o, z.k === 'frost' ? SKILLS[2].dmg : SKILLS[3].dmg, e.x, e.y);
    }
    return false;
  });
}

const r1 = v => Math.round(v * 10) / 10;
const r2 = v => Math.round(v * 100) / 100;
function snapshot() {
  return {
    t: S.t, pg: pingEcho, ph: S.ph, pt: r2(S.pt), w: S.w, sc: S.sc,
    p: S.p.map(p => ({ x: r1(p.x), y: r1(p.y), hp: p.hp, face: r2(p.face), slow: r2(p.slow), cd: p.cd.map(r2) })),
    pr: S.pr.map(b => ({ id: b.id, k: b.k, o: b.o, x: r1(b.x), y: r1(b.y) })),
    z: S.z.map(z => ({ id: z.id, k: z.k, o: z.o, x: r1(z.x), y: r1(z.y), r: z.r, d: r2(z.d), tot: z.tot })),
    ev: S.ev,
  };
}

// ───────────────────────── Bot (drives player 1 in solo mode) ─────────────────────────

// react: seconds before it responds to a threat · aim: aiming error · dodge: chance to
// react to a given threat at all · gap: pause between casts · lead: how well it leads targets
const BOT_LEVELS = {
  easy: { react: 0.5, aim: 0.24, dodge: 0.3, gap: [1.1, 2.0], lead: 0.3 },
  normal: { react: 0.28, aim: 0.1, dodge: 0.65, gap: [0.5, 1.1], lead: 0.8 },
  hard: { react: 0.13, aim: 0.03, dodge: 0.92, gap: [0.2, 0.5], lead: 1 },
};
let bot = null;
const rnd = (a, b) => a + Math.random() * (b - a);

function clearLine(a, b, r = 6) {
  const d = Math.hypot(b.x - a.x, b.y - a.y), n = Math.ceil(d / 12);
  for (let i = 1; i < n; i++) if (inObstacle(lerp(a.x, b.x, i / n), lerp(a.y, b.y, i / n), r)) return false;
  return true;
}

// Has the bot noticed this threat yet, and did it decide to react to it?
function botNotices(key) {
  let n = bot.seen.get(key);
  if (!n) bot.seen.set(key, n = { at: S.t + bot.react * rnd(0.7, 1.3), dodge: Math.random() < bot.dodge });
  return n.dodge && S.t >= n.at;
}

function botThink(dt) {
  const b = S.p[1], e = S.p[0];
  if (S.ph !== 'fight') { bot.castT = rnd(0.5, 1.2); bot.moveT = 0; bot.seen.clear(); bot.px = e.x; bot.py = e.y; bot.vx = bot.vy = 0; return; }
  const act = m => applyInput(1, m);
  const moveTo = (x, y) => act({ t: 'move', x, y });

  // Estimate where the player is heading, to lead shots.
  const vx = (e.x - bot.px) / dt, vy = (e.y - bot.py) / dt;
  bot.px = e.x; bot.py = e.y;
  if (Math.hypot(vx, vy) < SPEED * 1.5) { bot.vx = lerp(bot.vx, vx, 0.2); bot.vy = lerp(bot.vy, vy, 0.2); }
  bot.castT -= dt; bot.moveT -= dt; bot.dodgeT -= dt;
  if (bot.seen.size > 60) bot.seen.clear();
  const d = Math.hypot(e.x - b.x, e.y - b.y);
  const speed = SPEED * (b.slow > 0 ? 0.5 : 1);

  // 1. Get out of incoming area spells.
  for (const z of S.z) {
    if (z.o !== 0 || !botNotices('z' + z.id)) continue;
    const dz = Math.hypot(b.x - z.x, b.y - z.y), safe = z.r + PR + 12;
    if (dz >= safe) continue;
    const base = dz > 1 ? Math.atan2(b.y - z.y, b.x - z.x) : rnd(0, 6.28);
    let ang = base;
    for (const off of [0, 0.7, -0.7, 1.4, -1.4, 2.1, -2.1, 3.14]) {
      if (!inObstacle(z.x + Math.cos(base + off) * (safe + 30), z.y + Math.sin(base + off) * (safe + 30), PR)) { ang = base + off; break; }
    }
    const tx = z.x + Math.cos(ang) * (safe + 30), ty = z.y + Math.sin(ang) * (safe + 30);
    const walkTime = Math.hypot(tx - b.x, ty - b.y) / speed;
    if (z.d < walkTime && b.cd[1] <= 0) act({ t: 'cast', i: 1, x: tx, y: ty });
    else moveTo(tx, ty);
    bot.dodgeT = bot.moveT = 0.3;
    return;
  }

  // 2. Sidestep fire bolts on a collision course.
  for (const o of S.pr) {
    if (o.o !== 0 || o.k !== 'bolt') continue;
    const sp = Math.hypot(o.vx, o.vy), ux = o.vx / sp, uy = o.vy / sp;
    const rx = b.x - o.x, ry = b.y - o.y, along = rx * ux + ry * uy, perp = ux * ry - uy * rx;
    if (along < 0 || along > 420 || Math.abs(perp) > PR + 24 || !botNotices('p' + o.id)) continue;
    let sgn = perp >= 0 ? 1 : -1;
    if (inObstacle(b.x - uy * sgn * 70, b.y + ux * sgn * 70, PR)) sgn = -sgn;
    moveTo(b.x - uy * sgn * 70, b.y + ux * sgn * 70);
    bot.dodgeT = bot.moveT = 0.35;
    return;
  }
  if (bot.dodgeT > 0) return;

  const los = clearLine(b, e);

  // 3. Spells, with a human-ish pause between casts.
  if (bot.castT <= 0) {
    const aimAt = (t, spread) => ({
      x: e.x + bot.vx * t * bot.lead + rnd(-1, 1) * spread * bot.aim,
      y: e.y + bot.vy * t * bot.lead + rnd(-1, 1) * spread * bot.aim,
    });
    let cast = null;
    if (b.cd[3] <= 0 && d < SKILLS[3].range + 60 && (e.slow > 0.7 || Math.random() < 0.2)) cast = { i: 3, ...aimAt(1.0, 260) };
    else if (b.cd[2] <= 0 && d < SKILLS[2].range + 40) cast = { i: 2, ...aimAt(0.45, 220) };
    else if (b.cd[0] <= 0 && los && d < 640) cast = { i: 0, ...aimAt(d / SKILLS[0].speed, d * 1.2) };
    else if (b.cd[1] <= 0 && b.hp < 40 && e.hp > b.hp && d < 220) cast = { i: 1, x: b.x - (e.x - b.x), y: b.y - (e.y - b.y) };
    else if (b.cd[1] <= 0 && d > 430 && e.hp < 45 && los) cast = { i: 1, x: e.x, y: e.y };
    if (cast) { act({ t: 'cast', ...cast }); bot.castT = rnd(...bot.gap); }
    else bot.castT = 0.1;
  }

  // 4. Positioning: attack when it has a shot, flank when blocked, strafe now and then.
  if (bot.moveT > 0) return;
  if (!los) {
    // Find the nearest spot around the player with a clear line of fire.
    let best = null, bd = 1e9;
    for (let k = 0; k < 12; k++) {
      const a = k * Math.PI / 6, q = { x: e.x + Math.cos(a) * 190, y: e.y + Math.sin(a) * 190 };
      if (inObstacle(q.x, q.y, PR) || !clearLine(q, e)) continue;
      const dd = Math.hypot(q.x - b.x, q.y - b.y);
      if (dd < bd) { bd = dd; best = q; }
    }
    if (best) moveTo(best.x, best.y); else act({ t: 'attack' });
    bot.moveT = 0.5;
  } else if (Math.random() < 0.4 && d < ATK.range + 80) {
    const a = Math.atan2(e.y - b.y, e.x - b.x) + (Math.random() < 0.5 ? 1 : -1) * rnd(1.2, d < 150 ? 2.4 : 1.7);
    moveTo(b.x + Math.cos(a) * rnd(80, 140), b.y + Math.sin(a) * rnd(80, 140));
    bot.moveT = rnd(0.35, 0.6);
  } else {
    act({ t: 'attack' });
    bot.moveT = rnd(0.7, 1.3);
  }
}

function startBot(level) {
  isHost = true; me = 0; connected = true; peer = null;
  bot = { level, ...BOT_LEVELS[level], castT: 1, moveT: 0, dodgeT: 0, px: 0, py: 0, vx: 0, vy: 0, seen: new Map() };
  history.replaceState(null, '', location.pathname + location.search);
  resetMatch();
  $('lobby').classList.add('hide');
}

// ───────────────────────── Session ─────────────────────────

let net = null, isHost = false, me = 0, peer = null, connected = false;
let lastEv = 0;
let pingEcho = 0;                      // host: last ping stamp from guest, echoed in snapshots
const net_ = { rtt: null, off: null, jit: 0.01, delay: 0.06, rate: 0, cnt: 0, cntT: 0, lastPg: 0 };
let snaps = [];                        // guest: snapshot buffer, ordered by host time
// Guest-side prediction of own movement, so clicks feel instant despite latency.
const pred = { on: false, x: 0, y: 0, tx: 0, ty: 0, mv: false, hold: 0, face: 0 };
const mouse = { x: W / 2, y: H / 2 };

function sendInput(m) {
  if (!connected) return;
  if (isHost) return applyInput(0, m);
  net.send('in', m, peer);
  const cur = snaps[snaps.length - 1];
  if (!cur || cur.ph !== 'fight') return;
  if (m.t === 'move') {
    const tgt = { x: clamp(m.x, PR, W - PR), y: clamp(m.y, PR, H - PR) };
    collide(tgt);
    if (!pred.on) { pred.x = cur.p[me].x; pred.y = cur.p[me].y; pred.face = cur.p[me].face; }
    Object.assign(pred, { on: true, mv: true, tx: tgt.x, ty: tgt.y });
  } else if (m.t === 'attack' || m.t === 'stop' || (m.t === 'cast' && m.i === 1 && cur.p[me].cd[1] <= 0)) {
    pred.on = false;                  // server-driven from here
  }
}

function setStatus(t) { $('status').textContent = t; }

async function start(code, host) {
  isHost = host; me = host ? 0 : 1;
  const local = new URLSearchParams(location.search).has('local');
  $('menu').classList.add('hide');
  if (host) {
    $('hosting').classList.remove('hide');
    $('code').textContent = code;
    history.replaceState(null, '', '#' + code);
  }
  setStatus(host ? 'Waiting for opponent…' : `Connecting to ${code}…`);
  try {
    net = await connect(code, local);
  } catch (err) {
    console.error(err);
    setStatus('Could not load networking: ' + err.message);
    return;
  }

  if (host) {
    net.onJoin(id => {
      if (peer) return;                 // room is full
      peer = id; connected = true;
      resetMatch();
      $('lobby').classList.add('hide');
    });
    net.on('in', (m, from) => { if (from === peer) applyInput(1, m); });
  } else {
    net.on('st', (s, from) => {
      if (!peer) { peer = from; connected = true; $('lobby').classList.add('hide'); }
      if (from !== peer) return;
      onSnapshot(s);
    });
  }
  net.onLeave(id => {
    if (id !== peer) return;
    connected = false; S = null; snaps = [];
    $('over').classList.add('hide');
    $('lobby').classList.remove('hide');
    $('hosting').classList.add('hide');
    setStatus('Opponent disconnected. Reload to play again.');
  });
}

const genCode = () => Array.from(crypto.getRandomValues(new Uint8Array(5)), b => 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'[b % 31]).join('');

$('create').onclick = () => start(genCode(), true);
$('join').onclick = () => {
  const c = $('joinCode').value.trim().toUpperCase();
  if (c.length < 3) return setStatus('Enter the code from your opponent.');
  history.replaceState(null, '', '#' + c);
  start(c, false);
};
$('joinCode').onkeydown = e => { if (e.key === 'Enter') $('join').click(); e.stopPropagation(); };
$('copy').onclick = async () => {
  try { await navigator.clipboard.writeText(location.href); $('copy').textContent = 'Copied!'; }
  catch { $('copy').textContent = location.href; }
};
$('rematch').onclick = () => sendInput({ t: 'rematch' });
$('menuBtn').onclick = () => { history.replaceState(null, '', location.pathname + location.search); location.reload(); };
for (const el of document.querySelectorAll('[data-bot]')) el.onclick = () => startBot(el.dataset.bot);
if (location.hash.length > 1) {
  $('joinCode').value = location.hash.slice(1).toUpperCase();
  $('join').click();
}

// ───────────────────────── View (interpolated on guest) ─────────────────────────

const lerp = (a, b, t) => a + (b - a) * t;

function onSnapshot(s) {
  const now = performance.now() / 1000, off = now - s.t;
  // Clock offset tracks the fastest deliveries; lateness beyond it is jitter.
  net_.off = net_.off == null ? off : Math.min(off, net_.off + 0.0005);
  net_.jit = lerp(net_.jit, off - net_.off, 0.1);
  net_.cnt++;
  if (now - net_.cntT >= 1) { net_.rate = net_.cnt; net_.cnt = 0; net_.cntT = now; }
  if (s.pg && s.pg !== net_.lastPg) { net_.lastPg = s.pg; net_.rtt = performance.now() - s.pg; }
  snaps.push(s);
  if (snaps.length > 40) snaps.shift();
}

// Guest: render slightly in the past, interpolating between buffered snapshots
// so uneven packet arrival does not show up as stutter.
function getView(dt = 0) {
  if (isHost) return S;
  const n = snaps.length;
  if (!n) return null;
  const want = clamp(0.04 + net_.jit * 2.5, 0.05, 0.25);
  net_.delay = lerp(net_.delay, want, Math.min(1, dt * 2));
  const rt = performance.now() / 1000 - net_.off - net_.delay;
  let i = n - 1;
  while (i > 0 && snaps[i - 1].t > rt) i--;
  const b = snaps[i], a = snaps[i - 1];
  let v = b;
  if (a && b.t > a.t && rt < b.t) {
    const f = clamp((rt - a.t) / (b.t - a.t), 0, 1);
    const prevPr = new Map(a.pr.map(q => [q.id, q]));
    v = {
      ...b,
      p: b.p.map((p, k) => {
        const q = a.p[k];
        // Big jumps (blink, respawn) should snap, not glide.
        return Math.hypot(p.x - q.x, p.y - q.y) > 120 ? p : { ...p, x: lerp(q.x, p.x, f), y: lerp(q.y, p.y, f) };
      }),
      pr: b.pr.map(o => {
        const q = prevPr.get(o.id);
        return q ? { ...o, x: lerp(q.x, o.x, f), y: lerp(q.y, o.y, f) } : o;
      }),
    };
  }
  return predictSelf(v, dt);
}

function predictSelf(v, dt) {
  const srv = snaps[snaps.length - 1].p[me], mine = v.p[me];
  if (v.ph !== 'fight' || !pred.on) { pred.on = false; return v; }
  const err = Math.hypot(srv.x - pred.x, srv.y - pred.y);
  if (err > 170) { pred.on = false; return v; }          // server disagrees: trust it
  if (pred.mv) {
    if (moveToward(pred, pred.tx, pred.ty, SPEED * (srv.slow > 0 ? 0.5 : 1) * dt)) { pred.mv = false; pred.hold = 0.7; }
  } else {
    // Arrived: wait for the server to catch up, then hand control back.
    pred.hold -= dt;
    if (err < 5 || pred.hold <= 0) { pred.on = false; return v; }
  }
  const p = v.p.slice();
  p[me] = { ...mine, x: pred.x, y: pred.y, face: pred.face };
  return { ...v, p };
}

// ───────────────────────── Effects ─────────────────────────

const parts = [], rings = [], texts = [];
let shake = 0;

function burst(x, y, color, n, spd, life = 0.5, size = 3) {
  for (let i = 0; i < n; i++) {
    const a = Math.random() * Math.PI * 2, s = spd * (0.3 + Math.random() * 0.7);
    parts.push({ x, y, vx: Math.cos(a) * s, vy: Math.sin(a) * s, life, max: life, color, size: size * (0.6 + Math.random() * 0.8) });
  }
}

function handleEvent(e) {
  if (e.k === 'hit') {
    burst(e.x, e.y, COLORS[e.c], 10, 180);
    texts.push({ x: e.x, y: e.y - 20, t: '-' + e.a, life: 0.8, color: e.c === me ? '#ff6b6b' : '#ffe08a' });
    if (e.c === me) shake = Math.max(shake, 5);
  } else if (e.k === 'puff') {
    burst(e.x, e.y, e.s === 'bolt' ? SKILLS[0].color : COLORS[e.c], 6, 110, 0.3, 2);
  } else if (e.k === 'blink') {
    burst(e.x, e.y, SKILLS[1].color, 14, 160, 0.4);
    burst(e.x2, e.y2, SKILLS[1].color, 14, 160, 0.4);
    rings.push({ x: e.x2, y: e.y2, r: 34, life: 0.35, max: 0.35, color: SKILLS[1].color });
  } else if (e.k === 'frost') {
    burst(e.x, e.y, SKILLS[2].color, 26, 260, 0.5);
    rings.push({ x: e.x, y: e.y, r: e.r, life: 0.45, max: 0.45, color: SKILLS[2].color });
  } else if (e.k === 'meteor') {
    burst(e.x, e.y, SKILLS[3].color, 40, 380, 0.7, 4);
    burst(e.x, e.y, '#ffd27a', 20, 240, 0.6, 3);
    rings.push({ x: e.x, y: e.y, r: e.r, life: 0.6, max: 0.6, color: '#ffb36b' });
    shake = Math.max(shake, 12);
  } else if (e.k === 'death') {
    burst(e.x, e.y, COLORS[e.c], 50, 320, 0.9, 4);
    rings.push({ x: e.x, y: e.y, r: 90, life: 0.6, max: 0.6, color: COLORS[e.c] });
    shake = Math.max(shake, 10);
  }
}

// ───────────────────────── Rendering ─────────────────────────

const cv = $('cv'), ctx = cv.getContext('2d');
let scale = 1;
function resize() {
  scale = Math.min(innerWidth / W, (innerHeight - 130) / H) * 0.98;
  const dpr = devicePixelRatio || 1;
  cv.style.width = W * scale + 'px'; cv.style.height = H * scale + 'px';
  cv.width = Math.round(W * scale * dpr); cv.height = Math.round(H * scale * dpr);
}
addEventListener('resize', resize); resize();

function drawArena() {
  ctx.fillStyle = '#12151f'; ctx.fillRect(0, 0, W, H);
  ctx.strokeStyle = '#1b2030'; ctx.lineWidth = 1; ctx.beginPath();
  for (let x = 0; x <= W; x += 50) { ctx.moveTo(x, 0); ctx.lineTo(x, H); }
  for (let y = 0; y <= H; y += 50) { ctx.moveTo(0, y); ctx.lineTo(W, y); }
  ctx.stroke();
  for (const b of OBS) {
    ctx.fillStyle = '#0008'; ctx.fillRect(b.x + 5, b.y + 7, b.w, b.h);
    ctx.fillStyle = '#39415c'; ctx.fillRect(b.x, b.y, b.w, b.h);
    ctx.fillStyle = '#4b5578'; ctx.fillRect(b.x, b.y, b.w, 6);
    ctx.strokeStyle = '#232838'; ctx.lineWidth = 2; ctx.strokeRect(b.x, b.y, b.w, b.h);
  }
}

function drawHero(p, i, t) {
  const c = COLORS[i];
  if (p.hp <= 0) return;
  ctx.fillStyle = '#0007'; ctx.beginPath(); ctx.ellipse(p.x, p.y + 12, PR, PR * 0.55, 0, 0, 7); ctx.fill();
  if (i === me) { ctx.strokeStyle = '#ffffff55'; ctx.lineWidth = 2; ctx.beginPath(); ctx.arc(p.x, p.y, PR + 6 + Math.sin(t * 4) * 1.5, 0, 7); ctx.stroke(); }
  ctx.shadowColor = c; ctx.shadowBlur = 16;
  ctx.fillStyle = c; ctx.beginPath(); ctx.arc(p.x, p.y, PR, 0, 7); ctx.fill();
  ctx.shadowBlur = 0;
  ctx.fillStyle = '#0b0d14'; ctx.beginPath(); ctx.arc(p.x + Math.cos(p.face) * 9, p.y + Math.sin(p.face) * 9, 6, 0, 7); ctx.fill();
  if (p.slow > 0) { ctx.strokeStyle = SKILLS[2].color; ctx.lineWidth = 3; ctx.setLineDash([5, 5]); ctx.beginPath(); ctx.arc(p.x, p.y, PR + 3, 0, 7); ctx.stroke(); ctx.setLineDash([]); }
  const bw = 56, bx = p.x - bw / 2, by = p.y - PR - 18;
  ctx.fillStyle = '#000a'; ctx.fillRect(bx - 1, by - 1, bw + 2, 8);
  ctx.fillStyle = i === me ? '#5fe08a' : '#ff5d5d'; ctx.fillRect(bx, by, bw * p.hp / MAX_HP, 6);
  ctx.fillStyle = '#fff'; ctx.font = '600 10px system-ui'; ctx.textAlign = 'center';
  ctx.fillText(i === me ? 'YOU' : bot ? 'BOT' : 'ENEMY', p.x, by - 5);
}

function centerText(txt, sub, color = '#fff') {
  ctx.textAlign = 'center';
  ctx.fillStyle = '#000a'; ctx.fillRect(0, H / 2 - 80, W, 130);
  ctx.fillStyle = color; ctx.font = '800 64px system-ui'; ctx.fillText(txt, W / 2, H / 2);
  if (sub) { ctx.fillStyle = '#ffffffaa'; ctx.font = '500 18px system-ui'; ctx.fillText(sub, W / 2, H / 2 + 32); }
}

function render(v, dt, t) {
  const dpr = devicePixelRatio || 1;
  ctx.setTransform(scale * dpr, 0, 0, scale * dpr, 0, 0);
  shake = Math.max(0, shake - dt * 30);
  ctx.translate((Math.random() - 0.5) * shake, (Math.random() - 0.5) * shake);
  drawArena();
  if (!v) return;

  for (const z of v.z) {
    const c = z.k === 'frost' ? SKILLS[2].color : SKILLS[3].color, f = 1 - clamp(z.d / z.tot, 0, 1);
    ctx.fillStyle = c + '22'; ctx.beginPath(); ctx.arc(z.x, z.y, z.r, 0, 7); ctx.fill();
    ctx.fillStyle = c + '44'; ctx.beginPath(); ctx.arc(z.x, z.y, z.r * f, 0, 7); ctx.fill();
    ctx.strokeStyle = c; ctx.lineWidth = 2; ctx.beginPath(); ctx.arc(z.x, z.y, z.r, 0, 7); ctx.stroke();
  }

  v.p.forEach((p, i) => drawHero(p, i, t));

  for (const b of v.pr) {
    const c = b.k === 'bolt' ? SKILLS[0].color : COLORS[b.o], r = b.k === 'bolt' ? 9 : 5;
    ctx.shadowColor = c; ctx.shadowBlur = 18; ctx.fillStyle = c;
    ctx.beginPath(); ctx.arc(b.x, b.y, r, 0, 7); ctx.fill();
    ctx.shadowBlur = 0; ctx.fillStyle = '#fff'; ctx.beginPath(); ctx.arc(b.x, b.y, r * 0.45, 0, 7); ctx.fill();
    if (b.k === 'bolt' && Math.random() < 0.7) parts.push({ x: b.x, y: b.y, vx: 0, vy: 0, life: 0.25, max: 0.25, color: c, size: 4 });
  }

  for (let i = parts.length - 1; i >= 0; i--) {
    const p = parts[i]; p.life -= dt;
    if (p.life <= 0) { parts.splice(i, 1); continue; }
    p.x += p.vx * dt; p.y += p.vy * dt; p.vx *= 0.94; p.vy *= 0.94;
    ctx.globalAlpha = p.life / p.max; ctx.fillStyle = p.color;
    ctx.beginPath(); ctx.arc(p.x, p.y, p.size, 0, 7); ctx.fill();
  }
  for (let i = rings.length - 1; i >= 0; i--) {
    const r = rings[i]; r.life -= dt;
    if (r.life <= 0) { rings.splice(i, 1); continue; }
    const f = r.life / r.max;
    ctx.globalAlpha = f; ctx.strokeStyle = r.color; ctx.lineWidth = 6 * f + 1;
    ctx.beginPath(); ctx.arc(r.x, r.y, r.r * (1.15 - f * 0.15), 0, 7); ctx.stroke();
  }
  ctx.font = '700 16px system-ui'; ctx.textAlign = 'center';
  for (let i = texts.length - 1; i >= 0; i--) {
    const x = texts[i]; x.life -= dt;
    if (x.life <= 0) { texts.splice(i, 1); continue; }
    x.y -= 40 * dt; ctx.globalAlpha = clamp(x.life * 2, 0, 1); ctx.fillStyle = x.color; ctx.fillText(x.t, x.x, x.y);
  }
  ctx.globalAlpha = 1;

  // Score
  ctx.font = '800 26px system-ui'; ctx.textAlign = 'center';
  ctx.fillStyle = COLORS[0]; ctx.fillText(v.sc[0], W / 2 - 34, 36);
  ctx.fillStyle = '#ffffff66'; ctx.fillText(':', W / 2, 34);
  ctx.fillStyle = COLORS[1]; ctx.fillText(v.sc[1], W / 2 + 34, 36);
  ctx.font = '500 11px system-ui'; ctx.fillStyle = '#ffffff66'; ctx.fillText(`first to ${WIN_SCORE}`, W / 2, 52);

  ctx.font = '500 11px ui-monospace, monospace'; ctx.textAlign = 'left'; ctx.fillStyle = '#ffffff77';
  const ms = net_.rtt == null ? '…' : Math.round(net_.rtt) + 'ms';
  ctx.fillText(bot ? `vs bot · ${bot.level}` : isHost ? `ping ${ms} · host` : `ping ${ms} · ${net_.rate} upd/s · jitter ${Math.round(net_.jit * 1000)}ms · buffer ${Math.round(net_.delay * 1000)}ms`, 12, 20);

  if (v.ph === 'count') centerText(Math.ceil(v.pt) || 'FIGHT', 'Get ready');
  else if (v.ph === 'end') centerText(v.w === me ? 'ROUND WON' : 'ROUND LOST', null, v.w === me ? '#5fe08a' : '#ff6b6b');
  else if (v.ph === 'match') centerText(v.w === me ? 'VICTORY' : 'DEFEAT', `${v.sc[0]} : ${v.sc[1]}`, v.w === me ? '#5fe08a' : '#ff6b6b');
}

// ───────────────────────── Skill bar ─────────────────────────

const bar = $('bar');
const skEls = SKILLS.map(sk => {
  const el = document.createElement('div');
  el.className = 'sk'; el.style.setProperty('--c', sk.color);
  el.title = `${sk.name} — ${sk.cd}s cooldown`;
  el.innerHTML = `<b style="color:${sk.color}">${sk.key}</b><span>${sk.name}</span><div class="cdo"></div><div class="cdt"></div>`;
  bar.appendChild(el);
  return { el, o: el.querySelector('.cdo'), t: el.querySelector('.cdt') };
});

function updateBar(v) {
  const cds = v?.p[me]?.cd;
  skEls.forEach((s, i) => {
    const cd = cds ? cds[i] : 0;
    s.o.style.height = (cd / SKILLS[i].cd * 100) + '%';
    s.t.textContent = cd > 0 ? (cd < 1 ? cd.toFixed(1) : Math.ceil(cd)) : '';
    s.el.classList.toggle('ready', cd <= 0);
  });
}

// ───────────────────────── Input ─────────────────────────

function toWorld(e) {
  const r = cv.getBoundingClientRect();
  return { x: (e.clientX - r.left) / scale, y: (e.clientY - r.top) / scale };
}
cv.addEventListener('mousemove', e => Object.assign(mouse, toWorld(e)));
cv.addEventListener('contextmenu', e => e.preventDefault());
cv.addEventListener('mousedown', e => {
  e.preventDefault();
  const m = toWorld(e); Object.assign(mouse, m);
  const v = getView(), en = v?.p[1 - me];
  if (en && Math.hypot(en.x - m.x, en.y - m.y) < PR + 14) sendInput({ t: 'attack' });
  else {
    sendInput({ t: 'move', x: Math.round(m.x), y: Math.round(m.y) });
    rings.push({ x: m.x, y: m.y, r: 14, life: 0.3, max: 0.3, color: '#7dffa8' });
  }
});
addEventListener('keydown', e => {
  if (e.repeat || e.metaKey || e.ctrlKey) return;
  const k = e.key.toUpperCase(), i = 'QWER'.indexOf(k);
  if (i >= 0 && k.length === 1) sendInput({ t: 'cast', i, x: Math.round(mouse.x), y: Math.round(mouse.y) });
  else if (k === 'S') sendInput({ t: 'stop' });
  else if (k === 'A') sendInput({ t: 'attack' });
});

// ───────────────────────── Main loop ─────────────────────────

let last = performance.now(), lastSim = performance.now(), acc = 0, sendAcc = 0, pingAcc = 0;
const TICK = 1 / 60;

function hostTick(now) {
  const dt = Math.min(0.25, (now - lastSim) / 1000); lastSim = now;
  if (!(isHost && connected && S)) return;
  acc += dt;
  while (acc >= TICK) { if (bot) botThink(TICK); step(TICK); acc -= TICK; }
  sendAcc += dt;
  if (sendAcc >= 1 / 30) { sendAcc %= 1 / 30; if (peer) net.send('st', snapshot(), peer); }
}

// Browsers freeze requestAnimationFrame and throttle timers in hidden tabs, which
// would stall the match for the guest. Worker timers keep ticking, so the host
// simulation is driven from one whenever the tab is not visible.
try {
  const w = new Worker(URL.createObjectURL(new Blob(['setInterval(()=>postMessage(0),16)'], { type: 'text/javascript' })));
  w.onmessage = () => { if (document.hidden && !bot) hostTick(performance.now()); };
} catch {}

function frame(now) {
  const dt = Math.min(0.1, (now - last) / 1000); last = now;
  hostTick(now);
  if (!isHost && connected) {
    pingAcc += dt;
    if (pingAcc >= 1) { pingAcc = 0; net.send('in', { t: 'ping', c: performance.now(), rtt: net_.rtt }, peer); }
  }
  const v = getView(dt);
  if (v) {
    for (const e of v.ev) if (e.id > lastEv) { lastEv = e.id; handleEvent(e); }
    $('over').classList.toggle('hide', v.ph !== 'match');
  }
  render(v, dt, now / 1000);
  updateBar(v);
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

// Test hook (used by automated checks only).
window.__game = { get state() { return getView(); }, get connected() { return connected; }, get net() { return { ...net_ }; }, sendInput };
