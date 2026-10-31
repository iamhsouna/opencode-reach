"use strict";
/*
 * Minimal Chrome DevTools Protocol client.
 *
 * Transports: a DevTools WebSocket (ws://…) or the reach broker's Unix socket
 * (unix:/path), which multiplexes one approved browser connection.
 * Tabs are driven through flattened sessions (Target.attachToTarget), so a
 * single connection serves the browser and every tab.
 *
 * Every command has a timeout, and pending calls/waiters are rejected when the
 * connection closes, so a crashed tab can never hang the caller.
 */

const net = require("node:net");

class CDP {
  constructor(url, { timeout = 30000 } = {}) {
    this.url = url;
    this.timeout = timeout;
    this.id = 0;
    this.pending = new Map();
    this.listeners = new Map(); // method -> Set<{fn, sessionId}>
    this.waiters = new Set();
    this.closed = false;
  }

  async connect(timeoutMs = 5000) {
    if (this.url.startsWith("unix:")) return this._connectUnix(this.url.slice(5), timeoutMs);
    if (typeof WebSocket !== "function") {
      throw new Error(`Node ${process.versions.node} has no global WebSocket; Node 22+ is required`);
    }
    const ws = new WebSocket(this.url);
    this._write = (s) => ws.send(s);
    this._end = () => { try { ws.close(); } catch {} };
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { reject(new Error(`timed out connecting to ${this.url}`)); this._end(); }, timeoutMs);
      ws.addEventListener("open", () => { clearTimeout(timer); resolve(); }, { once: true });
      ws.addEventListener("error", (e) => {
        clearTimeout(timer);
        reject(new Error(`cannot connect to the DevTools websocket (${(e && e.message) || "connection refused"})`));
      }, { once: true });
    });
    ws.addEventListener("message", (ev) => this._onMessage(typeof ev.data === "string" ? ev.data : Buffer.from(ev.data).toString("utf8")));
    ws.addEventListener("close", () => this._onClose());
    ws.addEventListener("error", () => {});
  }

  _connectUnix(sockPath, timeoutMs) {
    return new Promise((resolve, reject) => {
      const sock = net.createConnection(sockPath);
      const timer = setTimeout(() => { sock.destroy(); reject(new Error(`timed out connecting to ${sockPath}`)); }, timeoutMs);
      let buf = "";
      sock.setEncoding("utf8");
      sock.once("connect", () => { clearTimeout(timer); resolve(); });
      sock.once("error", (e) => { clearTimeout(timer); reject(e); });
      sock.on("data", (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf("\n")) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (line) this._onMessage(line); }
      });
      sock.on("close", () => this._onClose());
      sock.on("error", () => {});
      this._write = (s) => sock.write(s + "\n");
      this._end = () => sock.end();
    });
  }

  _onMessage(data) {
    let m;
    try { m = JSON.parse(data); } catch { return; }
    if (m.id !== undefined) {
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.error) p.reject(new Error(`${p.method}: ${m.error.message || JSON.stringify(m.error)}`));
      else p.resolve(m.result || {});
      return;
    }
    if (m.method) {
      const subs = this.listeners.get(m.method);
      if (subs) for (const s of [...subs]) if (s.sessionId === m.sessionId) { try { s.fn(m.params || {}); } catch {} }
    }
  }

  _onClose() {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error(`${p.method}: connection closed (the tab or browser may have closed)`));
    }
    this.pending.clear();
    for (const w of [...this.waiters]) w.cancel();
  }

  send(method, params = {}, timeoutMs = this.timeout, sessionId) {
    if (this.closed) return Promise.reject(new Error(`${method}: connection closed`));
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method}: timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      const msg = { id, method, params };
      if (sessionId) msg.sessionId = sessionId;
      try { this._write(JSON.stringify(msg)); } catch (e) { clearTimeout(timer); this.pending.delete(id); reject(e); }
    });
  }

  on(method, fn, sessionId) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    const entry = { fn, sessionId };
    this.listeners.get(method).add(entry);
    return () => this.listeners.get(method).delete(entry);
  }

  /** Resolve with the params of the next matching event, or null on timeout/close. */
  waitFor(method, predicate, timeoutMs, sessionId) {
    let off, timer, waiter;
    const promise = new Promise((resolve) => {
      const done = (v) => { clearTimeout(timer); if (off) off(); this.waiters.delete(waiter); resolve(v); };
      waiter = { cancel: () => done(null) };
      this.waiters.add(waiter);
      off = this.on(method, (params) => { if (!predicate || predicate(params)) done(params); }, sessionId);
      timer = setTimeout(() => done(null), timeoutMs);
    });
    promise.cancel = () => waiter.cancel();
    return promise;
  }

  /** A view of this connection scoped to one attached target. */
  session(sessionId) {
    return {
      sessionId,
      send: (method, params = {}, timeoutMs) => this.send(method, params, timeoutMs ?? this.timeout, sessionId),
      on: (method, fn) => this.on(method, fn, sessionId),
      waitFor: (method, predicate, timeoutMs) => this.waitFor(method, predicate, timeoutMs, sessionId),
    };
  }

  close() {
    for (const w of [...this.waiters]) w.cancel();
    if (this._end) this._end();
  }
}

module.exports = { CDP };
