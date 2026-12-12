// Automatischer Servertest: node test/server-test.mjs [http://127.0.0.1:8787]
const BASE = process.argv[2] || "http://127.0.0.1:8787";
const WSB = BASE.replace(/^http/, "ws");
const sleep = ms => new Promise(r => setTimeout(r, ms));
const pid = () => Array.from({ length: 24 }, () => "abcdefghijklmnopqrstuvwxyz0123456789"[Math.floor(Math.random() * 36)]).join("");
let pass = 0, fail = 0;
const ok = (c, msg) => { if (c) { pass++; console.log("  ✓", msg); } else { fail++; console.log("  ✗", msg); } };
async function api(p, body) { const r = await fetch(BASE + p, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}); return { status: r.status, ...(await r.json()) }; }
function client(code, name, id = pid()) {
  return new Promise(res => {
    const c = { id, name, msgs: [], ws: null, closed: null };
    const ws = new WebSocket(`${WSB}/api/rooms/${code}/ws?v=1&pid=${id}&name=${encodeURIComponent(name)}&look=${encodeURIComponent(JSON.stringify({ s: "#123456", p: "#654321" }))}`);
    c.ws = ws;
    ws.onmessage = e => { const m = JSON.parse(e.data); c.msgs.push(m); if (m.t === "welcome" || m.t === "err") res(c); };
    ws.onclose = e => { c.closed = e.code; res(c); };
    c.send = o => ws.send(JSON.stringify(o));
    c.last = t => [...c.msgs].reverse().find(m => m.t === t);
    c.all = t => c.msgs.filter(m => m.t === t);
  });
}
console.log("Server:", BASE);
console.log("1) Health + Raum erstellen");
const h = await api("/api/health"); ok(h.ok && h.max === 5, "health ok, max=5");
const ownerPid = pid();
const cr = await api("/api/rooms", { pid: ownerPid, name: "Testwelt", pub: true }); ok(cr.ok && /^[A-Z2-9]{6}$/.test(cr.code), "Raum erstellt: " + cr.code);
const code = cr.code;
const st0 = await api("/api/rooms/" + code); ok(st0.exists && st0.players === 0, "Status: existiert, 0 Spieler");
const nf = await api("/api/rooms/ZZZZZZ"); ok(nf.exists === false, "Unbekannter Code → existiert nicht");
const nfws = await client("ZZZZZZ", "X"); ok(nfws.last("err") && nfws.last("err").code === "notfound", "WebSocket mit falschem Code → Fehler notfound");

console.log("2) Fünf Spieler, sechster wird abgewiesen");
const A = await client(code, "Davyd", ownerPid); ok(A.last("welcome") && A.last("welcome").you.own, "Ersteller verbunden und Besitzer");
const others = [];
for (const n of ["Bob", "Cem", "Dana", "Emil"]) others.push(await client(code, n));
ok(others.every(c => c.last("welcome")), "Spieler 2–5 verbunden");
const [B, C, D, E] = others;
await sleep(300);
ok(A.all("join").length === 4, "Besitzer sieht 4 join-Meldungen");
ok(E.last("welcome").players.length === 4, "5. Spieler bekommt 4 andere im Willkommenspaket");
const F = await client(code, "Fritz"); ok(F.last("err") && F.last("err").code === "full", "6. Spieler: „Raum ist voll“");
const st5 = await api("/api/rooms/" + code); ok(st5.players === 5 && st5.max === 5, "Status zeigt 5/5");

console.log("3) Zustand wird weitergeleitet, Absender vom Server gestempelt");
B.send({ t: "s", d: { x: 8031.5, y: 0.3, z: 66, h: 1.2, vx: 7, vz: 0, an: 1, hp: 90, w: "pistol", c: "bremen", $: 1500, i: 99 } });
await sleep(300);
const sB = A.last("s"); ok(sB && sB.i === B.last("welcome").you.i && sB.d.x === 8031.5 && sB.d.an === 1, "A empfängt Bs Position (Bewegung/Rennen)");
ok(sB && sB.d.$ === undefined, "Kontostand wird nicht an andere verraten");
B.send({ t: "s", d: { x: 9500, y: 0, z: 66, h: 0, c: "bremen", $: 1500 } }); await sleep(250);
ok(A.last("s").d.tp === 1, "Unplausibler Sprung wird als Teleport markiert");
B.send({ t: "s", d: { x: 9505, z: 66, y: 0.3, m: "gelik", cc: "#111111", sp: 22, sr: 0.3, c: "bremen", $: 1500 } }); await sleep(250);
ok(A.last("s").d.m === "gelik" && A.last("s").d.sp === 22, "Auto + Geschwindigkeit wird übertragen");
B.send({ t: "ev", k: "enter", m: "gelik", x: 9505, z: 66 }); await sleep(200);
ok(A.last("ev") && A.last("ev").k === "enter", "Einsteige-Ereignis kommt an");
B.send({ t: "ev", k: "hack", x: 1 }); await sleep(200);
ok(A.last("ev").k === "enter", "Unbekannte Ereignisse werden verworfen");

console.log("4) Geld: serverseitig geprüft");
const bid = B.last("welcome").you.i, aid = A.last("welcome").you.i;
B.send({ t: "pay", to: aid, a: 500, ref: "p1" }); await sleep(250);
ok(B.last("payok") && A.last("paid") && A.last("paid").a === 500 && A.last("paid").from === bid, "Überweisung 500 bestätigt");
B.send({ t: "pay", to: aid, a: 5000, ref: "p2" }); await sleep(250);
ok(B.last("payerr") && B.last("payerr").code === "funds", "Mehr als gemeldeter Kontostand → abgelehnt");
B.send({ t: "pay", to: aid, a: -100, ref: "p3" }); await sleep(200);
ok(B.last("payerr").code === "amount", "Negativer Betrag → abgelehnt");

console.log("5) Mitfahren");
C.send({ t: "s", d: { x: 9507, z: 67, y: 0.3, c: "bremen", $: 0 } }); await sleep(200);
C.send({ t: "ride", to: bid }); await sleep(250);
ok(C.last("rideok") && C.last("rideok").to === bid, "C darf bei B mitfahren");
D.send({ t: "s", d: { x: 100, z: 100, y: 0, c: "bremen" } }); await sleep(150); D.send({ t: "ride", to: bid }); await sleep(250);
ok(D.last("rideerr") && D.last("rideerr").code === "far", "D zu weit weg → abgelehnt");

console.log("6) Chat, Name, Ratenbegrenzung");
A.send({ t: "chat", text: "Hallo <b>alle</b>" }); await sleep(200);
ok(B.last("chat") && B.last("chat").text === "Hallo balle/b", "Chat kommt bereinigt an");
for (let i = 0; i < 400; i++) E.send({ t: "s", d: { x: 1, z: 1 } });
await sleep(600);
const got = A.all("s").filter(m => m.i === E.last("welcome").you.i).length;
ok(got > 20 && got < 120, "Flut von 400 Nachrichten wird gedrosselt (weitergeleitet: " + got + ")");

console.log("7) Verbindungsabbruch, Wiederverbinden, Besitzerwechsel");
const did = D.last("welcome").you.i;
D.ws.close(4001, "net"); await sleep(400);
ok(A.last("lost") && A.last("lost").i === did, "Andere sehen: D Verbindung verloren (Platz reserviert)");
const st4 = await api("/api/rooms/" + code); ok(st4.players === 5 && st4.online === 4, "Platz bleibt reserviert (5 Spieler, 4 online)");
const F2 = await client(code, "Fritz"); ok(F2.last("err") && F2.last("err").code === "full", "Reservierter Platz kann nicht weggeschnappt werden");
const D2 = await client(code, "Dana", D.id); await sleep(200);
ok(D2.last("welcome") && D2.last("welcome").resumed && D2.last("welcome").you.i === did, "D verbindet sich neu: gleiche ID, Sitzung fortgesetzt");
ok(A.last("back") && A.last("back").p.i === did, "Andere sehen: D ist zurück");
const D3 = await client(code, "Dana", D.id); await sleep(300);
ok(D2.last("err") && D2.last("err").code === "replaced", "Doppelte Verbindung: alte Verbindung wird ersetzt");
A.send({ t: "bye" }); await sleep(400);
const ow = B.last("owner"); ok(ow && ow.i !== aid, "Besitzer verlässt Raum → Besitz geht an " + (ow && ow.i) + ", Raum bleibt bestehen");
ok(B.ws.readyState === 1 && C.ws.readyState === 1, "Andere bleiben verbunden");
B.send({ t: "s", d: { x: 9510, z: 66, y: 0.3, c: "bremen" } }); await sleep(200);
ok(C.last("s") && C.last("s").i === bid, "Spiel läuft weiter (C sieht B)");

console.log("8) Schnellbeitritt + Meine Räume");
const q = await api("/api/quick"); ok(q.code === code, "Schnellbeitritt findet öffentlichen Raum mit freiem Platz");
const ms = await api("/api/rooms/status", { codes: [code, "ZZZZZZ"] }); ok(ms.rooms[0].exists && !ms.rooms[1].exists, "Meine Räume: Status mehrerer Codes");

for (const c of [B, C, D3, E]) c.send({ t: "bye" });
await sleep(500);
const stE = await api("/api/rooms/" + code); ok(stE.players === 0, "Alle weg → 0 Spieler (Raum wird nach 10 min gelöscht)");
console.log(`\nErgebnis: ${pass} bestanden, ${fail} fehlgeschlagen`);
process.exit(fail ? 1 : 0);
