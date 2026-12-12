// Admin- und Einberufungs-Test. Start: ADMIN_TEST_CODE=<lokaler Testcode> node test/admin-test.mjs [Server]
// Der Server muss mit demselben Wert gestartet sein: npx wrangler dev --var ADMIN_PROMO_CODE:<lokaler Testcode>
// (Nur ein Wegwerf-Wert für den lokalen Test – niemals den echten Code hier eintragen.)
const BASE = process.argv[2] || "http://127.0.0.1:8787", WSB = BASE.replace(/^http/, "ws"), CODE = process.env.ADMIN_TEST_CODE || "";
const sleep = ms => new Promise(r => setTimeout(r, ms));
const pid = () => Array.from({ length: 24 }, () => "abcdefghijklmnopqrstuvwxyz0123456789"[Math.floor(Math.random() * 36)]).join("");
let pass = 0, fail = 0; const ok = (c, m) => { c ? pass++ : fail++; console.log(c ? "  ✓" : "  ✗", m); };
const api = async (p, b) => (await fetch(BASE + p, b ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) } : {})).json();
const cl = (code, n, id = pid()) => new Promise(res => { const c = { id, msgs: [] }; const ws = new WebSocket(`${WSB}/api/rooms/${code}/ws?v=1&pid=${id}&name=${n}`); c.ws = ws;
  ws.onmessage = e => { const m = JSON.parse(e.data); c.msgs.push(m); if (m.t === "welcome" || m.t === "err") res(c); }; c.send = o => ws.send(JSON.stringify(o)); c.last = t => [...c.msgs].reverse().find(m => m.t === t); });
const h = await api("/api/health");
console.log("Admin auf dem Server eingerichtet:", h.admin);
const o = pid(); const { code } = await api("/api/rooms", { pid: o, name: "Admintest" });
const A = await cl(code, "Admin", o), B = await cl(code, "Bob"), C = await cl(code, "Cem");
const bid = B.last("welcome").you.i, cid = C.last("welcome").you.i, aid = A.last("welcome").you.i;
B.send({ t: "s", d: { x: 8100, y: 0.3, z: 50, c: "bremen" } }); C.send({ t: "s", d: { x: 8200, y: 0.3, z: 90, c: "bremen" } }); A.send({ t: "s", d: { x: 8000, y: 0.3, z: 0, c: "bremen" } }); await sleep(300);
console.log("1) Normaler Spieler ohne Sitzung");
for (const cmd of [{ cmd: "fly", on: true }, { cmd: "tpto", i: cid }, { cmd: "bring", i: cid }, { cmd: "tpxyz", x: 1, z: 1 }, { cmd: "spec", i: cid }, { cmd: "list" }, { cmd: "time", h: 3 }]) B.send(Object.assign({ t: "adm" }, cmd));
B.send({ t: "s", d: { x: 8100, z: 50, c: "bremen", isAdmin: true, ad: 1, adm: true } }); B.send({ t: "admin", on: true }); B.send({ t: "admtp", x: 0, z: 0 });
await sleep(500);
const res = B.msgs.filter(m => m.t === "admres");
ok(res.length === 7 && res.every(m => !m.ok && m.code === "denied"), "alle 7 Admin-Befehle abgelehnt (denied)");
ok(!C.msgs.some(m => m.t === "admtp") && !B.msgs.some(m => m.t === "admtp"), "kein Teleport ausgelöst");
ok(A.last("s") && A.last("s").d.ad === 0, "gefälschtes isAdmin/ad im Zustand wird vom Server überschrieben (ad=0)");
console.log("2) Falscher Code + Begrenzung");
for (let i = 0; i < 6; i++) { B.send({ t: "adminlogin", code: "falsch" + i }); await sleep(120); }
const lr = B.msgs.filter(m => m.t === "adminres");
if (h.admin) { ok(lr.slice(0, 5).every(m => !m.ok && m.code === "wrong") && lr[5].code === "locked", "5 Fehlversuche, dann gesperrt: " + lr.map(m => m.code).join(",")); }
else ok(lr.every(m => m.code === "disabled"), "ohne Secret: Admin-Login deaktiviert");
if (h.admin && CODE) {
  B.send({ t: "adminlogin", code: CODE }); await sleep(300);
  ok(B.last("adminres").code === "locked", "auch der richtige Code wird während der Sperre abgelehnt");
  console.log("3) Richtiger Code");
  A.send({ t: "adminlogin", code: CODE }); await sleep(400);
  ok(A.last("adminres") && A.last("adminres").ok, "Admin-Sitzung erteilt (gültig bis " + new Date(A.last("adminres").exp).toLocaleTimeString() + ")");
  ok(B.last("admin") && B.last("admin").i === aid, "andere Spieler sehen: Davyd ist Admin");
  A.send({ t: "adm", cmd: "list" }); await sleep(250); const L = A.last("admres"); ok(L.ok && L.players.length === 3, "Spielerliste: " + L.players.map(p => p.n + "@" + p.x + "," + p.z).join(" "));
  A.send({ t: "adm", cmd: "tpto", i: cid }); await sleep(250); const tp = A.last("admtp"); ok(tp && Math.hypot(tp.x - 8200, tp.z - 90) < 4, "Teleport zu Cem: " + tp.x.toFixed(1) + "," + tp.z.toFixed(1));
  A.send({ t: "adm", cmd: "tpxyz", x: 8050, y: 20, z: 60, c: "bremen" }); await sleep(250); ok(A.last("admtp").x === 8050 && A.last("admtp").y === 20, "Teleport zu Koordinaten");
  A.send({ t: "adm", cmd: "tpxyz", x: "abc", z: 1e9 }); await sleep(250); ok(A.last("admres").code === "coords", "ungültige Koordinaten abgelehnt");
  A.send({ t: "adm", cmd: "bring", i: bid }); await sleep(250); ok(B.last("admtp") && B.last("admtp").why === "bring", "Bob wird zum Admin geholt");
  A.send({ t: "adm", cmd: "fly", on: true }); await sleep(250); ok(A.last("admres").on === true && C.last("admin").fly === true, "Fliegen an, für alle sichtbar");
  A.send({ t: "adm", cmd: "spec", i: cid }); await sleep(250); ok(A.last("admres").i === cid, "Beobachten von Cem bestätigt");
  A.send({ t: "adm", cmd: "time", h: 22 }); await sleep(250); ok(C.last("world") && C.last("world").tod0 === 22, "Uhrzeit für den Raum gesetzt");
  A.send({ t: "s", d: { x: 8050, y: 20, z: 60, c: "bremen" } }); await sleep(200); ok(C.last("s").d.ad === 1, "Server markiert den Admin im Zustand (ad=1)");
  A.ws.close(4001, "net"); await sleep(500); const A2 = await cl(code, "Admin", o); await sleep(200);
  A2.send({ t: "adm", cmd: "list" }); await sleep(250); ok(A2.last("admres").ok, "Sitzung bleibt nach kurzem Verbindungsabbruch erhalten");
  A2.send({ t: "adm", cmd: "logout" }); await sleep(200); A2.send({ t: "adm", cmd: "list" }); await sleep(250); ok(A2.last("admres").code === "denied", "nach Abmelden keine Rechte mehr");
}
console.log("4) Einberufung nur einmal pro Spieler");
C.send({ t: "draft" }); await sleep(300); C.send({ t: "draft" }); await sleep(300);
const dr = C.msgs.filter(m => m.t === "draftres"); ok(dr[0].ok === true && dr[1].ok === false, "1. Anfrage ja, 2. nein");
const { code: code2 } = await api("/api/rooms", { pid: pid(), name: "Raum2" }); const C2 = await cl(code2, "Cem", C.id); C2.send({ t: "draft" }); await sleep(300);
ok(C2.last("draftres").ok === false, "auch in einem anderen Raum nicht erneut");
console.log(`\nErgebnis: ${pass} bestanden, ${fail} fehlgeschlagen`); process.exit(fail ? 1 : 0);
