// 乌江刀子麻将联机后端: server.py (970行) 完整移植到 Cloudflare Workers + Durable Objects
// 单个全局 DO 持所有房间, 状态持久化到 DO storage, WebSocket Hibernation API,
// 电脑延迟/碰杠超时用 DO alarm (休眠后也能唤醒), 静态页面由同一 Worker assets 托管。
const FLOWER = 34;
const SUIT = t => t < 9 ? 0 : t < 18 ? 1 : t < 27 ? 2 : t < 34 ? 3 : 4;
const RANK = t => t < 27 ? (t % 9) + 1 : 0;
const BOT_DELAY = 450;
const CLAIM_TIMEOUT = 35000;
const BOT_NAMES = ["熊大", "光头熊", "胖子", "电脑"];

// ---------- 规则逻辑（与 server.py / index.html LOGIC 一致） ----------
function buildWall() {
  const w = [];
  for (let t = 0; t < 34; t++) for (let i = 0; i < 4; i++) w.push(t);
  w.push(FLOWER, FLOWER);
  for (let i = w.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [w[i], w[j]] = [w[j], w[i]];
  }
  return w;
}
function decompose(c, need, acc, out) {
  if (need === 0) { if (c.every(x => x === 0)) out.push([...acc]); return; }
  let t = -1;
  for (let i = 0; i < 34; i++) if (c[i] > 0) { t = i; break; }
  if (t < 0) return;
  if (c[t] >= 3) {
    c[t] -= 3; acc.push(["trip", t]); decompose(c, need - 1, acc, out); acc.pop(); c[t] += 3;
  }
  if (t < 27 && RANK(t) <= 7 && c[t + 1] > 0 && c[t + 2] > 0) {
    c[t]--; c[t + 1]--; c[t + 2]--;
    acc.push(["seq", t]); decompose(c, need - 1, acc, out); acc.pop();
    c[t]++; c[t + 1]++; c[t + 2]++;
  }
}
function winDecomps(hand, meldCount) {
  const need = 4 - meldCount, out = [];
  if (hand.length !== need * 3 + 2) return out;
  const c = new Array(34).fill(0);
  for (const t of hand) if (t < 34) c[t]++;
  for (let p = 0; p < 34; p++) {
    if (c[p] >= 2) {
      c[p] -= 2; const sets = []; decompose(c, need, [], sets);
      for (const s of sets) out.push([p, s]);
      c[p] += 2;
    }
  }
  return out;
}
const hasQue = (tiles, melds, que) =>
  [...tiles, ...melds.map(m => m.tile)].some(t => SUIT(t) === que);
const canWin = (hand, melds, que) =>
  que !== null && que !== undefined && !hasQue(hand, melds, que) && winDecomps(hand, melds.length).length > 0;

function scoreHand(hand, melds, flowers, winTile, visible = 0) {
  let best = null;
  for (const [pair, sets] of winDecomps(hand, melds.length)) {
    const items = [["胡牌", 4]]; let total = 4;
    const add = (n, p) => { if (p) { items.push([n, p]); total += p; } };
    const pung = melds.filter(m => m.type === "pung").length;
    const kong = melds.filter(m => m.type === "kong").length;
    add(`碰牌×${pung}`, pung); add(`杠×${kong}`, kong * 2);
    const trips = sets.filter(s => s[0] === "trip").length;
    add(`坎子×${trips}`, trips * 2);
    if (sets.some(s => s[0] === "seq" && winTile === s[1] + 1)) {
      if (visible >= 3) add("孤只丫当", 10); else add("丫当", 1);
    }
    if (melds.every(m => m.type === "kong" && m.concealed)) add("门清", 5);
    const cat = [0, 0, 0, 0];
    for (const t of hand) cat[SUIT(t)]++;
    for (const m of melds) cat[SUIT(m.tile)] += m.type === "kong" ? 4 : 3;
    add("支子", cat.reduce((a, n) => a + (n > 8 ? n - 7 : 0), 0));
    const suits = [0, 1, 2].filter(s => cat[s] > 0);
    if (suits.length === 1 && cat[3] === 0) add("清一色", 20);
    else if (suits.length === 1 && cat[3] > 0) add("混一色", 5);
    if (sets.every(s => s[0] === "trip")) add("对对碰", 5);
    if (melds.length === 4) add("大吊车", 10);
    const cnt = new Array(34).fill(0);
    for (const t of hand) if (t < 34) cnt[t]++;
    for (const m of melds) cnt[m.tile] += m.type === "kong" ? 4 : 3;
    let sgy = 0;
    for (let t = 0; t < 34; t++)
      if (cnt[t] === 4 && !melds.some(m => m.type === "kong" && m.tile === t)) sgy++;
    add(`四归一×${sgy}`, sgy * 5);
    if (flowers === 1) add("花×1", 1);
    else if (flowers >= 2) add("花×2", 7);
    if (!best || total > best.total) best = { total, items };
  }
  return best;
}
function counterOf(hand) {
  const c = new Array(35).fill(0);
  for (const t of hand) c[t]++;
  return c;
}
function usefulness(t, hand) {
  const c = counterOf(hand); let u = (c[t] - 1) * 10;
  if (t < 27) {
    const r = RANK(t);
    if (r > 1) u += c[t - 1] * 4;
    if (r < 9) u += c[t + 1] * 4;
    if (r > 2) u += c[t - 2] * 2;
    if (r < 8) u += c[t + 2] * 2;
    if (r >= 3 && r <= 7) u += 1;
  } else if (c[t] === 1) u -= 3;
  return u;
}
function shanten(hand, meldCount) {
  const c = new Array(34).fill(0);
  for (const t of hand) if (t < 34) c[t]++;
  let best = 8;
  const dfs = (i, sets, taatsu, pair) => {
    while (i < 34 && c[i] === 0) i++;
    if (i >= 34) {
      const m = sets + meldCount;
      const t = (m + taatsu > 4) ? Math.min(taatsu, 4 - m) : taatsu;
      best = Math.min(best, 8 - 2 * m - t - (pair ? 1 : 0));
      return;
    }
    if (c[i] >= 3) { c[i] -= 3; dfs(i, sets + 1, taatsu, pair); c[i] += 3; }
    if (i < 27 && RANK(i) <= 7 && c[i + 1] && c[i + 2]) {
      c[i]--; c[i + 1]--; c[i + 2]--;
      dfs(i, sets + 1, taatsu, pair);
      c[i]++; c[i + 1]++; c[i + 2]++;
    }
    if (c[i] >= 2) {
      c[i] -= 2;
      if (!pair) dfs(i, sets, taatsu, true);
      dfs(i, sets, taatsu + 1, pair);
      c[i] += 2;
    }
    if (i < 27 && RANK(i) <= 8 && c[i + 1]) {
      c[i]--; c[i + 1]--; dfs(i, sets, taatsu + 1, pair); c[i]++; c[i + 1]++;
    }
    if (i < 27 && RANK(i) <= 7 && c[i + 2]) {
      c[i]--; c[i + 2]--; dfs(i, sets, taatsu + 1, pair); c[i]++; c[i + 2]++;
    }
    const keep = c[i]; c[i] = 0; dfs(i + 1, sets, taatsu, pair); c[i] = keep;
  };
  dfs(0, 0, 0, false);
  return best;
}
function aiDiscard(hand, que, melds = [], visible = null) {
  const pool = hand.filter(t => SUIT(t) === que);
  if (pool.length) return pool.reduce((a, b) => usefulness(b, hand) < usefulness(a, hand) ? b : a);
  const inHand = counterOf(hand);
  let bestTile = hand[0], bestScore = null;
  for (const t of [...new Set(hand)].sort((a, b) => a - b)) {
    const rest = [...hand]; rest.splice(rest.indexOf(t), 1);
    const base = shanten(rest, melds.length);
    let uke = 0;
    for (let x = 0; x < 34; x++) {
      if (SUIT(x) === que) continue;
      const left = 4 - inHand[x] - (visible ? visible[x] : 0);
      if (left > 0 && shanten([...rest, x], melds.length) < base) uke += left;
    }
    const score = -base * 1000 + uke * 14 - usefulness(t, hand) * 1.2;
    if (bestScore === null || score > bestScore) { bestTile = t; bestScore = score; }
  }
  return bestTile;
}
function aiShouldPung(hand, que, melds, tile) {
  const before = shanten(hand, melds.length);
  const rest = [...hand];
  rest.splice(rest.indexOf(tile), 1); rest.splice(rest.indexOf(tile), 1);
  let after = Infinity;
  for (let i = 0; i < rest.length; i++)
    after = Math.min(after, shanten(rest.filter((_, j) => j !== i), melds.length + 1));
  return after < before || (after === before && melds.length >= 1);
}
function aiQue(hand) {
  const score = su => {
    const tiles = hand.filter(t => SUIT(t) === su);
    return tiles.length * 10 + tiles.reduce((a, t) => a + usefulness(t, hand) * 0.6, 0);
  };
  return [0, 1, 2].reduce((a, b) => score(b) < score(a) ? b : a);
}
function cleanProfile(m) {
  const ava = m.ava, color = m.color;
  return [
    Number.isInteger(ava) && ava >= 0 && ava <= 3 ? ava : 0,
    Number.isInteger(color) && color >= 0 && color <= 5 ? color : 0,
  ];
}
const cleanText = (v, n) => [...String(v ?? "")].filter(ch => ch >= " ").join("").trim().slice(0, n);
const newToken = () => [...crypto.getRandomValues(new Uint8Array(8))]
  .map(b => b.toString(16).padStart(2, "0")).join("");

function newPlayer(name, bot = false, ava = 0, color = 0) {
  return {
    name, bot, ava, color, ready: !!bot, token: newToken(), connId: null,
    score: 50, hand: [], melds: [], discards: [], flowers: 0, que: null, turn: false,
  };
}
function newRoom(code) {
  return {
    code, seats: [null, null, null, null], host: 0, phase: "lobby",
    wall: [], dealer: 0, handNo: 1, daoNo: 1, current: null, drawn: null,
    lastDisc: null, claims: {}, claimFrom: null, claimTile: null,
    msg: "", result: null, winner: null, gen: 0, chatLast: {},
    password: "", daoTarget: 1, swapReq: {}, announce: "", rematch: [],
    pending: [], // [{at,kind,seat,tail,gen}] alarm 驱动
  };
}

export class MahjongRoom {
  constructor(ctx, env) {
    this.ctx = ctx; this.env = env;
    this.rooms = {};
    this.ctx.blockConcurrencyWhile(async () => {
      this.rooms = (await this.ctx.storage.get("rooms")) || {};
    });
  }
  async save() {
    await this.ctx.storage.put("rooms", this.rooms);
    await this.armAlarm();
  }
  async armAlarm() {
    let earliest = null;
    for (const r of Object.values(this.rooms))
      for (const p of r.pending || [])
        if (earliest === null || p.at < earliest) earliest = p.at;
    if (earliest !== null) await this.ctx.storage.setAlarm(Math.max(earliest, Date.now() + 10));
  }
  sockets() { return this.ctx.getWebSockets(); }
  att(ws) { try { return ws.deserializeAttachment() || {}; } catch { return {}; } }
  setAtt(ws, a) { try { ws.serializeAttachment(a); } catch {} }
  send(ws, obj) { try { ws.send(JSON.stringify(obj)); } catch {} }
  seatSocket(room, seat) {
    const p = room.seats[seat];
    if (!p || !p.connId) return null;
    return this.sockets().find(ws => {
      const a = this.att(ws);
      return a.id === p.connId && a.code === room.code && a.seat === seat;
    }) || null;
  }
  specSockets(room) {
    return this.sockets().filter(ws => {
      const a = this.att(ws);
      return a.code === room.code && a.seat === -1;
    });
  }
  later(room, kind, seat = null, delay = BOT_DELAY, tail = false) {
    room.pending.push({ at: Date.now() + delay, kind, seat, tail, gen: room.gen });
  }
  async alarm() {
    const now = Date.now();
    for (const room of Object.values(this.rooms)) {
      const due = (room.pending || []).filter(p => p.at <= now);
      room.pending = (room.pending || []).filter(p => p.at > now);
      for (const p of due) {
        if (p.gen !== room.gen && p.kind !== "claim_timeout") continue;
        if (p.kind === "bot_turn") this.botTurn(room, p.seat);
        else if (p.kind === "bot_claim") this.botClaim(room, p.seat);
        else if (p.kind === "bot_after_pung") this.botAfterPung(room, p.seat);
        else if (p.kind === "turn_draw") this.turnDraw(room, p.seat, p.tail);
        else if (p.kind === "claim_timeout") {
          if (p.gen === room.gen && room.phase === "claims") {
            for (const q of Object.keys(room.claims))
              if (room.claims[q] === null) room.claims[q] = "pass";
            this.resolveClaims(room);
          }
        }
      }
    }
    await this.save();
  }
  // ----- 视图 -----
  view(room, you) {
    const ps = room.seats.map((p, i) => {
      if (!p) return null;
      const d = {
        name: p.name, bot: p.bot, ready: !!p.ready, ava: p.ava, color: p.color,
        connected: p.bot ? false : !!this.seatSocket(room, i),
        score: p.score, que: p.que, flowers: p.flowers, melds: p.melds,
        discards: p.discards, handCount: p.hand.length, turn: p.turn,
      };
      if (i === you || room.phase === "hand_end" || room.phase === "dao_end")
        d.hand = [...p.hand].sort((a, b) => a - b);
      return d;
    });
    let prompt = null;
    if (you !== null && you >= 0 && room.seats[you] && !room.seats[you].bot) {
      if (room.phase === "que" && room.seats[you].que === null) prompt = { kind: "que" };
      else if (room.phase === "play" && room.current === you)
        prompt = { kind: "discard", canHu: this.canSelfHu(room, you), kongs: this.kongOptions(room, you) };
      else if (room.phase === "claims" && you in room.claims && room.claims[you] === null)
        prompt = { kind: "claim", options: this.claimOptions(room, you) };
      else if (room.phase === "hand_end" || room.phase === "dao_end") prompt = { kind: "next" };
    }
    const swapFrom = room.swapReq[you];
    return {
      type: "state", code: room.code, you, phase: room.phase, players: ps,
      wall: room.wall.length, dealer: room.dealer, handNo: room.handNo,
      daoNo: room.daoNo, current: room.current,
      drawn: you === room.current ? room.drawn : null,
      lastDisc: room.lastDisc, msg: room.msg, prompt, winner: room.winner,
      result: room.result, host: room.host, hasPwd: !!room.password,
      daoTarget: room.daoTarget,
      matchEnd: room.phase === "dao_end" && room.daoNo >= room.daoTarget,
      swapReq: (swapFrom !== undefined && room.seats[swapFrom])
        ? { from: swapFrom, name: room.seats[swapFrom].name } : null,
      swapOut: (() => {
        const k = Object.keys(room.swapReq).find(k => room.swapReq[k] === you);
        return k === undefined ? null : Number(k);
      })(),
      announce: room.announce, rematch: [...room.rematch].sort((a, b) => a - b),
      spectators: this.specSockets(room).map(ws => this.att(ws).specName),
      spectator: you === null,
    };
  }
  broadcast(room) {
    room.seats.forEach((p, i) => {
      if (!p || p.bot) return;
      const ws = this.seatSocket(room, i);
      if (ws) this.send(ws, this.view(room, i));
    });
    for (const ws of this.specSockets(room)) this.send(ws, this.view(room, null));
  }
  notice(room, text, only = null) {
    room.seats.forEach((p, i) => {
      if (!p || p.bot || (only && !only.has(i))) return;
      const ws = this.seatSocket(room, i);
      if (ws) this.send(ws, { type: "notice", msg: text });
    });
    if (!only) for (const ws of this.specSockets(room)) this.send(ws, { type: "notice", msg: text });
  }
  error(ws, msg) { this.send(ws, { type: "error", msg }); }
  // ----- 开局 -----
  startDao(room) {
    room.daoNo = 1; room.handNo = 1; room.dealer = 0;
    for (const p of room.seats) p.score = 50;
    this.startHand(room);
  }
  resetHand(p) {
    p.hand = []; p.melds = []; p.discards = []; p.flowers = 0; p.que = null; p.turn = false;
  }
  startHand(room) {
    room.gen++; room.rematch = [];
    room.wall = buildWall(); room.result = null; room.winner = null;
    room.lastDisc = room.drawn = room.current = null;
    room.claims = {}; room.claimTile = null; room.pending = [];
    for (const p of room.seats) this.resetHand(p);
    for (const p of room.seats) {
      while (p.hand.length < 13) {
        const t = this.draw(room, p, false);
        if (t === null) break;
        p.hand.push(t);
      }
      p.hand.sort((a, b) => a - b);
    }
    for (const p of room.seats) if (p.bot) p.que = aiQue(p.hand);
    room.phase = "que"; room.msg = "定缺一门";
    this.broadcast(room); this.maybeBegin(room);
  }
  draw(room, p, tail) {
    while (room.wall.length) {
      const t = tail ? room.wall.pop() : room.wall.shift();
      if (t === FLOWER) { p.flowers++; tail = true; continue; }
      return t;
    }
    return null;
  }
  maybeBegin(room) {
    if (room.phase === "que" && room.seats.every(p => p.que !== null)) {
      room.phase = "play"; room.msg = "开打！";
      this.turnDraw(room, room.dealer);
    }
  }
  kongOptions(room, i) {
    const p = room.seats[i], c = counterOf(p.hand), opts = [];
    for (let t = 0; t < 34; t++)
      if (c[t] === 4 && SUIT(t) !== p.que) opts.push({ kind: "concealed", tile: t });
    for (const m of p.melds)
      if (m.type === "pung" && p.hand.includes(m.tile)) opts.push({ kind: "add", tile: m.tile });
    return opts;
  }
  canSelfHu(room, i) {
    const p = room.seats[i];
    return canWin(p.hand, p.melds, p.que);
  }
  // ----- 流程 -----
  turnDraw(room, i, tail = false) {
    for (const p of room.seats) p.turn = false;
    room.current = i; room.seats[i].turn = true;
    const t = this.draw(room, room.seats[i], tail);
    if (t === null) return this.liuju(room);
    room.seats[i].hand.push(t); room.drawn = t;
    room.msg = `${room.seats[i].name} 摸牌`;
    this.broadcast(room);
    if (room.seats[i].bot) this.later(room, "bot_turn", i);
  }
  botTurn(room, i) {
    if (room.phase !== "play" || room.current !== i) return;
    const p = room.seats[i];
    if (this.canSelfHu(room, i)) return this.endHand(room, i, room.drawn, true, null);
    const opts = this.kongOptions(room, i);
    if (opts.length) return this.doSelfKong(room, i, opts[0]);
    this.doDiscard(room, i, aiDiscard(p.hand, p.que, p.melds, this.visibleCounts(room)));
  }
  doSelfKong(room, i, o) {
    const p = room.seats[i];
    if (o.kind === "concealed") {
      for (let k = 0; k < 4; k++) p.hand.splice(p.hand.indexOf(o.tile), 1);
      p.melds.push({ type: "kong", tile: o.tile, concealed: true });
    } else {
      p.hand.splice(p.hand.indexOf(o.tile), 1);
      for (const m of p.melds) if (m.type === "pung" && m.tile === o.tile) m.type = "kong";
    }
    room.msg = `${p.name} 杠`; this.broadcast(room);
    this.later(room, "turn_draw", i, BOT_DELAY, true);
  }
  doDiscard(room, i, tile) {
    const p = room.seats[i];
    if (!p.hand.includes(tile)) return;
    if (p.hand.some(t => SUIT(t) === p.que) && SUIT(tile) !== p.que) return;
    p.hand.splice(p.hand.indexOf(tile), 1); p.discards.push(tile);
    room.lastDisc = { p: i, tile }; room.drawn = null;
    room.msg = `${p.name} 打牌`;
    room.claims = {}; room.claimFrom = i; room.claimTile = tile;
    for (const k of [1, 2, 3]) {
      const q = (i + k) % 4;
      if (this.claimOptions(room, q).length) room.claims[q] = null;
    }
    if (!Object.keys(room.claims).length) {
      this.broadcast(room);
      return this.later(room, "turn_draw", (i + 1) % 4);
    }
    room.phase = "claims"; this.broadcast(room);
    for (const q of Object.keys(room.claims).map(Number))
      if (room.seats[q].bot) this.later(room, "bot_claim", q, BOT_DELAY);
    this.later(room, "claim_timeout", null, CLAIM_TIMEOUT);
    this.maybeResolve(room);
  }
  claimOptions(room, q) {
    if (room.claimTile === null || room.claimTile === undefined) return [];
    const p = room.seats[q], tile = room.claimTile, opts = [];
    if (canWin([...p.hand, tile], p.melds, p.que)) opts.push("hu");
    if (SUIT(tile) !== p.que) {
      const c = p.hand.filter(t => t === tile).length;
      if (c >= 3) opts.push("kong");
      if (c >= 2) opts.push("pung");
    }
    return opts;
  }
  botClaim(room, q) {
    if (room.phase !== "claims" || room.claims[q] !== null) return;
    const opts = this.claimOptions(room, q), p = room.seats[q];
    room.claims[q] = opts.includes("hu") ? "hu"
      : opts.includes("kong") ? "kong"
      : (opts.includes("pung") && aiShouldPung(p.hand, p.que, p.melds, room.claimTile)) ? "pung"
      : "pass";
    this.maybeResolve(room);
  }
  maybeResolve(room) {
    if (room.phase === "claims" && Object.values(room.claims).every(v => v !== null))
      this.resolveClaims(room);
  }
  resolveClaims(room) {
    if (room.phase !== "claims") return;
    const tile = room.claimTile, frm = room.claimFrom;
    const order = [1, 2, 3].map(k => (frm + k) % 4);
    room.phase = "play";
    room.pending = room.pending.filter(p => p.kind !== "claim_timeout");
    for (const q of order) {
      if (room.claims[q] === "hu") {
        room.seats[frm].discards.pop(); room.lastDisc = null;
        room.seats[q].hand.push(tile);
        room.claims = {}; room.claimTile = null;
        return this.endHand(room, q, tile, false, frm);
      }
    }
    for (const q of order) {
      const act = room.claims[q];
      if (act === "pung" || act === "kong") {
        const p = room.seats[q];
        room.seats[frm].discards.pop(); room.lastDisc = null;
        for (const x of room.seats) x.turn = false;
        p.turn = true; room.current = q;
        const n = act === "kong" ? 3 : 2;
        for (let k = 0; k < n; k++) p.hand.splice(p.hand.indexOf(tile), 1);
        p.melds.push({ type: act, tile, concealed: false });
        room.msg = `${p.name} ${act === "kong" ? "杠" : "碰"}`;
        room.claims = {}; room.claimTile = null;
        this.broadcast(room);
        if (act === "kong") return this.later(room, "turn_draw", q, BOT_DELAY, true);
        if (p.bot) return this.later(room, "bot_after_pung", q);
        return;
      }
    }
    room.claims = {}; room.claimTile = null;
    this.broadcast(room);
    this.later(room, "turn_draw", (frm + 1) % 4);
  }
  botAfterPung(room, i) {
    if (room.phase !== "play" || room.current !== i) return;
    const opts = this.kongOptions(room, i);
    if (opts.length) return this.doSelfKong(room, i, opts[0]);
    const p = room.seats[i];
    this.doDiscard(room, i, aiDiscard(p.hand, p.que, p.melds, this.visibleCounts(room)));
  }
  visibleCounts(room) {
    const vis = new Array(34).fill(0);
    for (const p of room.seats) {
      for (const t of p.discards) if (t < 34) vis[t]++;
      for (const m of p.melds) vis[m.tile] += m.type === "kong" ? 4 : 3;
    }
    return vis;
  }
  visible(room, tile, selfDraw) {
    let n = room.seats.reduce((a, p) => a + p.discards.filter(t => t === tile).length, 0);
    n += room.seats.reduce((a, p) => a + p.melds
      .filter(m => m.tile === tile)
      .reduce((b, m) => b + (m.type === "kong" ? 4 : 3), 0), 0);
    return Math.max(0, n - (selfDraw ? 0 : 1));
  }
  endHand(room, winner, tile, selfDraw, frm) {
    const p = room.seats[winner];
    const sc = scoreHand(p.hand, p.melds, p.flowers, tile, this.visible(room, tile, selfDraw));
    const total = sc ? sc.total : 4, pays = [];
    if (selfDraw) {
      room.seats.forEach((o, i) => {
        if (i !== winner) { o.score -= total; p.score += total; pays.push([i, total]); }
      });
    } else {
      room.seats[frm].score -= total; p.score += total; pays.push([frm, total]);
    }
    for (const x of room.seats) x.turn = false;
    room.winner = winner; room.dealer = winner;
    const daoEnd = room.seats.some(x => x.score <= 0);
    room.phase = daoEnd ? "dao_end" : "hand_end";
    room.result = {
      winner, winTile: tile, selfDraw, from: frm,
      items: sc ? sc.items : [["胡牌", 4]], total, pays, daoEnd,
      daoTarget: room.daoTarget,
      matchEnd: daoEnd && room.daoNo >= room.daoTarget,
      scores: room.seats.map(x => x.score),
    };
    room.msg = `${p.name} ${selfDraw ? "自摸" : "胡牌"}！`;
    this.broadcast(room);
  }
  liuju(room) {
    for (const x of room.seats) x.turn = false;
    room.phase = "hand_end"; room.winner = null;
    room.result = { liuju: true, scores: room.seats.map(x => x.score) };
    room.msg = "流局"; this.broadcast(room);
  }
  // ----- 客户端消息 -----
  doSwap(room, a, b) {
    [room.seats[a], room.seats[b]] = [room.seats[b], room.seats[a]];
    for (const i of [a, b]) {
      const x = room.seats[i];
      if (x && !x.bot) {
        x.ready = false;
        const ws = this.sockets().find(s => this.att(s).id === x.connId);
        if (ws) { const at = this.att(ws); at.seat = i; at.code = room.code; this.setAtt(ws, at); }
      }
    }
    if (room.host === a) room.host = b;
    else if (room.host === b) room.host = a;
    room.swapReq = Object.fromEntries(Object.entries(room.swapReq)
      .filter(([k, v]) => ![a, b].includes(Number(k)) && ![a, b].includes(v)));
  }
  doNext(room) {
    if (room.phase === "dao_end") {
      room.daoNo = room.daoNo >= room.daoTarget ? 1 : room.daoNo + 1;
      room.handNo = 1;
      for (const x of room.seats) x.score = 50;
    } else room.handNo++;
    this.startHand(room);
  }
  handle(room, seat, ws, m) {
    const t = m.type, p = room.seats[seat];
    if (!p) return;
    if (t === "rtc") {
      const to = m.to ?? -1;
      room.seats.forEach((x, i) => {
        if (x && !x.bot && i !== seat && (to === -1 || to === i)) {
          const s = this.seatSocket(room, i);
          if (s) this.send(s, { type: "rtc", from: seat, kind: m.kind, data: m.data });
        }
      });
    } else if (t === "fill_bots" && room.phase === "lobby") {
      if (seat !== room.host) return this.error(ws, "只有房主能补电脑");
      for (let i = 0; i < 4; i++)
        if (!room.seats[i])
          room.seats[i] = newPlayer(i ? BOT_NAMES[i - 1] : "电脑", true, i, i);
      this.broadcast(room);
    } else if (t === "leave") {
      if (room.phase === "lobby") {
        room.seats[seat] = null;
        room.swapReq = Object.fromEntries(Object.entries(room.swapReq)
          .filter(([k, v]) => Number(k) !== seat && v !== seat));
        const humans = room.seats.map((x, i) => x && !x.bot ? i : -1).filter(i => i >= 0);
        if (humans.length && seat === room.host) room.host = humans[0];
        if (!humans.length) {
          for (const s of this.specSockets(room)) {
            this.send(s, { type: "kicked", msg: "房间解散了" });
            const at = this.att(s); at.code = null; at.seat = null; this.setAtt(s, at);
          }
          delete this.rooms[room.code];
        } else this.broadcast(room);
      }
      const at = this.att(ws); at.code = null; at.seat = null; this.setAtt(ws, at);
    } else if (t === "ready" && room.phase === "lobby") {
      p.ready = "ready" in m ? !!m.ready : !p.ready;
      this.broadcast(room);
    } else if (t === "start" && room.phase === "lobby") {
      if (seat !== room.host) return this.error(ws, "等房主开始游戏");
      if (room.seats.some(s => !s))
        return this.error(ws, "人没齐，一缺三等真人，或房主点补电脑");
      const unready = room.seats.filter((x, i) => i !== room.host && x && !x.bot && !x.ready)
        .map(x => x.name);
      if (unready.length) return this.error(ws, "还有人没准备：" + unready.join("、"));
      this.startDao(room);
    } else if (t === "que" && room.phase === "que" && [0, 1, 2].includes(m.suit)) {
      p.que = m.suit; this.broadcast(room); this.maybeBegin(room);
    } else if (t === "discard" && room.phase === "play" && room.current === seat) {
      this.doDiscard(room, seat, m.tile);
    } else if (t === "claim" && room.phase === "claims" && seat in room.claims) {
      if (m.action === "pass" || this.claimOptions(room, seat).includes(m.action)) {
        room.claims[seat] = m.action; this.maybeResolve(room);
      }
    } else if (t === "self" && room.phase === "play" && room.current === seat) {
      if (m.action === "hu" && this.canSelfHu(room, seat))
        this.endHand(room, seat, room.drawn, true, null);
      else if (m.action === "kong") {
        const o = this.kongOptions(room, seat).find(x => x.tile === m.tile);
        if (o) this.doSelfKong(room, seat, o);
      }
    } else if (t === "ping") {
      this.send(ws, { type: "pong", t: m.t });
    } else if (t === "chat") {
      const text = cleanText(m.text, 30), now = Date.now() / 1000;
      if (text && now - (room.chatLast[seat] || 0) >= 0.8) {
        room.chatLast[seat] = now;
        const msg = { type: "chat", seat, name: p.name, text };
        room.seats.forEach((x, i) => {
          if (x && !x.bot) { const s = this.seatSocket(room, i); if (s) this.send(s, msg); }
        });
        for (const s of this.specSockets(room)) this.send(s, msg);
      }
    } else if (t === "kick" && room.phase === "lobby") {
      const tgt = m.seat;
      if (seat !== room.host) return this.error(ws, "只有房主能踢人");
      if (Number.isInteger(tgt) && tgt >= 0 && tgt < 4 && tgt !== room.host && room.seats[tgt]) {
        const victim = room.seats[tgt];
        const vs = victim.bot ? null : this.seatSocket(room, tgt);
        room.seats[tgt] = null;
        room.swapReq = Object.fromEntries(Object.entries(room.swapReq)
          .filter(([k, v]) => Number(k) !== tgt && v !== tgt));
        if (vs) {
          this.send(vs, { type: "kicked", msg: "你被房主移出房间了" });
          const at = this.att(vs); at.code = null; at.seat = null; this.setAtt(vs, at);
        }
        this.broadcast(room);
      }
    } else if (t === "swap_seat" && room.phase === "lobby") {
      const tgt = m.seat;
      if (!Number.isInteger(tgt) || tgt < 0 || tgt >= 4 || tgt === seat) return;
      const other = room.seats[tgt];
      if (!other) {
        this.doSwap(room, seat, tgt);
        this.notice(room, `${p.name} 换到 ${tgt + 1} 号位`);
        this.broadcast(room);
      } else if (other.bot) {
        if (seat !== room.host)
          return this.error(ws, "和电脑换座要房主来换，或点空位坐过去");
        this.doSwap(room, seat, tgt);
        this.notice(room, `${p.name} 和电脑换了座位`);
        this.broadcast(room);
      } else if (!this.seatSocket(room, tgt)) {
        return this.error(ws, "对方离线，不能换座");
      } else if (room.swapReq[seat] === tgt) {
        this.doSwap(room, seat, tgt);
        this.notice(room, `${p.name} 和 ${other.name} 换了座位`);
        this.broadcast(room);
      } else {
        room.swapReq[tgt] = seat;
        this.notice(room, `${p.name} 想和你换座位，点同意/拒绝`, new Set([tgt]));
        this.broadcast(room);
      }
    } else if (t === "swap_reply" && room.phase === "lobby") {
      const frm = room.swapReq[seat];
      delete room.swapReq[seat];
      if (frm !== undefined && room.seats[frm] && !room.seats[frm].bot) {
        if (m.accept) {
          const a = room.seats[frm].name, b = p.name;
          this.doSwap(room, frm, seat);
          this.notice(room, `${a} 和 ${b} 换了座位`);
        } else this.notice(room, `${p.name} 没同意换座`, new Set([frm]));
      }
      this.broadcast(room);
    } else if (t === "transfer_host" && room.phase === "lobby") {
      const tgt = m.seat;
      if (seat !== room.host) return this.error(ws, "只有房主能转让房主");
      if (Number.isInteger(tgt) && tgt >= 0 && tgt < 4 && tgt !== seat) {
        const other = room.seats[tgt];
        if (other && !other.bot && this.seatSocket(room, tgt)) {
          room.host = tgt; p.ready = false;
          this.notice(room, `房主转给 ${other.name} 了`);
          this.broadcast(room);
        } else return this.error(ws, "只能转给在线的真人");
      }
    } else if (t === "set_dao_target" && room.phase === "lobby") {
      if (seat !== room.host) return this.error(ws, "只有房主能改局数");
      if ([1, 2].includes(m.target)) {
        room.daoTarget = m.target;
        this.notice(room, `局数改成${room.daoTarget === 1 ? "一刀" : "两刀"}整场`);
        this.broadcast(room);
      }
    } else if (t === "profile" && !p.bot) {
      const old = p.name, name = cleanText(m.name, 8);
      if (name) p.name = name;
      [p.ava, p.color] = cleanProfile(m);
      if (p.name !== old) this.notice(room, `${old} 改名叫 ${p.name}`);
      this.broadcast(room);
    } else if (t === "announce" && !p.bot) {
      if (seat !== room.host) return this.error(ws, "只有房主能改房间公告");
      room.announce = cleanText(m.text, 40);
      this.notice(room, room.announce ? "房间公告：" + room.announce : "房主清除了房间公告");
      this.broadcast(room);
    } else if (t === "rematch" && ["hand_end", "dao_end"].includes(room.phase) && !p.bot) {
      if (!room.rematch.includes(seat)) room.rematch.push(seat);
      const humans = room.seats.map((x, i) => x && !x.bot ? i : -1).filter(i => i >= 0);
      const voted = humans.filter(i => room.rematch.includes(i));
      if (seat === room.host || voted.length * 2 > humans.length) this.doNext(room);
      else {
        this.notice(room, `${p.name} 想再来一局（${voted.length}/${humans.length}）`);
        this.broadcast(room);
      }
    } else if (t === "next" && ["hand_end", "dao_end"].includes(room.phase)) {
      this.doNext(room);
    }
  }
  handleSpec(room, ws, m) {
    if (m.type === "leave") {
      const at = this.att(ws); at.code = null; at.seat = null; this.setAtt(ws, at);
      this.broadcast(room);
    } else if (m.type === "chat") {
      const text = cleanText(m.text, 30), now = Date.now() / 1000;
      const key = "spec" + this.att(ws).id;
      if (text && now - (room.chatLast[key] || 0) >= 0.8) {
        room.chatLast[key] = now;
        const msg = { type: "chat", seat: -1, name: this.att(ws).specName || "观战", text };
        room.seats.forEach((x, i) => {
          if (x && !x.bot) { const s = this.seatSocket(room, i); if (s) this.send(s, msg); }
        });
        for (const s of this.specSockets(room)) this.send(s, msg);
      }
    } else if (m.type === "ping") {
      this.send(ws, { type: "pong", t: m.t });
    }
  }
  newRoom() {
    while (true) {
      const code = String(Math.floor(Math.random() * 10000)).padStart(4, "0");
      if (!this.rooms[code]) { this.rooms[code] = newRoom(code); return this.rooms[code]; }
    }
  }
  joinSeat(ws, room, seat) {
    const at = this.att(ws);
    room.seats[seat].connId = at.id;
    at.code = room.code; at.seat = seat; this.setAtt(ws, at);
    this.send(ws, {
      type: "joined", code: room.code, seat,
      token: room.seats[seat].token,
      hasPwd: !!room.password, pwd: room.password,
    });
    this.broadcast(room);
  }
  async fetch(request) {
    if (request.headers.get("Upgrade") !== "websocket")
      return new Response("expected websocket", { status: 426 });
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    this.setAtt(server, { id: newToken(), code: null, seat: null, specName: null });
    return new Response(null, { status: 101, webSocket: client });
  }
  async webSocketMessage(ws, raw) {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    const t = m.type;
    try {
      if (t === "list_rooms") {
        const out = [];
        for (const r of Object.values(this.rooms)) {
          const cnt = r.seats.filter(Boolean).length;
          if (!cnt) continue;
          out.push({
            code: r.code, count: cnt, phase: r.phase, hasPwd: !!r.password,
            daoTarget: r.daoTarget,
            host: r.seats[r.host] ? r.seats[r.host].name : "老板",
            announce: r.announce, spectators: this.specSockets(r).length,
          });
        }
        out.sort((a, b) => (a.phase !== "lobby") - (b.phase !== "lobby") || b.count - a.count);
        this.send(ws, { type: "room_list", rooms: out.slice(0, 20) });
      } else if (["create", "join", "reconnect", "spectate", "quick_match"].includes(t)) {
        const pwd = String(m.pwd ?? "").replace(/\D/g, "").slice(0, 6);
        const [ava, color] = cleanProfile(m);
        if (t === "quick_match") {
          let room = null, seat = null;
          const cands = Object.values(this.rooms)
            .sort((a, b) => b.seats.filter(Boolean).length - a.seats.filter(Boolean).length);
          for (const r of cands) {
            if (r.phase === "lobby" && !r.password) {
              const free = r.seats.findIndex(x => !x);
              if (free >= 0 && r.seats.some(x => x && !x.bot)) {
                room = r; seat = free;
                room.seats[seat] = newPlayer(cleanText(m.name, 8) || "朋友", false, ava, color);
                break;
              }
            }
          }
          if (!room) {
            room = this.newRoom();
            if ([1, 2].includes(m.daoTarget)) room.daoTarget = m.daoTarget;
            seat = 0;
            room.seats[0] = newPlayer(cleanText(m.name, 8) || "老板", false, ava, color);
          }
          this.joinSeat(ws, room, seat);
        } else if (t === "create") {
          if (pwd && pwd.length < 4)
            return this.error(ws, "房间密码要4-6位数字，或留空不设");
          const room = this.newRoom();
          room.password = pwd;
          if ([1, 2].includes(m.daoTarget)) room.daoTarget = m.daoTarget;
          room.seats[0] = newPlayer(cleanText(m.name, 8) || "老板", false, ava, color);
          this.joinSeat(ws, room, 0);
        } else {
          const room = this.rooms[String(m.code ?? "")];
          if (!room) return this.error(ws, "房间号不对");
          if (t === "reconnect") {
            const seat = room.seats.findIndex(p => p && !p.bot && p.token === m.token);
            if (seat < 0) return this.error(ws, "重连失败，座位没了");
            this.joinSeat(ws, room, seat);
          } else if (room.password && pwd !== room.password) {
            return this.error(ws, "房间密码不对");
          } else if (t === "spectate") {
            if (this.specSockets(room).length >= 8) return this.error(ws, "观战人数满了");
            const at = this.att(ws);
            at.specName = cleanText(m.name, 8) || "观战";
            at.code = room.code; at.seat = -1; this.setAtt(ws, at);
            this.send(ws, {
              type: "joined", code: room.code, seat: -1, token: "",
              spectator: true, hasPwd: !!room.password, pwd: room.password,
            });
            this.broadcast(room);
          } else {
            const seat = room.seats.findIndex(p => !p);
            if (seat < 0) return this.error(ws, "房间满了");
            room.seats[seat] = newPlayer(cleanText(m.name, 8) || "朋友", false, ava, color);
            this.joinSeat(ws, room, seat);
          }
        }
      } else {
        const at = this.att(ws);
        const room = at.code ? this.rooms[at.code] : null;
        if (room) {
          if (at.seat === -1) this.handleSpec(room, ws, m);
          else if (at.seat !== null && at.seat !== undefined) this.handle(room, at.seat, ws, m);
        }
      }
    } finally {
      await this.save();
    }
  }
  async webSocketClose(ws) {
    const at = this.att(ws);
    const room = at.code ? this.rooms[at.code] : null;
    if (room) this.broadcast(room);
    await this.save();
  }
  async webSocketError(ws) { await this.webSocketClose(ws); }
}

const SW_JS = `
var CACHE150 = 'daozi-workers-v1';
self.addEventListener('install', function(e){
  e.waitUntil(caches.open(CACHE150).then(function(c){
    return c.addAll(['/','/manifest.json']);
  }).then(function(){ return self.skipWaiting(); }));
});
self.addEventListener('activate', function(e){
  e.waitUntil(caches.keys().then(function(keys){
    return Promise.all(keys.map(function(k){
      return k === CACHE150 ? null : caches.delete(k);
    }));
  }).then(function(){ return self.clients.claim(); }));
});
self.addEventListener('fetch', function(e){
  if(e.request.method !== 'GET') return;
  var url = new URL(e.request.url);
  if(url.origin !== self.location.origin || url.pathname === '/ws') return;
  if(e.request.mode === 'navigate' || url.pathname === '/'){
    e.respondWith(fetch(e.request).then(function(r){
      var copy = r.clone();
      caches.open(CACHE150).then(function(c){ c.put('/', copy); });
      return r;
    }).catch(function(){
      return caches.match('/').then(function(m){
        return m || new Response('断网了，也没有离线缓存', {status:503});
      });
    }));
    return;
  }
  e.respondWith(caches.match(e.request).then(function(m){
    return m || fetch(e.request);
  }));
});
`;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/ws") {
      const id = env.MAHJONG.idFromName("global");
      return env.MAHJONG.get(id).fetch(request);
    }
    if (url.pathname === "/sw.js")
      return new Response(SW_JS, {
        headers: { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "no-cache" },
      });
    if (url.pathname === "/manifest.json")
      return Response.json({
        name: "乌江刀子麻将", short_name: "乌江刀子", start_url: "/", scope: "/",
        display: "fullscreen", orientation: "landscape",
        background_color: "#0a4a5e", theme_color: "#0a4a5e",
        icons: [{ src: "/icon.png", sizes: "512x512", type: "image/png", purpose: "any" }],
      }, { headers: { "Cache-Control": "no-cache" } });
    if (["/icon.png", "/apple-touch-icon.png", "/favicon.ico"].includes(url.pathname)) {
      
      // 无图标文件时给一个内联 SVG 占位, 不让 PWA 安装报错
      return new Response(
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" rx="80" fill="#0a4a5e"/><text x="256" y="340" font-size="260" text-anchor="middle" fill="#fff">🀄</text></svg>`,
        { headers: { "Content-Type": "image/svg+xml", "Cache-Control": "max-age=86400" } });
    }
    return new Response("mahjong ws",{status:404});
  },
};

export const _test = { scoreHand, canWin, shanten, aiDiscard, aiQue };
