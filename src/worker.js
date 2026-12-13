/*
 * CITY 7 — Online-Server
 * Cloudflare Worker (HTTP-API + statische Spieldateien) und Durable Objects:
 *   GameRoom       – genau eine Instanz pro Raumcode, hält alle WebSocket-Verbindungen dieses Raums
 *   RoomDirectory  – eine Instanz, kennt die öffentlichen Räume (Schnellbeitritt) und begrenzt das Erstellen
 *
 * HTTP-API (alles unter /api/):
 *   GET  /api/health                 → Server erreichbar?
 *   POST /api/rooms                  → neuen Raum erstellen  {pid,name,pub} → {code}
 *   GET  /api/rooms/CODE             → Raumstatus (existiert, Spieler, max)
 *   POST /api/rooms/status           → Status mehrerer Räume {codes:[…]} („Meine Räume“)
 *   GET  /api/quick                  → öffentlichen Raum mit freiem Platz finden
 *   GET  /api/rooms/CODE/ws?pid=…    → WebSocket in den Raum (Upgrade)
 */
import { DurableObject } from "cloudflare:workers";

const VERSION = 1;
const CODE_ABC = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const CODE_RE = /^[A-HJ-NP-Z2-9]{6}$/;
const PID_RE = /^[a-z0-9]{16,40}$/;
const GRACE_MS = 30_000;            // so lange bleibt der Platz nach Verbindungsabbruch reserviert
const STALE_MS = 25_000;            // keine Nachricht + kein Ping so lange → Verbindung gilt als tot
let EMPTY_TTL_MS = 10 * 60_000;   // leerer Raum wird danach gelöscht (Variable EMPTY_TTL_SEC)
const TICK_MS = 10_000;             // Prüfintervall solange Spieler da sind
const COLORS = ["#ff3d7f", "#1fe0c8", "#ffd23f", "#7b5cff", "#2d9cff", "#9be15d", "#ff7a29", "#f4f1ea"];
const WEATHER = new Set(["auto", "norain", "klar", "wolkig", "regen", "gewitter", "nebel"]);
const EVENTS = new Set(["enter", "exit", "jump", "shot", "horn", "emote", "dead", "respawn", "flight", "city", "race", "rwin", "draft", "rank"]);
const ADMIN_TTL_MS = 60 * 60_000;   // Admin-Sitzung gilt 60 min, dann neu anmelden
const ADMIN_TRIES = 5;              // Fehlversuche pro Spieler-ID je 15 min
const ADMIN_TRIES_IP = 12;          // Fehlversuche pro IP je Stunde

const clean = (s, n) => String(s ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff<>]/g, "").trim().slice(0, n);
const num = (v, a, b, d) => { v = +v; return Number.isFinite(v) ? Math.min(b, Math.max(a, v)) : d; };
const isCol = c => typeof c === "string" && /^#[0-9a-f]{6}$/i.test(c);
const isId = (s, n) => typeof s === "string" && s.length <= n && /^[a-z0-9_]+$/i.test(s);
const rnd = n => { const b = new Uint8Array(n); crypto.getRandomValues(b); return [...b].map(x => (x % 36).toString(36)).join(""); };
const maxPlayers = env => Math.max(2, Math.min(5, parseInt(env.MAX_PLAYERS || "5", 10) || 5));
async function secretMatches(given, secret) {
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([crypto.subtle.digest("SHA-256", enc.encode(given)), crypto.subtle.digest("SHA-256", enc.encode(secret))]);
  const x = new Uint8Array(a), y = new Uint8Array(b); let d = 0;
  for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
  return d === 0;
}
function b64url(bytes) {
  let s = "";
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
async function adminToken(env, exp) {
  const secret = env.ADMIN_PROMO_CODE ? String(env.ADMIN_PROMO_CODE) : "";
  if (secret.length < 5) return "";
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode("city7-admin-v1|" + exp));
  return String(exp) + "." + b64url(sig);
}
async function verifyAdminToken(env, token) {
  const secret = env.ADMIN_PROMO_CODE ? String(env.ADMIN_PROMO_CODE) : "";
  if (secret.length < 5 || typeof token !== "string") return 0;
  const m = token.match(/^(\d{13})\.([A-Za-z0-9_-]{43})$/);
  if (!m) return 0;
  const exp = +m[1], now = Date.now();
  if (!Number.isSafeInteger(exp) || exp <= now || exp > now + ADMIN_TTL_MS + 60_000) return 0;
  const expected = await adminToken(env, exp);
  const a = new TextEncoder().encode(expected.slice(expected.indexOf(".") + 1));
  const b = new TextEncoder().encode(m[2]);
  if (a.length !== b.length) return 0;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0 ? exp : 0;
}

function cors(env) {
  return {
    "access-control-allow-origin": env.ALLOWED_ORIGINS || "*",
    "access-control-allow-methods": "GET,POST,OPTIONS",
    "access-control-allow-headers": "content-type",
    "access-control-max-age": "86400",
  };
}
function json(env, o, status = 200) {
  return new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...cors(env) } });
}
function newCode() { const b = new Uint8Array(6); crypto.getRandomValues(b); let s = ""; for (const x of b) s += CODE_ABC[x % 32]; return s; }
const roomStub = (env, code) => env.ROOMS.get(env.ROOMS.idFromName(code));
const dirStub = env => env.DIRECTORY.get(env.DIRECTORY.idFromName("global"));

/* ============================== Worker (Einstiegspunkt) ============================== */
export default {
  async fetch(req, env) {
    const url = new URL(req.url), p = url.pathname;
    if (!p.startsWith("/api/")) return env.ASSETS ? env.ASSETS.fetch(req) : new Response("Not found", { status: 404 });
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(env) });
    try {
      if (p === "/api/health") return json(env, { ok: true, service: "city7-online", v: VERSION, max: maxPlayers(env), now: Date.now(), admin: !!(env.ADMIN_PROMO_CODE && String(env.ADMIN_PROMO_CODE).length >= 5) });

      if (p === "/api/admin/verify" && req.method === "POST") {
        const b = await req.json().catch(() => ({}));
        const ip = req.headers.get("cf-connecting-ip") || "local";
        const r = await dirStub(env).fetch("https://dir/admin-verify", { method: "POST", body: JSON.stringify({ ip, code: typeof b.code === "string" ? b.code.slice(0, 128) : "" }) });
        return json(env, await r.json().catch(() => ({ ok: false, code: "server" })), r.status);
      }

      if (["/api/admin/rooms", "/api/admin/ban", "/api/admin/unban", "/api/admin/action"].includes(p) && req.method === "POST") {
        const b = await req.json().catch(() => ({}));
        if (!(await verifyAdminToken(env, b.token))) return json(env, { ok: false, code: "denied" }, 401);
        if (p === "/api/admin/action") {
          const code = String(b.room || "").toUpperCase(), pid = String(b.pid || ""), action = String(b.action || "");
          if (!CODE_RE.test(code) || !PID_RE.test(pid) || !["freeze", "unfreeze", "jail"].includes(action)) return json(env, { ok: false, code: "bad_action" }, 400);
          const r = await roomStub(env, code).fetch("https://room/admin-troll", { method: "POST", body: JSON.stringify({ pid, action, sec: b.sec }) });
          return json(env, await r.json().catch(() => ({ ok: false, code: "server" })), r.status);
        }
        const path = p === "/api/admin/rooms" ? "/admin-rooms" : p === "/api/admin/ban" ? "/admin-ban" : "/admin-unban";
        const body = p === "/api/admin/rooms" ? {} : { pid: String(b.pid || ""), name: clean(b.name, 32) };
        const r = await dirStub(env).fetch("https://dir" + path, { method: "POST", body: JSON.stringify(body) });
        return json(env, await r.json().catch(() => ({ ok: false, code: "server" })), r.status);
      }

      if (p === "/api/rooms" && req.method === "POST") {
        const b = await req.json().catch(() => ({}));
        const pid = String(b.pid || "");
        if (!PID_RE.test(pid)) return json(env, { ok: false, error: "bad_pid" }, 400);
        const banned = await dirStub(env).fetch("https://dir/is-banned?pid=" + encodeURIComponent(pid)).then(r => r.json()).catch(() => ({ banned: false }));
        if (banned.banned) return json(env, { ok: false, error: "banned" }, 403);
        const ip = req.headers.get("cf-connecting-ip") || "local";
        const lim = await dirStub(env).fetch("https://dir/allow", { method: "POST", body: JSON.stringify({ ip }) });
        if (lim.status === 429) return json(env, { ok: false, error: "rate" }, 429);
        for (let i = 0; i < 6; i++) {
          const code = newCode();
          const r = await roomStub(env, code).fetch("https://room/init", {
            method: "POST",
            body: JSON.stringify({ code, owner: pid, name: clean(b.name, 24), pub: b.pub !== false, max: maxPlayers(env) }),
          });
          if (r.status === 200) return json(env, { ok: true, code, max: maxPlayers(env) });
        }
        return json(env, { ok: false, error: "busy" }, 503);
      }

      if (p === "/api/rooms/status" && req.method === "POST") {
        const b = await req.json().catch(() => ({}));
        const codes = (Array.isArray(b.codes) ? b.codes : []).map(c => String(c).toUpperCase()).filter(c => CODE_RE.test(c)).slice(0, 12);
        const out = await Promise.all(codes.map(c => roomStub(env, c).fetch("https://room/status").then(r => r.json()).catch(() => ({ exists: false }))));
        return json(env, { ok: true, rooms: out.map((o, i) => ({ code: codes[i], ...o })) });
      }

      if (p === "/api/quick") {
        const L = await dirStub(env).fetch("https://dir/list").then(r => r.json());
        for (const c of L.codes || []) {
          const s = await roomStub(env, c).fetch("https://room/status").then(r => r.json()).catch(() => null);
          if (s && s.exists && s.pub && s.players > 0 && s.players < s.max) return json(env, { ok: true, code: c, players: s.players, max: s.max, name: s.name });
        }
        return json(env, { ok: true, code: null });
      }

      const m = p.match(/^\/api\/rooms\/([A-Za-z0-9]{6})(\/ws)?$/);
      if (m) {
        const code = m[1].toUpperCase();
        if (!CODE_RE.test(code)) return json(env, { ok: false, error: "bad_code", exists: false }, 400);
        if (m[2]) {
          if ((req.headers.get("Upgrade") || "").toLowerCase() !== "websocket") return json(env, { ok: false, error: "need_websocket" }, 426);
          const u = new URL("https://room/ws");
          u.search = url.search;
          u.searchParams.set("code", code);
          const exp = await verifyAdminToken(env, url.searchParams.get("at") || "");
          u.searchParams.delete("at"); u.searchParams.delete("adminExp");
          if (exp) u.searchParams.set("adminExp", String(exp));
          return roomStub(env, code).fetch(new Request(u, req));
        }
        const s = await roomStub(env, code).fetch("https://room/status").then(r => r.json());
        return json(env, { ok: true, code, ...s });
      }
      return json(env, { ok: false, error: "not_found" }, 404);
    } catch (e) {
      return json(env, { ok: false, error: "server", msg: String((e && e.message) || e).slice(0, 160) }, 500);
    }
  },
};

/* ============================== GameRoom (ein Raum) ============================== */
export class GameRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.env = env;
    this.meta = undefined;
    this.P = null; // pid → Spieler
    if (+env.EMPTY_TTL_SEC > 0) EMPTY_TTL_MS = +env.EMPTY_TTL_SEC * 1000;
    try { ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"t":"ping"}', '{"t":"pong"}')); } catch (e) {}
  }

  /* Zustand nach Start oder nach dem Aufwachen aus dem Ruhezustand wiederherstellen */
  async load() {
    if (this.P) return;
    this.meta = (await this.ctx.storage.get("meta")) || null;
    const P = new Map(), now = Date.now();
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (!a || !a.pid) continue;
      const old = P.get(a.pid);
      if (old && old.ws) {
        if ((old.cn || 0) > (a.cn || 0)) { try { ws.close(4005, "replaced"); } catch (e) {} continue; }
        try { old.ws.close(4005, "replaced"); } catch (e) {}
      }
      P.set(a.pid, { ...a, ws, st: null, stT: 0, lost: 0, bucket: { t: now, n: 40 }, bad: 0, lastMsg: now, payLog: [], chatLog: [], money: 0, ride: 0 });
    }
    const g = (await this.ctx.storage.get("grace")) || {};
    for (const [pid, r] of Object.entries(g)) if (!P.has(pid)) P.set(pid, { ...r, ws: null, bucket: { t: now, n: 40 }, bad: 0, lastMsg: now, payLog: [], chatLog: [], ride: 0 });
    this.P = P;
  }

  async saveMeta() { if (this.meta) await this.ctx.storage.put("meta", this.meta); }
  async saveGrace() {
    const g = {};
    for (const p of this.P.values()) if (!p.ws) g[p.pid] = { pid: p.pid, sid: p.sid, name: p.name, look: p.look, col: p.col, joined: p.joined, cn: p.cn, lost: p.lost, st: p.st, money: p.money || 0, adm: p.adm || 0, ip: p.ip, frozen: !!p.frozen, freezePos: p.freezePos || null };
    await this.ctx.storage.put("grace", g);
  }
  async schedule(ms) {
    const at = Date.now() + (ms ?? (this.P && this.P.size ? TICK_MS : EMPTY_TTL_MS));
    const cur = await this.ctx.storage.getAlarm();
    if (!cur || cur > at || cur < Date.now()) await this.ctx.storage.setAlarm(at);
  }
  dirUpdate(del) {
    if (!this.meta) return;
    const body = JSON.stringify({ code: this.meta.code, name: this.meta.name, n: this.P ? [...this.P.values()].filter(p => p.ws).length : 0, max: this.meta.max, pub: this.meta.pub, created: this.meta.created, del: !!del });
    this.ctx.waitUntil(this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName("global")).fetch("https://dir/upd", { method: "POST", body }).catch(() => {}));
  }

  ownerSid() { const o = this.meta && this.P.get(this.meta.owner); return o ? o.sid : 0; }
  pub(p) { return { i: p.sid, n: p.name, look: p.look, col: p.col, own: !!(this.meta && this.meta.owner === p.pid), on: !!p.ws, st: p.st, rd: p.ride || 0, adm: this.isAdmin(p) }; }
  send(ws, o) { try { ws.send(JSON.stringify(o)); } catch (e) {} }
  bc(o, exceptPid) { const s = JSON.stringify(o); for (const p of this.P.values()) if (p.ws && p.pid !== exceptPid) { try { p.ws.send(s); } catch (e) {} } }
  bySid(sid) { for (const p of this.P.values()) if (p.sid === sid) return p; return null; }
  uniqueName(name, pid) {
    const taken = new Set([...this.P.values()].filter(p => p.pid !== pid).map(p => p.name.toLowerCase()));
    if (!taken.has(name.toLowerCase())) return name;
    for (let i = 2; i < 20; i++) { const n = (name.slice(0, 13) + " " + i); if (!taken.has(n.toLowerCase())) return n; }
    return name.slice(0, 10) + " " + rnd(3);
  }
  roomInfo() {
    const m = this.meta;
    return { code: m.code, name: m.name, max: m.max, owner: this.ownerSid(), t0: m.t0, tod0: m.tod0, w: m.w, now: Date.now(), pub: m.pub };
  }

  async fetch(req) {
    const url = new URL(req.url);
    await this.load();
    if (url.pathname === "/init") {
      if (this.meta) return new Response("exists", { status: 409 });
      const b = await req.json();
      this.meta = { code: b.code, name: b.name || ("Welt " + b.code), owner: b.owner, pub: !!b.pub, max: b.max || 5, t0: Date.now(), tod0: 9, w: "auto", nextSid: 1, created: Date.now(), emptySince: Date.now(), ban: [] };
      await this.saveMeta();
      this.dirUpdate();
      await this.ctx.storage.setAlarm(Date.now() + EMPTY_TTL_MS);
      return new Response("ok");
    }
    if (url.pathname === "/status") {
      if (!this.meta) return Response.json({ exists: false });
      const L = [...this.P.values()];
      return Response.json({ exists: true, name: this.meta.name, players: L.length, online: L.filter(p => p.ws).length, max: this.meta.max, pub: this.meta.pub, names: L.map(p => p.name), owner: (this.P.get(this.meta.owner) || {}).name || null, created: this.meta.created });
    }
    if (url.pathname === "/admin-status") {
      if (!this.meta) return Response.json({ exists: false });
      return Response.json({ exists: true, code: this.meta.code, name: this.meta.name, max: this.meta.max, created: this.meta.created, players: [...this.P.values()].map(p => ({ pid: p.pid, i: p.sid, n: p.name, on: !!p.ws, frozen: !!p.frozen, adm: this.isAdmin(p) })) });
    }
    if (url.pathname === "/admin-ban") {
      const b = await req.json().catch(() => ({})), pid = String(b.pid || "");
      if (!PID_RE.test(pid)) return Response.json({ ok: false, code: "bad_pid" }, { status: 400 });
      const p = this.P.get(pid);
      if (!p) return Response.json({ ok: true, removed: false });
      this.meta.ban = [...new Set([...(this.meta.ban || []), pid])].slice(-1000);
      await this.saveMeta();
      if (p.ws) { this.send(p.ws, { t: "err", code: "banned", msg: "Du wurdest global gesperrt" }); try { p.ws.close(4403, "banned"); } catch (e) {} }
      await this.remove(p, "banned");
      return Response.json({ ok: true, removed: true });
    }
    if (url.pathname === "/admin-troll") {
      const b = await req.json().catch(() => ({})), pid = String(b.pid || ""), action = String(b.action || "");
      if (!PID_RE.test(pid) || !["freeze", "unfreeze", "jail"].includes(action)) return Response.json({ ok: false, code: "bad_action" }, { status: 400 });
      const p = this.P.get(pid);
      if (!p || !p.ws) return Response.json({ ok: false, code: "offline" }, { status: 404 });
      if (action === "freeze" || action === "unfreeze") {
        p.frozen = action === "freeze";
        if (p.frozen) p.freezePos = p.st ? { x: p.st.x, y: p.st.y, z: p.st.z, h: p.st.h, c: p.st.c } : null;
        else delete p.freezePos;
        this.attach(p); await this.saveGrace();
        this.send(p.ws, { t: "adminfx", k: action, i: p.sid, sec: 0 });
        return Response.json({ ok: true, frozen: p.frozen });
      }
      const sec = num(b.sec, 30, 900, 180) | 0;
      p.frozen = false; delete p.freezePos; this.attach(p); await this.saveGrace();
      this.send(p.ws, { t: "adminfx", k: "jail", i: p.sid, sec, stars: 3 });
      return Response.json({ ok: true, sec });
    }
    if (url.pathname === "/ws") return this.accept(url, req);
    return new Response("not found", { status: 404 });
  }

  /* neue WebSocket-Verbindung */
  async accept(url, req) {
    const pair = new WebSocketPair();
    const client = pair[0], ws = pair[1];
    this.ctx.acceptWebSocket(ws);
    const fail = (code, msg) => {
      this.send(ws, { t: "err", code, msg });
      try { ws.close(4400, code); } catch (e) {}
      return new Response(null, { status: 101, webSocket: client });
    };
    if (!this.meta) return fail("notfound", "Raum existiert nicht (mehr)");
    if ((+url.searchParams.get("v") || 0) !== VERSION) return fail("version", "Bitte lade die Seite neu — neue Spielversion");
    const pid = url.searchParams.get("pid") || "";
    if (!PID_RE.test(pid)) return fail("badpid", "Ungültige Spieler-ID");
    const globalBan = await this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName("global")).fetch("https://dir/is-banned?pid=" + encodeURIComponent(pid)).then(r => r.json()).catch(() => ({ banned: false }));
    if (globalBan.banned) return fail("banned", "Du wurdest global gesperrt");
    if ((this.meta.ban || []).includes(pid)) return fail("kicked", "Du wurdest aus diesem Raum entfernt");
    const adminExp = +url.searchParams.get("adminExp") || 0;
    let look = { s: "#ff3d7f", p: "#1b1b24", cap: null };
    try { const l = JSON.parse(url.searchParams.get("look") || "{}"); look = { s: isCol(l.s) ? l.s : look.s, p: isCol(l.p) ? l.p : look.p, cap: isCol(l.cap) ? l.cap : null }; } catch (e) {}
    const now = Date.now();
    let p = this.P.get(pid), resumed = false;
    if (p) {
      resumed = true;
      if (p.ws) { this.send(p.ws, { t: "err", code: "replaced", msg: "Du bist in einem anderen Fenster mit diesem Raum verbunden" }); try { p.ws.close(4005, "replaced"); } catch (e) {} }
      p.ws = ws; p.cn = (p.cn || 0) + 1; p.lost = 0;
    } else {
      if (this.P.size >= this.meta.max && adminExp <= now) return fail("full", `Raum ist voll (${this.meta.max}/${this.meta.max} Spieler)`);
      const sid = this.meta.nextSid++;
      p = { pid, sid, name: "", look, col: COLORS[(sid - 1) % COLORS.length], joined: now, cn: 1, ws, st: null, stT: 0, lost: 0, money: 0, payLog: [], chatLog: [], ride: 0 };
      this.P.set(pid, p);
    }
    if (adminExp > now) p.adm = adminExp;
    p.name = this.uniqueName(clean(url.searchParams.get("name"), 16) || "Spieler", pid);
    p.look = look; p.bucket = { t: now, n: 40 }; p.bad = 0; p.lastMsg = now; p.ip = (req && req.headers.get("cf-connecting-ip")) || "local";
    this.attach(p);
    if (!this.P.has(this.meta.owner)) this.meta.owner = pid;
    this.meta.emptySince = 0;
    await this.saveMeta();
    await this.saveGrace();
    this.send(ws, { t: "welcome", v: VERSION, resumed, you: { i: p.sid, n: p.name, col: p.col, own: this.meta.owner === pid, adm: this.isAdmin(p) }, room: this.roomInfo(), players: [...this.P.values()].filter(q => q.pid !== pid).map(q => this.pub(q)) });
    if (p.frozen) this.send(ws, { t: "adminfx", k: "freeze", i: p.sid });
    this.bc({ t: resumed ? "back" : "join", p: this.pub(p) }, pid);
    this.dirUpdate();
    await this.schedule(TICK_MS);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, msg) {
    await this.load();
    const a = ws.deserializeAttachment();
    const p = a && this.P.get(a.pid);
    if (!p || p.ws !== ws) { try { ws.close(4005, "stale"); } catch (e) {} return; }
    const now = Date.now();
    p.lastMsg = now;
    // Begrenzung: im Mittel 25 Nachrichten/s, kurzzeitig bis 50
    const b = p.bucket; b.n = Math.min(50, b.n + (now - b.t) * 0.025); b.t = now;
    if (b.n < 1) { if (++p.bad > 400) this.kick(p, "rate", "Zu viele Nachrichten"); return; }
    b.n--;
    if (typeof msg !== "string" || msg.length > 2048) { p.bad += 5; return; }
    let m; try { m = JSON.parse(msg); } catch (e) { p.bad += 5; return; }
    if (!m || typeof m !== "object") return;
    switch (m.t) {
      case "s": return this.onState(p, m, now);
      case "ev": return this.onEvent(p, m);
      case "chat": return this.onChat(p, m, now);
      case "pay": return this.onPay(p, m, now);
      case "gift": return this.onGift(p, m, now);
      case "ride": return this.onRide(p, m);
      case "unride": if (p.ride) { const d = this.bySid(p.ride); p.ride = 0; if (d && d.ws) this.send(d.ws, { t: "ev", i: p.sid, k: "unride" }); } return;
      case "world": if (this.meta.owner === p.pid && WEATHER.has(m.w)) { this.meta.w = m.w; await this.saveMeta(); this.bc({ t: "world", w: m.w }); } return;
      case "kick": { if (this.meta.owner !== p.pid) return; const q = this.bySid(+m.i); if (q && q !== p) { this.meta.ban = [...(this.meta.ban || []), q.pid].slice(-20); await this.saveMeta(); this.kick(q, "kicked", "Der Raumbesitzer hat dich entfernt"); } return; }
      case "name": { const n = this.uniqueName(clean(m.n, 16) || p.name, p.pid); if (n !== p.name) { p.name = n; this.attach(p); this.bc({ t: "name", i: p.sid, n }); } return; }
      case "tp": return this.send(ws, { t: "tp", c: num(m.c, 0, 1e15, 0), s: Date.now() });
      case "adminlogin": return this.onAdminLogin(p, m, now);
      case "adm": return this.onAdmin(p, m, now);
      case "draft": return this.onDraft(p);
      case "bye": await this.remove(p, "left"); try { ws.close(1000, "bye"); } catch (e) {} return;
    }
  }

  attach(p) { try { p.ws && p.ws.serializeAttachment({ pid: p.pid, sid: p.sid, name: p.name, look: p.look, col: p.col, joined: p.joined, cn: p.cn, ip: p.ip, adm: p.adm || 0, frozen: !!p.frozen, freezePos: p.freezePos || null }); } catch (e) {} }
  isAdmin(p) { return !!(p && p.adm && p.adm > Date.now() && this.env.ADMIN_PROMO_CODE); }

  /* ---------- Admin: Anmeldung per Promocode (Cloudflare-Secret ADMIN_PROMO_CODE) ---------- */
  async onAdminLogin(p, m, now) {
    const secret = this.env.ADMIN_PROMO_CODE ? String(this.env.ADMIN_PROMO_CODE) : "";
    const res = (ok, code, extra) => this.send(p.ws, Object.assign({ t: "adminres", ok, code }, extra || {}));
    if (secret.length < 5) return res(false, "disabled");
    const lim = (await this.ctx.storage.get("admlim")) || {};
    for (const k of Object.keys(lim)) if (now - lim[k].t > 3600_000) delete lim[k];
    const kp = "p:" + p.pid, ki = "i:" + (p.ip || "local");
    const fp = lim[kp] && now - lim[kp].t < 15 * 60_000 ? lim[kp].n : 0, fi = lim[ki] ? lim[ki].n : 0;
    if (fp >= ADMIN_TRIES || fi >= ADMIN_TRIES_IP) return res(false, "locked", { wait: Math.ceil((15 * 60_000 - (now - (lim[kp] || lim[ki]).t)) / 60000) });
    const given = typeof m.code === "string" ? m.code.slice(0, 128) : "";
    const enc = new TextEncoder();
    const [a, b] = await Promise.all([crypto.subtle.digest("SHA-256", enc.encode(given)), crypto.subtle.digest("SHA-256", enc.encode(secret))]);
    let ok = false;
    try { ok = crypto.subtle.timingSafeEqual(a, b); } catch (e) { const x = new Uint8Array(a), y = new Uint8Array(b); let d = 0; for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i]; ok = d === 0; }
    if (!ok) {
      lim[kp] = { t: lim[kp] && now - lim[kp].t < 15 * 60_000 ? lim[kp].t : now, n: fp + 1 }; lim[ki] = { t: lim[ki] ? lim[ki].t : now, n: fi + 1 };
      await this.ctx.storage.put("admlim", lim);
      return res(false, "wrong", { left: Math.max(0, ADMIN_TRIES - fp - 1) });
    }
    delete lim[kp]; await this.ctx.storage.put("admlim", lim);
    p.adm = now + ADMIN_TTL_MS; this.attach(p); await this.saveGrace();
    res(true, "ok", { exp: p.adm, token: await adminToken(this.env, p.adm) });
    this.bc({ t: "admin", i: p.sid, on: true });
  }

  /* ---------- Admin-Befehle: jede Aktion wird hier geprüft ---------- */
  async onAdmin(p, m, now) {
    const res = (ok, code, extra) => this.send(p.ws, Object.assign({ t: "admres", cmd: String(m.cmd || "").slice(0, 12), ok, code }, extra || {}));
    if (!this.isAdmin(p)) { p.bad += 3; return res(false, p.adm ? "expired" : "denied"); }
    p.admLog = (p.admLog || []).filter(t => now - t < 10_000);
    if (p.admLog.length >= 20) return res(false, "rate");
    p.admLog.push(now);
    const target = () => { const q = this.bySid(+m.i); return q && q !== p ? q : null; };
    switch (m.cmd) {
      case "list": return res(true, "ok", { players: [...this.P.values()].map(q => ({ pid: q.pid, i: q.sid, n: q.name, on: !!q.ws, frozen: !!q.frozen, adm: this.isAdmin(q), c: q.st ? q.st.c : "", x: q.st ? Math.round(q.st.x) : 0, z: q.st ? Math.round(q.st.z) : 0, y: q.st ? Math.round(q.st.y) : 0, ri: q.st ? q.st.ri : "", hp: q.st ? q.st.hp : 0 })) });
      case "fly": { p.fly = !!m.on; this.bc({ t: "admin", i: p.sid, on: true, fly: p.fly }); return res(true, "ok", { on: p.fly }); }
      case "tpto": { const q = target(); if (!q || !q.st) return res(false, "target"); if (q.st.ri) return res(false, "inside");
        const a = Math.random() * 6.283; this.send(p.ws, { t: "admtp", x: q.st.x + Math.sin(a) * 3, y: q.st.y, z: q.st.z + Math.cos(a) * 3, c: q.st.c, why: "tpto", n: q.name }); return res(true, "ok"); }
      case "tpxyz": { const x = +m.x, z = +m.z, y = m.y == null || m.y === "" ? null : +m.y, c = m.c === "miami" ? "miami" : "bremen";
        if (!Number.isFinite(x) || !Number.isFinite(z) || Math.abs(x) > 50000 || Math.abs(z) > 50000 || (y != null && (!Number.isFinite(y) || y < -10 || y > 800))) return res(false, "coords");
        this.send(p.ws, { t: "admtp", x, y, z, c, why: "xyz" }); return res(true, "ok"); }
      case "bring": { const q = target(); if (!q || !q.ws) return res(false, "target"); if (!p.st || p.st.ri) return res(false, "inside");
        const a = Math.random() * 6.283; this.send(q.ws, { t: "admtp", x: p.st.x + Math.sin(a) * 3, y: p.st.y, z: p.st.z + Math.cos(a) * 3, c: p.st.c, why: "bring", n: p.name }); return res(true, "ok"); }
      case "spec": { if (!m.i) { p.spec = 0; return res(true, "ok", { i: 0 }); } const q = target(); if (!q) return res(false, "target"); p.spec = q.sid; return res(true, "ok", { i: q.sid }); }
      case "weather": { if (!WEATHER.has(m.w)) return res(false, "param"); this.meta.w = m.w; await this.saveMeta(); this.bc({ t: "world", w: m.w }); return res(true, "ok"); }
      case "time": { const h = +m.h; if (!Number.isFinite(h) || h < 0 || h >= 24) return res(false, "param"); this.meta.t0 = now; this.meta.tod0 = h; await this.saveMeta(); this.bc({ t: "world", t0: now, tod0: h }); return res(true, "ok"); }
      case "logout": { p.adm = 0; p.fly = false; p.spec = 0; this.attach(p); this.bc({ t: "admin", i: p.sid, on: false }); return res(true, "ok"); }
    }
    return res(false, "cmd");
  }

  /* ---------- Einberufung: höchstens einmal pro Spieler-ID (raumübergreifend) ---------- */
  async onDraft(p) {
    let ok = false;
    try { const r = await this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName("global")).fetch("https://dir/draft", { method: "POST", body: JSON.stringify({ pid: p.pid }) }); ok = (await r.json()).first === true; } catch (e) { ok = false; }
    this.send(p.ws, { t: "draftres", ok });
    if (ok) this.bc({ t: "ev", i: p.sid, k: "draft" }, p.pid);
  }

  onState(p, m, now) {
    const d = m.d && typeof m.d === "object" ? m.d : {};
    const st = {
      x: num(d.x, -60000, 60000, 0), y: num(d.y, -50, 3000, 0), z: num(d.z, -60000, 60000, 0), h: num(d.h, -7, 7, 0),
      vx: num(d.vx, -200, 200, 0), vz: num(d.vz, -200, 200, 0), an: num(d.an, 0, 4095, 0) | 0,
      m: isId(d.m, 24) ? d.m : "", cc: isCol(d.cc) ? d.cc : "", sp: num(d.sp, -200, 200, 0), sr: num(d.sr, -1, 1, 0),
      hp: Math.round(num(d.hp, 0, 500, 100)), w: isId(d.w, 16) ? d.w : "fist", c: d.c === "miami" ? "miami" : "bremen",
      ri: isId(d.ri, 32) ? d.ri : "", j: num(d.j, 0, 5, 0), rd: p.ride || 0, q: num(d.q, 0, 1e9, 0) | 0,
      rk: num(d.rk, 0, 9, 0) | 0, ad: this.isAdmin(p) ? 1 : 0,
    };
    if (p.frozen) {
      if (!p.freezePos) p.freezePos = p.st ? { x: p.st.x, y: p.st.y, z: p.st.z, h: p.st.h, c: p.st.c } : { x: st.x, y: st.y, z: st.z, h: st.h, c: st.c };
      Object.assign(st, p.freezePos, { vx: 0, vz: 0, m: "", sp: 0, j: 0 });
    }
    // Plausibilität: große Sprünge (Schnellreise, Flug, Krankenhaus …) werden markiert, damit andere nicht „durchs Bild fliegen“
    if (p.st && p.stT) {
      const dt = Math.max(0.05, (now - p.stT) / 1000);
      const lim = (st.m ? 140 : 20) * dt + 12;
      if (Math.hypot(st.x - p.st.x, st.z - p.st.z) > lim) st.tp = 1;
    }
    p.money = num(d.$, 0, 1e12, p.money || 0);
    p.st = st; p.stT = now;
    this.bc({ t: "s", i: p.sid, ts: now, d: st }, p.pid);
  }

  onEvent(p, m) {
    if (!EVENTS.has(m.k)) return;
    const e = { t: "ev", i: p.sid, k: m.k };
    for (const k of ["x", "y", "z", "tx", "ty", "tz", "h"]) if (m[k] != null) e[k] = num(m[k], -60000, 60000, 0);
    if (isId(m.m, 24)) e.m = m.m;
    if (isCol(m.cc)) e.cc = m.cc;
    if (isId(m.e, 16)) e.e = m.e;
    if (isId(m.w, 16)) e.w = m.w;
    this.bc(e, p.pid);
  }

  onChat(p, m, now) {
    p.chatLog = (p.chatLog || []).filter(t => now - t < 10_000);
    if (p.chatLog.length >= 6) return this.send(p.ws, { t: "err", code: "chatrate", msg: "Langsamer schreiben" });
    const text = clean(m.text, 80);
    if (!text) return;
    p.chatLog.push(now);
    this.bc({ t: "chat", i: p.sid, text }, p.pid);
  }

  /* Geld zwischen Spielern: der Server prüft Betrag, Häufigkeit und gemeldeten Kontostand und bestätigt erst dann */
  onPay(p, m, now) {
    const ref = clean(m.ref, 12);
    const to = this.bySid(+m.to), a = Math.round(num(m.a, 0, 50000, 0));
    const err = code => this.send(p.ws, { t: "payerr", ref, code });
    if (!to || to === p || !to.ws) return err("target");
    if (a < 1) return err("amount");
    p.payLog = (p.payLog || []).filter(t => now - t < 60_000);
    if (p.payLog.length >= 5) return err("rate");
    if ((p.money || 0) < a) return err("funds");
    p.payLog.push(now); p.money -= a;
    const tx = rnd(10);
    this.send(to.ws, { t: "paid", from: p.sid, a, tx });
    this.send(p.ws, { t: "payok", ref, to: to.sid, a, tx });
  }

  onGift(p, m, now) {
    const ref = clean(m.ref, 12);
    const to = this.bySid(+m.to);
    const err = code => this.send(p.ws, { t: "gifterr", ref, code });
    if (!to || to === p || !to.ws) return err("target");
    if (!isId(m.m, 24) || !isCol(m.col)) return err("car");
    p.giftLog = (p.giftLog || []).filter(t => now - t < 60_000);
    if (p.giftLog.length >= 3) return err("rate");
    p.giftLog.push(now);
    const tx = rnd(10);
    this.send(to.ws, { t: "gift", from: p.sid, m: m.m, col: m.col, tx });
    this.send(p.ws, { t: "giftok", ref, to: to.sid, tx });
  }

  /* Mitfahren: nur wenn der Fahrer wirklich in einem Auto sitzt, nah genug ist und noch Plätze frei sind */
  onRide(p, m) {
    const d = this.bySid(+m.to);
    const err = code => this.send(p.ws, { t: "rideerr", code });
    if (!d || d === p || !d.ws || !d.st || !d.st.m) return err("nocar");
    if (!p.st || Math.hypot(p.st.x - d.st.x, p.st.z - d.st.z) > 12) return err("far");
    const riders = [...this.P.values()].filter(q => q.ride === d.sid && q !== p).length;
    if (riders >= 3) return err("full");
    p.ride = d.sid;
    this.send(p.ws, { t: "rideok", to: d.sid });
    this.bc({ t: "ev", i: p.sid, k: "ride", to: d.sid }, p.pid);
  }

  kick(p, code, msg) {
    if (p.ws) { this.send(p.ws, { t: "err", code, msg }); try { p.ws.close(4403, code); } catch (e) {} }
    this.ctx.waitUntil(this.remove(p, code));
  }

  async remove(p, reason) {
    if (!this.P.has(p.pid)) return;
    this.P.delete(p.pid);
    for (const q of this.P.values()) if (q.ride === p.sid) { q.ride = 0; if (q.ws) this.send(q.ws, { t: "unride", i: p.sid }); }
    this.bc({ t: "left", i: p.sid, r: reason });
    if (this.meta && this.meta.owner === p.pid) {
      const next = [...this.P.values()].sort((a, b) => (b.ws ? 1 : 0) - (a.ws ? 1 : 0) || a.joined - b.joined)[0];
      if (next) { this.meta.owner = next.pid; this.bc({ t: "owner", i: next.sid }); }
    }
    if (this.meta && !this.P.size) this.meta.emptySince = Date.now();
    await this.saveMeta();
    await this.saveGrace();
    this.dirUpdate();
    if (!this.P.size) await this.ctx.storage.setAlarm(Date.now() + EMPTY_TTL_MS);
  }

  async lost(p) {
    if (!p.ws && p.lost) return;
    p.ws = null; p.lost = Date.now();
    this.bc({ t: "lost", i: p.sid });
    await this.saveGrace();
    this.dirUpdate();
    await this.schedule(GRACE_MS + 500);
  }

  async webSocketClose(ws, code, reason) {
    await this.load();
    const a = ws.deserializeAttachment();
    const p = a && this.P.get(a.pid);
    try { ws.close(1000, "closed"); } catch (e) {}
    if (!p || p.ws !== ws) return;
    if (code === 4100 || reason === "bye") await this.remove(p, "left");
    else await this.lost(p);
  }

  async webSocketError(ws) {
    await this.load();
    const a = ws.deserializeAttachment();
    const p = a && this.P.get(a.pid);
    if (p && p.ws === ws) await this.lost(p);
  }

  /* Wecker: Reservierungen ablaufen lassen, tote Verbindungen schließen, leere Räume löschen */
  async alarm() {
    await this.load();
    if (!this.meta) return;
    const now = Date.now();
    for (const p of [...this.P.values()]) {
      if (!p.ws && p.lost && now - p.lost > GRACE_MS) { await this.remove(p, "timeout"); continue; }
      if (p.ws) {
        let last = p.lastMsg || 0;
        try { const t = this.ctx.getWebSocketAutoResponseTimestamp(p.ws); if (t) last = Math.max(last, t.getTime()); } catch (e) {}
        if (now - last > STALE_MS) { try { p.ws.close(4008, "stale"); } catch (e) {} await this.lost(p); }
      }
    }
    if (!this.P.size) {
      const since = this.meta.emptySince || now;
      if (now - since >= EMPTY_TTL_MS - 1000) {
        this.dirUpdate(true);
        await this.ctx.storage.deleteAll();
        try { await this.ctx.storage.deleteAlarm(); } catch (e) {}
        this.meta = null; this.P = new Map();
        return;
      }
      await this.ctx.storage.setAlarm(since + EMPTY_TTL_MS);
      return;
    }
    const lostMin = Math.min(...[...this.P.values()].filter(p => !p.ws).map(p => p.lost + GRACE_MS + 200), now + TICK_MS);
    this.dirUpdate();
    await this.ctx.storage.setAlarm(Math.max(now + 1000, lostMin));
  }
}

/* ============================== RoomDirectory ============================== */
export class RoomDirectory extends DurableObject {
  constructor(ctx, env) { super(ctx, env); this.env = env; }

  async fetch(req) {
    const url = new URL(req.url), now = Date.now();
    if (url.pathname === "/admin-verify") {
      const b = await req.json().catch(() => ({}));
      const secret = this.env.ADMIN_PROMO_CODE ? String(this.env.ADMIN_PROMO_CODE) : "";
      if (secret.length < 5) return Response.json({ ok: false, code: "disabled" }, { status: 503 });
      const ip = String(b.ip || "local").slice(0, 80), given = typeof b.code === "string" ? b.code.slice(0, 128) : "";
      const lim = (await this.ctx.storage.get("admverify")) || {};
      for (const k of Object.keys(lim)) if (now - lim[k].t > 3600_000) delete lim[k];
      const old = lim[ip], hit = old && now - old.t < 15 * 60_000 ? old : { t: now, n: 0 };
      if (hit.n >= ADMIN_TRIES) return Response.json({ ok: false, code: "locked", wait: Math.ceil((15 * 60_000 - (now - hit.t)) / 60000) }, { status: 429 });
      if (!(await secretMatches(given, secret))) {
        hit.n++; lim[ip] = hit; await this.ctx.storage.put("admverify", lim);
        return Response.json({ ok: false, code: "wrong", left: Math.max(0, ADMIN_TRIES - hit.n) }, { status: 401 });
      }
      delete lim[ip]; await this.ctx.storage.put("admverify", lim);
      const exp = now + ADMIN_TTL_MS;
      return Response.json({ ok: true, code: "ok", exp, token: await adminToken(this.env, exp) });
    }
    if (url.pathname === "/allow") {
      const { ip } = await req.json().catch(() => ({}));
      const ips = (await this.ctx.storage.get("ips")) || {};
      for (const k of Object.keys(ips)) if (now - ips[k].t > 3600_000) delete ips[k];
      const r = ips[ip] || { t: now, n: 0 };
      if (r.n >= 30) return new Response("rate", { status: 429 });
      r.n++; ips[ip] = r;
      await this.ctx.storage.put("ips", ips);
      return new Response("ok");
    }
    if (url.pathname === "/upd") {
      const b = await req.json().catch(() => ({}));
      if (!CODE_RE.test(b.code || "")) return new Response("bad", { status: 400 });
      const rooms = (await this.ctx.storage.get("rooms")) || {};
      if (b.del || !b.pub || !(b.n > 0)) delete rooms[b.code];
      else rooms[b.code] = { n: b.n, max: b.max, t: now };
      await this.ctx.storage.put("rooms", rooms);
      const active = (await this.ctx.storage.get("activeRooms")) || {};
      if (b.del) delete active[b.code];
      else active[b.code] = { name: clean(b.name, 48) || ("Welt " + b.code), n: num(b.n, 0, 100, 0), max: num(b.max, 2, 20, 5), pub: !!b.pub, created: +b.created || now, t: now };
      await this.ctx.storage.put("activeRooms", active);
      return new Response("ok");
    }
    if (url.pathname === "/is-banned") {
      const pid = url.searchParams.get("pid") || "";
      return Response.json({ banned: PID_RE.test(pid) && !!(await this.ctx.storage.get("gban:" + pid)) });
    }
    if (url.pathname === "/admin-rooms") {
      const active = (await this.ctx.storage.get("activeRooms")) || {};
      let dirty = false;
      for (const [code, r] of Object.entries(active)) if (now - r.t > 24 * 3600_000) { delete active[code]; dirty = true; }
      const entries = Object.entries(active).slice(0, 200);
      const rooms = await Promise.all(entries.map(async ([code, r]) => {
        try {
          const status = await roomStub(this.env, code).fetch("https://room/admin-status").then(x => x.json());
          if (status.exists) return { ...status, pub: r.pub };
        } catch (e) {}
        delete active[code]; dirty = true; return null;
      }));
      if (dirty) await this.ctx.storage.put("activeRooms", active);
      const bans = await this.ctx.storage.list({ prefix: "gban:" });
      return Response.json({ ok: true, rooms: rooms.filter(Boolean).sort((a, b) => b.players.filter(p => p.on).length - a.players.filter(p => p.on).length || a.created - b.created), bans: [...bans.entries()].map(([k, v]) => ({ pid: k.slice(5), ...v })).slice(0, 200) });
    }
    if (url.pathname === "/admin-ban" || url.pathname === "/admin-unban") {
      const b = await req.json().catch(() => ({})), pid = String(b.pid || "");
      if (!PID_RE.test(pid)) return Response.json({ ok: false, code: "bad_pid" }, { status: 400 });
      const ban = url.pathname === "/admin-ban";
      if (ban) await this.ctx.storage.put("gban:" + pid, { name: clean(b.name, 32) || "Spieler", at: now });
      else await this.ctx.storage.delete("gban:" + pid);
      const active = (await this.ctx.storage.get("activeRooms")) || {};
      for (const [code, r] of Object.entries(active)) if (now - r.t > 24 * 3600_000) delete active[code];
      await this.ctx.storage.put("activeRooms", active);
      let removed = 0;
      if (ban) await Promise.all(Object.keys(active).slice(0, 200).map(async code => {
        try { const r = await roomStub(this.env, code).fetch("https://room/admin-ban", { method: "POST", body: JSON.stringify({ pid }) }); if ((await r.json()).removed) removed++; } catch (e) {}
      }));
      return Response.json({ ok: true, removed });
    }
    if (url.pathname === "/admin-troll") {
      const b = await req.json().catch(() => ({})), pid = String(b.pid || ""), action = String(b.action || "");
      if (!PID_RE.test(pid) || !["freeze", "unfreeze", "jail"].includes(action)) return Response.json({ ok: false, code: "bad_action" }, { status: 400 });
      const rooms = (await this.ctx.storage.get("activeRooms")) || {};
      if (!rooms[b.room]) return Response.json({ ok: false, code: "notfound" }, { status: 404 });
      return roomStub(this.env, b.room).fetch("https://room/admin-troll", { method: "POST", body: JSON.stringify({ pid, action, sec: b.sec }) });
    }
    if (url.pathname === "/draft") {
      const { pid } = await req.json().catch(() => ({}));
      if (!PID_RE.test(pid || "")) return Response.json({ first: false });
      const k = "draft:" + pid;
      if (await this.ctx.storage.get(k)) return Response.json({ first: false });
      await this.ctx.storage.put(k, now);
      return Response.json({ first: true });
    }
    if (url.pathname === "/list") {
      const rooms = (await this.ctx.storage.get("rooms")) || {};
      let ch = false;
      for (const [c, r] of Object.entries(rooms)) if (now - r.t > 6 * 3600_000) { delete rooms[c]; ch = true; }
      if (ch) await this.ctx.storage.put("rooms", rooms);
      const codes = Object.entries(rooms).filter(([, r]) => r.n < r.max).sort((a, b) => b[1].n - a[1].n).map(([c]) => c).slice(0, 10);
      return Response.json({ codes });
    }
    return new Response("not found", { status: 404 });
  }
}
