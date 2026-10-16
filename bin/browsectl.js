#!/usr/bin/env node
/*
 * browsectl — part of opencode-reach.
 *
 * A tiny, dependency-free browser controller. Drives a real Chrome over the
 * DevTools Protocol (CDP) so an agent can browse the web through ordinary shell
 * commands — including harnesses where MCP tool types are restricted.
 *
 * Uses only Node built-ins (global fetch + global WebSocket, Node >= 22).
 *
 * Chrome runs in its own persistent profile (~/.local/share/reach/chrome-profile)
 * so it never touches your normal browser session. Set BROWSER_PROFILE_DIR to
 * share your real profile instead.
 */

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const PORT = Number(process.env.BROWSER_CDP_PORT || 9222);
const BASE = `http://127.0.0.1:${PORT}`;
const HOME = os.homedir();
const STATE_DIR = path.join(HOME, ".local", "share", "reach");
// Dedicated profile by default: never touches the user's normal Chrome session.
// Point BROWSER_PROFILE_DIR at your real profile (e.g. ~/.config/google-chrome)
// if you want the agent to share your logins.
const PROFILE_DIR =
  process.env.BROWSER_PROFILE_DIR || path.join(HOME, ".local", "share", "reach", "chrome-profile");
const STATE_FILE = path.join(STATE_DIR, "state.json");
const CHROME_BIN =
  process.env.CHROME_BIN ||
  ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser"]
    .find((p) => { try { return fs.existsSync(p); } catch { return false; } }) ||
  "google-chrome";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------- CDP core -------------------------------- */

class CDP {
  constructor(wsUrl) { this.wsUrl = wsUrl; this.id = 0; this.pending = new Map(); }
  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((res, rej) => {
      this.ws.onopen = res;
      this.ws.onerror = (e) => rej(new Error("websocket error: " + (e.message || "connect failed")));
    });
    this.ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) {
        const { res, rej } = this.pending.get(m.id);
        this.pending.delete(m.id);
        if (m.error) rej(new Error(m.error.message || JSON.stringify(m.error)));
        else res(m.result);
      }
    };
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((res, rej) => {
      this.pending.set(id, { res, rej });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  close() { try { this.ws.close(); } catch {} }
}

async function httpJson(url, opts) {
  const r = await fetch(url, opts);
  return r.json();
}

async function cdpAvailable() {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 1500);
    await fetch(`${BASE}/json/version`, { signal: ctrl.signal });
    clearTimeout(t);
    return true;
  } catch { return false; }
}

async function pages() {
  const list = await httpJson(`${BASE}/json/list`);
  return list.filter((t) => t.type === "page" && !t.url.startsWith("devtools://"));
}

function readState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, "utf8")); } catch { return {}; }
}
function writeState(s) {
  // The agent's sandbox may not allow writing outside the workspace; never fail
  // the command over bookkeeping.
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(s));
  } catch {}
}

async function currentPage(makeIfMissing = true) {
  const ps = await pages();
  const st = readState();
  let p = ps.find((t) => t.id === st.current);
  if (!p) p = ps.find((t) => t.url && t.url !== "about:blank") || ps[0];
  if (!p && makeIfMissing) {
    p = await httpJson(`${BASE}/json/new?${encodeURIComponent("about:blank")}`, { method: "PUT" });
    await sleep(200);
  }
  if (p) writeState({ ...readState(), current: p.id });
  return p;
}

async function withPage(fn) {
  const p = await currentPage();
  if (!p) throw new Error("no page available");
  const cdp = new CDP(p.webSocketDebuggerUrl);
  await cdp.connect();
  try { return await fn(cdp); } finally { cdp.close(); }
}

async function evaluate(cdp, expression) {
  const r = await cdp.send("Runtime.evaluate", {
    expression, returnByValue: true, awaitPromise: true,
  });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || "JS error");
  return r.result ? r.result.value : undefined;
}

async function waitForLoad(cdp, timeoutMs = 30000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const rs = await evaluate(cdp, "document.readyState");
      if (rs === "complete") return true;
    } catch {}
    await sleep(200);
  }
  return false;
}

/* ------------------------------- commands -------------------------------- */

async function launch(headless) {
  if (await cdpAvailable()) {
    console.log(`Chrome already listening on ${BASE}`);
    return;
  }
  fs.mkdirSync(PROFILE_DIR, { recursive: true });
  const args = [
    `--remote-debugging-port=${PORT}`,
    "--remote-allow-origins=*",
    `--user-data-dir=${PROFILE_DIR}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--window-size=1280,900",
    "--disable-features=Translate,MediaRouter",
  ];
  if (headless) args.push("--headless=new", "--disable-gpu");
  else args.push("--start-maximized");
  args.push("about:blank");

  const child = spawn(CHROME_BIN, args, { detached: true, stdio: "ignore" });
  child.unref();

  for (let i = 0; i < 60; i++) {
    await sleep(300);
    if (await cdpAvailable()) {
      console.log(`Chrome launched (${headless ? "headless" : "headful"}) on ${BASE}`);
      console.log(`profile: ${PROFILE_DIR}`);
      return;
    }
  }
  throw new Error("Chrome did not open the debugging port in time");
}

async function openTab(url) {
  if (!/^[a-z]+:\/\//i.test(url) && !url.startsWith("about:")) url = "https://" + url;
  const t = await httpJson(`${BASE}/json/new?${encodeURIComponent(url)}`, { method: "PUT" });
  await sleep(300);
  writeState({ ...readState(), current: t.id });
  return withPage(async (cdp) => {
    await cdp.send("Page.enable");
    await waitForLoad(cdp);
    console.log(await evaluate(cdp, "JSON.stringify({title:document.title,url:location.href})"));
  });
}

async function goto(url, useNewTab = false) {
  if (useNewTab) return openTab(url);
  if (!/^[a-z]+:\/\//i.test(url) && !url.startsWith("about:")) url = "https://" + url;
  return withPage(async (cdp) => {
    await cdp.send("Page.enable");
    await cdp.send("Page.navigate", { url });
    await waitForLoad(cdp);
    const info = await evaluate(cdp, "JSON.stringify({title:document.title,url:location.href})");
    console.log(info);
  });
}

async function listTabs() {
  const ps = await pages();
  const st = readState();
  ps.forEach((p) => console.log(`${p.id === st.current ? "*" : " "} ${p.title} — ${p.url}`));
  if (!ps.length) console.log("(no tabs)");
}

async function text() {
  return withPage(async (cdp) => {
    const t = await evaluate(cdp, "document.body ? document.body.innerText : ''");
    console.log(t || "(empty)");
  });
}

async function html() {
  return withPage(async (cdp) => {
    const h = await evaluate(cdp, "document.documentElement ? document.documentElement.outerHTML : ''");
    console.log(h.slice(0, 200000));
  });
}

const SNAPSHOT_JS = `(() => {
  const sel = 'a,button,input,select,textarea,[role="button"],[role="link"],[role="textbox"],[role="checkbox"],[role="tab"],[contenteditable="true"],[onclick]';
  const els = [...document.querySelectorAll(sel)].filter((e) => {
    const r = e.getBoundingClientRect();
    const s = getComputedStyle(e);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && r.top < 100000;
  });
  els.forEach((e, i) => e.setAttribute('data-codex-ref', String(i)));
  const items = els.map((e, i) => ({
    ref: i,
    tag: e.tagName.toLowerCase(),
    type: e.getAttribute('type') || '',
    text: (e.innerText || e.value || e.getAttribute('placeholder') || e.getAttribute('aria-label') || e.getAttribute('title') || '').trim().replace(/\\s+/g, ' ').slice(0, 120),
    href: e.tagName === 'A' ? (e.getAttribute('href') || '').slice(0, 200) : undefined,
    name: e.getAttribute('name') || undefined,
  }));
  return JSON.stringify({
    title: document.title,
    url: location.href,
    text: (document.body ? document.body.innerText : '').replace(/\\n{3,}/g, '\\n\\n').slice(0, 6000),
    items,
  });
})()`;

async function snapshot() {
  return withPage(async (cdp) => {
    const raw = await evaluate(cdp, SNAPSHOT_JS);
    const d = JSON.parse(raw);
    console.log(`# ${d.title}\n${d.url}\n`);
    console.log(`## Page text\n${d.text || "(none)"}\n`);
    console.log(`## Interactive elements (use their ref with: click <ref> / type <ref> <text>)`);
    for (const it of d.items) {
      const extra = it.type ? `[${it.type}]` : "";
      const href = it.href ? ` -> ${it.href}` : "";
      const name = it.name ? ` name="${it.name}"` : "";
      console.log(`[${it.ref}] <${it.tag}>${extra}${name} "${it.text}"${href}`);
    }
  });
}

async function click(ref) {
  return withPage(async (cdp) => {
    const expr = `(() => {
      const el = document.querySelector('[data-codex-ref="${ref}"]');
      if (!el) return 'ERROR: no element with ref ${ref}; run snapshot again';
      el.scrollIntoView({block:'center'});
      el.click();
      return 'clicked ' + el.tagName.toLowerCase() + ' "' + (el.innerText||el.value||'').trim().slice(0,80) + '"';
    })()`;
    console.log(await evaluate(cdp, expr));
    await sleep(400);
    await waitForLoad(cdp, 15000);
  });
}

async function typeInto(ref, value, enter) {
  return withPage(async (cdp) => {
    const sel = JSON.stringify(`[data-codex-ref="${ref}"]`);
    // Focus + clear the field (mirrors what a real user does, so React sees the change).
    const focusRes = await evaluate(cdp, `(() => {
      const el = document.querySelector(${sel});
      if (!el) return 'ERROR: no element with ref ${ref}; run snapshot again';
      el.scrollIntoView({block:'center'});
      el.focus();
      if (el.isContentEditable) { el.textContent = ''; }
      else if (el.select) { try { el.select(); } catch {} }
      else { el.value = ''; }
      el.dispatchEvent(new Event('input', {bubbles:true}));
      return 'focused ' + el.tagName.toLowerCase();
    })()`);
    console.log(focusRes);
    // Real text insertion so frameworks (React/Vue) register the value.
    await cdp.send("Input.insertText", { text: value });
    console.log("typed: " + value);
    if (enter) await pressKey(cdp, "Enter");
  });
}

const KEYS = {
  Enter: { code: "Enter", key: "Enter", vk: 13 },
  Tab: { code: "Tab", key: "Tab", vk: 9 },
  Escape: { code: "Escape", key: "Escape", vk: 27 },
  Backspace: { code: "Backspace", key: "Backspace", vk: 8 },
};

async function pressKey(cdp, name) {
  const k = KEYS[name] || { code: name, key: name, vk: 0 };
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", code: k.code, key: k.key, windowsVirtualKeyCode: k.vk });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", code: k.code, key: k.key, windowsVirtualKeyCode: k.vk });
}

async function press(name) {
  return withPage(async (cdp) => {
    await pressKey(cdp, name);
    console.log(`pressed ${name}`);
  });
}

async function evalJs(code) {
  return withPage(async (cdp) => {
    const v = await evaluate(cdp, code);
    console.log(typeof v === "string" ? v : JSON.stringify(v, null, 2));
  });
}

async function screenshot(out) {
  return withPage(async (cdp) => {
    const r = await cdp.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
    const file = out || path.join("/tmp", `shot-${Date.now()}.png`);
    fs.writeFileSync(file, Buffer.from(r.data, "base64"));
    console.log(file);
  });
}

async function nav(kind) {
  return withPage(async (cdp) => {
    if (kind === "back") await cdp.send("Page.navigateToHistoryEntry", await historyTarget(cdp, -1));
    if (kind === "forward") await cdp.send("Page.navigateToHistoryEntry", await historyTarget(cdp, 1));
    if (kind === "reload") await cdp.send("Page.reload", {});
    await waitForLoad(cdp);
    console.log(kind + " ok");
  });
}
async function historyTarget(cdp, offset) {
  const { currentIndex, entries } = await cdp.send("Page.getNavigationHistory");
  const idx = Math.max(0, Math.min(entries.length - 1, currentIndex + offset));
  return { entryId: entries[idx].id };
}

async function closeBrowser() {
  try {
    const v = await httpJson(`${BASE}/json/version`);
    const cdp = new CDP(v.webSocketDebuggerUrl);
    await cdp.connect();
    await cdp.send("Browser.close").catch(() => {});
    cdp.close();
  } catch {}
  console.log("close requested");
}

/* --------------------------------- main ---------------------------------- */

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const args = rest.filter((a) => !a.startsWith("--"));
  const flags = new Set(rest.filter((a) => a.startsWith("--")));
  switch (cmd) {
    case "launch": return launch(flags.has("--headless"));
    case "goto":
    case "open": return goto(args[0] || "about:blank", flags.has("--new"));
    case "newtab": return openTab(args[0] || "about:blank");
    case "tabs": return listTabs();
    case "text": return text();
    case "html": return html();
    case "snapshot":
    case "snap": return snapshot();
    case "click": return click(args[0]);
    case "type": {
      const [ref, ...words] = args;
      return typeInto(ref, words.join(" "), flags.has("--enter"));
    }
    case "press": return press(args[0] || "Enter");
    case "eval": return evalJs(args.join(" "));
    case "screenshot":
    case "shot": return screenshot(args[0]);
    case "back":
    case "forward":
    case "reload": return nav(cmd);
    case "close": return closeBrowser();
    case "status":
      console.log((await cdpAvailable()) ? `up on ${BASE}` : "down");
      if (await cdpAvailable()) return listTabs();
      return;
    default:
      console.log(`browsectl — control Chrome from the shell

Usage:
  browsectl launch [--headless]   start the automation Chrome (own profile)
  browsectl goto <url> [--new]    navigate the current tab (alias: open)
  browsectl newtab <url>          open the URL in a NEW tab (leaves your tabs alone)
  browsectl snapshot              page title, text, and interactive elements with refs
  browsectl text                  visible text of the page
  browsectl html                  full page HTML
  browsectl click <ref>           click element by ref from snapshot
  browsectl type <ref> <text> [--enter]
  browsectl press <key>           Enter|Tab|Escape|Backspace
  browsectl eval <js>             run JavaScript in the page
  browsectl screenshot [file]     save a PNG of the page
  browsectl tabs | back | forward | reload
  browsectl status | close

Typical loop:  launch -> goto URL -> snapshot -> click/type -> snapshot ...`);
  }
}

main().catch((e) => { console.error("browsectl: " + e.message); process.exit(1); });
