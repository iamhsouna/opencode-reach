"use strict";
/* End-to-end: a headless Chrome on a spare port, driven through the CLI and MCP. */
const test = require("node:test");
const assert = require("node:assert/strict");
const { execFile, spawn } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { findChrome } = require("../lib/browser");

const BIN = path.join(__dirname, "..", "bin", "browsectl.js");
const STATE = fs.mkdtempSync(path.join(os.tmpdir(), "reach-e2e-"));
const PORT = String(9400 + Math.floor(Math.random() * 400));
const ENV = { ...process.env, BROWSER_MODE: "managed", BROWSER_CDP_PORT: PORT, REACH_STATE_DIR: STATE, BROWSER_HEADLESS: "1" };

const PAGE = `<!doctype html><title>Test</title>
<h1>Hello reach</h1>
<form action="/done"><label for=q>Query</label><input id=q name=q value=old>
<select id=s><option>Apple</option><option value=b>Banana</option></select>
<input type=checkbox id=c><label for=c>Agree</label><button>Send</button></form>
<button type=button id=d onclick="document.title = confirm('sure?') ? 'yes' : 'no'">Danger</button>
<button type=button onclick="setTimeout(() => document.body.insertAdjacentHTML('beforeend', '<p>later</p>'), 300)">Later</button>`;

let server, base;
// Async on purpose: a blocking spawn would freeze the test's own HTTP server.
const run = (...args) => new Promise((resolve) => {
  execFile(process.execPath, [BIN, ...args], { env: ENV, encoding: "utf8", timeout: 60000 }, (e, stdout, stderr) => {
    resolve({ code: e ? (typeof e.code === "number" ? e.code : 1) : 0, out: (stdout || "").trim(), err: (stderr || "").trim() });
  });
});

const skip = !findChrome() && "Chrome/Chromium not installed";

test.before(async () => {
  if (skip) return;
  server = http.createServer((req, res) => {
    res.setHeader("content-type", "text/html");
    res.end(req.url.startsWith("/done") ? `<title>Done</title><p>${decodeURIComponent(req.url)}</p>` : PAGE);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (!skip) await run("close");
  if (server) {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
  fs.rmSync(STATE, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test("CLI: open, snapshot, type, select, click, dialogs, submit", { skip, timeout: 120000 }, async () => {
  let r = await run("open", `${base}/`);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /title: Test/);

  r = await run("snapshot");
  assert.match(r.out, /Hello reach/);
  assert.match(r.out, /\[0\] textbox "Query" value="old"/);
  assert.match(r.out, /\[1\] select value="Apple" options=\[Apple \| Banana\]/);
  assert.match(r.out, /\[2\] checkbox "Agree"/);

  assert.match((await run("type", "0", "cats & dogs")).out, /value is now "cats & dogs"/);
  assert.match((await run("select", "1", "banana")).out, /selected "Banana"/);
  await run("click", "2");
  assert.match((await run("snapshot", "--no-text")).out, /checkbox "Agree" \(checked\)/);
  assert.match((await run("type", "3", "x")).err, /not a text field/);

  r = await run("click", "4");
  assert.match(r.out, /dialog confirm: "sure\?" → dismissed/);
  assert.equal((await run("eval", "document.title")).out, "no");

  await run("click", "5");
  assert.match((await run("wait", "later", "--timeout", "5000")).out, /found/);

  r = await run("type", "0", "submit me", "--enter");
  assert.match(r.out, /navigated to .*\/done\?q=submit\+me/);
  assert.match((await run("eval", "location.pathname")).out, /\/done/);

  r = await run("click", "99");
  assert.equal(r.code, 1);
  assert.match(r.err, /run snapshot again/);
});

test("CLI: errors are clear", { skip, timeout: 60000 }, async () => {
  const r = await run("open", "http://127.0.0.1:1/");
  assert.equal(r.code, 1);
  assert.match(r.err, /could not load .*\(ERR_/);
  assert.match((await run("eval", "throw new Error('boom')")).err, /boom/);
  assert.equal((await run("nope")).code, 2);
});

test("user mode: attaches via the broker, never touches the user's tabs, never quits the browser", { skip, timeout: 120000 }, async () => {
  await run("open", `${base}/`); // make sure the (stand-in) browser is up, with one existing tab
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "reach-run-"));
  const UENV = { ...ENV, BROWSER_MODE: "user", BROWSER_USER_DATA_DIR: path.join(STATE, "chrome-profile"), XDG_RUNTIME_DIR: runDir, REACH_STATE_DIR: path.join(STATE, "u") };
  const urun = (...args) => new Promise((resolve) => {
    execFile(process.execPath, [BIN, ...args], { env: UENV, encoding: "utf8", timeout: 60000 }, (e, stdout, stderr) =>
      resolve({ code: e ? (typeof e.code === "number" ? e.code : 1) : 0, out: (stdout || "").trim(), err: (stderr || "").trim() }));
  });
  let r = await urun("snapshot");
  assert.equal(r.code, 1);
  assert.match(r.err, /no agent tab open/);
  r = await urun("status");
  assert.match(r.out, /mode: user — attached/);
  assert.ok(fs.readdirSync(path.join(runDir, "reach")).some((f) => f.endsWith(".sock")), "broker socket exists");
  r = await urun("open", `${base}/`);
  assert.match(r.out, /title: Test/);
  assert.match((await urun("snapshot")).out, /textbox "Query"/);
  assert.match((await urun("closetab", "0")).err, /not opened by the agent/);
  assert.match((await urun("closetab")).out, /closed: Test/);
  assert.match((await urun("close")).out, /disconnected/);
  assert.match((await run("status")).out, /mode: managed — up/, "browser still running");
  fs.rmSync(runDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test("MCP: initialize, list, call", { skip, timeout: 60000 }, async () => {
  const child = spawn(process.execPath, [BIN, "mcp"], { env: ENV, stdio: ["pipe", "pipe", "inherit"] });
  const replies = new Map();
  let buf = "";
  child.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); replies.set(m.id, m); }
  });
  const call = (id, method, params) => {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    return new Promise((res) => { const t = setInterval(() => { if (replies.has(id)) { clearInterval(t); res(replies.get(id)); } }, 20); });
  };
  const init = await call(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } });
  assert.equal(init.result.protocolVersion, "2025-06-18");
  const list = await call(2, "tools/list", {});
  assert.ok(list.result.tools.some((t) => t.name === "browser_snapshot"));
  const open = await call(3, "tools/call", { name: "browser_open", arguments: { url: `${base}/` } });
  assert.ok(!open.result.isError, JSON.stringify(open.result));
  const shot = await call(4, "tools/call", { name: "browser_screenshot", arguments: {} });
  assert.equal(shot.result.content[1].type, "image");
  const bad = await call(5, "tools/call", { name: "browser_click", arguments: { ref: 999 } });
  assert.equal(bad.result.isError, true);
  const unknown = await call(6, "nope/method", {});
  assert.equal(unknown.error.code, -32601);
  child.stdin.end();
  await new Promise((r) => child.on("exit", r));
});
