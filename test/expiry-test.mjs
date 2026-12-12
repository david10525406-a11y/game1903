// Test: Reservierung läuft nach 30 s ab, leerer Raum wird gelöscht (Server mit --var EMPTY_TTL_SEC:15 starten)
const BASE = process.argv[2] || "http://127.0.0.1:8788", WSB = BASE.replace(/^http/, "ws");
const sleep = ms => new Promise(r => setTimeout(r, ms));
const pid = () => Array.from({ length: 24 }, () => "abcdefghijklmnopqrstuvwxyz0123456789"[Math.floor(Math.random() * 36)]).join("");
const api = async (p, b) => (await fetch(BASE + p, b ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) } : {})).json();
const cl = (code, n, id = pid()) => new Promise(res => { const c = { id, msgs: [] }; const ws = new WebSocket(`${WSB}/api/rooms/${code}/ws?v=1&pid=${id}&name=${n}`); c.ws = ws; ws.onmessage = e => { const m = JSON.parse(e.data); c.msgs.push(m); if (m.t === "welcome" || m.t === "err") res(c); }; c.last = t => [...c.msgs].reverse().find(m => m.t === t); c.pi = setInterval(() => { try { ws.send('{"t":"ping"}'); } catch (e) {} }, 5000); });
const o = pid(); const { code } = await api("/api/rooms", { pid: o, name: "Ablauf" });
const A = await cl(code, "A", o), B = await cl(code, "B");
const bid = B.last("welcome").you.i;
B.ws.close(4001, "net");
await sleep(1000); console.log("lost:", !!A.last("lost"));
await sleep(32000); const l = A.last("left"); console.log("nach 33 s left:", l && l.i === bid, l && l.r);
console.log("status:", JSON.stringify(await api("/api/rooms/" + code)));
A.ws.close(4001, "net"); await sleep(33000);
console.log("A weg, Raum noch da:", (await api("/api/rooms/" + code)).exists);
await sleep(17000);
console.log("nach TTL gelöscht:", (await api("/api/rooms/" + code)).exists === false);
process.exit(0);
