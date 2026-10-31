"use strict";
/*
 * reach browser broker.
 *
 * Browsers attached through chrome://inspect/#remote-debugging ask the user to
 * approve EVERY new DevTools connection. The broker holds one approved
 * connection and multiplexes it to any number of local clients (CLI calls, MCP
 * servers) over a Unix socket in a private directory, so the user approves
 * once per browser session.
 *
 * usage: node broker.js <ws-url> <socket-path>
 * Exits when the browser connection closes or on SIGTERM.
 */

const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");

const [wsUrl, sockPath] = process.argv.slice(2);
if (!wsUrl || !sockPath) { console.error("usage: broker.js <ws-url> <socket-path>"); process.exit(2); }
const statusFile = sockPath.replace(/\.sock$/, ".status");
const pidFile = sockPath.replace(/\.sock$/, ".pid");
const setStatus = (s) => { try { fs.writeFileSync(statusFile, JSON.stringify({ ...s, pid: process.pid, at: Date.now() })); } catch {} };

let server = null;
const clients = new Set();
const inflight = new Map(); // broker id -> { client, id, method }
const owner = new Map();    // sessionId -> client
let nextId = 0;

function cleanup(code) {
  try { if (server) server.close(); } catch {}
  for (const f of [sockPath, pidFile]) { try { fs.unlinkSync(f); } catch {} }
  process.exit(code);
}

fs.mkdirSync(path.dirname(sockPath), { recursive: true, mode: 0o700 });
try { fs.unlinkSync(sockPath); } catch {}
setStatus({ state: "connecting" });

const ws = new WebSocket(wsUrl);
const send = (obj) => ws.send(JSON.stringify(obj));

ws.addEventListener("error", (e) => {
  setStatus({ state: "failed", error: (e && e.message) || "connection refused or not approved" });
  cleanup(1);
});

ws.addEventListener("close", () => { setStatus({ state: "closed" }); cleanup(0); });

ws.addEventListener("open", () => {
  server = net.createServer((sock) => {
    const client = { sock, sessions: new Set() };
    clients.add(client);
    let buf = "";
    sock.setEncoding("utf8");
    sock.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        let m;
        try { m = JSON.parse(line); } catch { continue; }
        if (m.id === undefined || !m.method) continue;
        const id = ++nextId;
        inflight.set(id, { client, id: m.id, method: m.method });
        send({ ...m, id });
      }
    });
    const drop = () => {
      if (!clients.delete(client)) return;
      // Detach whatever this client left attached so tabs are not left in a debugged state.
      for (const sid of client.sessions) {
        owner.delete(sid);
        const id = ++nextId;
        inflight.set(id, { client: null });
        send({ id, method: "Target.detachFromTarget", params: { sessionId: sid } });
      }
    };
    sock.on("close", drop);
    sock.on("error", drop);
  });
  server.listen(sockPath, () => {
    try { fs.chmodSync(sockPath, 0o600); } catch {}
    try { fs.writeFileSync(pidFile, String(process.pid)); } catch {}
    setStatus({ state: "ready" });
  });
});

ws.addEventListener("message", (ev) => {
  const data = typeof ev.data === "string" ? ev.data : Buffer.from(ev.data).toString("utf8");
  let m;
  try { m = JSON.parse(data); } catch { return; }
  if (m.id !== undefined) {
    const entry = inflight.get(m.id);
    if (!entry) return;
    inflight.delete(m.id);
    if (!entry.client || !clients.has(entry.client)) return;
    if (entry.method === "Target.attachToTarget" && m.result && m.result.sessionId) {
      entry.client.sessions.add(m.result.sessionId);
      owner.set(m.result.sessionId, entry.client);
    }
    entry.client.sock.write(JSON.stringify({ ...m, id: entry.id }) + "\n");
    return;
  }
  if (m.method === "Target.detachedFromTarget" && m.params) {
    const c = owner.get(m.params.sessionId);
    if (c) c.sessions.delete(m.params.sessionId);
    owner.delete(m.params.sessionId);
  }
  const line = data + "\n";
  if (m.sessionId) {
    const c = owner.get(m.sessionId);
    if (c && clients.has(c)) c.sock.write(line);
  } else {
    for (const c of clients) c.sock.write(line);
  }
});

for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(sig, () => { try { ws.close(); } catch {} cleanup(0); });
