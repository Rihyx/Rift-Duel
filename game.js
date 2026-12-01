// Rift Duel — 1v1 arena, host-authoritative over a WebRTC data channel.
// Host simulates the whole game and streams snapshots; guest sends inputs.

const W = 1200, H = 760, PR = 18;
const MAX_HP = 150, SPEED = 260, WIN_SCORE = 3;
const ATK = { range: 230, cd: 0.8, dmg: 7, speed: 620 };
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
// aggro: how much of the time it presses the attack instead of dawdling · ult: chance to
// use Meteor when it could
const BOT_LEVELS = {
  easy: { react: 0.9, aim: 0.7, dodge: 0.08, gap: [2.6, 4.6], lead: 0, aggro: 0.3, ult: 0.25 },
  normal: { react: 0.28, aim: 0.1, dodge: 0.65, gap: [0.5, 1.1], lead: 0.8, aggro: 0.9, ult: 1 },
  hard: { react: 0.13, aim: 0.03, dodge: 0.92, gap: [0.2, 0.5], lead: 1, aggro: 1, ult: 1 },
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
    if (b.cd[3] <= 0 && d < SKILLS[3].range + 60 && (e.slow > 0.7 || Math.random() < 0.2) && Math.random() < bot.ult) cast = { i: 3, ...aimAt(1.0, 260) };
    else if (b.cd[2] <= 0 && d < SKILLS[2].range + 40) cast = { i: 2, ...aimAt(0.45, 220) };
    else if (b.cd[0] <= 0 && los && d < 640) cast = { i: 0, ...aimAt(d / SKILLS[0].speed, d * 1.2) };
    else if (b.cd[1] <= 0 && b.hp < 40 && e.hp > b.hp && d < 220) cast = { i: 1, x: b.x - (e.x - b.x), y: b.y - (e.y - b.y) };
    else if (b.cd[1] <= 0 && d > 430 && e.hp < 45 && los) cast = { i: 1, x: e.x, y: e.y };
    if (cast) { act({ t: 'cast', ...cast }); bot.castT = rnd(...bot.gap); }
    else bot.castT = 0.1;
  }

  // 4. Positioning: attack when it has a shot, flank when blocked, strafe now and then.
  if (bot.moveT > 0) return;
  if (Math.random() > bot.aggro) {
    // Lose focus for a moment: stand around or drift somewhere nearby.
    if (Math.random() < 0.5) act({ t: 'stop' });
    else moveTo(b.x + rnd(-160, 160), b.y + rnd(-160, 160));
    bot.moveT = rnd(0.9, 1.8);
  } else if (!los) {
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

const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
const PAL = [
  { name: 'Tidecaller', base: '#35c9c0', dark: '#14605c', deep: '#0c3b39', light: '#a5fff4' },
  { name: 'Emberwright', base: '#f08436', dark: '#8f3f12', deep: '#52230a', light: '#ffd596' },
];
const parts = [], rings = [], texts = [], decals = [], beams = [];
const heroAnim = [0, 1].map(() => ({ init: false, face: 0, walk: 0, mv: 0, lx: 0, ly: 0, flash: 0, hit: 0, pcd: [0, 0, 0, 0] }));
let shake = 0;
const addShake = n => { if (!reduceMotion) shake = Math.max(shake, n); };

function burst(x, y, color, n, spd, life = 0.5, size = 3, opt = {}) {
  for (let i = 0; i < n; i++) {
    const a = Math.random() * Math.PI * 2, s = spd * (0.3 + Math.random() * 0.7);
    parts.push({
      x, y, vx: Math.cos(a) * s, vy: Math.sin(a) * s, life: life * (0.6 + Math.random() * 0.6), max: life, color,
      size: size * (0.6 + Math.random() * 0.8), add: opt.add ?? true, shard: opt.shard, rot: a,
    });
  }
}

function handleEvent(e) {
  if (e.k === 'hit') {
    burst(e.x, e.y, PAL[e.c].light, 12, 200, 0.45, 2.6);
    texts.push({ x: e.x, y: e.y - 26, t: '-' + e.a, life: 0.9, color: e.c === me ? '#ff8f7a' : '#f3dc92' });
    heroAnim[e.c].hit = 1;
    if (e.c === me) addShake(5);
  } else if (e.k === 'puff') {
    burst(e.x, e.y, e.s === 'bolt' ? '#ffb347' : PAL[e.c].light, e.s === 'bolt' ? 12 : 6, 130, 0.35, 2.2);
    if (e.s === 'bolt') burst(e.x, e.y, '#3a3f3d', 5, 90, 0.5, 3, { add: false });
  } else if (e.k === 'blink') {
    const c = '#b9a2ff';
    burst(e.x, e.y, c, 16, 150, 0.45, 2.4);
    burst(e.x2, e.y2, c, 18, 190, 0.45, 2.4);
    beams.push({ x: e.x, y: e.y, x2: e.x2, y2: e.y2, life: 0.32, max: 0.32, color: c, c: e.c });
    rings.push({ x: e.x2, y: e.y2, r: 36, life: 0.4, max: 0.4, color: c });
  } else if (e.k === 'frost') {
    burst(e.x, e.y, '#d9f6ff', 30, 300, 0.6, 5, { shard: true });
    burst(e.x, e.y, '#7fdfff', 20, 200, 0.5, 2.5);
    rings.push({ x: e.x, y: e.y, r: e.r, life: 0.5, max: 0.5, color: '#bff0ff' });
    decals.push({ k: 'frost', x: e.x, y: e.y, r: e.r, life: 3.5, max: 3.5, rays: Array.from({ length: 14 }, () => [Math.random() * 6.28, 0.5 + Math.random() * 0.5]) });
  } else if (e.k === 'meteor') {
    burst(e.x, e.y, '#ff7a2a', 46, 420, 0.8, 4);
    burst(e.x, e.y, '#ffe29a', 24, 260, 0.6, 3);
    burst(e.x, e.y, '#2e2622', 16, 240, 0.9, 5, { add: false });
    rings.push({ x: e.x, y: e.y, r: e.r, life: 0.6, max: 0.6, color: '#ffc27a' });
    rings.push({ x: e.x, y: e.y, r: e.r * 0.6, life: 0.4, max: 0.4, color: '#fff3c9' });
    decals.push({ k: 'scorch', x: e.x, y: e.y, r: e.r, life: 9, max: 9, rays: Array.from({ length: 11 }, () => [Math.random() * 6.28, 0.35 + Math.random() * 0.55]) });
    addShake(13);
  } else if (e.k === 'death') {
    burst(e.x, e.y, PAL[e.c].base, 50, 340, 1, 4);
    burst(e.x, e.y, PAL[e.c].light, 24, 180, 1.2, 2.5);
    rings.push({ x: e.x, y: e.y, r: 95, life: 0.7, max: 0.7, color: PAL[e.c].light });
    addShake(10);
  }
}

// ───────────────────────── Rendering: static art ─────────────────────────

const cv = $('cv'), ctx = cv.getContext('2d');
const M = 40, VW = W + 2 * M, VH = H + 2 * M;   // the arena is framed by a stone rim
const RS = 2;                                    // pre-rendered art resolution
const HS = 1.25;                                 // mages are drawn a little larger than their hitbox
const RAISE = 18;                                // how tall walls stand above the floor
let scale = 1;

function resize() {
  scale = Math.max(0.2, Math.min(innerWidth / VW, (innerHeight - 190) / VH) * 0.985);
  const dpr = devicePixelRatio || 1;
  cv.style.width = VW * scale + 'px'; cv.style.height = VH * scale + 'px';
  cv.width = Math.round(VW * scale * dpr); cv.height = Math.round(VH * scale * dpr);
  $('hud').style.width = VW * scale + 'px';
}
addEventListener('resize', resize); resize();

function mulberry(a) {
  return () => {
    a |= 0; a = a + 0x6D2B79F5 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}
function mkCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = Math.ceil(w * RS); c.height = Math.ceil(h * RS);
  const g = c.getContext('2d'); g.scale(RS, RS);
  return [c, g];
}

function mossPatch(g, R, x, y, n, spread) {
  for (let k = 0; k < n; k++) {
    const a = R() * 6.28, d = R() * R() * spread;
    g.fillStyle = ['#44602f', '#5d7d3b', '#36502a', '#7a9a4a'][R() * 4 | 0];
    g.globalAlpha = 0.35 + R() * 0.45;
    g.beginPath(); g.arc(x + Math.cos(a) * d, y + Math.sin(a) * d * 0.8, 1.5 + R() * 4.5, 0, 7); g.fill();
  }
  g.globalAlpha = 1;
}
function crack(g, R, x, y, len, a) {
  g.beginPath(); g.moveTo(x, y);
  for (let k = 0; k < 5; k++) { a += (R() - 0.5) * 1.3; x += Math.cos(a) * len / 5; y += Math.sin(a) * len / 5; g.lineTo(x, y); }
  g.strokeStyle = 'rgba(0,0,0,.5)'; g.lineWidth = 1.3; g.stroke();
  g.save(); g.translate(0.8, 0.8); g.strokeStyle = 'rgba(255,255,255,.05)'; g.lineWidth = 1; g.stroke(); g.restore();
}
const perimeterPoint = (R, b, out) => {
  const s = R() * 4 | 0, u = R();
  return s === 0 ? [b.x + u * b.w, b.y - out] : s === 1 ? [b.x + u * b.w, b.y + b.h + out]
    : s === 2 ? [b.x - out, b.y + u * b.h] : [b.x + b.w + out, b.y + u * b.h];
};

const BRAZIERS = [[-19, -19], [W + 19, -19], [-19, H + 19], [W + 19, H + 19]];

const [floorCv] = (() => {
  const made = mkCanvas(VW, VH), g = made[1], R = mulberry(7), rr = (a, b) => a + R() * (b - a);

  // Rim of rough-cut blocks around the courtyard.
  g.fillStyle = '#0d1212'; g.fillRect(0, 0, VW, VH);
  const T = M - 6;
  const block = (x, y, w, h) => {
    g.fillStyle = `hsl(${rr(160, 185)} ${rr(6, 11)}% ${rr(17, 23)}%)`; g.fillRect(x + 1, y + 1, w - 2, h - 2);
    g.fillStyle = 'rgba(255,255,255,.07)'; g.fillRect(x + 1, y + 1, w - 2, 2);
    g.fillStyle = 'rgba(0,0,0,.35)'; g.fillRect(x + 1, y + h - 3, w - 2, 2);
  };
  for (let x = 0; x < VW;) { const w = Math.min(rr(50, 84), VW - x); block(x, 0, w, T); block(x, VH - T, w, T); x += w; }
  for (let y = T; y < VH - T;) { const h = Math.min(rr(50, 84), VH - T - y); block(0, y, T, h); block(VW - T, y, T, h); y += h; }

  g.save(); g.translate(M, M);
  g.beginPath(); g.rect(0, 0, W, H); g.clip();

  // Flagstones.
  g.fillStyle = '#161d1d'; g.fillRect(0, 0, W, H);
  const rows = 13, th = H / rows;
  for (let r = 0; r < rows; r++) {
    for (let x = -rr(0, 60); x < W;) {
      const tw = rr(62, 104), y = r * th;
      g.fillStyle = `hsl(${rr(165, 190)} ${rr(5, 10)}% ${rr(21, 27)}%)`; g.fillRect(x + 1.5, y + 1.5, tw - 3, th - 3);
      g.fillStyle = 'rgba(255,255,255,.055)'; g.fillRect(x + 1.5, y + 1.5, tw - 3, 1.5); g.fillRect(x + 1.5, y + 1.5, 1.5, th - 3);
      g.fillStyle = 'rgba(0,0,0,.28)'; g.fillRect(x + 1.5, y + th - 3, tw - 3, 1.5); g.fillRect(x + tw - 3, y + 1.5, 1.5, th - 3);
      for (let k = 0; k < 7; k++) {
        g.fillStyle = R() < 0.5 ? 'rgba(255,255,255,.04)' : 'rgba(0,0,0,.14)';
        g.fillRect(x + rr(4, tw - 8), y + rr(4, th - 8), rr(1, 4), rr(1, 3));
      }
      if (R() < 0.16) crack(g, R, x + rr(4, tw - 4), y + rr(4, th - 4), rr(24, 60), R() * 6.28);
      x += tw;
    }
  }
  // Worn, dusty and damp patches so the floor is not uniform.
  for (let k = 0; k < 26; k++) {
    const x = rr(0, W), y = rr(0, H), r = rr(80, 240), gr = g.createRadialGradient(x, y, 0, x, y, r);
    gr.addColorStop(0, R() < 0.45 ? 'rgba(196,174,124,.07)' : 'rgba(0,0,0,.17)'); gr.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = gr; g.fillRect(x - r, y - r, r * 2, r * 2);
  }

  // Bronze rune circle set into the floor around the shrine.
  const cx = W / 2, cy = H / 2;
  g.strokeStyle = 'rgba(201,151,63,.6)';
  for (const [r, lw] of [[212, 3], [198, 1.2], [128, 2]]) { g.lineWidth = lw; g.beginPath(); g.arc(cx, cy, r, 0, 7); g.stroke(); }
  g.lineWidth = 1.4;
  for (let k = 0; k < 48; k++) {
    const a = k * Math.PI / 24; g.beginPath();
    g.moveTo(cx + Math.cos(a) * 198, cy + Math.sin(a) * 198); g.lineTo(cx + Math.cos(a) * 212, cy + Math.sin(a) * 212); g.stroke();
  }
  g.strokeStyle = 'rgba(201,151,63,.28)';
  for (let k = 0; k < 8; k++) {
    const a = k * Math.PI / 4 + Math.PI / 8; g.beginPath();
    g.moveTo(cx + Math.cos(a) * 128, cy + Math.sin(a) * 128); g.lineTo(cx + Math.cos(a) * 198, cy + Math.sin(a) * 198); g.stroke();
  }
  g.strokeStyle = 'rgba(214,170,90,.55)'; g.lineWidth = 1.6; g.lineCap = 'round';
  for (let k = 0; k < 16; k++) {
    const a = k * Math.PI / 8;
    g.save(); g.translate(cx + Math.cos(a) * 232, cy + Math.sin(a) * 232); g.rotate(a + Math.PI / 2);
    g.beginPath();
    for (let s = 0; s < 3; s++) { g.moveTo(rr(-5, 5), rr(-6, 6)); g.lineTo(rr(-5, 5), rr(-6, 6)); }
    g.stroke(); g.restore();
  }

  // Starting circles in each mage's colour.
  SPAWN.forEach((s, i) => {
    const gr = g.createRadialGradient(s.x, s.y, 0, s.x, s.y, 60);
    gr.addColorStop(0, PAL[i].base + '26'); gr.addColorStop(1, PAL[i].base + '00');
    g.fillStyle = gr; g.fillRect(s.x - 60, s.y - 60, 120, 120);
    g.strokeStyle = PAL[i].base; g.globalAlpha = 0.5;
    g.lineWidth = 2; g.beginPath(); g.arc(s.x, s.y, 48, 0, 7); g.stroke();
    g.lineWidth = 1; g.beginPath(); g.arc(s.x, s.y, 40, 0, 7); g.stroke();
    g.beginPath();
    for (let k = 0; k <= 8; k++) { const a = k * 3 * Math.PI / 4; g.lineTo(s.x + Math.cos(a) * 40, s.y + Math.sin(a) * 40); }
    g.stroke(); g.globalAlpha = 1;
  });

  // Moss and rubble gather along walls and the courtyard edge.
  for (const b of OBS) {
    for (let k = 0; k < 6; k++) { const [x, y] = perimeterPoint(R, b, 6); mossPatch(g, R, x, y, rr(12, 30) | 0, 26); }
    for (let k = 0; k < 5; k++) {
      const [x, y] = perimeterPoint(R, b, rr(8, 22)), s = rr(2.5, 6);
      g.fillStyle = 'rgba(0,0,0,.4)'; g.beginPath(); g.ellipse(x + 2, y + 2.5, s, s * 0.7, 0, 0, 7); g.fill();
      g.fillStyle = `hsl(170 6% ${rr(30, 40)}%)`; g.beginPath();
      for (let j = 0; j < 6; j++) { const a = j * 1.05 + rr(-0.3, 0.3), d = s * rr(0.7, 1.1); g.lineTo(x + Math.cos(a) * d, y + Math.sin(a) * d * 0.8); }
      g.fill();
    }
  }
  for (let k = 0; k < 26; k++) {
    const e = R() * 4 | 0, u = R();
    mossPatch(g, R, e < 2 ? u * W : e === 2 ? 4 : W - 4, e === 0 ? 4 : e === 1 ? H - 4 : u * H, rr(14, 34) | 0, 34);
  }

  // Shadows the walls cast on the floor.
  g.save(); g.shadowColor = 'rgba(0,0,0,.75)'; g.shadowBlur = 22 * RS; g.shadowOffsetX = 9 * RS; g.shadowOffsetY = 13 * RS; g.fillStyle = '#000';
  for (const b of OBS) g.fillRect(b.x + 4, b.y + 4, b.w - 8, b.h - 8);
  g.restore();

  // Shade under the rim and a vignette to pull the eye to the centre.
  for (const [x0, y0, x1, y1] of [[0, 0, 0, 30], [0, H, 0, H - 30], [0, 0, 30, 0], [W, 0, W - 30, 0]]) {
    const gr = g.createLinearGradient(x0, y0, x1, y1);
    gr.addColorStop(0, 'rgba(0,0,0,.6)'); gr.addColorStop(1, 'rgba(0,0,0,0)'); g.fillStyle = gr; g.fillRect(0, 0, W, H);
  }
  const vg = g.createRadialGradient(cx, cy, 260, cx, cy, 760);
  vg.addColorStop(0, 'rgba(0,0,0,0)'); vg.addColorStop(1, 'rgba(0,0,0,.5)'); g.fillStyle = vg; g.fillRect(0, 0, W, H);
  g.restore();

  // Brazier bowls sit on the rim corners; flames are drawn live.
  for (const [bx, by] of BRAZIERS) {
    const x = bx + M, y = by + M;
    g.fillStyle = 'rgba(0,0,0,.5)'; g.beginPath(); g.arc(x + 2, y + 3, 15, 0, 7); g.fill();
    g.fillStyle = '#3a2f22'; g.beginPath(); g.arc(x, y, 14, 0, 7); g.fill();
    g.strokeStyle = '#c9973f'; g.lineWidth = 2; g.stroke();
    g.fillStyle = '#140c07'; g.beginPath(); g.arc(x, y, 9.5, 0, 7); g.fill();
  }
  return made;
})();

// Each wall is drawn once into its own sprite: a brick top face raised above a darker front face.
const walls = OBS.map((b, i) => {
  const pad = 4, [c, g] = mkCanvas(b.w + pad * 2, b.h + RAISE + pad * 2), R = mulberry(100 + i), rr = (a, z) => a + R() * (z - a);
  g.translate(pad, pad);
  g.fillStyle = '#232b29'; g.fillRect(0, b.h, b.w, RAISE);
  g.strokeStyle = 'rgba(0,0,0,.45)'; g.lineWidth = 1.2; g.beginPath();
  for (let x = rr(14, 30); x < b.w - 6; x += rr(22, 38)) { g.moveTo(x, b.h); g.lineTo(x, b.h + RAISE); }
  g.stroke();
  const fg = g.createLinearGradient(0, b.h, 0, b.h + RAISE);
  fg.addColorStop(0, 'rgba(255,255,255,.05)'); fg.addColorStop(1, 'rgba(0,0,0,.5)'); g.fillStyle = fg; g.fillRect(0, b.h, b.w, RAISE);

  g.fillStyle = '#2f3836'; g.fillRect(0, 0, b.w, b.h);
  const rows = Math.max(2, Math.round(b.h / 24)), bh = b.h / rows;
  for (let r = 0; r < rows; r++) {
    for (let x = r % 2 ? -rr(8, 22) : 0; x < b.w;) {
      const bw = rr(26, 46), x0 = Math.max(0, x), x1 = Math.min(b.w, x + bw);
      if (x1 - x0 > 3) {
        g.fillStyle = `hsl(${rr(160, 180)} ${rr(5, 9)}% ${rr(33, 41)}%)`; g.fillRect(x0 + 1, r * bh + 1, x1 - x0 - 2, bh - 2);
        g.fillStyle = 'rgba(255,255,255,.09)'; g.fillRect(x0 + 1, r * bh + 1, x1 - x0 - 2, 1.5);
        g.fillStyle = 'rgba(0,0,0,.22)'; g.fillRect(x0 + 1, r * bh + bh - 2.5, x1 - x0 - 2, 1.5);
      }
      x += bw;
    }
  }
  for (let k = 0; k < 2; k++) crack(g, R, rr(6, b.w - 6), rr(6, b.h - 6), rr(18, 44), R() * 6.28);
  for (let k = 0; k < 3; k++) mossPatch(g, R, R() < 0.5 ? rr(0, 12) : b.w - rr(0, 12), rr(0, b.h), rr(8, 18) | 0, 14);
  if (i === 0) {
    // The shrine: a bronze-bound plinth for the rift crystal.
    g.strokeStyle = '#c9973f'; g.lineWidth = 2.5; g.strokeRect(13, 13, b.w - 26, b.h - 26);
    g.lineWidth = 1; g.strokeRect(19, 19, b.w - 38, b.h - 38);
    g.fillStyle = '#e2b866';
    for (const [x, y] of [[13, 13], [b.w - 13, 13], [13, b.h - 13], [b.w - 13, b.h - 13]]) { g.beginPath(); g.arc(x, y, 4, 0, 7); g.fill(); }
    g.fillStyle = 'rgba(0,0,0,.45)'; g.beginPath(); g.ellipse(b.w / 2, b.h / 2 + 4, 20, 12, 0, 0, 7); g.fill();
  }
  g.fillStyle = 'rgba(255,255,255,.12)'; g.fillRect(0, 0, b.w, 2); g.fillRect(0, 0, 2, b.h);
  g.strokeStyle = 'rgba(0,0,0,.6)'; g.lineWidth = 1.5; g.strokeRect(0, 0, b.w, b.h + RAISE);
  return { b, c, pad, sortY: b.y + b.h, shrine: i === 0 };
});

const motes = Array.from({ length: 38 }, () => ({ x: Math.random() * W, y: Math.random() * H, vx: (Math.random() - 0.5) * 10, vy: -4 - Math.random() * 8, ph: Math.random() * 6 }));

// ───────────────────────── Rendering: live ─────────────────────────

function glow(x, y, r, color, a) {
  const g = ctx.createRadialGradient(x, y, 0, x, y, r);
  g.addColorStop(0, color); g.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.globalAlpha = a; ctx.fillStyle = g; ctx.fillRect(x - r, y - r, r * 2, r * 2); ctx.globalAlpha = 1;
}

function drawDecal(d, dt) {
  d.life -= dt;
  const a = clamp(d.life / 2, 0, 1), age = d.max - d.life;
  if (d.k === 'scorch') {
    const g = ctx.createRadialGradient(d.x, d.y, 0, d.x, d.y, d.r);
    g.addColorStop(0, `rgba(0,0,0,${0.62 * a})`); g.addColorStop(0.6, `rgba(8,4,2,${0.4 * a})`); g.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g; ctx.beginPath(); ctx.arc(d.x, d.y, d.r, 0, 7); ctx.fill();
    const heat = clamp(1 - age / 3, 0, 1);
    if (heat > 0) {
      ctx.globalCompositeOperation = 'lighter'; ctx.strokeStyle = `rgba(255,${110 + heat * 90 | 0},40,${heat * 0.8})`; ctx.lineWidth = 2; ctx.beginPath();
      for (const [an, len] of d.rays) { ctx.moveTo(d.x + Math.cos(an) * 8, d.y + Math.sin(an) * 8); ctx.lineTo(d.x + Math.cos(an) * d.r * len, d.y + Math.sin(an) * d.r * len); }
      ctx.stroke(); ctx.globalCompositeOperation = 'source-over';
    }
  } else {
    const g = ctx.createRadialGradient(d.x, d.y, 0, d.x, d.y, d.r);
    g.addColorStop(0, `rgba(210,242,255,${0.26 * a})`); g.addColorStop(1, 'rgba(210,242,255,0)');
    ctx.fillStyle = g; ctx.beginPath(); ctx.arc(d.x, d.y, d.r, 0, 7); ctx.fill();
    ctx.strokeStyle = `rgba(235,250,255,${0.4 * a})`; ctx.lineWidth = 1.2; ctx.beginPath();
    for (const [an, len] of d.rays) { ctx.moveTo(d.x, d.y); ctx.lineTo(d.x + Math.cos(an) * d.r * len, d.y + Math.sin(an) * d.r * len); }
    ctx.stroke();
  }
}

function drawZone(z, t) {
  const f = 1 - clamp(z.d / z.tot, 0, 1), frost = z.k === 'frost', col = frost ? '127,223,255' : '255,104,64';
  ctx.fillStyle = `rgba(${col},.09)`; ctx.beginPath(); ctx.arc(z.x, z.y, z.r, 0, 7); ctx.fill();
  ctx.fillStyle = `rgba(${col},.16)`; ctx.beginPath(); ctx.arc(z.x, z.y, z.r * f, 0, 7); ctx.fill();
  ctx.strokeStyle = `rgba(${col},.95)`; ctx.lineWidth = 2.2; ctx.beginPath(); ctx.arc(z.x, z.y, z.r, 0, 7); ctx.stroke();
  // A dashed outer ring in the caster's colour shows whose spell it is.
  ctx.strokeStyle = PAL[z.o].base; ctx.globalAlpha = 0.7; ctx.lineWidth = 1.5; ctx.setLineDash([4, 9]);
  ctx.beginPath(); ctx.arc(z.x, z.y, z.r + 6, 0, 7); ctx.stroke(); ctx.setLineDash([]); ctx.globalAlpha = 1;
  ctx.save(); ctx.translate(z.x, z.y);
  if (frost) {
    ctx.rotate(t * 0.7); ctx.strokeStyle = 'rgba(225,246,255,.75)'; ctx.lineWidth = 2; ctx.lineCap = 'round'; ctx.beginPath();
    const L = z.r * 0.92 * f;
    for (let k = 0; k < 6; k++) {
      const a = k * Math.PI / 3, c = Math.cos(a), s = Math.sin(a);
      ctx.moveTo(0, 0); ctx.lineTo(c * L, s * L);
      for (const side of [-1, 1]) {
        const b = a + side * 0.7;
        ctx.moveTo(c * L * 0.6, s * L * 0.6); ctx.lineTo(c * L * 0.6 + Math.cos(b) * L * 0.22, s * L * 0.6 + Math.sin(b) * L * 0.22);
      }
    }
    ctx.stroke();
  } else {
    ctx.fillStyle = `rgba(0,0,0,${0.4 * f})`; ctx.beginPath(); ctx.ellipse(0, 0, z.r * 0.5 * f, z.r * 0.36 * f, 0, 0, 7); ctx.fill();
    ctx.rotate(-t * 0.9); ctx.strokeStyle = `rgba(${col},.7)`; ctx.lineWidth = 1.5; ctx.setLineDash([14, 10]);
    ctx.beginPath(); ctx.arc(0, 0, z.r * 0.7, 0, 7); ctx.stroke(); ctx.setLineDash([]);
    ctx.lineWidth = 2.5; ctx.beginPath();
    for (let k = 0; k < 8; k++) { const a = k * Math.PI / 4; ctx.moveTo(Math.cos(a) * z.r * 0.82, Math.sin(a) * z.r * 0.82); ctx.lineTo(Math.cos(a) * z.r * 0.95, Math.sin(a) * z.r * 0.95); }
    ctx.stroke();
  }
  ctx.restore();
}

// The meteor itself, falling in from the upper right as the timer runs down.
function drawMeteor(z, lights) {
  const f = 1 - clamp(z.d / z.tot, 0, 1), q = 1 - f * f, x = z.x + q * 240, y = z.y - q * 540, s = 13 + 11 * f;
  ctx.globalCompositeOperation = 'lighter';
  for (let k = 9; k >= 1; k--) {
    const u = k / 9;
    ctx.fillStyle = `rgba(255,${200 - u * 150 | 0},${60 - u * 50 | 0},${0.5 * (1 - u)})`;
    ctx.beginPath(); ctx.arc(x + u * 62, y - u * 140, s * (1.15 - u * 0.8), 0, 7); ctx.fill();
  }
  ctx.globalCompositeOperation = 'source-over';
  ctx.fillStyle = '#2f1a12'; ctx.beginPath(); ctx.arc(x, y, s * 0.78, 0, 7); ctx.fill();
  ctx.strokeStyle = '#ffc266'; ctx.lineWidth = 2.5; ctx.beginPath(); ctx.arc(x, y, s * 0.78, 1.2, 3.6); ctx.stroke();
  lights.push([x, y, 150, '#ff6a2a', 0.55], [z.x, z.y, z.r * 1.1, '#ff5a20', 0.3 * f]);
}

function drawCrystal(b, t, lights) {
  const x = b.x + b.w / 2, y = b.y + b.h / 2 - RAISE - 14 + Math.sin(t * 1.6) * 3;
  const g = ctx.createLinearGradient(x, y - 26, x, y + 22);
  g.addColorStop(0, '#f6efff'); g.addColorStop(0.45, '#a58bff'); g.addColorStop(1, '#4a3299');
  ctx.fillStyle = g; ctx.beginPath(); ctx.moveTo(x, y - 26); ctx.lineTo(x + 13, y - 2); ctx.lineTo(x, y + 22); ctx.lineTo(x - 13, y - 2); ctx.closePath(); ctx.fill();
  ctx.strokeStyle = 'rgba(255,255,255,.65)'; ctx.lineWidth = 1; ctx.beginPath();
  ctx.moveTo(x, y - 26); ctx.lineTo(x + 3, y - 2); ctx.lineTo(x, y + 22); ctx.moveTo(x - 13, y - 2); ctx.lineTo(x + 3, y - 2); ctx.lineTo(x + 13, y - 2); ctx.stroke();
  lights.push([x, y, 170, '#9a7dff', 0.34 + Math.sin(t * 1.6) * 0.07]);
}

function drawHero(p, i, t, dt, lights) {
  const a = heroAnim[i], c = PAL[i];
  if (!a.init) { a.init = true; a.face = p.face; a.lx = p.x; a.ly = p.y; }
  const dist = Math.hypot(p.x - a.lx, p.y - a.ly);
  a.lx = p.x; a.ly = p.y;
  if (dist < 60) a.walk += dist * 0.11;
  a.mv = lerp(a.mv, dist < 60 && dt > 0 && dist / dt > 25 ? 1 : 0, Math.min(1, dt * 10));
  const da = Math.atan2(Math.sin(p.face - a.face), Math.cos(p.face - a.face));
  a.face += da * Math.min(1, dt * 16);
  for (let k = 0; k < 4; k++) { if (p.cd[k] > a.pcd[k] + 0.5) a.flash = 1; a.pcd[k] = p.cd[k]; }
  a.flash = Math.max(0, a.flash - dt * 3); a.hit = Math.max(0, a.hit - dt * 5);
  if (p.hp <= 0) return;

  const sw = Math.sin(a.walk) * a.mv, idle = Math.sin(t * 2.2 + i * 2);
  ctx.save(); ctx.translate(p.x, p.y); ctx.scale(HS, HS);
  ctx.fillStyle = 'rgba(0,0,0,.45)'; ctx.beginPath(); ctx.ellipse(3, 9, 21, 12, 0, 0, 7); ctx.fill();
  if (i === me) {
    ctx.strokeStyle = c.base; ctx.globalAlpha = 0.85; ctx.lineWidth = 2; ctx.setLineDash([10, 7]); ctx.lineDashOffset = -t * 14;
    ctx.beginPath(); ctx.arc(0, 2, 27, 0, 7); ctx.stroke(); ctx.setLineDash([]); ctx.globalAlpha = 1;
  }
  if (p.slow > 0) {
    ctx.fillStyle = 'rgba(200,240,255,.85)';
    for (let k = 0; k < 7; k++) {
      const an = k * 0.9 + 0.3, x = Math.cos(an) * 22, y = Math.sin(an) * 20 + 3;
      ctx.beginPath(); ctx.moveTo(x, y - 6); ctx.lineTo(x + 3, y + 3); ctx.lineTo(x - 3, y + 3); ctx.fill();
    }
  }
  ctx.rotate(a.face);

  // Cape trailing behind, swaying with each step.
  ctx.fillStyle = c.deep; ctx.beginPath(); ctx.moveTo(-3, -12);
  ctx.bezierCurveTo(-16, -17, -29 + idle, -7 + sw * 5, -30 + idle * 1.5, sw * 7);
  ctx.bezierCurveTo(-29 + idle, 7 + sw * 5, -16, 17, -3, 12); ctx.closePath(); ctx.fill();
  ctx.strokeStyle = c.dark; ctx.lineWidth = 1.2; ctx.beginPath(); ctx.moveTo(-6, 0); ctx.quadraticCurveTo(-18, sw * 4, -27 + idle, sw * 6); ctx.stroke();

  // Robe.
  const body = ctx.createRadialGradient(2, -3, 2, 0, 0, 17);
  body.addColorStop(0, c.base); body.addColorStop(1, c.dark);
  ctx.fillStyle = body; ctx.beginPath(); ctx.ellipse(-1, 0, 14.5, 13.5, 0, 0, 7); ctx.fill();
  ctx.strokeStyle = c.light; ctx.globalAlpha = 0.45; ctx.lineWidth = 1.4; ctx.beginPath(); ctx.arc(-1, 0, 11.5, -1.1, 1.1); ctx.stroke(); ctx.globalAlpha = 1;

  // Free hand.
  ctx.fillStyle = c.dark; ctx.beginPath(); ctx.arc(7 + sw * 2.5, -12.5, 4.2, 0, 7); ctx.fill();

  // Staff and the hand holding it.
  const sx = -sw * 2.5, hx = 27 + sx, hy = 11.6;
  ctx.lineCap = 'round'; ctx.strokeStyle = '#4c331c'; ctx.lineWidth = 3.4; ctx.beginPath(); ctx.moveTo(-15 + sx, 16); ctx.lineTo(23 + sx, 12); ctx.stroke();
  ctx.strokeStyle = '#8a6238'; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(-14 + sx, 15.2); ctx.lineTo(22 + sx, 11.3); ctx.stroke();
  if (i === 0) {
    ctx.strokeStyle = '#d9ceb0'; ctx.lineWidth = 2.2; ctx.beginPath(); ctx.arc(hx, hy, 6, 0.9, 5.4); ctx.stroke();
  } else {
    ctx.strokeStyle = '#c9b38a'; ctx.lineWidth = 2; ctx.beginPath();
    for (const [x, y] of [[6, -6], [8, 0], [6, 6]]) { ctx.moveTo(hx - 5, hy); ctx.lineTo(hx + x, hy + y); }
    ctx.stroke();
  }
  ctx.fillStyle = c.light; ctx.beginPath(); ctx.arc(hx, hy, 3.3 + a.flash * 2.5, 0, 7); ctx.fill();
  ctx.fillStyle = '#fff'; ctx.beginPath(); ctx.arc(hx, hy, 1.4 + a.flash * 1.5, 0, 7); ctx.fill();
  ctx.fillStyle = c.dark; ctx.beginPath(); ctx.arc(9 + sx, 13.4, 4, 0, 7); ctx.fill();

  // Hood, with only a pair of eyes showing.
  ctx.fillStyle = c.dark; ctx.beginPath(); ctx.moveTo(-1, -9.5); ctx.quadraticCurveTo(-18, 0, -1, 9.5); ctx.fill();
  if (i === 1) {
    ctx.strokeStyle = '#ead9b5'; ctx.lineWidth = 3;
    for (const s of [-1, 1]) { ctx.beginPath(); ctx.moveTo(0, 9 * s); ctx.quadraticCurveTo(-7, 17 * s, -13, 13 * s); ctx.stroke(); }
  }
  const hood = ctx.createRadialGradient(0, -3, 1, 2, 0, 11);
  hood.addColorStop(0, c.light); hood.addColorStop(1, c.base);
  ctx.fillStyle = hood; ctx.beginPath(); ctx.arc(2, 0, 10, 0, 7); ctx.fill();
  ctx.fillStyle = '#091010'; ctx.beginPath(); ctx.ellipse(6.5, 0, 5.2, 6.4, 0, 0, 7); ctx.fill();
  ctx.fillStyle = c.light; ctx.shadowColor = c.light; ctx.shadowBlur = 6;
  ctx.beginPath(); ctx.arc(8.6, -2.6, 1.3, 0, 7); ctx.arc(8.6, 2.6, 1.3, 0, 7); ctx.fill(); ctx.shadowBlur = 0;
  if (i === 0) {
    ctx.fillStyle = '#eafffb'; ctx.beginPath(); ctx.moveTo(-1, 0); ctx.lineTo(-5, -2.6); ctx.lineTo(-10, 0); ctx.lineTo(-5, 2.6); ctx.fill();
  }
  if (a.hit > 0) {
    ctx.globalCompositeOperation = 'lighter'; ctx.globalAlpha = a.hit * 0.75; ctx.fillStyle = '#fff';
    ctx.beginPath(); ctx.arc(0, 0, 16, 0, 7); ctx.fill(); ctx.globalCompositeOperation = 'source-over'; ctx.globalAlpha = 1;
  }
  ctx.restore();

  const cf = Math.cos(a.face), sf = Math.sin(a.face);
  lights.push([p.x + (cf * hx - sf * hy) * HS, p.y + (sf * hx + cf * hy) * HS, 30 + a.flash * 46, c.base, 0.5 + a.flash * 0.4], [p.x, p.y, 70, c.base, 0.1]);
}

function drawHeroTag(p, i) {
  if (p.hp <= 0) return;
  const bw = 54, x = p.x - bw / 2, y = p.y - 50;
  ctx.fillStyle = 'rgba(6,10,10,.8)'; ctx.fillRect(x - 1.5, y - 1.5, bw + 3, 8);
  ctx.fillStyle = PAL[i].base; ctx.fillRect(x, y, bw * p.hp / MAX_HP, 5);
  ctx.fillStyle = 'rgba(255,255,255,.3)'; ctx.fillRect(x, y, bw * p.hp / MAX_HP, 1.5);
  ctx.font = '700 12px "Alegreya Sans", sans-serif'; ctx.textAlign = 'center'; ctx.fillStyle = '#e9e0c8';
  ctx.shadowColor = '#000'; ctx.shadowBlur = 4; ctx.fillText(i === me ? 'You' : bot ? 'Bot' : 'Rival', p.x, y - 5); ctx.shadowBlur = 0;
}

const prMem = new Map();
function drawProjectiles(v, lights) {
  const live = new Set();
  for (const b of v.pr) {
    live.add(b.id);
    let m = prMem.get(b.id);
    if (!m) prMem.set(b.id, m = { x: b.x, y: b.y, ang: 0, trail: [] });
    const dx = b.x - m.x, dy = b.y - m.y;
    if (dx * dx + dy * dy > 0.3) m.ang = Math.atan2(dy, dx);
    m.x = b.x; m.y = b.y; m.trail.push(b.x, b.y);
    const bolt = b.k === 'bolt';
    if (m.trail.length > (bolt ? 26 : 12)) m.trail.splice(0, 2);
    const n = m.trail.length / 2;
    ctx.globalCompositeOperation = 'lighter';
    for (let j = 0; j < n; j++) {
      const f = (j + 1) / n;
      ctx.fillStyle = bolt ? `rgba(255,${90 + f * 130 | 0},${20 + f * 40 | 0},${0.06 + f * 0.3})` : PAL[b.o].base;
      if (!bolt) ctx.globalAlpha = f * 0.35;
      ctx.beginPath(); ctx.arc(m.trail[j * 2], m.trail[j * 2 + 1], bolt ? 2 + f * 7 : 1 + f * 2.5, 0, 7); ctx.fill();
    }
    ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over';
    if (bolt) {
      ctx.fillStyle = '#ffd98a'; ctx.beginPath(); ctx.arc(b.x, b.y, 7, 0, 7); ctx.fill();
      ctx.fillStyle = '#fffbe8'; ctx.beginPath(); ctx.arc(b.x, b.y, 4, 0, 7); ctx.fill();
      lights.push([b.x, b.y, 80, '#ff8a2a', 0.6]);
      if (Math.random() < 0.5) parts.push({ x: b.x, y: b.y, vx: (Math.random() - 0.5) * 60, vy: (Math.random() - 0.5) * 60, life: 0.3, max: 0.3, color: '#ffb347', size: 1.8, add: true });
    } else {
      ctx.save(); ctx.translate(b.x, b.y); ctx.rotate(m.ang);
      ctx.fillStyle = PAL[b.o].light; ctx.beginPath(); ctx.moveTo(9, 0); ctx.lineTo(-5, -4); ctx.lineTo(-2, 0); ctx.lineTo(-5, 4); ctx.fill();
      ctx.restore();
      lights.push([b.x, b.y, 30, PAL[b.o].base, 0.55]);
    }
  }
  for (const id of prMem.keys()) if (!live.has(id)) prMem.delete(id);
}

function drawFlame(x, y, k, t, dt, lights) {
  ctx.globalCompositeOperation = 'lighter';
  ['#ff6a14', '#ffab2e', '#fff0b0'].forEach((col, j) => {
    const w = Math.sin(t * 9 + j * 2 + k * 3) * 1.8;
    ctx.fillStyle = col; ctx.globalAlpha = 0.85;
    ctx.beginPath(); ctx.ellipse(x + w, y - 3 - j * 3.2, 8 - j * 2.3, 11 - j * 3, 0, 0, 7); ctx.fill();
  });
  ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over';
  lights.push([x, y, 210 + Math.sin(t * 11 + k) * 12, '#ff8a3a', 0.27 + Math.sin(t * 7 + k * 2) * 0.04]);
  if (Math.random() < dt * 5) parts.push({ x: x + (Math.random() - 0.5) * 8, y: y - 8, vx: (Math.random() - 0.5) * 24, vy: -30 - Math.random() * 50, life: 1, max: 1, color: '#ffb347', size: 1.4, add: true });
}

function announce(txt, sub, color, pop = 1) {
  const band = ctx.createLinearGradient(0, 0, W, 0);
  band.addColorStop(0, 'rgba(6,10,10,0)'); band.addColorStop(0.22, 'rgba(6,10,10,.8)'); band.addColorStop(0.78, 'rgba(6,10,10,.8)'); band.addColorStop(1, 'rgba(6,10,10,0)');
  ctx.fillStyle = band; ctx.fillRect(0, H / 2 - 80, W, 136);
  const rule = ctx.createLinearGradient(0, 0, W, 0);
  rule.addColorStop(0.15, 'rgba(201,151,63,0)'); rule.addColorStop(0.5, 'rgba(201,151,63,.8)'); rule.addColorStop(0.85, 'rgba(201,151,63,0)');
  ctx.fillStyle = rule; ctx.fillRect(0, H / 2 - 80, W, 1.5); ctx.fillRect(0, H / 2 + 55, W, 1.5);
  ctx.save(); ctx.translate(W / 2, H / 2 - (sub ? 14 : 4)); ctx.scale(pop, pop);
  ctx.font = '900 66px Cinzel, serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.shadowColor = 'rgba(0,0,0,.7)'; ctx.shadowBlur = 14; ctx.fillStyle = color; ctx.fillText(txt, 0, 0);
  ctx.restore();
  if (sub) { ctx.font = '500 19px "Alegreya Sans", sans-serif'; ctx.textAlign = 'center'; ctx.fillStyle = 'rgba(233,224,200,.75)'; ctx.fillText(sub, W / 2, H / 2 + 38); }
}

function render(v, dt, t) {
  const dpr = devicePixelRatio || 1;
  ctx.setTransform(scale * dpr, 0, 0, scale * dpr, 0, 0);
  ctx.globalCompositeOperation = 'source-over'; ctx.globalAlpha = 1;
  shake = Math.max(0, shake - dt * 30);
  ctx.translate((Math.random() - 0.5) * shake, (Math.random() - 0.5) * shake);
  ctx.drawImage(floorCv, 0, 0, VW, VH);
  ctx.translate(M, M);
  const lights = [];

  // Ground layer: scorch marks, spell circles, move markers.
  for (let i = decals.length - 1; i >= 0; i--) { drawDecal(decals[i], dt); if (decals[i].life <= 0) decals.splice(i, 1); }
  if (v) for (const z of v.z) drawZone(z, t);
  for (let i = rings.length - 1; i >= 0; i--) {
    const r = rings[i]; r.life -= dt;
    if (r.life <= 0) { rings.splice(i, 1); continue; }
    const f = r.life / r.max;
    ctx.globalAlpha = f; ctx.strokeStyle = r.color; ctx.lineWidth = 6 * f + 1;
    ctx.beginPath(); ctx.arc(r.x, r.y, r.r * (1.15 - f * 0.15), 0, 7); ctx.stroke();
  }
  ctx.globalAlpha = 1;

  // Walls and mages, sorted by depth so a mage can stand behind a wall.
  const items = walls.map(w => ({ y: w.sortY, w }));
  if (v) v.p.forEach((p, i) => items.push({ y: p.y, p, i }));
  items.sort((a, b) => a.y - b.y);
  for (const it of items) {
    if (it.w) {
      const { b, c, pad } = it.w;
      ctx.drawImage(c, b.x - pad, b.y - RAISE - pad, b.w + pad * 2, b.h + RAISE + pad * 2);
      if (it.w.shrine) drawCrystal(b, t, lights);
    } else drawHero(it.p, it.i, t, dt, lights);
  }

  // Things in the air.
  for (let i = beams.length - 1; i >= 0; i--) {
    const b = beams[i]; b.life -= dt;
    if (b.life <= 0) { beams.splice(i, 1); continue; }
    const f = b.life / b.max;
    ctx.globalCompositeOperation = 'lighter'; ctx.globalAlpha = f * 0.8; ctx.strokeStyle = b.color; ctx.lineCap = 'round';
    ctx.lineWidth = 14 * f; ctx.beginPath(); ctx.moveTo(b.x, b.y); ctx.lineTo(b.x2, b.y2); ctx.stroke();
    ctx.fillStyle = PAL[b.c].base; ctx.globalAlpha = f * 0.5; ctx.beginPath(); ctx.arc(b.x, b.y, 15, 0, 7); ctx.fill();
    ctx.globalCompositeOperation = 'source-over'; ctx.globalAlpha = 1;
  }
  if (v) {
    drawProjectiles(v, lights);
    for (const z of v.z) if (z.k === 'meteor') drawMeteor(z, lights);
  }

  // Dusk falls over the courtyard, then every light source glows through it.
  ctx.fillStyle = 'rgba(5,10,16,.26)'; ctx.fillRect(-M, -M, VW, VH);
  BRAZIERS.forEach(([x, y], k) => drawFlame(x, y, k, t, dt, lights));
  ctx.globalCompositeOperation = 'lighter';
  for (const [x, y, r, col, a] of lights) glow(x, y, r, col, a);
  ctx.fillStyle = 'rgba(205,225,215,.5)';
  for (const m of motes) {
    m.x += (m.vx + Math.sin(t + m.ph) * 6) * dt; m.y += m.vy * dt;
    if (m.y < -5) { m.y = H + 5; m.x = Math.random() * W; }
    ctx.globalAlpha = 0.25 + Math.sin(t * 1.5 + m.ph) * 0.2;
    ctx.beginPath(); ctx.arc(m.x, m.y, 1.2, 0, 7); ctx.fill();
  }
  ctx.globalCompositeOperation = 'source-over';
  for (let i = parts.length - 1; i >= 0; i--) {
    const p = parts[i]; p.life -= dt;
    if (p.life <= 0) { parts.splice(i, 1); continue; }
    p.x += p.vx * dt; p.y += p.vy * dt; p.vx *= 0.94; p.vy *= 0.94;
    ctx.globalCompositeOperation = p.add ? 'lighter' : 'source-over';
    ctx.globalAlpha = clamp(p.life / p.max, 0, 1); ctx.fillStyle = p.color; ctx.beginPath();
    if (p.shard) {
      const c = Math.cos(p.rot), s = Math.sin(p.rot), z = p.size;
      ctx.moveTo(p.x + c * z * 1.8, p.y + s * z * 1.8); ctx.lineTo(p.x - s * z * 0.5, p.y + c * z * 0.5); ctx.lineTo(p.x + s * z * 0.5, p.y - c * z * 0.5);
    } else ctx.arc(p.x, p.y, p.size, 0, 7);
    ctx.fill();
  }
  ctx.globalCompositeOperation = 'source-over'; ctx.globalAlpha = 1;
  if (!v) return;

  // Labels and announcements.
  v.p.forEach(drawHeroTag);
  ctx.font = '700 19px Cinzel, serif'; ctx.textAlign = 'center';
  for (let i = texts.length - 1; i >= 0; i--) {
    const x = texts[i]; x.life -= dt;
    if (x.life <= 0) { texts.splice(i, 1); continue; }
    x.y -= 42 * dt; ctx.globalAlpha = clamp(x.life * 2, 0, 1);
    ctx.shadowColor = '#000'; ctx.shadowBlur = 5; ctx.fillStyle = x.color; ctx.fillText(x.t, x.x, x.y);
  }
  ctx.globalAlpha = 1; ctx.shadowBlur = 0;

  const ms = net_.rtt == null ? '…' : Math.round(net_.rtt) + ' ms';
  ctx.font = '500 12px "Alegreya Sans", sans-serif'; ctx.textAlign = 'left'; ctx.fillStyle = 'rgba(233,224,200,.55)';
  ctx.fillText(bot ? `Bot, ${bot.level}` : isHost ? `Ping ${ms}, you are hosting` : `Ping ${ms}, ${net_.rate} updates/s, jitter ${Math.round(net_.jit * 1000)} ms`, 10, H + 25);

  const won = v.w === me, tone = won ? '#f0d894' : '#e0705a';
  if (v.ph === 'count') {
    const fr = v.pt - Math.floor(v.pt);
    announce(String(Math.ceil(v.pt) || 1), 'Get ready', '#e9e0c8', 1 + 0.4 * fr ** 4);
  } else if (v.ph === 'end') announce(won ? 'Round won' : 'Round lost', null, tone);
  else if (v.ph === 'match') announce(won ? 'Victory' : 'Defeat', `${v.sc[0]} to ${v.sc[1]}`, tone);
}

// ───────────────────────── HUD: health, score, skills ─────────────────────────

const hudEls = [0, 1].map(i => ({ hp: $('hp' + i), n: $('hpn' + i), tag: $('tag' + i), pips: [...$('pips' + i).children], last: '' }));
function updateHud(v) {
  $('hud').classList.toggle('off', !v);
  if (!v) return;
  hudEls.forEach((h, i) => {
    const hp = Math.ceil(v.p[i].hp), key = hp + '|' + v.sc[i] + '|' + me + '|' + !!bot;
    if (key === h.last) return;
    h.last = key;
    h.hp.style.transform = `scaleX(${hp / MAX_HP})`;
    h.n.textContent = hp;
    h.tag.textContent = i === me ? 'you' : bot ? 'bot' : 'rival';
    h.pips.forEach((el, k) => el.classList.toggle('on', k < v.sc[i]));
  });
}

const ICONS = [
  '<circle cx="21" cy="11" r="5.5"/><path d="M15 17 5 27M12 11 6 17M21 20l-6 6"/>',
  '<circle cx="8" cy="16" r="4.5" stroke-dasharray="2 3"/><circle cx="24" cy="16" r="4.5"/><path d="M14 16h4.5M16.5 13.5 19 16l-2.5 2.5"/>',
  '<circle cx="16" cy="16" r="12"/><path d="M16 7v18M8.2 11.5l15.6 9M8.2 20.5l15.6-9"/>',
  '<circle cx="11" cy="21" r="6"/><path d="M16 16 27 4M19 22l8-5M10 13l4-8"/>',
];
const bar = $('bar');
const skEls = SKILLS.map((sk, i) => {
  const el = document.createElement('div');
  el.className = 'sk'; el.style.setProperty('--c', sk.color);
  el.title = `${sk.name}: ${sk.cd} second cooldown`;
  el.innerHTML = `<kbd>${sk.key}</kbd><svg viewBox="0 0 32 32" aria-hidden="true">${ICONS[i]}</svg><span>${sk.name}</span><div class="cdo"></div><div class="cdt"></div>`;
  bar.appendChild(el);
  return { el, t: el.querySelector('.cdt'), last: -1 };
});

function updateBar(v) {
  const cds = v?.p[me]?.cd;
  skEls.forEach((s, i) => {
    const cd = cds ? cds[i] : 0, shown = cd > 0 ? (cd < 1 ? cd.toFixed(1) : String(Math.ceil(cd))) : '';
    s.el.style.setProperty('--p', (cd / SKILLS[i].cd * 100).toFixed(1));
    if (shown !== s.last) { s.last = shown; s.t.textContent = shown; s.el.classList.toggle('ready', cd <= 0); }
  });
}

// ───────────────────────── Input ─────────────────────────

function toWorld(e) {
  const r = cv.getBoundingClientRect();
  return { x: (e.clientX - r.left) / scale - M, y: (e.clientY - r.top) / scale - M };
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
    rings.push({ x: m.x, y: m.y, r: 14, life: 0.35, max: 0.35, color: '#e6bd6a' });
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
  updateHud(v);
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

// Test hook (used by automated checks only).
window.__game = { get state() { return getView(); }, get connected() { return connected; }, get net() { return { ...net_ }; }, sendInput };
